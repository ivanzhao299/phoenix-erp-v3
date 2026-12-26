"""3A-0 metadata only. No allocation, removal, arbitrary path or glob input."""
import hashlib
import json
import os
import stat
from contextlib import ExitStack
from pathlib import Path

from common import DIRECTORY, UID, git, identity, mount_id, require

TREE = '.worktrees/biz-purchase-20261226'
BRANCH = 'codex/biz-purchase-20261226'
CACHE = 'apps/web/.next/cache'
PACKS = (
    'webpack/client-production/0.pack',
    'webpack/client-production/index.pack',
    'webpack/edge-server-production/0.pack',
    'webpack/edge-server-production/index.pack',
    'webpack/server-production/0.pack',
    'webpack/server-production/index.pack',
)
STATES = ('.previewinfo', '.rscinfo', '.tsbuildinfo')
INPUTS = ('pnpm-lock.yaml', 'apps/web/package.json', 'apps/web/next.config.ts')
SOURCE = 'phase3a-20261227-0601'
# Content-addressed prior pilot evidence. Never derive a larger scope from a new manifest.
EVIDENCE = {
    'review-only.json': '4d0ffae7f3db11eaedbed1401c0e56eaf92fd0ea8396a6a3149f02125b1fba9e',
    'first.json': '4e46ef7b726e766cdc11e22cb2aa21da2d450ae37d64ae202bc542a96f1052ad',
    'second.json': '3b4e2316362701a7a8f9125c376418a8831c31b3ddca77bc5feb77338ec52f16',
}


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'),
                                     allow_nan=False).encode()).hexdigest()


def open_at(stack, base, name, flags):
    require(name not in ('', '.', '..') and '/' not in name, 'invalid-component')
    fd = os.open(name, flags | os.O_NOFOLLOW, dir_fd=base)
    stack.callback(os.close, fd)
    require(mount_id(fd) == mount_id(base), 'mount-boundary')
    return fd


def read_baseline(main):
    """Only read the three pinned, private reports, never a cache file."""
    with ExitStack() as stack:
        fd = os.open(main, DIRECTORY)
        stack.callback(os.close, fd)
        for name in ('.phoenix-maintenance', 'reports', SOURCE):
            fd = open_at(stack, fd, name, DIRECTORY)
            st = os.fstat(fd)
            require(st.st_uid == UID and not st.st_mode & 0o077, 'unsafe-evidence-directory')
        reports = []
        for name, checksum in EVIDENCE.items():
            handle = open_at(stack, fd, name, os.O_RDONLY | os.O_NONBLOCK)
            st = os.fstat(handle)
            require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == UID
                    and not st.st_mode & 0o077 and st.st_size < 2**20, 'unsafe-evidence')
            with os.fdopen(os.dup(handle), 'rb') as f:
                raw = f.read(2**20)
            require(hashlib.sha256(raw).hexdigest() == checksum, 'changed-evidence')
            reports.append(json.loads(raw))
    review, first, second = reports
    require(review['reviewOnly'] is True and review['applyAuthorized'] is False, 'wrong-evidence')
    item, = [r for r in review['items'] if r['pr'] == 721]
    path = main / TREE / CACHE
    require(item['path'] == item['realpath'] == str(path) and item['worktree'] == str(main/TREE)
            and item['branch'] == BRANCH and item['approvedBytes'] == 0, 'wrong-pilot')
    require(sorted(r['path'] for r in item['files'] if r['class'] == 'B')
            == sorted(str(path/p) for p in PACKS), 'wrong-scope')
    a, = [r for r in first['rows'] if r['path'] == str(path)]
    b, = [r for r in second['rows'] if r['path'] == str(path)]
    require(a == b and b['head'] == item['head'] and first['retain'] == second['retain'],
            'unstable-baseline')
    return dict(head=item['head'], branch=BRANCH, merge=item['merge'], retain=second['retain'],
                directoryId=b['directoryId'], files={f['rel']: f for f in b['files']},
                source=SOURCE, digests=EVIDENCE)


def metadata(fd):
    s = os.fstat(fd)
    return dict(dev=s.st_dev, ino=s.st_ino, mountId=mount_id(fd), mode=stat.S_IMODE(s.st_mode),
                uid=s.st_uid, gid=s.st_gid, links=s.st_nlink, size=s.st_size, blocks512=s.st_blocks,
                allocated=s.st_blocks*512, mtimeNs=s.st_mtime_ns, ctimeNs=s.st_ctime_ns)


def owner(fd):
    st = os.fstat(fd)
    require(st.st_uid == UID and not st.st_mode & 0o022, 'unsafe-owner-or-permissions')
    return st


