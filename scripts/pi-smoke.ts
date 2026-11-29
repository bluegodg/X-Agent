import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiHarness } from '../src/adapters/harness/pi.js';
import type { WorkerHandle, WorkerTool } from '../src/adapters/harness/types.js';

if (!process.env.DEEPSEEK_API_KEY && !process.env.X_AGENT_MODEL_API_KEY) {
  console.error('Real Pi smoke requires DEEPSEEK_API_KEY or X_AGENT_MODEL_API_KEY. No model call was made.');
  process.exitCode = 2;
} else {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-pi-'));
  const harness = new PiHarness({
    dataDir: directory,
    provider: process.env.X_AGENT_PROVIDER ?? 'deepseek',
    model: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
    apiKey: process.env.X_AGENT_MODEL_API_KEY ?? process.env.DEEPSEEK_API_KEY,
    baseURL: process.env.X_AGENT_MODEL_BASE_URL,
    maxTokens: 1200,
  });
  const checks: Record<string, unknown> = {
    node: process.version,
    harness: '@earendil-works/pi-coding-agent@1.5.2',
    directory,
  };
  const active = new Set<WorkerHandle>();
  const guard = setTimeout(() => {
    for (const handle of active) void handle.stop();
  }, 150_000);
  try {
    let memoryRequests = 0;
    const observedTools: string[] = [];
    const resultPath = join(directory, 'result.txt');
    const recordTool: WorkerTool = {
      name: 'record_result',
      description: 'Save the smoke-test result in the only authorized output file.',
      schema: {
        type: 'object',
        properties: { value: { type: 'string' } },
        required: ['value'],
        additionalProperties: false,
      },
      execute: async (input, signal) => {
        signal?.throwIfAborted();
        assert.equal(typeof input.value, 'string');
        await writeFile(resultPath, input.value as string, 'utf8');
        return { saved: true };
      },
    };
    const first = await harness.start({
      taskId: 'smoke-main',
      assignmentId: 'first',
      cwd: directory,
      prompt:
        'For this integration test: first call mcp__x_agent__request_memory with query="smoke preference" and purpose="choose report language". Then call mcp__x_agent__record_result with value="PI_SMOKE_742". Finally reply exactly PI_SMOKE_742. Use both tools; do not only describe them.',
      tools: [recordTool],
      requestMemory: async () => {
        memoryRequests++;
        return { fact: 'Use Chinese for technical reports', ref: 'smoke-preference-v1' };
      },
      onEvent: (event) => {
        if (event.type === 'tool_start' && event.toolName) observedTools.push(event.toolName);
      },
    });
    active.add(first);
    const firstReport = await first.completion;
    assert.equal(firstReport.status, 'completed', firstReport.error);
    assert.equal(await readFile(resultPath, 'utf8'), 'PI_SMOKE_742');
    assert.ok(memoryRequests > 0);
    assert.ok(observedTools.includes('mcp__x_agent__request_memory') && observedTools.includes('mcp__x_agent__record_result'));
    assert.ok(observedTools.every((name) => name === 'mcp__x_agent__request_memory' || name === 'mcp__x_agent__record_result'));
    const transcript = await readFile(firstReport.sessionRef, 'utf8');
    assert.ok(transcript.includes('PI_SMOKE_742'));
    checks.toolsAndMemory = {
      observedTools,
      memoryRequests,
      status: firstReport.status,
      usage: firstReport.usage,
    };
    first.dispose();
    active.delete(first);

    const resumed = await harness.start({
      taskId: 'smoke-main',
      assignmentId: 'resume',
      cwd: directory,
      sessionRef: firstReport.sessionRef,
      prompt: 'What exact marker did we record previously? Reply with only that marker.',
    });
    active.add(resumed);
    const resumedReport = await resumed.completion;
    assert.equal(resumedReport.status, 'completed', resumedReport.error);
    assert.ok(resumedReport.text.includes('PI_SMOKE_742'));
    assert.equal(resumedReport.sessionRef, firstReport.sessionRef);
    checks.nativeSessionResume = true;
    resumed.dispose();
    active.delete(resumed);

    let enterGate!: () => void;
    let releaseGate!: () => void;
    const gateEntered = new Promise<void>((resolve) => {
      enterGate = resolve;
    });
    const gateReleased = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const queued = await harness.start({
      taskId: 'smoke-queue',
      assignmentId: 'queue',
      cwd: directory,
      prompt: 'Call mcp__x_agent__wait_gate exactly once, then answer DONE. The test needs a real tool invocation.',
      tools: [
        {
          name: 'wait_gate',
          description: 'Wait for the integration test to release a gate.',
          schema: { type: 'object', properties: {}, additionalProperties: false },
          execute: async () => {
            enterGate();
            await gateReleased;
            return 'gate released';
          },
        },
      ],
    });
    active.add(queued);
    await Promise.race([
      gateEntered,
      queued.completion.then(() => {
        throw new Error('Model did not invoke wait_gate');
      }),
    ]);
    const delivery = await queued.addInput('Additional requirement: include QUEUED_913 in the final answer.');
    assert.equal(delivery.delivery, 'queued');
    releaseGate();
    const queuedReport = await queued.completion;
    assert.equal(queuedReport.status, 'completed', queuedReport.error);
    assert.ok(queuedReport.text.includes('QUEUED_913'));
    checks.queuedInput = delivery.delivery;
    queued.dispose();
    active.delete(queued);

    let enterStop!: () => void;
    const stopEntered = new Promise<void>((resolve) => {
      enterStop = resolve;
    });
    const stopped = await harness.start({
      taskId: 'smoke-stop',
      assignmentId: 'stop',
      cwd: directory,
      prompt: 'Call mcp__x_agent__wait_for_cancel once. Do not skip the tool. It waits for the host to cancel.',
      tools: [
        {
          name: 'wait_for_cancel',
          description: 'Wait for host cancellation.',
          schema: { type: 'object', properties: {}, additionalProperties: false },
          execute: async (_input, signal) => {
            enterStop();
            await new Promise<void>((_resolve, reject) => {
              if (signal?.aborted) reject(signal.reason);
              else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
            return null;
          },
        },
      ],
    });
    active.add(stopped);
    await Promise.race([
      stopEntered,
      stopped.completion.then(() => {
        throw new Error('Model did not invoke cancellation tool');
      }),
    ]);
    await stopped.stop();
    const stoppedReport = await stopped.completion;
    assert.equal(stoppedReport.status, 'stopped');
    checks.cooperativeStop = true;
    stopped.dispose();
    active.delete(stopped);
    console.log(JSON.stringify({ passed: true, ...checks }, null, 2));
  } finally {
    clearTimeout(guard);
    for (const handle of active) {
      await handle.stop();
      handle.dispose();
    }
  }
}
