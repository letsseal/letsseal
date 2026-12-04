#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdtemp, open, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { crc32, inflateRawSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { verifyTrustMetadata } from "../web/lib/trust-metadata.mjs";
import { attestProvenance, signBlob } from "./github-action/sign.mjs";

const app = "https://app.letsseal.org";
const repository = "letsseal/letsseal";
const identity = "https://letsseal.org/o/letsseal";
const predicateType = "https://slsa.dev/provenance/v1";
const maxTarBytes = 256 * 1024 * 1024;

const git = "/usr/bin/git";
const gh = process.platform === "darwin" ? "/opt/homebrew/bin/gh" : "gh";
const suffixes = ["sig", "pem", "chain.pem", "cosign.bundle", "att.bundle"];
const gzipHeader = Buffer.from("1f8b080000000000", "hex");
const otsHeader = Buffer.from("\0OpenTimestamps\0\0Proof\0\xbf\x89\xe2\xe8\x84\xe8\x92\x94\x01\x08", "latin1");

function childEnv() {
  return Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^GIT_/i.test(name) && !["LETSSEAL_RELEASE_KEY_FILE", "GH_TOKEN", "GITHUB_TOKEN"].includes(name)));
}

function ghEnv() {
  const env = { ...childEnv(), GH_PROMPT_DISABLED: "1", GH_HOST: "github.com" };
  for (const name of ["GH_TOKEN", "GITHUB_TOKEN"]) {
    if (name in process.env) env[name] = process.env[name];
  }
  return env;
}

function command(executable, args, failure, options = {}) {
  const result = spawnSync(executable, args, { timeout: 180_000, env: childEnv(), ...options });
  if (result.status !== 0) throw new Error(failure);
  return result.stdout;
}

async function signingKey() {
  let key;
  if (process.platform === "darwin") {
    key = command("/usr/bin/security", ["find-generic-password", "-s", "letsseal-release-signing", "-a", "letsseal-release", "-w"],
      "Signing key missing or inaccessible in Keychain", { encoding: "utf8", maxBuffer: 1024 });
  } else {
    const path = process.env.LETSSEAL_RELEASE_KEY_FILE;
    if (!path) throw new Error("Signing key missing: set LETSSEAL_RELEASE_KEY_FILE");
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(() => { throw new Error("Signing key file missing or inaccessible (symlinks are refused)"); });
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o600) {
        throw new Error("Signing key file must be a regular file owned by the operator with mode 0600");
      }
      const bytes = Buffer.alloc(128);
      const { bytesRead } = await file.read(bytes);
      if (bytesRead >= bytes.length) throw new Error("Invalid signing key");
      key = bytes.toString("utf8", 0, bytesRead);
    } finally {
      await file.close();
    }
  }
  key = key.trim();
  if (!/^sk_live_[A-Za-z0-9_-]{32}$/.test(key)) throw new Error("Missing or invalid signing key");
  return key;
}

function download(url, destination) {
  command("/usr/bin/curl", ["-q", "--fail", "--silent", "--show-error", "--location",
    "--proto", "=https", "--proto-redir", "=https", "--max-time", "120",
    "--max-filesize", String(maxTarBytes), "--output", destination, url],
  "Public download failed: " + url, { stdio: ["ignore", "ignore", "inherit"] });
}

export function checkRelease(archive, name, sums, manifestText) {
  const digest = createHash("sha256").update(archive).digest("hex");
  const matches = sums.split(/\r?\n/).filter((line) => line.slice(66) === name);
  if (matches.length !== 1 || matches[0] !== `${digest}  ${name}`) {
    throw new Error("Archive hash does not match a unique SHA256SUMS entry");
  }
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch {
    throw new Error("Invalid CI anchor manifest JSON");
  }
  const result = manifest?.results?.[0];
  if (manifest?.mode !== "anchor" || manifest.app !== app ||
      !Array.isArray(manifest.results) || manifest.results.length !== 1 ||
      result?.ok !== true || result.file !== `dist/${name}` ||
      result.sha256 !== digest || result.proof !== `/d/${digest}` ||
      !["pending", "confirmed"].includes(result.state)) {
    throw new Error("Archive does not match the CI anchor manifest");
  }
  return { digest, anchorState: result.state };
}

