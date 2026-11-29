import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHost } from '../src/host/server.js';
import { loadConfig } from '../src/config.js';
import type {
  HarnessAdapter,
  WorkerHandle,
  WorkerReport,
  WorkerStart,
} from '../src/adapters/harness/types.js';
import type { CommunicationMessage } from '../src/communication/index.js';

type Host = Awaited<ReturnType<typeof createHost>>;
const hosts: Host[] = [];
const directories: string[] = [];
const releases: (() => void)[] = [];

function gate(): { wait: Promise<void>; release: () => void } {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.push(release);
  return { wait, release };
}

class ControlledHarness implements HarnessAdapter {
  readonly kind = 'controlled';
  readonly capabilities = { persistentSession: true, stop: true, input: true };
  readonly starts: WorkerStart[] = [];
  readonly inputs: string[] = [];
  constructor(
    private readonly wait: Promise<void> = Promise.resolve(),
    private readonly inspect?: (input: WorkerStart) => Promise<void>,
  ) {}
  async start(input: WorkerStart): Promise<WorkerHandle> {
    this.starts.push(input);
    let stopped = false;
    let resolve!: (report: WorkerReport) => void;
    const completion = new Promise<WorkerReport>((done) => {
      resolve = done;
    });
    const sessionRef = `controlled:${input.taskId}`;
    void (async () => {
      try {
        await this.inspect?.(input);
        await this.wait;
        if (stopped) return;
        await input.tools
          ?.find((tool) => tool.name === 'write_artifact')
          ?.execute({ path: `${input.assignmentId}.md`, text: 'Verified test output' });
        resolve({ status: 'completed', text: 'Verified test output', sessionRef });
      } catch (error) {
        resolve({ status: 'failed', text: '', sessionRef, error: String(error) });
      }
    })();
    return {
      sessionRef,
      completion,
      addInput: async (text) => {
        this.inputs.push(text);
        return { delivery: 'queued' };
      },
      stop: async () => {
        stopped = true;
        resolve({ status: 'stopped', text: '', sessionRef });
      },
      dispose() {},
    };
  }
}

async function host(agentId: string, harness: HarnessAdapter): Promise<Host> {
  const root = await mkdtemp(path.join(tmpdir(), `x-agent-${agentId}-`));
  directories.push(root);
  await mkdir(path.join(root, 'input'));
  await writeFile(path.join(root, 'input', 'private.md'), `${agentId} owner private data`);
  const config = loadConfig({
    X_AGENT_ID: agentId,
    X_AGENT_OWNER_ID: `owner-${agentId}`,
    X_AGENT_TOKEN: `owner-secret-${agentId}-123456789`,
    X_AGENT_DATA_DIR: path.join(root, 'state'),
    X_AGENT_READ_ROOT: path.join(root, 'input'),
    X_AGENT_WRITE_ROOT: path.join(root, 'output'),
  });
  const result = await createHost(config, {
    autoStart: false,
    harnesses: new Map([['pi', harness]]),
    decide: async (input) =>
      input.tasks.length
        ? { action: 'attach', taskId: input.tasks[0]!.id, reason: 'Existing referenced test thread' }
        : { action: 'new', goal: input.text, reason: 'Authorized test request' },
  });
  await result.server.listen({ port: 0, host: '127.0.0.1' });
  hosts.push(result);
  return result;
}

function address(host: Host): string {
  const value = host.server.server.address();
  if (!value || typeof value === 'string') throw new Error('Host address missing');
  return `http://127.0.0.1:${value.port}`;
}

async function register(
  local: Host,
  remote: Host,
  allowRequests = false,
  allowDelegation = false,
  allowedGroupIds: string[] = [],
): Promise<void> {
  const result = await local.server.inject({
    method: 'POST',
    url: '/v1/peers',
    headers: { authorization: `Bearer ${local.app.config.token}` },
    payload: {
      id: remote.app.config.agentId,
      kind: 'agent',
      endpoint: address(remote),
      token: 'shared-peer-test-secret-1234',
      allowRequests,
      allowDelegation,
      allowedGroupIds,
    },
  });
  expect(result.statusCode).toBe(200);
}

