import { describe, expect, it, vi } from 'vitest';
import {
  OperationRunner,
  PermanentOperationError,
  UncertainOperationError,
  type Operation,
  type OperationTransition,
} from '../../src/kernel/operations/index.js';
import type { Repository } from '../../src/kernel/shared/ports.js';

function fixture(throwFeedback = false) {
  const values = new Map<string, Operation>();
  const operations: Repository<Operation> = {
    get: (id) => structuredClone(values.get(id)),
    list: () => structuredClone([...values.values()]),
    save: (value) => {
      values.set(value.id, structuredClone(value));
    },
    delete: (id) => {
      values.delete(id);
    },
  };
  let sequence = 0,
    now = Date.parse('2026-11-14T03:00:00Z');
  const onStateChange = vi.fn((_operation: Operation, _transition: OperationTransition) => {
    if (throwFeedback) throw new Error('Feedback repository unavailable');
  });
  const runner = new OperationRunner({
    operations,
    uow: { run: (work) => work() },
    clock: { now: () => new Date(now).toISOString() },
    ids: { next: () => `operation-${++sequence}` },
    onStateChange,
  });
  const enqueue = () =>
    runner.enqueue(
      'execution.stop',
      {
        taskId: 'task',
        assignmentId: 'assignment',
        reason: 'owner_cancel',
      },
      'stop-task',
    );
  return {
    runner,
    operations,
    onStateChange,
    enqueue,
    advance: () => {
      now += 60_001;
    },
    transitions: () => onStateChange.mock.calls.map((call) => call[1]),
  };
}

