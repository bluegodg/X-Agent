import type { DatabaseSync } from 'node:sqlite';
import type { WorkerActivity, WorkerActivitySink } from '../../kernel/execution/contracts.js';

/** One immutable, user-visible native event. Assignment ownership is supplied by the Host. */
export type TranscriptItem = WorkerActivity & {
  cursor: number;
  assignmentId: string;
  harness: string;
};
type Binding = { taskId: string; assignmentId: string; harness: string };

/** Host archive or node outbox, using the already-owned SQLite connection in each process. */
export class WorkerTranscript {
  private pending = new Map<string, { binding: Binding; activity: WorkerActivity }>();
  private timer?: ReturnType<typeof setTimeout>;
  private readonly insert;
  private closed = false;
  constructor(private readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS worker_transcript (
      cursor INTEGER PRIMARY KEY AUTOINCREMENT, task TEXT NOT NULL, assignment TEXT NOT NULL,
      harness TEXT NOT NULL, sequence INTEGER NOT NULL, activity TEXT NOT NULL,
      UNIQUE(assignment, sequence)
    );
    CREATE INDEX IF NOT EXISTS worker_transcript_task ON worker_transcript(task,cursor)`);
    this.insert = db.prepare(`INSERT INTO worker_transcript(task,assignment,harness,sequence,activity)
      VALUES(?,?,?,?,?) ON CONFLICT(assignment,sequence) DO NOTHING`);
  }

  readonly capture: WorkerActivitySink = (spec, activity) => {
    if (this.closed) return;
    const binding = { taskId: spec.taskId, assignmentId: spec.assignmentId, harness: spec.placement.harness };
    const prior = this.pending.get(spec.assignmentId);
    if (
      activity.type === 'text' &&
      prior &&
      prior.activity.nativeMessageId === activity.nativeMessageId &&
      prior.activity.phase === activity.phase &&
      (prior.activity.text?.length ?? 0) + (activity.text?.length ?? 0) <= 8192
    ) {
      prior.activity.text = (prior.activity.text ?? '') + (activity.text ?? '');
      return;
    }
    if (prior) this.flush(spec.assignmentId);
    if (activity.type !== 'text') {
      this.save(binding, activity);
      return;
    }
    this.pending.set(spec.assignmentId, { binding, activity: { ...activity } });
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      try {
        this.flush();
      } catch (error) {
        // Keep the batch pending so the next event, read or shutdown can retry it.
        process.emitWarning(`Worker transcript flush failed: ${error instanceof Error ? error.message : error}`);
      }
    }, 150).unref();
  };

  save(binding: Binding, activity: WorkerActivity): void {
    this.insert.run(
      binding.taskId,
      binding.assignmentId,
      binding.harness,
      activity.sequence,
      JSON.stringify(activity),
    );
  }
  private flush(assignmentId?: string) {
    for (const [id, entry] of this.pending) {
      if (assignmentId && id !== assignmentId) continue;
      this.save(entry.binding, entry.activity);
      this.pending.delete(id);
    }
  }
  /** Reading the node outbox leaves its rows intact until the Host acknowledges them. */
  page(after: number, taskId?: string) {
    this.flush();
    const cols = 'SELECT cursor,assignment,harness,activity FROM worker_transcript';
    const rows =
      taskId === undefined
        ? this.db.prepare(cols + ' WHERE cursor>? ORDER BY cursor LIMIT 101').iterate(after)
        : this.db.prepare(cols + ' WHERE task=? AND cursor>? ORDER BY cursor LIMIT 101').iterate(taskId, after);
    const items: TranscriptItem[] = [];
    let bytes = 0;
    let hasMore = false;
    for (const row of rows) {
      const json = String(row.activity);
      bytes += Buffer.byteLength(json) + 512;
      if (items.length === 100 || (items.length > 0 && bytes > 512_000)) {
        hasMore = true;
        break;
      }
      items.push({
        ...(JSON.parse(json) as WorkerActivity),
        cursor: Number(row.cursor),
        assignmentId: String(row.assignment),
        harness: String(row.harness),
      });
    }
    return { items, nextCursor: items.at(-1)?.cursor ?? after, hasMore };
  }
  acknowledge(through: number) {
    this.db.prepare('DELETE FROM worker_transcript WHERE cursor<=?').run(through);
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.flush();
  }
}
