import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { acquireHostLease } from '../host/lease.js';

/** Shared between process entrypoints, independent of either business database. */
export function acquireActivation(root: string, agentId: string): Promise<() => Promise<void>> {
  const key = createHash('sha256').update(agentId).digest('hex');
  return acquireHostLease(join(resolve(root), key));
}
export function assertLegacySandbox(env: NodeJS.ProcessEnv): void {
  if (env.X_AGENT_LEGACY_SANDBOX !== '1')
    throw new Error(
      'Legacy runtime is read-only reference. Use dev:legacy for an isolated synthetic sandbox; old history is not replayed.',
    );
  const directory = resolve(env.X_AGENT_DATA_DIR ?? '');
  if (!directory.includes('legacy-sandbox'))
    throw new Error('Legacy runtime requires a separate legacy-sandbox directory');
}
