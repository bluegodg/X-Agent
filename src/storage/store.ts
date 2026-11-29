import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** Single-host business store. Transactions never contain network/async work. */
export class Store {
  readonly db: DatabaseSync;
  private depth = 0;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;');
    this.db.exec(`CREATE TABLE IF NOT EXISTS migrations (version INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS documents (
        collection TEXT NOT NULL, id TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY(collection,id));
      INSERT OR IGNORE INTO migrations(version) VALUES (1);`);
  }
  get<T>(collection: string, id: string): T | undefined {
    const row = this.db
      .prepare('SELECT value FROM documents WHERE collection=? AND id=?')
      .get(collection, id);
    return row ? (JSON.parse(String(row.value)) as T) : undefined;
  }
  list<T>(collection: string): T[] {
    return this.db
      .prepare('SELECT value FROM documents WHERE collection=? ORDER BY rowid')
      .all(collection)
      .map((row) => JSON.parse(String(row.value)) as T);
  }
  put(collection: string, id: string, value: unknown): void {
    this.db
      .prepare(
        'INSERT INTO documents(collection,id,value) VALUES (?,?,?) ON CONFLICT(collection,id) DO UPDATE SET value=excluded.value',
      )
      .run(collection, id, JSON.stringify(value));
  }
  set(collection: string, id: string, value: unknown): void {
    this.put(collection, id, value);
  }
  delete(collection: string, id: string): void {
    this.db.prepare('DELETE FROM documents WHERE collection=? AND id=?').run(collection, id);
  }
  transaction<T>(fn: () => T): T {
    if (this.depth) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const value = fn();
      if (value instanceof Promise) throw new Error('Store transaction callback must be synchronous');
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.depth--;
    }
  }
  close(): void {
    this.db.close();
  }
}
