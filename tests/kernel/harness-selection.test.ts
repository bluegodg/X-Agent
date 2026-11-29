import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  loadDshAgentProfiles,
  dshProfileDescriptors,
  harnessProfileDescriptors,
} from '../../src/runtime/profiles.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { HarnessRouterGateway } from '../../src/runtime/adapters/execution/harness-router.js';
import { ExecutionService } from '../../src/kernel/execution/service.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { availableWorkerHarnesses, workerNodeAdvertisement } from '../../src/runtime/worker-directory.js';
import type {
  ExecutionNode,
  AssignmentExecution,
  HarnessCapabilities,
  AssignmentExecutionSpec,
  SessionRegistration,
  WorkerGateway,
} from '../../src/kernel/execution/contracts.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});
const now = '2026-11-12T00:00:00.000Z';
const capabilities: HarnessCapabilities = {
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
it('advertises only available SDK Workers with their own capabilities and profile revisions', () => {
  const configured = ['pi', 'dsh'] as const;
  expect(availableWorkerHarnesses(configured, [])).toEqual(configured);
  const harnesses = availableWorkerHarnesses(configured, [
    {
      harness: 'pi',
      enabled: true,
      status: 'unavailable',
      checkedAt: now,
      models: [],
      modelsStatus: 'unknown',
    },
    {
      harness: 'dsh',
      enabled: true,
      status: 'installed',
      checkedAt: now,
      models: [],
      modelsStatus: 'unknown',
    },
  ]);
  const requested: string[] = [];
  const advertised = workerNodeAdvertisement(
    'pc',
    {
      capabilities: (placement) => {
        requested.push(placement.harness);
        return capabilities;
      },
    },
    harnesses,
    { pi: { default: { revision: '1' } }, dsh: { writer: { revision: '2' } } },
  );
  expect(requested).toEqual(['dsh']);
  expect(advertised).toEqual({
    harnesses: ['dsh'],
    agentProfiles: [{ harness: 'dsh', id: 'writer', revision: '2' }],
    harnessCapabilities: { dsh: capabilities },
  });
});
function gateway(label: string, calls: string[], caps = capabilities): WorkerGateway {
  const receipt = (assignmentId: string) => ({
    commandId: `${label}:${assignmentId}`,
    assignmentId,
    stage: 'confirmed' as const,
    scope: 'local_assignment' as const,
  });
  return {
    capabilities: () => caps,
    start: async (spec) => {
      calls.push(`${label}:start:${spec.assignmentId}`);
      return receipt(spec.assignmentId);
    },
    observe: async (assignmentId) => {
      calls.push(`${label}:observe:${assignmentId}`);
      return { assignmentId, state: 'running', events: [], observedAt: now };
    },
    deliverInput: async (assignmentId, _p, input) => {
      calls.push(`${label}:input:${input.id}`);
      return receipt(assignmentId);
    },
    requestStop: async (assignmentId) => {
      calls.push(`${label}:stop:${assignmentId}`);
      return receipt(assignmentId);
    },
    detach: async (assignmentId) => {
      calls.push(`${label}:detach:${assignmentId}`);
      return { ...receipt(assignmentId), scope: 'local_tracking' };
    },
    pendingEffects: async (assignmentId) => {
      calls.push(`${label}:pending:${assignmentId}`);
      return label === 'dsh';
    },
  };
}
function execution() {
  const db = new KernelDatabase(':memory:');
  cleanup.push(() => db.close());
  return new ExecutionService({
    executions: db.assignmentExecutions<AssignmentExecution>(),
    sessions: db.repository<SessionRegistration>('sessions'),
    nodes: db.repository<ExecutionNode>('nodes'),
    uow: db,
    clock: { now: () => now },
    ids: { next: () => 'generated' },
    gateway: gateway('unused', []),
    onFact: () => {},
  });
}

it('loads independent native DSH profiles with local patch/plugin paths and publishes no private configuration', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-dsh-profiles-'));
  cleanup.push(async () => {
    if (!root.startsWith(join(tmpdir(), 'x-agent-dsh-profiles-'))) throw Error('Unexpected fixture path');
    await rm(root, { recursive: true, force: true });
  });
  const directory = join(root, 'config');
  await mkdir(directory);
  const file = join(directory, 'profiles.json');
  await writeFile(
    file,
    JSON.stringify({
      profiles: {
        work: {
          revision: '3',
          configDir: './private-home',
          workspaceDir: '../work',
          profile: 'sdk',
          patchPaths: ['./native.patch.yml'],
          pluginPaths: ['./managed-plugin.mjs'],
          skillPaths: ['./skills'],
          toolPolicies: [{ pattern: 'mcp_mail_*', effect: 'external', recipientArgument: 'to' }],
        },
        second: { revision: '2' },
      },
    }),
  );
  const profiles = await loadDshAgentProfiles({ dataDir: root, file, defaultId: 'work' });
  expect(profiles.work).toMatchObject({
    dshHome: join(directory, 'private-home'),
    workspaceDir: join(root, 'work'),
    patchPaths: [join(directory, 'native.patch.yml')],
    pluginPaths: [join(directory, 'managed-plugin.mjs')],
    profile: 'sdk',
  });
  expect('configDir' in profiles.work).toBe(false);
  expect(profiles.second.dshHome).toBe(join(root, 'dsh-home-second'));
  expect(dshProfileDescriptors(profiles)).toEqual([
    { harness: 'dsh', id: 'work', revision: '3', workspaceKey: expect.stringMatching(/^[a-f0-9]{64}$/) },
    { harness: 'dsh', id: 'second', revision: '2' },
  ]);
  expect(JSON.stringify(dshProfileDescriptors(profiles))).not.toMatch(
    /private|patchPaths|pluginPaths|toolPolicies|workspaceDir/,
  );
  expect(harnessProfileDescriptors('pi', { work: { revision: '3' } })).toEqual([
    { harness: 'pi', id: 'work', revision: '3' },
  ]);
  await writeFile(file, JSON.stringify({ profiles: { work: { id: 'wrong' } } }));
  await expect(loadDshAgentProfiles({ dataDir: root, file, defaultId: 'work' })).rejects.toThrow(
    'key and ID differ',
  );
  await writeFile(file, JSON.stringify({ profiles: { work: { permissions: 'danger-full-access' } } }));
  await expect(loadDshAgentProfiles({ dataDir: root, file, defaultId: 'work' })).rejects.toThrow();
});

