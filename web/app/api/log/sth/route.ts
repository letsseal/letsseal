import { NextRequest, NextResponse } from "next/server";
import { getSignedTreeHead } from "@/lib/translog";
import { withCors, preflight } from "@/lib/cors";
import { rateLimitedAsync } from "@/lib/ratelimit";
import { clientIp } from "@/lib/ip";

export function OPTIONS() { return preflight(); }

export async function GET(req: NextRequest) {
  if (await rateLimitedAsync(`log:sth:${clientIp(req)}`, 120, 60_000)) {
    return withCors(NextResponse.json(
      { error: "too many signed tree head requests" },
      { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": "60" } },
    ));
  }
  try {
    const sth = await getSignedTreeHead();
    return withCors(NextResponse.json(sth, { headers: { "Cache-Control": "public, max-age=10" } }));
  } catch (e) {
    return withCors(NextResponse.json({ error: `sth failed: ${e instanceof Error ? e.message : e}` }, { status: 502 }));
  }
}
