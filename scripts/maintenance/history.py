"""Issue #721: a read-only review plan and revalidation. No execution verb."""
import argparse
import datetime as dt
import fcntl
import json
import os
import re
import sys
import time
import uuid
from contextlib import ExitStack
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import common
from common import DIRECTORY, overlaps, require
from history_scope import (CACHE, PACKS, TREE, cache_inventory, check_reference, digest,
                           git_snapshot, open_at, read_baseline)
from registry import records

LIFETIME = 1800
PURPOSE = 'webpack-production-build-cache'
CHECKS = ['revalidate-plan-id-and-expiry', 'repeat-git-and-full-cache-inventory',
          'check-source-reports-and-exact-scope', 'confirm-business-release-and-rebuild',
          'verify-independent-review-and-user-grant', 'prove-no-holders-and-fence-new-writers',
          'recheck-each-file-and-protected-state', 'stop-on-first-error-and-preserve-journal']


def claims(main):
    with ExitStack() as stack:
        root = os.open(main, DIRECTORY)
        stack.callback(os.close, root)
        state = open_at(stack, root, '.phoenix-maintenance', DIRECTORY)
        fcntl.flock(state, fcntl.LOCK_SH | fcntl.LOCK_NB)
        tasks = open_at(stack, state, 'tasks', DIRECTORY)
        for fd in [state, tasks]:
            st = os.fstat(fd)
            require(st.st_uid == os.getuid() and not st.st_mode & 0o077, 'unsafe-registry')
        target = str(main/TREE)
        matches = [t for t in records(tasks, main, True).values() if
                   t['worktree'] == target or t['worktree'].startswith(target+'/') or any(
                       r['path'].startswith('/') and overlaps(target, r['path']) for r in t['resources'])]
        # Any future provenance/approval bundle requires a fresh, separate review.
        require('history-721-approvals' not in os.listdir(state), 'external-approval-review-required')
        return dict(count=len(matches), fingerprint=digest(matches))


def process_id(proc):
    # Only numeric PID and kernel start time. No arguments, environment or command.
    return (int(proc.name), int((proc/'stat').read_bytes().rsplit(b') ', 1)[1].split()[19]))


def usage(main):
    tree = str(main/TREE)
    cache = tree+'/'+CACHE
    related, opaque = set(), set()
    file_holders = {cache+'/'+name: set() for name in PACKS}
    cache_holders = set()
    host = common.host_view()
    for proc in Path('/proc').iterdir():
        if not proc.name.isdecimal() or int(proc.name) == os.getpid():
            continue
        key = (int(proc.name), None)
        try:
            key = process_id(proc)
            if '\nState:\tZ' in (proc/'status').read_text():
                continue
            references = set()
            for obj in [proc/'cwd', proc/'exe', *(proc/'fd').iterdir()]:
                try:
                    references.add(os.readlink(obj))
                except FileNotFoundError:
                    continue
            with (proc/'maps').open() as mappings:
                for line in mappings:
                    parts = line.rstrip().split(maxsplit=5)
                    if len(parts) == 6:
                        references.add(parts[5])
            for name in references:
                path = name.removesuffix(' (deleted)')
                if path == tree or path.startswith(tree+'/'):
                    related.add((key, name))
                if path == cache or path.startswith(cache+'/'):
                    cache_holders.add(key)
                if path in file_holders:
                    file_holders[path].add(key)
            require(process_id(proc) == key, 'pid-reused')
        except (FileNotFoundError, ProcessLookupError):
            continue
        except (OSError, UnicodeError):
            opaque.add(key)
    try:
        common.exclusive_writer()
        peers = False
    except (OSError, ValueError):
        peers = True
    return dict(hostView=host, incomplete=not host or bool(opaque),
                otherWritersPossible=peers, worktreeObserved=bool(related),
                cacheObserved=bool(cache_holders), cacheHolderCount=len(cache_holders),
                perFileObserved={k: len(v) for k, v in file_holders.items()},
                holderFingerprint=digest(sorted(related)), inaccessibleCount=len(opaque),
                inaccessibleFingerprint=digest(sorted(opaque)), newWritesPrevented=False,
                desktopExclusivity='unproven')


