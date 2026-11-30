import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Entity, Repository, UnitOfWork } from '../../kernel/shared/ports.js';
import { WorkerTranscript } from './worker-transcript.js';

export const kernelTables = [
  'feedback_incidents',
  'feedback_notices',
  'feedback_routes',
  'coordinator_sessions',
  'coordinator_turns',
  'coordinator_events',
  'coordinator_actions',
  'agenda_goals',
  'agenda_steps',
  'information',
  'information_routing',
  'clarifications',
  'threads',
  'subscriptions',
  'correlations',
  'tasks',
  'inputs',
  'assignments',
  'decisions',
  'followups',
  'dependencies',
  'reports',
  'operations',
  'policies',
  'acceptances',
  'sessions',
  'nodes',
  'worker_presets',
  'workspaces',
  'workspace_file_evidence',
  'workspace_replies',
  'workspace_sync_controls',
  'node_commands',
  'node_events',
  'node_credentials',
  'device_actions',
  'external_worker_journal',
  'external_assignments',
  'external_operations',
  'memory_facts',
  'memory_versions',
  'learning_candidates',
  'memory_deliveries',
  'disclosures',
  'projection_generations',
  'memory_projections',
  'memory_invalidations',
  'memory_state',
  'comm_peers',
  'comm_channels',
  'comm_inbox',
  'comm_outbox',
  'comm_direct_im',
  'peer_credentials',
  'artifacts',
  'source_evidence',
  'watches',
  'runtime_events',
  'metadata',
] as const;
export type KernelTable = (typeof kernelTables)[number];

interface StoredExecution extends Entity {
  taskId: string;
  workerId: string;
  epoch: number;
}

