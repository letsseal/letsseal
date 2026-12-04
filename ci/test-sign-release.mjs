import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { post } from "./github-action/sign.mjs";
import { buildPredicate, checkAssetCollisions, checkRelease, runRelease, validateSigningResponse, validateWhoami } from "./sign-release.mjs";

const app = "https://app.letsseal.org";
const identity = "https://letsseal.org/o/letsseal";
const tag = "v1.2.3";
const ref = "refs/tags/" + tag;
const name = "letsseal-source-1.2.3.tar.gz";
const type = "https://slsa.dev/provenance/v1";

function releaseMetadata(archive) {
  const digest = createHash("sha256").update(archive).digest("hex");
  return {
    digest,
    sums: digest + "  " + name + "\n",
    manifest: JSON.stringify({ app, mode: "anchor", results: [{
      ok: true, file: "dist/" + name, sha256: digest, state: "pending", proof: "/d/" + digest,
    }] }),
  };
}

test("checks archive digest against both CI inputs", () => {
  const archive = Buffer.from("source");
  const { digest, sums, manifest } = releaseMetadata(archive);
  assert.deepEqual(checkRelease(archive, name, sums, manifest), { digest, anchorState: "pending" });
  assert.throws(() => checkRelease(archive, name, sums + sums, manifest), /unique SHA256SUMS/);
  assert.throws(() => checkRelease(archive, name, sums, manifest.replace("/d/", "/oops/")), /anchor manifest/);
});

test("predicate binds public repository, release ref, archive name and commit", () => {
  const commit = "ab".repeat(20);
  assert.deepEqual(buildPredicate(ref, name, commit), {
    buildDefinition: {
      buildType: "https://letsseal.org/provenance/release-source-verification/v1",
      externalParameters: { source: "git+https://github.com/letsseal/letsseal@" + ref, artifact: name },
      internalParameters: {},
      resolvedDependencies: [{ uri: "git+https://github.com/letsseal/letsseal", digest: { gitCommit: commit } }],
    },
    runDetails: { builder: { id: "https://letsseal.org/provenance/builder/release-operator" } },
  });
});

async function temporary(t, prefix) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

async function cannedResponses(t, { digest, predicate }) {
  const directory = await temporary(t, "letsseal-response-");
  async function cert(san, filename) {
    const path = join(directory, filename);
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec",
      "-pkeyopt", "ec_paramgen_curve:secp384r1", "-nodes", "-days", "1",
      "-subj", "/CN=Release test", "-addext", "subjectAltName=" + san,
      "-out", path, "-keyout", join(directory, "test-key")], { stdio: "ignore" });
    return readFile(path, "utf8");
  }
  const certPem = await cert("URI:" + identity, "correct.pem");
  const wrongPem = await cert("URI:" + identity + "/extra", "wrong.pem");
  const raw = pem => ({ rawBytes: new X509Certificate(pem).raw.toString("base64") });
  const material = { certificate: raw(certPem), tlogEntries: [{}] };
  const sig = "test signature";
  const blob = { identity, sha256: digest, sig, certPem, chainPem: certPem, bundle: {
    verificationMaterial: material,
    messageSignature: { signature: sig,
      messageDigest: { algorithm: "SHA2_256", digest: Buffer.from(digest, "hex").toString("base64") } },
  } };
  const statement = { _type: "https://in-toto.io/Statement/v1", predicateType: type,
    subject: [{ name, digest: { sha256: digest } }], predicate };
  const att = { sha256: digest, predicateType: type, bundle: {
    verificationMaterial: material,
    dsseEnvelope: { signatures: [{ sig }], payloadType: "application/vnd.in-toto+json",
      payload: Buffer.from(JSON.stringify(statement)).toString("base64") },
  } };
  return { blob, att, statement, wrongCertificate: raw(wrongPem) };
}

