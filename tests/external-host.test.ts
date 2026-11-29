import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost } from '../src/host/server.js';
import { loadConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import type { ExternalAssignment } from '../src/adapters/harness/external.js';
import type {
  HarnessAdapter,
  WorkerHandle,
  WorkerReport,
  WorkerStart,
} from '../src/adapters/harness/types.js';

type Host = Awaited<ReturnType<typeof createHost>>;
interface Invocation {
  input: WorkerStart;
  inputs: string[];
  stopRequests: number;
  complete(text: string): Promise<void>;
}
class ControlledPi implements HarnessAdapter {
  readonly kind = 'controlled-pi';
  readonly capabilities = { persistentSession: true, additionalInput: true, cooperativeStop: true };
  readonly calls: Invocation[] = [];
  async start(input: WorkerStart): Promise<WorkerHandle> {
    let resolve!: (value: WorkerReport) => void;
    const completion = new Promise<WorkerReport>((done) => {
      resolve = done;
    });
    const sessionRef = input.sessionRef ?? `controlled:${input.taskId}`;
    const call: Invocation = {
      input,
      inputs: [],
      stopRequests: 0,
      complete: async (text) => {
        await input
          .tools!.find((tool) => tool.name === 'write_artifact')!
          .execute({ path: `${input.assignmentId}.md`, text });
        resolve({ status: 'completed', text, sessionRef });
      },
    };
    this.calls.push(call);
    return {
      sessionRef,
      completion,
      addInput: async (text) => {
        call.inputs.push(text);
        return { delivery: 'queued' };
      },
      stop: async () => {
        call.stopRequests++;
        resolve({ status: 'stopped', text: 'Controlled native Worker stopped', sessionRef });
        await completion;
      },
      dispose: () => {},
    };
  }
}

interface Fixture {
  host: Host;
  config: Config;
  harness: ControlledPi;
  directory: string;
  closed: boolean;
  port: number;
}
const fixtures: Fixture[] = [];
afterEach(async () => {
  await Promise.all(
    fixtures
      .filter((fixture) => !fixture.closed)
      .map(async (fixture) => {
        await fixture.host.server.close();
        fixture.closed = true;
      }),
  );
  for (const fixture of fixtures.splice(0)) {
    const base = await realpath(tmpdir());
    const target = await realpath(fixture.directory);
    const rel = relative(base, target);
    if (
      !rel ||
      rel === '..' ||
      rel.startsWith(`..${sep}`) ||
      isAbsolute(rel) ||
      !rel.startsWith('x-agent-external-host-')
    )
      throw new Error('Unexpected external integration cleanup directory');
    await rm(target, { recursive: true, force: true });
  }
});

function options(harness: ControlledPi) {
  return {
    autoStart: false,
    harnesses: new Map<string, HarnessAdapter>([['pi', harness]]),
    decide: async ({ tasks }: { tasks: Array<{ id: string }> }) =>
      tasks.length
        ? { action: 'attach' as const, taskId: tasks[0]!.id, reason: 'Follow-up in the same known thread' }
        : {
            action: 'new' as const,
            reason: 'Authorized request',
            goal: 'PRIVATE ROUTER SUMMARY MUST NOT BE EXPORTED',
          },
  };
}

async function fixture(agentId: string): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), 'x-agent-external-host-'));
  const config = loadConfig({
    X_AGENT_ID: agentId,
    X_AGENT_OWNER_ID: `owner-${agentId}`,
    X_AGENT_TOKEN: `owner-secret-${agentId}-1234567890`,
    X_AGENT_DATA_DIR: join(directory, 'state'),
    X_AGENT_READ_ROOT: join(directory, 'input'),
    X_AGENT_WRITE_ROOT: join(directory, 'output'),
  });
  const harness = new ControlledPi();
  const host = await createHost(config, options(harness));
  await host.server.listen({ host: '127.0.0.1', port: 0 });
  const address = host.server.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  const result = { host, config, harness, directory, closed: false, port: address.port };
  fixtures.push(result);
  return result;
}
const ownerHeaders = (fixture: Fixture) => ({ authorization: `Bearer ${fixture.config.token}` });
const address = (fixture: Fixture) => `http://127.0.0.1:${fixture.port}`;

