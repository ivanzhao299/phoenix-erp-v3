"""Linux integration tests. No operation takes a repository path from the caller."""
import concurrent.futures
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import common
import reclaim

# The test process has a private fixture repository and no host /proc. Simulate
# only the namespace probe; actual fd, cwd, maps and permission checks stay on.
FIXTURE = """
import sys, pathlib, runpy
p=pathlib.Path.cwd()
assert p.parent.name.startswith('phoenix-gov-') and p.name == 'repo'
sys.path.insert(0,str(pathlib.Path(sys.argv[1]).parent))
import common
common.host_view=lambda:True
sys.argv=sys.argv[1:]
runpy.run_path(sys.argv[0],run_name='__main__')
"""


class Governance(unittest.TestCase):
    def setUp(self):
        space = tempfile.TemporaryDirectory(prefix='phoenix-gov-', dir='/tmp')
        self.addCleanup(space.cleanup)
        self.root = Path(space.name)/'repo'
        self.root.mkdir(mode=0o700)
        self.env = {'PATH': os.environ['PATH'], 'HOME': space.name, 'GIT_CONFIG_NOSYSTEM': '1',
                    'GIT_TERMINAL_PROMPT': '0', 'LC_ALL': 'C'}
        self.git('init', '-q', '-b', 'main')
        self.git('config', 'user.name', 'Fixture')
        self.git('config', 'user.email', 'fixture@example.invalid')
        (self.root/'.gitignore').write_text('tmp/\nnode_modules/\n.phoenix-maintenance/\n*.db\n')
        (self.root/'pnpm-lock.yaml').write_text('lockfileVersion: 9\n')
        (self.root/'app.ts').write_text('original')
        self.git('add', '.gitignore', 'pnpm-lock.yaml', 'app.ts')
        self.git('commit', '-qm', 'base')
        self.state = self.root/'.phoenix-maintenance'
        self.task('start')
        self.archive = self.state/'reports/case'

    def git(self, *args):
        subprocess.run(['git', *args], cwd=self.root, env=self.env, capture_output=True, check=True)

    def cli(self, *args, script='registry.py', fixture=False, fail=False):
        cmd = [sys.executable, '-IB'] + (['-c', FIXTURE] if fixture else [])
        result = subprocess.run([*cmd, HERE/script, *args], cwd=self.root, env=self.env,
                                capture_output=True, timeout=20)
        self.assertEqual(result.returncode != 0, fail, (args, result.stdout[:300], result.stderr[:300]))
        return json.loads(result.stdout)

    def task(self, action, *opts, **kw):
        return self.cli(action, '--task-id', 'case', *opts, **kw)

    def slot(self, name='.next'):
        path = Path(self.task('allocate', '--slot', name)['resources'][-1]['path'])
        if name == 'node_modules':
            ref = self.root/'node_modules'/'fixture'
            ref.mkdir(parents=True)
            (ref/'index.js').write_text('exports.x=1')
            (path/'fixture').mkdir()
            (path/'fixture/index.js').write_text('exports.x=1')
        else:
            (path/'cache').mkdir()
            (path/'cache/0.pack').write_text('test')
        return path

    def finish(self):
        for k in ('evidence', 'report'):
            where = self.archive/k
            where.write_text('retained')
            self.task('add', '--kind', k, '--path', str(where), '--new')
        self.task('status', '--status', 'completed', '--accepted', '--verified', '--reclaimable')

    def preview(self):
        return self.task('cleanup', fixture=True)

    def apply(self, plan, **kw):
        return self.task('cleanup', '--apply', '--plan', plan, '--authorize', 'reclaim-case', fixture=True, **kw)

    def test_closed_next_dry_run_idempotent(self):
        p = self.slot()
        self.finish()
        before = (p/'cache/0.pack').stat()
        plan = self.preview()['plan']
        self.assertEqual(self.task('cleanup', '--dry-run', fixture=True)['plan'], plan)
        self.assertEqual(before, (p/'cache/0.pack').stat())
        self.assertEqual(self.apply(plan)['status'], 'reclaimed')
        self.assertFalse(p.exists())
        self.assertEqual(self.apply(plan)['mode'], 'already-reclaimed')
        self.assertTrue((self.archive/'evidence').exists())

    def test_dependency_duplicate_only(self):
        p = self.slot('node_modules')
        self.finish()
        self.apply(self.preview()['plan'])
        self.assertFalse(p.exists())
        self.assertTrue((self.root/'node_modules/fixture/index.js').is_file())

    def test_manual_dependency_patch(self):
        p = self.slot('node_modules')
        (p/'fixture/index.js').write_text('changed')
        self.finish()
        self.assertEqual(self.preview()['blocked'], 'modified-dependency')
        self.assertTrue(p.exists())

    def test_active_failed_pending_interrupted_retained_testing(self):
        p = self.slot()
        for state in ('active', 'testing', 'pending_acceptance', 'failed', 'interrupted', 'retained'):
            self.task('status', '--status', state)
            self.assertIn('blocked', self.preview())
            self.assertTrue(p.is_dir())

    def test_unarchived(self):
        p = self.slot()
        self.task('status', '--status', 'completed', '--accepted', '--verified', '--reclaimable', fail=True)
        self.assertIn('blocked', self.preview())
        self.assertTrue(p.exists())

    def test_archive_changed(self):
        self.slot()
        self.finish()
        (self.archive/'evidence').write_text('replaced')
        self.assertIn('blocked', self.preview())

    def test_unknown_ownership_main_dependencies(self):
        p = self.root/'node_modules'
        p.mkdir()
        self.task('add', '--kind', 'dependencies', '--path', str(p), '--new', '--exclusive')
        self.task('status', '--status', 'completed', '--accepted', '--verified', '--reclaimable', fail=True)
        self.assertIn('blocked', self.preview())
        self.assertTrue(p.is_dir())

    def test_ignored_db_hidden_config_untracked_source_and_backups(self):
        p = self.slot()
        self.finish()
        for name in ('data.db', '.env.local', '.config', 'business.ts', 'db.sql', 'key.pem',
                     'test.qcow2', 'release.zip', 'foo.dump', 'result.png', '.git', 'backup.tar.gz'):
            target = p/name
            target.write_text('keep')
            self.assertIn('blocked', self.preview(), name)
            self.assertTrue(target.is_file())
            target.unlink()

    def test_tracked_modified_source_and_staged_cache(self):
        p = self.slot()
        self.git('add', '-f', str(p/'cache/0.pack'))
        self.git('commit', '-qm', 'tracked')
        (p/'cache/0.pack').write_text('local change')
        (self.root/'app.ts').write_text('user modification')
        self.finish()
        self.assertIn('blocked', self.preview())
        self.assertEqual((self.root/'app.ts').read_text(), 'user modification')
        self.assertEqual((p/'cache/0.pack').read_text(), 'local change')

    def test_symlink_and_hardlink(self):
        p = self.slot()
        self.finish()
        for operation in ('symlink_to', 'hardlink_to'):
            f = p/'1.pack'
            getattr(f, operation)(self.root/'app.ts')
            self.assertIn('blocked', self.preview())
            self.assertEqual((self.root/'app.ts').read_text(), 'original')
            f.unlink()

    def test_parent_symlink_after_preview(self):
        p = self.slot()
        self.finish()
        plan = self.preview()['plan']
        original = p.parent
        moved = original.with_name('kept')
        original.rename(moved)
        original.symlink_to(moved)
        self.apply(plan, fail=True)
        self.assertTrue((moved/'.next').is_dir())

    def test_traversal_secret_duplicate_and_missing_authorization(self):
        self.cli('start', '--task-id', '../repo', fail=True)
        self.task('start', fail=True)
        self.task('allocate', '--slot', '../node_modules', fail=True)
        self.task('add', '--kind', 'directory', '--path', str(self.root)+'/tmp/../app.ts', fail=True)
        self.task('add', '--kind', 'service', '--path', 'url://invalid', fail=True)
        p = self.slot()
        self.finish()
        self.task('cleanup', '--apply', fail=True)
        self.task('cleanup', '--apply', '--dry-run', fail=True)
        self.assertTrue(p.exists())

    def test_corrupt_registry(self):
        p = self.slot()
        self.finish()
        plan = self.preview()['plan']
        (self.state/'tasks/case.json').write_text('{')
        self.apply(plan, fail=True)
        self.assertTrue(p.exists())

    def test_orphan_write(self):
        (self.state/'tasks'/('.write-'+'1'*32)).touch()
        self.task('check')
        self.task('cleanup', fail=True)

    def test_stale_plan(self):
        p = self.slot()
        self.finish()
        plan = self.preview()['plan']
        (p/'cache/0.pack').write_text('new')
        self.apply(plan, fail=True)
        self.assertTrue(p.exists())

    def test_concurrent_registration_no_overwrite(self):
        args = [sys.executable, '-IB', HERE/'registry.py', 'add', '--task-id', 'case',
                '--kind', 'port', '--path']
        ports = ['3101', '3102', '3103']
        with concurrent.futures.ThreadPoolExecutor(3) as pool:
            results = list(pool.map(lambda port: subprocess.run([*args, port], cwd=self.root, env=self.env,
                                      capture_output=True, timeout=20), ports))
        for port, result in zip(ports, results):
            if result.returncode:
                self.assertEqual(json.loads(result.stdout)['reason'], 'BlockingIOError')
                self.task('add', '--kind', 'port', '--path', port)
        self.assertEqual(sorted(r['path'] for r in self.cli('list')[0]['resources']), ports)

    def test_slot_receipt_cannot_be_retargeted(self):
        p = self.slot()
        self.finish()
        plan = self.preview()['plan']
        data = self.state/'tasks/case.json'
        task = json.loads(data.read_text())
        task['resources'][0]['path'] = str(self.root)
        data.write_text(json.dumps(task))
        self.apply(plan, fail=True)
        self.assertTrue((p/'cache/0.pack').exists())
        self.assertTrue((self.root/'app.ts').exists())

    def test_concurrent_apply_and_registry(self):
        p = self.slot()
        self.finish()
        plan = self.preview()['plan']
        cmd = [sys.executable, '-IB', '-c', FIXTURE, HERE/'registry.py', 'cleanup', '--task-id', 'case',
               '--apply', '--plan', plan, '--authorize', 'reclaim-case']
        with concurrent.futures.ThreadPoolExecutor(2) as pool:
            results = list(pool.map(lambda _: subprocess.run(cmd, cwd=self.root, env=self.env,
                                capture_output=True, timeout=20), range(2)))
        rows = [json.loads(result.stdout) for result in results]
        self.assertTrue(all(r.get('status') or r.get('mode') == 'already-reclaimed'
                            or r.get('reason') in ('BlockingIOError', 'incomplete-process-visibility',
                                                   'another-writer-possible') for r in rows), rows)
        # Contenders may both fail closed. Retry after the competing PID is gone.
        if p.exists():
            rows.append(self.apply(plan))
        self.assertEqual(sum(r.get('status') == 'reclaimed' for r in rows), 1, rows)
        self.assertFalse(p.exists())

    def test_other_task_claim(self):
        p = self.slot()
        self.finish()
        self.cli('start', '--task-id', 'other')
        self.cli('add', '--task-id', 'other', '--kind', 'build', '--path', str(p))
        self.assertEqual(self.preview()['blocked'], 'conflicting-claim')

    def test_open_holder(self):
        p = self.slot()
        self.finish()
        with (p/'cache/0.pack').open():
            self.assertEqual(self.preview()['blocked'], 'process-in-use')

    def test_real_proc_gate(self):
        p = self.slot()
        self.finish()
        result = self.task('cleanup', '--dry-run')
        if not common.host_view():
            self.assertEqual(result['blocked'], 'incomplete-process-visibility')
        self.assertTrue(p.exists())

    def test_replacement_during_rename(self):
        p = self.slot()
        vault = self.root/'vault'
        vault.mkdir()
        fd = os.open(p/'cache', common.DIRECTORY)
        dest = os.open(vault, common.DIRECTORY)
        self.addCleanup(os.close, fd)
        self.addCleanup(os.close, dest)
        target = p/'cache/0.pack'
        rename = os.rename

        def swap(*args, **kwargs):
            rename(target, p/'saved')
            target.write_text('new user file')
            rename(*args, **kwargs)
        with patch.object(os, 'rename', swap), self.assertRaises(ValueError):
            reclaim.quarantine_file(fd, target.name, reclaim.stamp(target.stat()), dest)
        self.assertEqual(next(vault.iterdir()).read_text(), 'new user file')
        self.assertEqual((p/'saved').read_text(), 'test')

    def test_other_writer_blocks_apply(self):
        p = self.slot()
        self.finish()
        plan = self.preview()['plan']
        with subprocess.Popen([sys.executable, '-I', '-c', 'import sys; sys.stdin.read()'],
                              cwd=self.root, env=self.env, stdin=subprocess.PIPE) as holder:
            try:
                result = self.apply(plan, fail=True)
                self.assertIn(result['reason'], ('another-writer-possible', 'incomplete-process-visibility'))
                self.assertTrue((p/'cache/0.pack').exists())
            finally:
                holder.communicate(timeout=5)

    def test_bind_mount_rejected(self):
        p = self.slot()
        self.finish()
        # A private mount namespace disappears with its child process.
        result = subprocess.run(['unshare', '--user', '--map-root-user', '--mount', '--pid', '--mount-proc',
                                 '--propagation', 'private', '--fork', '/bin/sh', '-ec',
                                 'mount --bind "$1" "$2"; shift 2; exec "$@"', 'fixture',
                                 str(self.archive), str(p/'cache'), sys.executable, '-IB', '-c', FIXTURE,
                                 HERE/'registry.py', 'cleanup', '--task-id', 'case'],
                                env=self.env, cwd=self.root, capture_output=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['blocked'], 'unsafe-directory')
        self.assertTrue((self.archive/'evidence').is_file())

    def test_second_slot_failure_journal(self):
        first = self.slot()
        second = self.slot('cache')
        self.finish()
        plan = self.preview()['plan']
        fault = FIXTURE.replace("sys.argv=sys.argv[1:]", """
import reclaim
real = reclaim.quarantine_file
calls = []
def injected(*args):
    if calls: raise OSError('interrupted')
    calls.append(True)
    real(*args)
reclaim.quarantine_file = injected
sys.argv=sys.argv[1:]
""")
        result = subprocess.run([sys.executable, '-IB', '-c', fault, HERE/'registry.py', 'cleanup',
                                 '--task-id', 'case', '--apply', '--plan', plan, '--authorize', 'reclaim-case'],
                                cwd=self.root, env=self.env, capture_output=True, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(self.task('check')['status'], 'retained')
        event = json.loads((self.state/'journal'/(plan+'.json')).read_text())
        self.assertEqual(event['completed'], [str(first)])
        self.assertEqual(event['current'], str(second))
        self.apply(plan, fail=True)
        self.assertTrue((second/'cache/0.pack').exists())

    def test_hook_thread_lookup_and_no_cross_session(self):
        self.env['CODEX_THREAD_ID'] = 'fixture-session'
        self.task('status', '--status', 'completed')
        for key in ('fixture-session', 'different-session'):
            result = subprocess.run([sys.executable, '-IB', HERE/'stop.py'], env=self.env,
                             input=json.dumps(dict(hook_event_name='Stop', session_id=key,
                                                   stop_hook_active=False)),
                             cwd=self.root, capture_output=True, text=True, timeout=3, check=True)
            self.assertEqual('systemMessage' in json.loads(result.stdout), key == 'fixture-session')

    def test_expiry_and_unreleased_service(self):
        self.task('add', '--kind', 'port', '--path', '4000', '--expires', '2000-01-01T00:00:00Z')
        report = self.cli('audit', '--deep', '--retain', 'main', script='audit.py')
        self.assertTrue(report['resources'][0]['review'])
        self.assertEqual(self.task('check')['outstanding'], ['port'])
        self.task('release', '--path', '4000')
        self.assertFalse(self.task('check')['outstanding'])

    def test_worktree_git_states(self):
        for name in ('merged', 'dirty', 'locked', 'unmerged'):
            tree = self.root.parent/name
            self.git('worktree', 'add', '-qb', 'branch-'+name, str(tree))
            if name == 'locked':
                self.git('worktree', 'lock', str(tree))
            if name in ('dirty', 'unmerged'):
                (tree/'app.ts').write_text('change')
            if name == 'unmerged':
                self.git('-C', str(tree), 'commit', '-qam', 'unique')
        result = self.cli('worktrees', '--retain', 'main', '--deep', script='audit.py')
        states = {Path(t['path']).name: t['classification'] for t in result['worktrees']}
        self.assertEqual(states, dict(repo='PROTECTED', merged='REVIEW_REQUIRED', dirty='DIRTY',
                                      locked='PROTECTED', unmerged='UNMERGED'))

    def test_stop_repeated(self):
        self.task('status', '--status', 'completed')
        cmd = json.loads((HERE.parents[1]/'.codex/hooks.json').read_text())['hooks']['Stop'][0]['hooks'][0]['command']
        path = self.root/'scripts/maintenance'
        path.mkdir(parents=True)
        for name in ('stop.py', 'common.py'):
            (path/name).write_bytes((HERE/name).read_bytes())
        for active in (False, False, True):
            result = subprocess.run(['/bin/sh', '-c', cmd], env=dict(self.env, PHOENIX_TASK_ID='case'),
                                    input=json.dumps(dict(hook_event_name='Stop', stop_hook_active=active)),
                                    cwd=path, capture_output=True, text=True, timeout=3, check=True)
            notice = json.loads(result.stdout)
            self.assertEqual(set(notice), set() if active else {'systemMessage'})
        self.assertEqual(self.task('check')['status'], 'completed')

    def test_scan_sparse_links_and_windows(self):
        f = self.root/'tmp/.next/cache/0.pack'
        f.parent.mkdir(parents=True)
        with f.open('wb') as handle:
            handle.truncate(2**26)
        (f.parent/'1.pack').hardlink_to(f)
        (self.root/'link').symlink_to(self.root)
        report = self.cli('report', '--deep', '--top', '2', script='audit.py')
        self.assertEqual(len(report['disk']['largest']), 2)
        self.assertEqual(report['disk']['errors']['duplicateLinks'], 1)
        size = report['disk']['totals']['.next/cache']
        self.assertLess(size['allocated'], 2**20)
        self.assertTrue(2**26 <= size['logical'] < 2**27)


if __name__ == '__main__':
    unittest.main(verbosity=2)
