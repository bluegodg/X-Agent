import { mkdtemp, writeFile, readFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { acquireHostLease } from '../src/host/lease.js';

it('rejects a second active Host and recovers a stale same-PID container lease', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-lease-test-'));
  const release = await acquireHostLease(root);
  try {
    await expect(acquireHostLease(root)).rejects.toThrow('already owns');
  } finally {
    await release();
  }
  await writeFile(
    join(root, 'host.lock'),
    JSON.stringify({ pid: process.pid, processInstance: 'previous-process-instance', nonce: 'stale' }),
  );
  const releaseRecovered = await acquireHostLease(root);
  expect(JSON.parse(await readFile(join(root, 'host.lock'), 'utf8')).processInstance).not.toBe(
    'previous-process-instance',
  );
  await releaseRecovered();
  await rmdir(root);
});
