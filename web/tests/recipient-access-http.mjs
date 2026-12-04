import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { rm } from 'node:fs/promises';
import { encode } from 'next-auth/jwt';

const testUrl = process.env.TEST_DATABASE_URL;
assert.ok(testUrl && new URL(testUrl).hostname === '127.0.0.1' && new URL(testUrl).pathname === '/letsseal_recipient_test');
assert.equal(process.env.STORAGE_S3_BUCKET, undefined);
process.env.DATABASE_URL = testUrl;
const { db } = await import('../lib/db.ts');
const { saveFile } = await import('../lib/storage.ts');
const { verifyAuditChain } = await import('../lib/audit.ts');
const PORT = Number(process.env.RECIPIENT_TEST_PORT ?? 3349);
assert.equal(PORT, 3349);
const cookieName = '__Secure-authjs.session-token';
const users = [], envelopes = [];
let org, tenant;
let checks = 0;
function call(path, { cookie, method = 'GET', body, origin = 'https://app.letsseal.org' } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: PORT, path, method,
      headers: { Host: 'app.letsseal.org', Origin: origin, ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}) } }, (res) => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString(), headers: res.headers }));
    });
    req.on('error', reject); req.setTimeout(15000, () => req.destroy(new Error('HTTP deadline')));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
