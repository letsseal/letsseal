import { NextRequest, NextResponse } from "next/server";
import { upgradePendingAnchors, reanchorOrphans } from "@/lib/anchors";
import { anchorTreeHeads } from "@/lib/translog";
import { ctEqual } from "@/lib/ct";
import { stageMadeSignerCalls } from "@/lib/anchor-sweep";

export async function POST(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  const auth = req.headers.get("authorization");
  if (!secret || !ctEqual(auth, `Bearer ${secret}`)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  let stage = "orphan stamping";
  let budgetExhausted = 0;
  let clearBudget: (() => void) | undefined;
  const stages: { signal: AbortSignal; exhausted: boolean }[] = [];
  const stageSignal = (name: string) => {
    clearBudget?.();
    stage = name;
    const signal = AbortSignal.timeout(55_000);
    const entry = { signal, exhausted: false };
    stages.push(entry);
    const onAbort = () => {
      budgetExhausted++;
      entry.exhausted = true;
      console.warn(`Anchor sweep budget exhausted during ${name}`);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    clearBudget = () => signal.removeEventListener("abort", onAbort);
    return signal;
  };

  try {
    const reanchored = await reanchorOrphans(25, stageSignal("orphan stamping"));
    const upgraded = await upgradePendingAnchors(50, stageSignal);
    let log: Awaited<ReturnType<typeof anchorTreeHeads>> | null = null;
    try {
      log = await anchorTreeHeads(stageSignal("tree head anchoring"));
    } catch {
      console.warn("Anchor sweep could not complete tree head anchoring");
    }
    clearBudget?.();
    const worked = stages.filter(s => stageMadeSignerCalls(s.signal));
    const stagesWithWork = worked.length;
    const exhaustedWithWork = worked.filter(s => s.exhausted).length;
    return NextResponse.json({ ok: true, reanchored, upgraded, log, budgetExhausted, stagesWithWork, exhaustedWithWork });
  } catch {
    console.error(`Anchor sweep failed during ${stage}`);
    return NextResponse.json({ ok: false }, { status: 500 });
  } finally {
    clearBudget?.();
  }
}
