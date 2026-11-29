import { randomUUID } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PiHarness } from '../../src/adapters/harness/pi.js';
import type { WorkerHandle, WorkerReport, WorkerStart } from '../../src/adapters/harness/types.js';
import {
  PiPersistentCoordinatorDriver,
  type PersistentCoordinatorTurn,
} from '../../src/runtime/adapters/persistent-coordinator-model.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});
const gate = <T = void>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Coordinator fixture did not reach its boundary');
    await new Promise((done) => setTimeout(done, 5));
  }
}
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-persistent-coordinator-'));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  cleanup.push(async () => {
    const base = await realpath(tmpdir()),
      target = await realpath(root);
    const path = relative(base, target);
    if (
      !path ||
      isAbsolute(path) ||
      path.startsWith('..') ||
      !path.startsWith('x-agent-persistent-coordinator-')
    )
      throw new Error('Unsafe persistent coordinator fixture cleanup');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return {
    root,
    config: { dataDir: join(root, 'state'), readRoot: cwd, provider: 'deepseek', model: 'deepseek-flash' },
  };
}
function turn(overrides: Partial<PersistentCoordinatorTurn> = {}): PersistentCoordinatorTurn {
  return {
    sessionId: 'owner-and-private-audience',
    turnId: randomUUID(),
    systemPrompt: 'You are a readonly coordinator. Use only the tools provided for this turn.',
    prompt: { event: 'Test event' },
    tools: [],
    onSession: () => {},
    ...overrides,
  };
}
function answer(response: ServerResponse, text: string, tool?: string, promptTokens = 10) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(
    'data: ' +
      JSON.stringify({
        id: randomUUID(),
        object: 'chat.completion.chunk',
        choices: [
          {
            index: 0,
            delta: tool
              ? {
                  role: 'assistant',
                  reasoning_content: '',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'context-call',
                      type: 'function',
                      function: { name: tool, arguments: '{}' },
                    },
                  ],
                }
              : { role: 'assistant', content: text, reasoning_content: '' },
            finish_reason: null,
          },
        ],
      }) +
      '\n\n',
  );
  response.end(
    'data: ' +
      JSON.stringify({
        id: 'done',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 },
      }) +
      '\n\ndata: [DONE]\n\n',
  );
}
async function nativeFixture(handler: (body: any, response: ServerResponse, count: number) => void) {
  const f = await directory();
  const requests: any[] = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    requests.push(JSON.parse(text));
    handler(requests.at(-1), response, requests.length);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No local model provider address');
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const open = (timeoutMs?: number) => {
    const driver = new PiPersistentCoordinatorDriver(f.config, undefined, {
      timeoutMs,
      harnessFactory: (config) =>
        new PiHarness({
          ...config,
          apiKey: 'local-coordinator-only',
          baseURL: `http://127.0.0.1:${address.port}/v1`,
        }),
    });
    cleanup.push(() => driver.close());
    return driver;
  };
  return { ...f, requests, open };
}
async function fakeFixture() {
  const f = await directory();
  const ref = join(f.root, 'native.jsonl');
  await writeFile(ref, '{}\n');
  const completions: Array<ReturnType<typeof gate<WorkerReport>>> = [];
  const handles: WorkerHandle[] = [],
    starts: WorkerStart[] = [];
  const start = vi.fn(async (input: WorkerStart) => {
    starts.push(input);
    await input.onSessionReady?.(ref);
    await input.beforeModelRequest?.();
    const completion = gate<WorkerReport>();
    completions.push(completion);
    const handle: WorkerHandle = {
      sessionRef: ref,
      completion: completion.promise,
      addInput: async () => ({ delivery: 'queued' }),
      stop: vi.fn(async () => {
        completion.resolve({ status: 'stopped', text: '', sessionRef: ref });
      }),
      dispose: vi.fn(async () => {}),
    };
    handles.push(handle);
    return handle;
  });
  const open = (timeoutMs = 5000) => {
    const driver = new PiPersistentCoordinatorDriver(f.config, undefined, {
      timeoutMs,
      harnessFactory: () => ({ start }),
    });
    cleanup.push(() => driver.close());
    return driver;
  };
  return { ...f, ref, starts, start, handles, completions, open };
}

