"""Root-disk inventory and bounded pruning of the active Phoenix pnpm store."""

from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile


STATE = Path("/var/lib/phoenix-erp/production-deployment-state")
REPO = Path("/data/phoenix-erp")
SOCKET = "unix:///var/run/docker.sock"
DOCKER = ("/usr/bin/docker", "--host", SOCKET, "--config", "/nonexistent/phoenix-root-disk")
PNPM = "/usr/bin/pnpm"
BATCH = re.compile(r"(schema-release-(?:prepare|fenced)-backup|maintenance-materials)-(\d+-\d+)")
METADATA = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,145}\.(?:json|txt|sha256|log)")
MARKERS = ("transaction.json", "policy-transition.json", "schema-release-pending.json", "cutover-pending.json",
           "maintenance-current.json", "maintenance-transaction.json")
PRODUCT = ["phoenix-v3-db", "phoenix-v3-api", "phoenix-v3-web"]
ID = re.compile(r"sha256:[a-f0-9]{64}")
BIG_FILES = ("database-dump.stdout", "candidate-image.tar", "previous-guard.tar")


class Hold(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Hold(reason)


def emit(stage, **fields):
    timestamp = datetime.now(timezone.utc).isoformat()
    print("PHOENIX_ROOT_DISK_EVIDENCE=" + json.dumps({"stage": stage, "time": timestamp, **fields}, separators=(",", ":")), flush=True)


def cmd(*args, timeout=25, environ=None):
    process = subprocess.run(args, check=True, capture_output=True, text=True, timeout=timeout, env=environ)
    return process.stdout.strip()


def filesystem():
    line = cmd("/usr/bin/df", "-B1", "--output=source,size,used,avail,pcent,target", "/").splitlines()[-1]
    device, size, used, available, percent, target = line.split()
    require(target == "/" and device.startswith("/dev/"), "ROOT_DEVICE_NOT_VERIFIED")
    return {"source": device, "sizeBytes": int(size), "usedBytes": int(used), "availableBytes": int(available), "usage": percent}


def checked_directory(path):
    require(path.is_absolute() and path.resolve(strict=True) == path, "DIRECTORY_PATH_NOT_CANONICAL")
    for part in (path, *path.parents):
        info = part.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and info.st_mode & 0o022 == 0, "UNSAFE_DIRECTORY")
        require(not ({"system.posix_acl_access", "system.posix_acl_default"} & set(os.listxattr(part, follow_symlinks=False))),
                "DIRECTORY_HAS_ACL")
    require(path.stat().st_dev == os.stat("/").st_dev and not path.is_mount(), "DIRECTORY_NOT_ON_ROOT_DEVICE")


def identity(info):
    return (info.st_dev, info.st_ino, info.st_size, info.st_uid, info.st_mode, info.st_nlink, info.st_mtime_ns, info.st_ctime_ns)


def private_read(file, *, checksum=False):
    first = file.lstat()
    require(stat.S_ISREG(first.st_mode) and first.st_uid == 0 and first.st_mode & 0o777 == 0o600 and
            first.st_nlink == 1 and first.st_dev == os.stat("/").st_dev, "UNTRUSTED_PRIVATE_FILE")
    with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
        require(identity(first) == identity(os.fstat(source.fileno())), "FILE_CHANGED")
        if checksum:
            digest = hashlib.sha256()
            for chunk in iter(lambda: source.read(4 * 1024**2), b""):
                digest.update(chunk)
            value = digest.hexdigest()
        else:
            require(first.st_size <= 2 * 1024**2, "PRIVATE_METADATA_TOO_LARGE")
            value = source.read(2 * 1024**2 + 1)
        require(identity(first) == identity(os.fstat(source.fileno())) == identity(file.lstat()), "FILE_CHANGED")
    return value, first


def state_controls():
    active_bytes, _ = private_read(STATE / "active.json")
    floor_bytes, _ = private_read(STATE / "floor.json")
    active = json.loads(active_bytes)
    floor = json.loads(floor_bytes)
    images = {kind: active["active"][kind]["imageId"] for kind in ("api", "web")}
    protected = active["protectedImages"]
    require(all(ID.fullmatch(value) for value in (*protected, *images.values())) and set(images.values()) <= set(protected),
            "PROTECTION_SET_UNKNOWN")
    return {
        "activeSha256": hashlib.sha256(active_bytes).hexdigest(),
        "floorSha256": hashlib.sha256(floor_bytes).hexdigest(),
        "floorPhase": floor["phase"] if floor["phase"] in ("READY", "RECOVERY", "HOLD") else "OTHER",
        "activeImages": images, "protectedImages": protected,
        "markers": [name for name in MARKERS if os.path.lexists(STATE / name)],
    }


