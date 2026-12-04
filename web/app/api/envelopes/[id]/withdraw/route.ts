import { NextRequest, NextResponse } from "next/server";
import { apiUser, userOwnsEnvelope } from "@/lib/auth-helpers";
import { clientIp } from "@/lib/ip";
import { overContentLength } from "@/lib/limits";
import { RecipientAccessError, withdrawRecipientAccess } from "@/lib/recipient-access";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const userId = await apiUser();
  if (!userId) return NextResponse.json({ error: "Sign in required." }, { status: 401 });
  const { id } = await params;
  if (!(await userOwnsEnvelope(userId, id, "admin"))) {
    return NextResponse.json({ error: "Document unavailable." }, { status: 404 });
  }
  if (overContentLength(req, 1024)) return NextResponse.json({ error: "Request too large." }, { status: 413 });
  const body = await req.json().catch(() => null);
  if (body?.confirm !== true) return NextResponse.json({ error: "Confirm withdrawal to continue." }, { status: 400 });
  try {
    const envelope = await withdrawRecipientAccess(id, userId, {
      ip: clientIp(req), userAgent: req.headers.get("user-agent") ?? "",
    });
    return NextResponse.json({ ok: true, status: envelope.status, recipientAccessRevokedAt: envelope.recipientAccessRevokedAt });
  } catch (error) {
    if (error instanceof RecipientAccessError) return NextResponse.json({ error: error.message }, { status: error.status });
    throw error;
  }
}