describe('persistent native coordinator driver', () => {
  it('persists binding before the actual SDK provider request, executes a tool loop, and reopens conversation after driver restart', async () => {
    const marker = 'FIRST_MARKER_' + randomUUID(),
      toolProof = 'READONLY_CONTEXT_' + randomUUID();
    let persisted = false;
    const f = await nativeFixture((body, response, count) => {
      expect(persisted).toBe(true);
      if (count === 1) return answer(response, '', 'lookup_context');
      if (count === 2) return answer(response, 'FIRST_TURN_DONE');
      expect(JSON.stringify(body.messages)).toContain(marker);
      expect(JSON.stringify(body.messages)).toContain(toolProof);
      answer(response, 'SECOND_TURN_FROM_HISTORY:' + marker);
    });
    const binding = gate(),
      entered = gate();
    let ref = '';
    const firstDriver = f.open();
    const first = firstDriver.run(
      turn({
        prompt: { event: 'first', marker },
        tools: [
          {
            name: 'lookup_context',
            description: 'Read only test context',
            schema: { type: 'object', properties: {}, additionalProperties: false },
            execute: async () => ({ proof: toolProof }),
          },
        ],
        onSession: async (value) => {
          ref = value;
          entered.resolve();
          await binding.promise;
          persisted = true;
        },
      }),
    );
    await entered.promise;
    expect(f.requests).toHaveLength(0);
    binding.resolve();
    const firstResult = await first;
    expect(firstResult.text).toBe('FIRST_TURN_DONE');
    expect(firstResult.sessionRef).toBe(ref);
    expect(firstResult.usage).toMatchObject({ modelResponses: 2 });
    await firstDriver.close();
    const secondDriver = f.open();
    const second = await secondDriver.run(
      turn({
        sessionRef: ref,
        prompt: { event: 'second', question: 'Recall the previous marker' },
        onSession: (value) => {
          expect(value).toBe(ref);
        },
      }),
    );
    expect(second.sessionRef).toBe(ref);
    expect(second.text).toBe('SECOND_TURN_FROM_HISTORY:' + marker);
    expect(second.usage).toMatchObject({ modelResponses: 1 });
    expect(f.requests).toHaveLength(3);
    const transcript = await readFile(ref, 'utf8');
    expect(transcript).toContain(marker);
    expect(transcript).toContain(toolProof);
    expect(transcript).toContain('Recall the previous marker');
  });

  it('does not make a provider request when durable binding fails', async () => {
    const f = await nativeFixture((_body, response) => answer(response, 'Must not execute'));
    const driver = f.open();
    await expect(
      driver.run(
        turn({
          onSession: () => {
            throw new Error('Binding transaction failed');
          },
        }),
      ),
    ).rejects.toThrow('Binding transaction failed');
    expect(f.requests).toHaveLength(0);
    await driver.close();
  });

  it('closes safely while binding is still being persisted and never starts its provider request', async () => {
    const f = await nativeFixture((_body, response) => answer(response, 'Must not execute'));
    const driver = f.open(),
      entered = gate(),
      binding = gate();
    const pending = driver.run(
      turn({
        onSession: async () => {
          entered.resolve();
          await binding.promise;
        },
      }),
    );
    const rejected = expect(pending).rejects.toThrow(/closed|stopped/);
    await entered.promise;
    const closing = driver.close();
    expect(f.requests).toHaveLength(0);
    binding.resolve();
    await closing;
    await rejected;
    expect(f.requests).toHaveLength(0);
  });

  it('checks application admission again before the next model request in a tool loop', async () => {
    const f = await nativeFixture((_body, response) => answer(response, '', 'read_current_context'));
    const driver = f.open();
    let revoked = false;
    await expect(
      driver.run(
        turn({
          tools: [
            {
              name: 'read_current_context',
              description: 'Read currently admitted context',
              schema: { type: 'object', properties: {}, additionalProperties: false },
              execute: async () => {
                revoked = true;
                return { text: 'Read completed before revocation' };
              },
            },
          ],
          beforeModelRequest: async () => {
            if (revoked) throw new Error('Coordinator context was revoked');
          },
        }),
      ),
    ).rejects.toThrow('Coordinator context was revoked');
    expect(f.requests).toHaveLength(1);
  });

  it('rejects concurrent same-scope and same-ref turns without releasing the first turn lock', async () => {
    const f = await fakeFixture(),
      driver = f.open();
    const first = driver.run(turn());
    await until(() => f.handles.length === 1);
    await expect(driver.run(turn())).rejects.toThrow('active turn');
    await expect(driver.run(turn({ sessionId: 'other-audience', sessionRef: f.ref }))).rejects.toThrow(
      'already in use',
    );
    await expect(driver.run(turn({ sessionId: 'third-audience', sessionRef: f.ref }))).rejects.toThrow(
      'already in use',
    );
    expect(f.start).toHaveBeenCalledTimes(1);
    f.completions[0]!.resolve({ status: 'completed', text: 'First', sessionRef: f.ref });
    expect((await first).text).toBe('First');
    const next = driver.run(turn({ sessionRef: f.ref }));
    await until(() => f.handles.length === 2);
    f.completions[1]!.resolve({ status: 'completed', text: 'Next', sessionRef: f.ref });
    expect((await next).text).toBe('Next');
    expect(f.handles.every((handle) => vi.mocked(handle.dispose).mock.calls.length > 0)).toBe(true);
  });

  it('closes an active native turn and rejects new turns after close', async () => {
    const f = await fakeFixture(),
      driver = f.open();
    const pending = driver.run(turn());
    const rejected = expect(pending).rejects.toThrow('driver closed');
    await until(() => f.handles.length === 1);
    await f.starts[0]!.onEvent?.({ type: 'status', nativeType: 'compaction_start' });
    await driver.close();
    await rejected;
    expect(f.handles[0]!.stop).toHaveBeenCalled();
    expect(f.handles[0]!.dispose).toHaveBeenCalled();
    await expect(driver.run(turn())).rejects.toThrow('driver is closed');
  });

  it('times out and releases the logical Session only after stopping and disposing its active handle', async () => {
    const f = await fakeFixture(),
      driver = f.open(200);
    await expect(driver.run(turn())).rejects.toThrow('execution time limit');
    expect(f.handles[0]!.stop).toHaveBeenCalled();
    expect(f.handles[0]!.dispose).toHaveBeenCalled();
    const next = driver.run(turn());
    await until(() => f.handles.length === 2);
    f.completions[1]!.resolve({ status: 'completed', text: 'Recovered', sessionRef: f.ref });
    expect((await next).text).toBe('Recovered');
  });

  it('lets a real Pi history compaction outlast the ordinary turn timeout and persist its checkpoint', async () => {
    let summaryRequests = 0;
    const f = await nativeFixture((body, response, count) => {
      if (count === 1) return answer(response, 'First answer');
      if (count === 2) return answer(response, 'Second answer', undefined, 999_999);
      if (!JSON.stringify(body.messages).includes('<conversation>')) return answer(response, 'After compaction');
      summaryRequests++;
      setTimeout(() => answer(response, 'Historical checkpoint'), 4400);
    });
    const first = await f.open().run(turn({ prompt: 'first ordinary turn' }));
    const second = await f.open(4000).run(turn({ sessionRef: first.sessionRef, prompt: 'long input '.repeat(20_000) }));
    expect(second.text).toBe('Second answer');
    expect(summaryRequests).toBe(1);
    const entries = (await readFile(first.sessionRef, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(entries).toContainEqual(expect.objectContaining({ type: 'compaction', summary: 'Historical checkpoint' }));
  }, 30_000);

  it.each(['model', 'compaction'] as const)('enforces the remaining %s budget across phase changes', async (expires) => {
    const f = await fakeFixture();
    const driver = f.open(120_000);
    const bound = gate();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const pending = driver.run(turn({ onSession: () => bound.resolve() }));
      const rejected = expect(pending).rejects.toThrow(expires === 'model' ? 'execution time limit' : 'compaction exceeded its 600000 ms');
      await bound.promise;
      await vi.advanceTimersByTimeAsync(100_000);
      const phase = (nativeType: string) => f.starts[0]!.onEvent!({ type: 'status', nativeType });
      await phase('compaction_start');
      await vi.advanceTimersByTimeAsync(500_000);
      await phase('compaction_start');
      await phase('compaction_end');
      await vi.advanceTimersByTimeAsync(15_000);
      expect(f.handles[0]!.stop).not.toHaveBeenCalled();
      if (expires === 'compaction') await phase('compaction_start');
      await vi.advanceTimersByTimeAsync(expires === 'compaction' ? 100_001 : 5_001);
      await rejected;
      expect(f.handles[0]!.stop).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('classifies a missing native file and never silently starts a new conversation', async () => {
    const f = await fakeFixture(),
      driver = f.open();
    await expect(driver.run(turn({ sessionRef: join(f.root, 'missing.jsonl') }))).rejects.toMatchObject({
      code: 'SESSION_UNAVAILABLE',
    });
    expect(f.start).not.toHaveBeenCalled();
  });

  it('releases Session ownership even when disposal fails instead of leaving close or the next turn stuck', async () => {
    const f = await fakeFixture(),
      driver = f.open();
    const first = driver.run(turn());
    const rejected = expect(first).rejects.toThrow('Native disposal failed');
    await until(() => f.handles.length === 1);
    vi.mocked(f.handles[0]!.dispose).mockRejectedValueOnce(new Error('Native disposal failed'));
    f.completions[0]!.resolve({ status: 'completed', text: 'A persisted result', sessionRef: f.ref });
    await rejected;
    const second = driver.run(turn({ sessionRef: f.ref }));
    await until(() => f.handles.length === 2);
    f.completions[1]!.resolve({ status: 'completed', text: 'Next turn', sessionRef: f.ref });
    expect((await second).text).toBe('Next turn');
    await driver.close();
  });

  it('rejects a reference belonging to another scope through the real native adapter', async () => {
    const f = await nativeFixture((_body, response) => answer(response, 'Owner-private response'));
    const driver = f.open();
    const first = await driver.run(turn({ sessionId: 'owner-private' }));
    await expect(
      driver.run(turn({ sessionId: 'peer-or-group', sessionRef: first.sessionRef })),
    ).rejects.toThrow('outside this task');
    expect(f.requests).toHaveLength(1);
  });
});
