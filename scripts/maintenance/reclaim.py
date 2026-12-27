"""Only remove an allocated, ignored, closed slot. Never recursively remove a user path."""
import datetime as dt
import hashlib
import json
import os
import re
import stat
import uuid
from pathlib import Path

from common import (FILE, UID, below, busy, exclusive_writer, git, identity, mount_id, overlaps,
                    processes, read_json, require)
from registry import SLOTS, archived, atomic

CACHE = re.compile(r'(?:index|[0-9a-f]+)\.pack(?:\.gz)?|[a-zA-Z0-9_-]+\.tsbuildinfo')
COMPONENT = re.compile(r'[a-zA-Z0-9_@-][a-zA-Z0-9_.@-]*')
DENY = {'data', 'pgdata', 'volumes', 'migrations', 'backup', 'backups', 'evidence',
        'delivery', 'artifacts', 'release', 'releases', 'secrets', 'src', 'rollback', 'production'}


def stamp(s):
    return [*identity(s), s.st_mode, s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_nlink]


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def vendor_copy(main, parts, parent, name):
    # Only byte-identical duplicates of installed packages under a tracked, clean lockfile.
    require(name.endswith(('.js', '.cjs', '.mjs', '.d.ts')) or name == 'package.json', 'unknown-vendor-file')
    ref = main / 'node_modules' / Path(*parts, name)
    require(parts and ref.resolve(strict=True) == ref and ref.is_file(), 'missing-reference')
    with os.fdopen(os.open(ref, FILE), 'rb') as a, os.fdopen(os.open(name, FILE, dir_fd=parent), 'rb') as b:
        require(hashlib.file_digest(a, 'sha256').digest() == hashlib.file_digest(b, 'sha256').digest(),
                'modified-dependency')


def inventory(main, fd, slot, parts=()):
    rows = []
    for name in sorted(os.listdir(fd)):
        require(COMPONENT.fullmatch(name) and name.lower() not in DENY, 'protected-name')
        st = os.stat(name, dir_fd=fd, follow_symlinks=False)
        require(st.st_uid == UID and not st.st_mode & 0o022, 'unsafe-owner')
        row = dict(name=name, stamp=stamp(st), allocated=st.st_blocks * 512)
        if stat.S_ISDIR(st.st_mode):
            child = below(fd, name, private=False)
            try:
                require(stamp(os.fstat(child)) == stamp(st), 'changed-directory')
                row['children'] = inventory(main, child, slot, (*parts, name))
            finally:
                os.close(child)
        else:
            require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, 'link-or-special-file')
            handle = os.open(name, FILE, dir_fd=fd)
            try:
                require(mount_id(handle) == mount_id(fd) and stamp(os.fstat(handle)) == stamp(st),
                        'file-mount-or-change')
            finally:
                os.close(handle)
            if slot == 'node_modules':
                vendor_copy(main, parts, fd, name)
            elif slot == 'intermediate':
                require(re.fullmatch('scratch-[0-9]+[.]tmp', name), 'unknown-intermediate')
            else:
                require(CACHE.fullmatch(name) or (slot == '.next' and not parts and name == 'BUILD_ID'),
                        'unknown-build-file')
        rows.append(row)
    return rows


def allocated(rows):
    return sum(r['allocated'] + allocated(r.get('children', [])) for r in rows)


def check_git(main, path):
    rel = str(path.relative_to(main))
    require(git('check-ignore', '--', rel, cwd=main) and not git('ls-files', '--', rel, cwd=main)
            and not git('status', '--porcelain=v1', '-uall', '--', rel, cwd=main), 'git-protected')
    if path.name == 'node_modules':
        require(git('ls-files', '--error-unmatch', '--', 'pnpm-lock.yaml', cwd=main)
                and (main / 'pnpm-lock.yaml').is_file() and not (main / 'pnpm-lock.yaml').is_symlink()
                and not git('status', '--porcelain=v1', '--', 'pnpm-lock.yaml', cwd=main), 'unsafe-lockfile')


