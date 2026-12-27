"""Repo-local, single-writer task registry. All mutations run under the same flock."""
import argparse
import datetime as dt
import fcntl
import json
import os
import re
import stat
import sys
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from common import ID, UID, FILE, below, busy, context, git, identity, processes, read_json, require, session_file

STATES = ('active', 'testing', 'pending_acceptance', 'completed', 'failed', 'interrupted', 'retained', 'reclaimed')
KINDS = ('directory', 'worktree', 'build', 'dependencies', 'service', 'container', 'port',
         'environment', 'history', 'log', 'intermediate', 'evidence', 'report')
SLOTS = {'.next': 'build', 'node_modules': 'dependencies', 'cache': 'build', 'intermediate': 'intermediate'}
NOW = dt.datetime.now(dt.timezone.utc).isoformat()
STATE = '.phoenix-maintenance'


def atomic(fd, name, data):
    temp = '.write-' + uuid.uuid4().hex
    with os.fdopen(os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600, dir_fd=fd), 'w') as f:
        json.dump(data, f, ensure_ascii=False, allow_nan=False)
        f.flush()
        os.fsync(f)
    os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
    os.fsync(fd)


def valid_path(value):
    return (isinstance(value, str) and value.startswith('/') and str(Path(value)) == value
            and not value.startswith('//') and '..' not in Path(value).parts
            and not re.search(r'[\x00-\x1f\\?=#@]|://|(?:password|token|secret)[=:]', value, re.I))


def archived(path, main):
    p = Path(path)
    require(valid_path(path) and p.is_relative_to(main / STATE / 'reports') and
            p.resolve(strict=True) == p, 'archive-outside-private-reports')
    with os.fdopen(os.open(p, FILE)) as f:
        st = os.fstat(f.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_uid == UID and st.st_size > 0
                and st.st_nlink == 1, 'invalid-evidence')
        return [*identity(st), st.st_size, st.st_ctime_ns]


def records(fd, main, cleaning):
    tasks = {}
    for name in sorted(os.listdir(fd)):
        if re.fullmatch(r'[.]write-[a-f0-9]{32}', name):
            require(not cleaning, 'orphaned-write')
            print('registry: orphaned write, cleanup disabled', file=sys.stderr)
            continue
        require(name.endswith('.json') and ID.fullmatch(name[:-5]), 'unexpected-registry-entry')
        t = read_json(fd, name)
        require(t['schemaVersion'] == 1 and t['taskId'] == name[:-5] and t['root'] == str(main)
                and t['status'] in STATES and valid_path(t['worktree'])
                and type(t['resources']) is list and type(t['evidence']) is list
                and t['acceptance'] in ('pending', 'accepted') and type(t['reclaimable']) is bool,
                'corrupt-registry')
        for r in t['resources']:
            require(r['kind'] in KINDS and type(r['exclusive']) is bool and type(r['released']) is bool
                    and (valid_path(r['path']) if r['kind'] not in ('port', 'service', 'container')
                         else ID.fullmatch(r['path'])), 'invalid-resource')
        tasks[t['taskId']] = t
    return tasks


def flags(t):
    return dict(verified=t['verified'], archived=bool(t['evidence']), reported=bool(t['report']),
                acceptance=t['acceptance'], status=t['status'],
                outstanding=[r['kind'] for r in t['resources'] if not r['released']
                             and r['kind'] not in ('report', 'evidence')])


def allocate(main, base, store, t, slot):
    require(slot in SLOTS, 'unknown-slot')
    tmp = below(base, 'tmp', True, False)
    pool = below(tmp, 'phoenix-tasks', True)
    name = t['taskId'] + '-' + uuid.uuid4().hex
    os.mkdir(name, 0o700, dir_fd=pool)
    folder = below(pool, name)
    os.mkdir(slot, 0o700, dir_fd=folder)
    leaf = below(folder, slot)
    path = str(main / 'tmp' / 'phoenix-tasks' / name / slot)
    receipt = dict(taskId=t['taskId'], slot=slot, path=path,
                   ids=[identity(os.fstat(fd)) for fd in (base, tmp, pool, folder, leaf)])
    receipts = below(store, 'receipts', True)
    atomic(receipts, name + '.json', receipt)
    return dict(kind=SLOTS[slot], path=path, exclusive=True, initialExists=False, allocation=name)


