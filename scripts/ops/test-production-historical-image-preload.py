import contextlib
import copy
import importlib.util
import io
import json
import os
from pathlib import Path
from subprocess import CompletedProcess
import unittest
from unittest.mock import patch


HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("preload", HERE / "production-historical-image-preload.py")
preload = importlib.util.module_from_spec(spec)
spec.loader.exec_module(preload)
RECORD = HERE.parents[1] / "docs/ops/phoenix-historical-image-retirement-20261212.json"


class PreloadTest(unittest.TestCase):
    def setUp(self):
        self.case = json.loads(RECORD.read_bytes())

    def test_case_pins_are_distinct_and_preload_selects_one(self):
        pins = preload.validate_record(self.case)
        self.assertEqual(len(pins), 8)
        self.assertEqual(sum(pin["service"] == "api" for pin in pins), 1)
        self.assertEqual(preload.select_one(pins, pins[0]["imageId"], "2147483648"), (pins[0], 2147483648))
        for image, reserve in (("sha256:" + "f" * 64, "2147483648"), (pins[0]["imageId"], "1"), (pins[0]["imageId"], "")):
            with self.assertRaises(preload.Hold):
                preload.select_one(pins, image, reserve)

    def test_case_rejects_duplicate_pins_foreign_names_and_deletion_authority(self):
        for change in (
            lambda record: record["images"].append(record["images"][0]),
            lambda record: record["images"].__setitem__(1, record["images"][0]),
            lambda record: record["images"][0].update(repoDigest="example.org/library/web:latest"),
            lambda record: record["authorization"].update(imageDeletionAuthorized=True),
        ):
            mutated = copy.deepcopy(self.case)
            change(mutated)
            with self.assertRaises(preload.Hold):
                preload.validate_record(mutated)

    def test_production_verify_never_pulls_logs_in_or_opens_writable_docker_config(self):
        env = {
            "PHOENIX_PRELOAD_OPERATION": "verify", "PHOENIX_RETIREMENT_PATH": str(RECORD),
            "PHOENIX_REGISTRY_USER": "repository-owner", "PHOENIX_REGISTRY_TOKEN": "fixture",
        }
        with patch.dict(os.environ, env, clear=True), patch.object(os, "geteuid", return_value=0), \
                patch.object(preload, "Docker") as docker, patch.object(preload, "read_auth_registry") as auth, \
                patch.object(preload, "authenticated_pull") as pull, contextlib.redirect_stdout(io.StringIO()) as output:
            docker.return_value.profile.return_value = (preload.FULL_PROFILE, "/data/docker")
            auth.return_value = [{"result": "MANIFEST_CONFIG_VERIFIED"}]
            self.assertEqual(preload.run(), 0)
            auth.assert_called_once()
            pull.assert_not_called()
            docker.return_value.invoke.assert_not_called()
            self.assertIn('"operation":"verify"', output.getvalue())

    def test_preload_rejects_missing_proven_lock_before_touching_docker_images(self):
        env = {
            "PHOENIX_PRELOAD_OPERATION": "preload", "PHOENIX_RETIREMENT_PATH": str(RECORD),
            "PHOENIX_REGISTRY_USER": "repository-owner", "PHOENIX_REGISTRY_TOKEN": "fixture",
            "PHOENIX_PRELOAD_ID": self.case["images"][0]["imageId"], "PHOENIX_MIN_FREE": "2147483648",
            "PHOENIX_PRELOAD_CONFIRM": "PRELOAD_ONE_IMAGE_NO_SWITCH",
        }
        with patch.dict(os.environ, env, clear=True), patch.object(os, "geteuid", return_value=0), \
                patch.object(preload, "Docker") as docker, patch.object(preload, "authenticated_pull") as pull:
            docker.return_value.profile.return_value = (preload.FULL_PROFILE, "/data/docker")
            with self.assertRaisesRegex(preload.Hold, "PRODUCTION_LOCK_REQUIRED"):
                preload.run()
            docker.return_value.image.assert_not_called()
            pull.assert_not_called()

    def test_registry_origin_probe_requests_manifest_and_config_only_for_each_pin(self):
        pins = preload.validate_record(self.case)
        with patch.object(preload, "registry_class") as registry_factory:
            client = registry_factory.return_value.return_value
            preload.read_auth_registry(pins, "repository-owner", "fixture")
            self.assertEqual(client.verify.call_count, 8)
            for call, pin in zip(client.verify.call_args_list, pins):
                self.assertEqual(call.args, (pin["repoDigest"],))
                self.assertEqual(call.kwargs, {"fetch_layers": False, "expected_revision": pin["revision"]})

    def test_empty_cold_store_uses_the_private_socket_and_rejects_existing_images(self):
        docker = preload.Docker("/docker", "unix:///lab/docker.sock")
        with patch.object(preload.subprocess, "run", return_value=CompletedProcess([], 0, b"[]")) as invoke:
            docker.require_empty_cold_store()
            self.assertEqual(invoke.call_args.args[0][-3:], [
                "--unix-socket", "/lab/docker.sock", "http://localhost/images/json?all=1",
            ])
            invoke.return_value.stdout = b'[{"Id":"fixture"}]'
            with self.assertRaisesRegex(preload.Hold, "STORE_NOT_EMPTY_COUNT_1"):
                docker.require_empty_cold_store()


if __name__ == "__main__":
    unittest.main()