def snapshot(main, base, store, tasks, t):
    require(t['status'] == 'completed' and t['reclaimable'] is True and
            t['acceptance'] == 'accepted' and t['verified'] is True, 'task-not-released')
    require(t['evidence'] and t['report'], 'missing-evidence')
    archives = {}
    for r in t['resources']:
        if r['kind'] in ('report', 'evidence'):
            require(archived(r['path'], main) == r['stamp'], 'archive-changed')
            archives[r['path']] = r['kind']
    require(archives.get(t['report']) == 'report' and all(archives.get(p) == 'evidence'
            for p in t['evidence']), 'invalid-archive')
    resources = []
    paths, incomplete = processes()
    require(not incomplete, 'incomplete-process-visibility')
    for r in t['resources']:
        if r['kind'] in ('report', 'evidence') or r['released']:
            continue
        name = r.get('allocation', '')
        require(re.fullmatch(re.escape(t['taskId']) + '-[0-9a-f]{32}', name)
                and r['initialExists'] is False and r['exclusive'] is True, 'not-allocated')
        receipts = below(store, 'receipts')
        receipt = read_json(receipts, name + '.json')
        slot = receipt['slot']
        path = main / 'tmp' / 'phoenix-tasks' / name / slot
        require(slot in SLOTS and SLOTS[slot] == r['kind'] and receipt['taskId'] == t['taskId']
                and receipt['path'] == r['path'] == str(path) and path.resolve(strict=True) == path,
                'wrong-receipt')
        for other in tasks.values():
            if other is not t:
                require(not overlaps(str(path), other['worktree']) or other['worktree'] == str(main),
                        'other-worktree')
                for claim in other['resources']:
                    require(not overlaps(str(path), claim['path']), 'conflicting-claim')
        require(not busy(paths, str(path.parent)), 'process-in-use')
        check_git(main, path)
        tmp = below(base, 'tmp', private=False)
        pool = below(tmp, 'phoenix-tasks')
        parent = below(pool, name)
        leaf = below(parent, slot)
        require(receipt['ids'] == [identity(os.fstat(f)) for f in (base, tmp, pool, parent, leaf)]
                and os.listdir(parent) == [slot], 'identity-or-sibling-change')
        before = stamp(os.fstat(leaf))
        rows = inventory(main, leaf, slot)
        require(stamp(os.fstat(leaf)) == before, 'scan-race')
        resources.append(dict(path=str(path), stamp=before, rows=rows, size=allocated(rows),
                              parent=parent, leaf=leaf, pool=pool))
    require(resources, 'no-allocated-resources')
    summary = [dict(path=r['path'], allocated=r['size'], digest=fingerprint([r['stamp'], r['rows']]))
               for r in resources]
    return fingerprint([tasks, summary]), summary, resources


def same(parent, name, old):
    require(stamp(os.stat(name, dir_fd=parent, follow_symlinks=False)) == old, 'changed-since-preview')


def quarantine_file(fd, name, old, vault):
    # Claim the current directory entry before unlinking. A replacement between
    # stat and rename is preserved for recovery, never unlinked by its old name.
    handle = os.open(name, FILE, dir_fd=fd)
    try:
        require(stamp(os.fstat(handle)) == old, 'changed-file')
        dest = uuid.uuid4().hex
        os.rename(name, dest, src_dir_fd=fd, dst_dir_fd=vault)
        moved = stamp(os.stat(dest, dir_fd=vault, follow_symlinks=False))
        require(moved == stamp(os.fstat(handle)) and moved[:5] == old[:5] and moved[6:] == old[6:],
                'unexpected-quarantined-file')
        exclusive_writer()
        same(vault, dest, moved)
        os.unlink(dest, dir_fd=vault)
        require(os.fstat(handle).st_nlink == 0, 'file-postcheck-failed')
    finally:
        os.close(handle)


