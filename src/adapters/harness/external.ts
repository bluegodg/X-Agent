import { createHash, randomUUID } from 'node:crypto';
import type {
  HarnessAdapter,
  WorkerEvent,
  WorkerHandle,
  WorkerInput,
  WorkerReport,
  WorkerStart,
} from './types.js';

export interface ExternalWorkerStore {
  get<T>(collection: string, id: string): T | undefined;
  list<T>(collection: string): T[];
  put(collection: string, id: string, value: unknown): void;
  transaction<T>(operation: () => T): T;
}

export interface ExternalOutbound {
  peerId: string;
  threadId: string;
  text: string;
  messageId: string;
  /** Host-internal IDs; the communication adapter does not put them on the wire. */
  taskInputId?: string;
  assignmentId?: string;
  collaboration: { type: 'request' | 'input' | 'cancel'; id: string; goal?: string; input?: string };
}

export interface ExternalReport {
  type: 'accepted' | 'rejected' | 'progress' | 'result' | 'cancelled';
  id: string;
  result?: string;
  text?: string;
}

export interface ExternalAssignment {
  id: string;
  taskId: string;
  peerId: string;
  assignmentIds: string[];
  activeAssignmentId: string;
  threadId: string;
  prompt: string;
  state: 'requested' | 'accepted' | 'working' | 'completed' | 'rejected' | 'cancel_requested' | 'cancelled';
  localTracking: 'attached' | 'detached' | 'stopped';
  result?: string;
  reason?: string;
  createdAt: string;
  updatedAt: string;
  reports: Array<ExternalReport & { at: string }>;
}

export interface ExternalOperation {
  id: string;
  assignmentId: string;
  payload: ExternalOutbound;
  state: 'pending' | 'enqueued';
  createdAt: string;
  enqueuedAt?: string;
  lastError?: string;
}

interface Tracker {
  assignmentId: string;
  settled: boolean;
  resolve(report: WorkerReport): void;
  onEvent?: (event: WorkerEvent) => void;
}

const ASSIGNMENTS = 'external_worker_assignments';
const OPERATIONS = 'external_worker_outbox';
const now = () => new Date().toISOString();

/** Task C: a local durable handle to an independently managed external Peer. */
export class ExternalHarness implements HarnessAdapter {
  readonly kind: string;
  readonly capabilities = {
    persistentSession: true,
    additionalInput: true,
    cooperativeStop: false,
    detachable: true,
    localTools: false,
    directMemory: false,
    confirmationBoundary: 'request only; remote execution facts require an authenticated report',
    sessionContinuation: 'assignment tracking only; new work needs a new assignment',
  } as const;
  private readonly trackers = new Map<string, Tracker>();
  private flushing = false;

  constructor(
    private readonly options: {
      store: ExternalWorkerStore;
      peerId: string;
      send: (payload: ExternalOutbound) => unknown;
    },
  ) {
    if (!options.peerId.trim()) throw new Error('External Worker requires a registered Peer');
    this.kind = `external:${options.peerId}`;
  }

  listAssignments(): ExternalAssignment[] {
    return this.options.store
      .list<ExternalAssignment>(ASSIGNMENTS)
      .filter((assignment) => assignment.peerId === this.options.peerId);
  }

  listOperations(): ExternalOperation[] {
    const ids = new Set(this.listAssignments().map((assignment) => assignment.id));
    return this.options.store
      .list<ExternalOperation>(OPERATIONS)
      .filter((operation) => ids.has(operation.assignmentId));
  }

  private save(assignment: ExternalAssignment): void {
    this.options.store.put(ASSIGNMENTS, assignment.id, { ...assignment, updatedAt: now() });
  }

  private queue(
    assignment: ExternalAssignment,
    type: ExternalOutbound['collaboration']['type'],
    text: string,
    suffix: string,
    taskInputId?: string,
  ): void {
    const id = `external:${assignment.id}:${suffix}`;
    const existing = this.options.store.get<ExternalOperation>(OPERATIONS, id);
    if (existing) {
      if (type === 'input' && existing.payload.text !== text)
        throw new Error('External input ID conflicts with its previously queued content');
      return;
    }
    const collaboration: ExternalOutbound['collaboration'] = { type, id: assignment.id };
    if (type === 'request') collaboration.goal = text;
    if (type === 'input') collaboration.input = text;
    const payload: ExternalOutbound = {
      peerId: assignment.peerId,
      threadId: assignment.threadId,
      text,
      messageId: id,
      taskInputId,
      assignmentId: assignment.activeAssignmentId,
      collaboration,
    };
    this.options.store.put(OPERATIONS, id, {
      id,
      assignmentId: assignment.id,
      payload,
      state: 'pending',
      createdAt: now(),
    } satisfies ExternalOperation);
  }

