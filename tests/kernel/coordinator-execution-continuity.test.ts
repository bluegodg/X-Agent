import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import type { CoordinatorDriver, CoordinatorSession } from '../../src/kernel/coordinator/index.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import type { WorkerGateway } from '../../src/kernel/execution/contracts.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'x-router-continuity-'));
  cleanup.push(async () => {
    const bounded = relative(tmpdir(), directory);
    if (isAbsolute(bounded) || bounded.startsWith('..') || !bounded.startsWith('x-router-continuity-'))
      throw Error('Unsafe cleanup');
    await rm(directory, { recursive: true, force: true });
  });
  const refs: string[] = [];
  const driver: CoordinatorDriver = {
    run: async (input) => {
      const sessionRef = input.sessionRef ?? `fixture-router:${input.sessionId}:${refs.length}`;
      refs.push(sessionRef);
      await input.onSession(sessionRef);
      await input.beforeModelRequest?.();
      return { sessionRef, text: JSON.stringify({ action: 'new', complexity: 'ordinary', reason: 'Independent owner work' }) };
    },
    close: async () => {},
  };
  const gateway: WorkerGateway = {
    capabilities: () => ({
      persistentSession: true,
      liveInput: true,
      structuredIssues: true,
      memoryRequest: false,
      learningProposal: false,
      cooperativeStop: true,
      detachable: true,
    }),
    start: async (spec) => ({
      commandId: spec.assignmentId,
      assignmentId: spec.assignmentId,
      stage: 'confirmed',
      scope: 'local_assignment',
    }),
    observe: async (assignmentId) => ({
      assignmentId,
      state: 'running',
      events: [],
      observedAt: new Date().toISOString(),
    }),
    deliverInput: async (assignmentId, _placement, input) => ({
      commandId: input.id,
      assignmentId,
      stage: 'delivered',
      scope: 'local_assignment',
    }),
    requestStop: async (assignmentId) => ({
      commandId: assignmentId,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_assignment',
    }),
    detach: async (assignmentId) => ({
      commandId: assignmentId,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_tracking',
    }),
  };
  const start = () =>
    createRuntime(
      runtimeConfig({
        X_AGENT_ID: 'continuity-owner-agent',
        X_AGENT_OWNER_ID: 'owner',
        X_AGENT_TOKEN: 'continuity-private-token',
        X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
        X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
        X_AGENT_READ_ROOT: join(directory, 'inbox'),
        X_AGENT_PROVIDER: 'fixture',
        X_AGENT_MODEL: 'fixture',
      }),
      {
        coordinatorDriver: driver,
        worker: () => gateway,
        coordination: async () => ({ summary: 'No additional fixture action', actions: [] }),
      },
    );
  let runtime = await start();
  cleanup.push(() => runtime.api.close());
  const route = async (id: string) => {
    const prior = refs.length;
    await runtime.api.receive({ sourceId: id, threadId: id, text: `Independent owner request ${id}` });
    for (let i = 0; i < 100; i++) {
      await runtime.api.tick();
      await new Promise<void>((done) => setImmediate(done));
      const current = runtime.services.coordinator.snapshot();
      if (refs.length > prior && current.turns.at(-1)?.state === 'completed') return;
    }
    throw Error('Fixture routing turn did not complete');
  };
  const session = () =>
    runtime.services.coordinator.snapshot().sessions.find((item) => item.scopeKey === 'owner-main')!;
  const restart = async (beforeOpen?: (file: string) => void) => {
    await runtime.api.close();
    beforeOpen?.(join(directory, 'state', 'kernel.sqlite'));
    runtime = await start();
  };
  return {
    get runtime() {
      return runtime;
    },
    refs,
    route,
    session,
    restart,
  };
}

