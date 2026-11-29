import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import {
  NodeControlBroker,
  type NodeCommandReceipt,
  type NodeControlRecord,
  type NodeHeartbeat,
} from '../../src/runtime/adapters/execution/node-broker.js';
import { attachRuntimeNodeControl } from '../../src/runtime/http.js';
import { WorkspaceNodeBroker } from '../../src/runtime/workspace-node.js';
import { runExecutionNode } from '../../src/runtime/node/runner.js';
import { NODE_EVENT_BATCH_BYTES, packNodeEvents } from '../../src/runtime/node/batches.js';
import { MAX_REPORT_ARTIFACTS } from '../../src/kernel/execution/contracts.js';
import type {
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
  WorkerPlacement,
  WorkerBridge,
} from '../../src/kernel/execution/contracts.js';
import { ArtifactStore } from '../../src/runtime/adapters/artifacts.js';
import { parseWorkerResource, readWorkerFile } from '../../src/runtime/adapters/execution/worker-resources.js';
import { stageWorkerResource } from '../../src/runtime/adapters/execution/native-tool-support.js';

const fixtures: Array<{
  root: string;
  controller: AbortController;
  running: Promise<void>;
  server: Server;
  db: KernelDatabase;
}> = [];
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.controller.abort();
    await fixture.running;
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
    fixture.db.close();
    const base = await realpath(tmpdir());
    const target = await realpath(fixture.root);
    const rel = relative(base, target);
    if (!rel || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !rel.startsWith('x-agent-kernel-node-'))
      throw new Error('Unexpected test directory');
    await rm(target, { recursive: true, force: true });
  }
});
function spec(assignmentId = 'run', nodeId = 'pc'): AssignmentExecutionSpec {
  return {
    taskId: 'task',
    workerId: 'worker',
    assignmentId,
    epoch: 1,
    placement: { nodeId, harness: 'pi' },
    modelProfileId: 'default',
    criteria: ['real evidence'],
    inputs: [{ id: 'initial-request', text: 'Read source' }],
    memory: [],
    authorization: {
      readResources: ['input'],
      writeResources: ['artifacts'],
      httpOrigins: [],
      allowMemory: true,
      allowLearning: true,
      allowDelegation: false,
      externalPeers: [],
    },
  };
}
class ControlledGateway implements WorkerGateway {
  starts: AssignmentExecutionSpec[] = [];
  inputs: string[] = [];
  stops = 0;
  missingSession = false;
  states = new Map<string, WorkerObservation>();
  capabilities() {
    return {
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: true,
      learningProposal: true,
      cooperativeStop: true,
      detachable: true,
    };
  }
  async start(value: AssignmentExecutionSpec) {
    if (this.missingSession && value.session)
      throw Object.assign(new Error('Native Session unavailable'), { code: 'SESSION_UNAVAILABLE' });
    this.starts.push(value);
    const session = {
      kind: 'native' as const,
      harness: 'pi',
      nodeId: value.placement.nodeId,
      opaqueRef: `session:${value.assignmentId}`,
      contextGeneration: 1,
    };
    this.states.set(value.assignmentId, {
      assignmentId: value.assignmentId,
      state: 'running',
      events: [],
      session,
      observedAt: new Date().toISOString(),
    });
    return {
      commandId: `start:${value.assignmentId}`,
      assignmentId: value.assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_assignment' as const,
      session,
    };
  }
  async observe(assignmentId: string) {
    return (
      this.states.get(assignmentId) ?? {
        assignmentId,
        state: 'unknown' as const,
        events: [],
        observedAt: new Date().toISOString(),
      }
    );
  }
  async deliverInput(assignmentId: string, _placement: WorkerPlacement, input: { id: string; text: string }) {
    this.inputs.push(input.text);
    return {
      commandId: input.id,
      assignmentId,
      stage: 'delivered' as const,
      scope: 'local_assignment' as const,
    };
  }
  async requestStop(assignmentId: string) {
    this.stops++;
    const prior = this.states.get(assignmentId)!;
    this.states.set(assignmentId, { ...prior, state: 'stopped' });
    return {
      commandId: `stop:${assignmentId}`,
      assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_assignment' as const,
      state: 'stopped',
    };
  }
  async detach(assignmentId: string) {
    return {
      commandId: `detach:${assignmentId}`,
      assignmentId,
      stage: 'confirmed' as const,
      scope: 'local_tracking' as const,
    };
  }
}
async function until(predicate: () => boolean | Promise<boolean>, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error('Node integration timed out');
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}
async function setup(
  options: {
    dropFirstEvents?: boolean;
    disconnectOnStartReceipt?: 'before-commit' | 'after-commit';
    harnesses?: Array<'pi' | 'dsh'>;
    beforeRun?: (root: string, broker: NodeControlBroker, gateway: ControlledGateway) => Promise<void>;
    artifactReader?: WorkerBridge['readArtifact'];
    recoverMissingSession?: (assignmentId: string) => Promise<AssignmentExecutionSpec>;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-kernel-node-'));
  await mkdir(join(root, 'input'));
  await mkdir(join(root, 'output'));
  const db = new KernelDatabase(join(root, 'host.sqlite'));
  let sequence = 0;
  const broker = new NodeControlBroker({
    records: db.repository<NodeControlRecord>('node_commands'),
    recoverMissingSession: options.recoverMissingSession,
    uow: db,
    clock: { now: () => new Date().toISOString() },
    ids: { next: () => `id-${sequence++}` },
    bridge: {
      readArtifact: options.artifactReader,
      requestMemory: async () => [],
      proposeLearning: async () => ({ id: 'candidate', state: 'pending' }),
      delegate: async () => ({ id: 'collaboration', state: 'sent' }),
    },
    toolWaitMs: 3000,
  });
  const gateway = new ControlledGateway();
  broker.heartbeat('pc', {
    bootId: 'fixture-boot',
    harnessCapabilities: { pi: gateway.capabilities() },
    agentProfiles: [{ harness: 'pi', id: 'default', revision: '1' }],
  });
  let dropped = false;
  const connectedBoots: string[] = [];
  let lastBoot = '';
  const wire: Array<{ bytes: number; observations: number; receipts: number }> = [];
  function recordBatch(body: { observations?: WorkerObservation[]; receipts?: NodeCommandReceipt[] }) {
    const batch = {
      bytes: Buffer.byteLength(JSON.stringify(body)),
      observations: body.observations?.length ?? 0,
      receipts: body.receipts?.length ?? 0,
    };
    wire.push(batch);
    if (batch.bytes > NODE_EVENT_BATCH_BYTES || batch.observations > 100 || batch.receipts > 100)
      throw new Error('Node batch exceeds count or byte contract');
  }
  const server = createServer(async (request, response) => {
    if (request.headers.authorization !== 'Bearer node-test-private-token') {
      response.writeHead(401).end();
      return;
    }
    try {
      let text = '';
      for await (const chunk of request) text += String(chunk);
      const body = JSON.parse(text || '{}');
      const route = request.url?.split('/').at(-1);
      let value: unknown;
      if (route === 'bridge') value = await broker.bridge('pc', body);
      else if (route && request.url?.includes('/file-commands/')) {
        const command = broker.listCommands().find((item) => item.id === decodeURIComponent(route));
        if (!command || command.kind !== 'tool' || command.nodeId !== 'pc') throw new Error('Unknown file command');
        value = command;
      } else if (route === 'events') {
        recordBatch(body);
        broker.receive('pc', body);
        if (options.dropFirstEvents && body.receipts?.length && !dropped) {
          dropped = true;
          response.destroy();
          return;
        }
        value = { ok: true };
      } else throw new Error('Unexpected HTTP control request');
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(value));
    } catch (error) {
      response
        .writeHead(400, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: String(error) }));
    }
  });
  const closeControl = attachRuntimeNodeControl(server, {
    authenticateNode: (id, token) => id === 'pc' && token === 'node-test-private-token',
    workspaceNodes: new WorkspaceNodeBroker(),
    watchNodeCommands: (id, notify) => {
      connectedBoots.push(lastBoot);
      return broker.watchCommands(id, notify);
    },
    takeNodeCommands: (id, sent) => broker.takeForConnection(id, sent),
    nodeHeartbeat(id, body) {
      const input = body as NodeHeartbeat;
      lastBoot = input.bootId;
      recordBatch(input);
      broker.heartbeat(id, input);
      return { ok: true };
    },
    nodeEvents(id, body) {
      const input = body as Parameters<NodeControlBroker['receive']>[1];
      recordBatch(input);
      const cut = !dropped && options.disconnectOnStartReceipt &&
        input.receipts?.some((receipt) => receipt.commandId.startsWith('node-start:'));
      if (cut && options.disconnectOnStartReceipt === 'before-commit') {
        dropped = true;
        throw new Error('Simulated disconnect before Host saved the start receipt');
      }
      broker.receive(id, input);
      if (cut) {
        dropped = true;
        throw new Error('Simulated loss after Host committed the receipt');
      }
      return { ok: true };
    },
  });
  server.once('close', closeControl);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No HTTP endpoint');
  if (options.beforeRun) await options.beforeRun(root, broker, gateway);
  const controller = new AbortController();
  const running = runExecutionNode({
    hostUrl: `http://127.0.0.1:${address.port}`,
    nodeId: 'pc',
    token: 'node-test-private-token',
    dataDir: join(root, 'node'),
    resources: { input: join(root, 'input'), artifacts: join(root, 'output') },
    artifactRoot: join(root, 'output'),
    modelProfiles: {},
    gateway,
    harnesses: options.harnesses,
    pollIntervalMs: 15,
    signal: controller.signal,
  });
  fixtures.push({ root, controller, running, server, db });
  await until(() => broker.isOnline('pc'));
  return { root, broker, gateway, controller, running, server, wire, db, connectedBoots };
}