def task_change(args, main, cwd, base, store, tasks):
    key = args.task_id
    action = args.action
    if action == 'start':
        require(key not in tasks, 'duplicate-id')
        reports = below(store, 'reports', True)
        below(reports, key, True)
        head = git('rev-parse', 'HEAD')
        status = git('status', '--porcelain=v1', '-uall', '-z')
        space = os.statvfs(main)
        return dict(schemaVersion=1, taskId=key, archiveDir=str(main / STATE / 'reports' / key), root=str(main), repository=main.name, worktree=str(cwd),
                    branch=git('rev-parse', '--abbrev-ref', 'HEAD'), owner='codex', createdAt=NOW,
                    status='active', acceptance='pending', reclaimable=False, resources=[], verified=False,
                    evidence=[], report=None, baseline=dict(head=head, dirty=bool(status),
                    worktrees=git('worktree', 'list', '--porcelain', '-z').count('worktree '),
                    available=space.f_bavail * space.f_frsize,
                    existing=[d for d in ('node_modules', 'apps/web/.next', 'tmp', '.tmp') if (cwd/d).exists()]))
    t = tasks[key]
    require(not t.get('pendingPlan'), 'manual-recovery-required')
    require(t['worktree'] == str(cwd) and t['status'] != 'reclaimed', 'wrong-worktree-or-terminal')
    if action == 'status':
        require(args.status in STATES[:-1], 'invalid-status')
        t.update(status=args.status, verified=args.verified, reclaimable=args.reclaimable,
                 acceptance='accepted' if args.accepted else 'pending')
        if args.reclaimable:
            require(args.status == 'completed' and args.accepted and args.verified and
                    t['evidence'] and t['report'], 'missing-closeout')
            for r in t['resources']:
                if not r['released'] and r['kind'] not in ('report', 'evidence'):
                    require(r['exclusive'] and ('allocation' in r or r['kind'] == 'worktree'),
                            'unreleased-resource')
    elif action in ('touch', 'release'):
        item, = [r for r in t['resources'] if r['path'] == args.path]
        require('allocation' not in item or action == 'touch', 'managed-resource')
        item.update(lastUsedAt=NOW, released=action == 'release')
        t['reclaimable'] = False
    else:
        require(t['status'] in ('active', 'testing', 'pending_acceptance'), 'not-active')
        if action == 'allocate':
            r = allocate(main, base, store, t, args.slot)
        else:
            require(args.kind in KINDS and args.path, 'missing-resource')
            if args.kind in ('service', 'container', 'port'):
                require(ID.fullmatch(args.path) and (args.kind != 'port' or
                        (args.path.isdigit() and 1 <= int(args.path) <= 65535)), 'invalid-service-id')
            else:
                require(valid_path(args.path) and str(Path(args.path).resolve(strict=True)) == args.path,
                        'invalid-resource-path')
            r = dict(kind=args.kind, path=args.path, exclusive=args.exclusive, initialExists=not args.new)
            if args.kind in ('report', 'evidence'):
                r['stamp'] = archived(args.path, main)
                if args.kind == 'report':
                    t['report'] = args.path
                else:
                    t['evidence'].append(args.path)
        require(all(x['path'] != r['path'] for x in t['resources']), 'duplicate-resource')
        if args.expires:
            require(dt.datetime.fromisoformat(args.expires).tzinfo, 'timezone-required')
        r.update(createdAt=NOW, lastUsedAt=NOW, released=False, expiresAt=args.expires)
        t['resources'].append(r)
    return t


def run():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument('action', choices=['start', 'add', 'allocate', 'touch', 'release', 'status',
                                          'check', 'list', 'inspect', 'cleanup'])
    for opt in ['task-id', 'status', 'kind', 'path', 'slot', 'expires', 'plan', 'authorize']:
        parser.add_argument('--' + opt)
    for flag in ['apply', 'dry-run', 'verified', 'accepted', 'reclaimable', 'exclusive', 'new']:
        parser.add_argument('--' + flag, action='store_true')
    args = parser.parse_args()
    main, cwd = context()
    base = os.open(main, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    read = args.action in ('check', 'list', 'inspect') or (args.action == 'cleanup' and not args.apply)
    require(not args.apply or args.action == 'cleanup' and not args.dry_run, 'conflicting-mode')
    if args.action not in ('list', 'inspect') and not (args.action == 'cleanup' and not args.apply and not args.task_id):
        require(args.task_id and ID.fullmatch(args.task_id), 'invalid-task-id')
    require(not args.dry_run or args.action == 'cleanup', 'invalid-mode')
    if not read:
        require(not args.dry_run and git('check-ignore', '--', STATE + '/tasks/x.json', cwd=main)
                and not git('ls-files', '--', STATE, cwd=main), 'state-not-ignored')
    if read and STATE not in os.listdir(base):
        tasks = {}
        store = None
    else:
        store = below(base, STATE, not read)
        fcntl.flock(store, (fcntl.LOCK_SH if read else fcntl.LOCK_EX) | fcntl.LOCK_NB)
        if read and 'tasks' not in os.listdir(store):
            tasks = {}
        else:
            fd = below(store, 'tasks', not read)
            tasks = records(fd, main, args.action == "cleanup")
    if args.action == 'list':
        return list(tasks.values())
    if args.action == 'inspect':
        paths, incomplete = processes()
        trees = [s[9:] for s in git('worktree', 'list', '--porcelain', '-z').split('\0') if s.startswith('worktree ')]
        return dict(tasks=list(tasks.values()), incomplete=incomplete,
                    busy=[p for p in trees if busy(paths, p)])
    if args.action == 'check':
        t = tasks[args.task_id]
        for r in t['resources']:
            if r['kind'] in ('report', 'evidence'):
                require(archived(r['path'], main) == r['stamp'], 'archive-changed')
        return flags(t)
    if args.action == 'cleanup':
        if not args.task_id:
            return dict(mode='dry-run', tasks={k: flags(t) for k, t in tasks.items()})
        require(args.task_id in tasks, 'unknown-task')
        from reclaim import cleanup
        return cleanup(args, main, cwd, base, store, fd, tasks)
    t = task_change(args, main, cwd, base, store, tasks)
    t['lastActiveAt'] = NOW
    atomic(fd, args.task_id + '.json', t)
    thread = os.environ.get('CODEX_THREAD_ID')
    if thread and ID.fullmatch(thread):
        atomic(below(store, 'sessions', True), session_file(thread), dict(taskId=args.task_id))
    return t


if __name__ == '__main__':
    try:
        print(json.dumps(run(), ensure_ascii=False))
    except Exception as exc:
        reason = str(exc) if type(exc) is ValueError and re.fullmatch('[a-z-]+', str(exc)) else type(exc).__name__
        print(json.dumps(dict(blocked=True, reason=reason)))
        sys.exit(1)