test("validates signature and attestation bundle SANs and the signed statement", async t => {
  const details = { name, digest: "ab".repeat(32), predicate: buildPredicate(ref, name, "12".repeat(20)) };
  const { blob, att, wrongCertificate, statement } = await cannedResponses(t, details);
  validateSigningResponse(blob, att, details);
  for (const response of [blob, att]) {
    const material = response.bundle.verificationMaterial;
    response.bundle.verificationMaterial = { ...material, certificate: wrongCertificate };
    assert.throws(() => validateSigningResponse(blob, att, details), /certificate SAN URI/);
    response.bundle.verificationMaterial = material;
  }
  const originalDigest = blob.bundle.messageSignature.messageDigest.digest;
  blob.bundle.messageSignature.messageDigest.digest = "wrong";
  assert.throws(() => validateSigningResponse(blob, att, details), /Blob response/);
  blob.bundle.messageSignature.messageDigest.digest = originalDigest;
  statement.subject[0].digest.sha256 = "cd".repeat(32);
  att.bundle.dsseEnvelope.payload = Buffer.from(JSON.stringify(statement)).toString("base64");
  assert.throws(() => validateSigningResponse(blob, att, details), /Provenance bundle/);
});

test("rejects draft releases, existing assets and excess key scopes", () => {
  const asset = name + ".sig";
  const release = { isDraft: false, assets: [{ name: asset }] };
  assert.throws(() => checkAssetCollisions(release, [asset]), /already exist/);
  assert.deepEqual(checkAssetCollisions(release, [asset], true), [asset]);
  assert.throws(() => checkAssetCollisions({ ...release, isDraft: true }, [asset]), /non-draft/);
  const org = { slug: "letsseal" };
  validateWhoami({ org, scopes: ["seal"] });
  for (const scopes of [undefined, "seal", ["seal", "seal"], ["seal", "verify"], ["verify"]]) {
    assert.throws(() => validateWhoami({ org, scopes }), /exactly the seal scope/);
  }
  assert.throws(() => validateWhoami({ org: { slug: "other" }, scopes: ["seal"] }), /belong to letsseal/);
});

test("signing transport refuses redirects and suppresses error bodies", async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    req.resume();
    if (req.url.startsWith("/api/v1/redirect")) {
      res.writeHead(302, { Location: "/destination" }).end("private redirect body");
    } else {
      res.writeHead(400).end("private API error body");
    }
  });
  server.listen(0, "127.0.0.1");
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const local = "http://127.0.0.1:" + server.address().port;
  await assert.rejects(post(local, "fixture", "redirect", false, {}), error => {
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  await assert.rejects(post(local, "fixture", "reject", false, {}), { message: "reject returned HTTP 400" });
  assert.deepEqual(requests, ["/api/v1/redirect?anchor=0", "/api/v1/reject?anchor=0"]);
});

async function preflightFixture(t) {
  const cwd = await temporary(t, "letsseal-preflight-");
  const repo = join(cwd, "repo");
  const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", repo,
    "-c", "user.name=Release Test", "-c", "user.email=fixture@example.invalid", ...args], { env: gitEnv });
  const signer = join(cwd, "signer");
  const allowed = join(cwd, "allowed");
  execFileSync("/usr/bin/git", ["init", "-q", "--initial-branch=main", repo], { env: gitEnv });
  execFileSync("ssh-keygen", ["-q", "-t", "ecdsa", "-b", "384", "-N", "", "-f", signer]);
  await writeFile(allowed, "fixture@example.invalid " + await readFile(signer + ".pub", "utf8"), { mode: 0o600 });
  const tree = git("write-tree").toString().trim();
  const commit = git("commit-tree", tree, "-m", "Fixture").toString().trim();
  git("update-ref", "refs/heads/main", commit);
  git("-c", "gpg.format=ssh", "-c", "user.signingKey=" + signer, "tag", "-sm", "Fixture", tag);
  const archive = gzipSync(git("-c", "tar.umask=0002", "archive", "--prefix=letsseal-1.2.3/", commit));
  const { digest, sums, manifest } = releaseMetadata(archive);
  const assets = { [name]: archive, SHA256SUMS: sums, "sealbot-manifest.json": manifest };
  const previous = process.cwd();
  process.chdir(repo);
  t.after(() => process.chdir(previous));
  const receipt = Buffer.concat([
    Buffer.from("004f70656e54696d657374616d7073000050726f6f6600bf89e2e884e892940108", "hex"),
    Buffer.from(digest, "hex"), Buffer.from("000588960d73d7190100", "hex"),
  ]);
  return { commit, digest, receipt, args: [tag, "--allowed-signers", allowed],
    download: (url, path) => writeFile(path, assets[url.split("/").at(-1)]) };
}

