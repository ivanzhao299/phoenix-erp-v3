"""Shared Linux checks, no command lines, environment dumps or file contents in reports."""
import json
import hashlib
import os
import re
import stat
import subprocess
from pathlib import Path

UID = os.getuid()
ID = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}')
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def session_file(session):
    require(isinstance(session, str) and ID.fullmatch(session), 'invalid-session')
    return hashlib.sha256(session.encode()).hexdigest() + '.json'


def git(*args, cwd=None):
    proc = subprocess.run(['git', '--no-optional-locks', '-c', 'core.fsmonitor=false', *args],
                          cwd=cwd, capture_output=True, timeout=45, check=False)
    require(proc.returncode == 0, 'git-check-failed')
    return proc.stdout.decode().rstrip('\n')


def context():
    cwd = Path(git('rev-parse', '--show-toplevel'))
    common = Path(git('rev-parse', '--path-format=absolute', '--git-common-dir'))
    main = common.parent
    require(common.name == '.git' and common.resolve(strict=True) == common and
            git('rev-parse', '--show-toplevel', cwd=main) == str(main), 'unsupported-repository')
    return main, cwd


def mount_id(fd):
    for line in Path(f'/proc/self/fdinfo/{fd}').read_text().splitlines():
        if line.startswith('mnt_id:'):
            return int(line.split()[1])
    raise ValueError('unknown-mount')


def below(parent, name, create=False, private=True):
    require(name not in ('', '.', '..') and '/' not in name, 'invalid-component')
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=parent)
        except FileExistsError:
            pass
    fd = os.open(name, DIRECTORY, dir_fd=parent)
    st = os.fstat(fd)
    require(st.st_uid == UID and not st.st_mode & (0o077 if private else 0o022)
            and mount_id(fd) == mount_id(parent), 'unsafe-directory')
    return fd


def identity(st):
    return [st.st_dev, st.st_ino]


def read_json(parent, name):
    fd = os.open(name, FILE, dir_fd=parent)
    with os.fdopen(fd) as f:
        st = os.fstat(fd)
        require(stat.S_ISREG(st.st_mode) and st.st_uid == UID and st.st_nlink == 1
                and not st.st_mode & 0o077 and st.st_size < 2**20, 'unsafe-record')
        return json.load(f)


def host_view():
    # Linux initial PID namespace. A nested /proc can silently omit holders.
    return (os.readlink('/proc/self/ns/pid') == 'pid:[4026531836]' and
            Path('/proc/1/comm').read_text().strip() in ('systemd', 'init') and
            not any('hidepid=' in line for line in Path('/proc/self/mountinfo').read_text().splitlines()
                    if line.split()[4] == '/proc'))


def exclusive_writer():
    """The invoking process chain must be the account's only execution context."""
    chain = set()
    pid = os.getpid()
    while pid:
        require(pid not in chain, 'invalid-parent-chain')
        chain.add(pid)
        parent = re.search(r'^PPid:\s+(\d+)', Path(f'/proc/{pid}/status').read_text(), re.M)
        require(parent, 'unknown-parent')
        pid = int(parent[1])
    for entry in Path('/proc').iterdir():
        if not entry.name.isdigit() or int(entry.name) in chain:
            continue
        try:
            status = (entry/'status').read_text()
        except (FileNotFoundError, ProcessLookupError):
            continue
        if re.search(r"^State:\s+Z", status, re.M):
            continue
        uids = re.search(r'^Uid:[ \t]+(.+)$', status, re.M)
        require(uids and str(UID) not in uids[1].split(), 'another-writer-possible')


def processes():
    paths = set()
    incomplete = not host_view()
    for proc in Path('/proc').iterdir():
        if not proc.name.isdigit() or int(proc.name) == os.getpid():
            continue
        try:
            info = (proc / 'status').read_text()
            if '\nState:\tZ' in info:
                continue
            # Foreign users cannot enter the 0700 pool. Privileged or inaccessible
            # processes might hold inherited descriptors, so fail closed on EACCES.
            for obj in [proc / 'cwd', proc / 'exe', *(proc / 'fd').iterdir()]:
                try:
                    path = os.readlink(obj)
                    if path.startswith('/'):
                        paths.add(path.removesuffix(' (deleted)'))
                except FileNotFoundError:
                    continue
            with (proc / 'maps').open() as mappings:
                for line in mappings:
                    parts = line.rstrip().split(maxsplit=5)
                    if len(parts) == 6 and parts[5].startswith('/'):
                        paths.add(parts[5].removesuffix(' (deleted)'))
        except (FileNotFoundError, ProcessLookupError):
            continue
        except (OSError, UnicodeError):
            incomplete = True
    return paths, incomplete


def overlaps(a, b):
    return a == b or a.startswith(b + '/') or b.startswith(a + '/')


def busy(paths, target):
    return any(p == target or p.startswith(target + '/') for p in paths)