async function status(path, code, opts) {
  const r = await call(path, opts); assert.equal(r.status, code, `${path.split('?')[0]} status`); checks++; return r;
}
async function user(role) {
  const u = await db.user.create({ data: { email: `${randomUUID()}@example.test`, name: role, emailVerified: new Date() } });
  users.push(u.id);
  if (role !== 'outsider') await db.membership.create({ data: { userId: u.id, orgId: org.id, role } });
  return `${cookieName}=${await encode({ token: { sub: u.id, email: u.email, name: role, sv: 0 }, secret: process.env.AUTH_SECRET, salt: cookieName, maxAge: 600 })}`;
}
async function envelope(state) {
  const env = await db.envelope.create({ data: { id: randomUUID(), orgId: org.id, title: 'Disposable withdrawal HTTP fixture', status: state, pdfPath: 'fixture.pdf', ...(state === 'completed' ? { completedAt: new Date() } : {}) } });
  envelopes.push(env.id);
  const signer = await db.signer.create({ data: { envelopeId: env.id, name: 'Fixture recipient', token: randomUUID(), role: 'signer', ...(state === 'completed' ? { status: 'signed', signedAt: new Date() } : {}) } });
  for (const variant of ['working', 'sealed']) await saveFile(`envelopes/${env.id}/${variant}.pdf`, Buffer.from('%PDF-1.7\nDisposable fixture\n'));
  await saveFile(`envelopes/${env.id}/sealed.pdf.ots`, Buffer.from('disposable-ots-fixture'));
  if (state === 'completed') await db.sealedDocument.create({ data: { envelopeId: env.id, sha256: 'a'.repeat(64), certCN: 'Fixture only', pdfPath: 'missing-fixture.pdf' } });
  return { env, signer };
}
try {
  tenant = await db.tenant.create({ data: { slug: `t-${randomUUID()}`, name: 'Disposable HTTP test' } });
  org = await db.organization.create({ data: { slug: `o-${randomUUID()}`, name: 'Disposable HTTP test', tenantId: tenant.id } });
  const admin = await user('admin'), viewer = await user('viewer'), outsider = await user('outsider');
  const sent = await envelope('sent');
  const endpoint = `/api/envelopes/${sent.env.id}/withdraw`;
  const action = { method: 'POST', body: { confirm: true } };
  await status(endpoint, 401, action);
  await status(endpoint, 404, { ...action, cookie: viewer });
  await status(endpoint, 404, { ...action, cookie: outsider });
  await status(endpoint, 403, { ...action, cookie: admin, origin: 'https://unrelated.example' });
  await status(endpoint, 400, { ...action, cookie: admin, body: { confirm: false } });
  for (const f of [sent, await envelope('completed')]) {
    const { env, signer } = f;
    const before = await db.envelope.findUniqueOrThrow({ where: { id: env.id } });
    const sealedBefore = await db.sealedDocument.findUnique({ where: { envelopeId: env.id } });
    await status(`/api/sign/${signer.token}`, 200);
    for (const variant of ['working', 'sealed']) await status(`/api/file/${env.id}?variant=${variant}&token=${signer.token}`, 200);
    const viewBefore = await status(`/${org.slug}/e/${env.id}`, 200, { cookie: admin });
    assert.ok(viewBefore.body.includes('Withdraw recipient access'));
    const proofBefore = env.status === 'completed' ? await status(`/d/${env.id}`, 200) : null;
    const withdrawn = await status(`/api/envelopes/${env.id}/withdraw`, 200, { ...action, cookie: admin });
    assert.ok(JSON.parse(withdrawn.body).recipientAccessRevokedAt);
    await status(`/api/sign/${signer.token}`, 404);
    await status(`/api/sign/${signer.token}`, 404, { method: 'POST', body: { values: {} } });
    for (const variant of ['working', 'sealed']) {
      const old = `/api/file/${env.id}?variant=${variant}&token=${signer.token}`;
      const refused = await status(old, 404); assert.equal(refused.body, 'Document unavailable.');
      await status(old, 404, { cookie: admin });
      await status(`/api/file/${env.id}?variant=${variant}`, 200, { cookie: admin });
    }
    await status(`/api/file/${env.id}?variant=ots`, 200);
    await status(`/api/reminders/unsubscribe?token=${signer.token}`, 404);
    const rotated = await db.signer.findUniqueOrThrow({ where: { id: signer.id } });
    await status(`/api/sign/${rotated.token}`, 404);
    await status(`/api/file/${env.id}?token=${rotated.token}`, 404);
    const metadata = JSON.parse((await status(`/api/envelopes/${env.id}`, 200, { cookie: admin })).body);
    assert.equal(metadata.signers[0].token, null); assert.equal(metadata.signers[0].accessCode, null);
    await status(`/api/envelopes/${env.id}/signers/${signer.id}/reminders`, 409, { cookie: admin, method: 'PATCH', body: { remindersEnabled: true } });
    await status(`/api/envelopes/${env.id}/signers/order`, 409, { cookie: admin, method: 'PATCH', body: { signerIds: [signer.id] } });
    await status(`/api/envelopes/${env.id}/withdraw`, 200, { ...action, cookie: admin });
    assert.equal(await db.auditEvent.count({ where: { envelopeId: env.id, action: 'recipient_access_withdrawn' } }), 1);
    assert.ok(await verifyAuditChain(env.id));
    const after = await db.envelope.findUniqueOrThrow({ where: { id: env.id } });
    assert.equal(after.status, env.status === 'sent' ? 'voided' : 'completed');
    assert.deepEqual(after.completedAt, before.completedAt);
    assert.deepEqual(await db.sealedDocument.findUnique({ where: { envelopeId: env.id } }), sealedBefore);
    const viewAfter = await status(`/${org.slug}/e/${env.id}`, 200, { cookie: admin });
    assert.ok(viewAfter.body.includes('Recipient access withdrawn'));
    assert.ok(!viewAfter.body.includes(rotated.token));
    if (proofBefore) await status(`/d/${env.id}`, 200);
  }
  console.log(JSON.stringify({ ok: true, httpChecks: checks, scope: 'disposable fixtures only' }));
} finally {
  for (const id of envelopes) {
    await db.auditEvent.deleteMany({ where: { envelopeId: id } });
    await db.field.deleteMany({ where: { envelopeId: id } });
    await db.sealedDocument.deleteMany({ where: { envelopeId: id } });
    await db.signer.deleteMany({ where: { envelopeId: id } });
    await db.envelope.delete({ where: { id } });
    await rm(new URL(`../storage/envelopes/${id}`, import.meta.url), { recursive: true, force: true });
  }
  if (org) await db.membership.deleteMany({ where: { orgId: org.id } });
  await db.user.deleteMany({ where: { id: { in: users } } });
  if (org) await db.organization.delete({ where: { id: org.id } });
  if (tenant) await db.tenant.delete({ where: { id: tenant.id } });
  await db.$disconnect();
}
