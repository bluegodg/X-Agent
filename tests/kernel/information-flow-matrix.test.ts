import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer, type ServerResponse } from 'node:http';
import { kernelTables } from '../../src/runtime/storage/database.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
} from '../../src/kernel/execution/contracts.js';

// Physical boundaries are real HTTP sockets, SQLite, files and sequential Host restarts.
// R and Worker are deliberately controlled ports; these are not native Pi/DSH/model proofs.
type Runtime = Awaited<ReturnType<typeof createRuntime>>;
const runtimes: Runtime[] = [],
  servers: ReturnType<typeof createRuntimeHttp>[] = [],
  roots: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  for (const runtime of runtimes.splice(0)) await runtime.api.close();
  for (const directory of roots.splice(0)) {
    const target = resolve(directory),
      rel = relative(resolve(tmpdir()), target);
    if (isAbsolute(rel) || rel.startsWith('..') || !basename(target).startsWith('xagent-flow-matrix-'))
      throw Error('Unexpected matrix fixture cleanup target');
    await rm(target, { recursive: true, force: true });
  }
});

async function fixture(httpOrigins?: string) {
  const directory = await mkdtemp(join(tmpdir(), 'xagent-flow-matrix-'));
  roots.push(directory);
  await mkdir(join(directory, 'inbox'));
  const config = runtimeConfig({
    X_AGENT_ID: 'matrix-' + randomUUID(),
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: 'matrix-owner-isolated-token',
    X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
    X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
    X_AGENT_READ_ROOT: join(directory, 'inbox'),
    X_AGENT_HTTP_ORIGINS: httpOrigins,
  });
  const specs: AssignmentExecutionSpec[] = [],
    observations = new Map<string, WorkerObservation>();
  const contextReads: string[] = [];
  const worker: WorkerGateway = {
    capabilities: () => ({
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: false,
      learningProposal: false,
      cooperativeStop: true,
      detachable: true,
    }),
    start: async (spec) => {
      specs.push(structuredClone(spec));
      observations.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'result',
        observedAt: new Date().toISOString(),
        events: [],
        report: {
          assignmentId: spec.assignmentId,
          epoch: spec.epoch,
          outcome: 'result',
          handledInputIds: spec.inputs.filter((i) => i.role !== 'reference').map((i) => i.id),
          text: 'Controlled Worker completed the actual admitted input.',
          artifacts: [],
        },
      });
      return {
        commandId: 'start:' + spec.assignmentId,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      };
    },
    observe: async (id) =>
      observations.get(id) ?? {
        assignmentId: id,
        state: 'unknown',
        observedAt: new Date().toISOString(),
        events: [],
      },
    deliverInput: async (id) => ({
      commandId: 'input:' + id,
      assignmentId: id,
      stage: 'delivered',
      scope: 'local_assignment',
    }),
    requestStop: async (id) => ({
      commandId: 'stop:' + id,
      assignmentId: id,
      stage: 'confirmed',
      scope: 'local_assignment',
    }),
    detach: async (id) => ({
      commandId: 'detach:' + id,
      assignmentId: id,
      stage: 'confirmed',
      scope: 'local_tracking',
    }),
  };
  const overrides = {
    worker: () => worker,
    reviewReply: async (input: { text: string }) => input.text,
    decision: {
      decide: async (
        _input: unknown,
        tools: { readContext(resource: string): Promise<{ text: string }> },
      ) => {
        if ((_input as { information: { kind: string } }).information.kind === 'observation') {
          contextReads.push((await tools.readContext('files:inbox/profit.txt')).text);
        }
        return {
          action: 'new' as const,
          reason: 'Controlled routing fixture: independently handle admitted information',
        };
      },
    },
  };
  let runtime = await createRuntime(config, overrides);
  runtimes.push(runtime);
  const tick = async (count = 6) => {
    for (let i = 0; i < count; i++) {
      await runtime.api.tick();
      await runtime.services.operations.drain();
    }
  };
  return {
    directory,
    config,
    specs,
    contextReads,
    tick,
    get runtime() {
      return runtime;
    },
    restart: async () => {
      await runtime.api.close();
      runtimes.splice(runtimes.indexOf(runtime), 1);
      runtime = await createRuntime(config, overrides);
      runtimes.push(runtime);
    },
    http: async () => {
      const server = createRuntimeHttp(runtime.api, config.token);
      servers.push(server);
      await server.listen({ host: '127.0.0.1', port: 0 });
      const address = server.server.address();
      if (!address || typeof address === 'string') throw Error('Missing isolated HTTP address');
      return 'http://127.0.0.1:' + address.port;
    },
  };
}

