import { z } from 'zod';
import type { Repository } from '../kernel/shared/ports.js';
import { nativeWorkerHarnesses } from '../kernel/shared/worker-preset.js';

const preferencesSchema = z.object({
  ordinaryHarness: z.enum(nativeWorkerHarnesses),
  complexHarness: z.enum(nativeWorkerHarnesses),
  nodeId: z.string().trim().min(1).max(500).optional(),
}).strict();

export type WorkerDispatchPreferences = z.infer<typeof preferencesSchema>;
export const defaultWorkerDispatchPreferences: Readonly<WorkerDispatchPreferences> = {
  ordinaryHarness: 'pi',
  complexHarness: 'codex',
};

const recordId = 'worker-dispatch-preferences';

export class WorkerDispatchPreferenceStore {
  constructor(
    private readonly records: Repository<{ id: string; value: WorkerDispatchPreferences }>,
    private readonly ordinaryHarness: WorkerDispatchPreferences['ordinaryHarness'] = defaultWorkerDispatchPreferences.ordinaryHarness,
  ) {}

  hasSaved(): boolean {
    return this.records.get(recordId) !== undefined;
  }

  get(): WorkerDispatchPreferences {
    return this.records.get(recordId)?.value ?? { ...defaultWorkerDispatchPreferences, ordinaryHarness: this.ordinaryHarness };
  }

  save(input: unknown, nodes: ReadonlyArray<{ id: string; roles: readonly string[] }>): WorkerDispatchPreferences {
    const preferences = preferencesSchema.parse(input);
    if (preferences.nodeId && !nodes.some(node =>
      node.id === preferences.nodeId && !node.id.startsWith('peer:') && node.roles.includes('harness')))
      throw Object.assign(new Error('所选设备不是已登记的 Worker 执行节点。'), { statusCode: 400 });
    this.records.save({ id: recordId, value: preferences });
    return preferences;
  }
}
