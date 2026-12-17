import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import MagicMock, patch
import urllib.error
import urllib.request

spec = importlib.util.spec_from_file_location("compatibility", Path(__file__).with_name("check-compatibility.py"))
compatibility = importlib.util.module_from_spec(spec)
spec.loader.exec_module(compatibility)


class FetchTests(unittest.TestCase):
    def response(self):
        result = MagicMock()
        result.__enter__.return_value.read.return_value = b"pinned bytes"
        return result

    def error(self, code, headers=None):
        return urllib.error.HTTPError("https://api.github.com/pinned", code, "error", headers or {}, io.BytesIO())

    def test_transient_failure_retries_and_limits_token_to_api(self):
        opener = MagicMock()
        opener.open.side_effect = [self.error(403, {"X-RateLimit-Remaining": "0", "Retry-After": "2"}), self.response(), self.response()]
        with patch.dict(os.environ, {"GITHUB_TOKEN": "test-credential"}), patch.object(compatibility.urllib.request, "build_opener", return_value=opener), patch.object(compatibility.time, "sleep") as sleep:
            self.assertEqual(compatibility.fetch_bytes("https://api.github.com/pinned"), b"pinned bytes")
            self.assertEqual(compatibility.fetch_bytes("https://raw.githubusercontent.com/pinned"), b"pinned bytes")
        sleep.assert_called_once_with(2)
        self.assertEqual(opener.open.call_args_list[0].args[0].get_header("Authorization"), "Bearer test-credential")
        self.assertFalse(opener.open.call_args_list[-1].args[0].has_header("Authorization"))

    def test_permanent_error_does_not_retry(self):
        for code in (401, 403, 404):
            opener = MagicMock(); opener.open.side_effect = self.error(code)
            with patch.object(compatibility.urllib.request, "build_opener", return_value=opener), patch.object(compatibility.time, "sleep") as sleep:
                with self.assertRaises(urllib.error.HTTPError) as caught: compatibility.fetch_bytes("https://api.github.com/pinned")
                caught.exception.close()
            sleep.assert_not_called(); self.assertEqual(opener.open.call_count, 1)

    def test_timeout_and_server_errors_have_bounded_attempts(self):
        for error in (TimeoutError(), self.error(503)):
            opener = MagicMock(); opener.open.side_effect = error
            with patch.object(compatibility.urllib.request, "build_opener", return_value=opener), patch.object(compatibility.time, "sleep") as sleep:
                with self.assertRaises(RuntimeError): compatibility.fetch_bytes("https://api.github.com/pinned")
            self.assertEqual(opener.open.call_count, 3); self.assertEqual(sleep.call_count, 2)

    def test_rate_limit_longer_than_budget_fails_without_waiting(self):
        opener = MagicMock(); opener.open.side_effect = self.error(429, {"Retry-After": "3600"})
        with patch.object(compatibility.urllib.request, "build_opener", return_value=opener), patch.object(compatibility.time, "sleep") as sleep:
            with self.assertRaises(RuntimeError): compatibility.fetch_bytes("https://api.github.com/pinned")
        sleep.assert_not_called(); self.assertEqual(opener.open.call_count, 1)

    def test_authenticated_redirect_cannot_forward_to_another_host(self):
        redirect = compatibility.PublicRedirects()
        request = urllib.request.Request("https://api.github.com/pinned", headers={"Authorization": "Bearer test-credential"})
        for url in ("https://example.org/", "https://raw.githubusercontent.com/pinned", "http://api.github.com/pinned"):
            with self.assertRaises(ValueError): redirect.redirect_request(request, None, 302, "redirect", {}, url)


