import { describe, expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { OperationRunner, type Operation } from '../../src/kernel/operations/index.js';

describe('cognition and execution-control isolation', () => {
  it('continues a durable stop while routing is thinking, without starting the same model twice', async () => {
    const db = new KernelDatabase(':memory:');
    let sequence = 0;
    let release!: () => void;
    let modelCalls = 0;
    let stopCalls = 0;
    const runner = new OperationRunner({
      operations: db.repository<Operation>('operations'),
      uow: db,
      clock: { now: () => '2026-11-13T12:00:00Z' },
      ids: { next: () => `op-${++sequence}` },
    });
    try {
      runner.register('information.decide', {
        execute: async () => {
          modelCalls++;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        },
      });
      runner.register('execution.stop', {
        execute: async () => {
          stopCalls++;
        },
      });
      runner.enqueue('information.decide', { informationId: 'input' }, 'route');
      runner.enqueue(
        'execution.stop',
        { taskId: 'task', assignmentId: 'assignment', reason: 'owner_cancel' },
        'stop',
      );
      const cognitiveWork = runner.runDue(32, 'cognition');
      expect(modelCalls).toBe(1);
      expect(await runner.runDue(32, 'cognition')).toBe(0);
      expect(await runner.runDue(32, 'control')).toBe(1);
      expect(stopCalls).toBe(1);
      expect(runner.list().find((operation) => operation.kind === 'execution.stop')!.state).toBe(
        'acknowledged',
      );
      expect(runner.list().find((operation) => operation.kind === 'information.decide')!.state).toBe(
        'running',
      );
      release();
      expect(await cognitiveWork).toBe(1);
      expect(await runner.runDue()).toBe(0);
      expect(modelCalls).toBe(1);
    } finally {
      release?.();
      db.close();
    }
  });
});
