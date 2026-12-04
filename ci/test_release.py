"""Exercise release inputs, source bytes, anchor responses and workflow authority."""
import copy
import gzip
import hashlib
import importlib.util
import io
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
import threading
import unittest
import zipfile

import yaml

ROOT = Path(__file__).resolve().parents[1]
APP = "https://app.letsseal.org"


class UniqueLoader(yaml.BaseLoader):
    def construct_mapping(self, node, deep=False):
        result = {}
        for key_node, value_node in node.value:
            key = self.construct_object(key_node, deep=deep)
            if key in result:
                raise ValueError("Duplicate workflow key: " + key)
            result[key] = self.construct_object(value_node, deep=deep)
        return result


def workflow_policy(workflow, release=False):
    def check_env(value):
        if isinstance(value, dict):
            for key, child in value.items():
                if key == "env":
                    assert len(child) == len({name.casefold() for name in child})
                check_env(child)
        elif isinstance(value, list):
            for child in value:
                check_env(child)
    check_env(workflow)
    assert workflow["permissions"] == {"contents": "read"}
    assert not re.search(r"\bsecrets\b", json.dumps(workflow), re.IGNORECASE)
    for job_name, job in workflow["jobs"].items():
        if "permissions" in job:
            assert release and job_name == "release"
            assert job["permissions"] == {"contents": "write"}
        for step in job.get("steps", []):
            action = step.get("uses", "")
            if action and not action.startswith("./"):
                assert re.fullmatch(r"[^@]+@[0-9a-f]{40}", action)
            if action.startswith("actions/checkout@"):
                assert step["with"]["persist-credentials"] == "false"
            if "cargo build" in step.get("run", ""):
                assert "cargo build --locked " in step["run"]
            if action.startswith("actions/upload-artifact@"):
                assert step["with"]["if-no-files-found"] == "error"
    if release:
        job = workflow["jobs"]["release"]
        assert job["if"] == "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/')"
        assert job["needs"] == "assemble"
        assert set(workflow["jobs"]["assemble"]["needs"]) == {"seal", "binaries", "python-sdk"}
        steps = workflow["jobs"]["seal"]["steps"]
        action, = [s for s in steps if s.get("uses") == "./ci/github-action"]
        assert action["with"] == {"mode": "anchor", "files": "dist/*.tar.gz", "app": "${{ env.LETSSEAL_APP }}"}
        assert any(s.get("run") == "node ci/validate-release-manifest.mjs" for s in steps)


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="letsseal-release-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.env = {k: v for k, v in os.environ.items() if not k.startswith(("GITHUB_", "INPUT_"))}
        self.env.update(GITHUB_OUTPUT=str(self.root / "output"), GITHUB_EVENT_NAME="workflow_dispatch",
                        GITHUB_REF="refs/heads/release/fixture", LETSSEAL_APP=APP)
        self.run_command(["git", "init", "-q"])
        (self.root / "fixture.txt").write_text("committed source\n")
        self.run_command(["git", "add", "fixture.txt"])
        self.run_command(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Fixture"])
        self.env["GITHUB_SHA"] = self.run_command(["git", "rev-parse", "HEAD"]).stdout.strip()

    def run_command(self, args, ok=True):
        result = subprocess.run(args, cwd=self.root, env=self.env, text=True, capture_output=True, timeout=45)
        if ok:
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout)
        return result

    def build(self, ok=True):
        return self.run_command(["bash", str(ROOT / "ci/release-source.sh")], ok)

    def validate(self, ok=True):
        return self.run_command(["node", str(ROOT / "ci/validate-release-manifest.mjs")], ok)

    def test_archive_is_bound_to_commit_and_reproducible(self):
        (self.root / "fixture.txt").write_text("uncommitted bytes must not ship\n")
        self.build()
        archive, = (self.root / "dist").iterdir()
        first = archive.read_bytes()
        with tarfile.open(archive) as source:
            self.assertEqual(source.extractfile("letsseal-snapshot-%s/fixture.txt" % self.env["GITHUB_SHA"]).read(), b"committed source\n")
        shutil.rmtree(self.root / "dist")
        self.build()
        self.assertEqual(first, archive.read_bytes())
        self.build(ok=False)

    def test_tag_and_event_refusals(self):
        self.run_command(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "tag", "-am", "Fixture", "v1.2.3"])
        self.env.update(GITHUB_REF="refs/tags/v1.2.3", GITHUB_EVENT_NAME="push")
        self.build()
        self.assertTrue((self.root / "dist/letsseal-source-1.2.3.tar.gz").is_file())
        shutil.rmtree(self.root / "dist")
        for ref in ("refs/tags/v1.2.3/escape", "refs/tags/v1.2.3\noutput=bad", "refs/heads/main"):
            self.env["GITHUB_REF"] = ref
            self.build(ok=False)
        self.env["GITHUB_REF"] = "refs/tags/v1.2.3"
        (self.root / "new").write_text("new commit")
        self.run_command(["git", "add", "new"])
        self.run_command(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Next"])
        self.build(ok=False)
        self.env["GITHUB_SHA"] = self.run_command(["git", "rev-parse", "HEAD"]).stdout.strip()
        self.build(ok=False)

    def test_real_action_and_manifest_fail_closed(self):
        self.build()
        archive, = (self.root / "dist").iterdir()
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        requests = []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                requests.append((self.path, self.headers.get("Authorization"), json.loads(body)))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"proof": "/d/" + digest, "state": "pending"}).encode())

        server = HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            self.env.update(INPUT_MODE="anchor", INPUT_FILES="dist/*.tar.gz", INPUT_APP="http://127.0.0.1:%s" % server.server_port,
                            INPUT_TOKEN="", NO_PROXY="127.0.0.1", no_proxy="127.0.0.1")
            action = self.root / "index.mjs"
            action.write_bytes((ROOT / "ci/github-action/index.mjs").read_bytes())
            self.run_command(["node", str(action)])
        finally:
            server.shutdown()
            server.server_close()
            thread.join()
        self.assertEqual(requests, [("/api/anchor", None, {"sha256": digest, "label": archive.name})])
        path = self.root / "sealbot-manifest.json"
        manifest = json.loads(path.read_text())
        manifest["app"] = APP
        path.write_text(json.dumps(manifest))
        self.validate()
        (self.root / "dist/sealbot-manifest.json").unlink()
        for field, value in (("sha256", "0" * 64), ("proof", "https://other.invalid/d/" + digest), ("ok", False), ("state", "unknown"), ("file", "other.tar.gz")):
            bad = copy.deepcopy(manifest)
            bad["results"][0][field] = value
            path.write_text(json.dumps(bad))
            self.validate(ok=False)
            self.assertFalse((self.root / "dist/sealbot-manifest.json").exists())
        path.write_text("invalid JSON")
        self.validate(ok=False)
        path.unlink()
        self.validate(ok=False)

    def test_operator_signing_fixture(self):
        tag = "v1.2.3"
        self.env.pop("CI", None)
        self.run_command(["git", "update-ref", "refs/heads/main", "HEAD"])
        signing_home = tempfile.TemporaryDirectory(prefix="letsseal-test-signers-")
        self.addCleanup(signing_home.cleanup)
        signer = Path(signing_home.name) / "signer"
        allowed = signer.with_name("allowed_signers")
        self.run_command(["ssh-keygen", "-q", "-t", "ecdsa", "-b", "384", "-N", "", "-f", str(signer)])
        allowed.write_text('fixture@example.invalid namespaces="git" ' + signer.with_suffix(".pub").read_text())
        allowed.chmod(0o600)
        self.run_command(["git", "tag", tag])
        self.env.update(GITHUB_REF=f"refs/tags/{tag}", GITHUB_EVENT_NAME="push")
        self.build()
        dist = self.root / "dist"
        archive, = dist.iterdir()
        original = archive.read_bytes()
        manifest = dist / "sealbot-manifest.json"
        sums = dist / "SHA256SUMS"

        def write_metadata(data):
            digest = hashlib.sha256(data).hexdigest()
            sums.write_text(f"{digest}  {archive.name}\n")
            manifest.write_text(json.dumps({"mode": "anchor", "app": APP, "results": [{
                "ok": True, "file": "dist/" + archive.name, "sha256": digest,
                "proof": "/d/" + digest, "state": "pending",
            }]}))

        def dry_run(requested_tag=tag, failure=None, signers=allowed, reviewed="refs/heads/main"):
            result = self.run_command(["node", str(ROOT / "ci/sign-release.mjs"), requested_tag,
                                       "--dry-run", "--fixture", str(dist), "--allowed-signers", str(signers),
                                       "--reviewed-ref", reviewed], ok=failure is None)
            if failure:
                self.assertIn(failure, result.stderr)
            else:
                self.assertIn("Dry run passed. No signing or upload performed.", result.stdout)

        write_metadata(original)
        dry_run("v9.9.9", "annotated release tag required")
        dry_run(failure="annotated release tag required")
        self.run_command(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                          "tag", "-afm", "Fixture", tag])
        dry_run(failure="carry an SSH signature")
        self.run_command(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                          "-c", "gpg.format=ssh", "-c", f"user.signingKey={signer}", "tag", "-sfm", "Fixture", tag])
        self.run_command(["git", "update-ref", "refs/heads/unrelated",
                          self.run_command(["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
                                            "commit-tree", "HEAD^{tree}", "-m", "Unrelated fixture"]).stdout.strip()])
        dry_run(failure="is not an ancestor", reviewed="refs/heads/unrelated")
        self.run_command(["git", "update-ref", "refs/remotes/origin/main", "HEAD"])
        for reviewed in ("refs/remotes/origin/main", f"refs/tags/{tag}", "refs/notes/reviewed", "main"):
            with self.subTest(reviewed=reviewed):
                dry_run(failure="local reviewed branch under refs/heads/", reviewed=reviewed)
        dry_run(failure="Allowed signers must be a regular file", signers=signer.with_name("missing"))
        local = self.root / "allowed_signers"
        local.write_bytes(allowed.read_bytes())
        local.chmod(0o600)
        dry_run(failure="outside the repository", signers=local)
        symlink = signer.with_name("allowed_signers_link")
        symlink.symlink_to(allowed)
        dry_run(failure="without symlinks", signers=symlink)
        for mode in (0o660, 0o606):
            with self.subTest(mode=oct(mode)):
                allowed.chmod(mode)
                dry_run(failure="group or world write access")
        allowed.chmod(0o600)
        impostor = signer.with_name("impostor")
        self.run_command(["ssh-keygen", "-q", "-t", "ecdsa", "-b", "384", "-N", "", "-f", str(impostor)])
        impostor_allowed = signer.with_name("impostor_allowed")
        impostor_allowed.write_text("impostor@example.invalid " + impostor.with_suffix(".pub").read_text())
        impostor_allowed.chmod(0o600)
        dry_run(failure="signature verification failed", signers=impostor_allowed)
        dry_run()

        for var in ("GITHUB_ACTIONS", "CI"):
            self.env[var] = ""
            dry_run(failure="must run on the operator's machine")
            self.env.pop(var)
        for var, value in (("NODE_TLS_REJECT_UNAUTHORIZED", "0"), ("NODE_EXTRA_CA_CERTS", "")):
            self.env[var] = value
            dry_run(failure="Unsafe TLS environment")
            self.env.pop(var)
        result = self.run_command(["node", str(ROOT / "ci/sign-release.mjs"), tag], ok=False)
        self.assertIn("requires a TTY", result.stderr)

        for data, error in ((original[:4] + b"\\x01" + original[5:], "gzip -n header"),
                            (original + gzip.compress(b"", mtime=0), "one complete gzip member"),
                            (original + b"\\x00", "one complete gzip member")):
            archive.write_bytes(data)
            write_metadata(data)
            dry_run(failure=error)
        archive.write_bytes(original)
        write_metadata(original)
        archive.write_bytes(original + b"changed")
        dry_run(failure="Archive hash does not match")
        archive.write_bytes(original)
        sums.write_text(sums.read_text() * 2)
        dry_run(failure="Archive hash does not match")
        write_metadata(original)
        manifest.write_text(manifest.read_text().replace('"pending"', '"failed"'))
        dry_run(failure="CI anchor manifest")
        manifest.unlink()
        dry_run(failure="Fixture download failed")

        altered = gzip.compress(b"different source", mtime=0)
        archive.write_bytes(altered)
        write_metadata(altered)
        dry_run(failure="does not reproduce the trusted local tag")

    def test_operator_signing_units(self):
        self.env.pop("CI", None)
        self.run_command(["node", "--test", str(ROOT / "ci/test-sign-release.mjs")])

    def test_operator_signing_excluded_from_workflows(self):
        for workflow in (ROOT / ".github/workflows").rglob("*"):
            if workflow.is_file():
                for text in ("sign-release", "LETSSEAL_RELEASE_KEY_FILE", "mode: sign"):
                    self.assertNotIn(text, workflow.read_text(), str(workflow))

    def test_workflow_authority_and_mutations(self):
        for name in ("release", "seal", "python-sdk"):
            workflow = yaml.load((ROOT / (".github/workflows/%s.yml" % name)).read_text(), Loader=UniqueLoader)
            workflow_policy(workflow, name == "release")
            bad = copy.deepcopy(workflow)
            bad["permissions"]["contents"] = "write"
            with self.assertRaises(AssertionError):
                workflow_policy(bad, name == "release")
        with self.assertRaises(ValueError):
            yaml.load("permissions: {}\npermissions: {}", Loader=UniqueLoader)
        release = yaml.load((ROOT / ".github/workflows/release.yml").read_text(), Loader=UniqueLoader)
        for mutate in (
            lambda w: w.update(env={"KEY": "${{ secrets.FIXTURE }}"}),
            lambda w: w.update(env={"KEY": "${{ secrets['FIXTURE'] }}"}),
            lambda w: w.update(env={"NO_PROXY": "localhost", "no_proxy": "localhost"}),
            lambda w: w["jobs"]["release"].update({"if": "always()"}),
            lambda w: w["jobs"]["seal"]["steps"][0]["with"].update({"persist-credentials": "true"}),
            lambda w: next(s for s in w["jobs"]["binaries"]["steps"] if s.get("name") == "Build").update(run="cargo build --release"),
        ):
            bad = copy.deepcopy(release)
            mutate(bad)
            with self.assertRaises(AssertionError):
                workflow_policy(bad, True)

    def test_release_asset_inventory(self):
        spec = importlib.util.spec_from_file_location("release_assets", ROOT / "ci/release-assets.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        source = self.root / "artifacts"
        source.mkdir()
        for name in ("sealbot-macos-arm64", "sealbot-macos-x64", "sealbot-linux-x64", "sealbot-windows-x64.exe"):
            (source / name).mkdir()
            (source / name / name).write_bytes(b"synthetic binary")
        sealed = source / "sealed-source"
        sealed.mkdir()
        archive = sealed / "letsseal-source-0.1.0.tar.gz"
        archive.write_bytes(b"synthetic source bytes")
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        manifest = {"mode": "anchor", "app": APP, "results": [{"ok": True, "file": "dist/" + archive.name,
                    "sha256": digest, "proof": "/d/" + digest, "state": "pending"}]}
        (sealed / "sealbot-manifest.json").write_text(json.dumps(manifest))
        sdk = source / "python-sdk"
        sdk.mkdir()
        metadata = b"Name: letsseal\nVersion: 0.1.0\n"
        with zipfile.ZipFile(sdk / "letsseal-0.1.0-py3-none-any.whl", "w") as package:
            package.writestr("letsseal-0.1.0.dist-info/METADATA", metadata)
        with tarfile.open(sdk / "letsseal-0.1.0.tar.gz", "w:gz") as package:
            member = tarfile.TarInfo("letsseal-0.1.0/PKG-INFO")
            member.size = len(metadata)
            package.addfile(member, io.BytesIO(metadata))
        output = self.root / "published"
        module.assemble(source, output)
        self.assertEqual(len(list(output.iterdir())), 9)
        for line in (output / "SHA256SUMS").read_text().splitlines():
            expected, name = line.split("  ")
            self.assertEqual(hashlib.sha256((output / name).read_bytes()).hexdigest(), expected)
        shutil.rmtree(output)
        extra = sdk / "unexpected"
        extra.write_bytes(b"unexpected")
        with self.assertRaises(AssertionError):
            module.assemble(source, output)
        extra.unlink()
        binary = source / "sealbot-linux-x64/sealbot-linux-x64"
        binary.unlink()
        binary.symlink_to(archive)
        with self.assertRaises(AssertionError):
            module.assemble(source, output)
        binary.unlink()
        with self.assertRaises(AssertionError):
            module.assemble(source, output)
        binary.write_bytes(b"synthetic binary")
        with zipfile.ZipFile(sdk / "letsseal-0.1.0-py3-none-any.whl", "w") as package:
            package.writestr("letsseal-0.1.0.dist-info/METADATA", b"Name: letsseal\nVersion: 9.9.9\n")
        with self.assertRaises(AssertionError):
            module.assemble(source, output)
        self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