describe('Router continuity across execution-only changes', () => {
  it.each(['node', 'profile'] as const)(
    'keeps its main native Session after a Worker %s change',
    async (change) => {
      const f = await fixture();
      await f.route('first');
      const before = f.session();
      if (change === 'node')
        f.runtime.api.registerNode({
          id: 'unused-offline-tools',
          token: 'unused-device-private-token',
          roles: ['tools'],
          resources: [],
          harnesses: [],
        });
      else {
        const host = f.runtime.services.execution.listNodes().find((node) => node.id === 'host')!;
        f.runtime.services.execution.registerNode({
          ...host,
          agentProfiles: host.agentProfiles?.map((profile) => ({ ...profile, revision: 'worker-profile-2' })),
        });
      }
      await f.route('second');
      const after = f.session();
      expect(after.generation).toBe(before.generation);
      expect(after.nativeRef).toBe(before.nativeRef);
      expect(f.refs[1]).toBe(f.refs[0]);
      // The projection excludes execution configuration, never real Router access changes.
      f.runtime.api.setPolicy({
        id: 'restrict-router-read',
        principalId: 'owner',
        action: 'read_context',
        effect: 'deny',
        resourcePrefix: 'files:inbox/private',
      });
      await f.route('after-policy');
      expect(f.session().generation).toBeGreaterThan(after.generation);
      expect(f.session().nativeRef).not.toBe(after.nativeRef);
    },
  );
});

describe('group routing audience continuity', () => {
  it.each([false, true])(
    'reuses the same native history across audience reorder after restart, legacy=%s',
    async (legacy) => {
      const host = await fixture();
      const agentId = 'continuity-owner-agent';
      const registerAudience = (members: string[]) =>
        host.runtime.api.registerPeer({
          id: 'alice',
          kind: 'human',
          groups: [{ id: 'team', audienceIds: members }],
        });
      const message = async (id: string, audiencePeerIds: string[]) => {
        await host.runtime.api.incoming('alice', {
          id,
          senderPeerId: 'alice',
          recipientPeerId: agentId,
          location: { kind: 'group', id: 'team', topicId: 'weekly' },
          threadId: id,
          targetPeerIds: [agentId],
          audiencePeerIds,
          text: `Separate work request ${id}`,
          createdAt: new Date().toISOString(),
        });
        await host.runtime.services.communication.processInbox();
        const info = host.runtime.services.information.list().find((item) => item.sourceId === id)!;
        await host.runtime.flows.information.decide(info.id);
        const snapshot = host.runtime.services.coordinator.snapshot();
        const turn = snapshot.turns.at(-1)!;
        expect(turn).toMatchObject({ state: 'completed', access: { audienceIds: audiencePeerIds } });
        return snapshot.sessions.find((session) => session.id === turn.sessionId)!;
      };
      const initial = [agentId, 'bob', 'alice'];
      const reordered = ['alice', agentId, 'bob'];
      registerAudience(initial);
      const first = await message('first-in-group', initial);
      await host.restart(
        legacy
          ? (file) => {
              const database = new KernelDatabase(file);
              try {
                const sessions = database.repository<CoordinatorSession>('coordinator_sessions');
                // Captured from the pre-canonical Host with this fixture's [bob, alice] external audience.
                sessions.save({
                  ...first,
                  fingerprint: '3493fa79e0b09f00a468fb8c13e33f2af0cbb05163a8ba554016cbcff8ef9c1d',
                });
              } finally {
                database.close();
              }
            }
          : undefined,
      );
      const next = await message('reordered-group', reordered);
      expect(next).toMatchObject({ id: first.id, generation: first.generation, nativeRef: first.nativeRef });
      const changed = ['alice', agentId, 'carol'];
      registerAudience(changed);
      const isolated = await message('changed-group', changed);
      expect(isolated.scopeKey).not.toBe(first.scopeKey);
      expect(isolated.id).not.toBe(first.id);
      expect(isolated.nativeRef).not.toBe(first.nativeRef);
      // A real authorization change still starts fresh history even with exactly the same audience.
      registerAudience(reordered);
      host.runtime.api.setPolicy({
        id: 'restrict-alice',
        principalId: 'alice',
        action: 'read_context',
        effect: 'deny',
      });
      const restricted = await message('restricted-group', reordered);
      expect(restricted.id).toBe(first.id);
      expect(restricted.generation).toBe(first.generation + 1);
      expect(restricted.nativeRef).not.toBe(first.nativeRef);
    },
  );
});
