const stagesWithCalls = new WeakSet<AbortSignal>();

export function stageMadeSignerCalls(stageSignal: AbortSignal): boolean {
  return stagesWithCalls.has(stageSignal);
}

export function signerCallSignal(stageSignal?: AbortSignal): AbortSignal {
  if (stageSignal) stagesWithCalls.add(stageSignal);
  const deadline = AbortSignal.timeout(15_000);
  return stageSignal ? AbortSignal.any([stageSignal, deadline]) : deadline;
}

export async function rotatingBatch<Row>(
  count: () => Promise<number>,
  read: (skip: number, take: number) => Promise<Row[]>,
  limit: number,
  signal?: AbortSignal,
): Promise<Row[]> {
  if (limit <= 0 || signal?.aborted) return [];
  const total = await count();
  if (!total || signal?.aborted) return [];
  const offset = Math.floor(Math.random() * total);
  const batch = await read(offset, limit);
  const remaining = Math.min(offset, limit - batch.length);
  if (!remaining || signal?.aborted) return batch;
  const key = (row: Row) => (row as { id?: unknown })?.id ?? row;
  const seen = new Set(batch.map(key));
  return batch.concat((await read(0, remaining)).filter(row => !seen.has(key(row))));
}
