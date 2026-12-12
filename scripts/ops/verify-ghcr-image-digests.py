"""Read and verify digest-addressed Phoenix images without a Docker daemon."""

import base64
import hashlib
import hmac
import json
import os
import re
import sys
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


REGISTRY = "ghcr.io"
REPOSITORY = "ivanzhao299/phoenix-erp-v3"
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
REFERENCE = re.compile(rf"{REGISTRY.replace('.', '[.]')}/{REPOSITORY}/(?:api|web)@{DIGEST.pattern}")
INDEX_TYPES = {
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
}
MANIFEST_TYPES = {
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.v2+json",
}
ACCEPT_MANIFEST = ", ".join(sorted(INDEX_TYPES | MANIFEST_TYPES))
MAX_JSON = 4 * 1024 * 1024
MAX_BLOB = 2 * 1024**3
NETWORK_TIMEOUT = 30


class VerificationError(Exception):
    def __init__(self, reason, http_status=None):
        self.reason = reason
        self.http_status = http_status


class RegistryRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urlsplit(newurl)
        if (target.scheme != "https" or target.netloc not in
                {REGISTRY, "pkg-containers.githubusercontent.com"}):
            raise VerificationError("UNEXPECTED_REDIRECT")
        if req.full_url.startswith(f"https://{REGISTRY}/token?"):
            raise VerificationError("TOKEN_REDIRECT")
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None and urlsplit(req.full_url).netloc != target.netloc:
            redirected.remove_header("Authorization")
        return redirected


def references(text):
    refs = text.split()
    if not 1 <= len(refs) <= 20 or len(set(refs)) != len(refs) or not all(
        REFERENCE.fullmatch(ref) for ref in refs
    ):
        raise VerificationError("INVALID_REFERENCES")
    return refs


def digest_of(checksum):
    return f"sha256:{checksum.hexdigest()}"


def object_json(data):
    try:
        value = json.loads(data)
    except (UnicodeError, ValueError):
        raise VerificationError("INVALID_JSON") from None
    if not isinstance(value, dict):
        raise VerificationError("INVALID_JSON")
    return value


def descriptor(value):
    if not isinstance(value, dict):
        raise VerificationError("INVALID_DESCRIPTOR")
    digest, size = value.get("digest"), value.get("size")
    if not isinstance(digest, str) or not DIGEST.fullmatch(digest):
        raise VerificationError("INVALID_DESCRIPTOR_DIGEST")
    if type(size) is not int or not 0 < size <= MAX_BLOB:
        raise VerificationError("INVALID_DESCRIPTOR_SIZE")
    return digest, size


