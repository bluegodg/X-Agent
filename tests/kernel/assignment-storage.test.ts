import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it } from 'vitest';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';

const owner = { id: 'assignment:one', taskId: 'task:one', workerId: 'worker:one', epoch: 1, state: 'active' };
const execution = {
  id: owner.id,
  taskId: owner.taskId,
  workerId: owner.workerId,
  epoch: owner.epoch,
  state: 'running',
};
const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function temporaryDatabase(): string {
  const directory = mkdtempSync(join(tmpdir(), 'x-agent-assignment-storage-'));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, 'kernel.sqlite');
}

it('stores business and execution facts on one Assignment without either owner overwriting the other', () => {
  const path = temporaryDatabase();
  const db = new KernelDatabase(path);
  cleanup.push(() => db.close());
  const owners = db.repository<typeof owner>('assignments');
  const executions = db.assignmentExecutions<typeof execution>();
  expect(() => executions.save(execution)).toThrow(/Assignment/);
  owners.save(owner);
  const staleBusiness = owners.get(owner.id)!;
  expect(executions.get(owner.id)).toBeUndefined();
  expect(() => executions.save({ ...execution, id: 'unrelated' })).toThrow(/Assignment/);
  expect(() => executions.save({ ...execution, epoch: 2 })).toThrow(/Assignment/);
  executions.save(execution);
  expect(owners.list()).toEqual([owner]);
  owners.save({ ...staleBusiness, state: 'closed' });
  executions.save({ ...execution, state: 'settled' });
  expect(owners.get(owner.id)?.state).toBe('closed');
  expect(executions.get(owner.id)?.state).toBe('settled');
  expect(() =>
    db.run(() => {
      owners.save({ ...owner, state: 'active' });
      executions.save(execution);
      throw Error('rollback');
    }),
  ).toThrow('rollback');
  expect(owners.get(owner.id)?.state).toBe('closed');
  expect(executions.get(owner.id)?.state).toBe('settled');
  const sqlite = new DatabaseSync(path, { readOnly: true });
  try {
    expect(
      sqlite.prepare("SELECT name FROM sqlite_schema WHERE name IN ('runs','external_runs')").all(),
    ).toEqual([]);
    expect(
      sqlite.prepare('SELECT count(*) AS count FROM assignments WHERE execution IS NOT NULL').get()?.count,
    ).toBe(1);
  } finally {
    sqlite.close();
  }
});

it('retains execution and business records when a current database reopens', () => {
  const path = temporaryDatabase();
  let db = new KernelDatabase(path);
  db.repository<typeof owner>('assignments').save(owner);
  db.assignmentExecutions<typeof execution>().save(execution);
  db.close();
  db = new KernelDatabase(path);
  try {
    expect(db.repository<typeof owner>('assignments').get(owner.id)).toEqual(owner);
    expect(db.assignmentExecutions<typeof execution>().get(owner.id)).toEqual(execution);
  } finally {
    db.close();
  }
});

it.each([undefined, 4, 5])(
  'rejects a pre-existing incompatible database without rewriting it (schema %s)',
  (version) => {
    const path = temporaryDatabase();
    const old = new DatabaseSync(path);
    if (version !== undefined) {
      old.exec('CREATE TABLE kernel_schema(version INTEGER PRIMARY KEY)');
      old.prepare('INSERT INTO kernel_schema VALUES (?)').run(version);
    }
    old.exec("CREATE TABLE runs(id TEXT PRIMARY KEY); INSERT INTO runs VALUES ('historic')");
    old.close();
    const previous = readFileSync(path);
    expect(() => new KernelDatabase(path)).toThrow(/Unsupported X-Agent database schema/);
    expect(readFileSync(path)).toEqual(previous);
  },
);

it('releases the Host data and identity leases after refusing an incompatible database', async () => {
  const path = temporaryDatabase();
  const directory = dirname(path);
  const old = new DatabaseSync(path);
  old.exec('CREATE TABLE kernel_schema(version INTEGER PRIMARY KEY); INSERT INTO kernel_schema VALUES (5)');
  old.close();
  const config = runtimeConfig({
    X_AGENT_ID: 'assignment-storage-test',
    X_AGENT_TOKEN: 'assignment-storage-test-token',
    X_AGENT_NEXT_DATA_DIR: directory,
    X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
    X_AGENT_READ_ROOT: join(directory, 'input'),
  });
  const previous = readFileSync(path);
  await expect(createRuntime(config)).rejects.toThrow(/Unsupported X-Agent database schema/);
  // Reaching the database a second time requires successfully reacquiring both real leases.
  await expect(createRuntime(config)).rejects.toThrow(/Unsupported X-Agent database schema/);
  expect(readFileSync(path)).toEqual(previous);
  const host = await createRuntime({ ...config, dataDir: join(directory, 'fresh') });
  await host.api.close();
});
