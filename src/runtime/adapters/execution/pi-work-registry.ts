import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { writeJsonAtomic } from '../atomic-json.js';

export type PiWorkState = 'active' | 'stopping' | 'completed' | 'failed' | 'stopped' | 'unknown';
export interface PiWorkOwner {
  taskId: string;
  assignmentId: string;
  epoch: number;
  workerId?: string;
  sessionRef?: string;
  sessionGeneration?: number;
}
export interface PiWorkWake {
  stage: 'pending' | 'queued' | 'read' | 'withdrawn';
  generation?: number;
  inputId?: string;
  nativeMessageId?: string;
  reason?: string;
}
export interface PiWorkRecord extends PiWorkOwner {
  id: string;
  nodeId: string;
  kind: 'job' | 'subagent';
  source: 'managed' | 'registered';
  state: PiWorkState;
  parentId?: string;
  label?: string;
  ref?: string;
  attachment: 'attached' | 'handed_off';
  handoffReason?: string;
  createdAt: string;
  updatedAt: string;
  settledAt?: string;
  result?: {
    text?: string;
    error?: string;
    exitCode?: number | null;
    signal?: string | null;
    outputFile?: string;
  };
  /** Stable result identity. The parent must deduplicate this identity across retries. */
  deliveryId: string;
  resultWake?: PiWorkWake;
  wakeHistory?: Array<PiWorkWake & { at: string }>;
  resultDelivery?: 'inline' | 'wake';
  process?: { pid: number; startedAt: string; command: string; cwd: string };
  timeoutAt?: string;
  reconciliation?: {
    disposition: 'completed' | 'failed' | 'stopped' | 'not_executed';
    summary: string;
    at: string;
  };
}
export const piWorkTerminal = (state: PiWorkState): boolean =>
  ['completed', 'failed', 'stopped'].includes(state);

