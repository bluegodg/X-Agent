import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHost } from '../src/host/server.js';
import { loadConfig } from '../src/config.js';
import { runEndpoint } from '../src/endpoint/main.js';
import type {
  HarnessAdapter,
  WorkerHandle,
  WorkerReport,
  WorkerStart,
} from '../src/adapters/harness/types.js';

type Host = Awaited<ReturnType<typeof createHost>>;
const hosts: Host[] = [];
const directories: string[] = [];
const runners: { controller: AbortController; running: Promise<void> }[] = [];
afterEach(async () => {
  for (const item of runners.splice(0)) {
    item.controller.abort();
    await item.running;
  }
  for (const item of hosts.splice(0)) await item.server.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

class RemoteReadHarness implements HarnessAdapter {
  readonly kind = 'remote-read-test';
  readonly capabilities = { stop: true, tools: true };
  readonly starts: WorkerStart[] = [];
  async start(input: WorkerStart): Promise<WorkerHandle> {
    this.starts.push(input);
    const sessionRef = `remote-test:${input.taskId}`;
    const controller = new AbortController();
    const completion: Promise<WorkerReport> = (async () => {
      try {
        const remote = (await input
          .tools!.find((tool) => tool.name === 'device_read_file')!
          .execute({ path: 'finance.md' }, controller.signal)) as { content: string };
        await input
          .tools!.find((tool) => tool.name === 'write_artifact')!
          .execute({
            path: `${input.assignmentId}.md`,
            text: `Summary based on personal device: ${remote.content}`,
          });
        return {
          status: 'completed',
          text: 'Retrieved the personal-device file and saved the summary',
          sessionRef,
        };
      } catch (error) {
        return {
          status: controller.signal.aborted ? 'stopped' : 'failed',
          text: '',
          sessionRef,
          error: String(error),
        };
      }
    })();
    return {
      sessionRef,
      completion,
      addInput: async () => ({ delivery: 'queued' }),
      stop: async () => {
        controller.abort();
        await completion;
      },
      dispose() {},
    };
  }
}

describe('cloud Host and real endpoint continuation', () => {
  it('persists a Task while the device is offline, restores Host state, and continues the same Task after device login', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'x-agent-cloud-device-'));
    directories.push(root);
    const cloudInputs = path.join(root, 'cloud-inputs');
    const deviceRoot = path.join(root, 'device');
    await mkdir(cloudInputs);
    await mkdir(deviceRoot);
    await writeFile(path.join(deviceRoot, 'finance.md'), 'Personal machine finance evidence 42');
    const config = loadConfig({
      X_AGENT_ID: 'cloud-x1',
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: 'owner-device-test-123456',
      X_AGENT_DATA_DIR: path.join(root, 'cloud-state'),
      X_AGENT_READ_ROOT: cloudInputs,
      X_AGENT_WRITE_ROOT: path.join(root, 'cloud-output'),
    });
    const harness = new RemoteReadHarness();
    const options = {
      autoStart: false,
      harnesses: new Map<string, HarnessAdapter>([['pi', harness]]),
      decide: async () => ({
        action: 'new' as const,
        reason: 'Authorized device task',
        goal: 'Read finance.md from my laptop and summarize',
      }),
    };
    const original = await createHost(config, options);
    hosts.push(original);
    const registered = await original.server.inject({
      method: 'POST',
      url: '/v1/devices',
      headers: { authorization: `Bearer ${config.token}` },
      payload: { id: 'laptop', token: 'device-secret-123456789', capabilities: ['read_file'] },
    });
    expect(registered.statusCode).toBe(200);
    const submission = await original.server.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: { authorization: `Bearer ${config.token}` },
      payload: { text: 'Read the device file', sourceId: 'device-task', deviceId: 'laptop' },
    });
    const taskId = submission.json().task.id as string;
    await original.app.tick();
    await vi.waitFor(() => expect(original.app.task(taskId).status).toBe('waiting_device'));
    expect(harness.starts).toHaveLength(0);
    expect(original.app.runs(taskId)).toHaveLength(0);
    await original.server.close();
    hosts.splice(hosts.indexOf(original), 1);

    const restored = await createHost(config, options);
    hosts.push(restored);
    await restored.server.listen({ port: 0, host: '127.0.0.1' });
    const taskView = await restored.server.inject({
      method: 'GET',
      url: `/v1/tasks/${taskId}`,
      headers: { authorization: `Bearer ${config.token}` },
    });
    expect(taskView.json().task.id).toBe(taskId);
    expect(taskView.json().task.status).toBe('waiting_device');
    const address = restored.server.server.address();
    if (!address || typeof address === 'string') throw new Error('Missing cloud address');
    const controller = new AbortController();
    const running = runEndpoint({
      hostUrl: `http://127.0.0.1:${address.port}`,
      deviceId: 'laptop',
      token: 'device-secret-123456789',
      root: deviceRoot,
      stateDirectory: path.join(root, 'device-journal'),
      pollIntervalMs: 10,
      signal: controller.signal,
    });
    runners.push({ controller, running });
    restored.app.start();
    await vi.waitFor(() => expect(restored.app.task(taskId).status).toBe('completed'), {
      timeout: 7_000,
      interval: 20,
    });
    expect(restored.app.tasks()).toHaveLength(1);
    expect(restored.app.runs(taskId)).toHaveLength(1);
    expect(restored.endpoint.listActions()).toHaveLength(1);
    expect(restored.endpoint.listActions()[0]).toMatchObject({ taskId, state: 'succeeded' });
    const artifact = restored.app.artifacts(taskId)[0]!;
    expect(await readFile(artifact.path, 'utf8')).toContain('Personal machine finance evidence 42');
    // Owner can use a separate authenticated client without changing execution identity.
    const secondClient = await fetch(`http://127.0.0.1:${address.port}/v1/tasks/${taskId}`, {
      headers: { authorization: `Bearer ${config.token}` },
    });
    expect(((await secondClient.json()) as { task: { id: string } }).task.id).toBe(taskId);
    // A later request is a new observation, not a replay of an already consumed read result.
    await writeFile(path.join(deviceRoot, 'finance.md'), 'Updated personal machine finance evidence 99');
    await restored.app.addInput(taskId, '重新读取最新的 finance.md', 'refresh-finance');
    await vi.waitFor(
      () => {
        expect(restored.app.runs(taskId)).toHaveLength(2);
        expect(restored.app.task(taskId).status).toBe('completed');
      },
      { timeout: 7_000, interval: 20 },
    );
    const latest = restored.app.artifacts(taskId).at(-1)!;
    expect(await readFile(latest.path, 'utf8')).toContain('Updated personal machine finance evidence 99');
    expect(restored.endpoint.listActions()).toHaveLength(2);
  });
});
