import { createHash, randomUUID, type UUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { resolveInputDelivery, type InputDeliveryFact } from '../../kernel/shared/input-delivery.js';
import { inputPresentation, renderInputContent } from './input-content.js';
import type { NativeInputReceipt, WorkerInput, WorkerStart } from './types.js';

interface Entry {
  input: WorkerInput;
  messageId: UUID;
  content: string;
  receipts: NativeInputReceipt[];
  sent: boolean;
  previousQueues?: NativeInputReceipt[];
}

/** Claude persists its own conversation. This journal binds managed inputs to native user messages. */
export class ClaudeInputs {
  private readonly db: DatabaseSync;
  private readonly active = new Map<string, Entry>();
  private readonly reconciled = new Map<string, NativeInputReceipt>();
  readonly ref: string;

  constructor(
    path: string,
    readonly sessionId: UUID,
    private readonly start: WorkerStart,
  ) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      'PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS claude_inputs (session TEXT NOT NULL, input_id TEXT NOT NULL, digest TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(session,input_id))',
    );
    this.ref = 'claude:' + sessionId;
  }

  async reconcile(
    inputs: WorkerInput[],
    loadHistory: () => Promise<Array<{ id: string; text: string[] }>>,
  ): Promise<WorkerInput[]> {
    const pending: WorkerInput[] = [];
    let frames: Awaited<ReturnType<typeof loadHistory>> | undefined;
    for (const input of inputs) {
      const previous = input.previousDelivery;
      if (!previous) {
        pending.push(input);
        continue;
      }
      const row = this.db
        .prepare('SELECT record FROM claude_inputs WHERE session=? AND input_id=?')
        .get(this.sessionId, input.id);
      const prior: Entry | undefined = row && JSON.parse(String(row.record));
      if (prior && prior.input.text !== input.text) throw Error('Conflicting Claude input identity');
      if (prior?.sent === false) {
        pending.push(input);
        continue;
      }
      const facts = prior?.receipts ?? [];
      if (!facts.some((receipt) => receipt.stage === 'read')) {
        frames ??= await loadHistory();
        let messageId: string | undefined;
        for (const frame of frames) {
          for (const text of frame.text) {
            let value;
            try {
              value = JSON.parse(text);
            } catch {
              continue;
            }
            if (value?.inputId !== input.id) continue;
            if (
              value.text !== input.text ||
              (prior && frame.id !== prior.messageId) ||
              (messageId && messageId !== frame.id)
            )
              throw Error('Conflicting Claude input in native history');
            messageId = frame.id;
          }
        }
        // Claude exposes the current transcript chain, which can omit older messages after compaction.
        if (!messageId) throw Error('Previous Claude input delivery remains unresolved in native history');
        facts.push({
          id: `claude:${messageId}:${input.id}:read`,
          inputId: input.id,
          taskId: this.start.taskId,
          assignmentId: facts[0]?.assignmentId ?? previous.assignmentId,
          sessionRef: this.ref,
          nativeMessageId: messageId,
          nativeEntryId: messageId,
          stage: 'read',
          evidence: 'native_history',
          at: new Date().toISOString(),
          delivery: facts[0]?.delivery ?? previous.delivery,
        });
        if (prior)
          this.db
            .prepare('UPDATE claude_inputs SET record=? WHERE session=? AND input_id=?')
            .run(JSON.stringify(prior), this.sessionId, input.id);
      }
      for (const receipt of facts) {
        this.reconciled.set(receipt.id, receipt);
        await this.notify(receipt);
      }
    }
    return pending;
  }

  async reserve(inputs: WorkerInput[], first: boolean): Promise<{ id: UUID; content: string[] } | undefined> {
    const messageId = randomUUID();
    const entries: Entry[] = [];
    const seen = new Set<string>();
    // Persist the complete frame before Claude can consume it. An ambiguous previous send is never replayed.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const input of inputs) {
        if (!input.id?.trim() || !input.text?.trim())
          throw new Error('A stable input ID and nonempty text are required');
        if (seen.has(input.id)) throw new Error('Duplicate Claude input in one dispatch');
        seen.add(input.id);
        const digest = createHash('sha256')
          .update(JSON.stringify([input.text, input.role ?? 'work', input.routeRevision ?? 1]))
          .digest('hex');
        const row = this.db
          .prepare('SELECT digest, record FROM claude_inputs WHERE session=? AND input_id=?')
          .get(this.sessionId, input.id);
        let previousQueues: NativeInputReceipt[] | undefined;
        if (row) {
          if (row.digest !== digest) throw new Error('Conflicting Claude input identity');
          const prior = JSON.parse(String(row.record)) as Entry;
          if (this.active.has(input.id) || prior.receipts.some((receipt) => receipt.stage === 'read'))
            continue;
          if (prior.sent !== false)
            throw new Error(
              'Claude input was queued in an earlier dispatch without confirmed consumption; reconcile before replay',
            );
          // This was waiting in the adapter, never offered to the native client. It can safely move to the next assignment.
          previousQueues = [...(prior.previousQueues ?? []), ...prior.receipts];
        }
        const intent = resolveInputDelivery(input.role ?? 'work', input.deliveryIntent);
        const delivery: InputDeliveryFact = {
          requestedTiming: intent.timing,
          appliedTiming: first ? 'start' : 'followup',
          busy: !first,
          wake: true,
        };
        const identity = {
          ...input,
          inputId: input.id,
          presentation: inputPresentation({ inputId: input.id, role: input.role }),
          startContext: first && entries.length === 0 ? this.start.startContext : undefined,
        };
        const queued: NativeInputReceipt = {
          id: `claude:${messageId}:${input.id}:queued`,
          inputId: input.id,
          taskId: this.start.taskId,
          assignmentId: this.start.assignmentId,
          sessionRef: this.ref,
          nativeMessageId: messageId,
          stage: 'queued',
          at: new Date().toISOString(),
          delivery,
        };
        const entry = {
          input,
          messageId,
          content: renderInputContent(input.text, identity),
          receipts: [queued],
          sent: false,
          previousQueues,
        };
        this.db
          .prepare(
            'INSERT INTO claude_inputs VALUES(?,?,?,?) ON CONFLICT(session,input_id) DO UPDATE SET record=excluded.record',
          )
          .run(this.sessionId, input.id, digest, JSON.stringify(entry));
        entries.push(entry);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    for (const entry of entries) this.active.set(entry.input.id, entry);
    for (const entry of entries) await this.notify(entry.receipts[0]);
    return entries.length ? { id: messageId, content: entries.map((entry) => entry.content) } : undefined;
  }

  dispatch(messageId: string) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const entry of this.active.values()) {
        if (entry.messageId !== messageId) continue;
        const result = this.db
          .prepare(
            "UPDATE claude_inputs SET record=json_set(record,'$.sent',json('true')) WHERE session=? AND input_id=? AND json_extract(record,'$.messageId')=? AND json_extract(record,'$.sent')=0",
          )
          .run(this.sessionId, entry.input.id, messageId);
        if (!result.changes)
          throw new Error('The Claude input is already dispatched or has changed assignment');
        entry.sent = true;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  async read(messageId: string, text: string[]) {
    const frame = [...this.active.values()].filter((entry) => entry.messageId === messageId);
    if (!frame.length || frame.some((entry) => !text.includes(entry.content))) return;
    for (const entry of frame) await this.mark(entry, 'read', messageId);
  }

  async cover(messageId: string, assistantId: string) {
    for (const entry of this.active.values())
      if (entry.messageId === messageId && entry.receipts.some((receipt) => receipt.stage === 'read'))
        await this.mark(entry, 'covered', assistantId);
  }

  queued(inputId: string) {
    return this.active.get(inputId)?.receipts[0];
  }
  receipts() {
    return [...this.reconciled.values(), ...[...this.active.values()].flatMap((entry) => entry.receipts)];
  }
  close() {
    this.db.close();
  }

  private async mark(entry: Entry, stage: 'read' | 'covered', nativeId: string) {
    if (entry.receipts.some((receipt) => receipt.stage === stage)) return;
    const receipt: NativeInputReceipt = {
      ...entry.receipts[0],
      id: `claude:${entry.messageId}:${entry.input.id}:${stage}`,
      at: new Date().toISOString(),
      stage,
      nativeEntryId: entry.messageId,
      ...(stage === 'read'
        ? { evidence: 'native_history' }
        : { evidence: 'turn_end', coveredByEntryId: nativeId }),
    };
    entry.receipts.push(receipt);
    this.db
      .prepare('UPDATE claude_inputs SET record=? WHERE session=? AND input_id=?')
      .run(JSON.stringify(entry), this.sessionId, entry.input.id);
    await this.notify(receipt);
  }
  private async notify(receipt: NativeInputReceipt) {
    // The durable receipt is also available to the gateway on observation/completion.
    await Promise.resolve(this.start.onInputReceipt?.(receipt)).catch(() => {});
  }
}
