import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";

const TEST_DB = process.env.TEST_DATABASE_URL;
if (TEST_DB) process.env.DATABASE_URL = TEST_DB;
process.env.AUDIT_HMAC_SECRET ??= "recipient-access-disposable-test-key";
const suite = TEST_DB ? test : test.skip;

async function fixture(roles = ["signer", "in_person", "cc", "viewer"]) {
  const { db } = await import("../lib/db.ts");
  const api = await import("../lib/recipient-access.ts");
  const audit = await import("../lib/audit.ts");
  const tenant = await db.tenant.create({ data: { slug: `t-${randomUUID()}`, name: "Recipient access test" } });
  const org = await db.organization.create({ data: { slug: `o-${randomUUID()}`, name: "Recipient access test", tenantId: tenant.id } });
  const envelope = await db.envelope.create({ data: {
    id: randomUUID(), orgId: org.id, title: "Disposable recipient access fixture", pdfPath: "fixture.pdf", status: "sent",
  } });
  const signers = await Promise.all(roles.map((role, order) => db.signer.create({ data: {
    envelopeId: envelope.id, name: `Recipient ${order}`, role, order, token: randomUUID(),
    invitedAt: new Date("2026-01-01T10:00:00Z"), remindersEnabled: true,
  } })));
  async function cleanup() {
    const where = { envelopeId: envelope.id };
    await db.auditEvent.deleteMany({ where });
    await db.field.deleteMany({ where });
    await db.sealedDocument.deleteMany({ where });
    await db.signer.deleteMany({ where });
    await db.envelope.delete({ where: { id: envelope.id } });
    await db.organization.delete({ where: { id: org.id } });
    await db.tenant.delete({ where: { id: tenant.id } });
  }
  return { db, ...api, ...audit, envelope, signers, cleanup };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function snapshot(f: Fixture) {
  return {
    envelope: await f.db.envelope.findUniqueOrThrow({ where: { id: f.envelope.id } }),
    signers: await f.db.signer.findMany({ where: { envelopeId: f.envelope.id }, orderBy: { id: "asc" } }),
    fields: await f.db.field.findMany({ where: { envelopeId: f.envelope.id }, orderBy: { id: "asc" } }),
    audit: await f.db.auditEvent.findMany({ where: { envelopeId: f.envelope.id }, orderBy: { seq: "asc" } }),
    sealed: await f.db.sealedDocument.findUnique({ where: { envelopeId: f.envelope.id } }),
  };
}

async function field(f: Fixture, signerIndex = 0) {
  return f.db.field.create({ data: {
    envelopeId: f.envelope.id, signerId: f.signers[signerIndex].id,
    type: "text", required: true, page: 1, x: 0.1, y: 0.1, w: 0.2, h: 0.1,
  } });
}

suite("withdrawal rotates every recipient role, stops reminders, voids sent documents and is idempotent", async () => {
  const f = await fixture();
  const other = await fixture(["signer"]);
  try {
    const untouched = await snapshot(other);
    await f.appendAudit(f.envelope.id, "owner", "sent");
    const history = (await snapshot(f)).audit;
    const result = await f.withdrawRecipientAccess(f.envelope.id, "owner", { ip: "192.0.2.1", userAgent: "fixture" });
    assert.equal(result.status, "voided");
    assert.ok(result.recipientAccessRevokedAt instanceof Date);
    const after = await snapshot(f);
    assert.equal(after.signers.length, f.signers.length);
    assert.equal(new Set(after.signers.map((s) => s.token)).size, f.signers.length);
    for (const previous of f.signers) {
      const signer = after.signers.find((s) => s.id === previous.id)!;
      assert.notEqual(signer.token, previous.token);
      assert.match(signer.token, /^[a-f0-9]{48}$/);
      assert.equal(signer.remindersEnabled, false);
      assert.deepEqual({ ...signer, token: previous.token, remindersEnabled: previous.remindersEnabled }, previous);
      assert.equal(await f.db.signer.findUnique({ where: { token: previous.token } }), null);
    }
    assert.deepEqual(after.audit.slice(0, history.length), history);
    assert.equal(after.audit.at(-1)?.action, "recipient_access_withdrawn");
    assert.equal(after.audit.at(-1)?.actor, "owner");
    assert.ok(await f.verifyAuditChain(f.envelope.id));
    await Promise.all(Array.from({ length: 4 }, () => f.withdrawRecipientAccess(f.envelope.id, "other actor")));
    assert.deepEqual(await snapshot(f), after, "retries must not rotate again, change the timestamp or append audit events");
    assert.deepEqual(await snapshot(other), untouched);
  } finally { await f.cleanup(); await other.cleanup(); }
});

suite("completed withdrawal preserves signatures, completion timestamps, fields, seal and prior audit", async () => {
  const f = await fixture(["signer", "viewer"]);
  try {
    const completedAt = new Date("2026-01-02T10:00:00Z");
    await f.db.envelope.update({ where: { id: f.envelope.id }, data: { status: "completed", completedAt, sealingStartedAt: completedAt } });
    await f.db.signer.update({ where: { id: f.signers[0].id }, data: { status: "signed", signedAt: completedAt } });
    const placed = await field(f);
    await f.db.field.update({ where: { id: placed.id }, data: { value: "Retained signature text" } });
    await f.db.sealedDocument.create({ data: {
      envelopeId: f.envelope.id, pdfPath: "retained-seal.pdf", sha256: "a".repeat(64), certCN: "Fixture seal", sealedAt: completedAt,
    } });
    await f.appendAudit(f.envelope.id, f.signers[0].id, "signed");
    await f.appendAudit(f.envelope.id, "system", "sealed");
    const before = await snapshot(f);
    await f.withdrawRecipientAccess(f.envelope.id, "owner");
    const after = await snapshot(f);
    assert.deepEqual({ ...after.envelope, recipientAccessRevokedAt: null }, before.envelope);
    assert.deepEqual(after.sealed, before.sealed);
    assert.deepEqual(after.fields, before.fields);
    assert.deepEqual(after.audit.slice(0, -1), before.audit);
    assert.equal(after.audit.at(-1)?.action, "recipient_access_withdrawn");
    for (const signer of before.signers) {
      const updated = after.signers.find((s) => s.id === signer.id)!;
      assert.deepEqual({ ...updated, token: signer.token, remindersEnabled: signer.remindersEnabled }, signer);
    }
    assert.ok(await f.verifyAuditChain(f.envelope.id));
  } finally { await f.cleanup(); }
});

suite("draft, live sealing and stale sealing claims refuse withdrawal without mutations", async () => {
  const f = await fixture(["signer"]);
  try {
    for (const data of [
      { status: "draft", sealingStartedAt: null },
      { status: "sent", sealingStartedAt: new Date() },
      { status: "sent", sealingStartedAt: new Date(Date.now() - 60 * 60_000) },
    ]) {
      await f.db.envelope.update({ where: { id: f.envelope.id }, data });
      const before = await snapshot(f);
      await assert.rejects(f.withdrawRecipientAccess(f.envelope.id, "owner"), (error: unknown) =>
        error instanceof f.RecipientAccessError && error.status === 409);
      assert.deepEqual(await snapshot(f), before);
    }
  } finally { await f.cleanup(); }
});

async function failingAudit(f: Fixture, run: () => Promise<void>) {
  const name = `recipient_test_${randomUUID().replaceAll("-", "")}`;
  assert.match(f.envelope.id, /^[a-f0-9-]{36}$/);
  await f.db.$executeRawUnsafe(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'recipient fixture audit refusal'; END $$`);
  try {
    await f.db.$executeRawUnsafe(`CREATE TRIGGER "${name}" BEFORE INSERT ON "AuditEvent" FOR EACH ROW WHEN (NEW."envelopeId" = '${f.envelope.id}') EXECUTE FUNCTION "${name}"()`);
    try { await run(); }
    finally { await f.db.$executeRawUnsafe(`DROP TRIGGER "${name}" ON "AuditEvent"`); }
  } finally { await f.db.$executeRawUnsafe(`DROP FUNCTION "${name}"()`); }
}

suite("audit failure rolls back withdrawal and signature acceptance completely", async () => {
  const f = await fixture(["signer", "in_person"]);
  try {
    const placed = await field(f);
    const before = await snapshot(f);
    await failingAudit(f, async () => {
      await assert.rejects(f.withdrawRecipientAccess(f.envelope.id, "owner"), /recipient fixture audit refusal/);
      assert.deepEqual(await snapshot(f), before);
      await assert.rejects(f.acceptRecipientSignature({ envelopeId: f.envelope.id, token: f.signers[0].token,
        values: { [placed.id]: "Test acceptance" }, meta: {} }), /recipient fixture audit refusal/);
      assert.deepEqual(await snapshot(f), before);
    });
    const result = await f.acceptRecipientSignature({ envelopeId: f.envelope.id, token: f.signers[0].token,
      values: { [placed.id]: "Test acceptance" }, meta: {} });
    assert.deepEqual(result, { remaining: 1, suspended: false, sealClaimed: false });
    const after = await snapshot(f);
    assert.equal(after.fields[0].value, "Test acceptance");
    assert.equal(after.signers.find((s) => s.id === f.signers[0].id)?.status, "signed");
    assert.ok(after.signers.find((s) => s.id === f.signers[0].id)?.signedAt instanceof Date);
    assert.equal(after.signers.find((s) => s.id === f.signers[1].id)?.status, "pending");
    assert.equal(after.envelope.sealingStartedAt, null);
    assert.deepEqual(after.audit.map((a) => a.action), ["field_filled", "signed"]);
    assert.ok(await f.verifyAuditChain(f.envelope.id));
    await f.withdrawRecipientAccess(f.envelope.id, "owner");
    assert.equal((await snapshot(f)).signers.find((s) => s.id === f.signers[0].id)?.status, "signed");
  } finally { await f.cleanup(); }
});

async function waitForWaiter(f: Fixture, blocker: number) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const rows = await f.db.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND ${blocker} = ANY(pg_blocking_pids(pid))
        AND query LIKE '%"Envelope"%FOR UPDATE%'
      ORDER BY query_start`;
    if (rows.length) return rows[0].pid;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("actual recipient transaction did not queue on the envelope lock");
}

for (const first of ["signature", "withdrawal"] as const) {
  suite(`final signature versus withdrawal: ${first} holds the first queued claim`, async () => {
    const f = await fixture(["signer"]);
    let release!: () => void;
    let ready!: (pid: number) => void;
    const readyPromise = new Promise<number>((resolve) => { ready = resolve; });
    const releasePromise = new Promise<void>((resolve) => { release = resolve; });
    const gate = f.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Envelope" WHERE id = ${f.envelope.id} FOR UPDATE`;
      const [row] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      ready(row.pid);
      await releasePromise;
    }, { timeout: 15_000 });
    const outcomes: Promise<PromiseSettledResult<unknown>>[] = [];
    try {
      const blocker = await readyPromise;
      const sign = () => f.acceptRecipientSignature({ envelopeId: f.envelope.id, token: f.signers[0].token, values: {}, meta: {} });
      const withdraw = () => f.withdrawRecipientAccess(f.envelope.id, "owner");
      const operations = first === "signature" ? [sign, withdraw] : [withdraw, sign];
      outcomes.push(Promise.allSettled([operations[0]()]).then(([result]) => result));
      const firstWaiter = await waitForWaiter(f, blocker);
      outcomes.push(Promise.allSettled([operations[1]()]).then(([result]) => result));
      await waitForWaiter(f, firstWaiter);
      release();
      await gate;
      const results = await Promise.all(outcomes);
      assert.equal(results[0].status, "fulfilled");
      assert.equal(results[1].status, "rejected");
      if (results[1].status === "rejected") {
        assert.ok(results[1].reason instanceof f.RecipientAccessError);
        assert.equal(results[1].reason.status, first === "signature" ? 409 : 404);
      }
      const after = await snapshot(f);
      if (first === "signature") {
        assert.deepEqual((results[0] as PromiseFulfilledResult<unknown>).value, { remaining: 0, suspended: false, sealClaimed: true });
        assert.ok(after.envelope.sealingStartedAt instanceof Date);
        assert.equal(after.envelope.recipientAccessRevokedAt, null);
        assert.equal(after.envelope.status, "sent");
        assert.equal(after.signers[0].status, "signed");
        assert.deepEqual(after.audit.map((a) => a.action), ["signed"]);
      } else {
        assert.equal(after.envelope.status, "voided");
        assert.ok(after.envelope.recipientAccessRevokedAt instanceof Date);
        assert.equal(after.envelope.sealingStartedAt, null);
        assert.equal(after.signers[0].status, "pending");
        assert.deepEqual(after.audit.map((a) => a.action), ["recipient_access_withdrawn"]);
      }
      assert.ok(await f.verifyAuditChain(f.envelope.id));
    } finally {
      release();
      await Promise.allSettled([gate, ...outcomes]);
      await f.cleanup();
    }
  });
}