describe('operation lifecycle feedback', () => {
  it('reports transient retries and actual recovery without changing effect execution', async () => {
    const f = fixture();
    const execute = vi.fn().mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(undefined);
    f.runner.register('execution.stop', { execute });
    const operation = f.enqueue();
    expect(await f.runner.runDue()).toBe(0);
    expect(f.operations.get(operation.id)).toMatchObject({
      state: 'pending',
      attempts: 1,
      lastError: 'Offline',
    });
    expect(f.transitions()).toEqual(['retrying']);
    expect(await f.runner.runDue()).toBe(0);
    f.advance();
    expect(await f.runner.runDue()).toBe(1);
    expect(f.operations.get(operation.id)).toMatchObject({ state: 'acknowledged', attempts: 2 });
    expect(f.operations.get(operation.id)?.lastError).toBeUndefined();
    expect(f.transitions()).toEqual(['retrying', 'recovered']);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('reports permanent failure and never retries a terminal operation', async () => {
    const f = fixture();
    const execute = vi.fn().mockRejectedValue(new PermanentOperationError('Scope revoked'));
    f.runner.register('execution.stop', { execute });
    const operation = f.enqueue();
    await f.runner.runDue();
    expect(f.operations.get(operation.id)).toMatchObject({ state: 'failed', lastError: 'Scope revoked' });
    f.advance();
    await f.runner.runDue();
    expect(f.transitions()).toEqual(['failed']);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('records uncertainty and the reconciliation block without reexecuting unknown effects', async () => {
    const f = fixture();
    const execute = vi.fn().mockRejectedValue(new UncertainOperationError('Acknowledgement lost'));
    f.runner.register('execution.stop', { execute });
    const operation = f.enqueue();
    await f.runner.runDue();
    f.advance();
    await f.runner.runDue();
    expect(f.operations.get(operation.id)).toMatchObject({ state: 'uncertain', attempts: 1 });
    expect(f.operations.get(operation.id)?.lastError).toContain('requires reconciliation');
    expect(f.transitions()).toEqual(['uncertain', 'blocked']);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('makes an unregistered handler visible and recovers after the handler becomes available', async () => {
    const f = fixture();
    const operation = f.enqueue();
    await f.runner.runDue();
    expect(f.operations.get(operation.id)).toMatchObject({ state: 'pending', attempts: 0 });
    expect(f.operations.get(operation.id)?.lastError).toContain('No runtime handler');
    expect(f.transitions()).toEqual(['blocked']);
    const execute = vi.fn().mockResolvedValue(undefined);
    f.runner.register('execution.stop', { execute });
    await f.runner.runDue();
    expect(f.operations.get(operation.id)?.state).toBe('acknowledged');
    expect(f.transitions()).toEqual(['blocked', 'recovered']);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('reports restart recovery then reconciles the original receipt without repeating its effect', async () => {
    const f = fixture();
    const operation = f.enqueue();
    f.operations.save({ ...operation, state: 'running', attempts: 1 });
    const execute = vi.fn().mockResolvedValue(undefined);
    const reconcile = vi.fn().mockResolvedValue({ state: 'acknowledged', receipt: { stopped: true } });
    f.runner.register('execution.stop', { execute, reconcile });
    f.runner.recover();
    expect(f.operations.get(operation.id)?.state).toBe('uncertain');
    expect(f.transitions()).toEqual(['uncertain']);
    expect(await f.runner.runDue()).toBe(1);
    expect(f.operations.get(operation.id)).toMatchObject({
      state: 'acknowledged',
      attempts: 1,
      receipt: { stopped: true },
    });
    expect(f.transitions()).toEqual(['uncertain', 'recovered']);
    expect(execute).not.toHaveBeenCalled();
    expect(reconcile).toHaveBeenCalledOnce();
  });

  it('does not replay a completed side effect when feedback persistence itself fails', async () => {
    const f = fixture(true);
    const execute = vi.fn().mockResolvedValue({ state: 'acknowledged', receipt: { stopped: true } });
    f.runner.register('execution.stop', { execute });
    const operation = f.enqueue();
    expect(await f.runner.runDue()).toBe(1);
    expect(f.operations.get(operation.id)).toMatchObject({
      state: 'acknowledged',
      attempts: 1,
      lastFeedbackError: 'Feedback repository unavailable',
      receipt: { stopped: true },
    });
    f.advance();
    expect(await f.runner.runDue()).toBe(0);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('keeps the original business failure when a failure-reporting hook throws', async () => {
    const f = fixture(true);
    f.runner.register('execution.stop', {
      execute: async () => {
        throw new PermanentOperationError('Cannot stop remote process');
      },
    });
    const operation = f.enqueue();
    await f.runner.runDue();
    expect(f.operations.get(operation.id)).toMatchObject({
      state: 'failed',
      lastError: 'Cannot stop remote process',
      lastFeedbackError: 'Feedback repository unavailable',
    });
  });

  it('independently retries a failed recovery notice after the actual business effect is acknowledged', async () => {
    const f = fixture();
    let attempts = 0,
      effects = 0,
      failRecoveryNotice = true;
    const publicTransitions: OperationTransition[] = [];
    f.onStateChange.mockImplementation((_operation, transition) => {
      if (transition === 'recovered' && failRecoveryNotice) {
        failRecoveryNotice = false;
        throw Error('Recovery notice could not be committed');
      }
      publicTransitions.push(transition);
    });
    const execute = vi.fn(async () => {
      if (++attempts === 1) throw Error('Temporarily offline');
      effects++;
      return { state: 'acknowledged' as const, receipt: { stopped: true } };
    });
    f.runner.register('execution.stop', { execute });
    const operation = f.enqueue();
    await f.runner.runDue();
    expect(publicTransitions).toEqual(['retrying']);
    f.advance();
    expect(await f.runner.runDue()).toBe(1);
    const acknowledged = f.operations.get(operation.id)!;
    expect(acknowledged).toMatchObject({
      state: 'acknowledged',
      attempts: 2,
      receipt: { stopped: true },
      lastFeedbackTransition: 'recovered',
      lastFeedbackError: 'Recovery notice could not be committed',
    });
    expect(f.runner.retryFeedback()).toBe(1);
    expect(f.runner.retryFeedback()).toBe(0);
    expect(publicTransitions).toEqual(['retrying', 'recovered']);
    const repaired = f.operations.get(operation.id)!;
    expect(repaired.lastFeedbackError).toBeUndefined();
    expect(repaired.lastFeedbackTransition).toBeUndefined();
    expect(repaired).toMatchObject({ state: 'acknowledged', attempts: 2, receipt: acknowledged.receipt });
    expect(effects).toBe(1);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(await f.runner.runDue()).toBe(0);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('recovers a pending transition written with a settled source fact before the old Host could invoke its hook', async () => {
    const f = fixture();
    const operation = f.enqueue();
    // Simulate the crash boundary: the source write committed, but its synchronous hook has not run yet.
    f.operations.save({
      ...operation,
      state: 'acknowledged',
      attempts: 1,
      receipt: { stopped: true },
      lastFeedbackTransition: 'recovered',
    });
    const onStateChange = vi.fn();
    const restarted = new OperationRunner({
      operations: f.operations,
      uow: { run: (work) => work() },
      ids: { next: () => 'must-not-create-new-business-operation' },
      clock: { now: () => '2026-11-14T04:00:00Z' },
      onStateChange,
    });
    const execute = vi.fn(async () => {});
    restarted.register('execution.stop', { execute });
    restarted.recover();
    expect(restarted.retryFeedback()).toBe(1);
    expect(onStateChange).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: operation.id,
        state: 'acknowledged',
        lastFeedbackTransition: 'recovered',
      }),
      'recovered',
    );
    const recorded = f.operations.get(operation.id)!;
    expect(recorded).toMatchObject({ state: 'acknowledged', attempts: 1, receipt: { stopped: true } });
    expect(recorded.lastFeedbackTransition).toBeUndefined();
    expect(recorded.lastFeedbackError).toBeUndefined();
    expect(await restarted.runDue()).toBe(0);
    expect(restarted.retryFeedback()).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it('retains publisher errors without recursively publishing feedback about feedback', async () => {
    const f = fixture();
    const operation = f.runner.enqueue('feedback.publish', { noticeId: 'notice' }, 'feedback:notice');
    await f.runner.runDue();
    expect(f.operations.get(operation.id)?.lastError).toContain('No runtime handler');
    f.runner.register('feedback.publish', {
      execute: async () => {
        throw new PermanentOperationError('Recipient not found');
      },
    });
    await f.runner.runDue();
    expect(f.operations.get(operation.id)).toMatchObject({
      state: 'failed',
      lastError: 'Recipient not found',
    });
    expect(f.onStateChange).not.toHaveBeenCalled();
  });

  it('delivers feedback while control is awaiting a slow effect without claiming either operation twice', async () => {
    const f = fixture();
    let release!: () => void;
    const executeControl = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    const executeFeedback = vi.fn(async () => {});
    f.runner.register('execution.stop', { execute: executeControl });
    f.runner.register('feedback.publish', { execute: executeFeedback });
    f.enqueue();
    const notice = f.runner.enqueue('feedback.publish', { noticeId: 'notice' }, 'feedback:notice');
    const control = f.runner.runDue(32, 'control');
    try {
      expect(executeControl).toHaveBeenCalledOnce();
      expect(executeFeedback).not.toHaveBeenCalled();
      expect(await f.runner.runDue(32, 'feedback')).toBe(1);
      expect(f.operations.get(notice.id)?.state).toBe('acknowledged');
      expect(await f.runner.runDue(32, 'feedback')).toBe(0);
      expect(await f.runner.runDue(32, 'control')).toBe(0);
      expect(await f.runner.runDue(32, 'all')).toBe(0);
      expect(executeFeedback).toHaveBeenCalledOnce();
    } finally {
      release();
    }
    expect(await control).toBe(1);
    expect(executeControl).toHaveBeenCalledOnce();
  });
});