describe('durable real HTTP execution node', () => {
  it('reports an oversized historical attachment list without blocking another Assignment on that connection', async () => {
    const { gateway, broker } = await setup();
    const large = spec('large-report');
    const neighbor = spec('independent-report');
    for (const value of [large, neighbor]) await broker.start(value);
    await until(() => gateway.starts.length === 2);
    for (const [value, count] of [[large, MAX_REPORT_ARTIFACTS + 1], [neighbor, 1]] as const) {
      const native = gateway.states.get(value.assignmentId)!;
      const report = {
        assignmentId: value.assignmentId, epoch: value.epoch, text: 'Ready', outcome: 'result' as const,
        replyId: 'reply-' + value.assignmentId, readyReported: true as const,
        artifacts: Array.from({ length: count }, (_, index) => ({
          id: 'file-' + index, taskId: value.taskId, assignmentId: value.assignmentId, name: 'file-' + index, mediaType: 'text/plain',
        })),
      };
      gateway.states.set(value.assignmentId, { ...native, state: 'result', events: [{
        id: 'event-' + value.assignmentId, type: 'reply', assignmentId: value.assignmentId, epoch: value.epoch,
        at: new Date().toISOString(), report,
      }], report });
    }
    await until(async () => !!(await broker.observe(neighbor.assignmentId, neighbor.placement)).report);
    expect((await broker.observe(neighbor.assignmentId, neighbor.placement)).report?.replyId).toBe('reply-independent-report');
    expect((await broker.observe(large.assignmentId, large.placement)).report?.issue?.kind).toBe('needs_decision');
    expect(gateway.states.get(large.assignmentId)!.report?.artifacts).toHaveLength(MAX_REPORT_ARTIFACTS + 1);
  });
  it('drains a received input still queued behind another call during graceful daemon shutdown', async () => {
    const { broker, gateway, controller, running } = await setup({});
    const value = spec('drain-input');
    await broker.start(value);
    await until(() => gateway.starts.length === 1);
    const deliver = gateway.deliverInput.bind(gateway);
    let entered = false;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    gateway.deliverInput = async (...args) => {
      entered = true;
      await blocked;
      return deliver(...args);
    };
    try {
      await broker.deliverInput(value.assignmentId, value.placement, { id: 'held', text: 'held' });
      await until(() => entered);
      await broker.deliverInput(value.assignmentId, value.placement, { id: 'later', text: 'later' });
      // This next frame reached the same socket, after the queued input.
      await broker.start(spec('independent'));
      await until(() => gateway.starts.some((dispatch) => dispatch.assignmentId === 'independent'));
      controller.abort();
    } finally {
      release();
    }
    await running;
    expect(gateway.inputs).toEqual(['held', 'later']);
    const command = broker.listCommands().find((item) => item.payload.input?.id === 'later');
    expect(command?.receipt?.stage).toBe('delivered');
  });
  it('acts on a pushed stop during a slow input and retains an input still waiting behind it', async () => {
    const { broker, gateway } = await setup({});
    const value = spec('stop-during-input');
    await broker.start(value);
    await until(() => gateway.starts.length === 1);
    let inputStarted = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const deliver = gateway.deliverInput.bind(gateway);
    gateway.deliverInput = async (...args) => {
      inputStarted = true;
      await held;
      return deliver(...args);
    };
    try {
      await broker.deliverInput(value.assignmentId, value.placement, { id: 'first', text: 'first' });
      await until(() => inputStarted);
      await broker.deliverInput(value.assignmentId, value.placement, { id: 'queued', text: 'queued' });
      await broker.requestStop(value.assignmentId, value.placement);
      await until(() => gateway.stops === 1);
      expect(gateway.inputs).toEqual([]);
    } finally {
      release();
    }
    await until(() => broker.listCommands().some((cmd) => cmd.payload.input?.id === 'queued'
      && cmd.receipt?.stage === 'unsupported'));
    expect(gateway.inputs).toEqual(['first']);
  });
  it('uses the original Harness to reconcile an interrupted input whose command contains no placement', async () => {
    const fixture = await setup({
      harnesses: ['pi', 'dsh'],
      beforeRun: async (root, broker, gateway) => {
        const base = gateway.capabilities();
        const capabilitiesFor = (placement: WorkerPlacement) => ({
          ...base,
          inputConsumption: placement.harness === 'dsh',
        });
        Object.assign(gateway, { capabilities: capabilitiesFor });
        broker.heartbeat('pc', {
          bootId: 'prior',
          harnessCapabilities: { pi: base, dsh: { ...base, inputConsumption: true } },
        });
        await mkdir(join(root, 'node'));
        const journal = new DatabaseSync(join(root, 'node', 'node-journal.sqlite'));
        try {
          journal.exec(
            'PRAGMA user_version=1; CREATE TABLE commands(id TEXT PRIMARY KEY,value TEXT NOT NULL)',
          );
          const insert = journal.prepare('INSERT INTO commands VALUES (?,?)');
          for (const harness of ['pi', 'dsh'] as const) {
            const assignment = spec('restored-' + harness);
            assignment.placement.harness = harness;
            await broker.start(assignment);
            await broker.deliverInput(assignment.assignmentId, assignment.placement, {
              id: 'additional',
              text: harness,
            });
          }
          // Both commands left the old Host. Power was lost after the additional
          // input reached the node but before it had a native delivery receipt.
          for (const command of broker.poll('pc')) {
            const input = command.kind === 'input';
            if (input) {
              insert.run(command.id, JSON.stringify({ id: command.id, command, state: 'executing' }));
              continue;
            }
            insert.run(
              command.id,
              JSON.stringify({
                id: command.id,
                command,
                state: 'finished',
                acknowledged: true,
                receipt: {
                  commandId: command.id,
                  assignmentId: command.assignmentId,
                  scope: 'local_assignment',
                  stage: 'confirmed',
                  state: 'running',
                },
              }),
            );
          }
        } finally {
          journal.close();
        }
      },
    });
    await until(() => fixture.gateway.inputs.length > 0);
    expect(fixture.gateway.inputs).toEqual(['dsh']);
    const pi = fixture.broker
      .listCommands()
      .find((command) => command.kind === 'input' && command.assignmentId === 'restored-pi');
    expect(pi?.receipt?.state).toBe('interrupted');
  });
  it('resolves a recovery artifact across the node HTTP boundary by canonical ID without a file grant or owner credential', async () => {
    let artifacts!: ArtifactStore;
    let calls = 0;
    const fixture = await setup({
      artifactReader: async (value, id) => {
        calls++;
        const artifact = artifacts.get(id);
        if (!artifact || artifact.taskId !== value.taskId) throw new Error('Artifact is outside this Task');
        return { id: artifact.id, name: artifact.name, text: await artifacts.text(id) };
      },
    });
    let next = 0;
    artifacts = new ArtifactStore(
      join(fixture.root, 'host-private-artifacts'),
      fixture.db.repository('artifacts'),
      { next: () => `canonical-${++next}` },
    );
    const artifact = await artifacts.put(
      'task',
      'previous-run',
      'draft.md',
      'Actual prior artifact on Host only; marker 314159',
    );
    const foreign = await artifacts.put('another-task', 'other-run', 'private.md', 'Other task secret');
    const value = spec();
    value.authorization = { ...value.authorization, readResources: [], writeResources: [] };
    value.recovery = {
      criteria: value.criteria,
      confirmedProgress: [],
      inputs: [],
      artifacts: [
        {
          id: artifact.id,
          taskId: artifact.taskId,
          assignmentId: artifact.assignmentId,
          name: artifact.name,
          mediaType: artifact.mediaType,
          locator: artifact.location,
          contentHash: artifact.contentHash,
        },
      ],
      unresolvedIssues: [],
      collaborations: [],
      memory: [],
      authorization: value.authorization,
    };
    await fixture.broker.start(value);
    await until(
      async () => (await fixture.broker.observe(value.assignmentId, value.placement)).state === 'running',
    );
    const address = fixture.server.address();
    if (!address || typeof address === 'string') throw new Error('No HTTP address');
    const read = (id: string, epoch = value.epoch) =>
      fetch(`http://127.0.0.1:${address.port}/v1/nodes/pc/bridge`, {
        method: 'POST',
        headers: { authorization: 'Bearer node-test-private-token', 'content-type': 'application/json' },
        body: JSON.stringify({
          requestId: `read-${id}`,
          assignmentId: value.assignmentId,
          epoch,
          kind: 'artifact_read',
          input: { id },
        }),
      });
    const response = await read(artifact.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: artifact.id,
      name: artifact.name,
      text: 'Actual prior artifact on Host only; marker 314159',
    });
    expect((await read(foreign.id)).status).toBe(400);
    expect((await read(artifact.location)).status).toBe(400);
    const before = calls;
    expect((await read(artifact.id, 0)).status).toBe(400);
    expect(calls).toBe(before);
    expect(value.authorization.readResources).toEqual([]);
  });
  it('drains more than 100 historical Assignments after restart in byte-bounded acknowledged batches without replaying them', async () => {
    const fixture = await setup({
      beforeRun: async (root, broker, gateway) => {
        await mkdir(join(root, 'node'));
        const db = new DatabaseSync(join(root, 'node', 'node-journal.sqlite'));
        db.exec('PRAGMA user_version=1; CREATE TABLE commands(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
        for (let index = 0; index < 140; index++) {
          const value = spec(`historical-${index}`);
          await broker.start(value);
          const command = broker
            .listCommands()
            .find((command) => command.assignmentId === value.assignmentId)!;
          db.prepare('INSERT INTO commands VALUES (?,?)').run(
            command.id,
            JSON.stringify({
              id: command.id,
              command,
              state: 'finished',
              acknowledged: true,
              receipt: {
                commandId: command.id,
                assignmentId: value.assignmentId,
                stage: 'confirmed',
                scope: 'local_assignment',
                state: 'result',
              },
            }),
          );
          gateway.states.set(value.assignmentId, {
            assignmentId: value.assignmentId,
            state: 'result',
            events: [],
            observedAt: new Date().toISOString(),
            report: {
              assignmentId: value.assignmentId,
              epoch: value.epoch,
              outcome: 'result',
              text: index < 110 ? 'Historical result' : 'x'.repeat(160_000),
              artifacts: [],
            },
          });
        }
        db.close();
      },
    });
    await until(
      async () => (await fixture.broker.observe('historical-139', spec().placement)).state === 'result',
      20_000,
    );
    expect(fixture.gateway.starts).toHaveLength(0);
    expect(fixture.wire.some((entry) => entry.observations === 100)).toBe(true);
    expect(
      fixture.wire.every(
        (entry) =>
          entry.bytes <= NODE_EVENT_BATCH_BYTES && entry.observations <= 100 && entry.receipts <= 100,
      ),
    ).toBe(true);
    for (let index = 0; index < 140; index++)
      expect((await fixture.broker.observe(`historical-${index}`, spec().placement)).state).toBe('result');
  });
  it('reports an oversized individual observation as an explicit decision and retains its original facts', () => {
    const value = spec();
    const original: WorkerObservation = {
      assignmentId: value.assignmentId,
      state: 'result',
      events: [],
      observedAt: new Date().toISOString(),
      report: {
        assignmentId: value.assignmentId,
        epoch: value.epoch,
        outcome: 'result',
        text: 'x'.repeat(NODE_EVENT_BATCH_BYTES + 1),
        artifacts: [],
      },
    };
    const batch = packNodeEvents([original], [], () => value);
    expect(
      Buffer.byteLength(JSON.stringify({ observations: batch.observations, receipts: batch.receipts })),
    ).toBeLessThan(NODE_EVENT_BATCH_BYTES);
    expect(batch.observations[0]!.report?.issue?.kind).toBe('needs_decision');
    expect(batch.observations[0]!.report?.outcome).not.toBe('result');
    expect(batch.originals[0]).toBe(original);
    expect(original.report!.text.length).toBe(NODE_EVENT_BATCH_BYTES + 1);
  });
  it('materializes a multi-part binary inbox file from the selected node and detects a changed source', async () => {
    const { root, broker } = await setup();
    const value = { ...spec('file-transfer', 'host'), placement: { nodeId: 'host', harness: 'pi', toolNodeId: 'pc' } };
    const workspace = join(root, 'worker-space');
    await mkdir(workspace);
    const content = Buffer.alloc(300_000, 0xab);
    const remotePath = join(root, 'input', 'material.bin');
    await writeFile(remotePath, content);
    const source = parseWorkerResource('files:inbox/material.bin');
    if (source.kind !== 'files') throw new Error('Expected a file resource');
    let mutate = false;
    let staged = 0;
    const read = () => readWorkerFile(source, true, {
      remote: async (command) => {
        const result = await broker.executeTool(value, command);
        if (mutate && command.args.offset === 0) await writeFile(remotePath, 'changed');
        return result;
      },
      exposeDirectory: false,
      active: async () => {},
      stage: (resource, name, bytes) => { staged++; return stageWorkerResource(workspace, resource, name, bytes); },
      recordText: async () => { throw new Error('Binary file entered the model text path'); },
    });
    const result = await read();
    expect(result).toEqual({ resource: 'files:inbox/material.bin', path: expect.any(String) });
    expect(isAbsolute(result.path!)).toBe(false);
    expect((await readFile(join(workspace, result.path!))).equals(content)).toBe(true);
    mutate = true;
    await expect(read()).rejects.toThrow(/changed|transfer/i);
    expect(staged).toBe(1);
  });
  it('executes endpoint files for a Host loop and reads fresh data after receipt loss', async () => {
    const { root, broker, gateway } = await setup({ dropFirstEvents: true });
    await writeFile(join(root, 'input', 'notes.md'), 'finance 42');
    const value = {
      ...spec('host-run', 'host'),
      placement: { nodeId: 'host', harness: 'pi', toolNodeId: 'pc' },
    };
    const first = (await broker.executeTool(value, {
      name: 'read_file',
      args: { resource: 'input', path: 'notes.md' },
    })) as { content: string };
    expect(first.content).toBe('finance 42');
    await writeFile(join(root, 'input', 'notes.md'), 'finance 99');
    const second = (await broker.executeTool(value, {
      name: 'read_file',
      args: { resource: 'input', path: 'notes.md' },
    })) as { content: string };
    expect(second.content).toBe('finance 99');
    expect(gateway.starts).toHaveLength(0);
    expect(broker.listCommands().filter((command) => command.kind === 'tool')).toHaveLength(2);
  });
  it('starts an entire node Harness, deduplicates input and distinguishes detach from confirmed stop', async () => {
    const { broker, gateway } = await setup();
    const value = spec();
    expect((await broker.start(value)).stage).toBe('accepted');
    await until(() => gateway.starts.length === 1);
    await until(async () => (await broker.observe('run', value.placement)).state === 'running');
    await broker.deliverInput('run', value.placement, { id: 'input-1', text: 'new requirement' });
    await broker.deliverInput('run', value.placement, { id: 'input-1', text: 'new requirement' });
    await until(() => gateway.inputs.length === 1);
    expect((await broker.detach('run', value.placement)).scope).toBe('local_tracking');
    expect(gateway.stops).toBe(0);
    expect((await broker.requestStop('run', value.placement)).stage).toBe('accepted');
    await until(() => gateway.stops === 1);
    await until(async () => (await broker.requestStop('run', value.placement)).stage === 'confirmed');
    expect(gateway.starts).toHaveLength(1);
  });
  it('retries the same stop command after the native Worker failed to stop', async () => {
    const { broker, gateway } = await setup();
    const value = spec('retry-native-stop');
    await broker.start(value);
    await until(async () => (await broker.observe(value.assignmentId, value.placement)).state === 'running');
    const stop = gateway.requestStop.bind(gateway);
    let attempts = 0;
    gateway.requestStop = async id => {
      if (++attempts === 1) throw Error('Native shutdown could not be confirmed');
      return stop(id);
    };
    const first = await broker.requestStop(value.assignmentId, value.placement);
    const command = () => broker.listCommands().find(item => item.id === first.commandId);
    await until(() => !!command()?.receipt?.error);
    expect(command()?.receipt).toMatchObject({ stage: 'accepted', error: 'Native shutdown could not be confirmed' });
    expect((await broker.observe(value.assignmentId, value.placement)).state).toBe('running');
    expect(await broker.requestStop(value.assignmentId, value.placement)).toMatchObject({ commandId: first.commandId, stage: 'accepted' });
    await until(() => command()?.receipt?.stage === 'confirmed');
    expect(await broker.requestStop(value.assignmentId, value.placement)).toMatchObject({ stage: 'confirmed', state: 'stopped' });
    expect(attempts).toBe(2);
  });
  it.each(['before-commit', 'after-commit'] as const)(
    'reconnects after a lost start receipt (%s) without starting the Worker again',
    async (disconnectOnStartReceipt) => {
      const { broker, gateway, connectedBoots } = await setup({ disconnectOnStartReceipt });
      const assignment = spec('lost-start-receipt');
      await broker.start(assignment);
      await until(() => connectedBoots.length >= 2);
      await until(() => broker.listCommands().some((command) =>
        command.id === 'node-start:' + assignment.assignmentId && command.receipt?.stage === 'confirmed',
      ));
      expect(new Set(connectedBoots).size).toBe(1);
      expect(gateway.starts.map((item) => item.assignmentId)).toEqual([assignment.assignmentId]);
      await broker.deliverInput(assignment.assignmentId, assignment.placement, { id: 'after-reconnect', text: 'Continue' });
      await until(() => gateway.inputs.length === 1);
      expect(gateway.inputs).toEqual(['Continue']);
    },
  );
  it('reconstructs a positively missing native Session from the portable recovery package on the execution node', async () => {
    const { broker, gateway } = await setup();
    gateway.missingSession = true;
    const base = spec();
    const oldRequirement = {
      id: 'owner-update',
      informationId: 'requirements:task:2',
      text: 'The owner updated the goal or completion requirements: {"goal":"Only visible to the Host","criteria":[],"response":"Use the attached notes"}',
    };
    const value = {
      ...base,
      inputs: [...base.inputs, oldRequirement],
      // Previously persisted commands used these fields for the Host's own Task goal.
      brief: 'Only visible to the Host',
      session: {
        kind: 'native' as const,
        harness: 'pi',
        nodeId: 'pc',
        opaqueRef: 'missing-native-session',
        contextGeneration: 1,
      },
      recovery: {
        goal: 'Only visible to the Host',
        criteria: base.criteria,
        confirmedProgress: ['source identified'],
        inputs: [oldRequirement],
        artifacts: [],
        unresolvedIssues: [],
        collaborations: [],
        memory: [],
        authorization: base.authorization,
      },
    };
    await broker.start(value);
    await until(() => gateway.starts.length === 1);
    expect(gateway.starts[0]!.session).toBeUndefined();
    expect(gateway.starts[0]!.recovery?.confirmedProgress).toEqual(['source identified']);
    expect(JSON.stringify(gateway.starts[0])).not.toContain('Only visible to the Host');
    expect(gateway.starts[0]!.recovery?.inputs).toContainEqual({
      ...oldRequirement,
      text: 'Use the attached notes',
    });
    await until(async () => (await broker.observe(base.assignmentId, base.placement)).state === 'running');
    await broker.deliverInput(base.assignmentId, base.placement, { ...oldRequirement, id: 'retry-input' });
    await until(() => gateway.inputs.length === 1);
    expect(gateway.inputs).toEqual(['Use the attached notes']);
  });
  it('uploads a recovered input receipt under the original Assignment while its successor is active', async () => {
    const { broker, gateway } = await setup();
    const original = spec('previous');
    const resumed = { ...spec('resumed'), epoch: 2 };
    await broker.start(original);
    await broker.start(resumed);
    await until(() => gateway.starts.length === 2);
    const receipt = {
      id: 'recovered-original-read', stage: 'read' as const, assignmentId: original.assignmentId,
      taskId: original.taskId, epoch: original.epoch, inputId: 'initial-request',
      nativeMessageId: 'original-message', nativeEntryId: 'native-item', at: new Date().toISOString(),
    };
    for (const assignment of [original, resumed])
      gateway.states.set(assignment.assignmentId, {
        ...gateway.states.get(assignment.assignmentId)!,
        state: assignment === original ? 'result' : 'running',
        inputs: [receipt],
      });
    await until(async () => (await broker.observe(original.assignmentId, original.placement)).inputs?.length === 1);
    await until(async () => (await broker.observe(resumed.assignmentId, resumed.placement)).state === 'running');
    expect((await broker.observe(original.assignmentId, original.placement)).inputs).toEqual([receipt]);
    expect((await broker.observe(resumed.assignmentId, resumed.placement)).inputs ?? []).toEqual([]);
  });
  it('requests cold materials from the Host only when the remote Harness reports a missing Session', async () => {
    const prepared: string[] = [];
    let releaseRecovery!: () => void;
    const waitingForRecovery = new Promise<void>((resolve) => { releaseRecovery = resolve; });
    const { broker, gateway } = await setup({
      recoverMissingSession: async (assignmentId) => {
        prepared.push(assignmentId);
        await waitingForRecovery;
        const original = spec(assignmentId);
        const inputs = [
          { id: 'prior', text: 'Previously approved context', role: 'reference' as const },
          ...original.inputs,
        ];
        return {
          ...original,
          inputs,
          sessionGeneration: 3,
          recovery: {
            criteria: [],
            confirmedProgress: [],
            inputs,
            artifacts: [],
            unresolvedIssues: [],
            collaborations: [],
            memory: [],
            authorization: original.authorization,
          },
        };
      },
    });
    const session = {
      kind: 'native' as const,
      harness: 'pi',
      nodeId: 'pc',
      opaqueRef: 'native-thread',
      contextGeneration: 2,
    };
    await broker.start({ ...spec('healthy'), session });
    await until(() => gateway.starts.length === 1);
    expect(prepared).toEqual([]);
    expect(gateway.starts[0]?.session).toEqual(session);
    expect(gateway.starts[0]?.recovery).toBeUndefined();
    gateway.missingSession = true;
    const observedDuringRecovery: string[] = [];
    const observe = gateway.observe.bind(gateway);
    gateway.observe = async (assignmentId) => {
      if (prepared.length) observedDuringRecovery.push(assignmentId);
      return observe(assignmentId);
    };
    try {
      await broker.start({ ...spec('missing'), session });
      await until(() => observedDuringRecovery.filter((id) => id === 'healthy').length >= 3);
      expect(observedDuringRecovery).not.toContain('missing');
    } finally {
      releaseRecovery();
    }
    await until(() => gateway.starts.length === 2);
    expect(prepared).toEqual(['missing']);
    expect(gateway.starts[1]?.session).toBeUndefined();
    expect(gateway.starts[1]?.sessionGeneration).toBe(3);
    expect(gateway.starts[1]?.inputs.map((input) => input.id)).toEqual(['prior', 'initial-request']);
  });
  it('never replays a write that was executing when the endpoint process restarted', async () => {
    let pending: Promise<unknown> | undefined;
    const fixture = await setup({
      beforeRun: async (root, broker) => {
        await writeFile(join(root, 'output', 'record.txt'), 'unchanged');
        broker.heartbeat('pc', { bootId: 'prior-boot' });
        pending = broker.executeTool(
          { ...spec('write-run', 'host'), placement: { nodeId: 'host', harness: 'pi', toolNodeId: 'pc' } },
          {
            name: 'write_file',
            args: { resource: 'artifacts', path: 'record.txt', content: 'should not replay' },
          },
        );
        void pending.catch(() => {});
        const command = broker.poll('pc')[0]!;
        expect(command.kind).toBe('tool');
        await mkdir(join(root, 'node'));
        const journal = new DatabaseSync(join(root, 'node', 'node-journal.sqlite'));
        journal.exec('PRAGMA user_version=1; CREATE TABLE commands(id TEXT PRIMARY KEY,value TEXT NOT NULL)');
        journal
          .prepare('INSERT INTO commands VALUES (?,?)')
          .run(command.id, JSON.stringify({ id: command.id, command, state: 'executing' }));
        journal.close();
      },
    });
    await expect(pending).rejects.toThrow('reconciliation');
    expect(await readFile(join(fixture.root, 'output', 'record.txt'), 'utf8')).toBe('unchanged');
    expect(await fixture.broker.pendingEffects('write-run', { nodeId: 'host', harness: 'pi' })).toBe(true);
    expect(fixture.broker.poll('pc').some((command) => command.kind === 'tool')).toBe(false);
  });
});
