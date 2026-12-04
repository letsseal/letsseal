import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { readFileSync } from "node:fs";

import { verifyTrustMetadata } from "./trust-metadata.mjs";

const ORDER = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;
const now = 1_800_000_000;
const encode = value => Buffer.from(JSON.stringify(value));

function pair() {
  const pq = generateKeyPairSync("ml-dsa-87");
  const ec = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const spki = key => key.export({ type: "spki", format: "der" });
  const keyId = key => createHash("sha256").update(spki(key)).digest("hex");
  return {
    pq, ec, pqId: keyId(pq.publicKey), ecId: keyId(ec.publicKey),
    pins: { mlDsa87: spki(pq.publicKey).toString("base64"), p384: spki(ec.publicKey).toString("base64") },
  };
}

function envelope(role, key, payload, highS = false) {
  const signed = Buffer.isBuffer(payload) ? payload : encode(payload);
  const bytes = Buffer.concat([Buffer.from(`letsseal.trust.${role}.v1\n${key.pqId}\n${key.ecId}\n`), signed]);
  const sig = sign("sha384", bytes, { key: key.ec.privateKey, dsaEncoding: "ieee-p1363" });
  const s = BigInt("0x" + sig.subarray(48).toString("hex"));
  if ((s > ORDER / 2n) !== highS) {
    Buffer.from((ORDER - s).toString(16).padStart(96, "0"), "hex").copy(sig, 48);
  }
  return {
    signed: signed.toString("base64"),
    signatures: { mlDsa87: sign(null, bytes, key.pq.privateKey).toString("base64"), p384: sig.toString("base64") },
  };
}

const offline = pair();
const online = pair();
const pins = { offline: offline.pins, online: online.pins, slhDsaBackupKeyId: null,
  minDelegationVersion: 1, minVersion: 3, minEpoch: 2, minTreeSize: 41 };
const policy = { version: 3, issuedAt: now - 60, expires: now + 60, epoch: 2, minTreeSize: 42,
  trustedRoot: { certificateAuthorities: [{}], tlogs: [{}] } };

function packet(fields = {}, highS = false, delegationFields = {}) {
  const delegation = { version: 1, issuedAt: now - 120, expires: now + 600,
    minVersion: 3, minEpoch: 2, minTreeSize: 41, legacyCutoffBlock: null,
    onlineMlDsa87KeyId: online.pqId, onlineP384KeyId: online.ecId, ...delegationFields };
  return {
    delegation: envelope("delegation", offline, delegation),
    metadata: envelope("metadata", online, { ...policy, ...fields }, highS),
  };
}

test("accepts the pinned, delegated composite policy", () => {
  const result = verifyTrustMetadata(encode(packet()), pins, null, now);
  assert.deepEqual(result.policy, { ...policy, legacyCutoffBlock: null });
  assert.deepEqual(verifyTrustMetadata(encode(packet()), pins, result.state, now).state, result.state);
});

test("rejects either absent or invalid signature in either role", () => {
  for (const role of ["delegation", "metadata"]) {
    for (const algorithm of ["mlDsa87", "p384"]) {
      const mutated = packet();
      const raw = Buffer.from(mutated[role].signatures[algorithm], "base64");
      raw[0] ^= 1;
      mutated[role].signatures[algorithm] = raw.toString("base64");
      assert.throws(() => verifyTrustMetadata(encode(mutated), pins, null, now), /invalid trust metadata/);
      delete mutated[role].signatures[algorithm];
      assert.throws(() => verifyTrustMetadata(encode(mutated), pins, null, now), /invalid trust metadata/);
    }
  }
});

test("rejects high-S ECDSA, a mismatched delegated key and unsigned trust", () => {
  for (const input of [packet({}, true), packet({}, false, { onlineP384KeyId: offline.ecId }), policy.trustedRoot]) {
    assert.throws(() => verifyTrustMetadata(encode(input), pins, null, now), /invalid trust metadata/);
  }
});

