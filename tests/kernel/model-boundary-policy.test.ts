import { describe, expect, it, vi } from 'vitest';
import { ModelBoundary, type ModelBoundaryOptions } from '../../src/runtime/flows/model-boundary.js';
import type { AssignmentExecutionSpec } from '../../src/kernel/execution/contracts.js';

function fixture() {
  const spec = {
    taskId: 'task',
    workerId: 'worker',
    assignmentId: 'a',
    epoch: 1,
    placement: { harness: 'pi', nodeId: 'host' },
  } as AssignmentExecutionSpec;
  const fence = vi.fn();
  let allowed = true,
    active = true;
  const task = {
    id: 'task',
    workerId: 'worker',
    currentAssignmentId: 'a',
    assignmentEpoch: 1,
    status: 'running',
    authorization: {},
  };
  const dispatch = { id: 'a', state: 'active', readyReplyId: '' };
  const options = {
    tasks: {
      get: () => task,
      assignments: () => [dispatch],
      fenceExecutionContext: fence,
    },
    execution: {
      getExecution: () => ({
        id: spec.assignmentId,
        taskId: 'task',
        epoch: 1,
        state: 'running',
        placement: spec.placement,
        spec,
      }),
      memoryReferences: () => [{ id: 'memory', version: 1 }],
      fenceMemory: () => {
        fence();
        return [spec.assignmentId];
      },
      fenceAssignmentContext: () => {
        fence();
        return [spec.assignmentId];
      },
    },
    uow: { run: (fn: () => unknown) => fn() },
    currentMemory: () => ({ active, version: 2 }),
    contextAuthorized: () => true,
    executionAllowed: () => allowed,
  } as unknown as ModelBoundaryOptions;
  return {
    spec,
    task,
    dispatch,
    boundary: new ModelBoundary(options),
    fence,
    deny: () => {
      allowed = false;
    },
    withdraw: () => {
      active = false;
    },
  };
}

describe('one automatic authoritative model-send boundary', () => {
  it('admits a current execution across an ordinary memory update without a request ledger identity', () => {
    const f = fixture();
    expect(() => f.boundary.admit(f.spec)).not.toThrow();
    expect(f.fence).not.toHaveBeenCalled();
  });
  it('allows only the closing ready dispatch to finish its Session while its immediate followup is queued', () => {
    const f = fixture();
    Object.assign(f.task, { currentAssignmentId: 'next', assignmentEpoch: 2, status: 'queued' });
    expect(() => f.boundary.admit(f.spec)).toThrow();
    Object.assign(f.dispatch, { state: 'closed', readyReplyId: 'reply' });
    expect(() => f.boundary.admit(f.spec)).not.toThrow();
    f.withdraw();
    expect(() => f.boundary.admit(f.spec)).toThrow(/memory|context/i);
    expect(f.fence).toHaveBeenCalled();
  });
  it('still rejects a revoked execution policy and withdrawn context', () => {
    const f = fixture();
    f.deny();
    expect(() => f.boundary.admit(f.spec)).toThrow(/no longer|admitted|policy/i);
    const other = fixture();
    other.withdraw();
    expect(() => other.boundary.admit(other.spec)).toThrow(/memory|context/i);
    expect(other.fence).toHaveBeenCalled();
  });
});
