import os
from pathlib import Path
import subprocess
import tempfile
import unittest

from cryptography import x509
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import SignatureAlgorithmOID


CA_SCRIPT = Path(__file__).resolve().parents[1] / "ca" / "setup-ca.sh"


class CaPolicyEpochTests(unittest.TestCase):
    def test_p384_compatibility_chain(self):
        with tempfile.TemporaryDirectory() as work:
            out = Path(work) / "ca"
            env = dict(os.environ, LETSSEAL_CA_DIR=str(out), LETSSEAL_P12_PASS="lab-fixture-password",
                       LETSSEAL_CA_POLICY_EPOCH="2")

            def ca(*args, expected=0, settings=env):
                result = subprocess.run(["bash", str(CA_SCRIPT), *args], env=settings,
                                        text=True, capture_output=True, timeout=30)
                self.assertEqual(result.returncode, expected, result.stdout + result.stderr)
                return result

            ca("init")
            ca("identity-init")
            ca("org", "test-org", "Example Ltd")
            for name in ("root-ca.crt", "intermediate.crt", "identity-ca.crt", "orgs/test-org/signing.crt"):
                cert = x509.load_pem_x509_certificate((out / name).read_bytes())
                self.assertIsInstance(cert.public_key().curve, ec.SECP384R1)
                self.assertEqual(cert.signature_algorithm_oid, SignatureAlgorithmOID.ECDSA_WITH_SHA384)

            for curve in ("secp384r1", "prime256v1"):
                key_path = Path(work) / f"{curve}.key"
                csr_path = Path(work) / f"{curve}.csr"
                subprocess.run([
                    "openssl", "ecparam", "-name", curve, "-genkey", "-noout", "-out", str(key_path),
                ], check=True, capture_output=True, timeout=30)
                subprocess.run([
                    "openssl", "req", "-new", "-key", str(key_path), "-subj", "/CN=CSR fixture", "-out", str(csr_path),
                ], check=True, capture_output=True, timeout=30)
                if curve == "secp384r1":
                    ca("sign-csr", curve, str(csr_path))
                    cert = x509.load_pem_x509_certificate((out / "certs" / curve / "signing.crt").read_bytes())
                    self.assertIsInstance(cert.public_key().curve, ec.SECP384R1)
                else:
                    self.assertIn("requires a valid P-384 key", ca("sign-csr", curve, str(csr_path), expected=1).stderr)
                    self.assertFalse((out / "certs" / curve).exists())

            reused = out / "orgs" / "test-org" / "signing.key"
            reused.write_bytes((Path(work) / "prime256v1.key").read_bytes())
            ca("reissue-org", "test-org", "Example Ltd", expected=1)

            ca("org", "wrong-epoch", "Example Ltd", expected=1,
               settings=dict(env, LETSSEAL_CA_POLICY_EPOCH="1"))
            (out / "ca-policy-epoch").unlink()
            ca("org", "wrong-epoch", "Example Ltd", expected=1)
            result = ca("org", "wrong-epoch", "Example Ltd", expected=1,
                        settings=dict(env, LETSSEAL_CA_POLICY_EPOCH="1"))
            self.assertIn("requires a valid prime256v1 key", result.stderr)
            self.assertFalse((out / "orgs" / "wrong-epoch").exists())

    def test_existing_epoch_one_layout(self):
        with tempfile.TemporaryDirectory() as work:
            env = dict(os.environ, LETSSEAL_CA_DIR=work, LETSSEAL_P12_PASS="lab-fixture-password")
            env.pop("LETSSEAL_CA_POLICY_EPOCH", None)
            for args in (("init",), ("org", "test-org", "Example Ltd")):
                result = subprocess.run(["bash", str(CA_SCRIPT), *args], env=env,
                                        text=True, capture_output=True, timeout=30)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            root = x509.load_pem_x509_certificate((Path(work) / "root-ca.crt").read_bytes())
            self.assertIsInstance(root.public_key().curve, ec.SECP256R1)
