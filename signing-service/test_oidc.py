import base64
import json
import time
import unittest
from unittest.mock import Mock, patch

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature

from oidc import IdentityError, _verify_jwt, verify_github, verify_oidc


def b64(data):
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def integer(value, length=None):
    return value.to_bytes(length or (value.bit_length() + 7) // 8, "big")


def signing_input(alg, claims):
    header = {"alg": alg, "kid": "provider-key", "typ": "JWT"}
    return ".".join(b64(json.dumps(part).encode()) for part in (header, claims)).encode()


class OidcTests(unittest.TestCase):
    issuer = "https://accounts.google.com"
    audience = "test-client.apps.googleusercontent.com"

    def claims(self):
        return {
            "iss": self.issuer, "aud": self.audience, "sub": "123456789",
            "email": "Alice@example.org", "email_verified": True,
            "iat": int(time.time()), "exp": int(time.time()) + 600,
        }

    def test_google_rs256_id_token(self):
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        numbers = key.public_key().public_numbers()
        jwks = {"keys": [{
            "kty": "RSA", "alg": "RS256", "use": "sig", "kid": "provider-key",
            "n": b64(integer(numbers.n)), "e": b64(integer(numbers.e)),
        }]}
        message = signing_input("RS256", self.claims())
        signature = key.sign(message, padding.PKCS1v15(), hashes.SHA256())
        token = message.decode() + "." + b64(signature)
        with patch.dict("os.environ", {"OIDC_GOOGLE_CLIENT_ID": self.audience}), patch(
            "oidc._cached_get_json", side_effect=[{"jwks_uri": "https://www.googleapis.com/oauth2/v3/certs"}, jwks],
        ):
            result = verify_oidc("google", token)
        self.assertEqual(result["email"], "alice@example.org")
        self.assertEqual(result["subject"], "123456789")

    def test_refuses_valid_es256_signature_from_matching_jwk(self):
        key = ec.generate_private_key(ec.SECP256R1())
        numbers = key.public_key().public_numbers()
        jwks = {"keys": [{
            "kty": "EC", "crv": "P-256", "alg": "ES256", "kid": "provider-key",
            "x": b64(integer(numbers.x, 32)), "y": b64(integer(numbers.y, 32)),
        }]}
        message = signing_input("ES256", self.claims())
        r, s = decode_dss_signature(key.sign(message, ec.ECDSA(hashes.SHA256())))
        token = message.decode() + "." + b64(integer(r, 32) + integer(s, 32))
        with self.assertRaisesRegex(IdentityError, "disallowed alg"):
            _verify_jwt(token, jwks, self.issuer, self.audience)

    def test_refuses_algorithms_without_provider_requirement(self):
        for alg in ("ES384", "ES512", "EdDSA", "RS384", "RS512", "PS256", "none", "HS256"):
            with self.subTest(alg=alg):
                token = signing_input(alg, self.claims()).decode() + ".AA"
                with self.assertRaisesRegex(IdentityError, "disallowed alg"):
                    _verify_jwt(token, {}, self.issuer, self.audience)

    def test_github_oauth_access_token(self):
        user = Mock()
        user.json.return_value = {"id": 123, "login": "alice", "name": "Alice"}
        emails = Mock()
        emails.json.return_value = [
            {"email": "unverified@example.org", "primary": True, "verified": False},
            {"email": "Alice@example.org", "primary": True, "verified": True},
        ]
        with patch("oidc.requests.get", side_effect=[user, emails]) as get:
            result = verify_github("gho_test_token")
        self.assertEqual([call.args[0] for call in get.call_args_list], [
            "https://api.github.com/user", "https://api.github.com/user/emails",
        ])
        self.assertTrue(all(call.kwargs["headers"]["Authorization"] == "Bearer gho_test_token"
                            for call in get.call_args_list))
        self.assertEqual(result["email"], "alice@example.org")
        self.assertEqual(result["account_url"], "https://github.com/alice")
        self.assertEqual(result["subject"], "123")
