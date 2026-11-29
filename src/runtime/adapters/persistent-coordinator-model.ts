import { realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { PiHarness, type PiHarnessConfig } from '../../adapters/harness/pi.js';
import type { WorkerHandle, WorkerReport, WorkerStart, WorkerTool } from '../../adapters/harness/types.js';
import type { RuntimeConfig } from '../config.js';
import type { CoordinatorModelOperation } from '../../kernel/coordinator/types.js';
import { CoordinatorModelLog } from './coordinator-model-log.js';

export interface PersistentCoordinatorTurn {
  /** Stable, application-scoped identity. The caller separates verified principals and audiences. */
  sessionId: string;
  turnId: string;
  operation?: CoordinatorModelOperation;
  sessionRef?: string;
  systemPrompt: string;
  prompt: unknown;
  tools: WorkerTool[];
  onSession(ref: string): void | Promise<void>;
  /** Rechecks current scope/Memory admission at every provider boundary, including tool-loop requests. */
  beforeModelRequest?(): Promise<void>;
}
export interface PersistentCoordinatorResult {
  text: string;
  sessionRef: string;
  usage?: unknown;
}
export interface PersistentCoordinatorDriver {
  run(input: PersistentCoordinatorTurn): Promise<PersistentCoordinatorResult>;
  close(): Promise<void>;
}
export interface CoordinatorNativeUsage {
  role: 'coordinator';
  sessionId: string;
  turnId: string;
  durationMs: number;
  status: WorkerReport['status'];
  usage?: WorkerReport['usage'];
}
export interface PersistentCoordinatorDriverOptions {
  resolveModel?: () => Pick<PiHarnessConfig, 'provider' | 'model' | 'apiKey'>;
  timeoutMs?: number;
  compactionTimeoutMs?: number;
  harnessFactory?: (config: PiHarnessConfig) => Pick<PiHarness, 'start'>;
}
interface ActiveTurn {
  handle?: WorkerHandle;
  stopped: boolean;
  stop?: Promise<void>;
  done: Promise<void>;
  finish(): void;
  cancel(error: Error): void;
}
async function nativeReferenceKey(ref: string): Promise<string> {
  let canonical: string;
  try {
    canonical = await realpath(resolve(ref));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // Pi reserves a path before writing its first conversation message; its directory exists already.
    canonical = join(await realpath(dirname(resolve(ref))), basename(ref));
  }
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

/**
 * One fresh native handle per turn, one durable Pi conversation per logical Session.
 * It owns no Task/Routing state. Binding and scope authorization remain in the application.
 */
export class PiPersistentCoordinatorDriver implements PersistentCoordinatorDriver {
  private readonly harness: () => Pick<PiHarness, 'start'>;
  private readonly modelLog: CoordinatorModelLog;
  private readonly active = new Map<string, ActiveTurn>();
  private readonly nativeRefs = new Set<string>();
  private readonly timeoutMs: number;
  private readonly compactionTimeoutMs: number;
  private closed = false;
  constructor(
    private readonly config: Pick<RuntimeConfig, 'dataDir' | 'readRoot' | 'provider' | 'model'>,
    private readonly usageSink: (entry: CoordinatorNativeUsage) => void = () => {},
    options: PersistentCoordinatorDriverOptions = {},
  ) {
    this.modelLog = new CoordinatorModelLog(config.dataDir);
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.compactionTimeoutMs = options.compactionTimeoutMs ?? 600_000;
    if (![this.timeoutMs, this.compactionTimeoutMs].every(ms => Number.isFinite(ms) && ms > 0))
      throw new Error('Coordinator model timeout must be positive');
    this.harness = () => {
      const harnessConfig: PiHarnessConfig = {
        mode: 'model',
        dataDir: join(config.dataDir, 'coordinator-native'),
        ...(options.resolveModel?.() ?? { provider: config.provider, model: config.model }),
        maxTokens: 5000,
      };
      return options.harnessFactory?.(harnessConfig) ?? new PiHarness(harnessConfig);
    };
  }
  async run(input: PersistentCoordinatorTurn): Promise<PersistentCoordinatorResult> {
    if (this.closed) throw new Error('Coordinator model driver is closed');
    if (!input.sessionId?.trim() || !input.turnId?.trim() || !input.systemPrompt?.trim())
      throw new Error('Coordinator Session, Turn and system prompt are required');
    if (this.active.has(input.sessionId)) throw new Error('Coordinator Session already has an active turn');
    const prompt = JSON.stringify(input.prompt);
    if (prompt === undefined) throw new Error('Coordinator prompt must be JSON serializable');
    const started = Date.now();
    let finish!: () => void;
    let rejectStopped!: (error: Error) => void;
    const stopped = new Promise<never>((_resolve, reject) => {
      rejectStopped = reject;
    });
    // Starting a native Session is asynchronous; close/timeout may reject before a race is attached.
    void stopped.catch(() => {});
    const turn: ActiveTurn = {
      stopped: false,
      done: new Promise<void>((done) => {
        finish = done;
      }),
      finish: () => finish(),
      cancel: (error) => {
        if (turn.stopped) return;
        turn.stopped = true;
        rejectStopped(error);
        if (turn.handle)
          turn.stop = Promise.resolve()
            .then(() => turn.handle!.stop())
            .catch(() => {});
      },
    };
    this.active.set(input.sessionId, turn);
    let refKey: string | undefined;
    let ownsRef = false;
    let boundRef: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Pi may compact both before and after a reply. Only native compaction consumes the extra budget.
    const remaining = { model: this.timeoutMs, compaction: this.compactionTimeoutMs };
    let phase: keyof typeof remaining = 'model';
    let phaseStarted = 0;
    const expire = () => turn.cancel(new Error(phase === 'compaction'
      ? `Coordinator history compaction exceeded its ${this.compactionTimeoutMs} ms time limit`
      : 'Coordinator model request exceeded execution time limit'));
    const armTimer = () => {
      phaseStarted = performance.now();
      timer = setTimeout(expire, remaining[phase]);
    };
    let nativeStart: Promise<WorkerHandle> | undefined;
    let lateNativeCleanup: Promise<void> | undefined;
    let nativeDisposal: Promise<void> | undefined;
    const disposeNative = (handle: WorkerHandle) =>
      (nativeDisposal ??= Promise.resolve().then(() => handle.dispose()));
    const release = () => {
      if (ownsRef && refKey) this.nativeRefs.delete(refKey);
      if (this.active.get(input.sessionId) === turn) this.active.delete(input.sessionId);
      turn.finish();
    };
    const checkOpen = async () => {
      if (turn.stopped || this.closed) throw new Error('Coordinator turn was stopped before model execution');
    };
    try {
      if (input.sessionRef) {
        let canonical: string;
        try {
          canonical = await realpath(resolve(input.sessionRef));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT')
            throw Object.assign(
              new Error('The coordinator native Session file is missing', { cause: error }),
              { code: 'SESSION_UNAVAILABLE' },
            );
          throw error;
        }
        refKey = process.platform === 'win32' ? canonical.toLowerCase() : canonical;
        if (this.nativeRefs.has(refKey)) throw new Error('Native coordinator Session is already in use');
        this.nativeRefs.add(refKey);
        ownsRef = true;
      }
      await checkOpen();
      armTimer();
      const request: WorkerStart = {
        taskId: input.sessionId,
        assignmentId: input.turnId,
        cwd: this.config.readRoot,
        sessionRef: input.sessionRef,
        onModelTrace: input.operation
          ? this.modelLog.forTurn(input.operation, input.sessionId, input.turnId)
          : undefined,
        systemPrompt: input.systemPrompt,
        prompt,
        tools: input.tools,
        onEvent: (event) => {
          if (event.type !== 'status' || !timer || turn.stopped) return;
          const next = event.nativeType === 'compaction_start' ? 'compaction'
            : event.nativeType === 'compaction_end' ? 'model' : undefined;
          if (!next || next === phase) return;
          clearTimeout(timer);
          remaining[phase] -= performance.now() - phaseStarted;
          if (remaining[phase] <= 0) return expire();
          phase = next;
          armTimer();
        },
        onSessionReady: async (ref) => {
          await checkOpen();
          if (!ref.trim() || (boundRef && boundRef !== ref))
            throw new Error('Coordinator native binding is invalid');
          const actualKey = await nativeReferenceKey(ref);
          if (ownsRef && refKey !== actualKey)
            throw new Error('Coordinator native Session identity changed during open');
          if (!ownsRef) {
            if (this.nativeRefs.has(actualKey))
              throw new Error('Native coordinator Session is already in use');
            refKey = actualKey;
            this.nativeRefs.add(refKey);
            ownsRef = true;
          }
          await input.onSession(ref);
          await checkOpen();
          boundRef = ref;
        },
        beforeModelRequest: async () => {
          await checkOpen();
          if (!boundRef) throw new Error('Coordinator native Session binding has not been persisted');
          await input.beforeModelRequest?.();
          await checkOpen();
        },
      };
      nativeStart = this.harness().start(request);
      // If startup resolves after a timeout/close, it must not leave a detached live native handle.
      lateNativeCleanup = nativeStart
        .then(async (handle) => {
          if (!turn.stopped && !this.closed) return;
          turn.stop ??= Promise.resolve()
            .then(() => handle.stop())
            .catch(() => {});
          await turn.stop;
          await disposeNative(handle);
        })
        .catch(() => {});
      turn.handle = await Promise.race([nativeStart, stopped]);
      await checkOpen();
      if (!boundRef || turn.handle.sessionRef !== boundRef)
        throw new Error('Coordinator native handle did not persist its Session binding');
      const report = await Promise.race([turn.handle.completion, stopped]);
      this.usageSink({
        role: 'coordinator',
        sessionId: input.sessionId,
        turnId: input.turnId,
        durationMs: Date.now() - started,
        status: report.status,
        usage: report.usage,
      });
      if (report.status !== 'completed')
        throw new Error(report.error ?? `Coordinator model ${report.status}`);
      if (report.sessionRef !== turn.handle.sessionRef)
        throw new Error('Coordinator report changed its native Session identity');
      return { text: report.text, sessionRef: report.sessionRef, usage: report.usage };
    } finally {
      if (timer) clearTimeout(timer);
      timer = undefined;
      if (turn.handle) {
        try {
          if (turn.stopped) {
            turn.stop ??= Promise.resolve()
              .then(() => turn.handle!.stop())
              .catch(() => {});
            await turn.stop;
          }
          await disposeNative(turn.handle);
        } finally {
          release();
        }
      } else if (nativeStart && turn.stopped) {
        // Keep the identity lock until any still-starting native Session has been cleaned up.
        void lateNativeCleanup!.finally(release).catch(() => {});
      } else release();
      await this.modelLog.flush();
    }
  }
  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      for (const turn of this.active.values()) turn.cancel(new Error('Coordinator model driver closed'));
    }
    await Promise.allSettled([...this.active.values()].map((turn) => turn.done));
    await this.modelLog.flush();
  }
}