def health(controls):
    rows = [json.loads(line) for line in cmd(*DOCKER, "container", "inspect", "--format",
            '[{{json .Name}},{{json .Id}},{{json .Image}},{{json .State.Status}},{{json .State.Health.Status}},{{json .RestartCount}}]',
            *PRODUCT).splitlines()]
    require(len(rows) == 3 and all(row[3:5] == ["running", "healthy"] for row in rows) and
            [row[0] for row in rows] == ["/" + name for name in PRODUCT] and
            all(ID.fullmatch(row[2]) for row in rows) and
            [row[2] for row in rows[1:]] == list(controls["activeImages"].values()), "PRODUCTION_SERVICES_CHANGED")
    readiness = cmd("/usr/bin/curl", "-fsS", "--noproxy", "*", "--max-time", "5", "-o", "/dev/null",
                    "-w", "%{http_code}", "http://127.0.0.1:3100/api/readiness")
    require(readiness == "200", "API_NOT_READY")
    pins = []
    for image in controls["protectedImages"]:
        observed, refs = json.loads(cmd(*DOCKER, "image", "inspect", "--format", '[{{json .Id}},{{json .RepoDigests}}]', image))
        matching = [ref for ref in refs or [] if re.fullmatch(r"ghcr\.io/ivanzhao299/phoenix-erp-v3/(?:api|web)@" + image, ref)]
        require(observed == image and len(matching) == 1 and
                cmd(*DOCKER, "image", "inspect", "--format", "{{.Id}}", matching[0]) == image, "ROLLBACK_PIN_MISSING")
        pins.append({"imageId": image, "repoDigest": matching[0]})
    return {"containers": rows, "apiReadiness": 200, "protectedPins": pins}


def pnpm_environment():
    keys = ("HOME", "PNPM_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME")
    result = {name: os.environ[name] for name in keys if name in os.environ}
    require(result.get("HOME") == "/root", "ROOT_PNPM_IDENTITY_REQUIRED")
    result.update(PATH="/usr/bin:/bin:/usr/local/bin", CI="true", COREPACK_ENABLE_NETWORK="0", COREPACK_ENABLE_AUTO_PIN="0",
                  npm_config_manage_package_manager_versions="false", npm_config_offline="true")
    return result


def store_info():
    env = pnpm_environment()
    version = cmd(PNPM, "--version", environ=env)
    require(re.fullmatch(r"\d+\.\d+\.\d+", version), "PNPM_VERSION_UNKNOWN")
    current = Path(cmd(PNPM, "store", "path", environ=env))
    require(current.is_relative_to("/root") and current.name == "v10" and version.startswith("10."), "CURRENT_STORE_NOT_V10")
    checked_directory(current)
    stores = {"current": {"path": str(current), "version": version}}
    historical = current.parent / "v3"
    if os.path.lexists(historical):
        checked_directory(historical)
        stores["v3"] = {"path": str(historical)}
    for row in stores.values():
        row["allocatedBytes"] = int(cmd("/usr/bin/du", "-x", "-s", "-B1", "--", row["path"], timeout=100).split()[0])
    if "v3" in stores:
        newest = 0
        device = os.stat("/").st_dev
        for directory, subdirs, files in os.walk(historical, followlinks=False):
            root = Path(directory)
            subdirs[:] = [name for name in subdirs if (root / name).lstat().st_dev == device]
            for name in files:
                item = (root / name).lstat()
                if item.st_dev == device and stat.S_ISREG(item.st_mode):
                    newest = max(newest, item.st_mtime)
        stores["v3"]["newestFileWriteUtc"] = datetime.fromtimestamp(newest, timezone.utc).isoformat() if newest else None
    return stores


