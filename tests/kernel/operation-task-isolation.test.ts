import { describe, expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { OperationRunner, type Operation } from '../../src/kernel/operations/index.js';

function fixture() {
  const db = new KernelDatabase(':memory:');
  let id = 0;
  const transitions: string[] = [];
  const operations = new OperationRunner({
    operations: db.repository<Operation>('operations'),
    uow: db,
    clock: { now: () => '2026-11-16T12:00:00.000Z' },
    ids: { next: () => `op-${++id}` },
    onStateChange: (_op, state) => {
      transitions.push(state);
    },
  });
  return { db, operations, transitions };
}

describe('durable operations isolate task work', () => {
  it('continues another Task and a stop while one input is waiting, and preserves same-task order', async () => {
    const { db, operations } = fixture();
    const seen: string[] = [];
    let release!: () => void;
    operations.register('execution.input', {
      execute: async (op) => {
        seen.push(op.payload.inputId);
        if (op.payload.inputId === 'slow')
          await new Promise<void>((done) => {
            release = done;
          });
      },
    });
    operations.register('execution.stop', {
      execute: async () => {
        seen.push('stop');
      },
    });
    operations.enqueue('execution.input', { taskId: 'a', assignmentId: 'aa', inputId: 'slow' }, 'a1');
    operations.enqueue('execution.input', { taskId: 'a', assignmentId: 'aa', inputId: 'later' }, 'a2');
    operations.enqueue('execution.input', { taskId: 'b', assignmentId: 'ab', inputId: 'other' }, 'b1');
    operations.enqueue('execution.stop', { taskId: 'a', assignmentId: 'aa', reason: 'owner' }, 'stop');
    const pending = operations.runDue(32, 'control');
    try {
      await new Promise<void>((done) => setImmediate(done));
      expect(seen).toContain('other');
      expect(seen).toContain('stop');
      expect(seen).not.toContain('later');
      await operations.runDue(32, 'control');
      expect(seen.filter((s) => s === 'slow')).toHaveLength(1);
    } finally {
      release?.();
      await pending;
      await operations.runDue(32, 'control');
      db.close();
    }
    expect(seen.indexOf('later')).toBeGreaterThan(seen.indexOf('slow'));
  });

  it('retains a normal business wait without retry errors and wakes the original intent', async () => {
    const { db, operations, transitions } = fixture();
    let ready = false,
      calls = 0;
    operations.register('communication.deliver', {
      execute: async () => {
        calls++;
        return ready ? undefined : { state: 'waiting', waitingFor: { kind: 'disclosure', id: 'plan' } };
      },
    });
    const op = operations.enqueue('communication.deliver', { disclosureId: 'plan' }, 'deliver');
    try {
      await operations.runDue();
      expect(operations.list().find((r) => r.id === op.id)?.state).toBe('waiting');
      expect(operations.list().find((r) => r.id === op.id)?.attempts).toBe(0);
      expect(transitions).not.toContain('retrying');
      await operations.runDue();
      expect(calls).toBe(1);
      ready = true;
      operations.wake({ kind: 'disclosure', id: 'plan' });
      await operations.runDue();
      expect(operations.list().find((r) => r.id === op.id)?.state).toBe('acknowledged');
      expect(operations.list()).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