export function buildPredicate(ref, name, commit) {
  const source = `git+https://github.com/${repository}`;
  return {
    buildDefinition: {
      buildType: "https://letsseal.org/provenance/release-source-verification/v1",
      externalParameters: { source: `${source}@${ref}`, artifact: name },
      internalParameters: {},
      resolvedDependencies: [{ uri: source, digest: { gitCommit: commit } }],
    },
    runDetails: {
      builder: { id: "https://letsseal.org/provenance/builder/release-operator" },
    },
  };
}

function bundleCertificate(bundle) {
  try {
    assert.ok(bundle.verificationMaterial.tlogEntries?.length);
    const raw = bundle.verificationMaterial.certificate.rawBytes;
    const certificate = new X509Certificate(Buffer.from(raw, "base64"));
    const entries = certificate.subjectAltName?.match(/(?:^|, )[^:]+:(?:"(?:[^"\\]|\\.)*"|[^,"]*)/g) ?? [];
    assert.equal(entries.join(""), certificate.subjectAltName);
    assert.deepEqual(entries.map(entry => entry.replace(/^, /, ""))
      .filter(entry => entry.startsWith("URI:")), ["URI:" + identity]);
    return certificate;
  } catch {
    throw new Error("Bundle lacks the expected certificate SAN URI or transparency entry");
  }
}

export function validateSigningResponse(blob, attestation, { name, digest, predicate }) {
  const certificate = bundleCertificate(blob?.bundle);
  try {
    assert.equal(blob.identity, identity);
    assert.equal(blob.sha256, digest);
    assert.ok([blob.sig, blob.certPem, blob.chainPem].every(value => typeof value === "string" && value.trim()));
    assert.ok(new X509Certificate(blob.certPem).raw.equals(certificate.raw));
    assert.equal(blob.bundle.messageSignature.signature, blob.sig);
    assert.equal(blob.bundle.messageSignature.messageDigest.algorithm, "SHA2_256");
    assert.equal(blob.bundle.messageSignature.messageDigest.digest, Buffer.from(digest, "hex").toString("base64"));
  } catch {
    throw new Error("Blob response does not match the expected identity, digest or sidecars");
  }

  bundleCertificate(attestation?.bundle);
  const envelope = attestation.bundle.dsseEnvelope;
  try {
    assert.equal(attestation.sha256, digest);
    assert.equal(attestation.predicateType, predicateType);
    assert.ok(envelope.signatures?.[0]?.sig);
    const statement = JSON.parse(Buffer.from(envelope.payload, "base64").toString("utf8"));
    assert.equal(statement._type, "https://in-toto.io/Statement/v1");
    assert.equal(envelope.payloadType, "application/vnd.in-toto+json");
    assert.equal(statement.predicateType, predicateType);
    assert.deepEqual(statement.subject, [{ name, digest: { sha256: digest } }]);
    assert.deepEqual(statement.predicate, predicate);
  } catch {
    throw new Error("Provenance bundle does not describe the verified release");
  }
}

export function validateWhoami(response) {
  if (response?.org?.slug !== "letsseal" || !Array.isArray(response.scopes) ||
      response.scopes.length !== 1 || response.scopes[0] !== "seal") {
    throw new Error("Signing key must belong to letsseal and have exactly the seal scope");
  }
}

export function checkAssetCollisions(release, names, recovering = false) {
  if (release?.isDraft !== false || !Array.isArray(release.assets) ||
      release.assets.some(asset => typeof asset?.name !== "string")) {
    throw new Error("Expected a published, non-draft GitHub release");
  }
  const existing = names.filter(name => release.assets.some(asset => asset.name === name));
  if (existing.length && !recovering) {
    throw new Error(`Release assets already exist: ${existing.join(", ")}`);
  }
  return existing;
}

