import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { loadPiAgentProfiles } from '../../src/runtime/profiles.js';
import {
  materializePiProfiles,
  upgradeKernelProtocol,
  FULL_SIMPLIFICATION_VERSION,
} from '../../src/runtime/upgrade.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import type { TaskService } from '../../src/kernel/tasks/index.js';
import type { Operation } from '../../src/kernel/operations/index.js';

describe('one-time internal protocol upgrade', () => {
  it('materializes old implicit extension capabilities while new profiles remain native-first', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-agent-protocol-upgrade-'));
    try {
      const fresh = await loadPiAgentProfiles({ dataDir: root });
      expect(fresh.default!.managedWork).toEqual({ jobs: false, subagents: false });
      const old = await materializePiProfiles({ dataDir: root, profiles: fresh, previousInstallation: true });
      expect(old.default!.managedWork).toEqual({ jobs: true, subagents: true });
      const restarted = await loadPiAgentProfiles({ dataDir: root, file: join(root, 'pi-profiles.json') });
      expect(restarted.default!.managedWork).toEqual(old.default!.managedWork);
      const file = join(root, 'explicit.json');
      await writeFile(file, JSON.stringify({ profiles: { default: { managedWork: { jobs: false } } } }));
      const configured = await loadPiAgentProfiles({ dataDir: root, file });
      await materializePiProfiles({ dataDir: root, file, profiles: configured, previousInstallation: true });
      expect(JSON.parse(await readFile(file, 'utf8')).profiles.default.managedWork).toEqual({
        jobs: false,
        subagents: true,
      });
    } finally {
      const actual = await realpath(root),
        scope = relative(await realpath(tmpdir()), actual);
      if (isAbsolute(scope) || scope.startsWith('..') || !scope.startsWith('x-agent-protocol-upgrade-'))
        throw Error('Unsafe fixture cleanup');
      await rm(actual, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });

  it('renames old durable intents once without replaying or changing their effect identities', () => {
    const db = new KernelDatabase(':memory:');
    try {
      const metadata = db.repository('metadata'),
        operations = db.repository<Operation>('operations');
      const old = {
        id: 'old',
        kind: 'task.evaluate',
        payload: { taskId: 'task', reportId: 'report' },
        effectKey: 'old-effect',
        state: 'uncertain',
        attempts: 1,
        createdAt: '2026-11-16T00:00:00Z',
        updatedAt: '2026-11-16T00:00:00Z',
        notBefore: '2026-11-16T00:00:00Z',
      };
      operations.save(old as Operation);
      const tasks = { followups: () => [] } as unknown as TaskService;
      upgradeKernelProtocol({ metadata, operations, tasks, uow: db });
      upgradeKernelProtocol({ metadata, operations, tasks, uow: db });
      expect(metadata.get(FULL_SIMPLIFICATION_VERSION)).toBeDefined();
      expect(operations.get('old')).toMatchObject({ ...old, kind: 'task.finalize' });
    } finally {
      db.close();
    }
  });

  it('requeues only previously acknowledged reminders with no delivery intent, once on upgrade', () => {
    const db = new KernelDatabase(':memory:');
    try {
      const metadata = db.repository('metadata');
      const operations = db.repository<Operation>('operations');
      const at = '2026-11-17T00:00:00Z';
      const ids = ['stranded', 'has-delivery', 'uncertain', 'already-sent', 'wrong-key'];
      metadata.save({ id: FULL_SIMPLIFICATION_VERSION });
      for (const id of ids) {
        operations.save({
          id,
          effectKey: id === 'wrong-key' ? 'other-operation' : `followup:${id}`,
          kind: 'followup.fire',
          payload: { followupId: id },
          state: id === 'uncertain' ? 'uncertain' : 'acknowledged',
          notBefore: at,
          attempts: 1,
          createdAt: at,
          updatedAt: at,
        });
      }
      operations.save({
        id: 'existing-delivery',
        kind: 'communication.prepare',
        effectKey: 'followup-delivery:has-delivery',
        state: 'uncertain',
        attempts: 1,
        createdAt: at,
        updatedAt: at,
        notBefore: at,
        payload: {
          taskId: 'task',
          recipientId: 'peer',
          audienceIds: ['peer'],
          text: 'Reminder',
          purpose: 'follow up',
          refs: [],
          threadId: 'thread',
        },
      });
      const tasks = {
        followups: () => ids.map((id) => ({ id, state: id === 'already-sent' ? 'sent' : 'scheduled' })),
      } as unknown as TaskService;
      const upgrade = () => upgradeKernelProtocol({ metadata, operations, tasks, uow: db });
      upgrade();
      expect(ids.map((id) => operations.get(id)!.state)).toEqual([
        'pending',
        'acknowledged',
        'uncertain',
        'acknowledged',
        'acknowledged',
      ]);
      const reopened = operations.get('stranded')!;
      operations.save({ ...reopened, state: 'acknowledged' });
      upgrade();
      expect(operations.get('stranded')?.state).toBe('acknowledged');
      expect(operations.get('existing-delivery')?.state).toBe('uncertain');
    } finally {
      db.close();
    }
  });
});
