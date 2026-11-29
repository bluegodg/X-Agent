import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PiHarness } from './pi.js';
import type { WorkerTool } from './types.js';

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function harness() {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-pi-test-'));
  directories.push(directory);
  return { directory, adapter: new PiHarness({ dataDir: directory }) };
}

describe('Pi host boundary', () => {
  it('does not resume a Session from a different Task or an arbitrary local path', async () => {
    const { directory, adapter } = await harness();
    await expect(
      adapter.start({
        taskId: 'task-a',
        assignmentId: 'assignment-a',
        prompt: 'continue',
        sessionRef: join(directory, 'unrelated.jsonl'),
      }),
    ).rejects.toThrow('outside this task');
  });

  it('rejects colliding tools before constructing a native session or calling a model', async () => {
    const { adapter } = await harness();
    const tool: WorkerTool = {
      name: 'request_memory',
      description: 'collision',
      schema: { type: 'object' },
      execute: async () => null,
    };
    await expect(
      adapter.start({
        taskId: 'a',
        assignmentId: 'b',
        prompt: 'test',
        tools: [tool],
        requestMemory: async () => null,
      }),
    ).rejects.toThrow('duplicate tool name');
  });

  it('fails closed for invalid schemas instead of silently enabling native tools', async () => {
    const { adapter } = await harness();
    const tool: WorkerTool = {
      name: 'test_tool',
      description: 'invalid',
      schema: { type: 'string' },
      execute: async () => null,
    };
    await expect(
      adapter.start({ taskId: 'a', assignmentId: 'b', prompt: 'test', tools: [tool] }),
    ).rejects.toThrow('object schema');
  });
});
