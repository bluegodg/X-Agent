import { afterEach, describe, expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { OperationRunner } from '../../src/kernel/operations/index.js';
import type { Entity } from '../../src/kernel/shared/ports.js';

const dbs: KernelDatabase[] = [];
afterEach(() => dbs.splice(0).forEach((db) => db.close()));
function setup() {
  const db = new KernelDatabase(':memory:');
  dbs.push(db);
  return db;
}

describe('typed SQLite persistence invariants', () => {
  it('rolls back both business state and durable effects when one UnitOfWork fails', () => {
    const db = setup();
    const tasks = db.repository<Entity>('tasks');
    let id = 0;
    const operations = new OperationRunner({
      operations: db.repository('operations'),
      uow: db,
      ids: { next: () => `op-${++id}` },
      clock: { now: () => new Date().toISOString() },
    });
    expect(() =>
      db.run(() => {
        tasks.save({ id: 't1' });
        operations.enqueue('execution.start', { taskId: 't1', assignmentId: 'a1' }, 'start:a1');
        throw new Error('crash before commit');
      }),
    ).toThrow('crash before commit');
    expect(tasks.list()).toEqual([]);
    expect(operations.list()).toEqual([]);
  });
  it('supports nested rollback without losing a parent transaction, and outer rollback undoes released savepoints', () => {
    const db = setup();
    const records = db.repository<Entity>('metadata');
    db.run(() => {
      records.save({ id: 'parent' });
      try {
        db.run(() => {
          records.save({ id: 'child' });
          throw Error('child failed');
        });
      } catch {}
      records.save({ id: 'after' });
    });
    expect(records.list().map((r) => r.id)).toEqual(['parent', 'after']);
    expect(() =>
      db.run(() => {
        db.run(() => records.save({ id: 'released-child' }));
        throw Error('outer failed');
      }),
    ).toThrow('outer failed');
    expect(records.get('released-child')).toBeUndefined();
  });
  it('rejects asynchronous transaction callbacks and rolls back their synchronous writes', async () => {
    const db = setup();
    const records = db.repository<Entity>('metadata');
    expect(() =>
      db.run(() => {
        records.save({ id: 'unsafe' });
        return Promise.resolve('later');
      }),
    ).toThrow(/forbids async/);
    expect(records.get('unsafe')).toBeUndefined();
  });
  it('deduplicates information by actual actor and source, without merging different actors', () => {
    const records = setup().repository<Entity & { actorId: string; sourceId: string }>('information');
    records.save({ id: 'i1', actorId: 'alice', sourceId: 'message1' });
    expect(() => records.save({ id: 'i2', actorId: 'alice', sourceId: 'message1' })).toThrow(/UNIQUE/);
    records.save({ id: 'i3', actorId: 'bob', sourceId: 'message1' });
    expect(records.list()).toHaveLength(2);
  });
  it('enforces one current Assignment and allows atomic replacement', () => {
    const db = setup();
    const assignments = db.repository<Entity & { taskId: string; state: 'active' | 'superseded' }>(
      'assignments',
    );
    assignments.save({ id: 'a1', taskId: 't1', state: 'active' });
    expect(() => assignments.save({ id: 'a2', taskId: 't1', state: 'active' })).toThrow(/UNIQUE/);
    db.run(() => {
      assignments.save({ id: 'a1', taskId: 't1', state: 'superseded' });
      assignments.save({ id: 'a2', taskId: 't1', state: 'active' });
    });
    expect(
      assignments
        .list()
        .filter((a) => a.state === 'active')
        .map((a) => a.id),
    ).toEqual(['a2']);
  });
  it('enforces effect idempotency in both SQLite and the public operation API', () => {
    const db = setup();
    let id = 0;
    const runner = new OperationRunner({
      operations: db.repository('operations'),
      uow: db,
      ids: { next: () => `op${++id}` },
      clock: { now: () => new Date().toISOString() },
    });
    const a = runner.enqueue(
      'execution.stop',
      { taskId: 't', assignmentId: 'a', reason: 'cancel' },
      'cancel:a',
    );
    expect(
      runner.enqueue('execution.stop', { taskId: 't', assignmentId: 'a', reason: 'cancel' }, 'cancel:a').id,
    ).toBe(a.id);
    expect(() =>
      runner.enqueue('execution.stop', { taskId: 'other', assignmentId: 'a', reason: 'cancel' }, 'cancel:a'),
    ).toThrow(/different intent/);
    expect(() =>
      db
        .repository<Entity & { effectKey: string }>('operations')
        .save({ id: 'forged', effectKey: 'cancel:a' }),
    ).toThrow(/UNIQUE/);
  });
});