async function register(local: Fixture, remote: Fixture, allowRequests: boolean, allowDelegation: boolean) {
  const result = await local.host.server.inject({
    method: 'POST',
    url: '/v1/peers',
    headers: ownerHeaders(local),
    payload: {
      id: remote.config.agentId,
      kind: 'agent',
      endpoint: address(remote),
      token: 'external-host-shared-peer-credential',
      allowRequests,
      allowDelegation,
    },
  });
  expect(result.statusCode).toBe(200);
}

async function pair() {
  const a = await fixture('x1');
  const b = await fixture('x3');
  await register(a, b, false, true);
  await register(b, a, true, false);
  return { a, b };
}

async function exchange(a: Fixture, b: Fixture) {
  await a.host.communication.flushOutbox();
  await b.host.communication.processInbox();
  await b.host.communication.flushOutbox();
  await a.host.communication.processInbox();
}
async function eventually(predicate: () => boolean, work?: () => Promise<void>) {
  const deadline = Date.now() + 4_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('External Host integration timed out');
    await work?.();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function startExternal(a: Fixture, b: Fixture, text = 'Please prepare the approved summary') {
  const response = await a.host.server.inject({
    method: 'POST',
    url: '/v1/messages',
    headers: ownerHeaders(a),
    payload: {
      text,
      sourceId: 'whole-task-1',
      threadId: 'owner-report-thread',
      harness: `external:${b.config.agentId}`,
    },
  });
  expect(response.statusCode).toBe(200);
  const taskId = response.json().task.id as string;
  await a.host.app.tick();
  await eventually(() => a.host.store.list<ExternalAssignment>('external_worker_assignments').length === 1);
  await exchange(a, b);
  await b.host.app.tick();
  await eventually(() => b.harness.calls.length === 1);
  return { taskId, remote: b.harness.calls[0]! };
}

describe('whole-task external Worker through two real HTTP Hosts', () => {
  it('delegates Task C, protects Router-private memory, and accepts the actual returned artifact', async () => {
    const { a, b } = await pair();
    a.host.memory.learn({
      actorId: a.config.ownerId,
      key: 'preference.secret',
      text: 'PRIVATE OWNER MEMORY',
      sourceRef: 'owner:private',
    });
    a.host.memory.learn({
      actorId: a.config.ownerId,
      key: 'preference.shared',
      text: 'EXPLICITLY SHAREABLE BACKGROUND',
      sourceRef: 'owner:sharing-grant',
      allowedRecipients: ['x3'],
    });
    const { taskId, remote } = await startExternal(a, b);
    expect(a.harness.calls).toHaveLength(0);
    expect(remote.input.prompt).not.toContain('PRIVATE OWNER MEMORY');
    expect(remote.input.prompt).not.toContain('PRIVATE ROUTER SUMMARY MUST NOT BE EXPORTED');
    expect(remote.input.prompt).toContain('EXPLICITLY SHAREABLE BACKGROUND');
    const assignment = a.host.store.list<ExternalAssignment>('external_worker_assignments')[0]!;
    expect(assignment.taskId).toBe(taskId);
    expect(assignment.state).toBe('accepted');
    await remote.complete('Actual external summary version one');
    await eventually(() => b.host.app.tasks()[0]?.status === 'completed');
    await exchange(a, b);
    await eventually(() => a.host.app.task(taskId).status === 'completed');
    const artifacts = a.host.app.artifacts(taskId);
    expect(artifacts).toHaveLength(1);
    expect(await readFile(artifacts[0]!.path, 'utf8')).toBe('Actual external summary version one');
    expect(a.host.app.collaborations(taskId)).toEqual([]);
  });

  it('forwards active supplementary input and uses a new Assignment for later work on the same Task', async () => {
    const { a, b } = await pair();
    const { taskId, remote } = await startExternal(a, b);
    const firstId = a.host.store.list<ExternalAssignment>('external_worker_assignments')[0]!.id;
    const active = await a.host.server.inject({
      method: 'POST',
      url: `/v1/tasks/${taskId}/input`,
      headers: ownerHeaders(a),
      payload: { text: 'Include refunds separately', sourceId: 'active-supplement' },
    });
    expect(active.statusCode).toBe(200);
    await exchange(a, b);
    expect(remote.inputs.some((text) => text.includes('Include refunds separately'))).toBe(true);
    expect(a.host.store.list<ExternalAssignment>('external_worker_assignments')).toHaveLength(1);
    await remote.complete('First actual result');
    await eventually(() => b.host.app.tasks()[0]?.status === 'completed');
    await exchange(a, b);
    await eventually(() => a.host.app.task(taskId).status === 'completed');
    const next = await a.host.server.inject({
      method: 'POST',
      url: `/v1/tasks/${taskId}/input`,
      headers: ownerHeaders(a),
      payload: { text: 'Prepare the new comparison appendix', sourceId: 'after-completion-followup' },
    });
    expect(next.statusCode).toBe(200);
    expect(a.host.app.task(taskId).sessionRef).toBeUndefined();
    await a.host.app.tick();
    await eventually(
      () => a.host.store.list<ExternalAssignment>('external_worker_assignments').length === 2,
      () => a.host.app.tick(),
    );
    await exchange(a, b);
    await b.host.app.tick();
    await eventually(
      () => b.harness.calls.length === 2,
      () => b.host.app.tick(),
    );
    const second = b.harness.calls[1]!;
    expect(second.input.prompt).toContain('Prepare the new comparison appendix');
    const ids = a.host.store
      .list<ExternalAssignment>('external_worker_assignments')
      .map((assignment) => assignment.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids[0]).toBe(firstId);
    await second.complete('Second actual result for the new appendix');
    await eventually(() =>
      b.host.app
        .tasks()
        .some(
          (task) =>
            task.status === 'completed' && task.result === 'Second actual result for the new appendix',
        ),
    );
    await exchange(a, b);
    await eventually(() => a.host.app.task(taskId).status === 'completed');
    expect(a.host.app.task(taskId).result).toBe('Second actual result for the new appendix');
    expect(a.host.app.tasks()).toHaveLength(1);
  });

  it('keeps the remote Worker running during Host restart and recovers its already persisted result', async () => {
    const { a, b } = await pair();
    const { taskId, remote } = await startExternal(a, b);
    const sessionRef = a.host.app.task(taskId).sessionRef;
    await a.host.server.close();
    a.closed = true;
    expect(remote.stopRequests).toBe(0);
    expect(b.host.app.tasks()[0]?.status).toBe('running');
    await remote.complete('Result completed while the requesting Host was offline');
    await eventually(() => b.host.app.tasks()[0]?.status === 'completed');
    const restarted = await createHost(a.config, options(a.harness));
    a.host = restarted;
    a.closed = false;
    await restarted.server.listen({ host: '127.0.0.1', port: a.port });
    expect(restarted.app.task(taskId).status).toBe('recoverable');
    expect(restarted.app.task(taskId).sessionRef).toBe(sessionRef);
    expect(
      restarted.communication.listOutbox().some((entry) => entry.message.collaboration?.type === 'cancel'),
    ).toBe(false);
    await eventually(
      () => restarted.store.list<ExternalAssignment>('external_worker_assignments')[0]?.state === 'completed',
      async () => {
        await exchange(a, b);
      },
    );
    const resume = await restarted.server.inject({
      method: 'POST',
      url: `/v1/tasks/${taskId}/resume`,
      headers: ownerHeaders(a),
    });
    expect(resume.statusCode).toBe(200);
    await restarted.app.tick();
    await eventually(() => restarted.app.task(taskId).status === 'completed');
    expect(restarted.app.task(taskId).result).toContain('while the requesting Host was offline');
    expect(restarted.store.list<ExternalAssignment>('external_worker_assignments')).toHaveLength(1);
    expect(
      restarted.communication.listOutbox().filter((entry) => entry.message.collaboration?.type === 'request'),
    ).toHaveLength(1);
    expect(b.harness.calls).toHaveLength(1);
  });

  it('restores external adapter availability after the owner revokes and grants delegation again', async () => {
    const { a, b } = await pair();
    await register(a, b, false, false);
    const revoked = await a.host.server.inject({
      method: 'GET',
      url: '/v1/harnesses',
      headers: ownerHeaders(a),
    });
    expect(revoked.json().some((entry: { kind: string }) => entry.kind === 'external:x3')).toBe(false);
    await register(a, b, false, true);
    const restored = await a.host.server.inject({
      method: 'GET',
      url: '/v1/harnesses',
      headers: ownerHeaders(a),
    });
    expect(restored.json().some((entry: { kind: string }) => entry.kind === 'external:x3')).toBe(true);
    const { taskId } = await startExternal(a, b);
    expect(a.host.app.task(taskId).status).toBe('running');
  });
});