async function reviewedCommit(tag, ref, reviewedRef, allowedSigners) {
  if (!reviewedRef.startsWith("refs/heads/")) throw new Error("Expected a local reviewed branch under refs/heads/");
  const oid = (args, failure) => command(git, ["--no-replace-objects", ...args],
    failure, { encoding: "utf8" }).trim();
  const tagObject = oid(["rev-parse", "--verify", `${ref}^{tag}`], "Trusted local annotated release tag required");
  const tagContents = command(git, ["--no-replace-objects", "cat-file", "tag", tagObject],
    "Could not read local release tag", { encoding: "utf8" });
  const match = /^object ([a-f0-9]{40})\ntype commit\ntag ([^\n]+)\n/.exec(tagContents);
  if (!match || match[2] !== tag || !/\n-----BEGIN SSH SIGNATURE-----\n[A-Za-z0-9+/=\n]+\n-----END SSH SIGNATURE-----\n?$/.test(tagContents)) {
    throw new Error("Local annotated tag must name this release and carry an SSH signature");
  }

  const root = await realpath(oid(["rev-parse", "--show-toplevel"], "Run from a trusted checkout"));
  const common = await realpath(oid(["rev-parse", "--path-format=absolute", "--git-common-dir"],
    "Could not locate Git metadata"));
  const path = resolve(allowedSigners);
  const signerFileError = "Allowed signers must be a regular file owned by the operator, without symlinks or group or world write access";
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => { throw new Error(signerFileError); });
  let signers;
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022)) throw new Error(signerFileError);
    const actual = await realpath(path);
    if ([root, common].some(dir => [path, actual].some(file => file === dir || file.startsWith(dir + sep)))) {
      throw new Error("Allowed signers must be outside the repository");
    }
    signers = await file.readFile();
  } finally {
    await file.close();
  }

  const signerDirectory = await mkdtemp("/tmp/letsseal-tag-");
  try {
    const snapshot = join(signerDirectory, "allowed_signers");
    await writeFile(snapshot, signers, { mode: 0o600 });
    command(git, ["--no-replace-objects", "-c", "gpg.format=ssh",
      "-c", "gpg.ssh.program=/usr/bin/ssh-keygen", "-c", "gpg.minTrustLevel=fully",
      "-c", "gpg.program=/usr/bin/false", "-c", "gpg.x509.program=/usr/bin/false",
      "-c", "gpg.ssh.allowedSignersFile=" + snapshot, "verify-tag", tagObject],
    "Local SSH tag signature verification failed");
  } finally {
    await rm(signerDirectory, { recursive: true, force: true });
  }

  const reviewedObject = oid(["show-ref", "--hash", "--verify", reviewedRef], "Local reviewed ref missing");
  const reviewed = oid(["rev-parse", "--verify", reviewedObject + "^{commit}"], "Reviewed ref must resolve to a commit");
  command(git, ["--no-replace-objects", "merge-base", "--is-ancestor", match[1], reviewed],
    "Release commit is not an ancestor of the local reviewed ref");
  return match[1];
}

function checkRemoteTag(tag, ref, commit, cwd, run) {
  const refs = run(git, ["ls-remote", `https://github.com/${repository}`, ref, `${ref}^{}`],
    "Could not check the public GitHub tag", { cwd, encoding: "utf8",
      env: { ...childEnv(), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CEILING_DIRECTORIES: dirname(cwd), GIT_TERMINAL_PROMPT: "0" } }).trim().split(/\r?\n/);
  const peeled = refs.filter(line => line.endsWith("\t" + ref + "^{}"));
  if (peeled.length !== 1 || peeled[0] !== commit + "\t" + ref + "^{}") {
    throw new Error(`Public GitHub tag ${tag} does not peel to the reviewed commit`);
  }
}

function unpackArchive(archive) {
  if (!archive.subarray(0, 8).equals(gzipHeader)) {
    throw new Error("Expected a gzip -n header with no optional fields");
  }
  const { buffer, engine } = inflateRawSync(archive.subarray(10), { info: true, maxOutputLength: maxTarBytes });
  const trailer = 10 + engine.bytesWritten;
  if (trailer + 8 !== archive.length || archive.readUInt32LE(trailer) !== crc32(buffer) ||
      archive.readUInt32LE(trailer + 4) !== buffer.length) {
    throw new Error("Expected one complete gzip member with a valid trailer");
  }
  return buffer;
}

