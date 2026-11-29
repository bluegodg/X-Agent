import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PiHarness } from '../../src/adapters/harness/pi.js';
import { PiManagedWork } from '../../src/runtime/adapters/execution/pi-managed-work.js';
import {
  PiWorkRegistry,
  piWorkTerminal,
  type PiWorkOwner,
} from '../../src/runtime/adapters/execution/pi-work-registry.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});
const owner: PiWorkOwner = {
  taskId: 'task',
  assignmentId: 'assignment',
  epoch: 1,
  workerId: 'worker',
  sessionRef: 'parent-native-session',
};
async function fixture(options: ConstructorParameters<typeof PiManagedWork>[1] = {}) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-managed-work-'));
  cleanup.push(async () => {
    if (
      !resolve(root).startsWith(
        resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/') + 'x-agent-managed-work-',
      )
    )
      throw Error('Unsafe test cleanup');
    await rm(root, { recursive: true, force: true });
  });
  const registry = new PiWorkRegistry(join(root, 'data'), 'node');
  const manager = new PiManagedWork(registry, options);
  cleanup.push(() => manager.close());
  return { root, registry, manager };
}
function nodeCommand(script: string): string {
  return process.platform === 'win32'
    ? `& '${process.execPath.replaceAll("'", "''")}' '${script.replaceAll("'", "''")}'`
    : `'${process.execPath.replaceAll("'", "'\\''")}' '${script.replaceAll("'", "'\\''")}'`;
}
async function until<T>(read: () => Promise<T | undefined>, timeout = 12_000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 30));
  }
  throw Error('Managed work did not reach its expected durable state');
}
function answer(response: ServerResponse, count: number, call?: { name: string; args: unknown }) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(
    'data: ' +
      JSON.stringify({
        id: 'managed-child-' + count,
        object: 'chat.completion.chunk',
        choices: [
          {
            index: 0,
            delta: call
              ? {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'managed-call-' + count,
                      type: 'function',
                      function: { name: call.name, arguments: JSON.stringify(call.args) },
                    },
                  ],
                }
              : { role: 'assistant', content: 'The real child Agent finished its native work.' },
            finish_reason: null,
          },
        ],
      }) +
      '\n\n',
  );
  response.end(
    'data: ' +
      JSON.stringify({
        id: 'managed-child-' + count,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }) +
      '\n\ndata: [DONE]\n\n',
  );
}

