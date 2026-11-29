/** Sparse facts observed through the native Harness. Each callback may update a different field. */
export interface WorkerSessionStatus {
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  context?: { usedTokens?: number; windowTokens?: number; usedPercent?: number; basis?: 'estimate' | 'last_request' };
  mcpServers?: Array<{ name: string; status: string }>;
  rateLimits?: {
    scope: 'account' | 'session';
    limitId?: string;
    windows: Array<{ windowMinutes: number; usedPercent?: number; resetsAt?: string; status?: string }>;
  };
}

/** The execution node sends cumulative snapshots for one Assignment; retries can arrive out of order. */
export interface WorkerSessionSnapshot {
  revision: number;
  values: WorkerSessionStatus;
  sampledAt: Partial<Record<keyof WorkerSessionStatus, string>>;
}

export function sampleWorkerSession(previous: WorkerSessionSnapshot | undefined, patch: WorkerSessionStatus, at: string): WorkerSessionSnapshot {
  const sampledAt = { ...previous?.sampledAt };
  const values = { ...previous?.values };
  function apply<Key extends keyof WorkerSessionStatus>(key: Key) {
    if (patch[key] === undefined) return;
    values[key] = patch[key];
    sampledAt[key] = at;
  }
  for (const key of Object.keys(patch) as (keyof WorkerSessionStatus)[]) apply(key);
  return { revision: (previous?.revision ?? 0) + 1, values, sampledAt };
}

export function latestWorkerSession(previous?: WorkerSessionSnapshot, incoming?: WorkerSessionSnapshot) {
  return incoming && (!previous || incoming.revision > previous.revision) ? incoming : previous;
}
