import { mkdtemp } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { MemoryAuthorizationRequiredError } from '../../src/kernel/memory/index.js';
import type { AuthorizationScope, Principal } from '../../src/kernel/shared/ports.js';
import type {
  AssignmentExecutionSpec,
  WorkerBridge,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';

const owner: Principal = { id: 'owner', kind: 'owner', verified: true };
const runtimes: Awaited<ReturnType<typeof createRuntime>>[] = [];
afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
});
async function fixture(allowMemory = false, onebot = false) {
  const root = await mkdtemp(join(tmpdir(), 'kernel-memory-question-'));
  const starts: AssignmentExecutionSpec[] = [];
  const observations = new Map<string, WorkerObservation>();
  let bridge: WorkerBridge;
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: 'memory-question',
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: 'isolated-memory-question-token',
      X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'inbox'),
      ...(onebot && { X_AGENT_QQ_TRANSPORT: 'onebot', X_AGENT_ONEBOT_SELF_ID: '50100', X_AGENT_ONEBOT_TOKEN: 'memory-isolated-onebot-token' }),
    }),
    {
      decision: { decide: async () => ({ action: 'new', complexity: 'ordinary', reason: 'Explicit test task' }) },
      worker: (b) => {
        bridge = b;
        const gateway: WorkerGateway = {
          capabilities: () => ({
            persistentSession: true,
            liveInput: true,
            structuredIssues: true,
            memoryRequest: true,
            learningProposal: true,
            cooperativeStop: true,
            detachable: true,
          }),
          start: async (spec) => {
            starts.push(spec);
            const session = spec.session ?? {
              kind: 'native' as const,
              harness: 'pi',
              nodeId: 'host',
              opaqueRef: `native:${spec.taskId}`,
              contextGeneration: 1,
            };
            observations.set(spec.assignmentId, {
              assignmentId: spec.assignmentId,
              state: 'running',
              session,
              events: [],
              observedAt: new Date().toISOString(),
            });
            return {
              commandId: spec.assignmentId,
              assignmentId: spec.assignmentId,
              stage: 'confirmed',
              scope: 'local_assignment',
              session,
            };
          },
          observe: async (id) => observations.get(id)!,
          requestStop: async (id) => {
            const current = observations.get(id)!;
            observations.set(id, { ...current, state: 'stopped' });
            return {
              commandId: `stop:${id}`,
              assignmentId: id,
              stage: 'confirmed',
              scope: 'local_assignment',
            };
          },
          deliverInput: async (id) => ({
            commandId: `input:${id}`,
            assignmentId: id,
            stage: 'accepted',
            scope: 'local_assignment',
          }),
          detach: async (id) => ({
            commandId: `detach:${id}`,
            assignmentId: id,
            stage: 'confirmed',
            scope: 'local_tracking',
          }),
        };
        return gateway;
      },
    },
  );
  runtimes.push(runtime);
  await runtime.api.learn({ key: 'report-language', text: 'Language reports use Chinese' });
  const scope: AuthorizationScope = {
    id: 'request-scope',
    revision: 1,
    actorId: 'owner',
    readScopes: [],
    writeScopes: [],
    allowedPeers: [],
    allowedAudience: [],
    allowMemory,
    allowRetention: false,
    allowExternal: false,
    allowedNodes: ['host'],
  };
  const task = runtime.services.tasks.create({
    principal: owner,
    informationId: 'owner-instruction',
    threadId: 'private',
    text: 'Write a language report using task materials',
    authorization: scope,
  });
  const settle = async () => {
    for (let i = 0; i < 4; i++) await runtime.api.tick();
  };
  await settle();
  return { runtime, starts, task, scope, bridge: () => bridge!, settle, latest: () => starts.at(-1)! };
}
async function denied(work: Promise<unknown>) {
  try {
    await work;
    throw Error('Expected a denied recall');
  } catch (error) {
    expect(error).toBeInstanceOf(MemoryAuthorizationRequiredError);
    return error as MemoryAuthorizationRequiredError;
  }
}

