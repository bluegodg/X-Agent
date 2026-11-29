import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type { CommunicationMessage } from '../../src/communication/index.js';
import type { FeedbackIncident, FeedbackNotice } from '../../src/kernel/feedback/index.js';

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
const roots: string[] = [],
  runtimes: Runtime[] = [];
const servers: ReturnType<typeof createRuntimeHttp>[] = [];
const ownerToken = 'isolated-protocol-owner-token',
  peerToken = 'isolated-protocol-peer-token';
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
  for (const root of roots.splice(0)) {
    const target = resolve(root);
    if (!target.startsWith(resolve(tmpdir()) + sep) || !basename(target).startsWith('xagent-peer-protocol-'))
      throw new Error('Unexpected fixture cleanup target');
    await rm(target, { recursive: true, force: true });
  }
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'xagent-peer-protocol-'));
  roots.push(root);
  const config = runtimeConfig({
    X_AGENT_ID: basename(root),
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: ownerToken,
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'inbox'),
    X_AGENT_DSH_ENABLED: 'false',
  });
  const model = vi.fn(async (): Promise<never> => {
    throw new Error('Feedback must not call a model');
  });
  const overrides = { decision: { decide: model } };
  let runtime = await createRuntime(config, overrides);
  runtimes.push(runtime);
  runtime.api.registerPeer({ id: 'peer', kind: 'agent', token: peerToken });
  // A registered network owner must still not receive recursive feedback about feedback.
  runtime.api.registerPeer({ id: 'owner', kind: 'human', endpoint: 'http://127.0.0.1:9' });
  return {
    config,
    model,
    get runtime() {
      return runtime;
    },
    feedback: () => runtime.api.feedback() as { incidents: FeedbackIncident[]; notices: FeedbackNotice[] },
    message: (id: string, code = 'NETWORK_TIMEOUT'): CommunicationMessage => ({
      id: `feedback:${id}`,
      senderPeerId: 'peer',
      recipientPeerId: config.agentId,
      text: 'Remote processing is delayed.',
      threadId: 'peer-thread',
      location: { kind: 'direct', id: 'peer-channel' },
      targetPeerIds: [config.agentId],
      audiencePeerIds: ['peer', config.agentId],
      createdAt: new Date().toISOString(),
      collaboration: {
        type: 'feedback',
        incidentId: id,
        code,
        state: 'retrying',
        severity: 'warning',
        impact: 'Remote work is delayed.',
        next: 'Wait for recovery.',
      },
    }),
    http: () => {
      const server = createRuntimeHttp(runtime.api, ownerToken);
      servers.push(server);
      return server;
    },
    tick: async (count = 4) => {
      for (let n = 0; n < count; n++) await runtime.api.tick();
    },
    restart: async () => {
      await runtime.api.close();
      runtimes.splice(runtimes.indexOf(runtime), 1);
      runtime = await createRuntime(config, overrides);
      runtimes.push(runtime);
    },
  };
}
describe('shared Peer feedback protocol and local failure visibility', () => {
  it.each(['NETWORK_TIMEOUT', 'network.timeout', 'A'.repeat(101)])(
    'processes the same accepted code %s through HTTP and Flow without creating work',
    async (code) => {
      const f = await fixture(),
        message = f.message('valid', code);
      const response = await f.http().inject({
        method: 'POST',
        url: '/v1/communication/inbox',
        headers: { authorization: `Bearer ${peerToken}` },
        payload: message,
      });
      expect(response.statusCode).toBe(200);
      await f.tick();
      expect(f.runtime.services.communication.listInbox()[0]).toMatchObject({
        state: 'processed',
        attempts: 1,
      });
      expect(f.feedback().incidents).toEqual([
        expect.objectContaining({ source: 'peer_feedback', code: 'PEER_RUNTIME_FEEDBACK' }),
      ]);
      expect(f.runtime.services.tasks.list()).toEqual([]);
      expect(f.runtime.services.communication.listOutbox()).toEqual([]);
      expect(f.model).not.toHaveBeenCalled();
    },
  );

  it.each(['blank-incident', 'oversized-body', 'blank-impact', 'missing-prefix'])(
    'rejects %s before HTTP or application durable acceptance',
    async (kind) => {
      const f = await fixture(),
        message = f.message(kind);
      if (kind === 'blank-incident') message.collaboration!.incidentId = '   ';
      if (kind === 'oversized-body') message.text = 'x'.repeat(4001);
      if (kind === 'blank-impact') message.collaboration!.impact = '   ';
      if (kind === 'missing-prefix') message.id = 'plain-feedback-message';
      const response = await f.http().inject({
        method: 'POST',
        url: '/v1/communication/inbox',
        headers: { authorization: `Bearer ${peerToken}` },
        payload: message,
      });
      expect(response.statusCode).toBe(400);
      await expect(f.runtime.api.incoming('peer', message)).rejects.toThrow();
      expect(f.runtime.services.communication.listInbox()).toEqual([]);
      expect(f.model).not.toHaveBeenCalled();
    },
  );

  it('finishes a previously accepted invalid payload once, preserves its receipt across restart and shows only a local owner warning', async () => {
    const f = await fixture(),
      message = f.message('legacy-invalid');
    message.collaboration!.incidentId = '   ';
    // This simulates a durable receipt from an older version, bypassing the new application validator.
    expect(f.runtime.services.communication.receive(message, 'peer')).toMatchObject({
      status: 'received',
      duplicate: false,
    });
    await f.tick();
    const entry = f.runtime.services.communication.listInbox()[0];
    expect(entry).toMatchObject({
      state: 'failed',
      attempts: 1,
      lastError: 'Upper-layer message payload is invalid; automatic retry stopped',
    });
    expect(entry.message).toEqual(message);
    expect(entry.receivedAt).toBeTruthy();
    expect(f.feedback().incidents).toEqual([
      expect.objectContaining({
        source: 'COM',
        code: 'COM_INBOX_PROCESSING_FAILED',
        state: 'failed',
        audience: 'owner',
        requiresAction: true,
      }),
    ]);
    expect(f.runtime.services.communication.listOutbox()).toEqual([]);
    expect(f.runtime.services.communication.receive(message, 'peer').duplicate).toBe(true);
    await f.restart();
    await f.tick();
    expect(f.runtime.services.communication.listInbox()[0]).toMatchObject({ state: 'failed', attempts: 1 });
    expect(f.feedback().notices).toHaveLength(1);
    expect(f.runtime.services.communication.listOutbox()).toEqual([]);
    expect(f.runtime.services.tasks.list()).toEqual([]);
    expect(f.model).not.toHaveBeenCalled();
  });

  it('keeps an unknown feedback handler failure retryable and visible locally, then resolves after actual recovery', async () => {
    const f = await fixture();
    let fail = true;
    f.runtime.services.communication.setHandler(async () => {
      if (fail) throw new Error('secret-provider-detail');
    });
    await f.runtime.api.incoming('peer', f.message('temporary'));
    await f.tick();
    expect(f.runtime.services.communication.listInbox()[0]).toMatchObject({ state: 'received', attempts: 1 });
    expect(f.feedback().incidents).toEqual([
      expect.objectContaining({ code: 'COM_INBOX_PROCESSING_RETRY', state: 'retrying', audience: 'owner' }),
    ]);
    expect(JSON.stringify(f.feedback())).not.toContain('secret-provider-detail');
    expect(f.runtime.services.communication.listOutbox()).toEqual([]);
    fail = false;
    await new Promise((done) => setTimeout(done, 650));
    await f.tick();
    expect(f.runtime.services.communication.listInbox()[0]).toMatchObject({
      state: 'processed',
      attempts: 2,
    });
    expect(f.feedback().incidents[0].state).toBe('resolved');
    expect(f.runtime.services.communication.listOutbox()).toEqual([]);
  });

  it('preserves an explicit requester notice bound to a feedback source without mistaking it for a processing-failure echo', async () => {
    const f = await fixture(),
      message = f.message('explicit-requester-binding');
    await f.runtime.api.incoming('peer', message);
    await f.tick();
    const notice = f.runtime.services.feedback.report({
      key: 'controlled-requester-binding',
      source: 'COM',
      code: 'CONTROLLED_REQUESTER_BINDING',
      state: 'info',
      severity: 'info',
      audience: 'requester',
      peerId: 'peer',
      informationId: message.id,
      message: 'An explicit control notice follows the authenticated requester route.',
      impact: 'The notice uses the actual original private channel.',
      next: 'Review the explicit control result.',
    })!;
    f.runtime.flows.feedback!.publish(notice.latestNoticeId!);
    expect(f.runtime.services.communication.listOutbox()).toEqual([
      expect.objectContaining({
        message: expect.objectContaining({
          recipientPeerId: 'peer',
          threadId: message.threadId,
          replyTo: message.id,
          location: message.location,
          collaboration: expect.objectContaining({ code: 'CONTROLLED_REQUESTER_BINDING' }),
        }),
      }),
    ]);
    expect(f.model).not.toHaveBeenCalled();
  });

  it('applies previously accepted compatible feedback after restart while a separate invalid row reaches its own terminal state', async () => {
    const f = await fixture();
    const invalid = f.message('old-invalid');
    invalid.text = 'x'.repeat(4001);
    const compatible = f.message('old-compatible', 'network.timeout');
    f.runtime.services.communication.receive(invalid, 'peer');
    f.runtime.services.communication.receive(compatible, 'peer');
    const originalReceipt = f.runtime.services.communication.listInbox()[1].receivedAt;
    await f.restart();
    await f.tick();
    expect(f.runtime.services.communication.listInbox().map((row) => row.state)).toEqual([
      'failed',
      'processed',
    ]);
    expect(f.runtime.services.communication.listInbox()[1].receivedAt).toBe(originalReceipt);
    expect(f.feedback().incidents.map((incident) => incident.code)).toEqual([
      'COM_INBOX_PROCESSING_FAILED',
      'PEER_RUNTIME_FEEDBACK',
    ]);
    expect(f.runtime.services.communication.listOutbox()).toEqual([]);
    expect(f.model).not.toHaveBeenCalled();
  });

  it('rolls back terminal disposition when its durable owner notice cannot commit, then records both on retry', async () => {
    const f = await fixture(),
      invalid = f.message('atomic-invalid');
    invalid.collaboration!.incidentId = '   ';
    f.runtime.services.communication.receive(invalid, 'peer');
    const report = vi.spyOn(f.runtime.services.feedback, 'report').mockImplementationOnce(() => {
      throw new Error('temporary notice persistence failure');
    });
    await expect(f.runtime.services.communication.processInbox()).rejects.toThrow(
      'temporary notice persistence failure',
    );
    expect(f.runtime.services.communication.listInbox()[0]).toMatchObject({ state: 'received', attempts: 0 });
    expect(f.feedback().incidents).toEqual([]);
    report.mockRestore();
    await f.tick();
    expect(f.runtime.services.communication.listInbox()[0]).toMatchObject({ state: 'failed', attempts: 1 });
    expect(f.feedback().incidents).toEqual([
      expect.objectContaining({ code: 'COM_INBOX_PROCESSING_FAILED' }),
    ]);
    expect(f.feedback().notices).toHaveLength(1);
    expect(f.runtime.services.communication.listOutbox()).toEqual([]);
  });
});
