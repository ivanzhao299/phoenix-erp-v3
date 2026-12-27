"""Destructive rehearsal on a fresh, bounded private tmpfs only. Takes no target."""
import json
import os
import stat
import subprocess
import sys
import time
import unittest
import uuid
from contextlib import ExitStack
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import common
import history
from history_review import DECISIONS, check_decisions
from history_scope import (BRANCH, CACHE, PACKS, STATES, TREE, cache_inventory, digest,
                           git_snapshot, open_at)

# This module has no operation on a caller-provided repo. The PID 1 test process
# creates the mount itself, and individual cases only get random subdirectories.
MOUNT = None
MOUNT_ID = None
TAG = None


def mount_identity():
    with ExitStack() as stack:
        fd = os.open(MOUNT, common.DIRECTORY)
        stack.callback(os.close, fd)
        mid = common.mount_id(fd)
    lines = Path('/proc/self/mountinfo').read_text().splitlines()
    line, = [x for x in lines if x.split()[0] == str(mid)]
    assert_mount = line.split()[4] == str(MOUNT) and (' - tmpfs '+TAG+' ') in line
    common.require(assert_mount and os.getpid() == 1 and MOUNT.parent == Path('/tmp'),
                   'not-private-test-mount')
    return mid


def isolated():
    common.require(MOUNT is not None and MOUNT_ID == mount_identity(), 'test-only')
    # This mount was created after the namespace split. No inherited holders.
    # Reject every live peer in this namespace, not just matching command names.
    for path in Path('/proc').iterdir():
        if path.name.isdigit() and path.name != '1':
            try:
                status = (path/'status').read_text()
            except FileNotFoundError:
                continue
            common.require('\nState:\tZ' in status, 'live-test-peer')


def git(main, *args):
    return common.git(*args, cwd=main)


