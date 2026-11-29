import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { NativeInputReceipt, NativeWorkReceipt, WorkerStart, WorkerTool } from '../../../adapters/harness/types.js';
import type {
  AssignmentExecution,
  AssignmentExecutionSpec,
  WorkerWorkControl,
  WorkerWorkRecord,
} from '../../../kernel/execution/contracts.js';
import { mergeWorkRecords, isTerminalWork } from '../../../kernel/execution/work.js';
import { writeJsonAtomic } from '../atomic-json.js';
import type { NativeWorkContext, NativeWorkController, NativeWorkOptions } from './native-worker-port.js';

interface ObservedWorkJournal {
  version: 2;
  nodeId: string;
  work: WorkerWorkRecord;
  reconciliation?: { disposition: 'completed' | 'not_executed'; summary: string; at: string };
}

/**
 * DSH owns its jobs, child Agents and their native result delivery. This adapter
 * persists observed facts and translates owner controls; it starts no extra Loop.
 */
export class DshWorkController implements NativeWorkController {
  private readonly contexts = new Map<string, NativeWorkContext>();
  private readonly records = new Map<string, ObservedWorkJournal>();
  private readonly listeners = new Set<() => void>();
  private readonly recoveredReads = new Set<string>();
  private readonly ready: Promise<void>;
  private writes = Promise.resolve();
  private closed = false;
  constructor(private readonly options: NativeWorkOptions) {
    this.ready = this.load();
  }

  private path(id: string): string {
    return join(
      this.options.dataDir,
      'dsh-work-observations',
      createHash('sha256').update(id).digest('hex') + '.json',
    );
  }
  private async load(): Promise<void> {
    const directory = join(this.options.dataDir, 'dsh-work-observations');
    await mkdir(directory, { recursive: true });
    for (const name of await readdir(directory)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const journal = JSON.parse(await readFile(join(directory, name), 'utf8')) as ObservedWorkJournal;
      const work = journal.work;
      if (
        journal.version !== 2 ||
        journal.nodeId !== this.options.nodeId ||
        !work?.id ||
        this.path(work.id) !== join(directory, name) ||
        !work.taskId ||
        !work.assignmentId ||
        !Number.isSafeInteger(work.epoch) ||
        work.epoch < 1 ||
        work.session?.harness !== 'dsh' ||
        work.session.nodeId !== this.options.nodeId
      )
        throw new Error('DSH work journal has an invalid execution identity');
      if (work.state === 'active' || work.state === 'stopping') {
        journal.work = {
          ...work,
          state: 'unknown',
          updatedAt: new Date().toISOString(),
          result: {
            ...work.result,
            error:
              'Execution node restarted before this DSH work had a confirmed outcome. Native work was not replayed or killed by a restored PID.',
          },
        };
        await writeJsonAtomic(this.path(work.id), JSON.stringify(journal));
      }
      this.records.set(work.id, journal);
    }
  }
  register(context: NativeWorkContext): void {
    if (context.spec.placement.harness !== 'dsh' || context.spec.placement.nodeId !== this.options.nodeId)
      throw new Error('DSH execution context belongs to another Harness or node');
    this.contexts.set(context.spec.assignmentId, context);
  }
  nativeWorkHooks(
    spec: AssignmentExecutionSpec,
    onInteraction: (error: unknown) => void,
  ): Pick<WorkerStart, 'onWork' | 'prepareSubagent' | 'requestMemoryForRecipient'> {
    const context = this.contexts.get(spec.assignmentId);
    if (!context) throw new Error('DSH Assignment context is unavailable');
    const activeChild = async (id: string) => {
      const child = await this.get(id);
      if (
        child.taskId !== spec.taskId ||
        child.assignmentId !== spec.assignmentId ||
        child.kind !== 'subagent' ||
        child.state !== 'active'
      )
        throw new Error('DSH child is no longer active in this Assignment');
    };
    const recall = async (query: string, purpose: string, recipient: string) => {
      await context.authorize();
      await activeChild(recipient);
      const memory = await this.options.bridge.requestMemory(spec, query, purpose, recipient);
      await activeChild(recipient);
      return memory;
    };
    return {
      onWork: async (receipt) => {
        await this.record(spec, receipt);
      },
      prepareSubagent: async (child, prompt) => {
        if (spec.authorization.allowMemory)
          return recall(prompt, `Prepare native subagent ${child.id}`, child.id);
        await context.authorize();
        await activeChild(child.id);
        return [];
      },
      requestMemoryForRecipient: async (query, purpose, recipient) => {
        try {
          return await recall(query, purpose, recipient);
        } catch (error) {
          onInteraction(error);
          throw error;
        }
      },
    };
  }
  tools(_spec: AssignmentExecutionSpec, _parentId?: string): WorkerTool[] {
    return [];
  }

