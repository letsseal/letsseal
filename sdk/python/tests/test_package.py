"""Build real SDK archives and exercise the installed wheel with synthetic HTTP."""
import email.parser
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
import venv
import zipfile

SDK = Path(__file__).resolve().parents[1]
SETUPTOOLS = "84.1.0"
PIP = "26.2.1"
OUTPUT = None

SMOKE = r'''
import hashlib
import importlib.metadata
import json
from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
import sys
import tempfile
import threading
import letsseal
from letsseal import LetsSeal, LetsSealError, SealResult, CertResult, AnchorResult, sha256_hex

assert Path(sys.prefix).resolve() in Path(letsseal.__file__).resolve().parents
assert importlib.metadata.requires("letsseal") is None
assert letsseal.__version__ == "0.1.0"
assert set(letsseal.__all__) == {"LetsSeal", "LetsSealError", "SealResult", "SealedFile", "CertResult", "AnchorResult", "AnchorStatus", "sha256_hex"}
source = b"%PDF synthetic SDK input"
sealed = b"%PDF synthetic HTTP response, not a cryptographic signature"
seen = []
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def reply(self, status, body, content_type="application/json", extra=()):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for name, value in extra:
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)
    def do_GET(self):
        seen.append((self.path, self.headers.get("Authorization"), b""))
        self.reply(200, b'{"ok":true}')
    def do_POST(self):
        size = int(self.headers["Content-Length"])
        assert 0 < size < 16384
        body = self.rfile.read(size)
        seen.append((self.path, self.headers.get("Authorization"), body))
        if self.path in ("/seal", "/verify"):
            message = BytesParser(policy=policy.default).parsebytes(
                ("Content-Type: " + self.headers["Content-Type"] + "\r\nMIME-Version: 1.0\r\n\r\n").encode() + body)
            parts = {part.get_param("name", header="content-disposition"): part.get_payload(decode=True) for part in message.iter_parts()}
            if self.path == "/seal":
                assert parts == {"org_slug": b"fixture-org", "reason": b"SDK fixture", "timestamp": b"false", "file": source}
                self.reply(200, sealed, "application/pdf", [("x-letsseal-sha256", hashlib.sha256(sealed).hexdigest()), ("x-letsseal-cert-cn", "Synthetic fixture")])
            elif parts["file"] == sealed:
                self.reply(200, b'{"fixture":true,"intact":true}')
            else:
                self.reply(422, b"synthetic refusal", "text/plain")
        elif self.path == "/anchor/hash":
            assert json.loads(body) == {"sha256": hashlib.sha256(source).hexdigest()}
            assert source not in body
            self.reply(200, json.dumps({"ots_b64":"c3ludGhldGlj", "status":{"state":"pending", "file_sha256":hashlib.sha256(source).hexdigest()}}).encode())
        elif self.path == "/cert/sign":
            assert json.loads(body) == {"id":"fixture", "csr":"synthetic CSR", "profile":"document"}
            self.reply(200, b'{"id":"fixture","profile":"document","certificate":"synthetic certificate","chain":"synthetic chain"}')
        else:
            self.reply(404, b"unknown synthetic endpoint", "text/plain")
server = HTTPServer(("127.0.0.1", 0), Handler)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
try:
    client = LetsSeal("http://127.0.0.1:%d" % server.server_port, headers={"Authorization":"Bearer synthetic-sdk-fixture"}, timeout=5)
    assert client.health() == {"ok":True}
    with tempfile.TemporaryDirectory() as directory:
        file = Path(directory) / "fixture.pdf"
        file.write_bytes(source)
        result = client.seal(file, org="fixture-org", reason="SDK fixture", timestamp=False)
        assert isinstance(result, SealResult) and result.pdf == sealed
        assert result.sha256 == sha256_hex(sealed) and result.cert_cn == "Synthetic fixture"
        assert client.verify(result.pdf) == {"fixture":True,"intact":True}
        anchor = client.anchor_local(file)
        assert isinstance(anchor, AnchorResult) and anchor.ots_b64 == "c3ludGhldGlj"
        assert anchor.status.state == "pending" and anchor.status.file_sha256 == sha256_hex(source)
    cert = client.sign_csr("fixture", "synthetic CSR")
    assert isinstance(cert, CertResult) and cert.id == "fixture" and cert.chain == "synthetic chain"
    try:
        client.verify(b"refuse this synthetic input")
        raise AssertionError("HTTP error was swallowed")
    except LetsSealError as error:
        assert error.status == 422 and error.body == "synthetic refusal"
    try:
        LetsSeal("http://remote.invalid")
        raise AssertionError("remote plaintext was accepted")
    except ValueError:
        pass
    assert len(seen) == 6
    assert all(row[1] == "Bearer synthetic-sdk-fixture" for row in seen)
    print(json.dumps({"ok":True,"requests":len(seen),"scope":"installed wheel API against synthetic loopback HTTP; no signing or external service claim"}))
finally:
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
    assert not thread.is_alive()
'''


def run(argv, cwd, env=None):
    if env is None:
        env = {key: value for key, value in os.environ.items()
               if not key.startswith("PIP_") and key not in ("PYTHONPATH", "PYTHONHOME")}
        env.update(PIP_CONFIG_FILE=os.devnull, PIP_DISABLE_PIP_VERSION_CHECK="1")
    result = subprocess.run(argv, cwd=cwd, env=env, text=True, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, timeout=180)
    if result.returncode:
        raise AssertionError("command failed: %s\n%s" % (argv[:4], result.stdout[-12000:]))
    return result.stdout


def metadata(raw):
    message = email.parser.BytesParser().parsebytes(raw)
    assert message["Name"] == "letsseal"
    assert message["Version"] == "0.1.0"
    assert message["Requires-Python"] == ">=3.8"
    assert message.get_all("Requires-Dist") is None
    return message


