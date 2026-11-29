import { afterEach, describe, expect, it } from 'vitest';
import { ExternalHarness } from '../src/adapters/harness/external.js';
import type { ExternalOutbound } from '../src/adapters/harness/external.js';
import type { WorkerEvent, WorkerStart } from '../src/adapters/harness/types.js';
import { Store } from '../src/storage/store.js';

const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
function fixture() {
  const store = new Store(':memory:');
  stores.push(store);
  const sent: ExternalOutbound[] = [];
  const adapter = new ExternalHarness({
    store,
    peerId: 'peer-3',
    send: (payload) => {
      sent.push(payload);
    },
  });
  return { store, sent, adapter };
}
const input: WorkerStart = {
  taskId: 'task-1',
  assignmentId: 'run-1',
  prompt: 'Approved task brief with approved material only',
  cwd: 'secret-local-directory',
  systemPrompt: 'private-router-instructions',
  requestMemory: async () => {
    throw new Error('External Peer must not receive this callback');
  },
  tools: [{ name: 'private-local-tool', description: 'private', schema: {}, execute: async () => 'private' }],
};

describe('external whole-task Worker management', () => {
  it('persists a local assignment and sends only the approved brief, without local Harness access', async () => {
    const { adapter, sent } = fixture();
    const handle = await adapter.start(input);
    expect(handle.sessionRef).toBe(`external:${adapter.listAssignments()[0]!.id}`);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      peerId: 'peer-3',
      collaboration: { type: 'request', goal: input.prompt },
    });
    expect(JSON.stringify(sent)).not.toContain(input.cwd);
    expect(JSON.stringify(sent)).not.toContain(input.systemPrompt);
    expect(JSON.stringify(sent)).not.toContain('private-local-tool');
    expect(adapter.listOperations()[0]?.state).toBe('enqueued');
    handle.dispose();
  });

  it('distinguishes send, acceptance and progress from an actual result', async () => {
    const { adapter } = fixture();
    const events: WorkerEvent[] = [];
    const handle = await adapter.start({
      ...input,
      onEvent: (event) => {
        events.push(event);
      },
    });
    let complete = false;
    void handle.completion.then(() => {
      complete = true;
    });
    const id = adapter.listAssignments()[0]!.id;
    adapter.acceptReport('peer-3', { type: 'accepted', id });
    adapter.acceptReport('peer-3', { type: 'progress', id, text: 'Halfway done' });
    await Promise.resolve();
    expect(complete).toBe(false);
    expect(adapter.listAssignments()[0]?.state).toBe('working');
    expect(events.some((event) => event.nativeType === 'external.accepted')).toBe(true);
    adapter.acceptReport('peer-3', { type: 'result', id, result: 'Actual returned result' });
    expect(await handle.completion).toMatchObject({ status: 'completed', text: 'Actual returned result' });
    handle.dispose();
    expect(adapter.listAssignments()[0]?.localTracking).toBe('detached');
  });

  it('rejects a forged Peer report and unknown or empty results', async () => {
    const { adapter } = fixture();
    const handle = await adapter.start(input);
    const id = adapter.listAssignments()[0]!.id;
    expect(() => adapter.acceptReport('peer-2', { type: 'result', id, result: 'forged' })).toThrow(
      'authenticated Peer',
    );
    expect(adapter.acceptReport('peer-3', { type: 'result', id: 'unknown', result: 'none' })).toBe(false);
    expect(() => adapter.acceptReport('peer-3', { type: 'result', id, result: ' ' })).toThrow(
      'actual content',
    );
    expect(adapter.listAssignments()[0]?.state).toBe('requested');
    handle.dispose();
  });

  it('queues supplementary input using an upper-layer input message and idempotent operation IDs', async () => {
    const { adapter, sent } = fixture();
    const handle = await adapter.start(input);
    expect(await handle.addInput('Include refunds')).toEqual({ delivery: 'queued' });
    await handle.addInput('Include refunds');
    expect(sent).toHaveLength(2);
    expect(sent[1]?.collaboration).toMatchObject({
      type: 'input',
      input: 'Include refunds',
      id: adapter.listAssignments()[0]!.id,
    });
    handle.dispose();
  });

  it('preserves stable input IDs so identical text from different events is not silently deduplicated', async () => {
    const { adapter, sent } = fixture();
    const handle = await adapter.start(input);
    await adapter.addInput(handle.sessionRef, { id: 'input-a', text: 'Use November' });
    await adapter.addInput(handle.sessionRef, { id: 'input-a', text: 'Use November' });
    await adapter.addInput(handle.sessionRef, { id: 'input-b', text: 'Use November' });
    expect(sent).toHaveLength(3);
    expect(sent[1]).toMatchObject({ taskInputId: 'input-a', assignmentId: input.assignmentId });
    expect(sent[2]).toMatchObject({ taskInputId: 'input-b', assignmentId: input.assignmentId });
    await expect(
      adapter.addInput(handle.sessionRef, { id: 'input-a', text: 'Conflicting event body' }),
    ).rejects.toThrow('conflicts');
    handle.dispose();
  });

  it('records cancel intent and ends local waiting without claiming the Peer has stopped', async () => {
    const { adapter, sent } = fixture();
    const handle = await adapter.start(input);
    const id = adapter.listAssignments()[0]!.id;
    await handle.stop();
    const report = await handle.completion;
    expect(report.status).toBe('stopped');
    expect(report.error).toBe('EXTERNAL_STOP_UNCONFIRMED');
    expect(report.text).toContain('may still be running');
    expect(adapter.capabilities.cooperativeStop).toBe(false);
    expect(adapter.listAssignments()[0]?.state).toBe('cancel_requested');
    expect(sent[1]?.collaboration.type).toBe('cancel');
    adapter.acceptReport('peer-3', { type: 'result', id, result: 'Late remote result' });
    expect(adapter.listAssignments()[0]?.state).toBe('completed');
    expect(await handle.completion).toBe(report);
    handle.dispose();
  });

  it('detaches on Host shutdown without cancelling independent external work and resumes tracking', async () => {
    const { adapter, sent, store } = fixture();
    const first = await adapter.start(input);
    const id = adapter.listAssignments()[0]!.id;
    adapter.acceptReport('peer-3', { type: 'accepted', id });
    first.dispose();
    expect((await first.completion).error).toBe('EXTERNAL_TRACKING_DETACHED');
    expect(sent).toHaveLength(1);
    expect(adapter.listAssignments()[0]?.state).toBe('accepted');
    const afterRestart = new ExternalHarness({
      store,
      peerId: 'peer-3',
      send: (message) => {
        sent.push(message);
      },
    });
    const resumed = await afterRestart.start({
      ...input,
      assignmentId: 'run-2',
      sessionRef: first.sessionRef,
    });
    expect(sent).toHaveLength(1);
    expect(afterRestart.listAssignments()[0]?.assignmentIds).toEqual(['run-1', 'run-2']);
    afterRestart.acceptReport('peer-3', {
      type: 'result',
      id,
      result: 'Finished while Host was reconnecting',
    });
    expect((await resumed.completion).text).toBe('Finished while Host was reconnecting');
    resumed.dispose();
  });

  it('recovers a persisted result without sending a second request and preserves the first terminal report', async () => {
    const { adapter, store, sent } = fixture();
    const first = await adapter.start(input);
    const id = adapter.listAssignments()[0]!.id;
    adapter.acceptReport('peer-3', { type: 'result', id, result: 'Original result' });
    await first.completion;
    first.dispose();
    adapter.acceptReport('peer-3', { type: 'progress', id, text: 'late progress' });
    adapter.acceptReport('peer-3', { type: 'result', id, result: 'conflicting late result' });
    const recovered = new ExternalHarness({
      store,
      peerId: 'peer-3',
      send: (message) => {
        sent.push(message);
      },
    });
    const second = await recovered.start({
      ...input,
      assignmentId: 'recovery-run',
      sessionRef: first.sessionRef,
    });
    expect((await second.completion).text).toBe('Original result');
    expect(sent).toHaveLength(1);
    second.dispose();
  });

  it('retries an ambiguous communication enqueue with the same operation/message ID', async () => {
    const { store } = fixture();
    const ids: string[] = [];
    let fail = true;
    const adapter = new ExternalHarness({
      store,
      peerId: 'peer-3',
      send: (payload) => {
        ids.push(payload.messageId);
        if (fail) throw new Error('COM enqueue acknowledgement lost');
      },
    });
    const handle = await adapter.start(input);
    expect(adapter.listOperations()[0]?.state).toBe('pending');
    fail = false;
    await adapter.flushOutbound();
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(adapter.listOperations()[0]?.state).toBe('enqueued');
    handle.dispose();
  });

  it('binds resumed assignment references to their original Task and Peer', async () => {
    const { adapter, store } = fixture();
    const first = await adapter.start(input);
    first.dispose();
    await expect(
      adapter.start({ ...input, taskId: 'other-task', sessionRef: first.sessionRef }),
    ).rejects.toThrow('Task and Peer');
    const other = new ExternalHarness({ store, peerId: 'peer-2', send: () => {} });
    await expect(other.start({ ...input, sessionRef: first.sessionRef })).rejects.toThrow('Task and Peer');
  });
});