def empty(fd, rows, check_root, vault):
    for r in rows:
        name = r['name']
        check_root()
        same(fd, name, r['stamp'])
        if 'children' in r:
            child = below(fd, name, private=False)
            try:
                require(stamp(os.fstat(child)) == r['stamp'], 'changed-child')
                empty(child, r['children'], check_root, vault)
                check_root()
                exclusive_writer()
                require(identity(os.stat(name, dir_fd=fd, follow_symlinks=False)) == r['stamp'][:2],
                        'replaced-child')
                os.rmdir(name, dir_fd=fd)
            finally:
                os.close(child)
        else:
            quarantine_file(fd, name, r['stamp'], vault)
    require(not os.listdir(fd), 'unexpected-entry')


def cleanup(args, main, cwd, base, store, fd, tasks):
    t = tasks[args.task_id]
    require(t['worktree'] == str(cwd), 'wrong-worktree')
    require(not t.get('pendingPlan'), 'manual-recovery-required')
    if t['status'] == 'reclaimed':
        return dict(mode='already-reclaimed', taskId=args.task_id, removed=[])
    if args.apply:
        require(args.plan and re.fullmatch('[a-f0-9]{64}', args.plan) and
                args.authorize == f'reclaim-{args.task_id}', 'explicit-approval-required')
    try:
        plan, summary, resources = snapshot(main, base, store, tasks, t)
    except ValueError as exc:
        if args.apply:
            raise
        return dict(mode='dry-run', taskId=args.task_id, eligible=[], blocked=str(exc))
    if not args.apply:
        return dict(mode='dry-run', taskId=args.task_id, plan=plan, eligible=summary)
    require(plan == args.plan, 'stale-plan')
    exclusive_writer()
    journal = below(store, 'journal', True)
    event = dict(plan=plan, taskId=args.task_id, targets=summary, status='started',
                 at=dt.datetime.now(dt.timezone.utc).isoformat())
    atomic(journal, plan + '.json', event)
    t.update(status='retained', reclaimable=False, pendingPlan=plan)
    atomic(fd, args.task_id + '.json', t)
    event['completed'] = []
    for r in resources:
        path = Path(r['path'])
        parent, leaf = r['parent'], r['leaf']

        def check_root():
            require(path.resolve(strict=True) == path and
                    identity(os.lstat(path)) == r['stamp'][:2] and
                    identity(os.lstat(path.parent)) == identity(os.fstat(parent)), 'replaced-root')

        check_root()
        check_git(main, path)
        paths, incomplete = processes()
        require(not incomplete and not busy(paths, str(path.parent)), 'process-check-failed')
        same(parent, path.name, r['stamp'])
        require(inventory(main, leaf, path.name) == r['rows'], 'inventory-changed')
        vault_name = 'quarantine-' + uuid.uuid4().hex
        os.mkdir(vault_name, 0o700, dir_fd=parent)
        vault = below(parent, vault_name)
        event.update(current=str(path), quarantine=vault_name)
        atomic(journal, plan + '.json', event)
        empty(leaf, r['rows'], check_root, vault)
        exclusive_writer()
        require(not os.listdir(vault) and identity(os.fstat(vault)) ==
                identity(os.stat(vault_name, dir_fd=parent, follow_symlinks=False)), 'vault-changed')
        os.rmdir(vault_name, dir_fd=parent)
        check_root()
        exclusive_writer()
        os.rmdir(path.name, dir_fd=parent)
        require(os.fstat(leaf).st_nlink == 0 and not os.listdir(parent)
                and identity(os.lstat(path.parent)) == identity(os.fstat(parent)), 'postcheck-failed')
        exclusive_writer()
        os.rmdir(path.parent.name, dir_fd=r['pool'])
        require(os.fstat(parent).st_nlink == 0 and not os.path.lexists(path.parent), 'postcheck-failed')
        event['completed'].append(str(path))
        event.update(current=None, quarantine=None)
        atomic(journal, plan + '.json', event)
    del t['pendingPlan']
    t.update(status='reclaimed', reclaimable=False, lastActiveAt=dt.datetime.now(dt.timezone.utc).isoformat())
    for r in t['resources']:
        if 'allocation' in r:
            r['released'] = True
    atomic(fd, args.task_id + '.json', t)
    event.update(status='reclaimed', finished=t['lastActiveAt'])
    atomic(journal, plan + '.json', event)
    return event
