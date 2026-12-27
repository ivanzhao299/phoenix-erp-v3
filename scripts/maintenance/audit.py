"""Read-only project inventory, worktree checks and retention review."""
import argparse
import collections
import datetime as dt
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from common import busy, context, git, processes, require
from registry import archived

GIB = 2**30
NOW = time.time()
POLICY = json.loads((HERE / 'policy.json').read_text())


def space(path):
    s = os.statvfs(path)
    return dict(total=s.f_blocks*s.f_frsize, free=s.f_bavail*s.f_frsize,
                used=(s.f_blocks-s.f_bfree)*s.f_frsize)


def windows():
    try:
        for line in Path('/proc/self/mountinfo').read_text().splitlines():
            if line.split()[4] == '/mnt/c' and re.search(r' - (9p|drvfs) [Cc]:', line):
                return space('/mnt/c')
    except OSError:
        pass
    return None


def trees():
    result = []
    for block in git('worktree', 'list', '--porcelain', '-z').strip('\0').split('\0\0'):
        attrs = dict((s.partition(' ')[0], s.partition(' ')[2]) for s in block.split('\0'))
        result.append(dict(path=attrs['worktree'], head=attrs.get('HEAD'), branch=attrs.get('branch'),
                           locked='locked' in attrs, prunable='prunable' in attrs))
    return result


def registry():
    output = subprocess.run([sys.executable, '-IB', HERE/'registry.py', 'list'], capture_output=True, timeout=20)
    require(output.returncode == 0, 'registry-unavailable')
    return json.loads(output.stdout)


def age(date):
    return round((NOW - dt.datetime.fromisoformat(date).timestamp()) / 86400, 3)


def status_counts(path):
    fields = iter(git('status', '--porcelain=v1', '-uall', '--ignored=matching', '-z', cwd=path).split('\0'))
    counts = collections.Counter()
    for item in fields:
        if not item:
            continue
        code = item[:2]
        counts[{'!!': 'ignored', '??': 'untracked'}.get(code, 'modified')] += 1
        if 'R' in code or 'C' in code:
            next(fields)
    return dict(modified=counts['modified'], ignored=counts['ignored'], untracked=counts['untracked'])


def archives_intact(task, main):
    try:
        proofs = {r['path']: r for r in task['resources'] if r['kind'] in ('report', 'evidence')}
        return bool(task['evidence']) and proofs[task['report']]['kind'] == 'report' and all(
            proofs[p]['kind'] == 'evidence' for p in task['evidence']) and all(
            archived(p, main) == r['stamp'] for p, r in proofs.items())
    except (KeyError, OSError, TypeError, ValueError):
        return False


def worktree(t, main, cwd, ref, tasks, paths, partial, sizes):
    p = t['path']
    managed = '/.codex/worktrees/' in p or '/.agents/worktrees/' in p
    claims = [x for x in tasks if x['worktree'] == p or any(r['path'] == p for r in x['resources'])]
    active = any(x['status'] in ('active', 'testing') for x in claims)
    pending = any(x['status'] == 'pending_acceptance' for x in claims)
    released = len(claims) == 1 and all(
        x['status'] == 'completed' and x['reclaimable'] and x['verified'] and x['acceptance'] == 'accepted'
        and archives_intact(x, main) and age(x['lastActiveAt']) >= POLICY['reviewDays']['worktree']
        and any(r['kind'] == 'worktree' and r['exclusive'] and r['path'] == p and not r['initialExists']
                for r in x['resources']) for x in claims)
    size = sizes.get(p, {})
    t.update(allocated=size.get('allocated'), logical=size.get('logical'), directoryMtime=size.get('mtime'),
             desktopOrAgentPath=managed, processSeen=busy(paths, p), registered=len(claims),
             taskActivity=max((x['lastActiveAt'] for x in claims), default=None),
             evidence='archiveChecked' if claims and all(archives_intact(x, main) for x in claims)
             else 'unknown', activeTask=active, pending=pending)
    try:
        require(Path(p).resolve(strict=True) == Path(p) and git('rev-parse', '--show-toplevel', cwd=p) == p
                and git('rev-parse', '--path-format=absolute', '--git-common-dir', cwd=p) == str(main/'.git')
                and t['head'] == git('rev-parse', 'HEAD', cwd=p), 'invalid-tree')
        t.update(status_counts(p))
        t['lastCommit'] = git('show', '-s', '--format=%cI', t['head'], cwd=main)
        t['submodules'] = any(s.startswith('160000 ') for s in git('ls-files', '-s', '-z', cwd=p).split('\0'))
        t['uniqueCommits'] = int(git('rev-list', '--count', ref + '..' + t['head'], cwd=main))
        code = subprocess.run(['git', '--no-optional-locks', 'merge-base', '--is-ancestor', t['head'], ref],
                              cwd=main, timeout=30, capture_output=True).returncode
        require(code in (0, 1) and (code == 0) == (t['uniqueCommits'] == 0), 'ancestry-unknown')
        t['merged'] = code == 0
    except (OSError, ValueError, subprocess.SubprocessError, StopIteration):
        t['checkFailed'] = True
    if managed or t['locked'] or t['prunable'] or p in (str(cwd), str(main)) or t.get('submodules'):
        state = 'PROTECTED'
    elif active or t['processSeen']:
        state = 'ACTIVE'
    elif pending:
        state = 'PENDING_ACCEPTANCE'
    elif t.get('checkFailed'):
        state = 'REVIEW_REQUIRED'
    elif t['modified'] or t['untracked']:
        state = 'DIRTY'
    elif not t['merged']:
        state = 'UNMERGED'
    elif t['ignored'] or partial or not released or not size:
        state = 'REVIEW_REQUIRED'
    else:
        state = 'RECLAIMABLE'
    t['classification'] = state
    return t


