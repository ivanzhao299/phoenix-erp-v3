"""Run with an empty test directory, isolated UID, mount propagation and PID tree."""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

if __name__ == '__main__':
    if len(sys.argv) != 1:
        raise SystemExit('the isolated suite accepts no arguments')
    root = Path(tempfile.mkdtemp(prefix='phoenix-history-', dir='/tmp'))
    original = root.stat()
    try:
        result = subprocess.run(['unshare', '--user', '--map-root-user', '--mount',
                                 '--propagation', 'private', '--pid', '--fork', '--mount-proc',
                                 sys.executable, '-IB', Path(__file__).resolve().with_name('test_history.py')],
                                cwd=root, env={'PATH': '/usr/bin:/bin'}, timeout=150)
        raise SystemExit(result.returncode)
    finally:
        if root.resolve() == root and os.path.samestat(root.lstat(), original):
            root.rmdir()  # Empty outer mountpoint only. Never recurse or force.