async function get(path, token, request = fetch) {
  const res = await request(app + path, { redirect: "error", signal: AbortSignal.timeout(120_000),
    headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) throw new Error(`${path} returned HTTP ${res.status}`);
  return res;
}

async function checkReceipt(digest, request) {
  const response = await get(`/api/anchor/${digest}`, undefined, request);
  const bytes = Buffer.from(await response.arrayBuffer());
  const end = otsHeader.length + 32;
  if (!bytes.subarray(0, otsHeader.length).equals(otsHeader) || bytes.length <= end ||
      !bytes.subarray(otsHeader.length, end).equals(Buffer.from(digest, "hex"))) {
    throw new Error("Public anchor did not return an OpenTimestamps receipt for the archive digest");
  }
}

export async function writeTrustedRoot(destination, pinsPath) {
  checkTlsEnvironment();
  if (!pinsPath) {
    download(`${app}/trusted_root.json`, destination);
    return;
  }
  const pins = JSON.parse(await readFile(pinsPath, "utf8"));
  const packet = Buffer.from(await (await get("/trust-metadata.json")).arrayBuffer());
  const { policy } = verifyTrustMetadata(packet, pins, null);
  await writeFile(destination, JSON.stringify(policy.trustedRoot));
}

function cosignArgs(name, root, attestation) {
  return [attestation ? "verify-blob-attestation" : "verify-blob",
    "--bundle", `${name}.${attestation ? "att" : "cosign"}.bundle`,
    "--trusted-root", root, "--new-bundle-format", "--certificate-identity", identity,
    "--certificate-oidc-issuer-regexp", ".*", "--insecure-ignore-sct",
    ...(attestation ? ["--type", predicateType, "--check-claims=true"] : []), name];
}

function shellQuote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

function verificationCommands(name, digest, pinsPath) {
  const root = "letsseal-trusted-root.json";
  const setup = pinsPath
    ? "# Local-only: uses this checkout and the local reviewed pins file.\n" + ["node", "--input-type=module", "-e",
      `import { writeTrustedRoot } from ${JSON.stringify(import.meta.url)}; await writeTrustedRoot(...process.argv.slice(1));`,
      root, pinsPath].map(shellQuote).join(" ")
    : `# HTTPS trust root fallback. Prefer signed trust metadata with reviewed pins when available.
curl -fsSLo ${root} '${app}/trusted_root.json'`;
  console.log(`Run alongside the downloaded release assets:
${setup}
cosign ${cosignArgs(name, root, false).map(shellQuote).join(" ")}
cosign ${cosignArgs(name, root, true).map(shellQuote).join(" ")}
curl -fsSLo '${name}.ots' '${app}/api/anchor/${digest}'
ots verify '${name}.ots'`);
}

async function verifyWithCosign(directory, files, name, pinsPath) {
  const cosign = process.platform === "darwin" ? "/opt/homebrew/bin/cosign" : "cosign";
  const probe = spawnSync(cosign, ["version"], { env: childEnv(), timeout: 30_000, stdio: "ignore" });
  if (probe.error?.code === "ENOENT") {
    throw new Error("Cosign is required before upload. Install cosign or explicitly use --skip-cosign.");
  }
  if (probe.status !== 0) throw new Error("Could not run cosign");
  const root = join(directory, "letsseal-trusted-root.json");
  if (!pinsPath) console.log("Cosign is using the HTTPS trust root fallback.");
  await writeTrustedRoot(root, pinsPath);
  for (const suffix of ["cosign.bundle", "att.bundle"]) {
    await copyFile(join(files, `${name}.${suffix}`), join(directory, `${name}.${suffix}`));
  }
  for (const attestation of [false, true]) {
    command(cosign, cosignArgs(name, root, attestation), "Cosign verification failed",
      { cwd: directory, stdio: "inherit" });
  }
}

async function saveAssets(directory, name, blob, attestation) {
  for (const [suffix, content] of Object.entries({
    sig: blob.sig, pem: blob.certPem, "chain.pem": blob.chainPem,
    "cosign.bundle": JSON.stringify(blob.bundle), "att.bundle": JSON.stringify(attestation.bundle),
  })) {
    await writeFile(join(directory, `${name}.${suffix}`), content.trimEnd() + "\n", { mode: 0o600, flag: "wx" });
  }
}

async function loadRecovery(directory, { name, digest, predicate }) {
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
    throw new Error("Recovery directory must be owned by the operator with mode 0700");
  }
  const read = async suffix => {
    const file = await open(join(directory, `${name}.${suffix}`),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o022) || info.size > 4 * 1024 * 1024) {
        throw new Error("Invalid recovery asset");
      }
      return await file.readFile();
    } finally {
      await file.close();
    }
  };
  const bytes = await Promise.all(suffixes.map(read));
  const [sig, certPem, chainPem, blob, att] = bytes.map(value => value.toString("utf8"));
  const options = { name, digest, predicate };
  const response = { identity, sha256: digest, sig: sig.trim(), certPem, chainPem, bundle: JSON.parse(blob) };
  const attestation = { sha256: digest, predicateType, bundle: JSON.parse(att) };
  validateSigningResponse(response, attestation, options);
  return bytes;
}