class CompatibilityDiagnosticsTests(unittest.TestCase):
    def _build_tarball(self, registry, spec, migration_spec):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            for rel, obj in (
                ("package/deployments/index.json", registry),
                ("package/dist/generated/spec.json", spec),
                ("package/dist/generated/migration-spec.json", migration_spec),
            ):
                data = json.dumps(obj).encode()
                info = tarfile.TarInfo(rel)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
        return buf.getvalue()

    def _run_with_fixtures(self, overrides=None, compat_overrides=None):
        overrides = overrides or {}
        compat_overrides = compat_overrides or {}
        registry = [
            {
                "environment": "testnet",
                "epoch": "epoch-1",
                "enabled": True,
                "networkPassphrase": "Test SDF Network ; September 2015",
                "guard": "CGUARD",
                "guardWasmHash": "a" * 64,
                "profileHash": "b" * 64,
                "profile": "default",
                "migration": None,
            }
        ]
        spec = [{"entry": "execute_exit"}]
        migration_spec = [{"entry": "execute_migration"}]
        tar_bytes = self._build_tarball(registry, spec, migration_spec)
        tar_sha = hashlib.sha256(tar_bytes).hexdigest()
        archive = "mierkhat-sdk-0.1.0.tgz"
        sdk_tree = "1" * 40
        backend_sha = "b" * 40
        frontend_sha = "f" * 40
        contracts_sha = "c" * 40
        compat_pins = {
            "facet": "backend",
            "frontend": frontend_sha,
            "backend": backend_sha,
            "contracts": contracts_sha,
            **compat_overrides,
        }
        manifest = {
            "archive": archive,
            "source_repository": "https://github.com/Mierkhat/backend",
            "sha256": tar_sha,
            "source_sdk_tree": sdk_tree,
        }
        files = {
            f"https://raw.githubusercontent.com/Mierkhat/frontend/{frontend_sha}/src/deployments.json": json.dumps(registry).encode(),
            f"https://raw.githubusercontent.com/Mierkhat/contracts/{contracts_sha}/evidence/testnet-fixture.json": json.dumps({"bundle": {"guardWasmHash": "a" * 64}}).encode(),
            f"https://raw.githubusercontent.com/Mierkhat/contracts/{contracts_sha}/evidence/testnet-migration-routes.json": json.dumps({"bundles": []}).encode(),
            f"https://raw.githubusercontent.com/Mierkhat/frontend/{frontend_sha}/.vendor/manifest.json": json.dumps(manifest).encode(),
            f"https://raw.githubusercontent.com/Mierkhat/frontend/{frontend_sha}/.vendor/{archive}": tar_bytes,
            f"https://raw.githubusercontent.com/Mierkhat/frontend/{frontend_sha}/package.json": json.dumps({"dependencies": {"@mierkhat/sdk": "file:.vendor/" + archive}}).encode(),
            f"https://raw.githubusercontent.com/Mierkhat/frontend/{frontend_sha}/embed/package.json": json.dumps({"dependencies": {"@mierkhat/sdk": "file:../.vendor/" + archive}}).encode(),
            f"https://api.github.com/repos/Mierkhat/backend/git/trees/{backend_sha}": json.dumps({"tree": [{"path": "sdk", "type": "tree", "sha": sdk_tree}]}).encode(),
        }
        files.update(overrides)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / ".github").mkdir()
            (root / ".github/compatibility.json").write_text(json.dumps(compat_pins))
            (root / "sdk/deployments").mkdir(parents=True)
            (root / "sdk/deployments/index.json").write_text(json.dumps(registry))
            (root / "sdk/src/generated").mkdir(parents=True)
            (root / "sdk/src/generated/spec.json").write_text(json.dumps(spec))
            (root / "sdk/src/generated/migration-spec.json").write_text(json.dumps(migration_spec))

            stdout = io.StringIO()
            with (
                patch.object(compatibility, "ROOT", root),
                patch.object(compatibility, "fetch_bytes", side_effect=lambda url: files[url]),
                patch.object(sys, "argv", ["check-compatibility.py"]),
                patch.object(sys, "stdout", stdout),
            ):
                compatibility.main()
            return stdout.getvalue(), tar_sha, sdk_tree, backend_sha, frontend_sha

    def test_normal_path_passes_with_synthetic_fixtures(self):
        out, *_ = self._run_with_fixtures()
        self.assertIn("PASS:", out)

    def test_non_sha_sibling_revision_reports_repository_field_and_values(self):
        with self.assertRaises(ValueError) as caught:
            self._run_with_fixtures(compat_overrides={"frontend": "main"})
        msg = str(caught.exception)
        self.assertIn(".github/compatibility.json.frontend", msg)
        self.assertIn("40-char lowercase hex SHA", msg)
        self.assertIn("'main'", msg)

    def test_sdk_tree_mismatch_reports_repository_field_expected_and_observed(self):
        frontend_sha = "f" * 40
        bad_tree = "9" * 40
        manifest = {
            "archive": "mierkhat-sdk-0.1.0.tgz",
            "source_repository": "https://github.com/Mierkhat/backend",
            "sha256": self._run_with_fixtures()[1],
            "source_sdk_tree": bad_tree,
        }
        with self.assertRaises(ValueError) as caught:
            self._run_with_fixtures(
                overrides={
                    f"https://raw.githubusercontent.com/Mierkhat/frontend/{frontend_sha}/.vendor/manifest.json": json.dumps(manifest).encode(),
                }
            )
        msg = str(caught.exception)
        self.assertIn("frontend .vendor/manifest.json.source_sdk_tree", msg)
        self.assertIn("backend", msg)
        self.assertIn("1" * 40, msg)
        self.assertIn(bad_tree, msg)

    def test_archive_checksum_mismatch_reports_repository_field_expected_and_observed(self):
        frontend_sha = "f" * 40
        _, expected_sha, sdk_tree, _, _ = self._run_with_fixtures()
        wrong_sha = "0" * 64
        manifest = {
            "archive": "mierkhat-sdk-0.1.0.tgz",
            "source_repository": "https://github.com/Mierkhat/backend",
            "sha256": wrong_sha,
            "source_sdk_tree": sdk_tree,
        }
        with self.assertRaises(ValueError) as caught:
            self._run_with_fixtures(
                overrides={
                    f"https://raw.githubusercontent.com/Mierkhat/frontend/{frontend_sha}/.vendor/manifest.json": json.dumps(manifest).encode(),
                }
            )
        msg = str(caught.exception)
        self.assertIn("frontend .vendor/manifest.json.sha256", msg)
        self.assertIn(wrong_sha, msg)
        self.assertIn(expected_sha, msg)


if __name__ == "__main__":
    unittest.main()