test("preflight refuses mismatched GitHub tags, existing assets, bad receipts and whoami mismatches", async t => {
  const { commit, digest, receipt, args, download } = await preflightFixture(t);
  const requests = [];
  let remote = commit;
  let assets = [];
  let proof = receipt;
  let keyReads = 0;
  let confirmation = commit.slice(0, 12);
  const hooks = {
    command: (_executable, args) => {
      if (args[0] === "ls-remote") return remote + "\t" + ref + "^{}\n";
      assert.deepEqual(args, ["release", "view", tag, "--repo", "letsseal/letsseal", "--json", "isDraft,assets"]);
      return JSON.stringify({ isDraft: false, assets });
    },
    download,
    confirm: () => confirmation,
    signingKey: () => { keyReads++; return "fixture-token"; },
    fetch: async (url, options) => {
      requests.push(url);
      if (url === app + "/api/anchor/" + digest) {
        assert.equal(options.headers.Authorization, undefined);
        return new Response(proof);
      }
      assert.equal(url, app + "/api/v1/whoami");
      assert.equal(options.headers.Authorization, "Bearer fixture-token");
      return Response.json({ org: { slug: "different" }, scopes: ["seal"] });
    },
  };
  remote = "aa".repeat(20);
  await assert.rejects(runRelease(args, hooks), /does not peel/);
  remote = commit;
  assets = [{ name: name + ".att.bundle" }];
  await assert.rejects(runRelease(args, hooks), /already exist/);
  assert.deepEqual(requests, []);
  assets = [];
  proof = Buffer.from(receipt);
  proof[32] ^= 0xff;
  await assert.rejects(runRelease(args, hooks), /receipt for the archive digest/);
  proof = receipt;
  confirmation = "wrong";
  await assert.rejects(runRelease(args, hooks), /confirmation did not match/);
  assert.equal(keyReads, 0);
  confirmation = commit.slice(0, 12);
  await assert.rejects(runRelease(args, hooks), /belong to letsseal/);
  assert.equal(keyReads, 1);
  assert.equal(requests.at(-1), app + "/api/v1/whoami");
});

test("upload-only verifies local digests and skips identical assets already uploaded", async t => {
  const { args, commit, receipt, digest, download } = await preflightFixture(t);
  const details = { name, digest, predicate: buildPredicate(ref, name, commit) };
  const { blob, att } = await cannedResponses(t, details);
  const recovery = await temporary(t, "letsseal-recovery-");
  const paths = {
    sig: blob.sig, pem: blob.certPem, "chain.pem": blob.chainPem,
    "cosign.bundle": JSON.stringify(blob.bundle), "att.bundle": JSON.stringify(att.bundle),
  };
  for (const [suffix, content] of Object.entries(paths)) {
    await writeFile(join(recovery, name + "." + suffix), content, { mode: 0o600 });
  }
  const commands = [];
  const hooks = {
    command: (_executable, commandArgs) => {
      commands.push(commandArgs);
      const [command, subcommand] = commandArgs;
      if (command === "ls-remote") return commit + "\t" + ref + "^{}\n";
      assert.equal(command, "release");
      if (subcommand === "view") return JSON.stringify({ isDraft: false, assets: [{ name: name + ".sig" }] });
      if (subcommand === "download") {
        assert.equal(commandArgs[6], name + ".sig");
        return copyFile(join(recovery, name + ".sig"), commandArgs.at(-1));
      }
      assert.equal(subcommand, "upload");
      assert.equal(commandArgs.slice(3, -2).length, 4);
      assert.ok(commandArgs.slice(3, -2).every(path => !path.endsWith(".sig")));
    },
    download,
    confirm: () => commit.slice(0, 12),
    fetch: async url => {
      assert.equal(url, app + "/api/anchor/" + digest);
      return new Response(receipt);
    },
    signingKey: () => assert.fail("Recovery must never read the key"),
    verify: async (directory, files) => {
      assert.equal((await stat(files)).mode & 0o777, 0o700);
      assert.equal((await readdir(files)).length, 5);
      assert.ok((await readdir(directory)).includes(name));
    },
  };
  const argv = [...args, "--upload-only", recovery];
  const bundlePath = join(recovery, name + ".cosign.bundle");
  blob.bundle.messageSignature.messageDigest.digest = "wrong";
  await writeFile(bundlePath, JSON.stringify(blob.bundle));
  await assert.rejects(runRelease(argv, hooks), /Blob response/);
  assert.ok(!commands.some(args => args[1] === "upload"));
  await writeFile(bundlePath, paths["cosign.bundle"]);
  if (process.platform !== "darwin") {
    const path = process.env.PATH;
    process.env.PATH = recovery;
    try {
      await assert.rejects(runRelease(argv, { ...hooks, verify: undefined }), /Cosign is required before upload/);
      assert.ok(!commands.some(args => args[1] === "upload"));
    } finally {
      if (path === undefined) delete process.env.PATH;
      else process.env.PATH = path;
    }
  }
  await runRelease(argv, hooks);
  assert.equal(commands.at(-1)[1], "upload");
  assert.equal((await readdir(recovery)).length, 5);
});