it('keeps Pi as a compatible default and only enables DSH by explicit configuration', () => {
  const env = { X_AGENT_TOKEN: 'owner-token-dsh-profile-test' };
  expect(runtimeConfig(env)).toMatchObject({
    defaultHarness: 'pi',
    dshEnabled: false,
    dshProfileId: 'default',
    dshNativeProfile: 'sdk',
  });
  expect(runtimeConfig({ ...env, X_AGENT_WORKER_HARNESS: 'dsh' })).toMatchObject({
    defaultHarness: 'dsh',
    dshEnabled: true,
  });
  expect(runtimeConfig({ ...env, X_AGENT_DSH_PROFILES_FILE: './profiles.json' }).dshEnabled).toBe(true);
  expect(() => runtimeConfig({ ...env, X_AGENT_DSH_ENABLED: 'tru' })).toThrow('true or false');
  expect(() =>
    runtimeConfig({ ...env, X_AGENT_WORKER_HARNESS: 'dsh', X_AGENT_DSH_ENABLED: 'false' }),
  ).toThrow('must be enabled');
  expect(runtimeConfig({ ...env, X_AGENT_HOST_WORKER_ENABLED: 'false', X_AGENT_WORKER_HARNESS: 'dsh', X_AGENT_DSH_ENABLED: 'false' }))
    .toMatchObject({ hostWorkerEnabled: false, defaultHarness: 'dsh' });
  expect(() => runtimeConfig({ ...env, X_AGENT_HOST_WORKER_ENABLED: 'flase' })).toThrow();
});