def build_processes():
    active = []
    for entry in Path("/proc").iterdir():
        if not entry.name.isdecimal() or int(entry.name) == os.getpid():
            continue
        try:
            args = (entry / "cmdline").read_bytes().split(b"\0")
            comm = (entry / "comm").read_text().strip()
        except FileNotFoundError:
            continue
        except PermissionError:
            raise Hold("PROCESS_INSPECTION_INCOMPLETE") from None
        project_tool = any(re.fullmatch(rb"(?:pnpm|npm|npx|yarn|corepack)(?:\.cjs|\.js)?", arg.rsplit(b"/", 1)[-1])
                           for arg in args)
        compiler = comm in {"webpack", "esbuild", "turbo", "tsc", "next-build", "buildkit-runc"} or any(
            arg in {b"next build", b"pnpm install", b"node-gyp rebuild", b"npm install"} or
            arg.endswith((b"/node-gyp.js", b"/webpack.js", b"/typescript/bin/tsc"))
            for arg in args)
        if project_tool or compiler:
            active.append({"pid": int(entry.name), "kind": "package-manager" if project_tool else "build"})
    return active


def usage_sources(stores):
    patterns = {
        "legacy-v3-store": re.compile(rb"(?:pnpm[^\x00\r\n]{0,45}[/= ]v3\b|store[/\\]v3\b|pnpm@[5-9][.\s])", re.I),
        "offline-install": re.compile(rb"(?:--offline\b|(?:prefer-offline|offline)[ \t]*[:=][ \t]*true)"),
        "host-install-or-build": re.compile(rb"\b(?:corepack[ \t]+)?(?:pnpm|npm|yarn)[ \t]+(?:install|i\b|ci\b|build\b|run[ \t]+build\b)"),
    }
    roots = [Path("/etc/systemd/system"), Path("/etc/cron.d"), Path("/etc/cron.daily"),
             Path("/etc/cron.hourly"), Path("/etc/cron.weekly"), Path("/etc/cron.monthly"), REPO / "scripts/ops"]
    paths = {str(REPO / rel) for rel in (".npmrc", "package.json", "pnpm-workspace.yaml", "node_modules/.modules.yaml",
             "apps/api/node_modules/.modules.yaml", "apps/web/node_modules/.modules.yaml")}
    paths.update(("/etc/crontab", "/var/spool/cron/crontabs/root", "/root/.npmrc",
                  "/opt/phoenix-runner/state/node_modules/.modules.yaml", "/opt/phoenix-runner/state/.npmrc"))
    for root in roots:
        if not root.is_dir():
            continue
        for directory, folders, files in os.walk(root, followlinks=False):
            folders[:] = [name for name in folders if name not in ("node_modules", ".git", ".cache")]
            for name in files:
                if re.fullmatch(r"[a-zA-Z0-9_.@-]{1,150}", name):
                    paths.add(str(Path(directory) / name))
    require(len(paths) <= 4000, "HOST_BUILD_SCAN_LIMIT")
    hits, scanned = [], 0
    for name in sorted(paths):
        file = Path(name)
        if not file.is_file() or file.is_symlink() or file.stat().st_size > 512 * 1024:
            continue
        data = file.read_bytes()
        scanned += 1
        categories = [label for label, pattern in patterns.items() if pattern.search(data)]
        if "v3" in stores and stores["v3"]["path"].encode() in data and "legacy-v3-store" not in categories:
            categories.append("legacy-v3-store")
        if stores["current"]["path"].encode() in data:
            categories.append("current-v10-store")
        if categories:
            hits.append({"path": name, "categories": categories})
    return {"filesRead": scanned, "sources": hits, "legacyWorkflowRetirement": "OWNER_EVIDENCE_REQUIRED"}


def strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from strings(item)