/** The infrastructure factory binds each typed repository to one fixed table. */
export class KernelDatabase implements UnitOfWork {
  private readonly db: DatabaseSync;
  readonly transcript: WorkerTranscript;
  private depth = 0;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    try {
      this.run(() => {
        if (
          this.db
            .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' LIMIT 1")
            .get()
        ) {
          const version = this.db
            .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='kernel_schema'")
            .get()
            ? this.db.prepare('SELECT MAX(version) AS version FROM kernel_schema').get()?.version
            : undefined;
          if (version !== 6)
            throw new Error(
              `Unsupported X-Agent database schema ${version ?? 'unknown'}; use a new data directory for schema 6`,
            );
          for (const table of ['worker_presets', 'workspaces', 'workspace_file_evidence', 'workspace_replies', 'workspace_sync_controls', 'comm_direct_im', 'agenda_goals', 'agenda_steps'])
            this.db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1, payload TEXT NOT NULL CHECK(json_valid(payload)))`);
          return;
        }
        this.db.exec(
          'CREATE TABLE kernel_schema(version INTEGER PRIMARY KEY); INSERT INTO kernel_schema VALUES (6)',
        );
        for (const table of kernelTables) {
          const execution =
            table === 'assignments'
              ? ", execution TEXT CHECK(execution IS NULL OR (json_valid(execution) AND json_extract(execution,'$.id') IS id))"
              : '';
          this.db.exec(`CREATE TABLE ${table}(
            id TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 1,
            payload TEXT NOT NULL CHECK(json_valid(payload))${execution}
          )`);
        }
        this.db.exec(`
        CREATE UNIQUE INDEX IF NOT EXISTS information_source_unique ON information(json_extract(payload,'$.actorId'),json_extract(payload,'$.sourceId'));
        CREATE UNIQUE INDEX IF NOT EXISTS operation_effect_unique ON operations(json_extract(payload,'$.effectKey'));
        CREATE UNIQUE INDEX IF NOT EXISTS assignment_active_unique ON assignments(json_extract(payload,'$.taskId')) WHERE json_extract(payload,'$.state')='active';
        CREATE INDEX IF NOT EXISTS input_task_index ON inputs(json_extract(payload,'$.taskId'));
        CREATE INDEX IF NOT EXISTS routing_information_index ON information_routing(json_extract(payload,'$.informationId'));
        CREATE UNIQUE INDEX IF NOT EXISTS routing_primary_unique ON information_routing(json_extract(payload,'$.informationId'))
          WHERE json_extract(payload,'$.role')='work' AND json_extract(payload,'$.state')='active';
        CREATE UNIQUE INDEX IF NOT EXISTS input_route_unique ON inputs(json_extract(payload,'$.taskId'),json_extract(payload,'$.informationId'),
          json_extract(payload,'$.routeRevision'),json_extract(payload,'$.role'))
          WHERE json_type(payload,'$.routeRevision')='integer' AND json_type(payload,'$.role')='text';
        CREATE UNIQUE INDEX IF NOT EXISTS feedback_key_unique ON feedback_incidents(json_extract(payload,'$.key'));
        CREATE INDEX IF NOT EXISTS feedback_notice_incident ON feedback_notices(json_extract(payload,'$.incidentId'));
        CREATE UNIQUE INDEX IF NOT EXISTS coordinator_scope_unique ON coordinator_sessions(json_extract(payload,'$.scopeKey'));
        CREATE UNIQUE INDEX IF NOT EXISTS coordinator_event_unique ON coordinator_events(json_extract(payload,'$.eventKey'));
        CREATE UNIQUE INDEX IF NOT EXISTS coordinator_action_unique ON coordinator_actions(json_extract(payload,'$.actionKey'));
      `);
      });
      this.db.exec('PRAGMA journal_mode=WAL;');
      this.transcript = new WorkerTranscript(this.db);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Task and execution owners update separate columns of the same dispatch. */
  assignmentExecutions<T extends StoredExecution>(): Repository<T> {
    const db = this.db;
    return {
      get(id) {
        const row = db
          .prepare('SELECT execution FROM assignments WHERE id=? AND execution IS NOT NULL')
          .get(id);
        return row ? (JSON.parse(String(row.execution)) as T) : undefined;
      },
      list() {
        return db
          .prepare('SELECT execution FROM assignments WHERE execution IS NOT NULL ORDER BY rowid')
          .all()
          .map((row) => JSON.parse(String(row.execution)) as T);
      },
      save(value) {
        const result = db
          .prepare(
            `UPDATE assignments SET execution=?
          WHERE id=? AND json_extract(payload,'$.taskId')=? AND json_extract(payload,'$.workerId')=?
            AND json_extract(payload,'$.epoch')=?`,
          )
          .run(JSON.stringify(value), value.id, value.taskId, value.workerId, value.epoch);
        if (!result.changes) throw new Error(`Execution does not match Assignment ${value.id}`);
      },
      delete(id) {
        db.prepare('UPDATE assignments SET execution=NULL WHERE id=?').run(id);
      },
    };
  }
  repository<T extends Entity>(table: KernelTable): Repository<T> {
    if (!kernelTables.includes(table)) throw new Error('Unknown kernel table');
    const db = this.db;
    const read = (row: { payload?: unknown }): T => JSON.parse(String(row.payload)) as T;
    return {
      get(id) {
        const row = db.prepare(`SELECT payload FROM ${table} WHERE id=?`).get(id);
        return row ? read(row) : undefined;
      },
      list() {
        return db.prepare(`SELECT payload FROM ${table} ORDER BY rowid`).all().map(read);
      },
      save(value) {
        if (!value.id) throw new Error('Repository entity requires an id');
        db.prepare(
          `INSERT INTO ${table}(id,revision,payload) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,payload=excluded.payload`,
        ).run(value.id, value.revision ?? 1, JSON.stringify(value));
      },
      delete(id) {
        db.prepare(`DELETE FROM ${table} WHERE id=?`).run(id);
      },
    };
  }
  run<T>(work: () => T): T {
    const savepoint = `nested_${this.depth}`;
    this.db.exec(this.depth ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    this.depth++;
    try {
      const result = work();
      if (result instanceof Promise) throw new Error('UnitOfWork forbids async callbacks');
      this.db.exec(this.depth === 1 ? 'COMMIT' : `RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      this.db.exec(this.depth === 1 ? 'ROLLBACK' : `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`);
      throw error;
    } finally {
      this.depth--;
    }
  }
  close(): void {
    this.transcript.close();
    this.db.close();
  }
}
