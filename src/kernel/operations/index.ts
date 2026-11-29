import type { Clock, IdGenerator, Repository, UnitOfWork } from '../shared/ports.js';
import type {
  Operation,
  OperationHandler,
  OperationKind,
  OperationPayloads,
  OperationWait,
} from './types.js';
export * from './types.js';

export class PermanentOperationError extends Error {}
export class UncertainOperationError extends Error {}
export type OperationTransition = 'retrying' | 'failed' | 'uncertain' | 'blocked' | 'recovered';

/** M executes durable intents; the registered domain handler owns their meaning. */
export class OperationRunner {
  private readonly active = new Map<string, { key: string; lane: string; promise: Promise<number> }>();
  private retryingFeedback = false;
  private stopped = false;
  private readonly handlers = new Map<OperationKind, OperationHandler<OperationKind>>();
  constructor(
    private readonly options: {
      operations: Repository<Operation>;
      uow: UnitOfWork;
      clock: Clock;
      ids: IdGenerator;
      serialKey?(operation: Operation): string;
      onStateChange?(operation: Operation, transition: OperationTransition): void;
    },
  ) {}

  private saveTransition(operation: Operation, transition: OperationTransition): void {
    const pending = {
      ...operation,
      lastFeedbackError: undefined,
      lastFeedbackTransition:
        operation.kind !== 'feedback.publish' && this.options.onStateChange ? transition : undefined,
    } as Operation;
    // The source fact and its pending explanation are one durable write. A restart may retry only the latter.
    this.options.operations.save(pending);
    this.notifyState(pending, transition);
  }

  private notifyState(operation: Operation, transition: OperationTransition): boolean {
    // Delivery failure is retained on the publisher operation and reconciled with its notice.
    // It must never publish another feedback incident about publishing feedback.
    if ((operation.kind as string) === 'feedback.publish' || !this.options.onStateChange) return false;
    try {
      this.options.onStateChange(operation, transition);
      const current = this.options.operations.get(operation.id);
      if (current?.lastFeedbackError || current?.lastFeedbackTransition)
        this.options.operations.save({
          ...current,
          lastFeedbackError: undefined,
          lastFeedbackTransition: undefined,
        });
      return true;
    } catch (error) {
      // The business effect may already be complete. A feedback hook cannot rewind its acknowledgement.
      try {
        const current = this.options.operations.get(operation.id) ?? operation;
        this.options.operations.save({
          ...current,
          lastFeedbackError:
            error instanceof Error ? error.message.slice(0, 500) : 'Feedback lifecycle hook failed',
          lastFeedbackTransition: transition,
        });
      } catch {
        /* A storage outage cannot make an already completed effect safe to replay. */
      }
      return false;
    }
  }

  /** Retries only the public explanation of a settled lifecycle fact, never its business effect. */
  retryFeedback(limit = 32): number {
    if (this.retryingFeedback || !this.options.onStateChange) return 0;
    this.retryingFeedback = true;
    let recovered = 0;
    try {
      for (const pending of this.options.operations
        .list()
        .filter((operation) => operation.kind !== 'feedback.publish' && operation.lastFeedbackTransition)
        .slice(0, Math.max(0, limit))) {
        const current = this.options.operations.get(pending.id);
        if (current?.lastFeedbackTransition && this.notifyState(current, current.lastFeedbackTransition))
          recovered++;
      }
    } finally {
      this.retryingFeedback = false;
    }
    return recovered;
  }

  register<K extends OperationKind>(kind: K, handler: OperationHandler<K>): void {
    if (this.handlers.has(kind)) throw new Error(`Handler already registered: ${kind}`);
    this.handlers.set(kind, handler as OperationHandler<OperationKind>);
  }

  enqueue<K extends OperationKind>(
    kind: K,
    payload: OperationPayloads[K],
    effectKey: string,
    notBefore?: string,
  ): Operation<K> {
    if (!effectKey.trim()) throw new Error('Operation requires an effect key');
    return this.options.uow.run(() => {
      const previous = this.options.operations.list().find((operation) => operation.effectKey === effectKey);
      if (previous) {
        if (previous.kind !== kind || JSON.stringify(previous.payload) !== JSON.stringify(payload))
          throw new Error('Operation effect key reused with different intent');
        return previous as Operation<K>;
      }
      const at = this.options.clock.now();
      const operation = {
        id: this.options.ids.next(),
        kind,
        payload,
        effectKey,
        state: 'pending',
        notBefore: notBefore ?? at,
        attempts: 0,
        createdAt: at,
        updatedAt: at,
      } as Operation<K>;
      this.options.operations.save(operation);
      return operation;
    });
  }

  recover(): void {
    this.options.uow.run(() => {
      for (const operation of this.options.operations
        .list()
        .filter((operation) => operation.state === 'running')) {
        const recovered: Operation = {
          ...operation,
          state: 'uncertain',
          updatedAt: this.options.clock.now(),
          lastError: 'Host restarted before effect acknowledgement',
        };
        this.saveTransition(recovered, 'uncertain');
      }
    });
  }

  private lane(operation: Operation): string {
    if (operation.kind === 'information.decide') return 'cognition';
    if (operation.kind === 'feedback.publish') return 'feedback';
    if (operation.kind === 'execution.stop') return 'stop';
    return 'control';
  }

  private key(operation: Operation): string {
    if (operation.kind === 'execution.stop') return `stop:${operation.payload.assignmentId}`;
    if (this.options.serialKey) return this.options.serialKey(operation);
    const payload = operation.payload as Record<string, unknown>;
    return typeof payload.taskId === 'string' ? `task:${payload.taskId}` : operation.effectKey;
  }