class PackageTests(unittest.TestCase):
    def test_archives_and_installed_public_api(self):
        self.assertGreaterEqual(sys.version_info, (3, 10), "source build tests require Python 3.10+")
        self.assertIn('requires = ["setuptools==%s"]' % SETUPTOOLS, (SDK / "pyproject.toml").read_text())
        original = {str(p.relative_to(SDK)): hashlib.sha256(p.read_bytes()).hexdigest()
                    for p in SDK.rglob("*") if p.is_file() and "__pycache__" not in p.parts}
        with tempfile.TemporaryDirectory(prefix="letsseal-sdk-package-") as temporary:
            root = Path(temporary)
            source = root / "source"
            shutil.copytree(SDK, source, ignore=shutil.ignore_patterns("__pycache__", "dist", "build", "*.egg-info", ".venv"))
            build_env = root / "build-env"
            venv.EnvBuilder(with_pip=True).create(build_env)
            python = build_env / "bin/python"
            run([str(python), "-m", "pip", "install", "--disable-pip-version-check", "--no-cache-dir", "--no-deps", "pip==" + PIP, "setuptools==" + SETUPTOOLS], root)
            installed = json.loads(run([str(python), "-m", "pip", "list", "--format=json", "--disable-pip-version-check"], root))
            self.assertEqual({row["name"].lower(): row["version"] for row in installed}, {"pip": PIP, "setuptools": SETUPTOOLS})
            dist = root / "dist"
            dist.mkdir()
            run([str(python), "-I", "-c", "import os; from setuptools.build_meta import build_sdist,build_wheel; os.chdir(%r); build_sdist(%r); build_wheel(%r)" % (str(source), str(dist), str(dist))], root)
            sdists = list(dist.glob("*.tar.gz"))
            wheels = list(dist.glob("*.whl"))
            self.assertEqual(len(sdists), 1)
            self.assertEqual(len(wheels), 1)
            self.assertTrue(wheels[0].name.endswith("-py3-none-any.whl"))
            with zipfile.ZipFile(wheels[0]) as wheel:
                names = wheel.namelist()
                self.assertEqual(len(names), len(set(names)))
                self.assertEqual({name for name in names if name.startswith("letsseal/")}, {"letsseal/__init__.py", "letsseal/client.py"})
                metadata(wheel.read("letsseal-0.1.0.dist-info/METADATA"))
                self.assertIn(b"Tag: py3-none-any", wheel.read("letsseal-0.1.0.dist-info/WHEEL"))
                for name in ("letsseal/__init__.py", "letsseal/client.py"):
                    self.assertEqual(wheel.read(name), (SDK / name).read_bytes())
            unpacked = root / "unpacked"
            unpacked.mkdir()
            with tarfile.open(sdists[0]) as archive:
                seen = set()
                for member in archive.getmembers():
                    name = PurePosixPath(member.name)
                    self.assertFalse(name.is_absolute())
                    self.assertNotIn("..", name.parts)
                    self.assertNotIn(member.name, seen)
                    seen.add(member.name)
                    self.assertTrue(member.isfile() or member.isdir())
                    self.assertEqual(name.parts[0], "letsseal-0.1.0")
                    target = unpacked.joinpath(*name.parts)
                    if member.isdir():
                        target.mkdir(parents=True, exist_ok=True)
                    else:
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_bytes(archive.extractfile(member).read())
                metadata((unpacked / "letsseal-0.1.0/PKG-INFO").read_bytes())
            rebuilt = root / "rebuilt"
            rebuilt.mkdir()
            run([str(python), "-I", "-c", "import os; from setuptools.build_meta import build_wheel; os.chdir(%r); build_wheel(%r)" % (str(unpacked / "letsseal-0.1.0"), str(rebuilt))], root)
            rebuilt_wheel, = rebuilt.glob("*.whl")
            with zipfile.ZipFile(wheels[0]) as original_wheel, zipfile.ZipFile(rebuilt_wheel) as roundtrip:
                self.assertEqual(set(original_wheel.namelist()), set(roundtrip.namelist()))
                for name in original_wheel.namelist():
                    self.assertEqual(original_wheel.read(name), roundtrip.read(name), "sdist rebuilt different wheel content: " + name)
            runtime = root / "runtime"
            venv.EnvBuilder(with_pip=False).create(runtime)
            runtime_python = runtime / "bin/python"
            run([str(python), "-m", "pip", "--python", str(runtime_python), "install", "--no-index", "--no-deps", str(rebuilt_wheel)], root)
            env = dict(os.environ, NO_PROXY="127.0.0.1,localhost", no_proxy="127.0.0.1,localhost")
            result = run([str(runtime_python), "-I", "-c", SMOKE], root, env)
            self.assertTrue(json.loads(result)["ok"])
            if OUTPUT is not None:
                OUTPUT.mkdir(parents=True, exist_ok=False)
                shutil.copyfile(rebuilt_wheel, OUTPUT / rebuilt_wheel.name)
                shutil.copyfile(sdists[0], OUTPUT / sdists[0].name)
        self.assertEqual(original, {str(p.relative_to(SDK)): hashlib.sha256(p.read_bytes()).hexdigest()
                                  for p in SDK.rglob("*") if p.is_file() and "__pycache__" not in p.parts})


if __name__ == "__main__":
    if sys.argv[1:] == ["--installed-wheel"]:
        subprocess.run([sys.executable, "-I", "-c", SMOKE], check=True, timeout=45)
    else:
        if len(sys.argv) == 3 and sys.argv[1] == "--wheel-output":
            OUTPUT = Path(sys.argv[2]).resolve()
            sys.argv = [sys.argv[0]]
        unittest.main()
