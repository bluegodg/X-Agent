import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type {
  ExecutionNode,
  AssignmentExecution,
  HarnessCapabilities,
  AssignmentExecutionSpec,
  SessionRegistration,
  WorkerBridge,
  WorkerGateway,
} from '../../src/kernel/execution/contracts.js';
import { ExecutionService } from '../../src/kernel/execution/service.js';
import {
  NodeControlBroker,
  type NodeControlRecord,
} from '../../src/runtime/adapters/execution/node-broker.js';
import { NativeWorkerGateway } from '../../src/runtime/adapters/execution/native-worker-gateway.js';
import type { NativeWorkController } from '../../src/runtime/adapters/execution/native-worker-port.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

const now = '2026-11-12T10:00:00.000Z';
const caps: HarnessCapabilities = {
  persistentSession: true,
  liveInput: true,
  structuredIssues: true,
  memoryRequest: true,
  learningProposal: true,
  cooperativeStop: true,
  detachable: true,
  inputConsumption: true,
  backgroundWork: true,
  subagents: true,
};
const bridge: WorkerBridge = {
  requestMemory: async () => [],
  proposeLearning: async () => ({ id: 'unused-learning', state: 'candidate' }),
  delegate: async () => ({ id: 'unused-delegation', state: 'requested' }),
};
const unusedGateway: WorkerGateway = {
  capabilities: () => caps,
  start: async () => {
    throw new Error('Metadata validation must not start a Worker');
  },
  observe: async () => {
    throw new Error('Metadata validation must not observe a Worker');
  },
  deliverInput: async () => {
    throw new Error('Metadata validation must not deliver input');
  },
  requestStop: async () => {
    throw new Error('Metadata validation must not stop a Worker');
  },
  detach: async () => {
    throw new Error('Metadata validation must not detach a Worker');
  },
};

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-control-metadata-'));
  cleanup.push(async () => {
    const base = await realpath(tmpdir());
    const target = await realpath(root);
    const rel = relative(base, target);
    if (!rel || isAbsolute(rel) || rel.startsWith('..') || !rel.startsWith('x-agent-control-metadata-'))
      throw new Error('Unsafe control metadata test cleanup');
    await rm(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return root;
}

it('uses an explicit DSH-only capability table without legacy Pi fallback in placement or transport', () => {
  const db = new KernelDatabase(':memory:');
  cleanup.push(() => db.close());
  const service = new ExecutionService({
    executions: db.assignmentExecutions<AssignmentExecution>(),
    sessions: db.repository<SessionRegistration>('sessions'),
    nodes: db.repository<ExecutionNode>('nodes'),
    uow: db,
    clock: { now: () => now },
    ids: { next: () => randomUUID() },
    gateway: unusedGateway,
    onFact: () => {},
  });
  const broker = new NodeControlBroker({
    records: db.repository<NodeControlRecord>('node_commands'),
    uow: db,
    clock: { now: () => now },
    ids: { next: () => randomUUID() },
    bridge,
  });
  // An old descriptor for Pi must not turn into a declaration of current Pi capabilities.
  service.registerNode({
    id: 'edge',
    roles: ['harness'],
    harnesses: ['pi', 'dsh'],
    resources: ['input'],
    bootId: 'boot-1',
    lastSeenAt: now,
    agentProfiles: [
      { id: 'default', revision: '1' },
      { harness: 'dsh', id: 'default', revision: '1' },
    ],
    harnessCapabilities: { dsh: caps },
  });
  broker.heartbeat('edge', { bootId: 'boot-1', harnessCapabilities: { dsh: caps } });
  expect(
    service.selectPlacement({ harness: 'pi', resources: [], agentProfileId: 'default' }),
  ).toBeUndefined();
  expect(() => broker.capabilities({ nodeId: 'edge', harness: 'pi' })).toThrow('not declared');
  expect(
    service.selectPlacement({ harness: 'dsh', resources: ['input'], agentProfileId: 'default' }),
  ).toEqual({ nodeId: 'edge', harness: 'dsh' });
  expect(broker.capabilities({ nodeId: 'edge', harness: 'dsh' })).toEqual({
    ...caps,
    inputSteer: false,
    inputFollowup: false,
    passiveContext: false,
    referenceWake: false,
  });

  // An empty new table also differs from a pre-capability Pi node.
  service.heartbeat('edge', 'boot-2', undefined, {});
  broker.heartbeat('edge', { bootId: 'boot-2', harnessCapabilities: {} });
  expect(service.selectPlacement({ harness: 'pi', resources: [] })).toBeUndefined();
  expect(service.selectPlacement({ harness: 'dsh', resources: [] })).toBeUndefined();
  expect(() => broker.capabilities({ nodeId: 'edge', harness: 'pi' })).toThrow('not declared');
  expect(() => broker.capabilities({ nodeId: 'edge', harness: 'dsh' })).toThrow('not declared');
});

it('keeps heartbeat roles, Harnesses and resources within the owner registration, including after restart', async () => {
  const root = await temporaryRoot();
  const config = runtimeConfig({
    X_AGENT_ID: `control-metadata-${randomUUID()}`,
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: 'isolated-control-metadata-owner-token',
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'input'),
  });
  const overrides = {
    decision: { decide: async () => ({ action: 'new' as const, reason: 'No task in metadata tests' }) },
    worker: () => unusedGateway,
  };
  let runtime = await createRuntime(config, overrides);
  cleanup.push(() => runtime.api.close());
  runtime.api.registerNode({
    id: 'edge',
    token: 'isolated-control-metadata-edge-token',
    roles: ['harness'],
    harnesses: ['dsh'],
    resources: ['input'],
  });
  const inflated = {
    bootId: 'edge-boot',
    roles: ['harness', 'tools'],
    harnesses: ['dsh', 'pi', 'codex'],
    resources: ['input', 'private'],
    agentProfiles: [
      { harness: 'pi', id: 'default', revision: '1' },
      { harness: 'dsh', id: 'default', revision: '3' },
    ],
    harnessCapabilities: { pi: caps, dsh: caps, codex: caps },
  };
  await runtime.api.nodeHeartbeat('edge', inflated);
  const readNode = () => runtime.services.execution.listNodes().find((node) => node.id === 'edge')!;
  expect(readNode()).toMatchObject({
    roles: ['harness'],
    harnesses: ['dsh'],
    resources: ['input'],
    agentProfiles: [{ harness: 'dsh', id: 'default', revision: '3' }],
    harnessCapabilities: { dsh: caps },
  });
  expect(Object.keys(readNode().harnessCapabilities!)).toEqual(['dsh']);
  expect(
    runtime.services.execution.selectPlacement({ harness: 'pi', resources: [], preferredNodeId: 'edge' }),
  ).toBeUndefined();
  expect(
    runtime.services.execution.selectPlacement({
      harness: 'dsh',
      resources: ['private'],
      preferredNodeId: 'edge',
    }),
  ).toBeUndefined();

  // Availability may narrow and return, but its ceiling must remain the owner's persisted registration.
  await runtime.api.nodeHeartbeat('edge', {
    ...inflated,
    harnesses: [],
    resources: [],
    agentProfiles: [],
    harnessCapabilities: {},
  });
  expect(readNode().harnesses).toEqual([]);
  expect(readNode().resources).toEqual([]);
  await runtime.api.close();
  runtime = await createRuntime(config, overrides);
  await runtime.api.nodeHeartbeat('edge', { ...inflated, bootId: 'edge-reconnected' });
  expect(readNode().roles).toEqual(['harness']);
  expect(readNode().harnesses).toEqual(['dsh']);
  expect(readNode().resources).toEqual(['input']);
  expect(Object.keys(readNode().harnessCapabilities!)).toEqual(['dsh']);
  expect(runtime.api.authenticateNode('edge', 'isolated-control-metadata-edge-token')).toBe(true);
});

function nativeSpec(harness: string): AssignmentExecutionSpec {
  return {
    taskId: 'metadata-task',
    workerId: 'metadata-worker',
    assignmentId: 'metadata-assignment',
    epoch: 1,
    placement: { nodeId: 'edge', harness },
    modelProfileId: 'default',
    agentProfileId: 'same-name',
    agentProfileRevision: '2',
    criteria: [],
    inputs: [{ id: 'initial-request', text: 'Do not start a native runtime under a mismatched grant' }],
    memory: [],
    authorization: {
      readResources: [],
      writeResources: [],
      httpOrigins: [],
      allowMemory: true,
      allowLearning: false,
      allowDelegation: false,
      externalPeers: [],
      nativeAgent: { harness, profileId: 'same-name', revision: '2', trust: 'trusted-native' },
    },
  };
}

it.each([
  { actual: 'dsh', grantHarness: 'pi', label: 'Pi grant for DSH' },
  { actual: 'pi', grantHarness: 'dsh', label: 'DSH grant for Pi' },
  { actual: 'dsh', grantHarness: undefined, label: 'legacy Pi grant for DSH' },
])('rejects $label before constructing or starting the native runtime', async ({ actual, grantHarness }) => {
  const root = await temporaryRoot();
  const runtimeFactory = vi.fn(() => {
    throw new Error('Native runtime must not be constructed');
  });
  const work: NativeWorkController = {
    register: vi.fn(),
    tools: () => [],
    observations: async () => [],
    noteInput: async () => {},
    whenIdle: async () => false,
    awaitingResult: async () => false,
    unsettled: async () => false,
    stopAssignment: async () => true,
    control: async () => {
      throw new Error('Unused work control');
    },
    close: async () => {},
  };
  const gateway = new NativeWorkerGateway({
    harness: actual,
    runtimeFactory,
    work,
    nodeId: 'edge',
    dataDir: root,
    resources: {},
    artifactRoot: join(root, 'artifacts'),
    modelProfiles: { default: {} },
    agentProfiles: { 'same-name': { id: 'same-name', revision: '2' } },
    bridge,
  });
  cleanup.push(() => gateway.close());
  const spec = nativeSpec(actual);
  spec.authorization.nativeAgent!.harness = grantHarness;
  await expect(gateway.start(spec)).rejects.toMatchObject({
    code: 'NOT_STARTED',
    message: expect.stringContaining('Harness or Profile'),
  });
  expect(runtimeFactory).not.toHaveBeenCalled();
  expect(work.register).not.toHaveBeenCalled();

  // Even within one Harness, an equal-looking or revised local profile is a separate grant boundary.
  const profileMismatch = nativeSpec(actual);
  profileMismatch.authorization.nativeAgent!.profileId = 'other-profile';
  await expect(gateway.start(profileMismatch)).rejects.toMatchObject({ code: 'NOT_STARTED' });
  const revisionMismatch = nativeSpec(actual);
  revisionMismatch.authorization.nativeAgent!.revision = '1';
  await expect(gateway.start(revisionMismatch)).rejects.toMatchObject({
    code: 'NOT_STARTED',
    message: expect.stringContaining('revision'),
  });
  expect(runtimeFactory).not.toHaveBeenCalled();
  expect(work.register).not.toHaveBeenCalled();
});
