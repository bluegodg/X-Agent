import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { openAssignmentJournal } from './assignment-journal.js';
import { toNamespacedPath } from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { AgentSession, SessionManager } from '@earendil-works/pi-coding-agent';
import type { NativeInputReceipt, WorkerInput, WorkerStartContext } from './types.js';
import { inputPresentation, originalInputContent, renderInputContent } from './input-content.js';
import {
  resolveInputDelivery,
  type InputDeliveryFact,
  type InputDeliveryIntent,
} from '../../kernel/shared/input-delivery.js';

const MESSAGE = 'x-agent-input';
const TURN = 'x-agent-input-turn';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
interface PendingInput extends WorkerInput {
  hash: string;
  nativeMessageId: string;
  assignmentId: string;
  queuedAt: string;
  nativeEntryId?: string;
  readAt?: string;
  coveredAt?: string;
  delivery?: InputDeliveryFact;
}
interface InputDetails {
  taskId: string;
  inputId: string;
  workerInstruction?: string;
  nativeMessageId: string;
  textHash: string;
  assignmentId: string;
  queuedAt: string;
  role?: WorkerInput['role'];
  routeRevision?: number;
  deliveryIntent?: InputDeliveryIntent;
  delivery?: InputDeliveryFact;
  informationId?: string;
  parentInformationId?: string;
  returnedRemainder?: WorkerInput['returnedRemainder'];
  startContext?: WorkerStartContext;
  presentation?: string;
}

