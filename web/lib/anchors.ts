import { rotatingBatch, signerCallSignal } from "./anchor-sweep";
import { db } from "./db";
import { upgradeAnchor, anchorHash } from "./signing";
import { saveFile } from "./storage";
import { appendAudit } from "./audit";

export async function reanchorOrphans(limit = 25, signal?: AbortSignal): Promise<{ found: number; anchored: number }> {
  const orphansWhere = { anchorState: "none" };
  const orphans = await rotatingBatch(
    () => db.sealedDocument.count({ where: orphansWhere }),
    (skip, take) => db.sealedDocument.findMany({
      where: orphansWhere, skip, take, orderBy: [{ sealedAt: "asc" }, { id: "asc" }],
    }),
    limit, signal,
  );

  let anchored = 0;
  for (const rec of orphans) {
    if (signal?.aborted) break;
    try {
      const res = await anchorHash(rec.sha256, signerCallSignal(signal));
      await db.sealedDocument.update({
        where: { id: rec.id },
        data: { otsProof: res.ots_b64, anchorState: res.status.state }, 
      });
      anchored++;
      if (rec.envelopeId) {
        await saveFile(`envelopes/${rec.envelopeId}/sealed.pdf.ots`, Buffer.from(res.ots_b64, "base64")).catch(() => {});
        await appendAudit(rec.envelopeId, "system", "anchored", { details: `OpenTimestamps ${res.status.state} (re-anchored)` });
      }
    } catch {
    }
  }
  return { found: orphans.length, anchored };
}

export async function upgradePendingAnchors(limit = 50, stageSignal?: (stage: string) => AbortSignal): Promise<{ checked: number; confirmed: number }> {
  let checked = 0;
  let confirmed = 0;

  const docsSignal = stageSignal?.("document upgrades");
  const docsWhere = { anchorState: "pending", otsProof: { not: null } };
  const docs = await rotatingBatch(
    () => db.sealedDocument.count({ where: docsWhere }),
    (skip, take) => db.sealedDocument.findMany({
      where: docsWhere, skip, take, orderBy: [{ sealedAt: "asc" }, { id: "asc" }],
    }),
    limit, docsSignal,
  );
  for (const rec of docs) {
    if (docsSignal?.aborted) break;
    checked++;
    try {
      const up = await upgradeAnchor(rec.otsProof!, signerCallSignal(docsSignal));
      if (up.status.state === "confirmed") {
        await db.sealedDocument.update({
          where: { id: rec.id },
          data: { anchorState: "confirmed", btcBlock: up.status.bitcoin_block ?? null, otsProof: up.ots_b64 },
        });
        confirmed++;
        if (rec.envelopeId) {
          await appendAudit(rec.envelopeId, "system", "anchor_confirmed", {
            details: `Bitcoin block ${up.status.bitcoin_block}`,
          });
        }
      }
    } catch {
    }
  }

  const anchorsSignal = stageSignal?.("standalone upgrades");
  const anchorsWhere = { anchorState: "pending", otsProof: { not: null } };
  const anchors = await rotatingBatch(
    () => db.anchor.count({ where: anchorsWhere }),
    (skip, take) => db.anchor.findMany({
      where: anchorsWhere, skip, take, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    limit, anchorsSignal,
  );
  for (const rec of anchors) {
    if (anchorsSignal?.aborted) break;
    checked++;
    try {
      const up = await upgradeAnchor(rec.otsProof!, signerCallSignal(anchorsSignal));
      if (up.status.state === "confirmed") {
        await db.anchor.update({
          where: { id: rec.id },
          data: { anchorState: "confirmed", btcBlock: up.status.bitcoin_block ?? null, otsProof: up.ots_b64 },
        });
        confirmed++;
      }
    } catch {
    }
  }

  return { checked, confirmed };
}
