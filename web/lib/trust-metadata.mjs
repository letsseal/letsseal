import { createHash, createPublicKey, verify } from "node:crypto";

const MAX_ENVELOPE = 1024 * 1024;
const MAX_METADATA_AGE = 7 * 24 * 60 * 60;
const MAX_DELEGATION_AGE = 90 * 24 * 60 * 60;
const CLOCK_SKEW = 60;
const P384_ORDER = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;
const HEX64 = /^[a-f0-9]{64}$/;

function requireValid(condition) {
  if (!condition) throw new Error("invalid trust metadata");
}

function exactKeys(object, keys) {
  requireValid(object && typeof object === "object" && !Array.isArray(object));
  requireValid(Object.keys(object).length === keys.length && keys.every(key => Object.hasOwn(object, key)));
}

function b64(value) {
  requireValid(typeof value === "string");
  const decoded = Buffer.from(value, "base64");
  requireValid(decoded.toString("base64") === value);
  return decoded;
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function parseCanonical(bytes) {
  const value = JSON.parse(bytes.toString("utf8"));
  requireValid(Buffer.from(JSON.stringify(value)).equals(bytes));
  return value;
}

function uint(value, min = 0) {
  requireValid(Number.isSafeInteger(value) && value >= min);
}

function loadPair(pair) {
  exactKeys(pair, ["mlDsa87", "p384"]);
  const load = encoded => {
    const der = b64(encoded);
    const key = createPublicKey({ key: der, type: "spki", format: "der" });
    requireValid(key.export({ type: "spki", format: "der" }).equals(der));
    return { key, id: sha256(der) };
  };
  const pq = load(pair.mlDsa87);
  const classical = load(pair.p384);
  requireValid(pq.key.asymmetricKeyType === "ml-dsa-87");
  requireValid(classical.key.asymmetricKeyType === "ec" && classical.key.asymmetricKeyDetails.namedCurve === "secp384r1");
  return { pq, classical };
}

function checkEnvelope(envelope, role, keys) {
  exactKeys(envelope, ["signed", "signatures"]);
  exactKeys(envelope.signatures, ["mlDsa87", "p384"]);
  const signed = b64(envelope.signed);
  const pqSig = b64(envelope.signatures.mlDsa87);
  const classicalSig = b64(envelope.signatures.p384);
  requireValid(pqSig.length === 4627 && classicalSig.length === 96);
  const r = BigInt("0x" + classicalSig.subarray(0, 48).toString("hex"));
  const s = BigInt("0x" + classicalSig.subarray(48).toString("hex"));
  requireValid(r > 0n && r < P384_ORDER && s > 0n && s <= P384_ORDER / 2n);
  const prefix = Buffer.from(`letsseal.trust.${role}.v1\n${keys.pq.id}\n${keys.classical.id}\n`, "ascii");
  const message = Buffer.concat([prefix, signed]);
  requireValid(verify(null, message, keys.pq.key, pqSig));
  requireValid(verify("sha384", message, { key: keys.classical.key, dsaEncoding: "ieee-p1363" }, classicalSig));
  return { value: parseCanonical(signed), digest: sha256(signed) };
}

export function verifyTrustMetadata(bytes, pins, previous, now = Math.floor(Date.now() / 1000)) {
  try {
    requireValid(bytes.length <= MAX_ENVELOPE);
    uint(now);
    uint(pins.minDelegationVersion, 1);
    uint(pins.minVersion, 1);
    uint(pins.minEpoch, 1);
    uint(pins.minTreeSize);
    requireValid(pins.slhDsaBackupKeyId === null || HEX64.test(pins.slhDsaBackupKeyId));
    const offline = loadPair(pins.offline);
    const online = loadPair(pins.online);
    requireValid(offline.pq.id !== online.pq.id && offline.classical.id !== online.classical.id);

    const packet = parseCanonical(bytes);
    exactKeys(packet, ["delegation", "metadata"]);
    const { value: delegation, digest: delegationDigest } = checkEnvelope(packet.delegation, "delegation", offline);
    exactKeys(delegation, ["version", "issuedAt", "expires", "minVersion", "minEpoch", "minTreeSize",
      "onlineMlDsa87KeyId", "onlineP384KeyId", "legacyCutoffBlock"]);
    uint(delegation.version, pins.minDelegationVersion);
    uint(delegation.issuedAt);
    uint(delegation.expires);
    uint(delegation.minVersion, 1);
    uint(delegation.minEpoch, 1);
    uint(delegation.minTreeSize);
    requireValid(delegation.issuedAt <= now + CLOCK_SKEW && delegation.expires > now
      && delegation.expires > delegation.issuedAt && delegation.expires - delegation.issuedAt <= MAX_DELEGATION_AGE
      && delegation.onlineMlDsa87KeyId === online.pq.id && delegation.onlineP384KeyId === online.classical.id);

    const { value: policy, digest } = checkEnvelope(packet.metadata, "metadata", online);
    exactKeys(policy, ["version", "issuedAt", "expires", "epoch", "minTreeSize", "trustedRoot"]);
    uint(policy.version, Math.max(pins.minVersion, delegation.minVersion));
    uint(policy.epoch, Math.max(pins.minEpoch, delegation.minEpoch));
    uint(policy.minTreeSize, Math.max(pins.minTreeSize, delegation.minTreeSize));
    uint(policy.issuedAt);
    uint(policy.expires);
    requireValid(policy.issuedAt >= delegation.issuedAt && policy.issuedAt <= now + CLOCK_SKEW
      && policy.expires > now && policy.expires > policy.issuedAt && policy.expires <= delegation.expires
      && policy.expires - policy.issuedAt <= MAX_METADATA_AGE);
    requireValid(policy.trustedRoot && Array.isArray(policy.trustedRoot.certificateAuthorities)
      && policy.trustedRoot.certificateAuthorities.length > 0
      && Array.isArray(policy.trustedRoot.tlogs) && policy.trustedRoot.tlogs.length > 0);
    if (delegation.legacyCutoffBlock !== null) {
      exactKeys(delegation.legacyCutoffBlock, ["height", "hash"]);
      uint(delegation.legacyCutoffBlock.height, 1);
      requireValid(typeof delegation.legacyCutoffBlock.hash === "string" && HEX64.test(delegation.legacyCutoffBlock.hash));
    }
    const state = {
      version: policy.version, epoch: policy.epoch, minTreeSize: policy.minTreeSize, digest,
      delegationVersion: delegation.version, delegationDigest,
      delegationMinVersion: delegation.minVersion, delegationMinEpoch: delegation.minEpoch,
      delegationMinTreeSize: delegation.minTreeSize,
      legacyCutoffBlock: delegation.legacyCutoffBlock,
    };
    if (previous !== null) {
      requireValid(state.delegationVersion >= previous.delegationVersion
        && state.delegationMinVersion >= previous.delegationMinVersion
        && state.delegationMinEpoch >= previous.delegationMinEpoch
        && state.delegationMinTreeSize >= previous.delegationMinTreeSize);
      requireValid(state.delegationVersion !== previous.delegationVersion
        || state.delegationDigest === previous.delegationDigest);
      requireValid(state.version >= previous.version && state.epoch >= previous.epoch
        && state.minTreeSize >= previous.minTreeSize);
      requireValid(state.version !== previous.version || state.digest === previous.digest);
      requireValid(previous.legacyCutoffBlock === null
        || (state.legacyCutoffBlock?.height === previous.legacyCutoffBlock.height
          && state.legacyCutoffBlock?.hash === previous.legacyCutoffBlock.hash));
    }
    return { policy: { ...policy, legacyCutoffBlock: delegation.legacyCutoffBlock }, state };
  } catch {
    throw new Error("invalid trust metadata");
  }
}