/** Durable, Session-scoped inbox. It uses public native custom messages, not prose ID markers. */
export class PiInputInbox {
  private readonly db: DatabaseSync;
  private readonly queued = new Set<string>();
  private readonly appended = new WeakMap<object, string>();
  private delivery = Promise.resolve();
  private closed = false;
  private cached: NativeInputReceipt[] = [];
  private restore: () => void;
  private flushNative(): void {
    const fd = openSync(this.options.sessionRef, 'r+');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  constructor(
    private readonly options: {
      taskId: string;
      assignmentId: string;
      sessionRef: string;
      manager: SessionManager;
      onReceipt?: (receipt: NativeInputReceipt) => void | Promise<void>;
      onCallbackError?: (error: unknown) => void;
    },
  ) {
    // Node fs supports long Windows paths, while SQLite's own VFS needs the
    // extended path prefix. Keep public/native Session references unchanged.
    this.db = openAssignmentJournal(
      toNamespacedPath(options.sessionRef + '.inputs.sqlite'),
      'CREATE TABLE inbox(id TEXT PRIMARY KEY,payload TEXT NOT NULL); CREATE TABLE receipts(id TEXT PRIMARY KEY,payload TEXT NOT NULL,acknowledged INTEGER NOT NULL DEFAULT 0);',
    );
    const manager = options.manager;
    const custom = manager.appendCustomMessageEntry.bind(manager),
      message = manager.appendMessage.bind(manager);
    manager.appendCustomMessageEntry = (type, content, display, details) => {
      const id = custom(type, content, display, details);
      if (type === MESSAGE) {
        this.flushNative();
        this.read(details, content, id, manager.getEntry(id)!.timestamp);
      }
      return id;
    };
    manager.appendMessage = (value) => {
      const id = message(value);
      if (value && typeof value === 'object') this.appended.set(value, id);
      return id;
    };
    this.restore = () => {
      manager.appendCustomMessageEntry = custom;
      manager.appendMessage = message;
    };
    try {
      this.reconcileHistory();
    } catch (error) {
      this.restore();
      this.db.close();
      throw error;
    }
  }
  private get(id: string): PendingInput | undefined {
    const row = this.db.prepare('SELECT payload FROM inbox WHERE id=?').get(id);
    return row ? (JSON.parse(String(row.payload)) as PendingInput) : undefined;
  }
  private rows(): PendingInput[] {
    return this.db
      .prepare('SELECT payload FROM inbox ORDER BY rowid')
      .all()
      .map((row) => JSON.parse(String(row.payload)) as PendingInput);
  }
  private save(input: PendingInput): void {
    this.db
      .prepare(
        'INSERT INTO inbox(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload',
      )
      .run(input.id, JSON.stringify(input));
  }
  private receipt(
    input: PendingInput,
    stage: NativeInputReceipt['stage'],
    at: string,
    evidence?: NativeInputReceipt['evidence'],
    coveredByEntryId?: string,
  ): NativeInputReceipt {
    const value: NativeInputReceipt = {
      id: 'pi-input-' + digest(input.nativeMessageId + '\0' + stage),
      inputId: input.id,
      taskId: this.options.taskId,
      assignmentId: input.assignmentId,
      sessionRef: this.options.sessionRef,
      nativeMessageId: input.nativeMessageId,
      ...(input.nativeEntryId ? { nativeEntryId: input.nativeEntryId } : {}),
      stage,
      at,
      ...(evidence ? { evidence } : {}),
      ...(coveredByEntryId ? { coveredByEntryId } : {}),
      ...(input.delivery ? { delivery: input.delivery } : {}),
    };
    this.db
      .prepare('INSERT OR IGNORE INTO receipts(id,payload) VALUES(?,?)')
      .run(value.id, JSON.stringify(value));
    return value;
  }
  private transaction(work: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  enqueue(
    value: WorkerInput,
    options: { startup?: boolean; delivery?: InputDeliveryFact } = {},
  ): NativeInputReceipt {
    if (this.closed) throw new Error('Native input inbox is closed');
    if (!value.id || !value.text.trim()) throw new Error('A stable input ID and nonempty text are required');
    let input = this.get(value.id);
    if (input && input.hash !== digest(value.text))
      throw new Error('Native input ID is already bound to different text');
    const role = value.role ?? 'work';
    const deliveryIntent = resolveInputDelivery(role, value.deliveryIntent);
    if (
      input &&
      !options.startup &&
      ((input.role ?? 'work') !== role ||
        (input.routeRevision ?? 1) !== (value.routeRevision ?? 1) ||
        JSON.stringify(resolveInputDelivery(input.role ?? 'work', input.deliveryIntent)) !==
          JSON.stringify(deliveryIntent))
    )
      throw new Error('Native input ID is already bound to a different role, route or delivery intent');
    if (
      options.startup &&
      input?.nextAssignment &&
      !input.readAt &&
      input.assignmentId !== this.options.assignmentId
    ) {
      input = {
        ...input,
        nextAssignment: undefined,
        assignmentId: this.options.assignmentId,
        delivery: options.delivery,
      };
      this.save(input);
    }
    if (!input) {
      input = {
        ...value,
        role,
        deliveryIntent,
        ...(options.delivery ? { delivery: options.delivery } : {}),
        hash: digest(value.text),
        nativeMessageId:
          'x-agent:' +
          digest(this.options.taskId + '\0' + this.options.manager.getSessionId() + '\0' + value.id),
        assignmentId: this.options.assignmentId,
        queuedAt: new Date().toISOString(),
      };
      const row = input;
      this.transaction(() => {
        this.save(row);
        this.receipt(row, 'queued', row.queuedAt);
      });
    }
    this.schedule();
    return this.receipts()
      .filter((receipt) => receipt.inputId === value.id)
      .at(-1)!;
  }
  unread(): PendingInput[] {
    return this.closed
      ? []
      : this.rows().filter((input) => !input.nextAssignment && !input.readAt && !this.queued.has(input.id));
  }
  async queue(
    session: AgentSession,
    input: PendingInput,
    mode: 'steer' | 'followup' | 'passive' | 'nextTurn' | 'start',
    startContext?: WorkerStartContext,
  ): Promise<void> {
    if (this.queued.has(input.id) || this.get(input.id)?.readAt) return;
    this.queued.add(input.id);
    try {
      const identity = {
        inputId: input.id,
        ...(input.workerInstruction && { workerInstruction: input.workerInstruction }),
        role: input.role,
        informationId: input.informationId,
        parentInformationId: input.parentInformationId,
        routeRevision: input.routeRevision,
        returnedRemainder: input.returnedRemainder,
        ...(startContext ? { startContext } : {}),
      };
      await session.sendCustomMessage(
        {
          customType: MESSAGE,
          content: renderInputContent(input.text, identity),
          display: true,
          details: {
            ...identity,
            taskId: this.options.taskId,
            nativeMessageId: input.nativeMessageId,
            textHash: input.hash,
            assignmentId: input.assignmentId,
            queuedAt: input.queuedAt,
            deliveryIntent: input.deliveryIntent,
            delivery: input.delivery,
            presentation: inputPresentation(identity),
          } satisfies InputDetails,
        },
        mode === 'nextTurn'
          ? { deliverAs: 'nextTurn' }
          : mode === 'passive'
            ? { triggerTurn: false }
            : { deliverAs: mode === 'followup' ? 'followUp' : 'steer', triggerTurn: true },
      );
    } catch (error) {
      this.queued.delete(input.id);
      throw error;
    }
  }
  private read(details: unknown, content: unknown, nativeEntryId: string, at: string): void {
    const value = details as InputDetails | undefined;
    if (!value || value.taskId !== this.options.taskId) return;
    const original = originalInputContent(content, value);
    let input = this.get(value.inputId);
    // Rebuild a missing index only from typed native metadata and exact content, never prose guesses.
    if (
      !input &&
      typeof value.assignmentId === 'string' &&
      value.assignmentId &&
      typeof value.queuedAt === 'string' &&
      value.textHash === digest(original) &&
      value.nativeMessageId ===
        'x-agent:' +
          digest(this.options.taskId + '\0' + this.options.manager.getSessionId() + '\0' + value.inputId)
    ) {
      input = {
        id: value.inputId,
        text: original,
        hash: value.textHash,
        nativeMessageId: value.nativeMessageId,
        assignmentId: value.assignmentId,
        queuedAt: value.queuedAt,
        ...(value.role ? { role: value.role } : {}),
        ...(value.routeRevision ? { routeRevision: value.routeRevision } : {}),
        ...(value.deliveryIntent ? { deliveryIntent: value.deliveryIntent } : {}),
        ...(value.delivery ? { delivery: value.delivery } : {}),
        ...(value.informationId ? { informationId: value.informationId } : {}),
        ...(value.parentInformationId ? { parentInformationId: value.parentInformationId } : {}),
        ...(value.workerInstruction && { workerInstruction: value.workerInstruction }),
        ...(value.returnedRemainder ? { returnedRemainder: value.returnedRemainder } : {}),
      };
      const restored = input;
      this.transaction(() => {
        this.save(restored);
        this.receipt(restored, 'queued', restored.queuedAt);
      });
    }
    if (!input) return;
    if (
      value.nativeMessageId !== input.nativeMessageId ||
      value.textHash !== input.hash ||
      (value.role ?? 'work') !== (input.role ?? 'work') ||
      (value.presentation !== undefined && value.informationId !== input.informationId) ||
      digest(original) !== input.hash
    )
      throw new Error('Native input history does not match its durable message identity');
    if (input.nativeEntryId && input.nativeEntryId !== nativeEntryId)
      throw new Error('Native input was appended twice to one Session');
    if (input.readAt) return;
    const read = { ...input, nativeEntryId, readAt: at };
    this.transaction(() => {
      this.save(read);
      this.receipt(read, 'read', at, 'native_history');
    });
    this.queued.delete(input.id);
    this.schedule();
  }
  private cover(ids: string[], entryId: string, at: string, evidence: NativeInputReceipt['evidence']): void {
    const ancestors = new Set(this.options.manager.getBranch(entryId).map((entry) => entry.id));
    for (const id of ids) {
      const input = this.get(id);
      if (!input?.readAt || input.coveredAt) continue;
      if (!input.nativeEntryId || input.nativeEntryId === entryId || !ancestors.has(input.nativeEntryId))
        continue;
      const covered = { ...input, coveredAt: at };
      this.transaction(() => {
        this.save(covered);
        this.receipt(covered, 'covered', at, evidence, entryId);
      });
    }
    this.schedule();
  }
  nativeEntryId(message: AssistantMessage): string | undefined {
    return this.appended.get(message);
  }
  turnEnded(message: AssistantMessage): void {
    if (this.closed || ['error', 'aborted', 'length'].includes(message.stopReason)) return;
    const entryId = this.appended.get(message);
    if (!entryId) return;
    const ancestors = new Set(this.options.manager.getBranch(entryId).map((entry) => entry.id));
    const inputs = this.rows()
      .filter(
        (input) =>
          input.readAt && !input.coveredAt && input.nativeEntryId && ancestors.has(input.nativeEntryId),
      )
      .map((input) => input.id);
    if (!inputs.length) return;
    const at = this.options.manager.getEntry(entryId)!.timestamp;
    this.options.manager.appendCustomEntry(TURN, {
      taskId: this.options.taskId,
      inputIds: inputs,
      assistantEntryId: entryId,
      at,
    });
    this.flushNative();
    this.cover(inputs, entryId, at, 'turn_end');
  }
  /** Raw append-only entries survive compaction; never derive consumption from current LLM text. */
  reconcileHistory(): void {
    if (this.closed) return;
    const seen: string[] = [];
    const entries = this.options.manager.getEntries();
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    const turnProofs = new Map<string, Set<string>>();
    for (const entry of entries) {
      if (entry.type !== 'custom' || entry.customType !== TURN) continue;
      const proof = entry.data as
        { taskId?: string; inputIds?: string[]; assistantEntryId?: string } | undefined;
      if (proof?.taskId === this.options.taskId && proof.assistantEntryId && Array.isArray(proof.inputIds))
        turnProofs.set(proof.assistantEntryId, new Set(proof.inputIds));
    }
    for (const entry of entries) {
      if (entry.type === 'custom_message' && entry.customType === MESSAGE) {
        this.read(entry.details, entry.content, entry.id, entry.timestamp);
        const value = entry.details as InputDetails | undefined;
        if (value?.taskId === this.options.taskId && this.get(value.inputId)?.readAt)
          seen.push(value.inputId);
      } else if (
        entry.type === 'message' &&
        entry.message.role === 'assistant' &&
        entry.message.stopReason === 'stop'
      ) {
        for (const id of seen)
          this.cover(
            [id],
            entry.id,
            entry.timestamp,
            turnProofs.get(entry.id)?.has(id) ? 'turn_end' : 'native_history',
          );
      } else if (entry.type === 'custom' && entry.customType === TURN) {
        const proof = entry.data as
          { taskId?: string; inputIds?: string[]; assistantEntryId?: string; at?: string } | undefined;
        const assistant = proof?.assistantEntryId ? byId.get(proof.assistantEntryId) : undefined;
        if (
          proof?.taskId === this.options.taskId &&
          proof.inputIds &&
          assistant?.type === 'message' &&
          assistant.message.role === 'assistant' &&
          !['error', 'aborted', 'length'].includes(assistant.message.stopReason)
        )
          this.cover(
            proof.inputIds.filter((id) => seen.includes(id)),
            assistant.id,
            proof.at ?? entry.timestamp,
            'turn_end',
          );
      }
    }
    this.schedule();
  }
  receipts(): NativeInputReceipt[] {
    if (this.closed) return structuredClone(this.cached);
    return this.db
      .prepare('SELECT payload FROM receipts ORDER BY rowid')
      .all()
      .map((row) => JSON.parse(String(row.payload)) as NativeInputReceipt);
  }
  private schedule(): void {
    if (!this.options.onReceipt || this.closed) return;
    this.delivery = this.delivery.then(async () => {
      if (this.closed) return;
      for (const row of this.db
        .prepare('SELECT id,payload FROM receipts WHERE acknowledged=0 ORDER BY rowid')
        .all()) {
        try {
          await this.options.onReceipt!(JSON.parse(String(row.payload)) as NativeInputReceipt);
          this.db.prepare('UPDATE receipts SET acknowledged=1 WHERE id=?').run(String(row.id));
        } catch (error) {
          this.options.onCallbackError?.(error);
          break;
        }
      }
    });
  }
  async flush(): Promise<void> {
    this.schedule();
    await this.delivery;
  }
  async close(): Promise<void> {
    if (this.closed) return;
    this.reconcileHistory();
    await this.flush();
    this.cached = this.receipts();
    this.restore();
    this.closed = true;
    this.db.close();
  }
}
