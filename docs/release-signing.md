# Sign a published source release

Run the command from a trusted checkout of the public release repository
`letsseal/letsseal` after GitHub Actions publishes the source archive, checksum
and anchor manifest. Use an operator-reviewed copy of the command. The release
workflow uses keyless anchoring.

## Prepare the release tag

Create an SSH-signed annotated tag on a commit reviewed for release. Fetched
tags are untrusted inputs. A tag must carry a valid SSH signature from an
independently trusted key, and its commit must be in the history of the local
reviewed branch. Sign the tag with an approved key supported by the local
Git and SSH verifier. P-384 is the interim option when the verifier lacks
ML-DSA support.

An SSH allowed-signers entry starts with the signer's principal and can
restrict the key to the `git` namespace. Obtain the signer's public key
through a trusted channel and verify its fingerprint independently before
adding it. For example, to enrol an approved key and sign a tag locally:

```sh
umask 077
mkdir -p ~/.config/letsseal
printf 'release-operator@example.org namespaces="git" %s\n' \
  "$(cat /path/to/approved-tag-key.pub)" >> ~/.config/letsseal/allowed_signers
git -c gpg.format=ssh -c user.signingKey=/path/to/approved-tag-key \
  tag -s -m 'Release v1.2.3' v1.2.3 REVIEWED_COMMIT
```

Replace the example principal, key path and commit. Keep the allowed-signers
file outside the checkout and Git metadata directories. It must be a regular
file owned by the operator, with group and world write access disabled.
Symlinks are refused. Use `--allowed-signers <file>`
to override the default and `--reviewed-ref <ref>` to override
`refs/heads/main` with another local branch under `refs/heads/` that resolves to a reviewed commit.

## Provision the API key

Use Node.js 24, Git with SSH tag verification, curl, and GitHub CLI access
to upload assets to `letsseal/letsseal`. On macOS, the command uses
`/usr/bin/git`, `/usr/bin/curl` and Homebrew's `/opt/homebrew/bin/gh`.

Create a dedicated API key under the `letsseal` organisation with exactly
the `seal` scope. The organisation must have an issued code-signing
certificate. That scope also permits other sealing operations.

- On macOS, create a generic password in Keychain Access with service
  `letsseal-release-signing` and account `letsseal-release`. Use the API key
  as its password. Select **Allow** for each release. Do not click
  **Always Allow**.
- On Linux, set `LETSSEAL_RELEASE_KEY_FILE` to an operator-owned regular file
  with mode `0600` outside the checkout. The command refuses symlinks.

## Sign and publish

```sh
node ci/sign-release.mjs v1.2.3
```

The command checks that GitHub's annotated tag peels to the same reviewed
commit and that the release is published with none of the five signing assets
present. It checks the archive's SHA-256 against both CI files and compares
the tar contents against a fresh `git archive` of the reviewed commit. The
gzip file must use a single member with the `gzip -n` header. The checksum and
manifest provide consistency checks. The command also requires a public
OpenTimestamps receipt whose embedded SHA-256 matches the archive. A pending
receipt is accepted. Verify the timestamp against Bitcoin with the printed
`ots verify` command after confirmation.

Compare the displayed tag, commit and archive SHA-256 with the release you
intend to sign. Type the first 12 hexadecimal characters of the commit at the
terminal prompt. The command then reads the API key and checks its organisation
and scopes with `whoami` before sending the archive digest to either signing
endpoint. It refuses to run in CI.

The command validates the signature and provenance bundles, including the
`https://letsseal.org/o/letsseal` URI in both leaf certificates. The SLSA
provenance records the operator's reproduction of the published source from
the local release tag.

Both cosign checks must pass before upload, including during recovery. Use a
cosign version that supports the certificate and signature suite used by the
signing service (Homebrew cosign on macOS). Passing `--skip-cosign` explicitly
bypasses both checks and prints a warning before upload. The command also
prints the manual verification commands.

Prefer signed trust metadata when you have reviewed pins from the trust
ceremony. Place the pins JSON in `~/.config/letsseal/trust_pins.json` or pass
`--trust-pins <file>`. The command verifies the signatures and policy with
the repository's trust-metadata verifier before extracting cosign's trust
root. The printed pinned-root command is local-only and uses this checkout
and the reviewed pins file. With pins configured, metadata verification
failure stops automatic cosign verification and upload. In the absence of reviewed pins, the
printed and automatic checks use the HTTPS `trusted_root.json` fallback.
That fallback relies on HTTPS for the authenticity of the downloaded root.

## Recover after verification or upload fails

The five files are the signature, leaf certificate, certificate chain,
Sigstore signature bundle and SLSA provenance bundle. If verification or
upload fails after the files are saved, the command keeps them in a directory
with mode `0700` and prints its path and a retry command.

```sh
node ci/sign-release.mjs v1.2.3 --upload-only /path/to/saved-directory
```

Recovery rechecks the tag, archive, receipt and bundle digests without
reading the API key or signing again. It compares any of the five assets
already on GitHub with the saved copies and uploads only the missing files.
A differing asset stops the retry. Keep the saved directory until all five
published assets are verified.

## Dry run

Use `--dry-run` to check the tag, GitHub release, archive and public receipt
without using a TTY, reading the key, signing or uploading. For an offline
fixture, use the same local signed tag and supply the archive, `SHA256SUMS`
and `sealbot-manifest.json` in a directory:

```sh
node ci/sign-release.mjs v1.2.3 --dry-run --fixture /path/to/fixture-assets
```

Fixture mode checks the tag and archive entirely offline. It skips the
GitHub release and public receipt checks.