describe('information-flow cross-module matrix with controlled R and Worker', () => {
  it('withdraws the local execution node on a control-only restart while retaining history, VFS and remote dispatch', async () => {
    const host = await fixture();
    expect(host.runtime.api.health()).toMatchObject({ hostWorkerEnabled: true, workerHarnesses: ['pi'] });
    host.runtime.api.createTask({ sourceId: 'before-restart', text: 'Write a welcome note' });
    await host.tick();
    const [local] = host.specs;
    expect(local.placement.nodeId).toBe(host.config.nodeId);
    const { harnessCapabilities, agentProfiles } = host.runtime.services.execution.listNodes()[0];
    host.runtime.api.registerNode({
      id: 'office', token: 'office-isolated-device-token', roles: ['harness'], resources: [],
      harnesses: ['pi'], harnessCapabilities, agentProfiles,
    });
    host.config.hostWorkerEnabled = false;
    host.config.workspaceRoots = JSON.stringify([{ path: host.config.readRoot, access: 'read' }]);
    await host.restart();
    const { api, services } = host.runtime;
    expect(api.health()).toMatchObject({ hostWorkerEnabled: false, workerHarnesses: [] });
    expect(services.execution.listNodes().map(node => node.id)).toEqual(['office']);
    expect(services.execution.getExecution(local.assignmentId).placement).toEqual(local.placement);
    expect(services.execution.workerProfile('pi', 'default', host.config.nodeId)).toBeUndefined();
    await expect(api.refreshWorkerCatalog(host.config.nodeId)).rejects.toThrow('Unknown Worker execution node');
    const disabledSelection = await fetch((await host.http()) + '/v1/tasks', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + host.config.token, 'content-type': 'application/json' },
      body: JSON.stringify({ sourceId: 'disabled-host', text: 'Run locally', nodeId: host.config.nodeId }),
    });
    expect(disabledSelection.status).toBe(400);
    expect(await disabledSelection.json()).toMatchObject({ error: expect.stringContaining('Worker Profile') });

    const workspace = await api.workspaces.register({
      name: 'Host material', nodeId: host.config.nodeId, rootPath: host.config.readRoot, access: 'read',
    });
    await writeFile(join(host.config.readRoot, 'proof.txt'), 'control-only VFS');
    const listing = await api.workspaces.execute(workspace.id, { kind: 'list', path: '.' });
    expect(listing.entries).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'proof.txt' })]));

    await api.nodeHeartbeat('office', { bootId: 'office-boot', harnessCapabilities, agentProfiles });
    const remote = api.createTask({ sourceId: 'after-restart', text: 'Prepare a second note' }) as { id: string };
    await host.tick();
    expect(services.execution.listExecutions(remote.id)).toEqual([
      expect.objectContaining({ placement: { nodeId: 'office', harness: 'pi' } }),
    ]);
    expect(api.nodePoll('office')).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'start' })]));
    expect(host.specs).toHaveLength(1);
  });

  it('resumes the existing task on its chosen device without routing heartbeats as owner messages', async () => {
    const host = await fixture();
    const url = await host.http();
    const { execution, information, tasks } = host.runtime.services;
    const harnessCapabilities = execution.listNodes().find((node) => node.id === 'host')!.harnessCapabilities;
    const post = async (path: string, body: unknown, token = host.config.token) => {
      const response = await fetch(url + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    const token = (nodeId: string) => 'isolated-test-token-' + nodeId;
    const heartbeat = (nodeId: string, bootId: string) =>
      post('/v1/nodes/' + nodeId + '/heartbeat', { bootId, harnessCapabilities }, token(nodeId));
    const poll = (nodeId: string) => post('/v1/nodes/' + nodeId + '/poll', {}, token(nodeId));
    for (const nodeId of ['laptop', 'desktop']) {
      await post('/v1/nodes', {
        id: nodeId, token: token(nodeId), roles: ['harness'], harnesses: ['pi'], resources: [],
        harnessCapabilities, agentProfiles: [{ harness: 'pi', id: 'default', revision: '1' }],
      });
    }
    const task = await post('/v1/tasks', { text: 'Resume my outline on the laptop', nodeId: 'laptop' });
    await host.tick();
    expect(tasks.get(task.id).status).toBe('waiting_device');
    const assignmentId = tasks.get(task.id).currentAssignmentId;
    const sourceIds = information.list().map((entry) => entry.id);

    // Initial connection, another pulse, and a process restart on an unrelated device.
    for (const bootId of ['desktop-first', 'desktop-first', 'desktop-restarted'])
      await heartbeat('desktop', bootId);
    await host.tick();
    expect(execution.listNodes().find((node) => node.id === 'desktop')?.bootId).toBe('desktop-restarted');
    expect(tasks.get(task.id).status).toBe('waiting_device');
    expect(await poll('desktop')).toEqual([]);
    expect(information.list().map((entry) => entry.id)).toEqual(sourceIds);
    expect(tasks.list().map((entry) => entry.id)).toEqual([task.id]);

    await heartbeat('laptop', 'laptop-first');
    await vi.waitFor(async () => {
      await host.tick(1);
      expect(await poll('laptop')).toMatchObject([
        { kind: 'start', assignmentId, payload: { spec: { taskId: task.id } } },
      ]);
    }, { timeout: 5000 });
    await heartbeat('laptop', 'laptop-first');
    expect(tasks.assignments(task.id).map((entry) => entry.id)).toEqual([assignmentId]);
    expect(information.list().map((entry) => entry.id)).toEqual(sourceIds);
    expect(tasks.list().map((entry) => entry.id)).toEqual([task.id]);
  });

  it('uses an online Worker profile first, retains offline profiles and respects the requested node when creating a task', async () => {
    const host = await fixture();
    const url = await host.http();
    const { execution, tasks } = host.runtime.services;
    const harnessCapabilities = execution.listNodes().find((node) => node.id === 'host')!.harnessCapabilities;
    const post = (path: string, body: unknown, token = host.config.token) =>
      fetch(url + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const register = async (id: string, revision: string) => {
      const response = await post('/v1/nodes', {
        id,
        token: 'node-token-for-' + id,
        roles: ['harness'],
        harnesses: ['pi'],
        resources: [],
        harnessCapabilities,
        agentProfiles: [{ harness: 'pi', id: 'field-work', revision }],
      });
      expect(response.status).toBe(200);
    };
    const create = (nodeId?: string) =>
      post('/v1/tasks', {
        text: 'Prepare the field report',
        harness: 'pi',
        agentProfileId: 'field-work',
        nodeId,
      });
    const expectRevision = async (revision: string, nodeId?: string) => {
      const response = await create(nodeId);
      expect(response.status).toBe(200);
      const task = tasks.get((await response.json()).id);
      expect(task.preferredNodeId).toBe(nodeId);
      expect(task.authorization.nativeAgent).toMatchObject({ profileId: 'field-work', revision });
    };

    await register('field-laptop', 'laptop-revision');
    expect(execution.online('field-laptop')).toBe(false);
    await expectRevision('laptop-revision');

    await register('field-desktop', 'desktop-revision');
    const heartbeat = await post(
      '/v1/nodes/field-desktop/heartbeat',
      { bootId: 'desktop-boot' },
      'node-token-for-field-desktop',
    );
    expect(heartbeat.status).toBe(200);
    expect(execution.online('field-desktop')).toBe(true);
    await expectRevision('desktop-revision');
    await expectRevision('laptop-revision', 'field-laptop');
    const count = tasks.list().length;
    expect((await create('host')).ok).toBe(false);
    expect(tasks.list()).toHaveLength(count);
  });

  it('persists the default owner, private contact and group authorizations through authenticated HTTP', async () => {
    const origin = 'https://reports.example';
    const host = await fixture(origin);
    const url = await host.http();
    const { agentId, ownerId } = host.config;
    const contact = 'colleague';
    const contactToken = 'colleague-isolated-token';
    const group = ['observer', agentId, ownerId, contact];
    host.runtime.api.registerPeer({ id: 'observer', kind: 'agent' });
    host.runtime.api.registerPeer({
      id: contact,
      kind: 'human',
      token: contactToken,
      groups: [{ id: 'team', audienceIds: group }],
    });
    host.runtime.api.setPolicy({ principalId: contact, action: 'request_task', effect: 'allow' });
    const post = async (path: string, token: string, body: unknown) => {
      const response = await fetch(url + path, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
    };
    await post('/v1/messages', host.config.token, { sourceId: 'owner-request', text: 'Owner request' });
    for (const kind of ['direct', 'group', 'group-collaboration'] as const) {
      const direct = kind === 'direct';
      await post('/v1/peer/messages', contactToken, {
        id: kind,
        senderPeerId: contact,
        recipientPeerId: agentId,
        threadId: kind,
        text: kind,
        createdAt: new Date().toISOString(),
        location: direct ? { kind: 'direct', id: contact } : { kind: 'group', id: 'team' },
        targetPeerIds: [agentId],
        audiencePeerIds: direct ? [contact, agentId] : group,
        ...(kind === 'group-collaboration'
          ? { collaboration: { type: 'request', id: 'delegation', goal: kind } }
          : {}),
      });
    }
    await host.tick();
    const { tasks, information } = host.runtime.services;
    expect(new Set(tasks.list().map((task) => task.authorization.id)).size).toBe(4);
    const authorization = (sourceId: string) => {
      const source = information.list().find((entry) => entry.sourceId === sourceId)!;
      return tasks.get(source.taskId!).authorization;
    };
    const common = {
      id: expect.any(String),
      revision: 1,
      writeScopes: ['artifacts'],
      allowedNodes: ['host'],
      nativeAgent: { profileId: 'default', revision: '1', trust: 'trusted-native' },
    };
    expect(authorization('owner-request')).toEqual({
      ...common,
      actorId: ownerId,
      readScopes: ['files:inbox', 'http:' + origin],
      allowMemory: true,
      allowRetention: true,
      allowExternal: false,
      allowedPeers: [],
      allowedAudience: [],
    });
    const contactScope = {
      ...common,
      actorId: contact,
      readScopes: [],
      allowMemory: false,
      allowRetention: false,
      allowExternal: true,
      allowedPeers: [contact],
      allowedAudience: [],
    };
    expect(authorization('direct')).toEqual(contactScope);
    expect(authorization('group')).toEqual(contactScope);
    expect(information.list().find((entry) => entry.sourceId === 'group')!.location.audienceIds).toEqual(
      group,
    );
    expect(authorization('group-collaboration')).toEqual({
      ...contactScope,
      allowedAudience: ['observer', ownerId, contact],
    });
  });

  it('commits explicit owner task creation over HTTP and rolls it back for an invalid Profile or external Peer', async () => {
    const host = await fixture();
    const endpoint = (await host.http()) + '/v1/tasks';
    host.runtime.api.registerPeer({ id: 'colleague', kind: 'human' });
    const create = (sourceId: string, selection: Record<string, string>) =>
      fetch(endpoint, {
        method: 'POST',
        headers: { authorization: `Bearer ${host.config.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          sourceId,
          text: 'Prepare a notice. I prefer short paragraphs.',
          ...selection,
        }),
      });
    const response = await create('accepted', {
      harness: 'pi',
      agentProfileId: 'default',
      nodeId: 'host',
      resultDelivery: 'together',
    });
    expect(response.status).toBe(200);
    const task = await response.json();
    expect(task).toMatchObject({
      requesterId: 'owner',
      status: 'queued',
      preferredNodeId: 'host',
      resultDelivery: 'together',
      authorization: { nativeAgent: { profileId: 'default', trust: 'trusted-native' } },
    });
    const { information, tasks, memory, operations } = host.runtime.services;
    const [source] = information.list();
    expect(source).toMatchObject({ sourceId: 'accepted', taskId: task.id, status: 'bound' });
    expect(tasks.inputs(task.id)).toEqual([expect.objectContaining({ informationId: source!.id })]);
    expect(tasks.assignments(task.id)).toEqual([
      expect.objectContaining({ id: task.currentAssignmentId, harness: 'pi' }),
    ]);
    expect(information.listSubscriptions()).toEqual([
      expect.objectContaining({ taskId: task.id, threadId: source!.threadId }),
    ]);
    expect(memory.coordinator.candidates()).toEqual([
      expect.objectContaining({ sourceRefs: [source!.sourceRef.id] }),
    ]);
    expect(operations.list().map((operation) => operation.kind)).toEqual(
      expect.arrayContaining(['information.decide', 'execution.start']),
    );

    const database = new DatabaseSync(join(host.config.dataDir, 'kernel.sqlite'), { readOnly: true });
    try {
      const committed = () =>
        Object.fromEntries(
          kernelTables.map((table) => [table, database.prepare(`SELECT * FROM ${table} ORDER BY id`).all()]),
        );
      const before = committed();
      const expectRollback = async (sourceId: string, selection: Record<string, string>) => {
        const rejected = await create(sourceId, selection);
        expect(rejected.ok).toBe(false);
        expect(await rejected.json()).toMatchObject({ error: expect.any(String) });
        expect(committed()).toEqual(before);
      };
      await expectRollback('missing-profile', { harness: 'pi', agentProfileId: 'unknown', nodeId: 'host' });
      await expectRollback('human-worker', { harness: 'external', nodeId: 'peer:colleague' });
    } finally {
      database.close();
    }
  });

  it('isolates authenticated Peers sharing one remote message ID through real HTTP, rejects altered replay, and preserves both ownerships after SQLite restart', async () => {
    const f = await fixture(),
      url = await f.http();
    const peers = ['peer-a', 'peer-b'];
    for (const id of peers) {
      f.runtime.api.registerPeer({ id, kind: 'human', token: id + '-isolated-token' });
      f.runtime.api.setPolicy({ principalId: id, action: 'request_task', effect: 'allow' });
    }
    const body = (peer: string, text: string) => ({
      id: 'same-remote-id',
      senderPeerId: peer,
      recipientPeerId: f.config.agentId,
      text,
      threadId: 'same-remote-thread',
      location: { kind: 'direct', id: peer + ':private' },
      targetPeerIds: [f.config.agentId],
      audiencePeerIds: [peer, f.config.agentId],
      createdAt: '2026-11-15T00:00:00.000Z',
    });
    const post = (peer: string, value: unknown) =>
      fetch(url + '/v1/peer/messages', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + peer + '-isolated-token', 'content-type': 'application/json' },
        body: JSON.stringify(value),
      });
    const first = body(peers[0]!, 'Private A request'),
      second = body(peers[1]!, 'Private B request');
    const responses = await Promise.all([post(peers[0]!, first), post(peers[1]!, second)]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect(await (await post(peers[0]!, first)).json()).toMatchObject({ duplicate: true });
    const changed = await post(peers[0]!, { ...first, text: 'Altered private A request' });
    expect(changed.status).toBeGreaterThanOrEqual(400);
    expect(changed.status).toBeLessThan(600);
    expect((await post(peers[0]!, { ...first, senderPeerId: peers[1] })).status).toBe(403);
    await f.tick();
    const tasks = f.runtime.services.tasks.list();
    expect(tasks).toHaveLength(2);
    expect(tasks.map((t) => t.requesterId).sort()).toEqual(peers);
    expect(tasks.every((t) => t.status === 'completed')).toBe(true);
    expect(f.specs).toHaveLength(2);
    for (const task of tasks) {
      const inputs = f.runtime.services.tasks.inputs(task.id);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]!.text).toBe(task.requesterId === 'peer-a' ? first.text : second.text);
    }
    const information = f.runtime.services.information.list();
    expect(information).toHaveLength(2);
    expect(new Set(information.map((i) => i.id)).size).toBe(2);
    const ids = tasks.map((t) => t.id).sort();
    await servers.pop()!.close();
    await f.restart();
    await f.tick();
    expect(
      f.runtime.services.tasks
        .list()
        .map((t) => t.id)
        .sort(),
    ).toEqual(ids);
    expect(f.runtime.services.communication.listInbox()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          state: 'processed',
          message: expect.objectContaining({ senderPeerId: 'peer-a' }),
        }),
        expect.objectContaining({
          state: 'processed',
          message: expect.objectContaining({ senderPeerId: 'peer-b' }),
        }),
      ]),
    );
    expect(f.specs).toHaveLength(2);
  });

  it.each([{ enabled: false, readStatus: 200 }, { enabled: true, readStatus: 503 }])(
    'retains the updated observation rule when the previous network read returns $readStatus', async ({ enabled, readStatus }) => {
      const source = createServer();
      await new Promise<void>(done => source.listen(0, '127.0.0.1', done));
      try {
        const address = source.address();
        if (!address || typeof address === 'string') throw Error('Expected an HTTP port');
        const origin = 'http://127.0.0.1:' + address.port;
        const host = await fixture(origin);
        const endpoint = (await host.http()) + '/v1/observations';
        const register = (enabled: boolean, instruction: string) => fetch(endpoint, {
          method: 'POST',
          headers: { authorization: 'Bearer ' + host.config.token, 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'changing', kind: 'http', resource: origin, intervalMs: 1000, instruction, enabled }),
        });
        expect((await register(true, 'Read the old instruction')).status).toBe(200);
        const reading = new Promise<ServerResponse>(done => source.once('request', (_, response) => done(response)));
        const polling = host.runtime.services.observations.poll();
        const response = await Promise.race([
          reading,
          polling.then(() => { throw Error('Observation completed before the HTTP source received the request'); }),
        ]);
        const saved = await register(enabled, 'Use the new instruction');
        expect(saved.status).toBe(200);
        const updated = await saved.json();
        response.writeHead(readStatus).end('old response');
        await polling;
        expect(host.runtime.services.observations.list()).toEqual([updated]);
        expect(host.runtime.services.information.list()).toEqual([]);
        expect(host.runtime.services.feedback.snapshot().incidents.some(item => item.key === 'watch:changing')).toBe(false);
      } finally {
        source.closeAllConnections();
        await new Promise<void>(done => source.close(() => done()));
      }
    },
  );

  it('persists a real file observation fingerprint across Host restart, suppresses unchanged work, then resumes the same subscribed Task for changed material', async () => {
    const f = await fixture();
    await writeFile(join(f.directory, 'inbox/profit.txt'), 'Profit: 11');
    f.runtime.api.observe({
      id: 'profit-watch',
      kind: 'files',
      resource: 'profit',
      intervalMs: 1000,
      instruction: 'Summarize each changed financial material',
    });
    await f.tick();
    const initial = f.runtime.services.tasks.list();
    expect(initial).toHaveLength(1);
    expect(initial[0]!.status).toBe('completed');
    expect(f.contextReads).toEqual(['Profit: 11']);
    expect(f.specs).toHaveLength(1);
    const firstInfo = f.runtime.services.information.list()[0]!;
    expect(firstInfo).toMatchObject({ kind: 'observation', sourceId: 'watch:profit-watch:1' });
    await f.restart();
    await new Promise((resolve) => setTimeout(resolve, 1050));
    await f.tick();
    expect(f.runtime.services.information.list()).toHaveLength(1);
    expect(f.specs).toHaveLength(1);
    await writeFile(join(f.directory, 'inbox/profit.txt'), 'Profit: 19');
    await new Promise((resolve) => setTimeout(resolve, 1050));
    await f.tick();
    const infos = f.runtime.services.information.list();
    expect(infos).toHaveLength(2);
    expect(infos.some((i) => i.sourceId === 'watch:profit-watch:2' && i.text.includes('Profit: 19'))).toBe(
      true,
    );
    expect(f.runtime.services.tasks.list().map((t) => t.id)).toEqual([initial[0]!.id]);
    expect(f.specs).toHaveLength(2);
    expect(f.specs[1]!.taskId).toBe(initial[0]!.id);
    expect(f.specs[1]!.inputs.some((i) => i.text.includes('Profit: 19'))).toBe(true);
    expect(f.runtime.services.tasks.get(initial[0]!.id).status).toBe('completed');
  });
});