def cache_inventory(main):
    """Pin every directory. All leaf handles use O_PATH, including hidden state."""
    tree = main / TREE
    path = tree / CACHE
    require(main.resolve(strict=True) == main, 'noncanonical-root')
    rows, directories, ancestors = {}, {}, {}
    with ExitStack() as stack:
        fd = os.open(main, DIRECTORY)
        stack.callback(os.close, fd)
        owner(fd)
        for part in (Path(TREE)/CACHE).parts:
            fd = open_at(stack, fd, part, DIRECTORY)
            st = owner(fd)
            ancestors[part] = [*identity(st), mount_id(fd), st.st_mode, st.st_uid, st.st_gid]
        cache_id = identity(os.fstat(fd))

        def walk(parent, prefix):
            require(len(rows) + len(directories) <= 256 and len(Path(prefix).parts) <= 12,
                    'inventory-limit')
            before = metadata(parent)
            names = sorted(os.listdir(parent))
            require(len(names) <= 256, 'inventory-limit')
            directories[prefix] = before
            for name in names:
                rel = (prefix + '/' if prefix else '') + name
                with ExitStack() as sub:
                    leaf = open_at(sub, parent, name, os.O_PATH)
                    s = owner(leaf)
                    if stat.S_ISDIR(s.st_mode):
                        child = open_at(sub, parent, name, DIRECTORY)
                        require(metadata(leaf) == metadata(child), 'directory-replaced')
                        walk(child, rel)
                    else:
                        require(stat.S_ISREG(s.st_mode) and s.st_nlink == 1, 'link-or-special-file')
                        if rel in PACKS:
                            require(s.st_mode & 0o600 == 0o600 and not s.st_mode & 0o7111
                                    and s.st_size > 0, 'pack-permissions-or-size')
                        rows[rel] = dict(type='regular', **metadata(leaf))
            require(before == metadata(parent), 'inventory-race')

        walk(fd, '')
        require(path.resolve(strict=True) == path and identity(path.lstat()) == cache_id,
                'cache-root-changed')
    return dict(path=str(path), directoryId=cache_id, ancestors=ancestors,
                directories=directories, files=rows)


def check_reference(inventory, baseline):
    require(inventory['directoryId'] == baseline['directoryId'], 'cache-replaced')
    original = baseline['files']
    current = inventory['files']
    require(set(original) == set(current) and set(PACKS + STATES) <= set(current),
            'manifest-changed')
    for key, old in original.items():
        require(all(current[key][field] == old[field] for field in
                    ('dev', 'ino', 'size', 'allocated', 'links', 'mtimeNs', 'ctimeNs')),
                'historical-identity-changed')


def git_snapshot(main, baseline):
    tree = main / TREE
    require(tree.resolve(strict=True) == tree and (tree/'.git').is_file()
            and not (tree/'.git').is_symlink(), 'wrong-worktree')
    entries = git('worktree', 'list', '--porcelain', '-z', cwd=main).split('\0\0')
    record, = [x.split('\0') for x in entries if x.startswith('worktree '+str(tree)+'\0')]
    head = git('rev-parse', 'HEAD', cwd=tree)
    branch = git('symbolic-ref', '--short', 'HEAD', cwd=tree)
    common = main/'.git'
    admin = Path(git('rev-parse', '--absolute-git-dir', cwd=tree))
    require(head == baseline['head'] and branch == baseline['branch']
            and 'HEAD '+head in record and 'branch refs/heads/'+branch in record
            and not any(x.startswith(('locked', 'prunable')) for x in record), 'git-binding-changed')
    require(git('rev-parse', '--show-toplevel', cwd=tree) == str(tree)
            and git('rev-parse', '--path-format=absolute', '--git-common-dir', cwd=tree) == str(common)
            and admin.resolve(strict=True) == admin and admin.parent == common/'worktrees',
            'foreign-worktree')
    require(git('rev-parse', 'origin/main', cwd=main) == baseline['retain']
            and git('rev-parse', baseline['merge']+'^2', cwd=main) == head, 'retain-or-merge-changed')
    git('merge-base', '--is-ancestor', baseline['merge'], baseline['retain'], cwd=main)
    status = git('status', '--porcelain=v1', '-uall', '--ignored=matching', '-z', cwd=tree)
    require(all(line.startswith('!! ') for line in status.split('\0') if line), 'dirty-worktree')
    require(not git('ls-files', '-z', '--', CACHE, cwd=tree), 'tracked-cache')
    exact = [CACHE+'/'+p for p in PACKS]
    require(all(git('check-ignore', '--', p, cwd=tree) == p for p in exact),
            'not-ignored')
    inputs = {}
    for f in INPUTS:
        require((tree/f).resolve(strict=True) == tree/f and (tree/f).is_file()
                and git('ls-files', '--error-unmatch', '--', f, cwd=tree) == f, 'missing-build-input')
        inputs[f] = git('rev-parse', 'HEAD:'+f, cwd=tree)
    return dict(root=str(main), repositoryId=identity(common.stat()), mainId=identity(main.stat()),
                tree=str(tree), treeId=identity(tree.stat()), adminId=identity(admin.stat()),
                head=head, branch=branch, retain=baseline['retain'], merge=baseline['merge'],
                statusDigest=digest(status), clean=True, locked=False, inputs=inputs)