def snapshot(main, baseline, observed, registration):
    inv = cache_inventory(main)
    check_reference(inv, baseline)
    git = git_snapshot(main, baseline)
    require(inv == cache_inventory(main), 'changed-during-check')
    files = inv['files']
    targets = [dict(relative=key, path=str(Path(inv['path'])/key),
                    realpath=str(Path(inv['path'])/key), purpose=PURPOSE, tracked=False,
                    ignored=True, **files[key]) for key in PACKS]
    protected = [dict(relative=k, **v) for k, v in files.items() if k not in PACKS]
    return dict(repository=git, priorReview=baseline['source'], evidence=baseline['digests'],
                task=dict(pr=721, business='D2 采购与应付', claims=registration),
                cache=inv['path'], ancestors=inv['ancestors'], directories=inv['directories'],
                files=targets, protected=protected, alwaysExcluded=['index.pack.old', 'all-directories',
                'anything-outside-six-paths'], allocated=sum(f['allocated'] for f in targets),
                rebuild=dict(basis='tracked-lockfile-web-manifest-config-and-webpack-layout',
                             coldBuildVerified=False), usage=observed)


def live_snapshot():
    main, cwd = common.context()
    require(cwd == main and Path.cwd() == main, 'main-checkout-required')
    baseline = read_baseline(main)
    before = usage(main)
    registered = claims(main)
    data = snapshot(main, baseline, before, registered)
    require(claims(main) == registered and usage(main) == before and
            git_snapshot(main, baseline) == data['repository'], 'unstable-observations')
    return data


def iso(epoch):
    return dt.datetime.fromtimestamp(epoch, dt.timezone.utc).isoformat()


def make_plan(data):
    now = int(time.time())
    blockers = ['no-business-release', 'no-verified-cold-build', 'no-plan-specific-review',
                'no-user-disposal-authorization', 'no-exclusive-write-fence', 'live-execution-unavailable']
    if data['task']['claims']['count']:
        blockers.append('registered-claim')
    for key in ('incomplete', 'otherWritersPossible', 'worktreeObserved', 'cacheObserved'):
        if data['usage'][key]:
            blockers.append(key)
    body = dict(schemaVersion=1, nonce=uuid.uuid4().hex, issued=now, issuedAt=iso(now),
                expiresAt=iso(now+LIFETIME), lifetimeSeconds=LIFETIME,
                boot=digest(Path('/proc/sys/kernel/random/boot_id').read_text()),
                bootSeconds=time.clock_gettime(time.CLOCK_BOOTTIME),
                scope=data, businessAcceptance='unknown', businessRelease='unconfirmed',
                independentReview='pending-for-execution', authorization=dict(
                    allowed=['read-metadata', 'generate-plan', 'revalidate'], remove=[]),
                preconditions=CHECKS, blocked=blockers, eligibleBytes=0, executable=False)
    return dict(planId=digest(body), **body)


def validate(plan, expected_id, data):
    body = {k: v for k, v in plan.items() if k != 'planId'}
    require(plan['planId'] == expected_id == digest(body), 'plan-id-mismatch')
    now = time.time()
    age = time.clock_gettime(time.CLOCK_BOOTTIME) - plan['bootSeconds']
    require(plan['lifetimeSeconds'] == LIFETIME and plan['issuedAt'] == iso(plan['issued'])
            and plan['expiresAt'] == iso(plan['issued']+LIFETIME)
            and plan['issued'] <= now < plan['issued']+LIFETIME and 0 <= age < LIFETIME
            and plan['boot'] == digest(Path('/proc/sys/kernel/random/boot_id').read_text()),
            'expired-or-clock-changed')
    require(digest(plan['scope']) == digest(data), 'stale-observation')
    reference = make_plan(data)
    for key in ('nonce', 'issued', 'issuedAt', 'expiresAt', 'bootSeconds'):
        reference[key] = plan[key]
    require(digest({k: v for k, v in reference.items() if k != 'planId'}) == expected_id,
            'invalid-policy-or-authorization')
    return dict(planId=expected_id, state='unchanged', executable=False, eligibleBytes=0,
                blocked=plan['blocked'], expiresAt=plan['expiresAt'])


def run():
    parser = argparse.ArgumentParser(allow_abbrev=False)
    parser.add_argument('action', choices=('plan', 'check'))
    parser.add_argument('--plan-id')
    args = parser.parse_args()
    if args.action == 'plan':
        require(not args.plan_id, 'unexpected-plan-id')
        return make_plan(live_snapshot())
    require(args.plan_id and re.fullmatch('[a-f0-9]{64}', args.plan_id), 'expected-plan-id-required')
    raw = sys.stdin.buffer.read(262145)
    require(len(raw) <= 262144, 'oversize-plan')
    return validate(json.loads(raw), args.plan_id, live_snapshot())


if __name__ == '__main__':
    try:
        print(json.dumps(run(), indent=2, ensure_ascii=False, allow_nan=False))
    except Exception as exc:
        reason = str(exc) if type(exc) is ValueError and re.fullmatch('[a-z-]+', str(exc)) else type(exc).__name__
        print(json.dumps(dict(state='invalid', executable=False, reason=reason)))
        sys.exit(1)
