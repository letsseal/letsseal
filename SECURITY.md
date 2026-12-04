# Security policy

Let's Seal exists so that a document can be proven authentic by anyone, with no
trust in us. A flaw that lets a seal be forged, a proof be faked, or a
verification result be influenced is the most serious class of bug this project
can have. We want to hear about it early and we will work with you on it.

## Reporting a vulnerability

**Use GitHub private vulnerability reporting.** Open the repository's **Security**
tab and choose **Report a vulnerability**. The report stays private to you and the
maintainers, and it gives us a private fork to develop and review the fix in.

If you would rather use email, write to **security@letsseal.org**. Please put
"vulnerability report" in the subject.

Do not open a public issue, a pull request, or a discussion for a security
finding. Keep the details private until we publish the corresponding security
advisory within the reporting window below.

### What to include

The more of this you can give us, the faster the fix lands.

- What the flaw is, and what an attacker gains from it.
- The exact component: the web app, the signing service, the CA hierarchy, the
  transparency log, the anchoring path, the CLI, an SDK, the GitHub Action, or
  the SEAL specification itself.
- A reproduction. A minimal proof of concept beats a description.
- The version, commit, or the hosted URL you tested against.
- Anything you already know about the blast radius.

## What happens next

| Stage | Target |
| --- | --- |
| We acknowledge your report | 3 working days |
| We confirm or reject it, with reasoning | 10 working days |
| Fix shipped for a critical finding | 30 days |
| Public advisory | On release of the fix, or 90 days, whichever is first |

If a finding is critical and actively exploitable we will move faster than the
table and tell you so.

We publish a GitHub Security Advisory for every confirmed finding. You are
credited by whatever name and link you ask for, and you can ask to stay
anonymous. We run no paid bounty.

## Scope

**In scope.** The hosted service at `letsseal.org`, `app.letsseal.org` and
`verify.letsseal.org`; everything in this repository, including the web
application, the signing service, the CA and certificate handling, the RFC 6962
transparency log, the ledger anchoring path, the audit trail, the CLIs, the SDKs,
the GitHub Action, and the SEAL specification.

Findings we consider especially valuable:

- Forging a seal, or making an invalid seal verify as authentic.
- Producing a valid-looking proof for a document that was never sealed.
- Backdating, or otherwise defeating the ledger timestamp.
- Breaking transparency-log append-only behaviour, or forging an inclusion proof.
- Escaping an organisation's tenant boundary, or reading another tenant's
  documents, keys, or audit trail.
- Getting the signing service to issue a certificate for an identity that the
  requester does not control.
- Tampering with the audit chain without detection.

**Out of scope.** Findings that require the operator's own host or database to be
already compromised; social engineering of our staff or users; physical attacks;
volumetric denial of service; missing hardening headers with no demonstrated
impact; scanner output with no working proof of concept; and reports about third
party services we consume rather than about our use of them.

## Safe harbour

Research carried out in good faith under this policy is authorised, and we will
not pursue legal action over it. Stay within these lines:

- Test against your own organisation and your own documents.
- Access only the minimum data needed to demonstrate the flaw, and delete it
  afterwards. If you encounter someone else's data, stop and tell us.
- Leave the service running for other people. No volumetric testing, no spam, no
  degradation of the verification path.
- Give us the reporting window above before going public.

## Verifying a release

CI builds the release and submits the source archive's SHA-256 digest for
Bitcoin anchoring without a Let's Seal credential. The anchor state in
`sealbot-manifest.json` reflects build time. A `pending` state means the
timestamp is awaiting confirmation.

Starting with the first release signed under this policy, the maintainer runs
`ci/sign-release.mjs` locally. It verifies the signed release tag and reproduces
the source archive contents before requesting a signature from the signing
service. The maintainer attaches a cosign-compatible signature, certificate chain
and SLSA provenance. The provenance records the release operator as the builder
and uses the build type
`https://letsseal.org/provenance/release-source-verification/v1`.
See [release signing](docs/release-signing.md) for the operator workflow.

v0.1.0 predates this policy. It was signed in CI and uses different asset
names: `letsseal-0.1.0.tar.gz` with `.cosign.bundle` and `.att.bundle`. For
every release, `SHA256SUMS` covers all published build assets and the Bitcoin
anchor covers the source archive.

For releases signed under this policy, run these commands alongside the
downloaded assets, substituting the release version. Prefer a trusted root
extracted from signed trust metadata with reviewed pins. The example uses the
HTTPS fallback.

```sh
archive=letsseal-source-VERSION.tar.gz
sha256sum --check --ignore-missing SHA256SUMS
curl -fsSLo letsseal-trusted-root.json https://app.letsseal.org/trusted_root.json
cosign verify-blob --bundle "$archive.cosign.bundle" \
  --trusted-root letsseal-trusted-root.json --new-bundle-format \
  --certificate-identity https://letsseal.org/o/letsseal \
  --certificate-oidc-issuer-regexp '.*' --insecure-ignore-sct "$archive"
cosign verify-blob-attestation --bundle "$archive.att.bundle" \
  --trusted-root letsseal-trusted-root.json --new-bundle-format \
  --certificate-identity https://letsseal.org/o/letsseal \
  --certificate-oidc-issuer-regexp '.*' --insecure-ignore-sct \
  --type https://slsa.dev/provenance/v1 --check-claims=true "$archive"
digest=$(sha256sum "$archive" | cut -d ' ' -f 1)
curl -fsSLo "$archive.ots" "https://app.letsseal.org/api/anchor/$digest"
ots verify "$archive.ots"
```

## Supported versions

Security fixes land on `main` and in the next tagged release. The hosted service
is deployed separately through an explicit operator action. Older tags receive fixes only when
a self-hosting adopter is known to be pinned to one.