async function upload(tag, allNames, existing, files, scratch, run) {
  const args = ["--repo", `github.com/${repository}`];
  const options = { stdio: "inherit", env: ghEnv() };
  for (const name of existing) {
    const path = join(scratch, "uploaded-" + name);
    await run(gh, ["release", "download", tag, ...args, "--pattern", name, "--output", path],
      "Could not check partially uploaded asset", options);
    if (!(await readFile(path)).equals(await readFile(join(files, name)))) {
      throw new Error(`Existing release asset differs from the saved copy: ${name}`);
    }
  }
  const missing = allNames.filter(name => !existing.includes(name));
  if (missing.length) {
    await run(gh, ["release", "upload", tag, ...missing, ...args],
      "Release upload failed. Check gh authentication and inspect the release for partial uploads.",
      { ...options, cwd: files });
  }
}

function checkTlsEnvironment() {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0" || "NODE_EXTRA_CA_CERTS" in process.env) {
    throw new Error("Unsafe TLS environment");
  }
}

export async function runRelease(argv, test) {
  if (test && !process.env.NODE_TEST_CONTEXT) throw new Error("Test hooks require the Node test runner");
  if ("GITHUB_ACTIONS" in process.env || "CI" in process.env) throw new Error("Release signing must run on the operator's machine");
  checkTlsEnvironment();
  const { values, positionals: [tag, ...extra] } = parseArgs({ args: argv, allowPositionals: true, options: {
    "allowed-signers": { type: "string", default: join(homedir(), ".config/letsseal/allowed_signers") },
    "reviewed-ref": { type: "string", default: "refs/heads/main" },
    "dry-run": { type: "boolean" }, fixture: { type: "string" }, "upload-only": { type: "string" },
    "trust-pins": { type: "string" }, "skip-cosign": { type: "boolean" },
  } });
  const { "dry-run": dryRun, fixture, "upload-only": recovery } = values;
  if (!tag || extra.length || !/^v[0-9]+\.[0-9]+\.[0-9]+([.+-][0-9A-Za-z.-]+)?$/.test(tag) ||
      (fixture !== undefined && (!dryRun || !fixture)) ||
      (recovery !== undefined && (dryRun || !recovery))) {
    throw new Error("Usage: sign-release.mjs <release-tag> [--allowed-signers <file>] [--reviewed-ref <ref>] [--trust-pins <file>] [--skip-cosign] [--dry-run [--fixture <dir>] | --upload-only <dir>]");
  }
  if (!dryRun && !(test?.confirm || process.stdin.isTTY)) throw new Error("Release signing requires a TTY");
  const ref = `refs/tags/${tag}`;
  const commit = await reviewedCommit(tag, ref, values["reviewed-ref"], values["allowed-signers"]);
  const version = tag.slice(1);
  const name = `letsseal-source-${version}.tar.gz`;
  const names = suffixes.map(suffix => `${name}.${suffix}`);
  const defaultPins = join(homedir(), ".config/letsseal/trust_pins.json");
  const defaultPinsPresent = !values["trust-pins"] && !dryRun && await lstat(defaultPins).then(
    () => true,
    error => { if (error.code === "ENOENT") return false; throw error; },
  );
  const pinsPath = values["trust-pins"] ? resolve(values["trust-pins"]) : defaultPinsPresent ? defaultPins : undefined;
  const scratch = await mkdtemp(join(tmpdir(), "letsseal-release-"));
  const run = test?.command ?? command;
  const downloadAsset = test?.download ?? download;
  let files;
  let preserve = false;
  try {
    let existing;
    if (!fixture) {
      checkRemoteTag(tag, ref, commit, scratch, run);
      const release = run(gh, ["release", "view", tag, "--repo", repository, "--json", "isDraft,assets"],
        "Could not check GitHub release", { cwd: scratch, encoding: "utf8",
          env: ghEnv() });
      existing = checkAssetCollisions(JSON.parse(release), names, Boolean(recovery));
    }
    const base = `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}`;
    for (const asset of [name, "SHA256SUMS", "sealbot-manifest.json"]) {
      const destination = join(scratch, asset);
      if (fixture) {
        await copyFile(resolve(fixture, asset), destination)
          .catch(() => { throw new Error(`Fixture download failed for ${asset}`); });
      } else {
        await downloadAsset(`${base}/${encodeURIComponent(asset)}`, destination);
      }
    }
    const archive = await readFile(join(scratch, name));
    const { digest, anchorState } = checkRelease(archive, name,
      await readFile(join(scratch, "SHA256SUMS"), "utf8"), await readFile(join(scratch, "sealbot-manifest.json"), "utf8"));
    const expected = command(git, ["--no-replace-objects", "-c", "tar.umask=0002", "archive",
      "--format=tar", `--prefix=letsseal-${version}/`, commit],
    "Could not rebuild the trusted source tar", { maxBuffer: maxTarBytes });
    if (!unpackArchive(archive).equals(expected)) {
      throw new Error("Release archive does not reproduce the trusted local tag");
    }

    if (!fixture) await checkReceipt(digest, test?.fetch);
    console.log(`Verified ${tag} at ${commit}, archive SHA-256 ${digest}, CI anchor state ${anchorState}`);
    if (dryRun) {
      console.log("Dry run passed. No signing or upload performed.");
      return;
    }
    const confirm = test?.confirm ?? (async () => {
      const tty = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
      const closed = new AbortController();
      tty.once("close", () => closed.abort());
      try {
        return await tty.question("Type the first 12 hex characters of the commit to continue: ", { signal: closed.signal });
      } catch (error) {
        if (closed.signal.aborted) return undefined;
        throw error;
      } finally {
        tty.close();
      }
    });
    if (await confirm() !== commit.slice(0, 12)) throw new Error("Release commit confirmation did not match");

    const predicate = buildPredicate(ref, name, commit);
    const details = { name, digest, predicate };
    if (recovery) {
      const bytes = await loadRecovery(resolve(recovery), details);
      files = await mkdtemp(join(tmpdir(), "letsseal-upload-"));
      await Promise.all(names.map((asset, index) => writeFile(join(files, asset), bytes[index], { mode: 0o600 })));
    } else {
      const token = await (test?.signingKey ?? signingKey)();
      const whoami = await get("/api/v1/whoami", token, test?.fetch);
      validateWhoami(await whoami.json().catch(() => null));
      const options = { app, token, anchor: false, ...details };
      const blob = await signBlob(options);
      const attestation = await attestProvenance(options);
      validateSigningResponse(blob, attestation, details);
      files = await mkdtemp(join(tmpdir(), "letsseal-upload-"));
      await saveAssets(files, name, blob, attestation);
    }

    try {
      if (values["skip-cosign"]) {
        console.error("WARNING: --skip-cosign disables cryptographic cosign verification before upload.");
      } else {
        await (test?.verify ?? verifyWithCosign)(scratch, files, name, pinsPath);
      }
      verificationCommands(name, digest, pinsPath);
      await upload(tag, names, existing, files, scratch, run);
    } catch (error) {
      preserve = !recovery;
      const saved = preserve ? files : resolve(recovery);
      const retry = ["node", fileURLToPath(import.meta.url), tag, "--upload-only", saved,
        "--allowed-signers", resolve(values["allowed-signers"]), "--reviewed-ref", values["reviewed-ref"]];
      if (pinsPath) retry.push("--trust-pins", pinsPath);
      console.error(`Saved signing assets in ${saved}`);
      console.error(retry.map(shellQuote).join(" "));
      throw error;
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
    if (files && !preserve) await rm(files, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runRelease(process.argv.slice(2)).catch(error => {
    console.error(`Release signing failed: ${error.message}`);
    process.exitCode = 1;
  });
}