/** Harness-owned facts only. Neither this registry nor its callbacks decide a business Task's outcome. */
export class PiWorkRegistry {
  private readonly records = new Map<string, PiWorkRecord>();
  private readonly ready: Promise<void>;
  private writes: Promise<void> = Promise.resolve();
  constructor(
    readonly dataDir: string,
    readonly nodeId: string,
  ) {
    this.ready = this.load();
  }
  private directory(): string {
    return join(this.dataDir, 'pi-managed-work');
  }
  private path(id: string): string {
    return join(this.directory(), createHash('sha256').update(id).digest('hex') + '.json');
  }
  private async load(): Promise<void> {
    await mkdir(this.directory(), { recursive: true });
    for (const name of await readdir(this.directory())) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const journal = JSON.parse(await readFile(join(this.directory(), name), 'utf8')) as {
        version: number;
        work: PiWorkRecord;
      };
      if (journal.version !== 1) throw Error('Unsupported managed work assignment journal format');
      const record = journal.work;
      if (
        !record.id ||
        record.nodeId !== this.nodeId ||
        this.path(record.id) !== join(this.directory(), name) ||
        !record.taskId ||
        !record.assignmentId ||
        !Number.isInteger(record.epoch)
      )
        throw Error('Managed work journal identity is invalid');
      if (record.state === 'active' || record.state === 'stopping') {
        record.state = 'unknown';
        record.updatedAt = new Date().toISOString();
        record.result = {
          ...record.result,
          error:
            'The execution process restarted before this owned work had a confirmed outcome. No automatic replay or PID-based kill was attempted.',
        };
        await this.write(record);
      }
      this.records.set(record.id, record);
    }
  }
  private async write(record: PiWorkRecord): Promise<void> {
    const text = JSON.stringify({ version: 1, work: record });
    const work = this.writes
      .catch(() => {})
      .then(async () => {
        await writeJsonAtomic(this.path(record.id), text);
      });
    this.writes = work.catch(() => {});
    await work;
  }
  async list(taskId?: string): Promise<PiWorkRecord[]> {
    await this.ready;
    return [...this.records.values()]
      .filter((record) => !taskId || record.taskId === taskId)
      .map((record) => structuredClone(record));
  }
  async get(id: string): Promise<PiWorkRecord> {
    await this.ready;
    const record = this.records.get(id);
    if (!record) throw Error('Managed work was not found');
    return structuredClone(record);
  }
  async create(
    owner: PiWorkOwner,
    input: {
      id?: string;
      kind: PiWorkRecord['kind'];
      source?: PiWorkRecord['source'];
      parentId?: string;
      label?: string;
      timeoutMs?: number;
      resultDelivery?: 'inline' | 'wake';
    },
  ): Promise<PiWorkRecord> {
    await this.ready;
    if (!owner.taskId || !owner.assignmentId || !Number.isInteger(owner.epoch))
      throw Error('Managed work needs its original Task, Assignment and epoch');
    if (input.parentId) {
      const parent = await this.get(input.parentId);
      if (
        parent.taskId !== owner.taskId ||
        parent.assignmentId !== owner.assignmentId ||
        parent.epoch !== owner.epoch
      )
        throw Error('Managed descendant belongs to another execution owner');
    }
    const id = input.id ?? randomUUID();
    if (this.records.has(id)) throw Error('Managed work identity cannot be started twice');
    const at = new Date().toISOString();
    const record: PiWorkRecord = {
      ...owner,
      id,
      nodeId: this.nodeId,
      kind: input.kind,
      source: input.source ?? 'managed',
      state: 'active',
      parentId: input.parentId,
      label: input.label,
      attachment: 'attached',
      createdAt: at,
      updatedAt: at,
      deliveryId: `work-result:${id}`,
      resultDelivery: input.resultDelivery ?? 'wake',
      ...(input.timeoutMs ? { timeoutAt: new Date(Date.now() + input.timeoutMs).toISOString() } : {}),
    };
    // Registration must be durable before an adapter starts the native effect.
    this.records.set(id, record);
    try {
      await this.write(record);
    } catch (error) {
      this.records.delete(id);
      throw error;
    }
    return structuredClone(record);
  }
  async update(id: string, change: (record: PiWorkRecord) => PiWorkRecord): Promise<PiWorkRecord> {
    await this.ready;
    // Serialize read-modify-write as well as the disk write so concurrent stdout/control cannot lose a fact.
    const previous = this.writes;
    let result!: PiWorkRecord;
    const operation = previous
      .catch(() => {})
      .then(async () => {
        const old = this.records.get(id);
        if (!old) throw Error('Managed work was not found');
        const next = change(structuredClone(old));
        if (
          next.id !== old.id ||
          next.nodeId !== old.nodeId ||
          next.taskId !== old.taskId ||
          next.assignmentId !== old.assignmentId ||
          next.epoch !== old.epoch ||
          next.workerId !== old.workerId ||
          next.sessionRef !== old.sessionRef ||
          next.sessionGeneration !== old.sessionGeneration ||
          next.parentId !== old.parentId ||
          next.deliveryId !== old.deliveryId
        )
          throw Error('Managed work ownership is immutable');
        if (piWorkTerminal(old.state) && next.state !== old.state)
          throw Error('A settled managed effect cannot be changed or restarted');
        next.updatedAt = new Date().toISOString();
        await writeJsonAtomic(this.path(id), JSON.stringify({ version: 1, work: next }));
        this.records.set(id, next);
        result = structuredClone(next);
      });
    this.writes = operation.catch(() => {});
    await operation;
    return result;
  }
  async settle(
    id: string,
    state: 'completed' | 'failed' | 'stopped',
    result: PiWorkRecord['result'],
  ): Promise<PiWorkRecord> {
    return this.update(id, (record) => {
      if (piWorkTerminal(record.state)) return record;
      return {
        ...record,
        state,
        result,
        settledAt: new Date().toISOString(),
        resultWake: {
          generation: 0,
          stage:
            record.attachment === 'handed_off' || record.resultDelivery === 'inline'
              ? 'withdrawn'
              : 'pending',
          ...(record.resultDelivery === 'inline'
            ? { reason: 'Returned by the foreground tool invocation; no separate result wake is needed.' }
            : {}),
        },
      };
    });
  }
  async acknowledgeWake(id: string, receipt: PiWorkWake): Promise<PiWorkRecord> {
    return this.update(id, (record) => {
      if (!piWorkTerminal(record.state) || !record.resultWake)
        throw Error('A work result must exist before its wake can be acknowledged');
      if (receipt.stage === 'pending') throw Error('An acknowledgement must describe a delivery fact');
      if (receipt.inputId && receipt.inputId !== record.deliveryId)
        throw Error('Work wake input identity changed');
      const generation = receipt.generation ?? record.resultWake.generation ?? 0;
      const previousGeneration = record.resultWake.generation ?? 0;
      if (generation < previousGeneration) return record;
      const newer = generation > previousGeneration;
      const rank = { pending: 0, queued: 1, withdrawn: 2, read: 3 };
      if (!newer && rank[receipt.stage] < rank[record.resultWake.stage]) return record;
      if (
        !newer &&
        record.resultWake.nativeMessageId &&
        receipt.nativeMessageId &&
        record.resultWake.nativeMessageId !== receipt.nativeMessageId
      )
        throw Error('Work wake native message identity changed');
      return {
        ...record,
        resultWake: { ...(!newer ? record.resultWake : {}), ...receipt, generation },
        wakeHistory: [
          ...(record.wakeHistory ?? []),
          ...(newer ? [{ ...record.resultWake, at: new Date().toISOString() }] : []),
          { ...receipt, generation, at: new Date().toISOString() },
        ],
      };
    });
  }
  async markWakeRead(deliveryId: string): Promise<void> {
    const record = (await this.list()).find((item) => item.deliveryId === deliveryId);
    if (!record) throw Error('Managed result delivery was not found');
    if (record.resultWake?.stage !== 'queued' && record.resultWake?.stage !== 'read')
      throw Error('Only an actually queued wake can be marked read');
    await this.acknowledgeWake(record.id, { stage: 'read' });
  }
  async retryWake(id: string, reason: string): Promise<PiWorkRecord> {
    if (!reason.trim()) throw Error('A wake retry requires the checked parent recovery reason');
    return this.update(id, (record) => {
      if (!piWorkTerminal(record.state) || record.resultWake?.stage !== 'queued')
        throw Error('Only a previously queued, unconsumed result wake can be redelivered');
      return {
        ...record,
        wakeHistory: [
          ...(record.wakeHistory ?? []),
          { ...record.resultWake, reason, at: new Date().toISOString() },
        ],
        resultWake: { stage: 'pending', generation: (record.resultWake.generation ?? 0) + 1, reason },
      };
    });
  }
  async attachment(id: string, value: 'attached' | 'handed_off', reason?: string): Promise<PiWorkRecord> {
    if (value === 'handed_off' && !reason?.trim())
      throw Error('An explicit handoff needs the controller or owner reason');
    return this.update(id, (record) =>
      record.attachment === value
        ? record
        : {
            ...record,
            attachment: value,
            handoffReason: value === 'handed_off' ? reason : undefined,
            ...(piWorkTerminal(record.state) && record.resultWake?.stage !== 'read'
              ? {
                  resultWake:
                    value === 'handed_off'
                      ? { ...record.resultWake, stage: 'withdrawn' }
                      : { stage: 'pending', generation: (record.resultWake?.generation ?? 0) + 1 },
                  wakeHistory: [
                    ...(record.wakeHistory ?? []),
                    {
                      ...record.resultWake!,
                      at: new Date().toISOString(),
                      reason:
                        value === 'handed_off'
                          ? reason
                          : 'The controller explicitly reattached managed work.',
                    },
                  ],
                }
              : {}),
          },
    );
  }
  async reconcile(
    id: string,
    disposition: NonNullable<PiWorkRecord['reconciliation']>['disposition'],
    summary: string,
  ): Promise<PiWorkRecord> {
    if (!summary.trim()) throw Error('Unknown managed work needs an explicit checked outcome');
    return this.update(id, (record) => {
      if (record.reconciliation) {
        if (record.reconciliation.disposition !== disposition || record.reconciliation.summary !== summary)
          throw Error('Managed work reconciliation conflicts');
        return record;
      }
      if (record.state !== 'unknown') throw Error('Only unknown managed work needs reconciliation');
      const state = disposition === 'not_executed' ? 'stopped' : disposition;
      return {
        ...record,
        state,
        settledAt: new Date().toISOString(),
        reconciliation: { disposition, summary, at: new Date().toISOString() },
        result: { ...record.result, text: summary, error: disposition === 'failed' ? summary : undefined },
        resultWake: { stage: record.attachment === 'handed_off' ? 'withdrawn' : 'pending', generation: 0 },
      };
    });
  }
  async close(): Promise<void> {
    await this.ready;
    await this.writes;
  }
}