describe('Harness-owned managed work', () => {
  it('fences a process that is still awaiting its initial registration notification before any spawn', async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((done) => {
        enter = done;
      }),
      gate = new Promise<void>((done) => {
        release = done;
      });
    const { root, manager } = await fixture({
      onChange: async (record) => {
        if (record.state === 'active') {
          enter();
          await gate;
        }
      },
    });
    const script = join(root, 'must-not-start.mjs');
    await writeFile(
      script,
      "import{writeFileSync}from'node:fs';writeFileSync('unmanaged-escape.txt','BAD');",
    );
    const starting = manager.runProcess(owner, { command: nodeCommand(script), cwd: root, background: true });
    await entered;
    let confirmed = false;
    const stopping = manager.stopAssignment(owner.assignmentId).then((value) => {
      confirmed = value;
      return value;
    });
    await new Promise((done) => setTimeout(done, 25));
    expect(confirmed).toBe(false);
    release();
    expect((await starting).work.state).toBe('stopped');
    expect(await stopping).toBe(true);
    await expect(readFile(join(root, 'unmanaged-escape.txt'))).rejects.toThrow();
    await expect(manager.runProcess(owner, { command: nodeCommand(script), cwd: root })).rejects.toThrow(
      'stopping',
    );
  });
  it('waits for a late factory handle and actually stops it before confirming the Assignment stop', async () => {
    let enter!: () => void, release!: () => void, finish!: (value: { state: 'stopped' }) => void;
    const entered = new Promise<void>((done) => {
        enter = done;
      }),
      gate = new Promise<void>((done) => {
        release = done;
      });
    let stopped = 0;
    const { manager } = await fixture();
    const starting = manager.startRegistered(owner, { kind: 'subagent' }, async () => {
      enter();
      await gate;
      return {
        completion: new Promise((done) => {
          finish = done;
        }),
        stop: async () => {
          stopped++;
          finish({ state: 'stopped' });
        },
      };
    });
    await entered;
    let resolved = false;
    const stopping = manager.stopAssignment(owner.assignmentId).then((value) => {
      resolved = true;
      return value;
    });
    await new Promise((done) => setTimeout(done, 25));
    expect(resolved).toBe(false);
    release();
    expect((await starting).state).toBe('stopped');
    expect(await stopping).toBe(true);
    expect(stopped).toBe(1);
    const next = await manager.startRegistered(
      { ...owner, assignmentId: 'next-assignment', epoch: 2 },
      { kind: 'subagent' },
      async () => ({ completion: Promise.resolve({ state: 'completed' }), stop: async () => {} }),
    );
    expect(next.assignmentId).toBe('next-assignment');
  });
  it('records an unconfirmed factory timeout as unknown and still stops the handle when it eventually arrives', async () => {
    let enter!: () => void, release!: () => void, finish!: (value: { state: 'stopped' }) => void;
    const entered = new Promise<void>((done) => {
        enter = done;
      }),
      gate = new Promise<void>((done) => {
        release = done;
      });
    const { manager, registry } = await fixture({ stopTimeoutMs: 40 });
    let stopped = 0;
    const starting = manager.startRegistered(
      owner,
      { id: 'late-native-child', kind: 'subagent' },
      async () => {
        enter();
        await gate;
        return {
          completion: new Promise((done) => {
            finish = done;
          }),
          stop: async () => {
            stopped++;
            finish({ state: 'stopped' });
          },
        };
      },
    );
    await entered;
    expect(await manager.stopAssignment(owner.assignmentId)).toBe(false);
    expect((await registry.get('late-native-child')).state).toBe('unknown');
    await expect(
      manager.reconcile('late-native-child', 'not_executed', 'The local factory is still pending'),
    ).rejects.toThrow('still-starting');
    release();
    expect((await starting).state).toBe('stopped');
    expect(stopped).toBe(1);
    expect(await manager.stopAssignment(owner.assignmentId)).toBe(true);
  });
  it('returns a real foreground process result inline without also waking its parent', async () => {
    const deliveries: string[] = [];
    const { root, manager } = await fixture({
      onWake: async (_record, input) => {
        deliveries.push(input.id);
        return { stage: 'queued' };
      },
    });
    const script = join(root, 'quick.mjs');
    await writeFile(script, "console.log('ACTUAL_PROCESS_OUTPUT_73');");
    const result = await manager.runProcess(owner, { command: nodeCommand(script), cwd: root });
    expect(result.background).toBe(false);
    expect(result.work.state).toBe('completed');
    expect(result.work.result?.text).toContain('ACTUAL_PROCESS_OUTPUT_73');
    expect(result.work.resultWake?.stage).toBe('withdrawn');
    expect(deliveries).toEqual([]);
    expect(await manager.readOutput(result.work.id)).toContain('ACTUAL_PROCESS_OUTPUT_73');
  }, 20000);
  it('promotes an ongoing process to background after the foreground bound and queues one stable result wake', async () => {
    const deliveries: string[] = [];
    const { root, manager, registry } = await fixture({
      onWake: async (_record, input) => {
        deliveries.push(input.id);
        return { stage: 'queued', nativeMessageId: 'native-' + input.id };
      },
    });
    const script = join(root, 'background.mjs');
    await writeFile(script, "console.log('STARTED_73');setTimeout(()=>console.log('FINISHED_73'),1000);");
    const result = await manager.runProcess(owner, {
      command: nodeCommand(script),
      cwd: root,
      foregroundMs: 50,
    });
    expect(result.background).toBe(true);
    const final = await until(async () => {
      const record = await registry.get(result.work.id);
      return record.resultWake?.stage === 'queued' ? record : undefined;
    });
    expect(final.state).toBe('completed');
    expect(final.result?.text).toContain('FINISHED_73');
    await manager.flushWakeups(owner.taskId);
    await manager.flushWakeups(owner.taskId);
    expect(deliveries).toEqual([final.deliveryId]);
    await manager.markWakeRead(final.deliveryId);
    expect((await registry.get(final.id)).resultWake?.stage).toBe('read');
  }, 20000);
  it('stops and confirms a real shell, Node parent, and Node descendant before reporting stopped', async () => {
    const { root, manager, registry } = await fixture();
    const leaf = join(root, 'leaf.mjs'),
      parent = join(root, 'parent.mjs');
    await writeFile(
      leaf,
      "import{writeFileSync}from'node:fs';writeFileSync('leaf.pid',String(process.pid));setInterval(()=>{},1000);",
    );
    await writeFile(
      parent,
      "import{spawn}from'node:child_process';import{writeFileSync}from'node:fs';writeFileSync('parent.pid',String(process.pid));spawn(process.execPath,['leaf.mjs'],{stdio:'ignore'});setInterval(()=>{},1000);",
    );
    const result = await manager.runProcess(owner, {
      command: nodeCommand(parent),
      cwd: root,
      background: true,
    });
    const pids = await until(async () => {
      try {
        return [
          Number(await readFile(join(root, 'parent.pid'), 'utf8')),
          Number(await readFile(join(root, 'leaf.pid'), 'utf8')),
        ];
      } catch {
        return undefined;
      }
    });
    const stopped = await manager.stop(result.work.id);
    expect(stopped.state).toBe('stopped');
    expect((await registry.get(result.work.id)).state).toBe('stopped');
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
  }, 25000);
  it('uses the configured timeout to stop an actual long-running process', async () => {
    const { root, manager, registry } = await fixture();
    const script = join(root, 'long.mjs');
    await writeFile(script, 'setInterval(()=>{},1000);');
    const result = await manager.runProcess(owner, {
      command: nodeCommand(script),
      cwd: root,
      background: true,
      timeoutMs: 300,
    });
    const stopped = await until(async () => {
      const current = await registry.get(result.work.id);
      return piWorkTerminal(current.state) ? current : undefined;
    });
    expect(stopped.state).toBe('stopped');
  }, 25000);
  it('does not relabel known completed work when its Host fact notification is unavailable', async () => {
    const { root, manager } = await fixture({
      onChange: async () => {
        throw Error('Host temporarily offline');
      },
    });
    const script = join(root, 'fact.mjs');
    await writeFile(script, "console.log('FACT_IS_REAL');");
    const result = await manager.runProcess(owner, { command: nodeCommand(script), cwd: root });
    expect(result.work.state).toBe('completed');
  }, 20000);
  it('retains original owner and unknown child work after restart, including across a newer Task Assignment', async () => {
    const { registry, manager } = await fixture();
    const child = await registry.create(owner, { kind: 'subagent', label: 'Interrupted child' });
    await registry.close();
    const restored = new PiWorkRegistry(registry.dataDir, registry.nodeId);
    const resumed = new PiManagedWork(restored);
    cleanup.push(() => resumed.close());
    const record = (await resumed.observeTask(owner.taskId))[0];
    expect(record.state).toBe('unknown');
    expect(record.assignmentId).toBe(owner.assignmentId);
    expect(record.assignmentId).toBe(owner.assignmentId);
    await expect(resumed.stop(child.id)).rejects.toThrow('must be reconciled');
    const next = await restored.create(
      { ...owner, assignmentId: 'new-assignment', epoch: 2 },
      { kind: 'job' },
    );
    expect((await resumed.observeTask(owner.taskId)).map((item) => item.id)).toEqual(
      expect.arrayContaining([child.id, next.id]),
    );
    await resumed.reconcile(
      child.id,
      'not_executed',
      'Owner verified this child never reached its native model.',
    );
    expect((await restored.get(child.id)).reconciliation?.disposition).toBe('not_executed');
    await expect(restored.update(next.id, (record) => ({ ...record, taskId: 'other' }))).rejects.toThrow(
      'immutable',
    );
    await manager.registry.close();
  });
  it('keeps a failed wake pending and retries the same identity until the parent durably queues it', async () => {
    const attempts: string[] = [];
    let available = false;
    const { manager, registry } = await fixture({
      onWake: async (_record, input) => {
        attempts.push(input.id);
        if (!available) throw Error('No parent Session attached');
        return { stage: 'queued', nativeMessageId: 'same-native-id' };
      },
    });
    const record = await manager.startRegistered(owner, { kind: 'job' }, async () => ({
      completion: Promise.resolve({ state: 'completed', text: 'Registered adapter actual result' }),
      stop: async () => {},
    }));
    await until(async () =>
      (await registry.get(record.id)).resultWake?.stage === 'pending' ? true : undefined,
    );
    available = true;
    await manager.flushWakeups(owner.taskId);
    await until(async () =>
      (await registry.get(record.id)).resultWake?.stage === 'queued' ? true : undefined,
    );
    expect(new Set(attempts)).toEqual(new Set([record.deliveryId]));
  });
  it('only explicitly hands work off, retains unknown effects, and reattaches a settled result for delivery', async () => {
    const { manager, registry } = await fixture();
    const record = await registry.create(owner, { kind: 'job' });
    await expect(manager.handoff(record.id, '')).rejects.toThrow('explicit handoff');
    await manager.handoff(record.id, 'Owner requested review without holding the worker slot');
    await registry.settle(record.id, 'completed', { text: 'Finished during human handoff' });
    expect((await registry.get(record.id)).resultWake?.stage).toBe('withdrawn');
    await manager.reattach(record.id);
    expect((await registry.get(record.id)).resultWake?.stage).toBe('pending');
    expect((await registry.get(record.id)).resultWake?.generation).toBe(1);
    await manager.reattach(record.id);
    expect((await registry.get(record.id)).resultWake?.generation).toBe(1);
  });
  it('retries only an unconsumed queued wake after a checked parent Session loss and preserves prior receipt history', async () => {
    let session = 'first-session';
    const { manager, registry } = await fixture({
      onWake: async () => ({ stage: 'queued', nativeMessageId: session }),
    });
    const record = await registry.create(owner, { kind: 'subagent' });
    await registry.settle(record.id, 'completed', { text: 'Actual retained child result' });
    await manager.flushWakeups(owner.taskId);
    session = 'rebuilt-session';
    await manager.retryWake(
      record.id,
      'The original native Session was positively confirmed missing during recovery.',
    );
    const current = await registry.get(record.id);
    expect(current.deliveryId).toBe(record.deliveryId);
    expect(current.resultWake?.nativeMessageId).toBe('rebuilt-session');
    expect(current.resultWake?.generation).toBe(1);
    expect(current.wakeHistory?.some((item) => item.nativeMessageId === 'first-session')).toBe(true);
    await manager.markWakeRead(record.deliveryId);
    await expect(manager.retryWake(record.id, 'Already consumed')).rejects.toThrow('unconsumed');
    expect((await registry.get(record.id)).resultWake?.stage).toBe('read');
  });
  it('runs an actual native Pi child Session with inherited resource/memory bridges and accepts additional input', async () => {
    let count = 0,
      release!: () => void,
      first!: () => void;
    const entered = new Promise<void>((done) => {
        first = done;
      }),
      gate = new Promise<void>((done) => {
        release = done;
      });
    const bodies: any[] = [];
    const server = createServer(async (request, response) => {
      let text = '';
      for await (const chunk of request) text += chunk;
      bodies.push(JSON.parse(text));
      count++;
      if (count === 1) {
        first();
        await gate;
        answer(response, count, {
          name: 'mcp__x_agent__request_memory',
          args: { query: 'child background', purpose: 'Execute the parent-assigned subtask' },
        });
      } else if (count === 2)
        answer(response, count, {
          name: 'write',
          args: { path: 'child-result.md', content: 'CHILD_REAL_NATIVE_73' },
        });
      else if (
        JSON.stringify(bodies.at(-1)?.messages).includes(
          'Run the native child wait script until the parent stops you.',
        )
      )
        answer(response, count, {
          name: process.platform === 'win32' ? 'powershell' : 'bash',
          args: { command: nodeCommand(join(root, 'child-wait.mjs')), timeout: 20 },
        });
      else answer(response, count);
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No model endpoint');
    let memoryReads = 0,
      modelAdmissions = 0;
    let root = '';
    const f = await fixture({
      createChild: async (context) => {
        expect(context.owner).toEqual(owner);
        expect(context.parentSessionRef).toBe(owner.sessionRef);
        const harness = new PiHarness({
          dataDir: join(root, 'child-data'),
          baseURL: `http://127.0.0.1:${address.port}/v1`,
          apiKey: 'local-managed-child-model',
          mode: 'agent',
          profile: { agentDir: join(root, 'agent'), mcp: false, settings: { defaultTools: ['+powershell'] } },
        });
        return harness.start({
          taskId: context.workId,
          assignmentId: context.workId,
          cwd: root,
          prompt: context.prompt,
          requestMemory: async () => {
            memoryReads++;
            return [{ text: 'PARENT_Q_MEMORY_CONTEXT_73' }];
          },
          beforeModelRequest: async () => {
            modelAdmissions++;
          },
        });
      },
    });
    root = f.root;
    await mkdir(join(root, 'agent'));
    const child = await f.manager.startAgent(owner, {
      prompt: 'Use the inherited memory bridge, write child-result.md, and finish.',
    });
    await entered;
    await f.manager.input(child.id, { id: 'followup', text: 'ADDITIONAL_PARENT_INPUT_73' });
    release();
    const completed = await until(async () => {
      const current = await f.registry.get(child.id);
      return current.state === 'completed' ? current : undefined;
    });
    expect(completed.kind).toBe('subagent');
    expect(completed.ref).not.toBe(owner.sessionRef);
    expect(completed.ref).toContain('pi-sessions');
    expect(await readFile(join(root, 'child-result.md'), 'utf8')).toBe('CHILD_REAL_NATIVE_73');
    expect(memoryReads).toBe(1);
    expect(modelAdmissions).toBeGreaterThan(0);
    expect(JSON.stringify(bodies)).toContain('ADDITIONAL_PARENT_INPUT_73');
    expect(JSON.stringify(bodies)).toContain('PARENT_Q_MEMORY_CONTEXT_73');
    await writeFile(
      join(root, 'child-wait.mjs'),
      "import{writeFileSync}from'node:fs';writeFileSync('native-child.pid',String(process.pid));setInterval(()=>{},1000);",
    );
    const stoppable = await f.manager.startAgent(owner, {
      prompt: 'Run the native child wait script until the parent stops you.',
    });
    const childPid = await until(async () => {
      try {
        return Number(await readFile(join(root, 'native-child.pid'), 'utf8'));
      } catch {
        return undefined;
      }
    });
    const aux = join(root, 'owned-descendant.mjs');
    await writeFile(
      aux,
      "import{writeFileSync}from'node:fs';writeFileSync('managed-descendant.pid',String(process.pid));setInterval(()=>{},1000);",
    );
    const nested = await f.manager.runProcess(owner, {
      command: nodeCommand(aux),
      cwd: root,
      background: true,
      parentId: stoppable.id,
    });
    const nestedPid = await until(async () => {
      try {
        return Number(await readFile(join(root, 'managed-descendant.pid'), 'utf8'));
      } catch {
        return undefined;
      }
    });
    expect((await f.manager.stop(stoppable.id)).state).toBe('stopped');
    expect((await f.registry.get(nested.work.id)).state).toBe('stopped');
    expect(() => process.kill(childPid, 0)).toThrow();
    expect(() => process.kill(nestedPid, 0)).toThrow();
  }, 30000);
});
