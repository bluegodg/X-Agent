import { DatabaseSync } from 'node:sqlite';

/** Fresh assignment journals carry a format marker. Never replay an unversioned journal. */
export function openAssignmentJournal(path: string, schema: string): DatabaseSync {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    const version = db.prepare('PRAGMA user_version').get()?.user_version;
    if (version !== 1) {
      if (version !== 0 || db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get())
        throw new Error(`Unsupported assignment journal format: ${path}`);
      db.exec(schema);
      db.exec('PRAGMA user_version=1');
    }
    db.exec('COMMIT; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