for (const stage of ["verification", "upload", "explicit bypass"]) {
  test(`${stage} preserves five signed files on failure`, async t => {
    const { args, commit, receipt, digest, download } = await preflightFixture(t);
    const { blob, att } = await cannedResponses(t, { name, digest, predicate: buildPredicate(ref, name, commit) });
    const errors = t.mock.method(console, "error", () => {});
    const requested = [];
    const fetch = async (url, options) => {
      requested.push(url);
      if (url === app + "/api/anchor/" + digest) return new Response(receipt);
      assert.equal(options.headers.Authorization, "Bearer fixture-token");
      if (url === app + "/api/v1/whoami") return Response.json({ org: { slug: "letsseal" }, scopes: ["seal"] });
      assert.equal(JSON.parse(options.body).sha256, digest);
      assert.equal(options.redirect, "error");
      if (url === app + "/api/v1/seal/blob?anchor=0") return Response.json(blob);
      assert.equal(url, app + "/api/v1/attest?anchor=0");
      return Response.json(att);
    };
    t.mock.method(globalThis, "fetch", fetch);
    const tokens = { GH_TOKEN: "test-gh-token", GITHUB_TOKEN: "test-github-token" };
    for (const [key, value] of Object.entries(tokens)) {
      const previous = process.env[key];
      process.env[key] = value;
      t.after(() => {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      });
    }
    let saved;
    t.after(() => saved && rm(saved, { recursive: true, force: true }));
    const skip = stage === "explicit bypass";
    const argv = skip ? [...args, "--skip-cosign"] : args;
    await assert.rejects(runRelease(argv, {
      command: (_executable, commandArgs, _error, options) => {
        if (commandArgs[0] === "ls-remote") {
          for (const key of Object.keys(tokens)) assert.equal(options.env[key], undefined);
          return commit + "\t" + ref + "^{}\n";
        }
        for (const [key, value] of Object.entries(tokens)) assert.equal(options.env[key], value);
        if (commandArgs[1] === "view") return JSON.stringify({ isDraft: false, assets: [] });
        assert.equal(commandArgs[1], "upload");
        assert.notEqual(stage, "verification");
        saved = options.cwd;
        throw new Error("Synthetic upload failure");
      },
      download,
      confirm: () => commit.slice(0, 12),
      fetch,
      signingKey: () => "fixture-token",
      verify: async (_scratch, files) => {
        assert.equal(skip, false);
        if (stage === "verification") {
          saved = files;
          throw new Error("Synthetic verification failure");
        }
      },
    }), stage === "verification" ? /Synthetic verification failure/ : /Synthetic upload failure/);
    assert.deepEqual(requested, [
      app + "/api/anchor/" + digest, app + "/api/v1/whoami",
      app + "/api/v1/seal/blob?anchor=0", app + "/api/v1/attest?anchor=0",
    ]);
    assert.equal((await stat(saved)).mode & 0o777, 0o700);
    assert.deepEqual((await readdir(saved)).sort(), ["att.bundle", "chain.pem", "cosign.bundle", "pem", "sig"]
      .map(suffix => name + "." + suffix));
    const messages = errors.mock.calls.map(call => call.arguments[0]);
    assert.equal(messages.length, skip ? 3 : 2);
    if (skip) assert.match(messages[0], /WARNING: --skip-cosign disables cryptographic cosign verification/);
    assert.equal(messages.at(-2), "Saved signing assets in " + saved);
    assert.ok(messages.at(-1).includes(`'${tag}' '--upload-only' '${saved}'`));
  });
}

test("CLI cannot expose test hooks outside the Node test runner", () => {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const output = execFileSync(process.execPath, ["--input-type=module", "-e",
    'import { runRelease } from "./sign-release.mjs";' +
    'try { await runRelease([], {}); } catch (error) { console.log(error.message); }',
  ], { env, cwd: new URL(".", import.meta.url), encoding: "utf8" });
  assert.match(output, /Test hooks require the Node test runner/);
});