  /** Start bounded work without making the Host tick wait for a remote operation. */
  kickDue(limit = 32, lane: 'all' | 'control' | 'cognition' | 'feedback' = 'all'): Promise<number> {
    return this.runDue(limit, lane);
  }

  async drain(): Promise<void> {
    while (this.active.size) await Promise.all([...this.active.values()].map((value) => value.promise));
  }

  stopScheduling(): void {
    this.stopped = true;
  }

  wake(reference: OperationWait): number {
    let count = 0;
    for (const operation of this.options.operations.list())
      if (
        operation.state === 'waiting' &&
        operation.waitingFor?.kind === reference.kind &&
        operation.waitingFor.id === reference.id
      ) {
        this.options.operations.save({
          ...operation,
          state: 'pending',
          waitingFor: undefined,
          notBefore: this.options.clock.now(),
          updatedAt: this.options.clock.now(),
        });
        count++;
      }
    return count;
  }

  async runDue(limit = 32, lane: 'all' | 'control' | 'cognition' | 'feedback' = 'all'): Promise<number> {
    let completed = 0;
    let scheduled = 0;
    const visited = new Set<string>();
    while (!this.stopped && scheduled < limit) {
      const at = this.options.clock.now();
      const blocked = new Set([...this.active.values()].map((value) => value.key));
      const launched: Promise<number>[] = [];
      for (const queued of this.options.operations.list()) {
        if (scheduled >= limit) break;
        if (visited.has(queued.id)) continue;
        const category = this.lane(queued);
        if (lane !== 'all' && category !== lane && !(lane === 'control' && category === 'stop')) continue;
        if (!['pending', 'uncertain'].includes(queued.state)) continue;
        const key = this.key(queued);
        if (blocked.has(key) || this.active.has(queued.id)) continue;
        blocked.add(key);
        if (queued.notBefore > at) continue;
        const capacity = category === 'cognition' || category === 'feedback' ? 1 : 4;
        if ([...this.active.values()].filter((value) => value.lane === category).length >= capacity) continue;
        // Claim synchronously before running a handler, including when runDue is called again.
        const claim = { key, lane: category, promise: Promise.resolve(0) };
        this.active.set(queued.id, claim);
        const promise = this.execute(queued).finally(() => this.active.delete(queued.id));
        claim.promise = promise;
        launched.push(promise);
        visited.add(queued.id);
        scheduled++;
      }
      if (!launched.length) break;
      completed += (await Promise.all(launched)).reduce((sum, value) => sum + value, 0);
    }
    return completed;
  }

  private async execute(queued: Operation): Promise<number> {
    const handler = this.handlers.get(queued.kind);
    if (!handler) {
      const blocked = {
        ...queued,
        lastError: 'No runtime handler is registered for this operation',
        updatedAt: this.options.clock.now(),
      } as Operation;
      this.saveTransition(blocked, 'blocked');
      return 0;
    }
    let operation = this.options.operations.get(queued.id)!;
    if (!['pending', 'uncertain'].includes(operation.state)) return 0;
    try {
      if (operation.state === 'uncertain') {
        if (!handler.reconcile) {
          const blocked = {
            ...operation,
            lastError: 'The uncertain operation requires reconciliation before it can continue',
            updatedAt: this.options.clock.now(),
          } as Operation;
          this.saveTransition(blocked, 'blocked');
          return 0;
        }
        const result = await handler.reconcile(operation);
        if (result !== 'retry') {
          const reconciled = {
            ...operation,
            state: result.state,
            receipt: result.receipt,
            updatedAt: this.options.clock.now(),
            ...(result.state === 'acknowledged' ? { lastError: undefined } : {}),
          } as Operation;
          if (result.state === 'waiting')
            this.options.operations.save({ ...reconciled, waitingFor: result.waitingFor });
          else this.saveTransition(reconciled, result.state === 'acknowledged' ? 'recovered' : 'uncertain');
          return result.state === 'acknowledged' ? 1 : 0;
        }
      }
      operation = {
        ...operation,
        state: 'running',
        attempts: operation.attempts + 1,
        updatedAt: this.options.clock.now(),
      };
      this.options.operations.save(operation);
      const result = await handler.execute(operation);
      const settled = {
        ...operation,
        state: result?.state ?? 'acknowledged',
        receipt: result?.receipt,
        waitingFor: result?.waitingFor,
        attempts: result?.state === 'waiting' ? operation.attempts - 1 : operation.attempts,
        updatedAt: this.options.clock.now(),
        lastError: undefined,
      } as Operation;
      if (settled.state === 'waiting' && !operation.lastError) this.options.operations.save(settled);
      else if (settled.state === 'waiting') this.saveTransition(settled, 'recovered');
      else this.saveTransition(settled, settled.state === 'acknowledged' ? 'recovered' : 'uncertain');
      return !result || result.state === 'acknowledged' ? 1 : 0;
    } catch (error) {
      const failed = this.options.operations.get(operation.id) ?? operation;
      const state =
        error instanceof PermanentOperationError
          ? 'failed'
          : error instanceof UncertainOperationError
            ? 'uncertain'
            : 'pending';
      const delay = Math.min(60_000, 500 * 2 ** Math.min(failed.attempts, 7));
      const rejected = {
        ...failed,
        state,
        notBefore: new Date(Date.parse(this.options.clock.now()) + delay).toISOString(),
        updatedAt: this.options.clock.now(),
        lastError: error instanceof Error ? error.message.slice(0, 500) : 'Operation failed',
      } as Operation;
      this.saveTransition(
        rejected,
        state === 'failed' ? 'failed' : state === 'uncertain' ? 'uncertain' : 'retrying',
      );
      return 0;
    }
  }

  list(): Operation[] {
    return this.options.operations.list();
  }
}