  private binding(spec: AssignmentExecutionSpec, work: WorkerWorkRecord): AssignmentExecution {
    return {
      id: work.assignmentId,
      taskId: work.taskId,
      workerId: work.workerId ?? spec.workerId,
      epoch: work.epoch,
      placement: { nodeId: this.options.nodeId, harness: 'dsh' },
      spec: {
        ...spec,
        taskId: work.taskId,
        workerId: work.workerId ?? spec.workerId,
        assignmentId: work.assignmentId,
        epoch: work.epoch,
        session: work.session,
      },
      state: 'running',
      session: work.session,
      seenEventIds: [],
      startedAt: '',
      updatedAt: '',
      work: this.records.has(work.id) ? [this.records.get(work.id)!.work] : [],
    };
  }
  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }
  private async publish(work: WorkerWorkRecord): Promise<void> {
    this.changed();
    const context = this.contexts.get(work.assignmentId);
    await context?.changed();
    try {
      if (context) await this.options.bridge.recordWork?.(context.spec, structuredClone(work));
    } catch {
      /* The durable observation is sent again by observe(); a lost acknowledgement is not a lost native effect. */
    }
  }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.writes.catch(() => {}).then(operation);
    this.writes = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  async record(spec: AssignmentExecutionSpec, receipt: NativeWorkReceipt): Promise<WorkerWorkRecord> {
    await this.ready;
    if (
      spec.placement.harness !== 'dsh' ||
      spec.placement.nodeId !== this.options.nodeId ||
      receipt.taskId !== spec.taskId
    )
      throw new Error('DSH native work belongs to another Task, Harness or node');
    const saved = await this.serial(async () => {
      const previous = this.records.get(receipt.id);
      if (
        previous &&
        (previous.work.assignmentId !== receipt.assignmentId || previous.work.taskId !== receipt.taskId)
      )
        throw new Error('DSH work identity conflicts with its original Assignment');
      if (!previous && receipt.assignmentId !== spec.assignmentId)
        throw new Error('DSH work has no known original Assignment binding');
      if (!previous && spec.session && receipt.sessionRef !== spec.session.opaqueRef)
        throw new Error('DSH work belongs to another native owner Session');
      const session = previous?.work.session ?? {
        kind: 'native' as const,
        harness: 'dsh',
        nodeId: this.options.nodeId,
        opaqueRef: receipt.sessionRef,
        contextGeneration: spec.session?.contextGeneration ?? spec.sessionGeneration ?? 1,
      };
      if (receipt.sessionRef !== session.opaqueRef)
        throw new Error('DSH work belongs to another native owner Session');
      const incoming: WorkerWorkRecord = {
        id: receipt.id,
        taskId: receipt.taskId,
        assignmentId: previous?.work.assignmentId ?? spec.assignmentId,
        epoch: previous?.work.epoch ?? spec.epoch,
        workerId: previous?.work.workerId ?? spec.workerId,
        session,
        ownerId: session.opaqueRef,
        kind: receipt.kind,
        state: receipt.state,
        parentId: receipt.parentId,
        ref: receipt.ref,
        label: receipt.label,
        deliveryId: receipt.deliveryId,
        attachment: receipt.attachment ?? previous?.work.attachment ?? 'attached',
        updatedAt:
          previous?.work.state === 'unknown' && ['completed', 'failed', 'stopped'].includes(receipt.state)
            ? new Date(
                Math.max(Date.parse(receipt.updatedAt), Date.parse(previous.work.updatedAt)),
              ).toISOString()
            : receipt.updatedAt,
        settledAt: receipt.settledAt,
        ...(receipt.result
          ? {
              result: {
                text: receipt.result.text?.slice(-64_000),
                error: receipt.result.error?.slice(0, 4000),
              },
            }
          : {}),
        ...(receipt.resultWake ? { resultWake: { ...receipt.resultWake } } : {}),
      };
      const merged = mergeWorkRecords(this.binding(spec, incoming), [incoming]);
      const work = merged.values.find((value) => value.id === incoming.id)!;
      if (!merged.changed.length) return { work, changed: false };
      const journal: ObservedWorkJournal = { version: 2, nodeId: this.options.nodeId, ...previous, work };
      await writeJsonAtomic(this.path(work.id), JSON.stringify(journal));
      this.records.set(work.id, journal);
      return { work, changed: true };
    });
    if (saved.changed) await this.publish(saved.work);
    return structuredClone(saved.work);
  }

  private async refresh(assignmentId: string): Promise<void> {
    await this.ready;
    const context = this.contexts.get(assignmentId);
    for (const receipt of context?.handle()?.workRecords?.() ?? []) await this.record(context!.spec, receipt);
  }
  async get(id: string): Promise<WorkerWorkRecord> {
    await this.ready;
    await this.writes;
    const record = this.records.get(id);
    if (!record) throw new Error('DSH work is not registered on this execution node');
    return structuredClone(record.work);
  }
  async observations(assignmentId: string): Promise<WorkerWorkRecord[]> {
    await this.refresh(assignmentId);
    await this.writes;
    return [...this.records.values()]
      .map((value) => value.work)
      .filter((work) => work.assignmentId === assignmentId)
      .map((work) => structuredClone(work));
  }
  async noteInput(receipt: NativeInputReceipt): Promise<void> {
    if (receipt.stage === 'queued') return;
    await this.ready;
    const journal = [...this.records.values()].find((value) => value.work.deliveryId === receipt.inputId);
    if (!journal) return;
    const work = journal.work;
    if (receipt.taskId !== work.taskId) throw new Error('DSH result consumption belongs to another Task');
    const context = this.contexts.get(receipt.assignmentId);
    if (context?.spec.recovery?.work?.some((prior) => prior.id === work.id))
      this.recoveredReads.add(`${receipt.assignmentId}\0${receipt.inputId}`);
    if (
      !isTerminalWork(work) ||
      work.resultWake?.stage !== 'queued' ||
      work.session?.opaqueRef !== receipt.sessionRef ||
      work.resultWake.nativeMessageId !== receipt.nativeMessageId
    ) {
      this.changed();
      return;
    }
    const changed = await this.serial(async () => {
      const current = this.records.get(work.id)!;
      if (
        current.work.resultWake?.stage !== 'queued' ||
        current.work.resultWake.nativeMessageId !== receipt.nativeMessageId
      )
        return;
      const next = {
        ...current,
        work: {
          ...current.work,
          updatedAt: new Date().toISOString(),
          resultWake: { ...current.work.resultWake, stage: 'read' as const },
        },
      };
      await writeJsonAtomic(this.path(work.id), JSON.stringify(next));
      this.records.set(work.id, next);
      return next.work;
    });
    if (changed) await this.publish(changed);
  }
  private relevant(spec: AssignmentExecutionSpec, parentId?: string): WorkerWorkRecord[] {
    return [...this.records.values()]
      .map((value) => value.work)
      .filter(
        (work) =>
          work.taskId === spec.taskId &&
          work.parentId === parentId &&
          work.attachment !== 'handed_off' &&
          (work.assignmentId === spec.assignmentId ||
            spec.recovery?.work?.some((prior) => prior.id === work.id)),
      );
  }
  private waiting(spec: AssignmentExecutionSpec, work: WorkerWorkRecord): boolean {
    if (!isTerminalWork(work)) return true;
    return (
      !!work.resultWake &&
      ['pending', 'queued'].includes(work.resultWake.stage) &&
      !this.recoveredReads.has(`${spec.assignmentId}\0${work.deliveryId}`)
    );
  }
  async awaitingResult(spec: AssignmentExecutionSpec, parentId?: string): Promise<boolean> {
    await this.refresh(spec.assignmentId);
    return this.relevant(spec, parentId).some((work) => this.waiting(spec, work));
  }
  async whenIdle(spec: AssignmentExecutionSpec, signal: AbortSignal, parentId?: string): Promise<boolean> {
    while (!signal.aborted && !this.closed) {
      const turn = new AbortController();
      const abort = () => turn.abort();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      const changed = this.waitForChange(turn.signal);
      try {
        await this.refresh(spec.assignmentId);
        const relevant = this.relevant(spec, parentId);
        const unknown = relevant.filter((work) => work.state === 'unknown');
        if (unknown.length) {
          this.contexts
            .get(spec.assignmentId)
            ?.unknown(
              `Reconcile DSH native work before continuing: ${unknown.map((work) => `${work.kind} ${work.id}`).join(', ')}`,
            );
          return false;
        }
        if (!relevant.some((work) => this.waiting(spec, work))) return false;
        await changed;
      } finally {
        turn.abort();
        signal.removeEventListener('abort', abort);
      }
    }
    return false;
  }
  private waitForChange(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (timer) clearTimeout(timer);
        this.listeners.delete(finish);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      if (signal.aborted) return finish();
      this.listeners.add(finish);
      signal.addEventListener('abort', finish, { once: true });
      timer = setTimeout(finish, 500);
      timer.unref();
    });
  }
  async unsettled(assignmentId: string): Promise<boolean> {
    return (await this.observations(assignmentId)).some((work) => !isTerminalWork(work));
  }
  async stopAssignment(assignmentId: string): Promise<boolean> {
    const context = this.contexts.get(assignmentId);
    await this.refresh(assignmentId);
    const work = await this.observations(assignmentId);
    if (work.some((record) => !isTerminalWork(record)) && !context?.handle()?.controlWork) return false;
    await Promise.allSettled(
      work
        .filter((record) => !isTerminalWork(record))
        .map(async (record) => {
          const receipt = await context!.handle()!.controlWork!({ workId: record.id, action: 'stop' });
          if (receipt.id !== record.id) throw new Error('DSH stop receipt names another native work');
          await this.record(context!.spec, receipt);
        }),
    );
    return !(await this.unsettled(assignmentId));
  }
  async control(spec: AssignmentExecutionSpec, control: WorkerWorkControl): Promise<WorkerWorkRecord> {
    await this.refresh(spec.assignmentId);
    const work = await this.get(control.workId);
    if (work.taskId !== spec.taskId || work.assignmentId !== spec.assignmentId || work.epoch !== spec.epoch)
      throw new Error('DSH work control belongs to another execution');
    if (control.action === 'handoff' || control.action === 'reattach')
      throw Object.assign(new Error('Native DSH work does not expose handoff or reattach control'), {
        code: 'UNSUPPORTED_WORK_CONTROL',
      });
    const context = this.contexts.get(spec.assignmentId);
    const native = context?.handle()?.controlWork;
    if (control.action === 'reconcile') {
      if (!control.summary?.trim() || !['completed', 'not_executed'].includes(control.disposition ?? ''))
        throw new Error('Unknown DSH work needs an explicit checked outcome and summary');
      if (context?.isLive()) {
        if (!native) throw new Error('The live DSH runtime cannot confirm this reconciliation');
        const receipt = await native.call(context.handle(), control);
        if (receipt.id !== control.workId) throw new Error('DSH control receipt names another native work');
        return this.record(spec, receipt);
      }
      const previous = this.records.get(work.id)!;
      if (previous.reconciliation) {
        if (
          previous.reconciliation.disposition !== control.disposition ||
          previous.reconciliation.summary !== control.summary
        )
          throw new Error('DSH work reconciliation conflicts with its recorded conclusion');
        return structuredClone(previous.work);
      }
      if (work.state !== 'unknown') throw new Error('Only unknown DSH work can be manually reconciled');
      const saved = await this.serial(async () => {
        const current = this.records.get(work.id)!;
        if (current.work.state !== 'unknown')
          throw new Error('DSH work changed while its outcome was being reconciled');
        const at = new Date().toISOString();
        const journal: ObservedWorkJournal = {
          ...current,
          reconciliation: { disposition: control.disposition!, summary: control.summary!, at },
          work: {
            ...current.work,
            state: control.disposition === 'completed' ? 'completed' : 'stopped',
            updatedAt: at,
            settledAt: at,
            result: { text: control.summary! },
            resultWake: {
              stage: current.work.attachment === 'handed_off' ? 'withdrawn' : 'pending',
              generation: (current.work.resultWake?.generation ?? 0) + 1,
            },
          },
        };
        await writeJsonAtomic(this.path(work.id), JSON.stringify(journal));
        this.records.set(work.id, journal);
        return journal.work;
      });
      await this.publish(saved);
      return structuredClone(saved);
    }
    if (!context?.isLive() || !native)
      throw new Error('The original DSH runtime is not available for native work control');
    if (control.action === 'input') await context.authorize();
    const receipt = await native.call(context.handle(), control);
    if (receipt.id !== control.workId) throw new Error('DSH control receipt names another native work');
    return this.record(spec, receipt);
  }
  async close(): Promise<void> {
    this.closed = true;
    this.changed();
    await this.ready;
    await this.writes;
    this.contexts.clear();
  }
}