afterEach(async () => {
  releases.splice(0).forEach((release) => release());
  await Promise.all(hosts.splice(0).map((item) => item.server.close()));
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe('actual Host communication integration', () => {
  it('serves a permitted peer request using isolated inputs and returns a result without exposing owner files', async () => {
    let privateReadDenied = false;
    let otherTaskWriteDenied = false;
    const a = await host('QA1', new ControlledHarness());
    const bHarness = new ControlledHarness(Promise.resolve(), async (input) => {
      try {
        await input.tools!.find((tool) => tool.name === 'read_file')!.execute({ path: 'private.md' });
      } catch {
        privateReadDenied = true;
      }
      try {
        await input
          .tools!.find((tool) => tool.name === 'write_artifact')!
          .execute({ path: '../unrelated-task/forged.md', text: 'must not cross Task write scope' });
      } catch {
        otherTaskWriteDenied = true;
      }
      expect(input.cwd).not.toBe(b.app.config.readRoot);
    });
    const b = await host('QA2', bHarness);
    await register(a, b);
    await register(b, a, true);
    const replies: CommunicationMessage[] = [];
    a.communication.setHandler(async (message) => {
      replies.push(message);
    });
    const unauthorized = await b.server.inject({ method: 'GET', url: '/v1/tasks' });
    expect(unauthorized.statusCode).toBe(401);
    const peerCannotUseOwnerApi = await b.server.inject({
      method: 'GET',
      url: '/v1/memory',
      headers: { authorization: 'Bearer shared-peer-test-secret-1234' },
    });
    expect(peerCannotUseOwnerApi.statusCode).toBe(401);
    a.communication.send({
      peerId: 'QA2',
      text: '帮我写总结',
      messageId: 'request-summary',
      threadId: 'human-request-topic',
    });
    expect(await a.communication.flushOutbox()).toBe(1);
    await b.communication.processInbox();
    expect(b.app.tasks()).toHaveLength(1);
    await b.app.tick();
    await vi.waitFor(() => expect(b.app.tasks()[0]?.status).toBe('completed'));
    await b.communication.flushOutbox();
    await a.communication.processInbox();
    expect(privateReadDenied).toBe(true);
    expect(otherTaskWriteDenied).toBe(true);
    expect(replies.some((message) => message.text === 'Verified test output')).toBe(true);
    expect(replies.every((message) => !message.text.includes('owner private data'))).toBe(true);
  });

  it('does not accept a group collaboration request directed at another Agent', async () => {
    const a = await host('QA1', new ControlledHarness());
    const b = await host('QA2', new ControlledHarness());
    await register(a, b);
    await register(b, a, true);
    a.communication.send({
      peerId: 'QA2',
      text: '@QA3 请处理',
      location: { kind: 'group', id: 'group', topicId: 'topic' },
      targetPeerIds: ['QA3'],
      audiencePeerIds: ['QA1', 'QA2', 'QA3'],
      collaboration: { type: 'request', id: 'not-for-QA2', goal: '帮我写总结' },
    });
    await a.communication.flushOutbox();
    await b.communication.processInbox();
    expect(b.app.tasks()).toHaveLength(0);
  });

  it('replies in an owner-approved group while withholding private roots and even Peer-authorized memory', async () => {
    const secret = 'QA1 private background: personal finance reserve 830571';
    let privateReadDenied = false;
    let memoryRequestDenied = false;
    const a = await host('QA1', new ControlledHarness());
    const bHarness = new ControlledHarness(Promise.resolve(), async (input) => {
      expect(input.prompt).not.toContain(secret);
      try {
        await input.tools!.find((tool) => tool.name === 'read_file')!.execute({ path: 'private.md' });
      } catch {
        privateReadDenied = true;
      }
      const memory = (await input.requestMemory!(
        'QA1 private background',
        'Prepare a reply visible to the approved group',
      )) as { status: string; items: unknown[] };
      expect(memory.items).toEqual([]);
      memoryRequestDenied = memory.status === 'denied';
    });
    const b = await host('QA2', bHarness);
    await register(a, b);
    await register(b, a, true, false, ['approved-finance-group']);
    b.memory.learn({
      actorId: b.app.config.ownerId,
      key: 'QA1-private-background',
      text: secret,
      sourceRef: 'owner:explicit',
      allowedRecipients: ['QA1'],
    });
    const replies: CommunicationMessage[] = [];
    a.communication.setHandler(async (message) => {
      replies.push(message);
    });
    const location = { kind: 'group' as const, id: 'approved-finance-group', topicId: 'monthly-summary' };
    const audience = ['QA1', 'QA2', 'Q-observer'];
    a.communication.send({
      peerId: 'QA2',
      text: '@QA2 请用这里的公开材料写一份总结',
      threadId: 'platform-group-thread',
      location,
      targetPeerIds: ['QA2'],
      audiencePeerIds: audience,
    });
    expect(await a.communication.flushOutbox()).toBe(1);
    await b.communication.processInbox();
    const task = b.app.tasks()[0]!;
    expect(task.publicReply).toBe(true);
    await b.app.tick();
    await vi.waitFor(() => expect(b.app.task(task.id).status).toBe('completed'));
    await b.communication.flushOutbox();
    await a.communication.processInbox();
    expect(privateReadDenied).toBe(true);
    expect(memoryRequestDenied).toBe(true);
    expect(replies).toHaveLength(2);
    for (const reply of replies) {
      expect(reply.location).toEqual(location);
      expect(reply.threadId).toBe('platform-group-thread');
      expect(reply.senderPeerId).toBe('QA2');
      expect(reply.targetPeerIds).toEqual(['QA1']);
      expect(reply.audiencePeerIds).toEqual(audience);
      expect(reply.text).not.toContain(secret);
    }
    const usage = b.memory.listUsage().filter((entry) => entry.taskId === task.id);
    expect(usage.length).toBeGreaterThanOrEqual(2);
    expect(
      usage.every((entry) => !entry.authorized && entry.status === 'denied' && entry.refs.length === 0),
    ).toBe(true);
  });

  it('consumes malformed collaboration requests and results once without creating Tasks or permanent retries', async () => {
    const a = await host('QA1', new ControlledHarness());
    const b = await host('QA2', new ControlledHarness());
    await register(a, b);
    await register(b, a, true);
    for (const collaboration of [
      { type: 'request', id: 'missing-goal' },
      { type: 'result', id: 'missing-result' },
      { type: 'not-a-business-message', id: 'unknown-kind' },
    ])
      a.communication.send({ peerId: 'QA2', text: 'Malformed business content', collaboration });
    expect(await a.communication.flushOutbox()).toBe(3);
    await b.communication.processInbox();
    expect(b.app.tasks()).toHaveLength(0);
    expect(b.app.history().filter((event) => event.type === 'invalid_collaboration')).toHaveLength(3);
    expect(b.communication.listInbox()).toHaveLength(3);
    expect(
      b.communication.listInbox().every((entry) => entry.state === 'processed' && entry.attempts === 1),
    ).toBe(true);
    expect(await b.communication.processInbox()).toBe(0);
    expect(b.communication.listInbox().every((entry) => entry.attempts === 1)).toBe(true);
    expect(b.communication.listOutbox()).toHaveLength(0);
  });

  it('separates a new unapproved group from an existing direct Thread and defaults its replies to private', async () => {
    const a = await host('QA1', new ControlledHarness());
    const b = await host('QA2', new ControlledHarness());
    await register(a, b);
    await register(b, a, true, false, ['some-other-approved-group']);
    const replies: CommunicationMessage[] = [];
    a.communication.setHandler(async (message) => {
      replies.push(message);
    });
    a.communication.send({
      peerId: 'QA2',
      text: 'Private ongoing report',
      threadId: 'same-platform-thread',
      location: { kind: 'direct', id: 'private-conversation' },
    });
    await a.communication.flushOutbox();
    await b.communication.processInbox();
    const direct = b.app.tasks()[0]!;
    a.communication.send({
      peerId: 'QA2',
      text: '@QA2 This group needs a separate report',
      threadId: 'same-platform-thread',
      location: { kind: 'group', id: 'not-approved-group', topicId: 'same-topic' },
      targetPeerIds: ['QA2'],
      audiencePeerIds: ['QA1', 'QA2', 'Q-observer'],
    });
    await a.communication.flushOutbox();
    await b.communication.processInbox();
    expect(b.app.tasks()).toHaveLength(2);
    const grouped = b.app.tasks().find((task) => task.id !== direct.id)!;
    expect(grouped.threadId).not.toBe(direct.threadId);
    expect(JSON.parse(direct.threadId)).toEqual([
      'direct',
      'private-conversation',
      '',
      'same-platform-thread',
    ]);
    expect(JSON.parse(grouped.threadId)).toEqual([
      'group',
      'not-approved-group',
      'same-topic',
      'same-platform-thread',
    ]);
    expect(grouped.publicReply).toBe(false);
    expect(b.app.inputs(direct.id)).toHaveLength(1);
    expect(b.app.inputs(grouped.id)).toHaveLength(1);
    await b.communication.flushOutbox();
    await a.communication.processInbox();
    expect(replies).toHaveLength(2);
    expect(
      replies.every(
        (reply) => reply.location.kind === 'direct' && reply.audiencePeerIds.join(',') === 'QA2,QA1',
      ),
    ).toBe(true);
  });

  it('continues an optional main task while the peer works and records late advice without reopening delivery', async () => {
    const main = gate();
    const external = gate();
    const aHarness = new ControlledHarness(main.wait);
    const bHarness = new ControlledHarness(external.wait);
    const a = await host('QA1', aHarness);
    const b = await host('QA3', bHarness);
    await register(a, b, false, true);
    await register(b, a, true);
    const created = await a.app.receive({
      text: '写一份报告',
      actorId: a.app.config.ownerId,
      sourceId: 'main',
      threadId: 'report-topic',
    });
    const taskId = created.task!.id;
    await a.app.tick();
    await vi.waitFor(() => expect(aHarness.starts).toHaveLength(1));
    const collaboration = a.app.delegate(taskId, 'QA3', '提供一些可选参考建议', false);
    await a.communication.flushOutbox();
    await b.communication.processInbox();
    await b.app.tick();
    await vi.waitFor(() => expect(bHarness.starts).toHaveLength(1));
    await b.communication.flushOutbox();
    await a.communication.processInbox();
    expect(a.app.collaborations(taskId)[0]?.status).toBe('accepted');
    main.release();
    await vi.waitFor(() => expect(a.app.task(taskId).status).toBe('completed'));
    expect(b.app.tasks()[0]?.status).toBe('running');
    external.release();
    await vi.waitFor(() => expect(b.app.tasks()[0]?.status).toBe('completed'));
    await b.communication.flushOutbox();
    await a.communication.processInbox();
    expect(a.app.collaborations(taskId).find((item) => item.id === collaboration.id)?.status).toBe(
      'completed',
    );
    expect(a.app.task(taskId).status).toBe('completed');
  });
});
