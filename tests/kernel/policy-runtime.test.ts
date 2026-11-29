import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { PiWorkerGateway } from '../../src/runtime/adapters/execution/pi-gateway.js';
import type { WorkerBridge, AssignmentExecutionSpec } from '../../src/kernel/execution/contracts.js';
import type { WorkerReport, WorkerStart } from '../../src/adapters/harness/types.js';
import { createReadTool } from '@earendil-works/pi-coding-agent';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

describe('live Worker read policy', () => {
  it('blocks the actual Pi controlled file tool before its filesystem call after the owner restricts a broad frozen grant', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-agent-live-policy-'));
    const inbox = join(root, 'inbox');
    await mkdir(inbox);
    await writeFile(join(inbox, 'source.txt'), 'Allowed source content');
    let bridge!: WorkerBridge;
    let spec!: AssignmentExecutionSpec;
    let native!: WorkerStart;
    let gateway!: PiWorkerGateway;
    const runtime = await createRuntime(
      runtimeConfig({
        X_AGENT_ID: 'policy-' + randomUUID(),
        X_AGENT_OWNER_ID: 'owner',
        X_AGENT_TOKEN: 'isolated-policy-owner-token',
        X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
        X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
        X_AGENT_READ_ROOT: inbox,
      }),
      {
        decision: { decide: async () => ({ action: 'new', reason: 'Owner request' }) },
        worker: (current) => {
          bridge = current;
          gateway = new PiWorkerGateway({
            nodeId: 'host',
            dataDir: join(root, 'worker'),
            resources: { input: inbox, artifacts: join(root, 'artifacts') },
            artifactRoot: join(root, 'worker-artifacts'),
            modelProfiles: { default: { provider: 'fixture', model: 'fixture' } },
            agentProfiles: { default: { id: 'default', revision: '1' } },
            bridge,
            harnessFactory: () => ({
              start: async (input) => {
                native = input;
                let finish!: (report: WorkerReport) => void;
                const completion = new Promise<WorkerReport>((resolve) => {
                  finish = resolve;
                });
                return {
                  sessionRef: 'fixture-session',
                  completion,
                  addInput: async () => ({ delivery: 'accepted' as const }),
                  stop: async () => {
                    finish({ status: 'stopped', text: 'Stopped fixture', sessionRef: 'fixture-session' });
                  },
                  dispose: () => {},
                };
              },
            }),
          });
          const original = gateway.start.bind(gateway);
          gateway.start = async (input) => {
            spec = input;
            return original(input);
          };
          return gateway;
        },
      },
    );
    cleanups.push(
      () => runtime.api.close(),
      () => gateway.close(),
    );
    runtime.api.createTask({ sourceId: 'live-policy-task', text: 'Read source.txt' });
    for (let i = 0; i < 100 && !native; i++) {
      await runtime.api.tick();
      await new Promise((done) => setTimeout(done, 10));
    }
    expect(native, JSON.stringify(runtime.services.tasks.list())).toBeDefined();
    expect(native.tools?.map((tool) => tool.name)).toContain('get_resource');
    for (let i = 0; i < 100 && !(await bridge.checkActive!(spec)); i++) {
      await runtime.api.tick();
      await new Promise((done) => setTimeout(done, 10));
    }
    expect(
      await bridge.checkActive!(spec),
      JSON.stringify({
        tasks: runtime.services.tasks.list(),
        runs: runtime.services.execution.listExecutions(),
      }),
    ).toBe(true);
    const originalRead = createReadTool(inbox);
    const nativeRead = vi.fn((id: string) => originalRead.execute(id, { path: 'source.txt' }, undefined));
    const read = async (id: string) => {
      const call = { toolCallId: id, toolName: 'read', input: { path: join(inbox, 'source.txt') } };
      await native.beforeToolCall!(call);
      const result = await nativeRead(id);
      await native.afterToolCall!({ ...call, content: result.content, isError: false });
      return result;
    };
    expect(JSON.stringify(await read('native-read-allowed'))).toContain('Allowed source content');
    expect(nativeRead).toHaveBeenCalledOnce();
    nativeRead.mockClear();
    runtime.api.setPolicy({
      id: 'restricted-subtree',
      principalId: 'owner',
      action: 'read_context',
      effect: 'deny',
      resourcePrefix: 'files:inbox/private',
    });
    expect(await bridge.checkActive!(spec)).toBe(false);
    await expect(read('native-read-denied')).rejects.toThrow('authorization');
    expect(nativeRead).not.toHaveBeenCalled();
    runtime.api.setPolicy({
      id: 'restricted-subtree',
      principalId: 'owner',
      action: 'read_context',
      effect: 'ask',
      resourcePrefix: 'files:inbox/private',
    });
    expect(await bridge.checkActive!(spec)).toBe(false);
    runtime.api.setPolicy({
      id: 'restricted-subtree',
      principalId: 'owner',
      action: 'read_context',
      effect: 'deny',
      resourcePrefix: 'files:inbox/private',
      expiresAt: '2020-01-01T00:00:00Z',
    });
    expect(await bridge.checkActive!(spec)).toBe(true);
  });
});
