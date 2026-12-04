import { randomBytes } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { db } from "./db";
import { appendAuditInTransaction } from "./audit";
import { blockingFields, isSigningRole } from "./signers";
import { ctEqual } from "./ct";
import { isSuspended } from "./org-guard";

export type RecipientMeta = { ip?: string; userAgent?: string };
export class RecipientAccessError extends Error {
  readonly status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

export function recipientAccessAvailable(envelope: { status: string; recipientAccessRevokedAt: Date | null }): boolean {
  return envelope.recipientAccessRevokedAt === null && envelope.status !== "voided";
}

export async function lockEnvelope(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM "Envelope" WHERE id = ${id} FOR UPDATE`;
}

export async function withdrawRecipientAccess(envelopeId: string, actor: string, meta: RecipientMeta = {}) {
  return db.$transaction(async (tx) => {
    await lockEnvelope(tx, envelopeId);
    const envelope = await tx.envelope.findUnique({ where: { id: envelopeId } });
    if (!envelope) throw new RecipientAccessError("Document unavailable.", 404);
    if (envelope.recipientAccessRevokedAt) return envelope;
    if (!["sent", "completed", "voided"].includes(envelope.status)) {
      throw new RecipientAccessError("This document has not been sent.", 409);
    }
    if (envelope.status === "sent" && envelope.sealingStartedAt) {
      throw new RecipientAccessError("This document is being sealed. Please try again once it has finished.", 409);
    }
    const signers = await tx.signer.findMany({ where: { envelopeId }, select: { id: true } });
    for (const signer of signers) {
      await tx.signer.update({ where: { id: signer.id }, data: {
        token: randomBytes(24).toString("hex"), remindersEnabled: false,
      } });
    }
    const updated = await tx.envelope.update({ where: { id: envelopeId }, data: {
      recipientAccessRevokedAt: new Date(),
      ...(envelope.status === "sent" ? { status: "voided" } : {}),
    } });
    await appendAuditInTransaction(tx, envelopeId, actor, "recipient_access_withdrawn", meta);
    return updated;
  }, { maxWait: 15_000, timeout: 20_000 });
}

export async function acceptRecipientSignature(input: {
  envelopeId: string; token: string; values: Record<string, string>;
  accessCode?: string; meta: RecipientMeta;
}) {
  return db.$transaction(async (tx) => {
    await lockEnvelope(tx, input.envelopeId);
    const signer = await tx.signer.findUnique({
      where: { token: input.token }, include: { envelope: { include: { org: true } } },
    });
    if (!signer || signer.envelopeId !== input.envelopeId || !recipientAccessAvailable(signer.envelope)) {
      throw new RecipientAccessError("Document unavailable.", 404);
    }
    if (signer.envelope.status !== "sent" || !["pending", "viewed"].includes(signer.status) || !isSigningRole(signer.role)) {
      throw new RecipientAccessError("This document is not open for signature.", 409);
    }
    if (!signer.envelope.pdfPath) throw new RecipientAccessError("This document is not ready for signature.", 409);
    if (signer.accessCode && !ctEqual(signer.accessCode, input.accessCode)) {
      throw new RecipientAccessError("Document unavailable.", 404);
    }
    if (signer.envelope.sequential && await tx.signer.count({ where: {
      envelopeId: signer.envelopeId, role: { in: ["signer", "in_person"] },
      status: { notIn: ["signed", "declined"] }, order: { lt: signer.order },
    } })) throw new RecipientAccessError("It's not your turn to sign yet.", 409);
    const fields = await tx.field.findMany({ where: { envelopeId: signer.envelopeId, signerId: signer.id } });
    const missing = blockingFields(fields, input.values).length;
    if (missing) throw new RecipientAccessError(`${missing} required field${missing > 1 ? "s are" : " is"} still empty.`, 400);
    for (const field of fields) {
      if (!Object.hasOwn(input.values, field.id)) continue;
      await tx.field.update({ where: { id: field.id }, data: { value: String(input.values[field.id] ?? "").slice(0, 200_000) } });
      await appendAuditInTransaction(tx, signer.envelopeId, signer.id, "field_filled", input.meta);
    }
    await tx.signer.update({ where: { id: signer.id }, data: { status: "signed", signedAt: new Date() } });
    await appendAuditInTransaction(tx, signer.envelopeId, signer.id, "signed", input.meta);
    const remaining = await tx.signer.count({ where: {
      envelopeId: signer.envelopeId, role: { in: ["signer", "in_person"] }, status: { not: "signed" },
    } });
    const suspended = isSuspended(signer.envelope.org);
    let sealClaimed = false;
    if (!remaining && !suspended) {
      const claim = await tx.envelope.updateMany({ where: {
        id: signer.envelopeId, status: "sent", recipientAccessRevokedAt: null,
        OR: [{ sealingStartedAt: null }, { sealingStartedAt: { lt: new Date(Date.now() - 10 * 60_000) } }],
      }, data: { sealingStartedAt: new Date() } });
      sealClaimed = claim.count === 1;
    }
    return { remaining, suspended, sealClaimed };
  }, { maxWait: 15_000, timeout: 20_000 });
}
