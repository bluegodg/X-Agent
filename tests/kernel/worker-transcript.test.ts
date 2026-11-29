import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import type { TranscriptItem } from '../../src/runtime/storage/worker-transcript.js';
import type { Task } from '../../src/kernel/tasks/types.js';
import { eventually, lifecycleFixture, nativeAnswer } from '../helpers/worker-lifecycle-fixture.js';

it('preserves paged history across restart, separates Tasks and retries, and keeps each streamed message together', async () => {
  const root = await mkdtemp(join(tmpdir(), 'worker-transcript-'));
  const path = join(root, 'kernel.sqlite');
  const spec = { taskId: 'reading', assignmentId: 'first', placement: { harness: 'pi', nodeId: 'host' } };
  const at = new Date().toISOString();
  let db = new KernelDatabase(path);
  try {
    const record = db.transcript.capture;
    record(spec, { sequence: 1, at, type: 'text', text: '读者', nativeMessageId: 'intro' });
    record(spec, { sequence: 2, at, type: 'text', text: '朋友', nativeMessageId: 'intro' });
    record(spec, { sequence: 3, at, type: 'text', text: '欢迎', nativeMessageId: 'answer' });
    record(
      { ...spec, taskId: 'other', assignmentId: 'other' },
      { sequence: 1, at, type: 'reply', text: 'private' },
    );
    for (let sequence = 4; sequence <= 109; sequence++)
      record(spec, { sequence, at, type: 'status', text: 'running' });
    record(spec, { sequence: 109, at, type: 'status', text: 'running' });
    db.close();
    db = new KernelDatabase(path);
    const head = db.transcript.page(0, spec.taskId);
    expect(head.items).toHaveLength(100);
    expect(head.hasMore).toBe(true);
    expect(head.items.slice(0, 2).map((item) => item.text)).toEqual(['读者朋友', '欢迎']);
    const tail = db.transcript.page(head.nextCursor, spec.taskId);
    expect(tail.hasMore).toBe(false);
    expect(tail.items).toHaveLength(8);
    expect(db.transcript.page(tail.nextCursor, spec.taskId).items).toEqual([]);
    expect(db.transcript.page(0, 'other').items.map((row) => row.text)).toEqual(['private']);
  } finally {
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

it('serves remote Pi events only to the owner, keeping a native final and a single delivered ready distinct', async () => {
  const finalText = '记录已提交。';
  const delivered = '读者朋友，欢迎来到读书会。';
  const input = '请写一条读书会欢迎词。';
  const f = await lifecycleFixture({
    remote: true,
    respond: (_body, response, count) =>
      nativeAnswer(
        response,
        count,
        count === 1 ? { name: 'mcp__x_agent__report', args: { state: 'ready', text: delivered } } : finalText,
      ),
    accept: () => true,
  });
  try {
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'native-transcript',
      text: input,
      nodeId: f.nodeId,
    })) as Task;
    const url = '/v1/tasks/' + task.id + '/transcript';
    expect((await f.app.inject({ url })).statusCode).toBe(401);
    const headers = { authorization: 'Bearer lifecycle-owner-private-token' };
    const read = async () => (await f.app.inject({ url, headers })).json<{ items: TranscriptItem[] }>().items;
    const rows = await eventually(async () => {
      await f.tick();
      const items = await read();
      return items.some((item) => item.type === 'reply' && item.text === finalText) ? items : undefined;
    }, 'remote native final reaches the owner');
    expect(rows.some((item) => item.type === 'input' && item.text === input)).toBe(true);
    const tool = rows.find((item) => item.type === 'tool_start' && item.toolName?.includes('report'));
    expect(tool?.toolCallId).toBeTruthy();
    expect(
      rows.find((item) => item.type === 'tool_end' && item.toolCallId === tool?.toolCallId),
    ).toBeDefined();
    const detail = await eventually(async () => {
      await f.tick();
      const detail = (await f.app.inject({ url: '/v1/tasks/' + task.id, headers })).json();
      return detail.deliveredResults.some(
        (item: { deliveryState: string }) => item.deliveryState === 'acknowledged',
      )
        ? detail
        : undefined;
    }, 'owner receives the single business result');
    expect(detail.deliveredResults.map((r: { text: string }) => r.text)).toEqual([delivered]);
    expect(new Set(rows.map((r) => r.assignmentId)).size).toBe(1);

    await f.owner('/v1/nodes', {
      id: 'other-node',
      token: 'other-independent-node-token',
      roles: ['harness'],
      harnesses: ['pi'],
      resources: [],
    });
    const { cursor: _cursor, assignmentId, harness: _harness, ...activity } = rows[0]!;
    const upload = (id: string, token: string) =>
      f.app.inject({
        method: 'POST',
        url: '/v1/nodes/' + id + '/transcript',
        headers: { authorization: 'Bearer ' + token },
        payload: { items: [{ assignmentId, activity }] },
      });
    expect((await upload('other-node', 'other-independent-node-token')).statusCode).toBe(403);
    expect((await upload('edge', 'lifecycle-node-private-token')).statusCode).toBe(200);
    expect((await read()).filter((item) => item.sequence === activity.sequence)).toHaveLength(1);
  } finally {
    await f.close();
  }
}, 65_000);