class Registry:
    def __init__(self, username, credential, opener=None):
        self.opener = opener or build_opener(RegistryRedirect())
        self.basic = base64.b64encode(f"{username}:{credential}".encode()).decode("ascii")
        self.tokens = {}
        self.verified_layers = set()

    def read(self, url, headers, operation):
        try:
            with self.opener.open(Request(url, headers=headers), timeout=NETWORK_TIMEOUT) as response:
                return operation(response)
        except HTTPError as error:
            error.close()
            raise VerificationError("HTTP_ERROR", error.code) from None
        except (URLError, OSError, HTTPException):
            raise VerificationError("TRANSPORT_ERROR") from None

    def token(self, repo):
        if repo not in self.tokens:
            query = urlencode({"service": REGISTRY, "scope": f"repository:{repo}:pull"})
            reply = self.read(
                f"https://{REGISTRY}/token?{query}", {"Authorization": f"Basic {self.basic}"},
                lambda response: object_json(response.read(MAX_JSON + 1)),
            )
            token = reply.get("token") or reply.get("access_token")
            if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9._~+/=-]+", token):
                raise VerificationError("TOKEN_RESPONSE_INVALID")
            self.tokens[repo] = token
        return self.tokens[repo]

    def content(self, repo, resource, digest, expected_size=None, keep=False):
        headers = {"Authorization": f"Bearer {self.token(repo)}", "Accept-Encoding": "identity"}
        if resource == "manifests":
            headers["Accept"] = ACCEPT_MANIFEST
        if keep and expected_size is not None and expected_size > MAX_JSON:
            raise VerificationError("JSON_TOO_LARGE")

        def consume(response):
            bound = expected_size if expected_size is not None else MAX_JSON
            checksum = hashlib.sha256()
            data = bytearray()
            count = 0
            while chunk := response.read(1024 * 1024):
                count += len(chunk)
                if count > bound:
                    raise VerificationError("BODY_SIZE_MISMATCH")
                checksum.update(chunk)
                if keep:
                    data.extend(chunk)
            if expected_size is not None and count != expected_size:
                raise VerificationError("BODY_SIZE_MISMATCH")
            if not hmac.compare_digest(digest_of(checksum), digest):
                raise VerificationError("BODY_DIGEST_MISMATCH")
            return object_json(data) if keep else None

        return self.read(f"https://{REGISTRY}/v2/{repo}/{resource}/{digest}", headers, consume)

    def verify(self, ref, *, fetch_layers=True, expected_revision=None):
        location, top_digest = ref.split("@")
        repo = location.removeprefix(f"{REGISTRY}/")
        result = {"reference": ref, "platform": "linux/amd64"}
        stage = "authorization"
        try:
            self.token(repo)
            stage = "original_manifest"
            manifest = self.content(repo, "manifests", top_digest, keep=True)
            if manifest.get("schemaVersion") != 2:
                raise VerificationError("INVALID_SCHEMA_VERSION")
            result["originalManifestDigest"] = top_digest
            stage = "platform_manifest"
            manifest_digest = top_digest
            if manifest.get("mediaType") in INDEX_TYPES:
                entries = manifest.get("manifests")
                if not isinstance(entries, list):
                    raise VerificationError("INVALID_INDEX")
                matches = [
                    entry for entry in entries
                    if isinstance(entry, dict)
                    and isinstance(entry.get("platform"), dict)
                    and entry["platform"].get("os") == "linux"
                    and entry["platform"].get("architecture") == "amd64"
                ]
                if len(matches) != 1:
                    raise VerificationError("PLATFORM_NOT_UNIQUE")
                manifest_digest, size = descriptor(matches[0])
                manifest = self.content(repo, "manifests", manifest_digest, size, keep=True)
                if manifest.get("mediaType") != matches[0].get("mediaType"):
                    raise VerificationError("PLATFORM_MEDIA_TYPE_MISMATCH")
            if manifest.get("mediaType") not in MANIFEST_TYPES or manifest.get("schemaVersion") != 2:
                raise VerificationError("UNSUPPORTED_MANIFEST")
            result["platformManifestDigest"] = manifest_digest
            stage = "config"
            config_digest, config_size = descriptor(manifest.get("config"))
            config = self.content(repo, "blobs", config_digest, config_size, keep=True)
            if config.get("os") != "linux" or config.get("architecture") != "amd64":
                raise VerificationError("CONFIG_PLATFORM_MISMATCH")
            if expected_revision is not None:
                container_config = config.get("config")
                labels = container_config.get("Labels") if isinstance(container_config, dict) else None
                if not isinstance(labels, dict) or labels.get("org.opencontainers.image.revision") != expected_revision:
                    raise VerificationError("CONFIG_REVISION_MISMATCH")
            result["configDigest"] = config_digest
            stage = "layers"
            layers = manifest.get("layers")
            if not isinstance(layers, list) or not 1 <= len(layers) <= 256:
                raise VerificationError("INVALID_LAYER_LIST")
            if not fetch_layers:
                for layer in layers:
                    descriptor(layer)
                result.update({"declaredLayerCount": len(layers), "result": "MANIFEST_CONFIG_VERIFIED"})
                return result
            verified = []
            for layer in layers:
                digest, size = descriptor(layer)
                key = (repo, digest, size)
                if key not in self.verified_layers:
                    self.content(repo, "blobs", digest, size)
                    self.verified_layers.add(key)
                verified.append({"digest": digest, "size": size})
            result.update({"layers": verified, "result": "VERIFIED"})
        except VerificationError as error:
            result.update({"result": "HOLD", "stage": stage, "reason": error.reason})
            if error.http_status is not None:
                result["httpStatus"] = error.http_status
        return result


def main():
    try:
        refs = references(os.environ.get("PHOENIX_IMAGE_REFS", ""))
        token = os.environ.get("GH_TOKEN")
        if not token or os.environ.get("GITHUB_REPOSITORY", "").lower() != REPOSITORY:
            raise VerificationError("REPOSITORY_TOKEN_UNAVAILABLE")
        registry = Registry(REPOSITORY.split("/")[0], token)
        results = [registry.verify(ref) for ref in refs]
    except VerificationError as error:
        print(f"GHCR_IMAGE_VERIFICATION={error.reason}", file=sys.stderr)
        return 1
    Path("phoenix-ghcr-digest-verification.json").write_text(
        json.dumps({"schema": "phoenix.ghcr-digest-verification/v1", "images": results}, indent=2) + "\n",
        encoding="utf-8",
    )
    for image in results:
        print(image["reference"], image["result"], image.get("stage", ""), image.get("reason", ""),
              image.get("httpStatus", ""))
    return int(any(image["result"] != "VERIFIED" for image in results))


if __name__ == "__main__":
    sys.exit(main())