  /** Enqueue through COM. Stable message IDs make a crash between enqueue and marking safe to retry. */
  async flushOutbound(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      for (const original of this.listOperations().filter((operation) => operation.state === 'pending')) {
        try {
          await this.options.send(original.payload);
          this.options.store.put(OPERATIONS, original.id, {
            ...original,
            state: 'enqueued',
            enqueuedAt: now(),
          });
        } catch {
          this.options.store.put(OPERATIONS, original.id, {
            ...original,
            lastError: 'Communication enqueue not confirmed; retry with the same message ID',
          });
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  async start(input: WorkerStart): Promise<WorkerHandle> {
    let assignment: ExternalAssignment;
    if (input.sessionRef) {
      if (!input.sessionRef.startsWith('external:')) throw new Error('Invalid external assignment reference');
      const existing = this.options.store.get<ExternalAssignment>(
        ASSIGNMENTS,
        input.sessionRef.slice('external:'.length),
      );
      if (!existing || existing.peerId !== this.options.peerId || existing.taskId !== input.taskId)
        throw new Error('External assignment does not belong to this Task and Peer');
      assignment = existing;
    } else {
      assignment = {
        id: randomUUID(),
        taskId: input.taskId,
        peerId: this.options.peerId,
        assignmentIds: [],
        activeAssignmentId: input.assignmentId,
        threadId: `external-task:${input.taskId}`,
        prompt: input.prompt,
        state: 'requested',
        localTracking: 'attached',
        createdAt: now(),
        updatedAt: now(),
        reports: [],
      };
    }
    if (this.trackers.has(assignment.id))
      throw new Error('External assignment already has a live local tracker');
    assignment = {
      ...assignment,
      activeAssignmentId: input.assignmentId,
      assignmentIds: [...new Set([...assignment.assignmentIds, input.assignmentId])],
      localTracking: 'attached',
    };
    this.options.store.transaction(() => {
      this.save(assignment);
      if (!input.sessionRef) this.queue(assignment, 'request', input.prompt, 'request');
    });
    const sessionRef = `external:${assignment.id}`;
    let resolve!: (report: WorkerReport) => void;
    const completion = new Promise<WorkerReport>((done) => {
      resolve = done;
    });
    const tracker: Tracker = {
      assignmentId: input.assignmentId,
      settled: false,
      resolve,
      onEvent: input.onEvent,
    };
    this.trackers.set(assignment.id, tracker);
    input.onEvent?.({
      type: 'started',
      nativeType: 'external.local_tracking',
      text: 'Local external assignment tracking started; remote acceptance is not yet implied',
    });
    const storedReport = this.terminalReport(assignment, sessionRef);
    if (storedReport) this.settle(assignment.id, storedReport);
    await this.flushOutbound();
    return {
      sessionRef,
      completion,
      addInput: (text) =>
        this.addInput(sessionRef, {
          id: `legacy:${createHash('sha256').update(text).digest('hex')}`,
          text,
        }),
      stop: async () => {
        if (tracker.settled) return;
        const current = this.get(assignment.id);
        this.options.store.transaction(() => {
          this.save({ ...current, state: 'cancel_requested', localTracking: 'stopped' });
          this.queue(
            current,
            'cancel',
            'Cancellation requested. Confirm actual remote execution state separately.',
            'cancel',
          );
        });
        await this.flushOutbound();
        this.settle(assignment.id, {
          status: 'stopped',
          sessionRef,
          text: 'Local tracking stopped; cancellation requested. Remote execution may still be running.',
          error: 'EXTERNAL_STOP_UNCONFIRMED',
        });
      },
      dispose: () => {
        const current = this.get(assignment.id);
        this.save({
          ...current,
          localTracking: current.localTracking === 'stopped' ? 'stopped' : 'detached',
        });
        if (!tracker.settled) {
          this.settle(assignment.id, {
            status: 'stopped',
            sessionRef,
            text: 'Local tracking detached. External work was not cancelled and may still be running.',
            error: 'EXTERNAL_TRACKING_DETACHED',
          });
        }
        if (this.trackers.get(assignment.id) === tracker) this.trackers.delete(assignment.id);
      },
    };
  }

  /** Preserve the host TaskInput identity through the durable external outbox. */
  async addInput(sessionRef: string, input: WorkerInput): Promise<{ delivery: 'queued' }> {
    if (
      input.role === 'reference' ||
      (input.deliveryIntent &&
        (input.deliveryIntent.timing !== 'followup' || input.deliveryIntent.selection !== 'default'))
    )
      throw Object.assign(
        new Error(
          'External collaboration messages do not support native input scheduling or passive reference',
        ),
        { code: 'UNSUPPORTED_INPUT_DELIVERY' },
      );
    if (!sessionRef.startsWith('external:')) throw new Error('Invalid external assignment reference');
    const current = this.get(sessionRef.slice('external:'.length));
    const tracker = this.trackers.get(current.id);
    if (
      !tracker ||
      tracker.settled ||
      ['completed', 'rejected', 'cancelled', 'cancel_requested'].includes(current.state)
    )
      throw new Error('External assignment is not accepting additional input');
    if (!input.id.trim() || !input.text.trim()) throw new Error('External input ID and text are required');
    const key = createHash('sha256').update(input.id).digest('hex');
    this.options.store.transaction(() => this.queue(current, 'input', input.text, `input:${key}`, input.id));
    await this.flushOutbound();
    tracker.onEvent?.({
      type: 'input',
      nativeType: 'external.input_queued',
      delivery: 'queued',
      text: 'Supplementary input queued; remote handling is not confirmed',
    });
    return { delivery: 'queued' };
  }

  private get(id: string): ExternalAssignment {
    const assignment = this.options.store.get<ExternalAssignment>(ASSIGNMENTS, id);
    if (!assignment || assignment.peerId !== this.options.peerId)
      throw new Error('Unknown external assignment');
    return assignment;
  }

  private terminalReport(assignment: ExternalAssignment, sessionRef: string): WorkerReport | undefined {
    if (assignment.state === 'completed')
      return { status: 'completed', text: assignment.result ?? '', sessionRef };
    if (assignment.state === 'rejected')
      return {
        status: 'failed',
        text: assignment.reason ?? 'External Peer rejected the assignment',
        error: 'EXTERNAL_REJECTED',
        sessionRef,
      };
    if (assignment.state === 'cancelled')
      return { status: 'stopped', text: 'External Peer reported cancellation complete.', sessionRef };
    return undefined;
  }

  private settle(id: string, report: WorkerReport): void {
    const tracker = this.trackers.get(id);
    if (!tracker || tracker.settled) return;
    tracker.settled = true;
    tracker.onEvent?.({ type: 'settled', nativeType: 'external.local_settled', text: report.text });
    tracker.resolve(report);
  }

  /** Caller must pass the authenticated transport identity, never the message's claimed author. */
  acceptReport(authenticatedPeerId: string, report: ExternalReport): boolean {
    const assignment = this.options.store.get<ExternalAssignment>(ASSIGNMENTS, report.id);
    if (!assignment || assignment.peerId !== this.options.peerId) return false;
    if (authenticatedPeerId !== assignment.peerId)
      throw new Error('External report is not from the bound authenticated Peer');
    if (!['accepted', 'rejected', 'progress', 'result', 'cancelled'].includes(report.type))
      throw new Error('Unsupported external report type');
    if (report.type === 'result' && !report.result?.trim())
      throw new Error('External result must contain actual content');
    const sessionRef = `external:${assignment.id}`;
    const duplicate = assignment.reports.some(
      (entry) => entry.type === report.type && entry.result === report.result && entry.text === report.text,
    );
    if (duplicate) return true;
    const next: ExternalAssignment = {
      ...assignment,
      reports: [...assignment.reports, { ...report, at: now() }],
    };
    // Late progress or a conflicting repeated result never overwrites the first terminal fact.
    if (!['completed', 'rejected', 'cancelled'].includes(assignment.state)) {
      if (report.type === 'result') {
        next.state = 'completed';
        next.result = report.result;
      } else if (report.type === 'rejected') {
        next.state = 'rejected';
        next.reason = report.text ?? 'External Peer rejected the assignment';
      } else if (report.type === 'cancelled') next.state = 'cancelled';
      else if (assignment.state !== 'cancel_requested')
        next.state = report.type === 'accepted' ? 'accepted' : 'working';
    }
    this.save(next);
    this.trackers.get(assignment.id)?.onEvent?.({
      type: 'status',
      nativeType: `external.${report.type}`,
      text: report.text ?? report.result ?? report.type,
    });
    const result = this.terminalReport(next, sessionRef);
    if (result) this.settle(assignment.id, result);
    return true;
  }
}
