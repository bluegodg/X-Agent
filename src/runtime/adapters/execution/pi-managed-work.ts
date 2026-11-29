import { createHash, randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { WorkerHandle } from '../../../adapters/harness/types.js';
import { OwnedProcessTree } from './pi-process-tree.js';
import {
  PiWorkRegistry,
  piWorkTerminal,
  type PiWorkOwner,
  type PiWorkRecord,
  type PiWorkWake,
} from './pi-work-registry.js';

export interface PiChildContext {
  workId: string;
  owner: PiWorkOwner;
  parentSessionRef?: string;
  prompt: string;
  cwd?: string;
  modelProfileId?: string;
}
export interface RegisteredWorkHandle {
  ref?: string;
  completion: Promise<{ state: 'completed' | 'failed' | 'stopped'; text?: string; error?: string }>;
  stop(): Promise<void>;
  input?(input: { id: string; text: string }): Promise<unknown>;
  dispose?(): void | Promise<void>;
}
interface LiveWork {
  done: Promise<void>;
  stop: () => Promise<void>;
  input?: (input: { id: string; text: string }) => Promise<unknown>;
  stopping?: Promise<void>;
  process?: ChildProcess;
}
interface StartingWork {
  id: string;
  owner: PiWorkOwner;
  parentId?: string;
  cancelled: boolean;
  ready: Promise<void>;
  resolve(): void;
}
export interface PiManagedWorkOptions {
  createChild?: (context: PiChildContext) => Promise<WorkerHandle>;
  /** Parent delivery must use this stable ID, deduplicate it and return native receipt facts. */
  onWake?: (
    record: PiWorkRecord,
    input: { id: string; text: string },
  ) => Promise<Pick<PiWorkWake, 'stage' | 'nativeMessageId' | 'inputId'> | void>;
  onChange?: (record: PiWorkRecord) => void | Promise<void>;
  stopTimeoutMs?: number;
}
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 4000);

