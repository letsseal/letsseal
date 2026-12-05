# Web environment

Copy `.env.example` to `web/.env` and fill in the values. The boot audit in
`instrumentation.ts` refuses to start in production if a fatal setting is missing
and logs warnings for other settings it checks.

## PostgreSQL and service URLs

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | PostgreSQL connection URL for development and production. For local development with Homebrew, run `brew install postgresql@17`, `brew services start postgresql@17`, then `createdb letsseal`. |
| `DATABASE_POOL_MAX` | Optional per-process PostgreSQL connection limit. The default is roughly two connections per core plus one, capped at 20. This leaves room for a couple of instances under the standard PostgreSQL `max_connections` of 100. Raise the limit on larger hosts where the database has capacity. When the pool is exhausted, transactions throw after failing to acquire a connection. A signing request failing on its audit write is the clearest symptom. |
| `SIGNING_SERVICE_URL` | Base URL of the signing service, typically `http://127.0.0.1:8081`. |
| `APP_URL` | Public base URL used for proof and email links. If unset, those links use `http://localhost:3000`. |
| `CA_DIR` | Path to the CA output directory used by the web app. The example uses `../ca/out`. |

## Secrets and anchoring

| Variable | Purpose |
| --- | --- |
| `AUTH_SECRET` | Required in production. Signs sessions, the identity sealing flow cookie and the audit chain when `AUDIT_HMAC_SECRET` is unset. Generate with `openssl rand -base64 32`. |
| `LETSSEAL_SERVICE_TOKEN` | Required in production. Shared bearer token sent on every signing service call. Match `LETSSEAL_SERVICE_TOKEN` in `signing-service/.env`. Generate with `openssl rand -hex 32`. |
| `AUDIT_HMAC_SECRET` | Recommended dedicated key for the tamper-evident audit chain. If unset, the chain uses `AUTH_SECRET`, so rotating the session secret invalidates historical audit trails. Generate with `openssl rand -hex 32`. |
| `CRON_SECRET` | Bearer token required by `POST /api/anchors/upgrade`. The cron job advances pending Bitcoin anchors and anchors the transparency log root. Without the secret, the endpoint rejects every call and anchors left to this job stay pending. Generate with `openssl rand -hex 32`. |

With `CRON_SECRET` available in the cron environment, schedule the request every
30 minutes.

```cron
*/30 * * * * curl -fsS -X POST -H "Authorization: Bearer $CRON_SECRET" http://localhost:3000/api/anchors/upgrade
```

## Reverse proxy and sessions

Set `TRUSTED_PROXY` to match the proxy in front of the web app. The selected
header supplies the client IP for sign-in throttling, access-code lockouts,
report, verification and signup caps, and the signer IP in the audit trail.
Production startup requires a valid mode.

| Mode | Client IP source |
| --- | --- |
| `cloudflare` | `CF-Connecting-IP` from a Cloudflare tunnel or proxy. |
| `xrealip` | `X-Real-IP`, as set by `deploy/nginx-letsseal.conf`. |
| `xff` | The last hop in `X-Forwarded-For`. |
| `none` | Ignores all forwarding headers. Use only for a directly reachable origin. |

When using a proxy, restrict access to the origin to that proxy and have it clear
the other forwarding headers, as the supplied nginx configuration does. Direct
access would let callers supply the trusted header themselves and spoof their
client IP. An unset mode collapses callers into one shared rate-limit bucket,
where one caller can lock everyone out. The `none` mode also applies IP limits
globally and leaves the signer IP unidentified.

| Variable | Purpose |
| --- | --- |
| `AUTH_TRUST_HOST` | Set to `true` behind a reverse proxy or tunnel such as nginx or Cloudflare so Auth.js trusts the forwarded host. The app already sets `trustHost: true` in `auth.ts`, so setting this variable is harmless. |
| `AUTH_URL` | Canonical authentication origin. Required behind a proxy or tunnel that rewrites `Host`, for example when cloudflared forwards `Host: localhost:3000`. Auth.js uses this origin to build OAuth callback URLs. A wrong origin makes Google reject the callback URL with `redirect_uri_mismatch`. Leave `AUTH_URL` unset for local development. |
| `AUTH_SESSION_MAX_AGE` | Session lifetime in seconds. Defaults to `604800` (seven days). Sessions use JWTs, so this bounds the useful life of a stolen token. The session version check in `auth.ts` cuts off signed-out users and users whose role has changed sooner. |

## OAuth sign-in

All providers are optional and self-hostable. Setting both credentials enables
the provider and displays its “Continue with” button. Leave either credential
blank to hide the provider. Email and password sign-in remains available. The
registry and instructions for adding providers are in `lib/oauth-providers.ts`.

Register `https://app.letsseal.org/api/auth/callback/<provider-id>` with each
provider, substituting your public origin if different. For local development,
register `http://localhost:3000/api/auth/callback/<provider-id>`.

