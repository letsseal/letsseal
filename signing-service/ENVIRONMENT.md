# Signing service environment

Copy `.env.example` to `signing-service/.env`, which Git ignores. The
`run.sh` script loads this file. The service holds CA and signing keys, so
bind it only to localhost. The script binds to `127.0.0.1`.

## Service access and signing keys

| Variable | Purpose |
| --- | --- |
| `LETSSEAL_SERVICE_TOKEN` | Required for guarded endpoints. The web tier sends it as a bearer token on every call. Match `LETSSEAL_SERVICE_TOKEN` in `web/.env`. If unset, every guarded endpoint returns HTTP 503. |
| `LETSSEAL_P12_PASS` | Passphrase protecting the organisation signing PKCS#12 bundles and the identity issuer bundle. Use the passphrase supplied when running `ca/setup-ca.sh`. If unset, `/seal*` endpoints return HTTP 503. |
| `LETSSEAL_CA_DIR` | Path to the CA output directory, which holds `root-ca.crt`, the intermediate, `orgs/` and `certs/`. Defaults to `../ca/out`. |
| `LETSSEAL_ENV` | Set to `production` to hide the interactive documentation and OpenAPI schema. |

## Identity sealing

The signing service verifies a Google, GitHub or other OIDC provider proof
before issuing an identity certificate. Run `ca/setup-ca.sh identity-init`
to provision `certs/_identity/issuer.p12`.

An OIDC provider requires its client ID, which is the expected token audience.
For browser sealing, use the same client ID as the web tier. When Google sign-in
and sealing share credentials, set `OIDC_GOOGLE_CLIENT_ID` to `AUTH_GOOGLE_ID`
from `web/.env`. For a dedicated Google sealing app, use `IDENTITY_GOOGLE_ID`.

| Variables | Purpose |
| --- | --- |
| `OIDC_GOOGLE_CLIENT_ID` | Enables Google and sets the expected token audience. |
| `OIDC_MICROSOFT_CLIENT_ID`, `OIDC_MICROSOFT_ISSUER` | Microsoft Entra ID client ID and issuer. Set the tenant explicitly in the issuer URL, such as `https://login.microsoftonline.com/<tenant>/v2.0`. |
| `OIDC_APPLE_CLIENT_ID` | Enables Apple and sets the expected token audience. |
| `OIDC_EXTRA_PROVIDER`, `OIDC_EXTRA_CLIENT_ID`, `OIDC_EXTRA_ISSUER` | Configure one additional standards-compliant OIDC provider. Set its identifier (for example `okta`), client ID as the expected audience, and issuer (for example `https://<your-domain>/oauth2/default`). |
| `OIDC_GITHUB_ENABLED` | Set to `1` to enable GitHub's OAuth adapter. It verifies proofs via the GitHub API. |
