import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { PiAgentProfile } from '../adapters/harness/pi-resources.js';
import type { Entity, Repository, UnitOfWork } from '../kernel/shared/ports.js';
import type { Operation } from '../kernel/operations/index.js';
import type { TaskService } from '../kernel/tasks/index.js';
import { writeJsonAtomic } from './adapters/atomic-json.js';

export const FULL_SIMPLIFICATION_VERSION = 'upgrade:full-simplification:2026-11-16';

/** Materialize deployment configuration once; normal Assignment assembly has no legacy branches. */
export async function materializePiProfiles(options: {
  dataDir: string;
  file?: string;
  profiles: Record<string, PiAgentProfile>;
  previousInstallation: boolean;
}): Promise<Record<string, PiAgentProfile>> {
  const configured = options.file
    ? (JSON.parse(await readFile(options.file, 'utf8')) as { profiles: Record<string, PiAgentProfile> })
    : undefined;
  const profiles = Object.fromEntries(
    Object.entries(options.profiles).map(([id, profile]) => {
      const original = configured?.profiles[id]?.managedWork;
      return [
        id,
        {
          ...profile,
          managedWork: {
            jobs: options.previousInstallation
              ? (original?.jobs ?? true)
              : (profile.managedWork?.jobs ?? false),
            subagents: options.previousInstallation
              ? (original?.subagents ?? true)
              : (profile.managedWork?.subagents ?? false),
          },
        },
      ];
    }),
  );
  await mkdir(options.dataDir, { recursive: true });
  const file = options.file ?? join(options.dataDir, 'pi-profiles.json');
  const value = configured
    ? {
        profiles: Object.fromEntries(
          Object.entries(configured.profiles).map(([id, p]) => [
            id,
            { ...p, managedWork: profiles[id]!.managedWork },
          ]),
        ),
      }
    : { profiles };
  // Configuration is already schema-validated by the loader; temporary rename avoids partial JSON.
  await writeJsonAtomic(file, JSON.stringify(value, null, 2) + '\n');
  return profiles;
}

/** Upgrade persisted names/data once. Never replay a running or uncertain side effect. */
export function upgradeKernelProtocol(options: {
  metadata: Repository<Entity>;
  operations: Repository<Operation>;
  tasks: TaskService;
  uow: UnitOfWork;
}): void {
  const followupUpgrade = 'upgrade:unsubmitted-followups:2026-11-18';
  if (!options.metadata.get(followupUpgrade)) {
    options.uow.run(() => {
      const operations = options.operations.list();
      const effectKeys = new Set(operations.map((operation) => operation.effectKey));
      const scheduled = new Set(
        options.tasks
          .followups()
          .filter((item) => item.state === 'scheduled' && !item.deliveryOperationId && !item.sentAt)
          .map((item) => item.id),
      );
      for (const operation of operations) {
        if (operation.kind !== 'followup.fire' || operation.state !== 'acknowledged') continue;
        const id = operation.payload.followupId;
        // The old handler could acknowledge a due reminder before submitting any delivery.
        if (
          operation.effectKey === `followup:${id}` &&
          scheduled.has(id) &&
          !effectKeys.has(`followup-delivery:${id}`)
        ) {
          options.operations.save({ ...operation, state: 'pending', updatedAt: new Date().toISOString() });
        }
      }
      options.metadata.save({ id: followupUpgrade });
    });
  }
  if (options.metadata.get(FULL_SIMPLIFICATION_VERSION)) return;
  options.uow.run(() => {
    for (const operation of options.operations.list()) {
      if ((operation.kind as string) === 'task.evaluate')
        options.operations.save({ ...operation, kind: 'task.finalize' } as Operation);
      if ((operation.kind as string) === 'memory.acceptance_evidence')
        options.operations.save({ ...operation, kind: 'memory.result_evidence' } as Operation);
    }
    options.metadata.save({
      id: FULL_SIMPLIFICATION_VERSION,
      completedAt: new Date().toISOString(),
    } as Entity);
  });
}