describe('explicit Worker memory requests and T-owned decisions', () => {
  it('群里主人和好友各自的私有记忆请求留下拒绝记录并继续工作；好友私聊可申请授权', async () => {
    const f = await fixture(false, true);
    const { runtime } = f;
    const server = createRuntimeHttp(runtime.api, runtime.config.token, undefined, runtime.directIm.onebot);
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    const socket = new WebSocket(url.replace('http:', 'ws:') + '/v1/im/onebot/ws', {
      headers: { 'X-Self-ID': '50100', Authorization: 'Bearer ' + runtime.config.onebot!.token },
    });
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString());
      const data = frame.action === 'get_friend_list' ? [{ user_id: 50201 }] : { message_id: 9000 };
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, data, echo: frame.echo }));
    });
    try {
      await once(socket, 'open');
      runtime.api.imOwnerAccounts.bindOwnerAccount({ provider: 'onebot', accountId: '50100', contactId: '50200' });
      for (const [person, relationship, group, id] of [
        [50200, 'owner', true, 1], [50201, 'contact', true, 2], [50201, 'contact', false, 3],
      ] as const) {
        const text = '请为读书会起草欢迎词 ' + id;
        socket.send(JSON.stringify({ post_type: 'message', message_type: group ? 'group' : 'private',
          sub_type: group ? 'normal' : 'friend', self_id: 50100, user_id: person, sender: { user_id: person },
          message_id: id, time: Math.ceil(Date.now() / 1000) + id,
          ...(group && { group_id: 60100 + id }), message: [
            ...(group ? [{ type: 'at', data: { qq: '50100' } }] : []),
            { type: 'text', data: { text } },
          ] }));
        const task = () => runtime.services.tasks.list().find(item => item.goal.endsWith(text));
        await expect.poll(async () => { await runtime.api.tick(); return task()?.status; }, { timeout: 5_000 }).toBe('running');
        const active = task()!;
        expect(active).toMatchObject({ requesterRelationship: relationship, authorization: { allowMemory: false } });
        const spec = f.starts.find(start => start.taskId === active.id)!;
        const recall = f.bridge().requestMemory(spec, 'language', '准备欢迎词');
        if (group) {
          await expect(recall).rejects.toThrow('请继续使用已提供的材料');
          expect(runtime.services.tasks.decisions(active.id)).toEqual([]);
          expect(runtime.services.tasks.get(active.id)).toMatchObject({ status: 'running', currentAssignmentId: spec.assignmentId });
        } else {
          expect((await denied(recall)).disposition).toBe('pending');
          expect(runtime.services.tasks.get(active.id).status).toBe('waiting_decision');
        }
        expect(runtime.services.memory.coordinator.deliveries()).toContainEqual(expect.objectContaining({
          taskId: active.id, assignmentId: spec.assignmentId, status: 'denied', refs: [],
        }));
      }
    } finally {
      socket.terminate();
      await server.close();
    }
  });
  it('已验证的 HTTP 群请求以原群为准；狭窄的许可不等于私人会话', async () => {
    const f = await fixture();
    const { runtime } = f;
    const server = createRuntimeHttp(runtime.api, runtime.config.token);
    const url = await server.listen({ host: '127.0.0.1', port: 0 });
    try {
      const contact = 'http-colleague';
      const audience = [contact, runtime.config.agentId, 'team-member'];
      const token = 'test-peer-private-credential';
      runtime.api.registerPeer({ id: contact, kind: 'human', token, groups: [{ id: 'team', audienceIds: audience }] });
      runtime.api.setPolicy({ principalId: contact, action: 'request_task', effect: 'allow' });
      const text = '请为群里的伙伴写一段介绍';
      const response = await fetch(url + '/v1/peer/messages', { method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'group-work', senderPeerId: contact, recipientPeerId: runtime.config.agentId,
          audiencePeerIds: audience, threadId: 'group-thread', location: { kind: 'group', id: 'team' },
          targetPeerIds: [runtime.config.agentId], text, createdAt: new Date().toISOString() }) });
      expect(response.status).toBe(200);
      const task = () => runtime.services.tasks.list().find(item => item.goal === text);
      await expect.poll(async () => { await runtime.api.tick(); return task()?.status; }).toBe('running');
      const active = task()!;
      expect(active.authorization).toMatchObject({ allowMemory: false, allowedAudience: [] });
      const spec = f.starts.find(start => start.taskId === active.id)!;
      await expect(f.bridge().requestMemory(spec, 'language', '准备介绍')).rejects.toThrow('请继续使用已提供的材料');
      expect(runtime.services.tasks.decisions(active.id)).toEqual([]);
      expect(runtime.services.tasks.get(active.id).status).toBe('running');
      expect(runtime.services.memory.coordinator.deliveries()).toContainEqual(expect.objectContaining({
        assignmentId: spec.assignmentId, status: 'denied', refs: [],
      }));
    } finally {
      await server.close();
    }
  });
  it('records denial before a bound question, then owner approval resumes with only the memory grant', async () => {
    const f = await fixture();
    expect(f.runtime.services.tasks.decisions(f.task.id)).toHaveLength(0);
    const first = f.latest();
    const error = await denied(
      f
        .bridge()
        .requestMemory(
          { ...first, authorization: { ...first.authorization, allowMemory: true } },
          'language',
          'Prepare the report',
        ),
    );
    expect(error.disposition).toBe('pending');
    const delivery = f.runtime.services.memory.coordinator
      .deliveries()
      .find((d) => d.id === error.deliveryId)!;
    expect(delivery.status).toBe('denied');
    expect(delivery.assignmentId).toBe(first.assignmentId);
    expect(delivery.query).toBe('language');
    const question = f.runtime.services.tasks.decisions(f.task.id)[0]!;
    expect(question.kind).toBe('memory_authorization');
    expect(question.question).toContain('language');
    expect(question.question).not.toContain(first.workerId);
    expect(question.memoryRequest?.deliveryIds).toContain(delivery.id);
    expect(question.assignmentId).toBe(first.assignmentId);
    expect(question.assignmentId).toBe(first.assignmentId);
    expect(f.runtime.services.tasks.get(f.task.id).status).toBe('waiting_decision');
    expect(f.runtime.services.tasks.get(f.task.id).authorization.allowMemory).toBe(false);
    const duplicate = await denied(f.bridge().requestMemory(first, 'language', 'Prepare the report'));
    expect(duplicate.decisionId).toBe(question.id);
    expect(f.runtime.services.tasks.decisions(f.task.id)).toHaveLength(1);
    const updated = f.runtime.services.tasks.resolveDecision(question.id, owner, {
      approved: true,
      scope: { allowedPeers: ['unrelated-peer'], allowRetention: true },
    });
    expect(updated.authorization.allowMemory).toBe(true);
    expect(updated.authorization.allowedPeers).toEqual([]);
    expect(updated.authorization.allowRetention).toBe(false);
    await f.settle();
    const fragments = await f.bridge().requestMemory(f.latest(), 'language', 'Prepare the report');
    expect(fragments.some((item) => item.text.includes('Chinese'))).toBe(true);
    const count = f.runtime.services.memory.coordinator.deliveries().length;
    await expect(f.bridge().requestMemory(first, 'language', 'Stale request')).rejects.toThrow(
      /active Task assignment|mismatched/,
    );
    expect(f.runtime.services.memory.coordinator.deliveries()).toHaveLength(count);
  });
  it('rejects once, resumes without memory and records later attempts without repeated owner questions', async () => {
    const f = await fixture();
    const question = await denied(f.bridge().requestMemory(f.latest(), 'language', 'Write the report'));
    f.runtime.services.tasks.resolveDecision(question.decisionId, owner, { approved: false });
    await f.settle();
    const task = f.runtime.services.tasks.get(f.task.id);
    expect(task.status).toBe('running');
    expect(task.authorization.allowMemory).toBe(false);
    const again = await denied(
      f.bridge().requestMemory(f.latest(), 'different query', 'A rewritten purpose'),
    );
    expect(again.disposition).toBe('rejected');
    expect(again.decisionId).toBe(question.decisionId);
    expect(f.runtime.services.tasks.decisions(f.task.id)).toHaveLength(1);
    expect(f.runtime.services.tasks.get(f.task.id).status).toBe('running');
    expect(
      f.runtime.services.memory.coordinator.deliveries().find((d) => d.id === again.deliveryId)?.status,
    ).toBe('denied');
    f.runtime.services.tasks.updateMemoryAuthorization(f.task.id, owner, true);
    await f.settle();
    expect(
      (await f.bridge().requestMemory(f.latest(), 'language', 'Continue report')).length,
    ).toBeGreaterThan(0);
  });
  it('does not bypass a persistent policy deny and honors exact scoped approval for ask policy', async () => {
    const f = await fixture(true);
    f.runtime.api.setPolicy({
      id: 'memory-rule',
      principalId: 'owner',
      action: 'read_context',
      effect: 'deny',
      resourcePrefix: 'memory',
    });
    await f.settle();
    const deniedRequest = await denied(f.bridge().requestMemory(f.latest(), 'language', 'Report background'));
    expect(() =>
      f.runtime.services.tasks.resolveDecision(deniedRequest.decisionId, owner, { approved: true }),
    ).toThrow(/policy denies/);
    expect(
      f.runtime.services.tasks.decisions(f.task.id).find((d) => d.id === deniedRequest.decisionId)?.status,
    ).toBe('pending');
    f.runtime.api.setPolicy({
      id: 'memory-rule',
      principalId: 'owner',
      action: 'read_context',
      effect: 'ask',
      resourcePrefix: 'memory',
    });
    f.runtime.services.tasks.resolveDecision(deniedRequest.decisionId, owner, { approved: true });
    await f.settle();
    expect(
      (await f.bridge().requestMemory(f.latest(), 'language', 'Report background')).length,
    ).toBeGreaterThan(0);
    const next = await denied(f.bridge().requestMemory(f.latest(), 'language', 'Different purpose'));
    expect(next.disposition).toBe('pending');
    expect(next.decisionId).not.toBe(deniedRequest.decisionId);
  });
  it('fences delivered context synchronously and rejects late completion before the background tick', async () => {
    const f = await fixture(true);
    await f.bridge().requestMemory(f.latest(), 'language', 'Prepare report');
    const prior = f.latest();
    const before = f.runtime.services.tasks.get(f.task.id).criteriaRevision;
    await f.runtime.api.forget('report-language');
    const fenced = f.runtime.services.tasks.get(f.task.id);
    expect(fenced.executionContextFence?.assignmentId).toBe(prior.assignmentId);
    expect(fenced.criteriaRevision).toBeGreaterThan(before);
    expect(f.runtime.services.execution.getExecution(prior.assignmentId).contextInvalidated).toBe(true);
    await f.runtime.services.tasks.submitResult(f.task.id, {
      assignmentId: prior.assignmentId,
      text: 'A late result based on the old language',
      evidenceRefs: [],
      artifacts: [],
    });
    expect(f.runtime.services.tasks.get(f.task.id).status).not.toBe('completed');
    expect(f.runtime.flows.memory.isAssignmentContextAuthorized(prior.assignmentId)).toBe(false);
  });
  it('keeps two exact ask-policy approvals valid when both questions must be answered before resuming', async () => {
    const f = await fixture(true);
    f.runtime.api.setPolicy({
      id: 'scoped-ask',
      principalId: 'owner',
      action: 'read_context',
      effect: 'ask',
      resourcePrefix: 'memory',
    });
    await f.settle();
    const first = await denied(f.bridge().requestMemory(f.latest(), 'language', 'Use as report background'));
    const second = await denied(f.bridge().requestMemory(f.latest(), 'language', 'Check report language'));
    f.runtime.services.tasks.resolveDecision(first.decisionId, owner, { approved: true });
    expect(f.runtime.services.tasks.get(f.task.id).status).toBe('waiting_decision');
    f.runtime.services.tasks.resolveDecision(second.decisionId, owner, { approved: true });
    await f.settle();
    expect(
      (await f.bridge().requestMemory(f.latest(), 'language', 'Use as report background')).length,
    ).toBeGreaterThan(0);
    expect(
      (await f.bridge().requestMemory(f.latest(), 'language', 'Check report language')).length,
    ).toBeGreaterThan(0);
    f.runtime.services.tasks.updateMemoryAuthorization(f.task.id, owner, false);
    await f.settle();
    expect(
      (await denied(f.bridge().requestMemory(f.latest(), 'language', 'Use as report background')))
        .disposition,
    ).toBe('rejected');
  });
  it('does not deliver a late Worker result from a Session invalidated by memory withdrawal', async () => {
    const f = await fixture(true);
    await f.bridge().requestMemory(f.latest(), 'language', 'Prepare report');
    const prior = f.latest();
    await f.runtime.api.forget('report-language');
    await f.runtime.services.tasks.submitResult(f.task.id, {
      assignmentId: prior.assignmentId,
      text: 'Old-context Chinese report',
      artifacts: [],
      evidenceRefs: [],
    });
    const current = f.runtime.services.tasks.get(f.task.id);
    expect(current.status).toBe('recoverable');
    expect(current.executionContextFence?.assignmentId).toBe(prior.assignmentId);
    expect(current.completedAt).toBeUndefined();
    expect((f.runtime.api.task(f.task.id) as { acceptedResults: unknown[] }).acceptedResults).toEqual([]);
  });
  it('fences only the revoked task when two tasks share the same still-valid preference', async () => {
    const f = await fixture(true);
    const a = f.latest();
    await f.bridge().requestMemory(a, 'language', 'Report A');
    const taskB = f.runtime.services.tasks.create({
      principal: owner,
      informationId: 'second-owner-instruction',
      threadId: 'second',
      text: 'Report B',
      authorization: { ...f.scope, id: 'scope-b', allowMemory: true },
    });
    await f.settle();
    const b = f.starts.find((spec) => spec.taskId === taskB.id)!;
    await f.bridge().requestMemory(b, 'language', 'Report B');
    f.runtime.services.tasks.updateMemoryAuthorization(f.task.id, owner, false);
    f.runtime.flows.memory.fenceUnauthorizedContexts(f.task.id);
    expect(f.runtime.services.execution.getExecution(a.assignmentId).contextInvalidated).toBe(true);
    expect(f.runtime.services.execution.getExecution(b.assignmentId).contextInvalidated).not.toBe(true);
    expect(f.runtime.services.tasks.get(taskB.id).status).toBe('running');
    expect(f.runtime.flows.memory.isAssignmentContextAuthorized(b.assignmentId)).toBe(true);
  });
  it('rolls back memory withdrawal and D fence if the T fence cannot be persisted', async () => {
    const f = await fixture(true);
    const spec = f.latest();
    const fragments = await f.bridge().requestMemory(spec, 'language', 'Report');
    const revision = f.runtime.services.tasks.get(f.task.id).criteriaRevision;
    const fault = vi.spyOn(f.runtime.services.tasks, 'fenceExecutionContext').mockImplementationOnce(() => {
      throw Error('Injected T persistence failure');
    });
    await expect(f.runtime.api.forget('report-language')).rejects.toThrow('Injected T persistence failure');
    fault.mockRestore();
    const fact = f.runtime.services.memory.knowledge.get(fragments[0]!.id)!;
    expect(fact.version).toBe(1);
    expect(fact.text).toContain('Chinese');
    expect(f.runtime.services.execution.getExecution(spec.assignmentId).contextInvalidated).not.toBe(true);
    expect(f.runtime.services.tasks.get(f.task.id).criteriaRevision).toBe(revision);
  });
});
