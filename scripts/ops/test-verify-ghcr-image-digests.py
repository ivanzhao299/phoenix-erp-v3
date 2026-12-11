import hashlib
import importlib.util
import io
import json
import unittest
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request


spec = importlib.util.spec_from_file_location("verify_ghcr", Path(__file__).with_name("verify-ghcr-image-digests.py"))
verify_ghcr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verify_ghcr)
REPO = "ivanzhao299/phoenix-erp-v3/api"
BASE = f"https://ghcr.io/v2/{REPO}"
MANIFEST = "application/vnd.oci.image.manifest.v1+json"
INDEX = "application/vnd.oci.image.index.v1+json"


def descriptor(data):
    return {"digest": "sha256:" + hashlib.sha256(data).hexdigest(), "size": len(data)}


class FakeRegistry:
    def __init__(self):
        self.objects = {}
        self.requests = []

    def add(self, resource, value):
        data = value if isinstance(value, bytes) else json.dumps(value).encode()
        fields = descriptor(data)
        self.objects[f"{BASE}/{resource}/{fields['digest']}"] = data
        return fields

    def open(self, request, timeout):
        url = request.full_url
        self.requests.append(url)
        if url.startswith("https://ghcr.io/token?"):
            return io.BytesIO(b'{"token":"test-token"}')
        if url not in self.objects:
            raise HTTPError(url, 403, "denied", {}, None)
        return io.BytesIO(self.objects[url])


class DigestVerificationTest(unittest.TestCase):
    def setUp(self):
        self.source = FakeRegistry()
        self.layer = self.source.add("blobs", b"data")
        self.config = self.source.add("blobs", {"os": "linux", "architecture": "amd64"})
        self.manifest = self.source.add("manifests", {
            "mediaType": MANIFEST, "schemaVersion": 2, "config": self.config, "layers": [self.layer],
        })
        self.top = self.source.add("manifests", {
            "schemaVersion": 2, "mediaType": INDEX, "manifests": [
                {**self.manifest, "mediaType": MANIFEST, "platform": {"os": "linux", "architecture": "amd64"}},
                {**self.manifest, "mediaType": MANIFEST, "platform": {"os": "unknown", "architecture": "unknown"}},
            ],
        })
        self.registry = verify_ghcr.Registry("fixture", "secret", self.source)
        self.ref = f"ghcr.io/{REPO}@{self.top['digest']}"

    def test_verifies_full_index_and_reuses_only_verified_layers(self):
        result = self.registry.verify(self.ref)
        self.assertEqual(result["result"], "VERIFIED")
        self.assertEqual(result["originalManifestDigest"], self.top["digest"])
        self.assertEqual(result["platformManifestDigest"], self.manifest["digest"])
        self.assertEqual(result["configDigest"], self.config["digest"])
        self.assertEqual(result["layers"], [self.layer])
        self.assertEqual(self.registry.verify(self.ref)["result"], "VERIFIED")
        self.assertEqual(self.source.requests.count(f"{BASE}/blobs/{self.layer['digest']}"), 1)

    def test_reports_corrupt_layer_and_refuses_missing_platform_manifest(self):
        self.source.objects[f"{BASE}/blobs/{self.layer['digest']}"] = b"oops"
        error = self.registry.verify(self.ref)
        self.assertEqual((error["result"], error["stage"], error["reason"]), ("HOLD", "layers", "BODY_DIGEST_MISMATCH"))
        del self.source.objects[f"{BASE}/manifests/{self.manifest['digest']}"]
        error = self.registry.verify(self.ref)
        self.assertEqual((error["stage"], error["httpStatus"]), ("platform_manifest", 403))

    def test_restricts_inputs_and_strips_credentials_from_blob_redirect(self):
        self.assertEqual(verify_ghcr.references(self.ref), [self.ref])
        for value in ("", self.ref + "\n" + self.ref, self.ref.replace("ghcr.io", "example.com")):
            with self.assertRaises(verify_ghcr.VerificationError):
                verify_ghcr.references(value)
        redirect = verify_ghcr.RegistryRedirect()
        request = Request(f"{BASE}/blobs/{self.layer['digest']}", headers={"Authorization": "Bearer secret"})
        result = redirect.redirect_request(
            request, None, 307, "", {}, "https://pkg-containers.githubusercontent.com/blob",
        )
        self.assertIsNone(result.get_header("Authorization"))
        with self.assertRaises(verify_ghcr.VerificationError):
            redirect.redirect_request(request, None, 307, "", {}, "https://example.com/blob")


if __name__ == "__main__":
    unittest.main()
