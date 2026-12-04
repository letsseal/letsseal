import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { releaseTrustMetadataPins } from "@/lib/trust-metadata-pins";
import { verifyTrustMetadata } from "@/lib/trust-metadata.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CACHE_TTL_MS = 5_000;
let cached: { path: string; packet: Uint8Array<ArrayBuffer>; validUntil: number } | undefined;

function packetResponse(packet: Uint8Array<ArrayBuffer>) {
  return new Response(packet, {
    headers: { "Cache-Control": "no-store", "Content-Type": "application/json" },
  });
}

export async function GET() {
  const headers = { "Cache-Control": "no-store" };
  const pins = releaseTrustMetadataPins();
  const path = process.env.LETSSEAL_TRUST_METADATA_FILE;
  if (pins && path) {
    const now = Date.now();
    if (cached?.path === path && now < cached.validUntil) return packetResponse(cached.packet);

    try {
      const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        const limit = 1024 * 1024;
        if (!stat.isFile() || stat.size > limit) throw new Error("invalid metadata file");
        const bytes = Buffer.alloc(limit + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        const packet = bytes.subarray(0, length);
        const { policy } = verifyTrustMetadata(packet, pins, null);
        cached = {
          path,
          packet: new Uint8Array(packet),
          validUntil: Math.min(now + CACHE_TTL_MS, policy.expires * 1000),
        };
        return packetResponse(cached.packet);
      } finally {
        await file.close();
      }
    } catch {
    }
  }
  return Response.json({ error: "signed trust metadata unavailable" }, { status: 503, headers });
}
