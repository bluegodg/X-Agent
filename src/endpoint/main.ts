import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { executeFileAction } from '../connectors/files.js';
import type { DeviceAction, DeviceReceipt } from './index.js';

interface JournalEntry {
  actionId: string;
  bootId: string;
  state: 'running' | 'finished';
  receipt?: DeviceReceipt;
}

export interface EndpointRunnerOptions {
  hostUrl: string;
  deviceId: string;
  token: string;
  root: string;
  writeRoot?: string;
  stateDirectory?: string;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

/** A device only executes actions and reports facts; it never changes cloud Task state. */
export async function runEndpoint(options: EndpointRunnerOptions): Promise<void> {
  const root = await realpath(options.root);
  const writeRoot = await realpath(options.writeRoot ?? options.root);
  const stateDirectory = options.stateDirectory ?? path.join(root, '.x-agent-endpoint');
  await mkdir(stateDirectory, { recursive: true });
  const journalPath = path.join(stateDirectory, 'journal.json');
  let journal: Record<string, JournalEntry> = {};
  try {
    journal = JSON.parse(await readFile(journalPath, 'utf8')) as Record<string, JournalEntry>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new Error('Endpoint journal unreadable; refusing to replay actions');
  }
  const bootId = randomUUID();
  const persist = async (): Promise<void> => {
    const temporary = `${journalPath}.tmp`;
    await writeFile(temporary, JSON.stringify(journal), { mode: 0o600 });
    await rename(temporary, journalPath);
  };
  for (const entry of Object.values(journal)) {
    if (entry.state === 'running') {
      entry.state = 'finished';
      entry.receipt = {
        actionId: entry.actionId,
        bootId: entry.bootId,
        status: 'uncertain',
        error: 'Device restarted during execution; manual reconciliation required',
      };
    }
  }
  await persist();
  const request = async <T>(route: string, body: unknown): Promise<T> => {
    const response = await fetch(
      `${options.hostUrl.replace(/\/$/, '')}/v1/devices/${encodeURIComponent(options.deviceId)}/${route}`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10_000),
        redirect: 'error',
      },
    );
    if (!response.ok) throw new Error(`Endpoint request failed: HTTP ${response.status}`);
    return (await response.json()) as T;
  };
  while (!options.signal?.aborted) {
    try {
      const receipts = Object.values(journal).flatMap((entry) => (entry.receipt ? [entry.receipt] : []));
      await request('heartbeat', {
        bootId,
        capabilities: ['read_file', 'write_file', 'list_files'],
        receipts,
      });
      // Successful heartbeat confirms durable receipt intake; bounded journal prevents endless growth.
      for (const receipt of receipts) delete journal[receipt.actionId];
      await persist();
      const polled = await request<DeviceAction[] | { actions: DeviceAction[] }>('poll', {});
      const actions = Array.isArray(polled) ? polled : polled.actions;
      for (const action of actions) {
        if (options.signal?.aborted) break;
        if (journal[action.id]) continue;
        journal[action.id] = { actionId: action.id, bootId, state: 'running' };
        await persist();
        let receipt: DeviceReceipt;
        try {
          const result = await executeFileAction(action, { readRoots: [root], writeRoots: [writeRoot] });
          receipt = { actionId: action.id, bootId, status: 'succeeded', result };
        } catch {
          receipt = {
            actionId: action.id,
            bootId,
            status: 'failed',
            error: 'Local action failed or was denied by device capability policy',
          };
        }
        journal[action.id] = { actionId: action.id, bootId, state: 'finished', receipt };
        await persist();
        await request('ack', receipt);
        delete journal[action.id];
        await persist();
      }
    } catch {
      // Credentials and response bodies are deliberately excluded from output.
      console.error('Endpoint connection or action delivery unavailable; pending receipts retained.');
    }
    if (options.signal?.aborted) break;
    await new Promise<void>((resolve) => {
      const finish = (): void => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, options.pollIntervalMs ?? 1_000);
      options.signal?.addEventListener('abort', finish, { once: true });
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const hostUrl = process.env.X_AGENT_HOST_URL;
  const deviceId = process.env.X_AGENT_DEVICE_ID;
  const token = process.env.X_AGENT_DEVICE_TOKEN;
  const root = process.env.X_AGENT_DEVICE_ROOT;
  if (!hostUrl || !deviceId || !token || !root) {
    console.error('Required: X_AGENT_HOST_URL, X_AGENT_DEVICE_ID, X_AGENT_DEVICE_TOKEN, X_AGENT_DEVICE_ROOT');
    process.exitCode = 1;
  } else {
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort());
    process.once('SIGTERM', () => controller.abort());
    void runEndpoint({
      hostUrl,
      deviceId,
      token,
      root,
      ...(process.env.X_AGENT_DEVICE_WRITE_ROOT ? { writeRoot: process.env.X_AGENT_DEVICE_WRITE_ROOT } : {}),
      ...(process.env.X_AGENT_ENDPOINT_STATE_DIR
        ? { stateDirectory: process.env.X_AGENT_ENDPOINT_STATE_DIR }
        : {}),
      signal: controller.signal,
    }).catch(() => {
      console.error('Endpoint startup failed; verify paths and journal.');
      process.exitCode = 1;
    });
  }
}