it('dispatches every control and observation to the selected native adapter without falling back to Pi', async () => {
  const calls: string[] = [];
  const piCaps = { ...capabilities, backgroundWork: false, subagents: false };
  const router = new HarnessRouterGateway({ pi: gateway('pi', calls, piCaps), dsh: gateway('dsh', calls) });
  expect(router.harnesses()).toEqual(['pi', 'dsh']);
  expect(router.capabilities({ nodeId: 'host', harness: 'pi' }).backgroundWork).toBe(false);
  expect(router.capabilities({ nodeId: 'host', harness: 'dsh' }).backgroundWork).toBe(true);
  const placement = { nodeId: 'host', harness: 'dsh' };
  await router.start({ assignmentId: 'r', placement } as AssignmentExecutionSpec);
  await router.observe('r', placement);
  await router.deliverInput('r', placement, { id: 'input', text: 'source' });
  await router.requestStop('r', placement);
  expect((await router.detach('r', placement)).scope).toBe('local_tracking');
  expect(await router.pendingEffects('r', placement)).toBe(true);
  expect((await router.controlWork('r', placement, { workId: 'child', action: 'stop' })).stage).toBe(
    'unsupported',
  );
  expect(calls).toEqual([
    'dsh:start:r',
    'dsh:observe:r',
    'dsh:input:input',
    'dsh:stop:r',
    'dsh:detach:r',
    'dsh:pending:r',
  ]);
  await expect(
    router.start({
      assignmentId: 'unknown',
      placement: { nodeId: 'host', harness: 'codex' },
    } as AssignmentExecutionSpec),
  ).rejects.toMatchObject({ code: 'NOT_STARTED' });
  expect(calls.some((call) => call.startsWith('pi:'))).toBe(false);
});

it('matches placements by Harness, profile revision, explicit capability and device access together', () => {
  const service = execution();
  service.registerNode({
    id: 'host',
    roles: ['harness'],
    harnesses: ['pi', 'dsh'],
    resources: ['input'],
    lastSeenAt: now,
    bootId: 'boot',
    agentProfiles: [
      { harness: 'pi', id: 'default', revision: '1' },
      { harness: 'dsh', id: 'default', revision: '7' },
    ],
    harnessCapabilities: { pi: { ...capabilities, subagents: false }, dsh: capabilities },
  });
  const request = {
    harness: 'dsh',
    resources: ['input'],
    agentProfileId: 'default',
    agentProfileRevision: '7',
    requiredCapabilities: ['subagents'] as Array<keyof HarnessCapabilities>,
  };
  expect(service.selectPlacement(request)).toEqual({ nodeId: 'host', harness: 'dsh' });
  expect(service.selectPlacement({ ...request, harness: 'pi' })).toBeUndefined();
  expect(service.selectPlacement({ ...request, agentProfileRevision: '1' })).toBeUndefined();
  expect(service.selectPlacement({ ...request, allowedNodes: ['elsewhere'] })).toBeUndefined();
  expect(service.selectPlacement({ ...request, resources: ['private'] })).toBeUndefined();
  service.heartbeat('host', 'second-boot', [{ harness: 'dsh', id: 'default', revision: '8' }], {
    dsh: { ...capabilities, subagents: false },
  });
  expect(service.selectPlacement(request)).toBeUndefined();
  expect(service.selectPlacement({ ...request, agentProfileRevision: '8' })).toBeUndefined();
  expect(
    service.selectPlacement({ ...request, agentProfileRevision: '8', requiredCapabilities: [] }),
  ).toEqual({ nodeId: 'host', harness: 'dsh' });
});

it('does not treat legacy Pi profile metadata or unknown capabilities as DSH support', () => {
  const service = execution();
  service.registerNode({
    id: 'legacy',
    roles: ['harness'],
    harnesses: ['pi', 'dsh'],
    resources: [],
    lastSeenAt: now,
    bootId: 'old',
    agentProfiles: [{ id: 'default', revision: '1' }],
  });
  expect(
    service.selectPlacement({ harness: 'pi', resources: [], agentProfileId: 'default' }),
  ).toBeUndefined();
  expect(
    service.selectPlacement({ harness: 'dsh', resources: [], agentProfileId: 'default' }),
  ).toBeUndefined();
  expect(
    service.selectPlacement({ harness: 'pi', resources: [], requiredCapabilities: ['subagents'] }),
  ).toBeUndefined();
  expect(() =>
    service.heartbeat('legacy', 'bad', [
      { id: 'default', revision: '1' },
      { harness: 'pi', id: 'default', revision: '2' },
    ]),
  ).toThrow('duplicate');
  expect(() =>
    service.heartbeat('legacy', 'bad', undefined, {
      dsh: { ...capabilities, subagents: 'true' } as unknown as HarnessCapabilities,
    }),
  ).toThrow('Invalid Harness capability');
  expect(service.listNodes()[0].bootId).toBe('old');
});
