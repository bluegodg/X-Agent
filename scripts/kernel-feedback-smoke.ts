import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';
import type { CommunicationMessage } from '../src/communication/index.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
} from '../src/kernel/execution/contracts.js';

/** Controlled domain signals and a deterministic Worker; actual authenticated loopback HTTP/SQLite/COM. */
export async function verifyFeedbackDelivery(directory: string) {
  await mkdir(directory, { recursive: true });
  const file = join(directory, 'evidence.json');
  const evidence: { ok: boolean; cases: unknown[]; [key: string]: unknown } = {
    ok: false,
    startedAt: new Date().toISOString(),
    isolated: true,
    realLoopbackHttp: true,
    realModel: false,
    externalPlatformMessages: false,
    fixtureBoundary:
      'Failure/recovery signals are explicit control-plane fixtures. Closed Channels and actual HTTP receipts exercise production communication and feedback delivery. The Worker result is a deterministic fixture, not a native model run.',
    cases: [] as unknown[],
  };
  const cases = evidence.cases as unknown[];
  const runtimes: Awaited<ReturnType<typeof createRuntime>>[] = [];
  const servers: ReturnType<typeof createRuntimeHttp>[] = [];
  const serverTokens: string[] = [];
  const reply = '受控 Worker 结果：原私聊入口回发验证完成。';
  let holdOwnerReply = false,
    slowEntered = false,
    enterSlow!: () => void,
    releaseSlow!: () => void;
  const slowEntry = new Promise<void>((done) => {
    enterSlow = done;
  });
  const slowRelease = new Promise<void>((done) => {
    releaseSlow = done;
  });
  const attachSlowGate = (server: ReturnType<typeof createRuntimeHttp>) =>
    server.addHook('preHandler', async (request) => {
      if (holdOwnerReply && (request.body as { text?: string } | undefined)?.text === reply) {
        slowEntered = true;
        enterSlow();
        await slowRelease;
      }
    });
  const specs = new Map<string, AssignmentExecutionSpec>(),
    observations = new Map<string, WorkerObservation>();
  const worker: WorkerGateway = {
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
      specs.set(spec.taskId, spec);
      observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'running',
        events: [],
        observedAt: new Date().toISOString(),
      });
      return {
        commandId: `fixture-start:${spec.assignmentId}`,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      };
    },
    observe: async (assignmentId) =>
      observations.get(assignmentId) ?? {
        assignmentId,
        state: 'unknown',
        events: [],
        observedAt: new Date().toISOString(),
      },
    deliverInput: async (assignmentId) => ({
      commandId: `fixture-input:${assignmentId}`,
      assignmentId,
      stage: 'delivered',
      scope: 'local_assignment',
    }),
    requestStop: async (assignmentId) => {
      const old = observations.get(assignmentId);
      if (old) observations.set(assignmentId, { ...old, state: 'stopped' });
      return {
        commandId: `fixture-stop:${assignmentId}`,
        assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      };
    },
    detach: async (assignmentId) => ({
      commandId: `fixture-detach:${assignmentId}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
    }),
  };
  const identity = randomUUID().slice(0, 8);
  const aId = `feedback-agent-${identity}`,
    bId = `feedback-owner-account-${identity}`;
  const aToB = randomUUID(),
    bToA = randomUUID();
  const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
  try {
    for (const [name, agentId, ownerId] of [
      ['a', aId, bId],
      ['b', bId, `workbench-owner-${identity}`],
    ]) {
      const base = join(directory, name);
      const config = runtimeConfig({
        X_AGENT_ID: agentId,
        X_AGENT_OWNER_ID: ownerId,
        X_AGENT_TOKEN: randomUUID(),
        X_AGENT_NEXT_DATA_DIR: join(base, 'state'),
        X_AGENT_ACTIVATION_DIR: join(base, 'activation'),
        X_AGENT_READ_ROOT: join(base, 'input'),
        X_AGENT_NEXT_ARTIFACT_ROOT: join(base, 'artifacts'),
        X_AGENT_PI_AGENT_DIR: join(base, 'empty-agent'),
        X_AGENT_PI_WORKSPACE_DIR: join(base, 'workspace'),
      });
      const runtime = await createRuntime(config, {
        worker: () => worker,
        reviewReply: async input => input.text,
        decision: { decide: async () => ({ action: 'new', reason: 'Controlled owner request fixture' }) },
      });
      runtimes.push(runtime);
      const server = createRuntimeHttp(runtime.api, config.token);
      if (name === 'b') attachSlowGate(server);
      servers.push(server);
      serverTokens.push(config.token);
      await server.listen({ host: '127.0.0.1', port: 0 });
    }
    const [a, b] = runtimes;
    const endpoints = servers.map((server) => {
      const address = server.server.address();
      assert(address && typeof address !== 'string');
      return `http://127.0.0.1:${address.port}`;
    });
    evidence.endpoints = endpoints;
    // The second isolated endpoint simulates the owner's authenticated account for A; it is not a real person or external platform.
    a.api.registerPeer({ id: bId, kind: 'human', endpoint: endpoints[1], token: bToA, outgoingToken: aToB });
    b.api.registerPeer({ id: aId, kind: 'agent', endpoint: endpoints[0], token: aToB, outgoingToken: bToA });
    const pump = async () => {
      await a.api.tick();
      await b.api.tick();
    };
    const until = async (predicate: () => boolean, label: string, timeout = 4000) => {
      const deadline = Date.now() + timeout;
      while (Date.now() < deadline) {
        await pump();
        if (predicate()) return;
        await delay(40);
      }
      throw Error(`Verification timed out: ${label}`);
    };
    const report = (key: string, state: 'failed' | 'waiting' = 'failed') =>
      a.services.feedback.report({
        key,
        source: 'verification_fixture',
        code: 'CONTROLLED_SERVICE_FAILURE',
        state,
        severity: 'warning',
        audience: 'owner',
        peerId: bId,
        message: '受控验证：服务暂不可用。',
        impact: '本次受控工作暂未推进。',
        next: '等待受控恢复信号。',
      });
    const latest = (key: string) => {
      const incident = a.services.feedback.incident(key);
      assert(incident?.latestNoticeId);
      return a.services.feedback.notice(incident.latestNoticeId);
    };
    const delivered = (key: string) =>
      latest(key).deliveries.some((receipt) => receipt.state === 'delivered' && receipt.recipientId === bId);
    const remote = (incidentId: string) =>
      b.services.feedback
        .snapshot()
        .incidents.find(
          (entry) =>
            entry.source === 'peer_feedback' &&
            b.services.feedback
              .snapshot()
              .notices.some(
                (notice) =>
                  notice.incidentId === entry.id &&
                  b.services.communication
                    .listInbox()
                    .some(
                      (record) =>
                        record.message.id === notice.informationId &&
                        record.message.collaboration?.incidentId === incidentId,
                    ),
              ),
        );

    report('fixture:lifecycle');
    const stableRemoteId = a.services.feedback.incident('fixture:lifecycle')!.id;
    await until(
      () => delivered('fixture:lifecycle') && remote(stableRemoteId)?.state === 'failed',
      'private notice and actual receipt',
    );
    const firstMessage = a.services.communication
      .listOutbox()
      .find((record) => record.message.collaboration?.incidentId === stableRemoteId)!;
    assert.equal(firstMessage.state, 'delivered');
    assert.equal(firstMessage.message.location.kind, 'direct');
    assert.deepEqual(new Set(firstMessage.message.audiencePeerIds), new Set([aId, bId]));
    assert.equal(firstMessage.message.recipientPeerId, bId);
    assert.equal(a.services.tasks.list().length, 0);
    assert.equal(b.services.tasks.list().length, 0);
    a.services.feedback.resolve('fixture:lifecycle', '受控验证：服务恢复。');
    await until(
      () => delivered('fixture:lifecycle') && remote(stableRemoteId)?.state === 'resolved',
      'remote recovery joins original incident',
    );
    report('fixture:lifecycle');
    await until(
      () => delivered('fixture:lifecycle') && remote(stableRemoteId)?.episode === 2,
      'remote incident recurrence',
    );
    const lifecycleMessages = a.services.communication
      .listOutbox()
      .filter((record) => record.message.collaboration?.incidentId === stableRemoteId);
    assert.equal(lifecycleMessages.length, 3);
    assert.equal(new Set(lifecycleMessages.map((record) => record.id)).size, 3);
    cases.push({
      name: 'private_delivery_failure_recovery_recurrence',
      ok: true,
      source: 'explicit control-plane signal fixture',
      incidentId: stableRemoteId,
      messages: lifecycleMessages.map((record) => ({
        id: record.id,
        state: record.state,
        payload: record.message.collaboration,
      })),
      remote: remote(stableRemoteId),
    });

    const recoveryFirst: CommunicationMessage = {
      id: `feedback:recovery-first-${identity}`,
      senderPeerId: aId,
      recipientPeerId: bId,
      text: '受控验证：此前状态未到达，远端服务现已恢复。',
      threadId: 'controlled-recovery-first',
      location: { kind: 'direct', id: 'controlled-peer-dialog' },
      targetPeerIds: [bId],
      audiencePeerIds: [aId, bId],
      createdAt: new Date().toISOString(),
      collaboration: {
        type: 'feedback',
        incidentId: `unseen-${identity}`,
        code: 'CONTROLLED_RECOVERY_FIRST',
        state: 'resolved',
        severity: 'info',
        impact: '这是一条经认证的恢复先到测试消息。',
        next: '不应伪称关闭本地不存在的异常。',
      },
    };
    const recoveryResponse = await fetch(`${endpoints[1]}/v1/peer/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${aToB}`, 'content-type': 'application/json' },
      body: JSON.stringify(recoveryFirst),
    });
    assert.equal(recoveryResponse.status, 200);
    assert.equal(((await recoveryResponse.json()) as { status: string }).status, 'received');
    await until(
      () =>
        b.services.feedback.snapshot().notices.some((notice) => notice.informationId === recoveryFirst.id),
      'recovery-first is retained',
    );
    const unknownRecovery = b.services.feedback
      .snapshot()
      .notices.find((notice) => notice.informationId === recoveryFirst.id)!;
    assert.equal(unknownRecovery.state, 'info');
    assert(unknownRecovery.message.includes('本地没有此前异常记录'));
    assert.equal(b.services.tasks.list().length, 0);
    cases.push({
      name: 'authenticated_recovery_first',
      ok: true,
      source: 'explicit authenticated wire fixture',
      notice: unknownRecovery,
    });

    const requesterOrigin: CommunicationMessage = {
      ...recoveryFirst,
      id: `feedback:requester-origin-${identity}`,
      senderPeerId: bId,
      recipientPeerId: aId,
      targetPeerIds: [aId],
      audiencePeerIds: [bId, aId],
      threadId: 'verified-requester-thread',
      location: { kind: 'direct', id: 'verified-requester-dialog' },
      text: '受控验证：为请求方路由建立已认证来源。',
      collaboration: {
        ...recoveryFirst.collaboration!,
        incidentId: `requester-origin-${identity}`,
        state: 'info',
      },
    };
    const originResponse = await fetch(`${endpoints[0]}/v1/peer/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bToA}`, 'content-type': 'application/json' },
      body: JSON.stringify(requesterOrigin),
    });
    assert.equal(originResponse.status, 200);
    await pump();
    const requesterSignal = {
      source: 'COM',
      code: 'CONTROLLED_REQUESTER_BINDING',
      state: 'waiting' as const,
      severity: 'info' as const,
      audience: 'requester' as const,
      peerId: bId,
      message: '受控验证：请求方反馈路由。',
      impact: '仅验证实际收信者与来源绑定。',
      next: '不允许仅凭声明的Peer身份发送。',
    };
    a.services.feedback.report({
      ...requesterSignal,
      key: 'fixture:requester-bound',
      informationId: requesterOrigin.id,
    });
    a.services.feedback.report({
      ...requesterSignal,
      key: 'fixture:requester-unbound',
      informationId: 'nonexistent-source-id',
    });
    await until(
      () => delivered('fixture:requester-bound'),
      'verified requester origin receives private feedback',
    );
    const requesterReply = a.services.communication
      .listOutbox()
      .find(
        (record) => record.message.collaboration?.incidentId === latest('fixture:requester-bound').incidentId,
      )!;
    assert.equal(requesterReply.message.location.id, requesterOrigin.location.id);
    assert.equal(requesterReply.message.replyTo, requesterOrigin.id);
    assert.equal(requesterReply.message.recipientPeerId, bId);
    assert(
      !a.services.communication
        .listOutbox()
        .some(
          (record) =>
            record.message.collaboration?.incidentId === latest('fixture:requester-unbound').incidentId,
        ),
    );
    assert.equal(b.services.tasks.list().length, 0);
    assert.equal(a.services.tasks.list().length, 0);
    cases.push({
      name: 'requester_requires_verified_inbound_binding',
      ok: true,
      source:
        'authenticated HTTP source frame plus explicit control-plane signals; missing-source counterpart deliberately remains workbench-only',
      reply: requesterReply.message,
      unbound: latest('fixture:requester-unbound'),
    });

    report('fixture:queued-channel');
    await a.services.operations.runDue(32, 'feedback');
    const queued = latest('fixture:queued-channel');
    const queuedOutbox = a.services.communication
      .listOutbox()
      .find((record) => record.message.collaboration?.incidentId === queued.incidentId)!;
    assert(queuedOutbox);
    a.services.communication.closeChannel(bId);
    const incidentCount = a.services.feedback.snapshot().incidents.length;
    await a.services.communication.flushOutbox();
    a.flows.feedback.syncDeliveries();
    assert.equal(
      a.services.communication.listOutbox().find((record) => record.id === queuedOutbox.id)!.state,
      'pending',
    );
    assert(
      a.services.feedback
        .notice(queued.id)
        .deliveries.some((receipt) => receipt.state === 'blocked' && receipt.code === 'CHANNEL_CLOSED'),
    );
    assert.equal(
      a.services.feedback.snapshot().incidents.length,
      incidentCount,
      'A failed feedback delivery must not manufacture another incident',
    );
    a.services.communication.openChannel(bId);
    await delay(550);
    await until(
      () => delivered('fixture:queued-channel'),
      'queued feedback delivery resumes after reopening',
    );
    cases.push({
      name: 'queued_channel_closed_then_reopened',
      ok: true,
      source: 'actual COM channel lifecycle with actual loopback receipt',
      notice: a.services.feedback.notice(queued.id),
      noRecursiveIncident: true,
    });

    a.services.communication.closeChannel(bId);
    report('fixture:preclosed-channel');
    await a.api.tick();
    const preclosed = latest('fixture:preclosed-channel');
    assert(
      preclosed.deliveries.some(
        (receipt) => receipt.state === 'blocked' && receipt.code === 'CHANNEL_CLOSED',
      ),
    );
    a.services.communication.openChannel(bId);
    await until(
      () => delivered('fixture:preclosed-channel'),
      'feedback published while already closed resumes after reopening',
    );
    cases.push({
      name: 'preclosed_channel_then_reopened',
      ok: true,
      source: 'actual COM channel lifecycle',
      notice: a.services.feedback.notice(preclosed.id),
    });
    await servers[1].close();
    report('fixture:transport-unavailable');
    await a.services.operations.runDue(32, 'feedback');
    const unavailable = latest('fixture:transport-unavailable');
    const beforeTransportFailure = a.services.feedback.snapshot().incidents.length;
    await a.services.communication.flushOutbox();
    a.flows.feedback.syncDeliveries();
    assert(
      a.services.feedback
        .notice(unavailable.id)
        .deliveries.some((receipt) => receipt.state === 'blocked' && receipt.code === 'TRANSPORT_RETRYING'),
    );
    assert.equal(a.services.feedback.snapshot().incidents.length, beforeTransportFailure);
    const restoredServer = createRuntimeHttp(b.api, serverTokens[1]);
    attachSlowGate(restoredServer);
    servers[1] = restoredServer;
    await restoredServer.listen({ host: '127.0.0.1', port: Number(new URL(endpoints[1]).port) });
    await delay(550);
    await until(
      () => delivered('fixture:transport-unavailable'),
      'actual HTTP transport resumes after endpoint restart',
    );
    cases.push({
      name: 'actual_http_endpoint_unavailable_then_restarted',
      ok: true,
      source:
        'actual loopback HTTP server shutdown, connection refusal, restart on the same private port and received receipt',
      notice: a.services.feedback.notice(unavailable.id),
      noRecursiveIncident: true,
    });
    assert.equal(a.services.tasks.list().length, 0);
    assert.equal(b.services.tasks.list().length, 0);

    const unauthorizedId = `feedback:unpersisted-prefix-${identity}`;
    const beforeUnauthorized = a.services.feedback.snapshot().incidents.length;
    a.services.communication.send({
      peerId: bId,
      messageId: unauthorizedId,
      text: '受控验证：未经持久路由授权的前缀消息不应外发。',
      collaboration: {
        type: 'feedback',
        incidentId: 'not-authorized',
        code: 'CONTROLLED_UNAUTHORIZED',
        state: 'info',
        severity: 'info',
        impact: 'No authorized route',
        next: 'Do not send',
      },
    });
    await a.services.communication.flushOutbox();
    const unauthorized = a.services.communication
      .listOutbox()
      .find((record) => record.id === unauthorizedId)!;
    assert.equal(unauthorized.state, 'pending');
    assert(unauthorized.attempts > 0);
    assert(!b.services.communication.listInbox().some((record) => record.message.id === unauthorizedId));
    assert.equal(a.services.feedback.snapshot().incidents.length, beforeUnauthorized);
    a.services.communication.cancelPending(unauthorizedId);
    cases.push({
      name: 'feedback_prefix_is_not_send_authority',
      ok: true,
      source:
        'adversarial control-plane send fixture rejected by production preflight before network transport',
      state: unauthorized.state,
      noRecursiveIncident: true,
    });

    const invalidReference: CommunicationMessage = {
      ...requesterOrigin,
      id: `invalid-collaboration-${identity}`,
      text: '受控验证：这条补充带有不存在的协作引用。',
      collaboration: {
        type: 'input',
        id: 'unknown-collaboration',
        input: 'Controlled invalid-reference material',
      },
    };
    const invalidResponse = await fetch(`${endpoints[0]}/v1/peer/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bToA}`, 'content-type': 'application/json' },
      body: JSON.stringify(invalidReference),
    });
    assert.equal(invalidResponse.status, 200);
    await until(
      () =>
        a.services.feedback
          .snapshot()
          .notices.some(
            (notice) =>
              notice.code === 'COLLABORATION_REFERENCE_UNAVAILABLE' &&
              notice.informationId === invalidReference.id &&
              notice.deliveries.some((receipt) => receipt.state === 'delivered'),
          ),
      'invalid collaboration reference generates actual private explanation',
    );
    const invalidNotice = a.services.feedback
      .snapshot()
      .notices.find(
        (notice) =>
          notice.code === 'COLLABORATION_REFERENCE_UNAVAILABLE' &&
          notice.informationId === invalidReference.id,
      )!;
    const invalidReply = a.services.communication
      .listOutbox()
      .find((record) => record.message.collaboration?.incidentId === invalidNotice.incidentId)!;
    assert.equal(invalidReply.message.recipientPeerId, bId);
    assert.equal(invalidReply.message.location.kind, 'direct');
    assert.equal(invalidReply.message.replyTo, invalidReference.id);
    assert.equal(a.services.tasks.list().length, 0);
    assert.equal(b.services.tasks.list().length, 0);
    cases.push({
      name: 'invalid_collaboration_gets_private_explanation',
      ok: true,
      source: 'authenticated malformed-association input triggers production COM defer and feedback logic',
      notice: invalidNotice,
      reply: invalidReply.message,
    });

    const ownerMessage: CommunicationMessage = {
      id: `owner-message-${identity}`,
      senderPeerId: bId,
      recipientPeerId: aId,
      text: '受控验证：请生成一条简短答复。',
      threadId: 'owner-source-thread',
      location: { kind: 'direct', id: 'actual-owner-platform-dialog' },
      targetPeerIds: [aId],
      audiencePeerIds: [bId, aId],
      createdAt: new Date().toISOString(),
    };
    const ownerResponse = await fetch(`${endpoints[0]}/v1/peer/messages`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bToA}`, 'content-type': 'application/json' },
      body: JSON.stringify(ownerMessage),
    });
    assert.equal(ownerResponse.status, 200);
    await until(
      () => a.services.tasks.list().some((task) => task.status === 'running'),
      'controlled owner request reaches fixture Worker',
    );
    const task = a.services.tasks.list()[0],
      spec = specs.get(task.id)!;
    assert(spec);
    const receipts = spec.inputs.map((input) => ({
      id: `fixture-consumption:${input.id}`,
      inputId: input.id,
      taskId: task.id,
      assignmentId: spec.assignmentId,
      epoch: spec.epoch,
      stage: 'covered' as const,
      nativeMessageId: `fixture-message:${input.id}`,
      nativeEntryId: `fixture-entry:${input.id}`,
      coveredByEntryId: `fixture-reply:${spec.assignmentId}`,
      at: new Date().toISOString(),
      evidence: 'turn_end' as const,
    }));
    observations.set(spec.assignmentId, {
      assignmentId: spec.assignmentId,
      state: 'result',
      inputs: receipts,
      events: [],
      observedAt: new Date().toISOString(),
      report: {
        assignmentId: spec.assignmentId,
        epoch: spec.epoch,
        outcome: 'result',
        handledInputIds: spec.inputs.filter((input) => input.role !== 'reference').map((input) => input.id),
        text: reply,
        artifacts: [],
        inputs: receipts,
      },
    });
    holdOwnerReply = true;
    let heldTick: Promise<void> | undefined;
    const gateDeadline = Date.now() + 4000;
    while (!slowEntered && Date.now() < gateDeadline) {
      const tick = a.api.tick();
      const entered = await Promise.race([
        slowEntry.then(() => true),
        tick.then(() => false),
        delay(4000).then(() => {
          throw Error('Normal HTTP gate was not entered');
        }),
      ]);
      if (entered) heldTick = tick;
    }
    assert(
      slowEntered && heldTick,
      'The ordinary result transport must actually be held at the receiving HTTP endpoint',
    );
    let normalTickFinished = false;
    void heldTick.then(() => {
      normalTickFinished = true;
    });
    let reentrantTick: Promise<void> | undefined;
    try {
      report('fixture:beside-slow-normal');
      reentrantTick = a.api.tick();
      const feedbackDeadline = Date.now() + 2500;
      while (!delivered('fixture:beside-slow-normal') && Date.now() < feedbackDeadline) await delay(20);
      assert(
        delivered('fixture:beside-slow-normal'),
        'Independent feedback pump must obtain a real receipt while normal transport is held',
      );
      assert(delivered('fixture:beside-slow-normal'));
      assert.equal(normalTickFinished, false);
      assert(
        !a.services.communication
          .listOutbox()
          .some((record) => record.message.text === reply && record.state === 'delivered'),
      );
      cases.push({
        name: 'slow_normal_http_does_not_block_feedback',
        ok: true,
        source:
          'actual owner-result HTTP request held by receiver gate; reentrant runtime tick delivers feedback and gets its actual receipt before releasing ordinary transport',
        notice: latest('fixture:beside-slow-normal'),
        normalTickFinished,
      });
    } finally {
      holdOwnerReply = false;
      releaseSlow();
      await heldTick;
      await reentrantTick;
    }
    const deadline = Date.now() + 4000;
    while (
      Date.now() < deadline &&
      !a.services.communication
        .listOutbox()
        .some((record) => record.message.text === reply && record.state === 'delivered')
    ) {
      await a.api.tick();
      await delay(30);
    }
    const ownerReply = a.services.communication.listOutbox().find((record) => record.message.text === reply)!;
    assert(ownerReply);
    assert.equal(ownerReply.state, 'delivered');
    assert.equal(ownerReply.message.recipientPeerId, bId);
    assert.equal(ownerReply.message.location.kind, 'direct');
    assert.deepEqual(new Set(ownerReply.message.audiencePeerIds), new Set([aId, bId]));
    assert.deepEqual(ownerReply.message.targetPeerIds, [bId]);
    assert.equal(ownerReply.message.location.id, ownerMessage.location.id);
    assert.equal(ownerReply.message.threadId, ownerMessage.threadId);
    assert.equal(ownerReply.message.replyTo, ownerMessage.id);
    assert.equal(a.services.tasks.get(task.id).status, 'completed');
    assert(b.services.communication.listInbox().some((record) => record.message.id === ownerReply.id));
    assert(
      (a.api.snapshot() as { notifications: Array<{ text: string }> }).notifications.some(
        (notice) => notice.text === reply,
      ),
    );
    assert.equal(
      b.services.tasks.list().length,
      0,
      'The human-account receiver is not asked to execute its plain owner reply',
    );
    cases.push({
      name: 'owner_reply_uses_verified_original_entry',
      ok: true,
      source: 'actual HTTP owner intake + deterministic Worker result fixture',
      reply: ownerReply.message,
      taskStatus: a.services.tasks.get(task.id).status,
      workbenchNotice: true,
      receiverRole:
        'controlled human-account endpoint; its plain owner reply is received but not executed as another Agent task',
    });

    const sendOwnerFixture = async (suffix: string, text: string) => {
      const message: CommunicationMessage = {
        ...ownerMessage,
        id: `owner-${suffix}-${identity}`,
        threadId: `owner-${suffix}-thread`,
        text,
        createdAt: new Date().toISOString(),
      };
      const response = await fetch(`${endpoints[0]}/v1/peer/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bToA}`, 'content-type': 'application/json' },
        body: JSON.stringify(message),
      });
      assert.equal(response.status, 200);
      await until(
        () => a.services.tasks.list().some((item) => item.goal === text && item.status === 'running'),
        `controlled ${suffix} request reaches Worker`,
      );
      return a.services.tasks.list().find((item) => item.goal === text)!;
    };
    const badTask = await sendOwnerFixture('bad-report', '受控验证：返回一份尚未传输的材料。');
    const badSpec = specs.get(badTask.id)!;
    observations.set(badSpec.assignmentId, {
      assignmentId: badSpec.assignmentId,
      state: 'result',
      events: [],
      observedAt: new Date().toISOString(),
      report: {
        assignmentId: badSpec.assignmentId,
        epoch: badSpec.epoch,
        outcome: 'result',
        text: 'Controlled result with an intentionally untransferred artifact.',
        artifacts: [
          {
            id: 'untransferred-fixture',
            taskId: badTask.id,
            assignmentId: badSpec.assignmentId,
            name: 'missing.txt',
            mediaType: 'text/plain',
            locator: 'controlled://untransferred',
          },
        ],
      },
    });
    await until(
      () =>
        a.services.feedback
          .snapshot()
          .notices.some(
            (notice) =>
              notice.code === 'EXECUTION_FACT_APPLICATION_RETRYING' &&
              notice.taskId === badTask.id &&
              notice.deliveries.some((receipt) => receipt.state === 'delivered'),
          ),
      'bad execution fact yields an actual private HTTP explanation',
    );
    const factNotices = () =>
      a.services.feedback
        .snapshot()
        .notices.filter(
          (notice) => notice.code === 'EXECUTION_FACT_APPLICATION_RETRYING' && notice.taskId === badTask.id,
        );
    const firstFactNotice = factNotices()[0];
    await pump();
    await pump();
    assert.equal(factNotices().length, 1, 'Repeated rejection must reuse the same incident');
    assert.equal(a.services.tasks.get(badTask.id).status, 'running');
    const ownerFeedbackResponse = await fetch(`${endpoints[0]}/v1/feedback`, {
      headers: { authorization: `Bearer ${serverTokens[0]}` },
    });
    assert.equal(ownerFeedbackResponse.status, 200);
    const publicFeedback = await ownerFeedbackResponse.text();
    assert(publicFeedback.includes(firstFactNotice.id));
    assert(!publicFeedback.includes('controlled://untransferred'));
    assert(
      b.services.communication
        .listInbox()
        .some((record) => record.message.collaboration?.incidentId === firstFactNotice.incidentId),
    );
    cases.push({
      name: 'rejected_execution_fact_explained_over_authenticated_http_once',
      ok: true,
      source:
        'intentionally malformed Worker fixture; production D/T/F feedback, SQLite, authenticated owner API and private HTTP delivery',
      notice: firstFactNotice,
      taskState: a.services.tasks.get(badTask.id).status,
      rawDiagnosticNotPublished: true,
    });

    const questionTask = await sendOwnerFixture('stale-question', '受控验证：问题解决后不要再补发旧提问。');
    const questionSpec = specs.get(questionTask.id)!;
    const oldQuestion = 'Controlled question that was answered before notification delivery.';
    const decision = a.services.tasks.reportIssue({
      taskId: questionTask.id,
      assignmentId: questionSpec.assignmentId,
      kind: 'needs_input',
      question: oldQuestion,
    });
    const decisionResponse = await fetch(`${endpoints[0]}/v1/decisions/${decision.id}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${serverTokens[0]}`, 'content-type': 'application/json' },
      body: JSON.stringify({ approved: true, response: 'Controlled attachment already provided.' }),
    });
    assert.equal(decisionResponse.status, 200);
    await pump();
    await pump();
    assert.equal(
      a.services.tasks.decisions(questionTask.id).find((item) => item.id === decision.id)?.status,
      'resolved',
    );
    assert(!a.services.communication.listOutbox().some((entry) => entry.message.text === oldQuestion));
    assert(!b.services.communication.listInbox().some((entry) => entry.message.text === oldQuestion));
    const ownerSnapshot = a.api.snapshot() as { notifications: Array<{ text: string }> };
    assert(!ownerSnapshot.notifications.some((notice) => notice.text === oldQuestion));
    cases.push({
      name: 'answered_business_question_is_not_later_published',
      ok: true,
      source:
        'production Task question and authenticated HTTP owner answer before queued notification; controlled Worker',
      decisionId: decision.id,
      staleQuestionSent: false,
      staleWorkbenchNoticeCreated: false,
    });
    evidence.ok = true;
  } catch (error) {
    evidence.error = error instanceof Error ? error.message : String(error);
    evidence.diagnostics = runtimes.map((runtime) => ({
      feedback: runtime.services.feedback.snapshot(),
      outbox: runtime.services.communication.listOutbox(),
      inbox: runtime.services.communication.listInbox(),
      operations: runtime.services.operations
        .list()
        .filter((operation) => operation.kind === 'feedback.publish'),
    }));
    throw error;
  } finally {
    releaseSlow();
    evidence.finishedAt = new Date().toISOString();
    evidence.sourceHashes = await Promise.all(
      [
        'src/runtime/flows/feedback.ts',
        'src/runtime/flows/communication.ts',
        'src/communication/index.ts',
        'src/kernel/feedback/index.ts',
        'src/runtime/flows/execution.ts',
        'src/runtime/flows/information.ts',
        'src/kernel/information/index.ts',
        'src/kernel/memory/coordinator.ts',
        'src/communication/failures.ts',
        'scripts/kernel-feedback-smoke.ts',
      ].map(async (file) => ({
        file,
        sha256: createHash('sha256')
          .update(await readFile(resolve(file)))
          .digest('hex'),
      })),
    );
    await writeFile(file, JSON.stringify(evidence, null, 2));
    for (const server of servers.reverse()) await server.close();
    for (const runtime of runtimes.reverse()) await runtime.api.close();
  }
  return { evidenceFile: file, ...evidence };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const directory = resolve('.x-agent-next/verification', `feedback-loopback-${Date.now()}`);
  try {
    const result = await verifyFeedbackDelivery(directory);
    process.stdout.write(JSON.stringify({ ok: result.ok, evidenceFile: result.evidenceFile }) + '\n');
  } catch (error) {
    process.stderr.write(
      `Feedback smoke failed: ${error instanceof Error ? error.message : String(error)}\nEvidence: ${join(directory, 'evidence.json')}\n`,
    );
    process.exitCode = 1;
  }
}
