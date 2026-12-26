"""One metadata walk. Inclusive views overlap, allocated candidate buckets do not."""
import json
import os
import re
import stat
import sys
import time
import heapq
from collections import Counter, defaultdict

request = json.load(sys.stdin)
root = request['root']
trees = set(request['trees'])
start = time.monotonic()
deadline = start + request['seconds']
seen = set()
visited = set()
errors = Counter()
totals = defaultdict(Counter)
buckets = defaultdict(Counter)
views = []
count = 0
progress = start
timed_out = False
groups = {'.next', 'node_modules', 'dist', 'build', 'coverage', 'test-results',
          'playwright-report', 'blob-report', '.turbo', '.cache', 'out', 'artifacts'}
disk = ('.qcow', '.qcow2', '.vhd', '.vhdx', '.vmdk', '.img', '.vdi')
database = ('.sqlite', '.sqlite3', '.db', '.db-wal', '.db-shm', '.mdf', '.ibd', '.sql')
backup = ('.backup', '.bak', '.dump', '.sql.gz', '.dump.gz', '.sql.zst', '.sql.bz2')
archive = ('.zip', '.tar', '.tgz', '.tar.gz', '.xz', '.zst', '.7z', '.rar', '.gz')
protected = {'.git', '.phoenix-maintenance', 'migrations', 'pgdata', 'data', 'backups',
             'evidence', 'artifacts', 'acceptance', 'releases', 'rollback', 'volumes'}
with open('/proc/self/mountinfo') as f:
    mounts = {re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), l.split()[4]) for l in f}


def walk(path, st, active, bucket, guard, tree, scope):
    global count, progress, timed_out
    isdir = stat.S_ISDIR(st.st_mode)
    name = os.path.basename(path)
    kind = None
    if isdir:
        if path in visited or (path in mounts and path != root):
            errors['mountOrRepeat'] += 1
            return Counter()
        visited.add(path)
        if path in trees:
            tree = path
        if path == root:
            kind = 'project'
        elif path in (root + '/tmp', root + '/.tmp', root + '/.worktrees'):
            kind = name
        elif path.endswith('/.next/cache'):
            kind = '.next/cache'
        elif name in groups:
            kind = name
        elif os.path.dirname(path) in (root + '/tmp', root + '/.tmp', root + '/.worktrees'):
            kind = 'environment'
        if kind == 'environment' or path in trees:
            scope = path
        guard = guard or name.lower() in protected
        if not guard and kind in ('.next/cache', '.next', 'node_modules', 'dist', 'build', '.turbo', '.cache'):
            if not bucket or (bucket[0] == '.next' and kind == '.next/cache'):
                bucket = (kind, path, tree, scope)
    elif st.st_nlink > 1:
        key = (st.st_dev, st.st_ino)
        if key in seen:
            errors['duplicateLinks'] += 1
            return Counter()
        seen.add(key)

    size = Counter(allocated=st.st_blocks * 512, logical=st.st_size)
    if isdir:
        try:
            with os.scandir(path) as entries:
                for e in entries:
                    count += 1
                    if count % 2048 == 0:
                        now = time.monotonic()
                        if now >= deadline:
                            timed_out = True
                            break
                        if now - progress > 8:
                            print(f'scan {count} entries, {now-start:.0f}s', file=sys.stderr, flush=True)
                            progress = now
                    try:
                        child = walk(e.path, e.stat(follow_symlinks=False),
                                     active | {kind} if kind else active, bucket, guard, tree, scope)
                        size['allocated'] += child['allocated']
                        size['logical'] += child['logical']
                    except OSError as exc:
                        errors[str(exc.errno)] += 1
                    if timed_out:
                        break
        except OSError as exc:
            errors[str(exc.errno)] += 1
        if kind or path in trees:
            views.append(dict(path=path, kind=kind or 'worktree', worktree=path in trees,
                              mtime=st.st_mtime, **size))
    elif stat.S_ISREG(st.st_mode):
        lower = name.lower()
        if lower.endswith(disk):
            kind = 'virtualDisk'
        elif lower.endswith(backup):
            kind = 'backup'
        elif lower.endswith(database):
            kind = 'database'
        elif lower.endswith(archive):
            kind = 'archive'
        elif lower.endswith(('.log', '.log.1')):
            kind = 'log'
        elif lower.endswith(('.tsbuildinfo', '.tmp', '.temp')):
            kind = 'temporary'
        if kind in ('virtualDisk', 'backup', 'database', 'archive', 'log'):
            views.append(dict(path=path, kind=kind, mtime=st.st_mtime, **size))
        if (bucket and not guard and st.st_nlink == 1 and kind in (None, 'temporary')
                and not lower.startswith('.env') and not lower.endswith(('.pem', '.key', '.crt'))):
            buckets[bucket].update(size)
    if kind and kind not in active:
        totals[kind].update(size)
    return size


for base in [root] + sorted(trees - {root}, key=len):
    if base in visited or timed_out:
        continue
    if os.path.realpath(base) != base or (base != root and base.startswith(root + '/')):
        errors['unsafeOrMissingTree'] += 1
        continue
    try:
        walk(base, os.lstat(base), set(), None, False, base, base)
    except OSError as error:
        errors[str(error.errno)] += 1

# Retain only the largest paths per category. Historical environment roots and Git
# worktrees are needed for the lifecycle join even when outside Top N.
keep = [v for v in views if v.get('worktree') or v['kind'] == 'environment']
for kind in totals:
    keep.extend(heapq.nlargest(request['top'], (v for v in views if v['kind'] == kind
                and not v.get('worktree') and kind != 'environment'), key=lambda v: v['allocated']))
json.dump(dict(entries=count, seconds=round(time.monotonic()-start, 2), timedOut=timed_out,
               errors=errors, totals=totals, views=keep, candidates=[
                   dict(kind=k, path=p, worktree=t, scope=s, **v)
                   for (k, p, t, s), v in buckets.items()]), sys.stdout)
