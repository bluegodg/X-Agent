import { afterEach, describe, expect, it, vi } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import {
  CoordinatorService,
  type CoordinatorDriver,
  type CoordinatorOptions,
  type CoordinatorSession,
  type CoordinatorTurn,
  type CoordinatorEvent,
  type CoordinatorActionRecord,
} from '../../src/kernel/coordinator/index.js';

type DriverRequest = Parameters<CoordinatorDriver['run']>[0];
type DriverResult = Awaited<ReturnType<CoordinatorDriver['run']>>;
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});
function gate<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Coordinator unit fixture did not reach boundary');
    await new Promise((done) => setTimeout(done, 1));
  }
}
function fixture(body?: CoordinatorDriver['run']) {
  const db = new KernelDatabase(':memory:');
  cleanup.push(() => db.close());
  let sequence = 0,
    now = Date.parse('2026-11-13T00:00:00.000Z');
  const options: CoordinatorOptions = {
    sessions: db.repository<CoordinatorSession>('coordinator_sessions'),
    turns: db.repository<CoordinatorTurn>('coordinator_turns'),
    events: db.repository<CoordinatorEvent>('coordinator_events'),
    actions: db.repository<CoordinatorActionRecord>('coordinator_actions'),
    uow: db,
    clock: { now: () => new Date(now).toISOString() },
    ids: { next: () => `coordinator-${++sequence}` },
  };
  const driver: CoordinatorDriver = {
    run: vi.fn(
      body ??
        (async (input) => {
          const ref = input.sessionRef ?? `native:${input.sessionId}`;
          await input.onSession(ref);
          await input.beforeModelRequest?.();
          return {
            text: JSON.stringify({ summary: 'Reviewed current facts', actions: [] }),
            sessionRef: ref,
          };
        }),
    ),
    close: vi.fn(async () => {}),
  };
  options.driver = driver;
  const service = new CoordinatorService(options);
  const open = (replacement = driver) => new CoordinatorService({ ...options, driver: replacement });
  cleanup.push(() => service.close());
  const input = (overrides: Partial<Parameters<CoordinatorService['run']>[0]> = {}) => ({
    scopeKey: 'owner:private-channel',
    fingerprint: 'policy-v1:memory-v1',
    key: 'event-one',
    kind: 'review' as const,
    systemPrompt: 'Review facts and propose only authorized coordination.',
    prompt: { reportId: 'worker-report-1', text: 'Current actual Worker report' },
    tools: [],
    currentFingerprint: () => 'policy-v1:memory-v1',
    ...overrides,
  });
  return {
    db,
    options,
    service,
    driver,
    open,
    input,
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
    setTime: (timestamp: string) => {
      now = Date.parse(timestamp);
    },
  };
}