def artifact_inventory():
    state_before = identity(STATE.lstat())
    files, batches, metadata = [], [], {}
    for child in sorted(STATE.iterdir()):
        match = BATCH.fullmatch(child.name)
        if match and child.is_dir() and not child.is_symlink():
            checked_directory(child)
            batch = {"batch": child.name, "owner": match[2], "hold": os.path.lexists(child / "backup-hold.json"),
                     "metadata": [], "phaseNames": [], "artifacts": []}
            batches.append(batch)
            for file in sorted(child.iterdir()):
                if file.name in BIG_FILES or (re.fullmatch(r"[a-zA-Z0-9_.-]+\.(?:tar|dump|zst|gz)", file.name) and
                                              file.lstat().st_size >= 1024**2):
                    try:
                        digest, info = private_read(file, checksum=True)
                        row = {"path": str(file), "bytes": info.st_size, "allocatedBytes": info.st_blocks * 512, "sha256": digest}
                    except (Hold, OSError):
                        row = {"path": str(file), "bytes": None, "allocatedBytes": None, "sha256": None}
                    files.append((batch, row))
                    batch["artifacts"].append(row)
                elif METADATA.fullmatch(file.name) and file.is_file() and not file.is_symlink():
                    batch["metadata"].append(file.name)
                    if file.suffix == ".json":
                        metadata[str(file.relative_to(STATE))] = file
        elif METADATA.fullmatch(child.name) and child.suffix == ".json" and child.is_file() and not child.is_symlink():
            metadata[child.name] = child
        elif re.fullmatch(r"(?:schema-release|maintenance|recovery|rollback)-[a-z0-9-]+", child.name) and child.is_dir() and not child.is_symlink():
            checked_directory(child)
            for record in child.iterdir():
                if METADATA.fullmatch(record.name) and record.suffix == ".json" and not record.is_symlink() and record.is_file():
                    metadata[str(record.relative_to(STATE))] = record
    require(len(metadata) <= 5000 and len(batches) <= 500, "ARTIFACT_SCAN_LIMIT")
    contents, unreadable = {}, []
    for name, file in metadata.items():
        try:
            data = json.loads(private_read(file)[0])
        except (ValueError, OSError, Hold):
            unreadable.append(name)
            continue
        if not isinstance(data, dict):
            continue
        candidates = set(strings(data))
        statuses = {}
        for key in ("phase", "status", "outcome"):
            value = data.get(key)
            if isinstance(value, str) and re.fullmatch(r"[A-Z][A-Z_0-9]{0,64}", value):
                statuses[key] = value
        for key in ("tocVerified", "fullParseVerified", "productionRestore", "isolatedRestoreVerified"):
            if type(data.get(key)) is bool:
                statuses[key] = data[key]
        expires = data.get("expiresAt")
        if isinstance(expires, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}T[\d:.]+Z", expires):
            statuses["expiresAt"] = expires
        contents[name] = (candidates, statuses)
    for batch in batches:
        batch["phaseNames"] = [{"reference": name, **statuses} for name, (_, statuses) in contents.items()
                                if batch["owner"] in name and "/" not in name and statuses]
    for batch, row in files:
        relative = str(Path(row["path"]).relative_to(STATE))
        row["references"] = [name for name, (values, _) in contents.items()
                             if row["path"] in values or relative in values or row["sha256"] in values]
        row["sameDigestLocalCopies"] = [other["path"] for _, other in files if row["sha256"] and
                                       other["path"] != row["path"] and row["sha256"] == other["sha256"]]
        row["verifiedReplacement"] = None
        row["retention"] = "OWNER_HOLD" if batch["hold"] else "PENDING_TERMINAL_REFERENCE_AND_RECOVERY_REVIEW"
        if not row["sha256"] and not batch["hold"]:
            row["retention"] = "FILE_IDENTITY_OR_DIGEST_UNVERIFIED"
    require(identity(STATE.lstat()) == state_before, "CONTROL_DIRECTORY_CHANGED")
    return {"batches": batches, "unreadableMetadata": unreadable, "metadataScanned": len(contents)}


def confirm_prune_lock():
    info = os.fstat(9)
    require(identity(info) == identity((STATE / "mutation.lock").lstat()), "INCORRECT_LOCK_FD")
    locks = Path("/proc/self/fdinfo/9").read_text().splitlines()
    require(any(re.fullmatch(r"lock:\s+\d+:\s+FLOCK\s+ADVISORY\s+WRITE\s+\d+\s+[a-f0-9]+:[a-f0-9]+:" +
                            str(info.st_ino) + r"\s+0\s+EOF", line) for line in locks), "LOCK_NOT_OWNED")
    proof = subprocess.run(["/usr/bin/flock", "-n", "-E", "24", str(STATE / "mutation.lock"), "/usr/bin/true"],
                           capture_output=True, timeout=4)
    require(proof.returncode == 24, "LOCK_NOT_EXCLUSIVE")


