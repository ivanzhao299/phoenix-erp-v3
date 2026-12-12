"""Authenticate from the production host or restore only a case-approved exact pin."""

import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import types
from pathlib import Path


CASE = "2026-12-12-phoenix-history-8"
REF = re.compile(r"ghcr[.]io/ivanzhao299/phoenix-erp-v3/(api|web)@(sha256:[a-f0-9]{64})")
ID = re.compile(r"sha256:[a-f0-9]{64}")
SHA = re.compile(r"[a-f0-9]{40}")
RECEIPT = re.compile(r"deploy-[0-9]+-[0-9]+[.]json")
HOST_SOCKET = "unix:///var/run/docker.sock"
FULL_PROFILE = {
    "version": "29.5.1", "platform": "linux/amd64",
    "imageStore": "io.containerd.snapshotter.v1", "driver": "overlayfs",
}
FIXTURE_ROOT = "phoenix-2951"
MIN_FREE_BYTES = 2 * 1024**3


class Hold(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise Hold(reason)


def validate_record(value):
    require(isinstance(value, dict), "INVALID_RECORD")
    require(value.get("schema") == "phoenix.historical-image-retirement/v1" and
            value.get("caseId") == CASE and value.get("profile") == FULL_PROFILE, "INVALID_CASE")
    authorization = value.get("authorization")
    require(isinstance(authorization, dict) and authorization.get("status") == "APPROVED_AFTER_VERIFICATION" and
            authorization.get("imageDeletionAuthorized") is False, "INVALID_CASE_AUTHORIZATION")
    records = value.get("images")
    require(isinstance(records, list) and len(records) == 8, "INVALID_SCOPE")
    ids = set()
    for row in records:
        require(isinstance(row, dict), "INVALID_PIN")
        ref = REF.fullmatch(str(row.get("repoDigest", "")))
        require(ref and ref.group(1) == row.get("service") and ref.group(2) == row.get("imageId") and
                ref.group(2) not in ids and SHA.fullmatch(str(row.get("revision", ""))), "INVALID_PIN")
        size = row.get("pullStorageBudgetBytes")
        require(type(size) is int and size > 0, "INVALID_PULL_BUDGET")
        receipts = row.get("historicalRollbackRecords")
        require(isinstance(receipts, list) and receipts and all(
            isinstance(item, str) and RECEIPT.fullmatch(item) for item in receipts
        ), "INVALID_ROLLBACK_REFERENCE")
        ids.add(row["imageId"])
    require(sum(row["service"] == "api" for row in records) == 1, "INVALID_SCOPE")
    return records


def select_one(records, image_id, reserve):
    require(ID.fullmatch(image_id), "INVALID_REQUEST_ID")
    require(re.fullmatch(r"[1-9][0-9]{0,15}", reserve), "INVALID_REQUEST_RESERVE")
    require(int(reserve) >= MIN_FREE_BYTES, "RESERVE_BELOW_MINIMUM")
    for entry in records:
        if entry["imageId"] == image_id:
            return entry, int(reserve)
    raise Hold("IMAGE_OUTSIDE_APPROVED_CASE")


def registry_class():
    # Production transports the reviewed verifier as stdin data. The hosted
    # runner imports the exact same source from its checked-out main.
    encoded = os.environ.get("PHOENIX_REGISTRY_VERIFIER_B64")
    if encoded:
        source = base64.b64decode(encoded, validate=True)
    else:
        source = Path(__file__).with_name("verify-ghcr-image-digests.py").read_bytes()
    module = types.ModuleType("phoenix_verified_registry")
    exec(compile(source, "verify-ghcr-image-digests.py", "exec"), module.__dict__)
    return module.Registry


def read_auth_registry(records, username, token):
    registry = registry_class()(username, token)
    return [registry.verify(row["repoDigest"], fetch_layers=False, expected_revision=row["revision"]) for row in records]


class Docker:
    def __init__(self, binary, socket, config="/nonexistent/phoenix-image-readonly-config"):
        self.binary = binary
        self.socket = socket
        self.config = config

    def invoke(self, *args, data=None, timeout=20, allowed_failure=False, discard_output=False):
        try:
            result = subprocess.run(
                [self.binary, "--host", self.socket, "--config", self.config, *args],
                input=data, stderr=subprocess.PIPE,
                stdout=subprocess.DEVNULL if discard_output else subprocess.PIPE,
                text=True, timeout=timeout,
                env={"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"},
            )
        except (OSError, subprocess.TimeoutExpired):
            raise Hold("DOCKER_COMMAND_UNAVAILABLE") from None
        if result.returncode:
            if allowed_failure:
                return None
            raise Hold("DOCKER_" + args[0].upper() + "_FAILED")
        return (result.stdout or "").strip()

    def profile(self, production):
        server = json.loads(self.invoke("version", "--format", "{{json .Server}}"))
        driver, store, root = self.invoke(
            "info", "--format", "{{.Driver}}\t{{json .DriverStatus}}\t{{.DockerRootDir}}"
        ).split("\t")
        properties = dict(json.loads(store))
        result = {
            "version": server["Version"], "platform": server["Os"] + "/" + server["Arch"],
            "imageStore": properties.get("driver-type"), "driver": driver,
        }
        require(result == FULL_PROFILE, "EXACT_DOCKER_PROFILE_REQUIRED")
        if production:
            require(os.path.realpath(root) == "/data/docker" and os.path.ismount("/data") and
                    os.stat(root).st_dev == os.stat("/data").st_dev, "PRODUCTION_DOCKER_DATA_MOUNT")
        require(re.fullmatch(r"[a-f0-9]{7,40}", str(server.get("GitCommit", ""))), "ENGINE_BUILD_ID_REQUIRED")
        result["engineGitCommit"] = server["GitCommit"]
        return result, root

    def image(self, locator, allow_absent=False):
        value = self.invoke("image", "inspect", "--format",
                            '[{{json .Id}},{{json .RepoDigests}},{{json .Os}},{{json .Architecture}},'
                            '{{json (index .Config.Labels "org.opencontainers.image.revision")}}]',
                            locator, allowed_failure=allow_absent)
        return None if value is None else json.loads(value)

    def exact_pin(self, row, locator):
        image_id, refs, os_name, arch, revision = self.image(locator)
        require((image_id, os_name, arch, revision) ==
                (row["imageId"], "linux", "amd64", row["revision"]) and row["repoDigest"] in (refs or []),
                "RESTORED_PIN_MISMATCH")

    def require_empty_cold_store(self):
        result = subprocess.run(
            ["/usr/bin/curl", "--silent", "--fail", "--noproxy", "*", "--max-time", "10",
             "--unix-socket", self.socket.removeprefix("unix://"), "http://localhost/images/json?all=1"],
            check=True, capture_output=True, timeout=12,
        )
        images = json.loads(result.stdout)
        require(isinstance(images, list), "INVALID_COLD_STORE_INVENTORY")
        require(not images, f"STORE_NOT_EMPTY_COUNT_{len(images)}")

    def core(self):
        values = self.invoke("container", "inspect", "--format",
                             "{{.Id}} {{.Image}} {{.State.Status}} {{.State.Health.Status}} {{.RestartCount}}",
                             "phoenix-v3-db", "phoenix-v3-api", "phoenix-v3-web").splitlines()
        require(len(values) == 3 and all(line.split()[2:4] == ["running", "healthy"] for line in values),
                "CORE_CONTAINERS_NOT_HEALTHY")
        return values


def available_at(root):
    space = os.statvfs(root)
    return space.f_bavail * space.f_frsize


def authenticated_pull(rows, docker, username, token, *, cold):
    if cold:
        docker.require_empty_cold_store()
    # Use a dedicated volatile directory rather than changing the host's Docker
    # credential configuration. Only send the release token over stdin.
    with tempfile.TemporaryDirectory(prefix="phoenix-preload-", dir="/dev/shm") as config:
        puller = Docker(docker.binary, docker.socket, config)
        puller.invoke("login", "ghcr.io", "--username", username, "--password-stdin", data=token + "\n")
        try:
            for row in rows:
                puller.invoke("pull", "--platform", "linux/amd64", row["repoDigest"], timeout=240)
                puller.exact_pin(row, row["repoDigest"])
                puller.exact_pin(row, row["imageId"])
                if cold:
                    puller.invoke("image", "save", "--platform", "linux/amd64", row["imageId"],
                                  timeout=150, discard_output=True)
        finally:
            puller.invoke("logout", "ghcr.io", allowed_failure=True)


def run():
    operation = os.environ.get("PHOENIX_PRELOAD_OPERATION")
    require(operation in {"validate", "verify", "cold", "preload"}, "INVALID_OPERATION")
    encoded = os.environ.get("PHOENIX_RETIREMENT_B64")
    if encoded:
        record_bytes = base64.b64decode(encoded, validate=True)
    else:
        record_bytes = Path(os.environ["PHOENIX_RETIREMENT_PATH"]).read_bytes()
    records = validate_record(json.loads(record_bytes))
    if operation == "validate":
        if os.environ.get("PHOENIX_REQUEST_PRELOAD") == "true":
            select_one(records, os.environ.get("PHOENIX_PRELOAD_ID", ""), os.environ.get("PHOENIX_MIN_FREE", ""))
        return 0

    username = os.environ.get("PHOENIX_REGISTRY_USER", "")
    token = os.environ.pop("PHOENIX_REGISTRY_TOKEN", "")
    require(re.fullmatch(r"[A-Za-z0-9_-]+", username) and token and "\n" not in token,
            "RELEASE_AUTH_UNAVAILABLE")
    if operation == "cold":
        require(os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted" and
                os.environ.get("GITHUB_REPOSITORY") == "ivanzhao299/phoenix-erp-v3" and
                os.environ.get("GITHUB_REF") == "refs/heads/main", "UNTRUSTED_RUNNER")
        lab = Path(os.environ["RUNNER_TEMP"]) / FIXTURE_ROOT
        docker = Docker(str(lab / "docker/docker"), "unix://" + str(lab / "docker.sock"))
        if os.environ.get("PHOENIX_REQUEST_PRELOAD") == "true":
            row, _ = select_one(records, os.environ.get("PHOENIX_PRELOAD_ID", ""), os.environ.get("PHOENIX_MIN_FREE", ""))
            records = [row]
    else:
        require(os.geteuid() == 0, "PRODUCTION_ROOT_IDENTITY_REQUIRED")
        docker = Docker("/usr/bin/docker", HOST_SOCKET)
    profile, docker_root = docker.profile(production=operation != "cold")
    if operation == "cold":
        require(os.path.realpath(docker_root) == str((lab / "data").resolve()), "COLD_FIXTURE_STORE_MISMATCH")
    result = {"schema": "phoenix.historical-image-preload-evidence/v1", "caseId": CASE,
              "operation": operation, "profile": profile}
    if operation == "verify":
        # This branch never logs in with Docker and never downloads image
        # layers. The separate cold-runner job performs the real Docker pull.
        results = read_auth_registry(records, username, token)
        result["images"] = results
        emit(result)
        return int(any(entry["result"] != "MANIFEST_CONFIG_VERIFIED" for entry in results))
    if operation == "preload":
        row, minimum_after = select_one(records, os.environ.get("PHOENIX_PRELOAD_ID", ""),
                                        os.environ.get("PHOENIX_MIN_FREE", ""))
        require(os.environ.get("PHOENIX_PRELOAD_CONFIRM") == "PRELOAD_ONE_IMAGE_NO_SWITCH",
                "PRELOAD_CONFIRMATION_REQUIRED")
        # The reviewed SSH wrapper acquires and proves the inherited production
        # FD9. Never accept an arbitrary remote Docker socket here.
        require(os.environ.get("PHOENIX_FD9_PROVEN") == "true" and os.path.exists("/proc/self/fd/9"),
                "PRODUCTION_LOCK_REQUIRED")
        before = docker.core()
        access = read_auth_registry([row], username, token)
        require(access[0]["result"] == "MANIFEST_CONFIG_VERIFIED", "PRELOAD_REGISTRY_AUTH_FAILED")
        result["availableBytesBefore"] = available_at(docker_root)
        local = docker.image(row["imageId"], allow_absent=True)
        if local is None:
            require(result["availableBytesBefore"] >= 2 * row["pullStorageBudgetBytes"] + minimum_after,
                    "PULL_SPACE_INSUFFICIENT")
            authenticated_pull([row], docker, username, token, cold=False)
            result["result"] = "PRELOADED_EXACT_ID"
        else:
            docker.exact_pin(row, row["repoDigest"])
            docker.exact_pin(row, row["imageId"])
            result["result"] = "EXACT_ID_ALREADY_PRESENT"
        require(docker.core() == before, "CORE_CONTAINER_IDENTITY_CHANGED")
        result["imageId"] = row["imageId"]
        result["availableBytesAfter"] = available_at(docker_root)
        if local is None:
            require(result["availableBytesAfter"] >= minimum_after, "POST_PULL_RESERVE_BELOW_MINIMUM")
    else:
        authenticated_pull(records, docker, username, token, cold=True)
        result["images"] = [{"repoDigest": row["repoDigest"], "imageId": row["imageId"], "revision": row["revision"],
                             "platformExportVerified": True,
                             "result": "EXACT_ID_RESTORED_FROM_EMPTY_STORE"} for row in records]
    emit(result)
    return 0


def emit(result):
    print("PHOENIX_PRELOAD_EVIDENCE=" + json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    try:
        exit_code = run()
    except Hold as error:
        print(f"PHOENIX_PRELOAD_HOLD={error}", file=sys.stderr)
        exit_code = 1
    except Exception:
        # Docker/HTTP errors can include authorization or signed redirect URLs.
        print("PHOENIX_PRELOAD_HOLD=VERIFICATION_UNAVAILABLE", file=sys.stderr)
        exit_code = 1
    sys.exit(exit_code)