def scan(args, main, entries):
    if args.from_stdin:
        data = json.load(sys.stdin)
        require(any(v['path'] == str(main) and v['kind'] == 'project' for v in data['views']), 'wrong-snapshot')
        return data
    seconds = args.timeout or (1200 if args.deep else 15)
    request = dict(root=str(main), trees=[t['path'] for t in entries], seconds=seconds, top=args.top)
    result = subprocess.run([sys.executable, '-IB', HERE/'scan.py'], input=json.dumps(request).encode(),
                            stdout=subprocess.PIPE, check=True, timeout=seconds+40)
    return json.loads(result.stdout)


def order(rows):
    return sorted(rows, key=lambda v: v.get('allocated') or 0, reverse=True)


def alerts(totals, win):
    result = {}
    for k, (warn, critical) in POLICY['gib'].items():
        low = k == 'windowsFree'
        value = (win or {}).get('free') if low else totals.get(k, {}).get('allocated')
        if value is None:
            level = 'unknown'
        else:
            v = value/GIB
            level = ('critical' if v < critical else 'warning' if v < warn else 'ok') if low else (
                'critical' if v >= critical else 'warning' if v >= warn else 'ok')
        result[k] = level
    return result


def review(tasks):
    rows = []
    for t in tasks:
        for r in t['resources']:
            if r['released']:
                continue
            days = POLICY['reviewDays'].get(r['kind'])
            expired = r['expiresAt'] and age(r['expiresAt']) >= 0
            due = t['status'] == 'completed' and days is not None and age(r['lastUsedAt']) >= days
            rows.append(dict(taskId=t['taskId'], status=t['status'], kind=r['kind'], path=r['path'],
                             review=bool(expired or due), days=days, ageDays=age(r['lastUsedAt'])))
    return rows