def lock_sample():
    lock = (STATE / "mutation.lock").lstat()
    require(stat.S_ISREG(lock.st_mode) and lock.st_uid == 0 and lock.st_mode & 0o777 == 0o600 and lock.st_nlink == 1,
            "UNTRUSTED_PRODUCTION_LOCK")
    pattern = re.compile(r"^\d+:\s+(?:(->)\s+)?\w+\s+\w+\s+\w+\s+-?\d+\s+([a-f0-9]+):([a-f0-9]+):(\d+)\s+")
    for line in Path("/proc/locks").read_text().splitlines():
        match = pattern.match(line)
        require(match, "UNRECOGNIZED_LOCK_TABLE")
        waiter, major, minor, inode = match.groups()
        if not waiter and (int(major, 16), int(minor, 16), int(inode)) == (os.major(lock.st_dev), os.minor(lock.st_dev), lock.st_ino):
            return "HELD"
    return "FREE_AT_SAMPLE"


def run(mode):
    require(os.geteuid() == 0 and Path.cwd() == REPO and mode in ("audit", "prune"), "UNAPPROVED_CONTEXT")
    checked_directory(STATE)
    controls = state_controls()
    before = filesystem()
    before_health = health(controls)
    stores = store_info()
    tasks = build_processes()
    if mode == "audit":
        usage = usage_sources(stores)
        lock_before = lock_sample()
        emit("baseline", root=before, controls=controls, stores=stores, health=before_health, activeBuilds=tasks,
             usage=usage, lockAtStart=lock_before)
        rows = artifact_inventory()
        require(state_controls() == controls, "CONTROL_STATE_CHANGED")
        emit("inventory", **rows, stateAllocatedBytes=int(cmd("/usr/bin/du", "-x", "-s", "-B1", str(STATE), timeout=100).split()[0]),
             eligibleForDeletion=[], lockAtFinish=lock_sample())
        return
    confirm_prune_lock()
    require(not controls["markers"] and not tasks and controls["floorPhase"] == "READY", "RELEASE_OR_BUILD_ACTIVE")
    require(controls["activeSha256"] == os.environ.get("BOUND_ACTIVE_SHA256") and
            controls["floorSha256"] == os.environ.get("BOUND_FLOOR_SHA256") and
            stores["current"]["path"] == os.environ.get("BOUND_CURRENT_STORE"), "AUDIT_BASELINE_CHANGED")
    emit("prune-before", root=before, controls=controls, stores=stores, health=before_health, activeBuilds=tasks)
    failure = None
    try:
        with tempfile.TemporaryDirectory(prefix="phoenix-pnpm-prune-", dir="/dev/shm") as scratch:
            env = pnpm_environment()
            env["npm_config_cache_dir"] = scratch
            pinned = cmd(PNPM, "store", "path", environ=env)
            require(pinned == stores["current"]["path"], "EXPLICIT_STORE_CHANGED")
            require(state_controls() == controls and not build_processes(), "RELEASE_OR_BUILD_ACTIVE")
            confirm_prune_lock()
            cmd(PNPM, "store", "prune", timeout=150, environ=env)
    except (OSError, Hold, subprocess.SubprocessError) as exc:
        failure = exc if isinstance(exc, Hold) else Hold("PNPM_PRUNE_FAILED")
    after = filesystem()
    after_stores = store_info()
    emit("prune-measured", root=after, stores=after_stores, availableDeltaBytes=after["availableBytes"] - before["availableBytes"])
    confirm_prune_lock()
    require(state_controls() == controls and health(controls) == before_health and
            before["source"] == after["source"] and stores.get("v3") == after_stores.get("v3"), "POST_PRUNE_STATE_CHANGED")
    emit("prune-verified", health=before_health, controls=controls, result="FAILED" if failure else "COMPLETE")
    if failure:
        raise failure


try:
    run(os.environ["PHOENIX_ROOT_DISK_MODE"])
except Hold as error:
    print("PHOENIX_ROOT_DISK_HOLD=" + str(error))
    sys.exit(1)
except (OSError, ValueError, KeyError, subprocess.SubprocessError):
    print("PHOENIX_ROOT_DISK_HOLD=OBSERVATION_UNAVAILABLE")
    sys.exit(1)
