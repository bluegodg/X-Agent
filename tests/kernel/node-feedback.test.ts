import { afterEach, describe, expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import {
  NodeControlBroker,
  type NodeControlRecord,
} from '../../src/runtime/adapters/execution/node-broker.js';
import type { AssignmentExecutionSpec, WorkerBridge } from '../../src/kernel/execution/contracts.js';
import type { FeedbackSignal } from '../../src/kernel/shared/feedback.js';

const databases: KernelDatabase[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
function fixture(wait = 1) {
  const db = new KernelDatabase(':memory:');
  databases.push(db);
  let time = Date.parse('2026-11-14T00:00:00Z'),
    sequence = 0;
  const reports: FeedbackSignal[] = [],
    resolved: string[] = [];
  const broker = new NodeControlBroker({
    records: db.repository<NodeControlRecord>('node_commands'),
    uow: db,
    clock: { now: () => new Date(time).toISOString() },
    ids: { next: () => `node-feedback-${++sequence}` },
    bridge: {} as WorkerBridge,
    toolWaitMs: wait,
    offlineAfterMs: 1000,
    feedback: {
      report: (signal) => {
        reports.push(signal);
      },
      resolve: (key) => {
        resolved.push(key);
      },
    },
  });
  const spec: AssignmentExecutionSpec = {
    taskId: 'task',
    workerId: 'worker',
    assignmentId: 'assignment',
    epoch: 1,
    placement: { nodeId: 'host', toolNodeId: 'pc', harness: 'pi' },
    modelProfileId: 'default',
    criteria: [],
    inputs: [{ id: 'initial-request', text: 'Authorized local tool' }],
    memory: [],
    authorization: {
      readResources: ['input'],
      writeResources: ['artifacts'],
      httpOrigins: [],
      allowMemory: false,
      allowLearning: false,
      allowDelegation: false,
      externalPeers: [],
    },
  };
  return {
    broker,
    spec,
    reports,
    resolved,
    advance: (ms: number) => {
      time += ms;
    },
  };
}
describe('durable remote tool uncertainty feedback', () => {
  it('does not treat reconnection as a result and resolves only when the matching actual receipt arrives', async () => {
    const f = fixture();
    await expect(
      f.broker.executeTool(f.spec, { name: 'read_file', args: { path: 'private-owned-input.txt' } }),
    ).rejects.toMatchObject({ code: 'WAITING_ENVIRONMENT' });
    const command = f.broker.listCommands()[0]!;
    expect(f.reports).toMatchObject([
      {
        key: `node-command:${command.id}`,
        code: 'TOOL_RESULT_UNCONFIRMED',
        state: 'waiting',
        audience: 'both',
      },
    ]);
    expect(JSON.stringify(f.reports)).not.toContain('private-owned-input.txt');
    f.broker.heartbeat('pc', { bootId: 'pc-boot' });
    expect(f.resolved).toEqual([]);
    f.broker.receive('pc', {
      receipts: [
        {
          commandId: command.id,
          assignmentId: command.assignmentId,
          stage: 'confirmed',
          scope: 'remote_assignment',
          result: { text: 'Actual confirmed result' },
        },
      ],
    });
    expect(f.resolved).toEqual([`node-command:${command.id}`]);
    f.broker.receive('pc', {
      receipts: [
        {
          commandId: command.id,
          assignmentId: command.assignmentId,
          stage: 'confirmed',
          scope: 'remote_assignment',
          result: { text: 'Actual confirmed result' },
        },
      ],
    });
    expect(f.resolved).toHaveLength(1);
    expect(f.broker.listCommands()).toHaveLength(1);
  });

  it('retains an online timeout as uncertain instead of reporting an action as not executed', async () => {
    const f = fixture();
    f.broker.heartbeat('pc', { bootId: 'pc-boot' });
    await expect(
      f.broker.executeTool(f.spec, { name: 'write_artifact', args: { privateKey: 'never-in-feedback' } }),
    ).rejects.toMatchObject({ code: 'WAITING_ENVIRONMENT' });
    expect(f.reports[0]?.message).toBe('端侧工具尚未返回可确认的结果。');
    expect(f.reports[0]?.impact).toContain('不等于动作未执行');
    expect(JSON.stringify(f.reports)).not.toContain('never-in-feedback');
    expect(f.resolved).toEqual([]);
    expect(f.broker.listCommands()[0]?.state).toBe('queued');
  });
});
