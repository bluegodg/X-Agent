import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const identityKey = Symbol.for('x-agent.process-instance');
const processGlobals = globalThis as unknown as Record<symbol, string>;
const processInstance = (processGlobals[identityKey] ??= randomUUID());

/** One local active Host per data directory. Deployment also requires one replica. */
export async function acquireHostLease(directory: string): Promise<() => Promise<void>> {
  await mkdir(directory, { recursive: true });
  const path = join(directory, 'host.lock');
  const nonce = randomUUID();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = await open(path, 'wx', 0o600);
      await fd.writeFile(
        JSON.stringify({ kind: 'x-agent-process-lease', pid: process.pid, nonce, processInstance }),
      );
      await fd.close();
      return async () => {
        const current = JSON.parse(await readFile(path, 'utf8'));
        if (current.nonce === nonce) await unlink(path);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const prior = JSON.parse(await readFile(path, 'utf8')) as { pid: number; processInstance?: string };
      let alive = true;
      // Container restarts commonly reuse the same PID; a distinct process instance is a stale lease.
      if (prior.pid === process.pid && prior.processInstance && prior.processInstance !== processInstance) {
        await unlink(path);
        continue;
      }
      try {
        process.kill(prior.pid, 0);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
      }
      if (alive) throw new Error('Another Host already owns this data directory');
      await unlink(path);
    }
  }
  throw new Error('Could not acquire Host lease');
}