/** An execution-node registry driver. It owns Harness work, never Task acceptance or scheduling policy. */
export class PiManagedWork {
  private readonly live = new Map<string, LiveWork>();
  private readonly wakes = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly starting = new Map<string, StartingWork>();
  private readonly stoppedAssignments = new Set<string>();
  private readonly stoppedWork = new Set<string>();
  private closing = false;
  constructor(
    readonly registry: PiWorkRegistry,
    private readonly options: PiManagedWorkOptions = {},
  ) {}
  private begin(owner: PiWorkOwner, id: string = randomUUID(), parentId?: string): StartingWork {
    if (
      this.closing ||
      this.stoppedAssignments.has(owner.assignmentId) ||
      (parentId && this.stoppedWork.has(parentId))
    )
      throw Error('This execution owner is stopping; no new managed work can start');
    if (this.starting.has(id) || this.live.has(id)) throw Error('Managed work identity is already starting');
    let resolve!: () => void;
    const work: StartingWork = {
      id,
      owner,
      parentId,
      cancelled: false,
      ready: new Promise<void>((done) => {
        resolve = done;
      }),
      resolve: () => resolve(),
    };
    this.starting.set(id, work);
    return work;
  }
  private ready(work: StartingWork): void {
    if (this.starting.get(work.id) === work) this.starting.delete(work.id);
    work.resolve();
  }
  private async cancelledBeforeStart(work: StartingWork): Promise<PiWorkRecord | undefined> {
    if (
      !work.cancelled &&
      !this.stoppedAssignments.has(work.owner.assignmentId) &&
      !(work.parentId && this.stoppedWork.has(work.parentId))
    )
      return undefined;
    await this.settled(work.id, 'stopped', {
      text: 'The controller stopped this execution owner before native work started.',
    });
    return this.registry.get(work.id);
  }
  private async waitStarting(work: StartingWork, reason: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const completed = await Promise.race([
      work.ready.then(() => true),
      new Promise<boolean>((done) => {
        timer = setTimeout(() => done(false), this.options.stopTimeoutMs ?? 10_000);
        timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (!completed) {
      const record = await this.registry.get(work.id).catch(() => undefined);
      if (record && !piWorkTerminal(record.state))
        await this.changed(
          await this.registry.update(record.id, (current) => ({
            ...current,
            state: 'unknown',
            result: {
              ...current.result,
              error: `${reason}: the native factory has not yielded a controllable handle; its outcome is unconfirmed.`,
            },
          })),
        );
    }
    return completed;
  }
  private async changed(record: PiWorkRecord): Promise<void> {
    for (const wake of this.listeners) wake();
    this.listeners.clear();
    try {
      await this.options.onChange?.(record);
    } catch {
      /* Durable local facts are resent by observation; notification failure cannot undo an executed effect. */
    }
  }
  private async settled(
    id: string,
    state: 'completed' | 'failed' | 'stopped',
    result: PiWorkRecord['result'],
  ): Promise<void> {
    const timer = this.timers.get(id);
    if (timer) clearTimeout(timer);
    this.timers.delete(id);
    const record = await this.registry.settle(id, state, result);
    await this.changed(record);
    if (!this.closing) await this.flushWakeups(record.taskId);
  }
  private arm(id: string, timeoutMs?: number): void {
    if (!timeoutMs) return;
    const timer = setTimeout(() => {
      void this.stop(id, 'Managed work reached its configured timeout').catch(() => {});
    }, timeoutMs);
    timer.unref();
    this.timers.set(id, timer);
  }
  async runProcess(
    owner: PiWorkOwner,
    input: {
      id?: string;
      command: string;
      cwd: string;
      label?: string;
      parentId?: string;
      background?: boolean;
      foregroundMs?: number;
      timeoutMs?: number;
      shell?: 'bash' | 'powershell';
    },
  ): Promise<{ work: PiWorkRecord; background: boolean }> {
    const startup = this.begin(owner, input.id, input.parentId);
    input = { ...input, id: startup.id };
    try {
      if (!input.command.trim() || !input.cwd) throw Error('A native job requires a command and local cwd');
      const work = await this.registry.create(owner, {
        ...input,
        kind: 'job',
        resultDelivery: input.background ? 'wake' : 'inline',
      });
      await this.changed(work);
      const cancelled = await this.cancelledBeforeStart(startup);
      if (cancelled) return { work: cancelled, background: false };
      const directory = join(this.registry.dataDir, 'pi-managed-output');
      await mkdir(directory, { recursive: true });
      const outputFile = join(directory, createHash('sha256').update(work.id).digest('hex') + '.log');
      await this.registry.update(work.id, (record) => ({ ...record, result: { outputFile } }));
      const cancelledAfterPreparation = await this.cancelledBeforeStart(startup);
      if (cancelledAfterPreparation) return { work: cancelledAfterPreparation, background: false };
      const output = createWriteStream(outputFile, { flags: 'wx', mode: 0o600 });
      let tail = '',
        outputBytes = 0,
        truncated = false;
      const shell = input.shell ?? (process.platform === 'win32' ? 'powershell' : 'bash');
      const child =
        shell === 'powershell'
          ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', input.command], {
              cwd: resolve(input.cwd),
              windowsHide: true,
              detached: process.platform !== 'win32',
              stdio: ['ignore', 'pipe', 'pipe'],
            })
          : spawn('bash', ['-c', input.command], {
              cwd: resolve(input.cwd),
              windowsHide: true,
              detached: process.platform !== 'win32',
              stdio: ['ignore', 'pipe', 'pipe'],
            });
      const tree = new OwnedProcessTree(child);
      let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
      let requestedStop = false;
      let spawnError: Error | undefined;
      let outputError: Error | undefined;
      output.on('error', (error) => {
        outputError = error;
      });
      child.once('error', (error) => {
        spawnError = error;
      });
      child.once('exit', (code, signal) => {
        exit = { code, signal };
      });
      const append = (data: Buffer) => {
        tail = (tail + data.toString('utf8')).slice(-64_000);
        if (outputBytes < 8_000_000) {
          const part = data.subarray(0, 8_000_000 - outputBytes);
          output.write(part);
          outputBytes += part.length;
        } else truncated = true;
      };
      child.stdout!.on('data', append);
      child.stderr!.on('data', append);
      // A monitor is installed before returning, including for explicitly background execution.
      let stopError: unknown;
      let finish!: () => void;
      const finished = new Promise<void>((done) => {
        finish = done;
      });
      const live: LiveWork = {
        process: child,
        done: finished,
        stop: async () => {
          requestedStop = true;
          try {
            await tree.stop(this.options.stopTimeoutMs ?? 10_000);
          } catch (error) {
            stopError = error;
            throw error;
          }
        },
      };
      this.live.set(work.id, live);
      this.ready(startup);
      const monitor = async () => {
        try {
          if (child.pid)
            await this.registry.update(work.id, (record) => ({
              ...record,
              process: {
                pid: child.pid!,
                command: input.command,
                cwd: resolve(input.cwd),
                startedAt: new Date().toISOString(),
              },
            }));
          for (;;) {
            if (spawnError) throw spawnError;
            if (outputError) throw outputError;
            const alive = await tree.alive();
            if (exit && !alive) break;
            if (stopError) throw stopError;
            await new Promise((done) => setTimeout(done, process.platform === 'win32' ? 200 : 40));
          }
          await new Promise<void>((done, reject) =>
            output.end((error?: Error | null) => (error ? reject(error) : done())),
          );
          const status = requestedStop ? 'stopped' : exit?.code === 0 ? 'completed' : 'failed';
          await this.settled(work.id, status, {
            text:
              tail +
              (truncated
                ? '\n[Output file capped at 8 MB; this result is the final 64,000-character tail.]'
                : ''),
            exitCode: exit?.code,
            signal: exit?.signal,
            outputFile,
            ...(status === 'failed' ? { error: `Native job exited with code ${exit?.code}` } : {}),
          });
        } catch (error) {
          output.end();
          const state = spawnError ? 'failed' : 'unknown';
          if (state === 'failed')
            await this.settled(work.id, state, { error: errorText(error), text: tail, outputFile });
          else
            await this.changed(
              await this.registry.update(work.id, (record) => ({
                ...record,
                state: 'unknown',
                result: { error: errorText(error), text: tail, outputFile },
              })),
            );
        } finally {
          this.live.delete(work.id);
          finish();
        }
      };
      void monitor();
      this.arm(work.id, input.timeoutMs);
      let background = input.background ?? false;
      if (!background)
        await Promise.race([
          finished,
          new Promise<void>((done) => {
            const timer = setTimeout(
              () => {
                background = true;
                done();
              },
              Math.min(input.foregroundMs ?? 5000, 5000),
            );
            timer.unref();
          }),
        ]);
      if (background && !input.background) {
        const promoted = await this.registry.update(work.id, (record) => ({
          ...record,
          resultDelivery: 'wake',
          ...(piWorkTerminal(record.state) && record.attachment === 'attached'
            ? { resultWake: { stage: 'pending', generation: record.resultWake?.generation ?? 0 } }
            : {}),
        }));
        await this.changed(promoted);
        await this.flushWakeups(owner.taskId);
      }
      const current = await this.registry.get(work.id);
      return { work: current, background };
    } finally {
      this.ready(startup);
    }
  }
  async startAgent(
    owner: PiWorkOwner,
    input: {
      id?: string;
      prompt: string;
      cwd?: string;
      modelProfileId?: string;
      label?: string;
      parentId?: string;
      timeoutMs?: number;
    },
  ): Promise<PiWorkRecord> {
    if (!this.options.createChild) throw Error('No local native child Agent factory is configured');
    return this.startRegistered(owner, { ...input, kind: 'subagent', source: 'managed' }, async (work) => {
      const handle = await this.options.createChild!({
        workId: work.id,
        owner,
        parentSessionRef: owner.sessionRef,
        prompt: input.prompt,
        cwd: input.cwd,
        modelProfileId: input.modelProfileId,
      });
      return {
        ref: handle.sessionRef,
        completion: handle.completion.then((report) => ({
          state: report.status,
          text: report.text,
          error: report.error,
        })),
        stop: () => handle.stop(),
        input: (message) =>
          handle.deliverInput ? handle.deliverInput(message) : handle.addInput(message.text),
        dispose: () => handle.dispose(),
      };
    });
  }
  /** Local extension adapter entry. The factory starts only after its ownership intent is durable. */
  async startRegistered(
    owner: PiWorkOwner,
    input: {
      id?: string;
      kind: PiWorkRecord['kind'];
      label?: string;
      parentId?: string;
      timeoutMs?: number;
      source?: PiWorkRecord['source'];
    },
    start: (record: PiWorkRecord) => Promise<RegisteredWorkHandle>,
  ): Promise<PiWorkRecord> {
    const startup = this.begin(owner, input.id, input.parentId);
    input = { ...input, id: startup.id };
    try {
      const work = await this.registry.create(owner, { ...input, source: input.source ?? 'registered' });
      await this.changed(work);
      const cancelled = await this.cancelledBeforeStart(startup);
      if (cancelled) return cancelled;
      let handle: RegisteredWorkHandle;
      try {
        handle = await start(work);
      } catch (error) {
        const record = await this.registry.update(work.id, (record) => ({
          ...record,
          state: (error as { code?: string }).code === 'NOT_STARTED' ? 'failed' : 'unknown',
          result: { error: errorText(error) },
        }));
        await this.changed(record);
        return record;
      }
      await this.registry.update(work.id, (record) => ({ ...record, ref: handle.ref }));
      let stopping = false;
      const done = handle.completion
        .then(
          async (result) => {
            await this.settled(work.id, stopping ? 'stopped' : result.state, {
              text: result.text,
              error: result.error,
            });
          },
          async (error) => {
            await this.settled(work.id, stopping ? 'stopped' : 'failed', { error: errorText(error) });
          },
        )
        .finally(async () => {
          this.live.delete(work.id);
          await handle.dispose?.();
        });
      this.live.set(work.id, {
        done,
        input: handle.input,
        stop: async () => {
          stopping = true;
          await handle.stop();
        },
      });
      this.arm(work.id, input.timeoutMs);
      this.ready(startup);
      // A stop that arrived during Q/factory awaits still owns the late handle and waits for its real end.
      if (
        startup.cancelled ||
        this.stoppedAssignments.has(owner.assignmentId) ||
        (input.parentId && this.stoppedWork.has(input.parentId))
      )
        await this.stop(work.id, 'The execution owner stopped while its native factory was starting');
      return this.registry.get(work.id);
    } finally {
      this.ready(startup);
    }
  }
  async input(id: string, message: string | { id: string; text: string }): Promise<unknown> {
    const record = await this.registry.get(id);
    const live = this.live.get(id);
    if (record.state !== 'active' || !live?.input) throw Error('This owned work cannot accept live input');
    return live.input(typeof message === 'string' ? { id: randomUUID(), text: message } : message);
  }
  async stop(id: string, reason = 'The controller requested a stop'): Promise<PiWorkRecord> {
    this.stoppedWork.add(id);
    const startups = [...this.starting.values()].filter((work) => work.id === id || work.parentId === id);
    for (const work of startups) {
      work.cancelled = true;
      if (work.id !== id) this.stoppedWork.add(work.id);
    }
    const prepared = await Promise.all(startups.map((work) => this.waitStarting(work, reason)));
    if (prepared.some((completed) => !completed))
      throw Error('Native factory stop is not confirmed; its durable work remains unknown');
    const record = await this.registry.get(id);
    if (piWorkTerminal(record.state)) return record;
    const live = this.live.get(id);
    if (!live)
      throw Error(
        'Unknown managed work must be reconciled; a restored PID is not authority to kill a process',
      );
    if (!live.stopping)
      live.stopping = (async () => {
        await this.changed(await this.registry.update(id, (record) => ({ ...record, state: 'stopping' })));
        const descendants = await Promise.allSettled(
          (await this.registry.list(record.taskId))
            .filter((item) => item.parentId === id && !piWorkTerminal(item.state))
            .map((child) => this.stop(child.id, reason)),
        );
        try {
          await Promise.race([
            (async () => {
              await live.stop();
              await live.done;
            })(),
            new Promise<never>((_, reject) => {
              const timer = setTimeout(
                () => reject(Error('Managed work did not confirm its actual stop')),
                this.options.stopTimeoutMs ?? 10_000,
              );
              timer.unref();
            }),
          ]);
          const unresolved = descendants.find((result) => result.status === 'rejected');
          if (unresolved?.status === 'rejected') throw unresolved.reason;
        } catch (error) {
          if (!piWorkTerminal((await this.registry.get(id)).state))
            await this.changed(
              await this.registry.update(id, (record) => ({
                ...record,
                state: 'unknown',
                result: { ...record.result, error: `${reason}: ${errorText(error)}` },
              })),
            );
          throw error;
        }
      })();
    await live.stopping;
    return this.registry.get(id);
  }
  /** Synchronously fences starts before awaiting registry I/O or native cancellation. */
  async stopAssignment(
    assignmentId: string,
    reason = 'The original execution Assignment is stopping',
  ): Promise<boolean> {
    this.stoppedAssignments.add(assignmentId);
    const starts = [...this.starting.values()].filter((work) => work.owner.assignmentId === assignmentId);
    for (const work of starts) work.cancelled = true;
    const prepared = await Promise.all(starts.map((work) => this.waitStarting(work, reason)));
    const results = await Promise.allSettled(
      (await this.registry.list())
        .filter(
          (record) =>
            record.assignmentId === assignmentId &&
            !piWorkTerminal(record.state) &&
            !this.starting.has(record.id),
        )
        .map((record) => this.stop(record.id, reason)),
    );
    return (
      prepared.every(Boolean) &&
      results.every((result) => result.status === 'fulfilled') &&
      !(await this.registry.list()).some(
        (record) => record.assignmentId === assignmentId && !piWorkTerminal(record.state),
      )
    );
  }
  async stopTask(taskId: string, reason?: string): Promise<void> {
    const assignments = new Set(
      [...this.starting.values()]
        .filter((work) => work.owner.taskId === taskId)
        .map((work) => work.owner.assignmentId),
    );
    for (const record of await this.registry.list(taskId)) assignments.add(record.assignmentId);
    if (
      (
        await Promise.all([...assignments].map((assignmentId) => this.stopAssignment(assignmentId, reason)))
      ).some((confirmed) => !confirmed)
    )
      throw Error('Some owned work remains unconfirmed');
  }
  async withdrawWakes(taskId: string): Promise<void> {
    for (const record of await this.registry.list(taskId))
      if (
        piWorkTerminal(record.state) &&
        record.resultWake &&
        !['read', 'withdrawn'].includes(record.resultWake.stage)
      )
        await this.registry.acknowledgeWake(record.id, { stage: 'withdrawn' });
  }
  async flushWakeups(taskId?: string): Promise<void> {
    if (!this.options.onWake) return;
    await Promise.all(
      (await this.registry.list(taskId))
        .filter((record) => record.resultWake?.stage === 'pending')
        .map((record) => {
          const old = this.wakes.get(record.id);
          if (old) return old;
          const delivery = (async () => {
            const text = JSON.stringify({
              kind: 'managed_work_result',
              workId: record.id,
              originalAssignmentId: record.assignmentId,
              workKind: record.kind,
              state: record.state,
              result: {
                text: record.result?.text?.slice(-64_000),
                error: record.result?.error?.slice(0, 4000),
              },
            });
            const receipt = await this.options.onWake!(record, { id: record.deliveryId, text });
            if (receipt && receipt.stage !== 'pending')
              await this.changed(
                await this.registry.acknowledgeWake(record.id, {
                  ...receipt,
                  inputId: receipt.inputId ?? record.deliveryId,
                }),
              );
          })()
            .catch(() => {
              /* Pending stays durable. A later parent activation or explicit flush retries the same identity. */
            })
            .finally(() => this.wakes.delete(record.id));
          this.wakes.set(record.id, delivery);
          return delivery;
        }),
    );
  }
  async markWakeRead(deliveryId: string): Promise<void> {
    await this.registry.markWakeRead(deliveryId);
    const record = (await this.registry.list()).find((item) => item.deliveryId === deliveryId)!;
    await this.changed(record);
  }
  async retryWake(id: string, reason: string): Promise<void> {
    const record = await this.registry.retryWake(id, reason);
    await this.changed(record);
    await this.flushWakeups(record.taskId);
  }
  async handoff(id: string, reason: string): Promise<PiWorkRecord> {
    const record = await this.registry.attachment(id, 'handed_off', reason);
    await this.changed(record);
    return record;
  }
  async reattach(id: string): Promise<PiWorkRecord> {
    const record = await this.registry.attachment(id, 'attached');
    await this.changed(record);
    await this.flushWakeups(record.taskId);
    return record;
  }
  async reconcile(
    id: string,
    disposition: NonNullable<PiWorkRecord['reconciliation']>['disposition'],
    summary: string,
  ): Promise<PiWorkRecord> {
    if (this.live.has(id) || this.starting.has(id))
      throw Error('Locally active or still-starting managed work cannot be manually relabelled');
    const record = await this.registry.reconcile(id, disposition, summary);
    await this.changed(record);
    await this.flushWakeups(record.taskId);
    return record;
  }
  observeTask(taskId: string): Promise<PiWorkRecord[]> {
    return this.registry.list(taskId);
  }
  async readOutput(id: string, maximum = 64_000): Promise<string> {
    const record = await this.registry.get(id);
    if (!record.result?.outputFile) throw Error('This managed work has no captured process output');
    return (await readFile(record.result.outputFile, 'utf8')).slice(-Math.min(maximum, 1_000_000));
  }
  waitForChange(taskIdOrSignal?: string | AbortSignal, providedSignal?: AbortSignal): Promise<void> {
    const signal = typeof taskIdOrSignal === 'string' ? providedSignal : taskIdOrSignal;
    return new Promise((done) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        this.listeners.delete(finish);
        done();
      };
      if (signal?.aborted) return done();
      this.listeners.add(finish);
      signal?.addEventListener('abort', finish, { once: true });
      // Also closes the observation/subscription race; callers still re-read facts, never infer a result from this wake.
      timer = setTimeout(finish, 500);
      timer.unref();
    });
  }
  async close(): Promise<void> {
    this.closing = true;
    const assignments = new Set([...this.starting.values()].map((work) => work.owner.assignmentId));
    for (const record of await this.registry.list()) assignments.add(record.assignmentId);
    await Promise.allSettled(
      [...assignments].map((assignmentId) =>
        this.stopAssignment(assignmentId, 'The execution node is shutting down'),
      ),
    );
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    await Promise.allSettled([...this.wakes.values()]);
    await this.registry.close();
  }
}