| Provider ID | Credentials and settings |
| --- | --- |
| `google` | `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET` |
| `github` | `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET` |
| `microsoft-entra-id` | `AUTH_MICROSOFT_ENTRA_ID_ID`, `AUTH_MICROSOFT_ENTRA_ID_SECRET`, and the tenant issuer `AUTH_MICROSOFT_ENTRA_ID_ISSUER`. Use `https://login.microsoftonline.com/common/v2.0` for any account. |
| `facebook` | `AUTH_FACEBOOK_ID`, `AUTH_FACEBOOK_SECRET` |
| `apple` | `AUTH_APPLE_ID`, `AUTH_APPLE_SECRET` |
| `gitlab` | `AUTH_GITLAB_ID`, `AUTH_GITLAB_SECRET` |
| `discord` | `AUTH_DISCORD_ID`, `AUTH_DISCORD_SECRET` |
| `linkedin` | `AUTH_LINKEDIN_ID`, `AUTH_LINKEDIN_SECRET` |

## Browser identity sealing

The browser sealing flow verifies the signer's identity with Google or GitHub.
It reuses the sign-in OAuth credentials by default and uses the separate
`<AUTH_URL>/api/identity/callback` redirect URI.

| Variables | Setup |
| --- | --- |
| `IDENTITY_GOOGLE_ID`, `IDENTITY_GOOGLE_SECRET` | Optional credentials for a separate Google sealing app. Google supports multiple redirect URIs, so you can add the sealing callback to the existing sign-in app and reuse `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`. Set `OIDC_GOOGLE_CLIENT_ID` in the signing service to the sealing client's ID so it matches the token audience. With shared credentials this is `AUTH_GOOGLE_ID`. |
| `IDENTITY_GITHUB_ID`, `IDENTITY_GITHUB_SECRET` | Credentials for a dedicated GitHub OAuth App. GitHub allows one callback per app, so give the sealing app the identity callback. These credentials override the GitHub sign-in credentials for sealing. |

Provision the identity issuer and enable the provider in the signing service.
See the [signing service environment reference](../signing-service/ENVIRONMENT.md).

## Email

Use any SMTP provider for signing invites (Sign / Tier 1 attribution),
completion delivery and credential emails. If `SMTP_HOST` and `SMTP_FROM` are
unset, email silently skips delivery. Invites fall back to manual link sharing,
which provides weaker attribution flagged in the interface. Completion and
credential emails are skipped.

| Variable | Purpose |
| --- | --- |
| `SMTP_HOST` | SMTP server hostname. For AWS SES, use `email-smtp.<region>.amazonaws.com`. |
| `SMTP_PORT` | SMTP server port. The example uses `587`, also used by SES. |
| `SMTP_USER`, `SMTP_PASS` | SMTP login credentials. Use the SES SMTP credentials when sending through SES. |
| `SMTP_FROM` | Sender address. For SES, use an address on an SES-verified domain. Organisation emails use `{Org} via Let's Seal` as the display name, the configured sender address, and the organisation's own address as Reply-To. |
| `SES_CONFIGURATION_SET` | Optional name of a configuration set you create in SES. It tags every send so bounce and complaint reputation, suppression and the sending pause can be managed separately from other projects on the same SES account. |

## Blob storage

Storage holds sealed PDFs, `.ots` proofs and working copies. Leave the bucket
blank to use local disk at `./storage`, the default for development and an
option for self-hosting. The hosted service uses Backblaze B2 for low storage
costs and free egress. Cloudflare R2, AWS S3 and MinIO also work. Files are
gzip-compressed at rest and automatically deduplicated by content hash.

| Variable | Purpose |
| --- | --- |
| `STORAGE_S3_BUCKET` | Bucket name for an S3-compatible object store. Setting it enables object storage. |
| `STORAGE_S3_ENDPOINT` | Service endpoint. For B2 use `https://s3.<region>.backblazeb2.com`. For R2 use `https://<acct>.r2.cloudflarestorage.com`. |
| `STORAGE_S3_REGION` | Bucket region, such as `us-west-004` for B2. Use `auto` for R2. |
| `STORAGE_S3_ACCESS_KEY_ID` | Access key identifier. For B2, use the application `keyID`. |
| `STORAGE_S3_SECRET_ACCESS_KEY` | Secret access key. For B2, use the `applicationKey`. |
| `STORAGE_S3_PREFIX` | Optional key prefix within the bucket, such as `prod/`. |

## Distributed rate limiting

| Variables | Purpose |
| --- | --- |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | Optional Upstash Redis REST endpoint and token. Set both to share every per-IP and per-identifier limit across web instances. Without them, the limiters run in memory per process, which suits a single instance. Redis errors fall back to in-memory limits so requests can continue. |
