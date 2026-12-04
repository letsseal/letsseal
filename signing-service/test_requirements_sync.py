"""Dependency input and launcher admission checks using disposable fixtures."""
import contextlib
import io
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import check_requirements_sync as sync

HERE = Path(__file__).resolve().parent


class RequirementsTests(unittest.TestCase):
    def setUp(self):
        self.work = tempfile.TemporaryDirectory()
        self.addCleanup(self.work.cleanup)
        self.root = Path(self.work.name)
        self.txt = self.root / "requirements.txt"
        self.lock = self.root / "requirements.lock"

    def check_pair(self, direct, locked):
        self.txt.write_text(direct)
        self.lock.write_text(locked)
        with patch.object(sync, "TXT", self.txt), patch.object(sync, "LOCK", self.lock), \
                contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            return sync.main()

    def test_normalised_names_and_exact_versions(self):
        self.assertEqual(self.check_pair("Sample.pkg[feature]==1.2.3 # note\n", "sample_pkg==1.2.3\n"), 0)
        self.assertEqual(self.check_pair("sample==1.0rc1\n", "sample==1.0rc1\n"), 0)
        self.assertEqual(self.check_pair("sample==1!2.0+local.1\n", "sample==1!2.0+local.1\n"), 0)

    def test_invalid_inputs_never_disappear_from_inventory(self):
        invalid = ["sample", "sample>=1.0", "sample==1.*", "sample==*", "sample===1.0",
                   "sample==1.0; python_version > '3'", "sample @ https://example.invalid/p.whl",
                   "-r other.txt", "--extra-index-url https://example.invalid", "-e ./local",
                   "sample==1.0 --hash=sha256:123", "sample==1.0 trailing", "", "# empty\n"]
        for value in invalid:
            for side in ("direct", "lock"):
                with self.subTest(value=value, side=side):
                    args = (value, "sample==1.0") if side == "direct" else ("sample==1.0", value)
                    self.assertEqual(self.check_pair(*args), 1)

    def test_duplicates_missing_and_differing_versions(self):
        for direct, locked in [
            ("sample_pkg==1.0\nsample.pkg==1.0", "sample-pkg==1.0"),
            ("sample==1.0", "sample==1.0\nSample==2.0"),
            ("sample==1.0", "other==1.0"), ("sample==1.0", "sample==2.0")]:
            with self.subTest(direct=direct, locked=locked):
                self.assertEqual(self.check_pair(direct, locked), 1)

    def test_missing_file_refuses(self):
        self.txt.write_text("sample==1.0")
        with patch.object(sync, "TXT", self.txt), patch.object(sync, "LOCK", self.lock), \
                contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(sync.main(), 1)

    def launch(self, failure="", lock="sample==1.0"):
        shutil.copy(HERE / "run.sh", self.root / "run.sh")
        shutil.copy(HERE / "check_requirements_sync.py", self.root / "check_requirements_sync.py")
        self.txt.write_text("sample==1.0")
        if lock is not None:
            self.lock.write_text(lock)
        elif self.lock.exists():
            self.lock.unlink()
        bindir = self.root / ".venv" / "bin"
        bindir.mkdir(parents=True, exist_ok=True)
        for name in ("pip", "uvicorn"):
            stub = bindir / name
            stub.write_text('#!/bin/sh\nprintf "%s\\n" "' + name + ' $*" >> "$REQSYNC_TEST_LOG"\n'
                            'if [ "' + name + ' $1" = "$REQSYNC_FAIL" ]; then exit 19; fi\n')
            stub.chmod(0o755)
        log = self.root / "calls"
        log.write_text("")
        env = dict(os.environ, REQSYNC_TEST_LOG=str(log), REQSYNC_FAIL=failure)
        result = subprocess.run(
            ["bash", "run.sh"], cwd=self.root, env=env, capture_output=True, text=True,
        )
        return result.returncode, log.read_text().splitlines()

    def test_launcher_refuse_bad_inventory_before_install(self):
        for value in (None, "sample==2.0", "sample>=1.0", "sample==1.*"):
            with self.subTest(lock=value):
                code, calls = self.launch(lock=value)
                self.assertNotEqual(code, 0)
                self.assertEqual(calls, [])

    def test_no_resolution_fallback_and_checked_before_start(self):
        code, calls = self.launch()
        self.assertEqual(code, 0)
        installs = [c for c in calls if c.startswith("pip install")]
        self.assertIn("pip install -q --no-deps -r requirements.lock", installs)
        self.assertFalse(any("requirements.txt" in c for c in calls))
        self.assertEqual(calls[-2], "pip check")
        self.assertTrue(calls[-1].startswith("uvicorn main:app"))

    def test_install_or_consistency_failure_stops_execution(self):
        for failure in ("pip install", "pip check"):
            with self.subTest(failure=failure):
                code, calls = self.launch(failure=failure)
                self.assertEqual(code, 19)
                self.assertFalse(any(c.startswith("uvicorn") for c in calls))


if __name__ == "__main__":
    unittest.main()