def report(args):
    main, cwd = context()
    entries = trees()
    tasks = registry()
    disk = scan(args, main, entries)
    win = windows()
    views = order(disk.pop('views'))
    candidates = order(disk.pop('candidates'))
    disk['totals'] = dict(sorted(disk['totals'].items(), key=lambda pair: -pair[1]['allocated']))
    disk['largest'] = views[:args.top]
    disk['perKind'] = {k: [v for v in views if v['kind'] == k][:args.top] for k in disk['totals']}
    disk['partial'] = disk['timedOut'] or any(k != 'duplicateLinks' for k in disk['errors'])
    data = dict(at=dt.datetime.now(dt.timezone.utc).isoformat(), root=str(main), linux=space(main),
                windows=win, alerts=alerts(disk['totals'], win), disk=disk, treeCount=len(entries),
                mode='snapshot' if args.from_stdin else 'deep' if args.deep else 'quick')
    if disk['partial']:
        for k in data['alerts']:
            if k != 'windowsFree' and data['alerts'][k] == 'ok':
                data['alerts'][k] = 'unknown'
    sizes = {v['path']: v for v in views if v.get('worktree')}
    if args.command == 'report':
        data['worktrees'] = order([dict(path=t['path'], allocated=sizes.get(t['path'], {}).get('allocated'),
                                        logical=sizes.get(t['path'], {}).get('logical')) for t in entries])
        return data
    ref = git('rev-parse', '--verify', '--end-of-options', args.retain + '^{commit}', cwd=main)
    paths, partial = processes()
    for i, t in enumerate(entries):
        if i % 10 == 0:
            print(f'Git {i+1}/{len(entries)}', file=sys.stderr)
        worktree(t, main, cwd, ref, tasks, paths, partial or disk['partial'] or args.from_stdin, sizes)
    data.update(retain=args.retain, retainHead=ref, processVisibilityIncomplete=partial,
                worktrees=order(entries), classes=collections.Counter(t['classification'] for t in entries),
                inventoryChanged=trees() != [{k: t[k] for k in ('path', 'head', 'branch', 'locked', 'prunable')}
                                              for t in entries], resources=review(tasks))
    if args.command == 'audit':
        data['environments'] = [
            dict(v, ageDays=round((NOW-v['mtime'])/86400, 1), processSeen=busy(paths, v['path']),
                 registered=any(r['path'] == v['path'] for t in tasks for r in t['resources']),
                 reviewOnly=True)
            for v in views if v['kind'] == 'environment']
        by_tree = {t['path']: t for t in entries}
        estimates = collections.Counter()
        for row in candidates:
            t = by_tree.get(row['worktree'], {})
            row['classification'] = t.get('classification', 'REVIEW_REQUIRED')
            if row['kind'] == '.next/cache':
                risk = 'cache'
            elif row['kind'] in ('node_modules', '.next'):
                risk = 'dependenciesOrBuild'
            else:
                risk = 'otherBuild'
            row.update(risk=risk, processSeen=busy(paths, row['scope']), autoDelete=False)
            estimates[risk] += row['allocated']
        data.update(candidates=candidates, reviewUpperBounds=estimates, authorizedBytes=0)
    return data


def gib(n):
    return '未知' if n is None else f'{n/GIB:.3f}'


def markdown(data):
    print('# Phoenix ERP 开发环境巡检\n')
    print(data['at'], data['mode'], '部分统计' if data['disk']['partial'] else '扫描完成')
    print('\nLinux 可用', gib(data['linux']['free']), 'GiB，Windows C 可用',
          gib((data['windows'] or {}).get('free')), 'GiB。分类和父子目录不可相加。')
    print('\n预警', json.dumps(data['alerts']), '扫描异常及去重', json.dumps(data['disk']['errors']))
    if 'reviewUpperBounds' in data:
        print('\n候选上限（GiB）', {k: gib(v) for k, v in data['reviewUpperBounds'].items()})
    if 'classes' in data:
        print('\n工作树', json.dumps(data['classes']), '进程可见性受限', data['processVisibilityIncomplete'],
              '清单变化', data['inventoryChanged'], '保留提交', data['retainHead'])
    for title, rows in [('分类', [dict(kind=k, **v) for k, v in data['disk']['totals'].items()]),
                        ('Top N', data['disk']['largest']), ('工作树', data['worktrees']),
                        ('到期复核', [v for v in data.get('resources', []) if v['review']]),
                        ('候选上限，仅供复核，授权回收量为零', data.get('candidates', []))]:
        if not rows:
            continue
        print(f'\n## {title}\n\n|类型或状态|实际 GiB|逻辑 GiB|位置|\n|---|---:|---:|---|')
        for v in rows:
            path = json.dumps(v.get('path', ''), ensure_ascii=False).replace('|', '&#124;').replace('`', '&#96;')
            label = v.get('classification', v.get('kind', ''))
            print(f"|{label}|{gib(v.get('allocated'))}|{gib(v.get('logical'))}|`{path}`|")


def run():
    p = argparse.ArgumentParser(allow_abbrev=False)
    p.add_argument('command', choices=('report', 'audit', 'worktrees'))
    mode = p.add_mutually_exclusive_group()
    for opt in ('deep', 'quick', 'from-stdin'):
        mode.add_argument('--' + opt, action='store_true')
    p.add_argument('--top', type=int, default=20)
    p.add_argument('--timeout', type=int)
    p.add_argument('--retain', default='origin/main')
    p.add_argument('--format', choices=('json', 'md'), default='json')
    args = p.parse_args()
    require(0 < args.top <= 1000 and (args.timeout is None or 0 < args.timeout <= 7200), 'invalid-limit')
    data = report(args)
    if args.format == 'md':
        markdown(data)
    else:
        print(json.dumps(data, ensure_ascii=True))


if __name__ == '__main__':
    try:
        run()
    except Exception as exc:
        print(json.dumps(dict(blocked=True, reason=type(exc).__name__)))
        sys.exit(1)