class Pilot(unittest.TestCase):
    def setUp(self):
        isolated()
        self.main = MOUNT/uuid.uuid4().hex
        self.main.mkdir(mode=0o700)
        self.tree = self.main/TREE
        self.cache = self.tree/CACHE
        git(self.main, 'init', '-q', '-b', 'main')
        git(self.main, 'config', 'user.name', 'History Fixture')
        git(self.main, 'config', 'user.email', 'fixture@example.invalid')
        git(self.main, 'config', 'gc.auto', '0')
        (self.main/'apps/web').mkdir(parents=True)
        for key in ('pnpm-lock.yaml', 'apps/web/package.json', 'apps/web/next.config.ts'):
            (self.main/key).write_text('{}')
        (self.main/'.gitignore').write_text('.next/\n')
        git(self.main, 'add', 'apps', 'pnpm-lock.yaml', '.gitignore')
        git(self.main, 'commit', '-qm', 'base')
        git(self.main, 'worktree', 'add', '-qb', BRANCH, str(self.tree))
        git(self.tree, 'commit', '--allow-empty', '-qm', 'mock purchase')
        git(self.main, 'merge', '--no-ff', '-qm', 'mock integration', BRANCH)
        git(self.main, 'update-ref', 'refs/remotes/origin/main', git(self.main, 'rev-parse', 'HEAD'))
        for name in PACKS + STATES:
            path = self.cache/name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'synthetic fixture')
        self.sentinel = self.cache/'webpack/client-production/index.pack.old'
        self.sentinel.write_bytes(b'protected fixture')
        initial = cache_inventory(self.main)
        self.baseline = dict(directoryId=initial['directoryId'], files=initial['files'],
                             head=git(self.tree, 'rev-parse', 'HEAD'), branch=BRANCH,
                             merge=git(self.main, 'rev-parse', 'HEAD'),
                             retain=git(self.main, 'rev-parse', 'HEAD'),
                             source='synthetic', digests={'fixture': digest(initial)})
        self.plan = history.make_plan(self.observe())
        self.paths = [str(self.cache/key) for key in PACKS]
        self.decisions = {role: dict(role=role, issuer='fixture-'+role, decision=decision,
                                    issued=self.plan['issued'], until=self.plan['issued']+600,
                                    paths=self.paths.copy(), planId=self.plan['planId'],
                                    scopeDigest=digest(self.plan['scope']))
                          for role, decision in DECISIONS.items()}
        self.original_decisions = digest(self.decisions)
        self.journal = self.main/'simulated-journal.jsonl'

    def observe(self):
        return history.snapshot(self.main, self.baseline, history.usage(self.main),
                                {'count': 0, 'fingerprint': digest([])})

    def decisions_check(self):
        actual = check_decisions(self.plan, self.decisions, self.paths, time.time())
        common.require(actual == self.original_decisions, 'declarations-changed')

    def rehearse(self, fail_after=None):
        """Private test double only. Never delete a directory, unknown file or protected sibling."""
        isolated()
        common.require(self.main.parent == MOUNT and self.main.resolve() == self.main
                       and self.cache == self.main/TREE/CACHE and self.cache.resolve() == self.cache
                       and self.baseline['source'] == 'synthetic', 'fixture-only')
        plan_id = self.plan['planId']
        if self.journal.exists():
            events = [json.loads(x) for x in self.journal.read_text().splitlines()]
            common.require(events and events[-1] == [plan_id, 'done'], 'interrupted-review-required')
            return 'already-completed'
        self.decisions_check()
        fresh = self.observe()
        history.validate(self.plan, plan_id, fresh)
        common.require(not fresh['usage']['cacheObserved'] and not fresh['usage']['worktreeObserved'],
                       'holder')
        inv = cache_inventory(self.main)
        common.require(inv['files'] == self.baseline['files'], 'inventory-change')
        with self.journal.open('x') as log:
            def record(step):
                print(json.dumps([plan_id, step]), file=log, flush=True)
                os.fsync(log.fileno())
            record('started')
            remaining = inv['files'].copy()
            for idx, rel in enumerate(PACKS):
                if idx == fail_after:
                    raise OSError('simulated interruption')
                isolated()
                self.decisions_check()
                common.require(git_snapshot(self.main, self.baseline) == fresh['repository'], 'git-change')
                current = cache_inventory(self.main)
                common.require(current['files'] == remaining and current['ancestors'] == inv['ancestors']
                               and current['directories'].keys() == inv['directories'].keys(),
                               'partial-inventory-change')
                with ExitStack() as stack:
                    parent = os.open(MOUNT, common.DIRECTORY)
                    stack.callback(os.close, parent)
                    common.require(common.mount_id(parent) == MOUNT_ID, 'test-mount-changed')
                    for part in (Path(self.main.name)/TREE/CACHE/rel).parent.parts:
                        parent = open_at(stack, parent, part, common.DIRECTORY)
                    name = Path(rel).name
                    leaf = open_at(stack, parent, name, os.O_PATH)
                    st = os.fstat(leaf)
                    row = remaining.pop(rel)
                    common.require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and
                                   common.identity(st) == [row['dev'], row['ino']], 'changed-file')
                    record('intent:'+rel)
                    isolated()
                    os.unlink(name, dir_fd=parent)
                    common.require(os.fstat(leaf).st_nlink == 0, 'postcheck')
                    os.fsync(parent)
                common.require(cache_inventory(self.main)['files'] == remaining, 'postcheck')
                record('removed:'+rel)
            record('done')
        return 'completed'

    def test_six_exact_packs(self):
        self.assertEqual(self.rehearse(), 'completed')
        self.assertFalse(any((self.cache/p).exists() for p in PACKS))
        self.assertTrue(self.cache.is_dir())

    def test_hidden_state_and_old_index_preserved(self):
        self.rehearse()
        for name in STATES:
            self.assertEqual((self.cache/name).read_bytes(), b'synthetic fixture')
        self.assertEqual(self.sentinel.read_bytes(), b'protected fixture')

    def test_key_sibling_added(self):
        (self.cache/PACKS[0]).with_name('test.pem').touch()
        with self.assertRaises(ValueError):
            self.rehearse()
        self.assertTrue((self.cache/PACKS[0]).exists())

    def test_changed_manifest(self):
        (self.cache/'extra.pack').touch()
        with self.assertRaises(ValueError):
            self.rehearse()

    def test_replaced(self):
        path = self.cache/PACKS[1]
        path.rename(self.main/'saved')
        path.write_bytes(b'synthetic fixture')
        with self.assertRaises(ValueError):
            self.rehearse()
        self.assertTrue(path.exists())

    def test_symlink(self):
        f = self.cache/PACKS[2]
        f.rename(self.main/'saved')
        f.symlink_to(self.main/'saved')
        with self.assertRaises(ValueError):
            self.rehearse()
        self.assertTrue((self.main/'saved').exists())

    def test_mount(self):
        # Only within this new mount namespace and tmpfs. Automatically
        # detached when the namespace exits.
        path = self.cache/PACKS[3]
        subprocess.run(['mount', '--bind', path, path], check=True)
        with self.assertRaisesRegex(ValueError, 'mount-boundary'):
            self.rehearse()

    def test_hardlink(self):
        (self.main/'second-link').hardlink_to(self.cache/PACKS[0])
        with self.assertRaises(ValueError):
            self.rehearse()

    def test_build_holder(self):
        with subprocess.Popen([sys.executable, '-IB', '-c',
                'import sys; f=open("0.pack","rb"); print("ready",flush=True);sys.stdin.read()'],
                cwd=(self.cache/PACKS[0]).parent, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as worker:
            try:
                self.assertEqual(worker.stdout.readline(), b'ready\n')
                self.assertTrue(self.observe()['usage']['cacheObserved'])
                with self.assertRaisesRegex(ValueError, 'live-test-peer'):
                    self.rehearse()
            finally:
                worker.communicate(timeout=5)

    def test_handoff_same_file_different_process_invalidates(self):
        snapshots = []
        for _ in range(2):
            with subprocess.Popen([sys.executable, '-IB', '-c',
                    'import sys; f=open("0.pack","rb"); print("ready",flush=True);sys.stdin.read()'],
                    cwd=(self.cache/PACKS[0]).parent, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as worker:
                try:
                    self.assertEqual(worker.stdout.readline(), b'ready\n')
                    snapshots.append(self.observe())
                finally:
                    worker.communicate(timeout=5)
        plan = history.make_plan(snapshots[0])
        self.assertEqual(snapshots[0]['usage']['perFileObserved'][self.paths[0]], 1)
        self.assertNotEqual(snapshots[0]['usage']['holderFingerprint'],
                            snapshots[1]['usage']['holderFingerprint'])
        with self.assertRaisesRegex(ValueError, 'stale-observation'):
            history.validate(plan, plan['planId'], snapshots[1])

    def test_unchanged_then_replaced_approval(self):
        result = history.validate(self.plan, self.plan['planId'], self.observe())
        self.assertEqual(result['state'], 'unchanged')
        self.assertFalse(result['executable'])
        self.decisions['user']['issuer'] = 'different-issuer'
        with self.assertRaisesRegex(ValueError, 'declarations-changed'):
            self.rehearse()

    def test_wrong_id(self):
        with self.assertRaisesRegex(ValueError, 'plan-id-mismatch'):
            history.validate(self.plan, '0'*64, self.observe())

    def test_changed_branch_same_head(self):
        git(self.tree, 'branch', '-m', 'wrong-branch')
        with self.assertRaisesRegex(ValueError, 'git-binding-changed'):
            self.rehearse()

    def test_directory_replaced_with_symlink(self):
        target = self.cache/'webpack'
        target.rename(self.main/'original')
        target.symlink_to(self.main/'original')
        with self.assertRaises(ValueError):
            self.observe()

    def test_rehashed_authorization_is_not_accepted(self):
        self.plan['authorization']['remove'] = self.paths
        del self.plan['planId']
        self.plan['planId'] = digest(self.plan)
        with self.assertRaisesRegex(ValueError, 'invalid-policy-or-authorization'):
            history.validate(self.plan, self.plan['planId'], self.observe())

    def test_second_writer(self):
        with subprocess.Popen([sys.executable, '-IB', '-c',
                'import sys;open("0.pack","ab").write(b"change");print("ready",flush=True);sys.stdin.read()'],
                cwd=(self.cache/PACKS[0]).parent, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as worker:
            try:
                self.assertEqual(worker.stdout.readline(), b'ready\n')
                with self.assertRaises(ValueError):
                    self.rehearse()
            finally:
                worker.communicate(timeout=5)
        with self.assertRaises(ValueError):
            self.rehearse()

    def test_permissions(self):
        (self.cache/PACKS[0]).chmod(0)
        with self.assertRaisesRegex(ValueError, 'permissions'):
            self.rehearse()

    def test_missing_release(self):
        del self.decisions['business']
        with self.assertRaisesRegex(ValueError, 'missing-decision'):
            self.rehearse()

    def test_no_authorization(self):
        del self.decisions['user']
        with self.assertRaisesRegex(ValueError, 'missing-decision'):
            self.rehearse()

    def test_authorization_scope(self):
        self.decisions['user']['paths'] = self.paths[:-1]
        with self.assertRaisesRegex(ValueError, 'decision-mismatch'):
            self.rehearse()

    def test_replay(self):
        self.rehearse()
        self.assertEqual(self.rehearse(), 'already-completed')

    def test_partial_failure(self):
        with self.assertRaises(OSError):
            self.rehearse(fail_after=2)
        with self.assertRaisesRegex(ValueError, 'interrupted-review-required'):
            self.rehearse()
        self.assertEqual(sum((self.cache/p).exists() for p in PACKS), 4)
        self.assertTrue(self.sentinel.exists())
        self.assertEqual(self.journal.read_text().count('removed:'), 2)

    def test_expiry(self):
        plan = dict(self.plan, issued=self.plan['issued']-1900)
        plan['issuedAt'] = history.iso(plan['issued'])
        plan['expiresAt'] = history.iso(plan['issued']+history.LIFETIME)
        del plan['planId']
        plan['planId'] = digest(plan)
        with self.assertRaisesRegex(ValueError, 'expired'):
            history.validate(plan, plan['planId'], self.observe())

    def test_head_changed(self):
        git(self.tree, 'commit', '--allow-empty', '-qm', 'moving head')
        with self.assertRaisesRegex(ValueError, 'git-binding-changed'):
            self.rehearse()

    def test_protected_file_changed(self):
        self.sentinel.write_bytes(b'different')
        with self.assertRaises(ValueError):
            self.rehearse()
        self.assertEqual(self.sentinel.read_bytes(), b'different')

    def test_dirty_tree(self):
        (self.tree/'new.ts').touch()
        with self.assertRaisesRegex(ValueError, 'dirty-worktree'):
            self.rehearse()

    def test_missing_independent_review(self):
        self.decisions['reviewer']['issuer'] = self.decisions['business']['issuer']
        with self.assertRaisesRegex(ValueError, 'independent-review-required'):
            self.rehearse()

    def test_no_apply_verb(self):
        result = subprocess.run([sys.executable, '-IB', HERE/'history.py', 'apply'],
                                cwd=self.main, capture_output=True)
        self.assertEqual(result.returncode, 2)

    def test_tampered_plan(self):
        self.plan['authorization']['remove'] = self.paths
        with self.assertRaisesRegex(ValueError, 'plan-id-mismatch'):
            self.rehearse()

    def test_protected_target_injected(self):
        self.paths[0] = str(self.cache/'.rscinfo')
        with self.assertRaisesRegex(ValueError, 'scope-mismatch'):
            self.rehearse()


if __name__ == '__main__':
    common.require(len(sys.argv) == 1 and os.getpid() == 1
                   and os.readlink('/proc/self/ns/pid') != 'pid:[4026531836]', 'use-isolated-test-command')
    # No user paths or fixture overrides. tmpfs is destroyed by namespace exit.
    MOUNT = Path.cwd()
    common.require(MOUNT.parent == Path('/tmp') and MOUNT.name.startswith('phoenix-history-')
                   and not os.listdir(MOUNT) and MOUNT.stat().st_uid == os.getuid(), 'wrong-test-root')
    TAG = 'phoenix-'+uuid.uuid4().hex
    subprocess.run(['mount', '-t', 'tmpfs', '-o', 'mode=0700,nosuid,nodev,noexec,size=64m',
                    TAG, MOUNT], check=True)
    os.chdir(MOUNT)
    MOUNT_ID = mount_identity()
    os.environ.clear()
    os.environ.update(PATH='/usr/bin:/bin', HOME=str(MOUNT), GIT_CONFIG_NOSYSTEM='1',
                      GIT_TERMINAL_PROMPT='0', LC_ALL='C')
    unittest.main(verbosity=2)
