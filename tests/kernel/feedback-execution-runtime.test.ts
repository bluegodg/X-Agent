import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type { Task } from '../../src/kernel/tasks/index.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';
import type { MemoryCorePort } from '../../src/kernel/memory/index.js';
import type { FeedbackIncident, FeedbackNotice } from '../../src/kernel/feedback/index.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const done of cleanups.splice(0).reverse()) await done();
  vi.useRealTimers();
});
class Core implements MemoryCorePort {
  available = true;
  rows: Array<{ id: string; generation: string; session: string; content: string }> = [];
  async health() {
    return { available: this.available, keywordIndex: true };
  }
  async add(generation: string, session: string, content: string) {
    const id = `record-${this.rows.length + 1}`;
    this.rows.push({ id, generation, session, content });
    return [id];
  }
  async query(generation: string, session: string) {
    return this.rows.filter((row) => row.generation === generation && row.session === session);
  }
  async search(generation: string) {
    return this.rows.filter((row) => row.generation === generation);
  }
  async deleteSession(generation: string, session: string) {
    this.rows = this.rows.filter((row) => row.generation !== generation || row.session !== session);
  }
}
async function fixture(concurrency?: number) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-14T05:00:00Z'));
  const root = await mkdtemp(join(tmpdir(), 'x-agent-feedback-runtime-'));
  cleanups.push(async () => {
    const path = relative(tmpdir(), root);
    if (!path.startsWith('x-agent-feedback-runtime-') || path.startsWith('..') || isAbsolute(path))
      throw new Error('Unsafe feedback fixture cleanup');
    await rm(root, { recursive: true, force: true });
  });
  const sent: any[] = [];
  const endpoint = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const message = JSON.parse(text);
    sent.push(message);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ messageId: message.id, status: 'received', duplicate: false }));
  });
  await new Promise<void>((done) => endpoint.listen(0, '127.0.0.1', done));
  cleanups.push(async () => {
    endpoint.closeAllConnections();
    await new Promise<void>((done) => endpoint.close(() => done()));
  });
  const address = endpoint.address();
  if (!address || typeof address === 'string') throw new Error('No isolated feedback endpoint');
  const specs = new Map<string, AssignmentExecutionSpec>(),
    observations = new Map<string, WorkerObservation>();
  let stopConfirmed = true,
    followupSupported = true,
    reviews = 0;
  const gateway: WorkerGateway = {
    capabilities: () => ({
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: false,
      learningProposal: false,
      cooperativeStop: true,
      detachable: true,
      inputSteer: true,
      inputFollowup: followupSupported,
      passiveContext: true,
      referenceWake: true,
    }),
    start: async (spec) => {
      specs.set(spec.assignmentId, spec);
      observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        events: [],
        observedAt: new Date().toISOString(),
      });
      return {
        commandId: spec.assignmentId,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      };
    },
    observe: async (assignmentId) => observations.get(assignmentId)!,
    deliverInput: async (assignmentId, _placement, input) => ({
      commandId: input.id,
      assignmentId,
      stage: 'delivered',
      scope: 'local_assignment',
    }),
    requestStop: async (assignmentId) => {
      if (stopConfirmed)
        observations.set(assignmentId, { ...observations.get(assignmentId)!, state: 'stopped' });
      return {
        commandId: `stop:${assignmentId}`,
        assignmentId,
        stage: stopConfirmed ? 'confirmed' : 'accepted',
        scope: 'local_assignment',
      };
    },
    detach: async (assignmentId) => ({
      commandId: `detach:${assignmentId}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
    }),
  };
  const core = new Core();
  const token = 'isolated-feedback-owner-token';
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: root.split(/[\\/]/).at(-1)!,
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: token,
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'inbox'),
      X_AGENT_CONCURRENCY: concurrency?.toString(),
    }),
    {
      worker: () => gateway,
      memoryCore: core,
      decision: { decide: async () => ({ action: 'new', reason: 'A Worker handles admitted information' }) },
      coordination: async () => {
        reviews++;
        return { summary: 'No additional coordination needed', actions: [] };
      },
    },
  );
  cleanups.push(() => runtime.api.close());
  runtime.api.registerPeer({
    id: 'owner',
    kind: 'human',
    endpoint: `http://127.0.0.1:${address.port}`,
    token: 'isolated-owner-com-token',
  });
  const http = createRuntimeHttp(runtime.api, token);
  cleanups.push(() => http.close());
  const request = async (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => {
    const response = await http.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}` },
      ...(payload !== undefined ? { payload } : {}),
    });
    expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(200);
    return response.json();
  };
  const tick = async () => {
    for (let i = 0; i < 4; i++) {
      await runtime.api.tick();
      await runtime.flows.coordinator!.drain();
    }
  };
  const create = async (text: string) =>
    request('POST', '/v1/tasks', { sourceId: text, text, nodeId: 'host' }) as Promise<Task>;
  const feedback = async () =>
    request('GET', '/v1/feedback') as Promise<{ incidents: FeedbackIncident[]; notices: FeedbackNotice[] }>;
  const advance = (ms = 2000) => vi.setSystemTime(new Date(Date.now() + ms));
  return {
    runtime,
    http,
    request,
    core,
    specs,
    observations,
    sent,
    tick,
    create,
    feedback,
    advance,
    setStop: (confirmed: boolean) => {
      stopConfirmed = confirmed;
    },
    setFollowup: (supported: boolean) => {
      followupSupported = supported;
    },
    reviews: () => reviews,
  };
}

describe('complete execution feedback through runtime, authenticated HTTP and reliable COM', () => {
  it.each([undefined, 2])('uses the configured execution limit (%s) across independent Tasks on the same node', async limit => {
    const host = await fixture(limit);
    const tasks = await Promise.all(['first', 'second', 'third'].map(host.create));
    await host.tick();
    const running = () => tasks.filter(task => host.runtime.services.tasks.get(task.id).status === 'running');
    const started = () => [...host.specs.values()].map(spec => spec.taskId);
    expect(running()).toHaveLength(limit ?? tasks.length);
    expect(started().sort()).toEqual(running().map(task => task.id).sort());
    expect([...host.specs.values()].every(spec => spec.placement.nodeId === 'host')).toBe(true);
    const queued = tasks.filter(task => !started().includes(task.id));
    const notices = (await host.feedback()).notices.filter(notice => notice.code === 'EXECUTION_CAPACITY_WAITING');
    expect(notices.map(notice => notice.taskId)).toEqual(queued.map(task => task.id));
    if (limit !== undefined) {
      await host.request('POST', `/v1/tasks/${running()[0]!.id}/stop`);
      host.advance(10_000);
      await host.tick();
      expect(running()).toHaveLength(limit);
      expect(running().map(task => task.id)).toContain(queued[0]!.id);
      expect(started().sort()).toEqual(tasks.map(task => task.id).sort());
    }
  });
  it.each([
    { waitMs: 10_000, channelOpen: true },
    { waitMs: 65_000, channelOpen: true },
    { waitMs: 65_000, channelOpen: false },
  ])('only notifies an actual sustained wait ($waitMs ms, channelOpen=$channelOpen)', async ({ waitMs, channelOpen }) => {
    const host = await fixture(1);
    const active = await host.create('Use the only slot');
    await host.tick();
    const queued = await host.create('Wait for a slot');
    await host.tick();
    const capacityMessages = () => host.sent.filter(message => message.collaboration?.code === 'EXECUTION_CAPACITY_WAITING');
    const capacityNotices = async () => (await host.feedback()).notices.filter(
      notice => notice.code === 'EXECUTION_CAPACITY_WAITING' && notice.taskId === queued.id,
    );
    expect((await capacityNotices()).map(notice => notice.state)).toEqual(['retrying']);
    expect(capacityMessages()).toHaveLength(0);
    expect(host.sent.some(message => message.collaboration?.code === 'OPERATION_RETRYING')).toBe(false);
    const communication = host.runtime.services.communication;
    if (!channelOpen) {
      communication.openChannel('owner');
      communication.closeChannel('owner');
    }
    host.advance(waitMs);
    const node = host.runtime.services.execution.listNodes().find(node => node.id === 'host')!;
    host.runtime.services.execution.heartbeat(node.id, node.bootId);
    await host.tick();
    const reachedRequester = waitMs >= 60_000 && channelOpen;
    expect(capacityMessages().map(message => message.text)).toEqual(
      reachedRequester ? ['你的请求还在排队，暂时需要多等一会儿。'] : [],
    );
    await host.request('POST', `/v1/tasks/${active.id}/stop`);
    host.advance(10_000);
    await host.tick();
    expect(host.runtime.services.tasks.get(queued.id).status).toBe('running');
    if (!channelOpen) communication.openChannel('owner');
    host.advance(65_000);
    host.runtime.services.execution.heartbeat(node.id, node.bootId);
    await host.tick();
    expect((await capacityNotices()).map(notice => notice.state)).toEqual(['retrying', 'resolved']);
    expect(host.sent.some(message => message.collaboration?.code === 'OPERATION_RETRYING')).toBe(false);
    expect(capacityMessages().map(message => message.text)).toEqual(
      reachedRequester ? ['你的请求还在排队，暂时需要多等一会儿。', '已经开始处理你的请求了。'] : [],
    );
  });
  it('does not send a delayed waiting notice after a queued request was cancelled', async () => {
    const host = await fixture(1);
    await host.create('Occupy the only slot');
    await host.tick();
    const queued = await host.create('Cancel before the wait notification');
    await host.tick();
    await host.request('POST', `/v1/tasks/${queued.id}/stop`);
    host.advance(65_000);
    await host.tick();
    expect(host.runtime.services.tasks.get(queued.id).status).toBe('cancelled');
    expect(host.sent.filter(message => message.collaboration?.code === 'EXECUTION_CAPACITY_WAITING')).toEqual([]);
  });
  it('delivers a placement wait and a real recovery notice without relying on an R suggestion', async () => {
    const f = await fixture(),
      task = await f.create('Wait for the configured execution profile');
    const host = f.runtime.services.execution.listNodes().find((node) => node.id === 'host')!;
    f.runtime.services.execution.registerNode({ ...host, agentProfiles: [] });
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('waiting_device');
    expect(f.specs.size).toBe(0);
    const first = (await f.feedback()).incidents.find((entry) => entry.key === `task:${task.id}:execution`)!;
    expect(first).toMatchObject({ state: 'waiting', code: 'EXECUTION_DEVICE_UNAVAILABLE' });
    expect(
      f.sent.some(
        (message) =>
          message.collaboration?.type === 'feedback' &&
          message.collaboration.code === first.code &&
          message.collaboration.state === 'waiting',
      ),
    ).toBe(true);
    const notices = (await f.feedback()).notices.filter((notice) => notice.incidentId === first.id);
    expect(
      notices.some((notice) =>
        notice.deliveries.some((receipt) => receipt.state === 'delivered' && receipt.recipientId === 'owner'),
      ),
    ).toBe(true);
    f.runtime.services.execution.registerNode({ ...host, lastSeenAt: new Date().toISOString() });
    f.advance();
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('running');
    expect((await f.feedback()).incidents.find((entry) => entry.id === first.id)?.state).toBe('resolved');
    expect(
      f.sent.some(
        (message) =>
          message.collaboration?.type === 'feedback' &&
          message.collaboration.code === first.code &&
          message.collaboration.state === 'resolved',
      ),
    ).toBe(true);
    expect(f.reviews()).toBeGreaterThan(0);
  });

  it('publishes a failure without an issue even when R returns no actions, and HTTP read is not resolution', async () => {
    const f = await fixture(),
      task = await f.create('Keep a failed Worker visible');
    await f.tick();
    const run = f.runtime.services.execution.listExecutions(task.id)[0]!;
    f.observations.set(run.id, {
      ...f.observations.get(run.id)!,
      state: 'failed',
      report: {
        assignmentId: run.id,
        epoch: run.epoch,
        outcome: 'failed',
        text: 'Execution failed',
        artifacts: [],
        error: 'private-provider-token /private/owned-file',
      },
    });
    await f.tick();
    const snapshot = await f.feedback(),
      incident = snapshot.incidents.find((entry) => entry.code === 'WORKER_EXECUTION_FAILED')!;
    expect(incident.state).toBe('failed');
    expect(f.runtime.services.tasks.get(task.id).status).toBe('failed');
    expect(f.runtime.services.tasks.decisions(task.id)).toEqual([]);
    expect(f.reviews()).toBeGreaterThan(0);
    const notice = snapshot.notices.find((entry) => entry.id === incident.latestNoticeId)!;
    expect(notice.deliveries.some((receipt) => receipt.state === 'delivered')).toBe(true);
    expect(JSON.stringify(f.sent)).not.toContain('private-provider-token');
    expect(JSON.stringify(snapshot)).not.toContain('/private/owned-file');
    expect(notice.message).toContain('Worker');
    const privateUpdate = f.sent.find(message => message.collaboration?.incidentId === incident.id);
    expect(privateUpdate.text).toBe('这次工作未能完成。请核对已有结果，再决定是否继续或重试。');
    expect(privateUpdate.collaboration).toMatchObject({ impact: '这次工作未能完成。', next: '请核对已有结果，再决定是否继续或重试。' });
    expect(() => f.runtime.flows.feedback!.preflight({
      ...privateUpdate,
      collaboration: { ...privateUpdate.collaboration, impact: notice.impact },
    })).toThrow('persisted public explanation');
    const before = f.runtime.services.tasks.get(task.id);
    const read = await f.request('POST', `/v1/feedback/${notice.id}/read`);
    expect(read.readAt).toBeTruthy();
    expect((await f.feedback()).incidents.find((entry) => entry.id === incident.id)?.state).toBe('failed');
    expect(f.runtime.services.tasks.get(task.id)).toEqual(before);
    expect((await f.http.inject({ method: 'GET', url: '/v1/feedback' })).statusCode).toBe(401);
  });

  it('reports accepted stop uncertainty without falsely announcing stopped, then closes on actual confirmation', async () => {
    const f = await fixture(),
      task = await f.create('Wait for actual stop confirmation');
    await f.tick();
    f.setStop(false);
    await f.request('POST', `/v1/tasks/${task.id}/stop`);
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancel_requested');
    const incident = (await f.feedback()).incidents.find(
      (entry) => entry.code === 'EXECUTION_STOP_UNCONFIRMED',
    )!;
    expect(incident.state).toBe('waiting');
    expect(
      f.sent.some(
        (message) =>
          message.collaboration?.code === incident.code && message.collaboration.state === 'waiting',
      ),
    ).toBe(true);
    expect(
      f.sent.some(
        (message) =>
          message.collaboration?.code === incident.code && message.collaboration.state === 'resolved',
      ),
    ).toBe(false);
    f.setStop(true);
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('cancelled');
    expect((await f.feedback()).incidents.find((entry) => entry.id === incident.id)?.state).toBe('resolved');
    expect(
      f.sent.some(
        (message) =>
          message.collaboration?.code === incident.code && message.collaboration.state === 'resolved',
      ),
    ).toBe(true);
  });

  it('keeps Core and other diagnostic feedback independent from Task state', async () => {
    const f = await fixture(),
      task = await f.create('Continue during a memory projection outage');
    await f.tick();
    await f.runtime.api.learn({ key: 'preferred-language', text: 'Use Chinese for reports' });
    await f.tick();
    const before = f.runtime.services.tasks.get(task.id);
    f.core.available = false;
    await f.tick();
    expect(
      (await f.feedback()).incidents.some(
        (entry) => entry.code === 'MEMORY_CORE_UNAVAILABLE' && entry.state === 'degraded',
      ),
    ).toBe(true);
    expect(f.runtime.services.tasks.get(task.id)).toEqual(before);
    f.runtime.services.feedback.report({
      key: 'isolated-diagnostic',
      source: 'test-observation',
      code: 'DIAGNOSTIC_DEGRADED',
      state: 'degraded',
      severity: 'warning',
      taskId: task.id,
      message: '一个观察能力暂时降级。',
      impact: '不改变当前任务执行事实。',
      next: '恢复后继续观察。',
      audience: 'owner',
    });
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id)).toEqual(before);
    f.core.available = true;
    await f.tick();
    expect((await f.feedback()).incidents.find((entry) => entry.key === 'memory:core:health')?.state).toBe(
      'resolved',
    );
    expect(f.runtime.services.tasks.get(task.id)).toEqual(before);
  });

  it('exposes explicit reference delivery refusal without changing work ownership or adding an approval', async () => {
    const f = await fixture(),
      task = await f.create('Retain work while an active reference is unavailable');
    await f.tick();
    const before = f.runtime.services.tasks.get(task.id),
      assignmentCount = f.runtime.services.tasks.assignments(task.id).length;
    f.setFollowup(false);
    await f.request('POST', `/v1/tasks/${task.id}/context`, {
      sourceId: 'explicit-reference',
      text: 'Read this reference at the selected time',
      deliveryIntent: { timing: 'followup', wake: true, reason: 'Explicit central reference delivery' },
    });
    await f.tick();
    const incident = (await f.feedback()).incidents.find(
      (entry) => entry.code === 'INPUT_DELIVERY_UNAVAILABLE',
    )!;
    expect(incident.state).toBe('waiting');
    expect(f.sent.some((message) => message.collaboration?.code === incident.code)).toBe(true);
    expect(f.runtime.services.tasks.get(task.id)).toEqual(before);
    expect(f.runtime.services.tasks.assignments(task.id)).toHaveLength(assignmentCount);
    expect(f.runtime.services.tasks.decisions(task.id)).toEqual([]);
    const reference = f.runtime.services.tasks
      .inputs(task.id)
      .find((input) => input.informationId === incident.informationId)!;
    expect(reference.role).toBe('reference');
    expect(reference.delivery).toBe('unconfirmed');
  });
});
