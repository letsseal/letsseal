import { db } from "@/lib/db";
import { appendAuditInTransaction } from "@/lib/audit";
import { lockEnvelope } from "@/lib/recipient-access";
import { canSend, recordSend } from "@/lib/send-guard";
import { sendSigningInvite } from "@/lib/mailer";
import { isSigningRole } from "@/lib/signers";
import { issuerFrom, issuerLogoUrl } from "@/lib/issuer";

type EnvForInvite = {
  id: string;
  title: string;
  message: string | null;
  org: { id: string; name: string; brandColor: string | null; fromEmail: string | null; verifiedDomain?: string | null; logoUrl?: string | null };
};
type SignerRow = { id: string; name: string; email: string | null; token: string; role: string; order: number };

export async function inviteSigner(env: EnvForInvite, signer: SignerRow, routed = false): Promise<{ emailed: boolean; link: string; invited: boolean }> {
  const base = process.env.APP_URL ?? "http://localhost:3000";
  const link = `${base}/sign/${signer.token}`;
  let emailed = false;
  if (signer.email) {
    const gate = await canSend(env.org.id);
    const current = await db.signer.count({ where: { id: signer.id, token: signer.token, envelopeId: env.id, envelope: { status: "sent", recipientAccessRevokedAt: null } } });
    if (gate.ok && current) {
      try {
        emailed = await sendSigningInvite({
          to: signer.email, signerName: signer.name, envelopeTitle: env.title,
          orgName: env.org.name, verifiedDomain: env.org.verifiedDomain, logoUrl: env.org.logoUrl,
          brandColor: env.org.brandColor ?? undefined,
          replyTo: env.org.fromEmail ?? undefined, link, message: env.message ?? undefined,
        });
        if (emailed) {
          await recordSend(env.org.id, signer.email, "invite");
        }
      } catch { emailed = false; }
    }
  }
  const invited = await db.$transaction(async (tx) => {
    await lockEnvelope(tx, env.id);
    const current = await tx.signer.count({ where: { id: signer.id, token: signer.token, envelopeId: env.id,
      envelope: { status: "sent", recipientAccessRevokedAt: null } } });
    if (emailed) {
      await appendAuditInTransaction(tx, env.id, signer.id, "invite_sent");
      if (routed) await appendAuditInTransaction(tx, env.id, "system", "routed");
    }
    if (!current) return false;
    await tx.signer.update({ where: { id: signer.id }, data: { invitedAt: new Date() } });
    if (routed && !emailed) await appendAuditInTransaction(tx, env.id, "system", "routed");
    return true;
  }, { maxWait: 15_000, timeout: 20_000 });
  return { emailed, link, invited };
}

export async function advanceSequence(envelopeId: string): Promise<void> {
  const env = await db.envelope.findUnique({
    where: { id: envelopeId },
    include: { org: { include: { tenant: true } }, signers: true },
  });
  if (!env || !env.sequential || env.status !== "sent" || env.recipientAccessRevokedAt) return;
  const forInvite = {
    id: env.id, title: env.title, message: env.message,
    org: {
      id: env.org.id, name: env.org.name, brandColor: env.org.brandColor, fromEmail: env.org.fromEmail,
      verifiedDomain: issuerFrom(env.org),
      logoUrl: issuerLogoUrl(env.org),
    },
  };
  const signing = env.signers.filter((s) => isSigningRole(s.role));
  const pending = signing.filter((s) => s.status !== "signed" && s.status !== "declined");
  if (!pending.length) return; 
  const currentOrder = Math.min(...pending.map((s) => s.order));
  if (signing.some((s) => s.order < currentOrder && s.status !== "signed" && s.status !== "declined")) return;
  const toInvite = signing.filter((s) => s.order === currentOrder && !s.invitedAt);
  for (const s of toInvite) {
    await inviteSigner(forInvite, s as SignerRow, true);
  }
}