describe('persistent Coordinator business lifecycle', () => {
  it('presents corrected memory in the next actual driver prompt without changing the native Session or source request', async () => {
    const requests: DriverRequest[] = [];
    const v1 = { factId: 'owner-format', version: 1, text: 'Use the short format.' };
    const v2 = { factId: 'owner-format', version: 2, text: 'Use the detailed format.' };
    const f = fixture(async (request) => {
      requests.push(request);
      const sessionRef = request.sessionRef ?? 'native:continuous-owner-brain';
      await request.onSession(sessionRef);
      await request.beforeModelRequest?.();
      return { text: 'Observed current materials', sessionRef };
    });
    const prepare = vi.fn(async () => [v2]);
    f.options.prepareContext = prepare;
    const information = {
      id: 'first-message',
      text: 'Prepare my note',
      sourceRef: { id: 'source-one', actorId: 'owner' },
    };
    await f.service.run(
      f.input({ key: 'first', prompt: { information, contextId: 'context-one', initialMemory: [v1] } }),
    );
    const nextPrompt = {
      information: {
        ...information,
        id: 'second-message',
        sourceRef: { id: 'source-two', actorId: 'owner' },
      },
      contextId: 'context-two',
      currentOperation: 'routing',
    };
    const next = await f.service.run(f.input({ key: 'second', prompt: nextPrompt }));
    expect(prepare).toHaveBeenCalledOnce();
    expect(requests[0]!.prompt).toMatchObject({ initialMemory: [v1] });
    expect(requests[1]!.prompt).toEqual({ ...nextPrompt, memoryContextUpdates: [v2] });
    expect(requests[1]!.sessionRef).toBe('native:continuous-owner-brain');
    expect(next.generation).toBe(1);
    expect(nextPrompt).not.toHaveProperty('memoryContextUpdates');
    expect((requests[1]!.prompt as typeof nextPrompt).information.sourceRef).toEqual({
      id: 'source-two',
      actorId: 'owner',
    });
    expect((requests[1]!.prompt as typeof nextPrompt).contextId).toBe('context-two');
    f.options.prepareContext = async () => [];
    await f.service.run(f.input({ key: 'third', prompt: nextPrompt }));
    expect(requests[2]!.prompt).toEqual(nextPrompt);
    expect(requests[2]!.sessionRef).toBe(requests[1]!.sessionRef);
  });
  it('serializes turns in the same scope and commits the actual native binding before model execution', async () => {
    const first = gate<DriverResult>();
    let f!: ReturnType<typeof fixture>;
    const requests: DriverRequest[] = [];
    f = fixture(async (request) => {
      requests.push(request);
      const session = f.options.sessions
        .list()
        .find((entry) => request.sessionId === `coordinator-${entry.id}-g${entry.generation}`)!;
      expect(session.state).toBe('thinking');
      expect(session.activeTurnId).toBe(request.turnId);
      const ref = request.sessionRef ?? 'native:owner-main';
      await request.onSession(ref);
      expect(f.options.sessions.get(session.id)?.nativeRef).toBe(ref);
      expect(f.options.turns.get(request.turnId)?.nativeRef).toBe(ref);
      await request.beforeModelRequest?.();
      return requests.length === 1 ? first.promise : { text: 'Second turn', sessionRef: ref };
    });
    const one = f.service.run(f.input({ key: 'one' }));
    const two = f.service.run(f.input({ key: 'two' }));
    await until(() => requests.length === 1);
    expect(f.options.turns.list()).toHaveLength(1);
    first.resolve({ text: 'First turn', sessionRef: 'native:owner-main' });
    const [a, b] = await Promise.all([one, two]);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.sessionRef).toBe('native:owner-main');
    expect(a.sessionId).toBe(b.sessionId);
    expect(a.turnId).not.toBe(b.turnId);
    expect(a.text).toBe('First turn');
    expect(b.text).toBe('Second turn');
    expect(f.service.snapshot().sessions[0]).toMatchObject({
      state: 'idle',
      lastTurnId: b.turnId,
    });
    expect(f.service.snapshot().sessions[0]?.activeTurnId).toBeUndefined();
  });

  it('reuses a completed cognitive turn without calling the driver or completing the business Task', async () => {
    const f = fixture();
    const tasks = f.db.repository<{ id: string; status: string; result?: string }>('tasks');
    const reports = f.db.repository<{ id: string; taskId: string; text: string }>('reports');
    tasks.save({ id: 'task-a', status: 'running' });
    reports.save({
      id: 'worker-report-1',
      taskId: 'task-a',
      text: 'A real report must remain independently recorded',
    });
    const first = await f.service.run(f.input());
    const cached = await f.service.run(f.input());
    expect(cached).toEqual(first);
    expect(f.driver.run).toHaveBeenCalledTimes(1);
    expect(f.options.turns.list()).toHaveLength(1);
    expect(f.options.turns.list()[0]?.state).toBe('completed');
    expect(f.options.actions.list()).toEqual([]);
    expect(tasks.get('task-a')).toEqual({ id: 'task-a', status: 'running' });
    expect(reports.get('worker-report-1')?.text).toBe('A real report must remain independently recorded');
  });

  it('replays the decision from an invoked action tool, including after a new host opens the same repositories', async () => {
    const canonical = '{"action":"schedule_recurring","instruction":"汇总本周待办"}';
    let prepared: string | undefined;
    const f = fixture(async request => {
      await request.tools[0]!.execute({});
      return { text: '原生模型的收尾文本', sessionRef: 'native:scheduled-private' };
    });
    const first = await f.service.run(f.input({
      tools: [{ name: 'schedule_recurring', description: 'Prepare a recurring arrangement', schema: { type: 'object' },
        execute: async () => { prepared = canonical; return { prepared: true }; } }],
      toolDecision: () => prepared,
      validateOutput: text => expect(text).toBe(canonical),
    }));
    expect(first.text).toBe(canonical);
    expect(f.options.turns.get(first.turnId)?.text).toBe(canonical);
    const reopened = f.open();
    cleanup.push(() => reopened.close());
    expect(await reopened.run(f.input())).toEqual(first);
    expect(f.driver.run).toHaveBeenCalledOnce();
  });

  it('does not let one principal/audience lane block or inherit another scope native conversation', async () => {
    const held = gate<DriverResult>(),
      calls: DriverRequest[] = [];
    const f = fixture(async (request) => {
      calls.push(request);
      const ref = 'native:' + request.sessionId;
      await request.onSession(ref);
      if ((request.prompt as { private?: boolean }).private) return held.promise;
      return { text: 'Group-safe proposal', sessionRef: ref };
    });
    const owner = f.service.run(f.input({ scopeKey: 'owner:private', prompt: { private: true } }));
    await until(() => calls.length === 1);
    const group = await f.service.run(
      f.input({ scopeKey: 'peer:registered-group:audience-version-4', prompt: { private: false } }),
    );
    expect(calls).toHaveLength(2);
    expect(calls[1]?.sessionRef).toBeUndefined();
    expect(calls[1]?.sessionId).not.toBe(calls[0]?.sessionId);
    expect(f.options.sessions.list()).toHaveLength(2);
    held.resolve({ text: 'Owner-private proposal', sessionRef: 'native:' + calls[0]!.sessionId });
    const privateResult = await owner;
    expect(privateResult.sessionId).not.toBe(group.sessionId);
    expect(privateResult.nativeRef).not.toBe(group.nativeRef);
  });

  it('recovers persisted running inbox work and an interrupted turn while preserving reports, actions and nativeRef', async () => {
    const f = fixture();
    const at = f.options.clock.now();
    const session = f.service.session('owner:private-channel', 'policy-v1:memory-v1');
    f.options.sessions.save({
      ...session,
      state: 'thinking',
      nativeRef: 'native:retained',
      activeTurnId: 'crashed-turn',
    });
    f.options.turns.save({
      id: 'crashed-turn',
      key: 'event-one',
      sessionId: session.id,
      generation: 1,
      kind: 'review',
      state: 'running',
      nativeRef: 'native:retained',
      createdAt: at,
    });
    const event = f.service.enqueue({
      eventKey: 'report:actual-worker-report',
      kind: 'worker.report',
      taskId: 'task-a',
      reportId: 'worker-report-1',
    });
    f.service.startEvent(event.id);
    f.db
      .repository<{ id: string; text: string }>('reports')
      .save({ id: 'worker-report-1', text: 'Durable Worker report' });
    f.service.recordAction({
      id: 'applied-action',
      actionKey: 'once-only',
      eventId: event.id,
      kind: 'notice_owner',
      taskId: 'task-a',
      status: 'applied',
      reason: 'An action already applied before crash',
      createdAt: at,
    });
    const restored = f.open();
    cleanup.push(() => restored.close());
    expect(restored.snapshot().sessions[0]).toMatchObject({
      id: session.id,
      nativeRef: 'native:retained',
      state: 'idle',
    });
    expect(restored.snapshot().sessions[0]?.activeTurnId).toBeUndefined();
    expect(restored.snapshot().turns[0]).toMatchObject({ state: 'failed' });
    expect(restored.next()).toMatchObject({
      id: event.id,
      state: 'pending',
      attempts: 1,
      reportId: 'worker-report-1',
    });
    const resumed = await restored.run(f.input());
    expect(resumed.turnId).toBe('crashed-turn');
    expect(vi.mocked(f.driver.run).mock.calls[0]?.[0].sessionRef).toBe('native:retained');
    expect(restored.snapshot().turns).toHaveLength(1);
    expect(f.db.repository<{ id: string; text: string }>('reports').get('worker-report-1')?.text).toBe(
      'Durable Worker report',
    );
    expect(restored.action('once-only')?.status).toBe('applied');
    restored.startEvent(event.id);
    restored.completeEvent(event.id, resumed.turnId);
    expect(restored.snapshot().events[0]).toMatchObject({
      state: 'completed',
      attempts: 2,
      turnId: resumed.turnId,
    });
  });

  it.each(['memory-v2', 'policy-v2'])(
    'rotates a completed scope when %s changes instead of returning its old cached proposal',
    async (changed) => {
      const f = fixture();
      const first = await f.service.run(f.input());
      const fingerprint = 'changed:' + changed;
      const next = await f.service.run(f.input({ fingerprint, currentFingerprint: () => fingerprint }));
      expect(next.sessionId).toBe(first.sessionId);
      expect(next.generation).toBe(2);
      expect(next.turnId).not.toBe(first.turnId);
      const call = vi.mocked(f.driver.run).mock.calls[1]![0];
      expect(call.sessionRef).toBeUndefined();
      expect(call.sessionId).toBe(`coordinator-${first.sessionId}-g2`);
      expect(f.options.sessions.list()[0]?.history).toContainEqual(
        expect.objectContaining({ generation: 1, nativeRef: first.nativeRef }),
      );
      expect(f.options.turns.list()).toHaveLength(2);
    },
  );

  it('rejects stale tools and provider requests before execution and refuses a late proposal after a fingerprint change', async () => {
    let fingerprint = 'policy-v1:memory-v1';
    const requests: DriverRequest[] = [],
      result = gate<DriverResult>();
    const execute = vi.fn(async () => 'Private context');
    const f = fixture(async (request) => {
      requests.push(request);
      await request.onSession('native:old-context');
      return result.promise;
    });
    const pending = f.service.run(
      f.input({
        currentFingerprint: () => fingerprint,
        tools: [
          {
            name: 'read_context',
            description: 'Read permitted context',
            schema: { type: 'object' },
            execute,
          },
        ],
      }),
    );
    const rejected = expect(pending).rejects.toThrow('stale');
    await until(
      () => requests.length === 1 && f.options.sessions.list()[0]?.nativeRef === 'native:old-context',
    );
    fingerprint = 'policy-v1:memory-v2';
    await expect(requests[0]!.tools[0]!.execute({})).rejects.toThrow('stale');
    await expect(requests[0]!.beforeModelRequest!()).rejects.toThrow('stale');
    expect(execute).not.toHaveBeenCalled();
    result.resolve({ text: 'An outdated proposal', sessionRef: 'native:old-context' });
    await rejected;
    expect(f.options.turns.list()[0]).toMatchObject({ state: 'failed' });
    expect(f.options.turns.list()[0]?.text).toBeUndefined();
    expect(f.options.sessions.list()[0]).toMatchObject({ generation: 2, fingerprint });
    expect(f.options.sessions.list()[0]?.nativeRef).toBeUndefined();
  });

  it('does not release a read result to the model if its scope is invalidated while the readonly tool awaits', async () => {
    let fingerprint = 'policy-v1:memory-v1';
    const entered = gate(),
      material = gate<string>();
    const f = fixture(async (request) => {
      await request.onSession('native:read-scope');
      const text = await request.tools[0]!.execute({});
      return { text: String(text), sessionRef: 'native:read-scope' };
    });
    const pending = f.service.run(
      f.input({
        currentFingerprint: () => fingerprint,
        tools: [
          {
            name: 'read_context',
            description: 'Readonly context',
            schema: { type: 'object' },
            execute: async () => {
              entered.resolve();
              return material.promise;
            },
          },
        ],
      }),
    );
    const rejected = expect(pending).rejects.toThrow('stale');
    await entered.promise;
    fingerprint = 'policy-v2:memory-v1';
    material.resolve('No-longer-authorized context');
    await rejected;
    expect(f.options.turns.list()[0]?.state).toBe('failed');
    expect(f.options.turns.list()[0]?.text).toBeUndefined();
    expect(f.options.sessions.list()[0]?.generation).toBe(2);
  });

  it('clears an explicitly missing native file, advances generation and gives the next turn a fresh native identity', async () => {
    let count = 0;
    const f = fixture(async (request) => {
      count++;
      if (count === 2)
        throw Object.assign(new Error('Native file genuinely missing'), { code: 'SESSION_UNAVAILABLE' });
      const ref = count === 1 ? 'native:before-deletion' : 'native:rebuilt-generation';
      await request.onSession(ref);
      return { text: 'Current proposal ' + count, sessionRef: ref };
    });
    const first = await f.service.run(f.input());
    await expect(f.service.run(f.input({ key: 'after-deletion' }))).rejects.toMatchObject({
      code: 'SESSION_UNAVAILABLE',
    });
    expect(f.options.sessions.list()[0]?.generation).toBe(2);
    expect(f.options.sessions.list()[0]?.nativeRef).toBeUndefined();
    expect(f.options.sessions.list()[0]?.history[0]).toMatchObject({
      generation: 1,
      nativeRef: first.nativeRef,
    });
    const recovered = await f.service.run(f.input({ key: 'after-deletion' }));
    expect(vi.mocked(f.driver.run).mock.calls[2]![0].sessionRef).toBeUndefined();
    expect(recovered.generation).toBe(2);
    expect(recovered.nativeRef).toBe('native:rebuilt-generation');
    expect(f.options.turns.list().filter((turn) => turn.state === 'failed')).toHaveLength(1);
  });

  it('deduplicates report events, processes ready events in order, and keeps a three-attempt failure visible without losing the report', () => {
    const f = fixture();
    const first = f.service.enqueue({
      eventKey: 'report:one',
      kind: 'worker.report',
      taskId: 'task-a',
      reportId: 'actual-report-one',
    });
    expect(
      f.service.enqueue({
        eventKey: 'report:one',
        kind: 'worker.report',
        taskId: 'task-a',
        reportId: 'actual-report-one',
      }).id,
    ).toBe(first.id);
    const second = f.service.enqueue({
      eventKey: 'report:two',
      kind: 'worker.report',
      taskId: 'task-b',
      reportId: 'actual-report-two',
    });
    expect(first.sequence).toBeLessThan(second.sequence);
    expect(f.service.next()?.id).toBe(first.id);
    f.service.startEvent(first.id);
    f.service.failEvent(first.id, new Error('Temporary reviewer failure'));
    const retry = f.options.events.get(first.id)!;
    expect(retry.state).toBe('pending');
    expect(retry.dueAt > f.options.clock.now()).toBe(true);
    expect(f.service.next()?.id).toBe(second.id);
    f.service.startEvent(second.id);
    f.service.completeEvent(second.id, 'turn-for-second');
    for (let attempt = 2; attempt <= 3; attempt++) {
      f.setTime(f.options.events.get(first.id)!.dueAt);
      expect(f.service.next()?.id).toBe(first.id);
      f.service.startEvent(first.id);
      f.service.failEvent(first.id, new Error(`Review unavailable at attempt ${attempt}`));
    }
    expect(f.options.events.get(first.id)).toMatchObject({
      state: 'failed',
      attempts: 3,
      reportId: 'actual-report-one',
      taskId: 'task-a',
      error: 'Review unavailable at attempt 3',
    });
    expect(f.service.next()).toBeUndefined();
    expect(f.service.snapshot().events).toHaveLength(2);
    const restored = f.open();
    expect(restored.snapshot().events.find((event) => event.id === first.id)?.state).toBe('failed');
  });

  it('closes the active driver, rejects queued work and fences old tools without completing a Task', async () => {
    const output = gate<DriverResult>(),
      requests: DriverRequest[] = [];
    const f = fixture(async (request) => {
      requests.push(request);
      await request.onSession('native:closing');
      return output.promise;
    });
    vi.mocked(f.driver.close).mockImplementation(async () => {
      output.reject(new Error('Native driver closed'));
    });
    const tool = vi.fn(async () => 'Should not run after close');
    const one = f.service.run(
      f.input({
        key: 'first',
        tools: [{ name: 'read_context', description: 'Read', schema: { type: 'object' }, execute: tool }],
      }),
    );
    const two = f.service.run(f.input({ key: 'queued' }));
    const rejectedOne = expect(one).rejects.toThrow('closed'),
      rejectedTwo = expect(two).rejects.toThrow('closed');
    await until(() => requests.length === 1);
    await f.service.close();
    await Promise.all([rejectedOne, rejectedTwo]);
    await expect(requests[0]!.tools[0]!.execute({})).rejects.toThrow('stale');
    expect(tool).not.toHaveBeenCalled();
    expect(f.driver.run).toHaveBeenCalledTimes(1);
    expect(f.options.turns.list()).toHaveLength(1);
    expect(f.options.sessions.list()[0]?.activeTurnId).toBeUndefined();
    await expect(f.service.run(f.input({ key: 'after-close' }))).rejects.toThrow('unavailable');
  });
});