suite("an in-flight SMTP invite remains audited after withdrawal without reopening access", { timeout: 15_000 }, async () => {
  const f = await fixture(["signer"]);
  const sockets = new Set<Socket>();
  const messages: string[] = [];
  let releaseDelivery: (() => void) | undefined;
  let receivedData!: () => void;
  const received = new Promise<void>((resolve) => { receivedData = resolve; });
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    socket.setTimeout(10_000, () => socket.destroy());
    socket.setEncoding("utf8");
    socket.write("220 localhost recipient fixture\r\n");
    let pending = "";
    let data: string[] | null = null;
    let total = 0;
    socket.on("data", (chunk: string) => {
      total += chunk.length;
      if (total > 1_000_000) { socket.destroy(); return; }
      pending += chunk;
      for (;;) {
        const end = pending.indexOf("\r\n");
        if (end < 0) break;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (data !== null) {
          if (line === ".") {
            messages.push(data.join("\r\n"));
            data = null;
            releaseDelivery = () => socket.write("250 queued locally\r\n");
            receivedData();
          } else data.push(line.replace(/^\.\./, "."));
        } else if (/^(EHLO|HELO) /.test(line)) socket.write("250 localhost\r\n");
        else if (/^(MAIL FROM:|RCPT TO:)/.test(line)) socket.write("250 accepted\r\n");
        else if (line === "DATA") { data = []; socket.write("354 end with dot\r\n"); }
        else if (line === "QUIT") socket.end("221 goodbye\r\n");
        else socket.write("500 unsupported fixture command\r\n");
      }
    });
  });
  const environmentNames = ["SMTP_HOST", "SMTP_PORT", "SMTP_FROM", "SMTP_USER", "SMTP_PASS", "SES_CONFIGURATION_SET", "APP_URL"];
  const environment = new Map(environmentNames.map((name) => [name, process.env[name]]));
  let ownerId: string | undefined;
  let send: Promise<unknown> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    for (const name of environmentNames) delete process.env[name];
    Object.assign(process.env, { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(address.port),
      SMTP_FROM: "sender@example.test", APP_URL: "https://example.test" });
    const owner = await f.db.user.create({ data: { email: `${randomUUID()}@example.test`, emailVerified: new Date() } });
    ownerId = owner.id;
    await f.db.membership.create({ data: { orgId: f.envelope.orgId, userId: owner.id, role: "owner" } });
    const signer = await f.db.signer.update({ where: { id: f.signers[0].id }, data: { email: "recipient@example.test", invitedAt: null } });
    const org = await f.db.organization.findUniqueOrThrow({ where: { id: f.envelope.orgId } });
    const { inviteSigner } = await import("../lib/envelope-routing.ts");
    let settled = false;
    send = inviteSigner({ ...f.envelope, org }, signer, true).then((result) => { settled = true; return result; });
    await Promise.race([received, send.then(() => { throw new Error("invite completed before SMTP delivery gate"); }),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("SMTP DATA did not arrive")), 5_000); })]);
    clearTimeout(timer);
    assert.equal(settled, false);
    assert.equal(messages.length, 1);
    assert.ok(messages[0].includes(`/sign/${signer.token}`));
    await f.withdrawRecipientAccess(f.envelope.id, owner.id);
    const withdrawn = await snapshot(f);
    assert.equal(settled, false, "withdrawal must commit while the mail transport is waiting");
    assert.deepEqual(withdrawn.audit.map((a) => a.action), ["recipient_access_withdrawn"]);
    releaseDelivery!();
    const result = await send;
    assert.deepEqual(result, { emailed: true, invited: false, link: `https://example.test/sign/${signer.token}` });
    const after = await snapshot(f);
    assert.deepEqual(after.envelope, withdrawn.envelope);
    assert.deepEqual(after.signers, withdrawn.signers);
    assert.equal(after.signers[0].invitedAt, null);
    assert.equal(after.signers[0].remindersEnabled, false);
    assert.notEqual(after.signers[0].token, signer.token);
    assert.equal(await f.db.signer.findUnique({ where: { token: signer.token } }), null);
    assert.deepEqual(after.audit.map((a) => a.action), ["recipient_access_withdrawn", "invite_sent", "routed"]);
    assert.equal(after.audit[1].actor, signer.id);
    assert.equal(after.audit[2].actor, "system");
    assert.ok(await f.verifyAuditChain(f.envelope.id));
    assert.equal(await f.db.emailSend.count({ where: { orgId: org.id, to: signer.email!, kind: "invite" } }), 1);
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    if (send) await Promise.allSettled([send]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const [name, value] of environment) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    await f.db.emailSend.deleteMany({ where: { orgId: f.envelope.orgId } });
    await f.db.membership.deleteMany({ where: { orgId: f.envelope.orgId } });
    if (ownerId) await f.db.user.delete({ where: { id: ownerId } });
    await f.cleanup();
  }
});