test("rejects expiry, rollback and changed content at an accepted version", () => {
  const { state } = verifyTrustMetadata(encode(packet({ version: 4, epoch: 3, minTreeSize: 43 })), pins, null, now);
  for (const fields of [
    { version: 3, epoch: 3, minTreeSize: 43 },
    { version: 5, epoch: 2, minTreeSize: 43 },
    { version: 5, epoch: 3, minTreeSize: 42 },
    { version: 5, epoch: 3, minTreeSize: 43, expires: now },
    { version: 4, epoch: 3, minTreeSize: 44 },
  ]) {
    assert.throws(() => verifyTrustMetadata(encode(packet(fields)), pins, state, now), /invalid trust metadata/);
  }
});

test("allows up to 60 seconds of issued-at clock skew", () => {
  verifyTrustMetadata(encode(packet({ issuedAt: now + 60, expires: now + 120 })), pins, null, now);
  assert.throws(() => verifyTrustMetadata(
    encode(packet({ issuedAt: now + 61, expires: now + 120 })), pins, null, now,
  ), /invalid trust metadata/);
});

test("persists offline delegation floors and allows an initial cutoff set by the offline role", () => {
  const prior = verifyTrustMetadata(encode(packet()), pins, null, now);
  const cutoff = { height: 900000, hash: "a".repeat(64) };
  const raised = verifyTrustMetadata(encode(packet({}, false, {
    version: 2, minTreeSize: 42, legacyCutoffBlock: cutoff,
  })), pins, prior.state, now);
  assert.deepEqual(raised.policy.legacyCutoffBlock, cutoff);
  assert.equal(raised.state.delegationMinTreeSize, 42);
  for (const delegation of [
    { version: 3, minTreeSize: 41, legacyCutoffBlock: cutoff },
    { version: 2, minTreeSize: 42, legacyCutoffBlock: cutoff, expires: now + 601 },
    { version: 3, minTreeSize: 42, legacyCutoffBlock: cutoff, expires: now + 91 * 86400 },
  ]) {
    assert.throws(() => verifyTrustMetadata(
      encode(packet({}, false, delegation)), pins, raised.state, now,
    ), /invalid trust metadata/);
  }
});

test("rejects correctly signed non-canonical or duplicate-key payloads", () => {
  for (const payload of [
    Buffer.from(` ${JSON.stringify(policy)}`),
    Buffer.from(`{"version":1,${JSON.stringify(policy).slice(1)}`),
  ]) {
    const input = { ...packet(), metadata: envelope("metadata", online, payload) };
    assert.throws(() => verifyTrustMetadata(encode(input), pins, null, now), /invalid trust metadata/);
  }
});

test("rejects an older delegation with unchanged floors and cutoff", () => {
  const prior = verifyTrustMetadata(encode(packet({}, false, { version: 2 })), pins, null, now);
  assert.throws(() => verifyTrustMetadata(encode(packet()), pins, prior.state, now), /invalid trust metadata/);
});

const vector = JSON.parse(readFileSync(new URL("../../spec/vectors/trust-metadata-v1.json", import.meta.url), "utf8"));

test("verifies the fixed trust metadata vector", () => {
  const result = verifyTrustMetadata(encode(vector.packet), vector.pins, null, vector.now);
  assert.deepEqual(result.policy, vector.policy);
});

for (const { name, prior, replacement, wire } of vector.rejected) {
  test(`rejects vector: ${name}`, () => {
    const previous = prior
      ? verifyTrustMetadata(encode({ ...vector.packet, ...prior }), vector.pins, null, vector.now).state
      : null;
    let bytes = encode({ ...vector.packet, ...replacement });
    if (wire === "leading whitespace") bytes = Buffer.concat([Buffer.from(" "), bytes]);
    if (wire === "duplicate key") bytes = Buffer.from(
      `{"delegation":null,${bytes.toString("utf8").slice(1)}`,
    );
    assert.throws(() => verifyTrustMetadata(bytes, vector.pins, previous, vector.now), /invalid trust metadata/);
  });
}
