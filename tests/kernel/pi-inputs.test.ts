import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { SessionManager, type CustomMessageEntry } from '@earendil-works/pi-coding-agent';
import { PiHarness } from '../../src/adapters/harness/pi.js';
import type { NativeInputReceipt, WorkerEvent, WorkerSessionStatus } from '../../src/adapters/harness/types.js';
import { originalInputContent } from '../../src/adapters/harness/input-content.js';
import {
  expectWorkerInput,
  expectWorkerStartRequest,
  testStartContext,
} from '../helpers/worker-start-request.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});
const gate = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
async function until(predicate: () => boolean, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw Error('Pi input verification timed out');
    await new Promise((done) => setTimeout(done, 10));
  }
}
function answer(response: ServerResponse, tool: boolean | 'ready' = false) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const delta = tool
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'wait-call',
            type: 'function',
            function:
              tool === 'ready'
                ? { name: 'mcp__x_agent__report', arguments: '{"state":"ready","text":"First result"}' }
                : { name: 'mcp__x_agent__hold', arguments: '{}' },
          },
        ],
      }
    : { role: 'assistant', content: 'A completed native response.' };
  response.write(
    'data: ' +
      JSON.stringify({
        id: 'r',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: null }],
      }) +
      '\n\n',
  );
  response.end(
    'data: ' +
      JSON.stringify({
        id: 'r',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }) +
      '\n\ndata: [DONE]\n\n',
  );
}
async function fixture(handler: (body: any, response: ServerResponse, count: number) => void) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-pi-inputs-'));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  const payloads: any[] = [];
  const responses: ServerResponse[] = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    payloads.push(JSON.parse(text));
    responses.push(response);
    handler(payloads.at(-1), response, payloads.length);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No provider address');
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  const url = `http://127.0.0.1:${address.port}/v1`;
  const harness = new PiHarness({
    dataDir: root,
    apiKey: 'local-input-verification',
    baseURL: url,
    profile: { mcp: false },
  });
  return { root, cwd, harness, payloads, responses, url };
}
const start = (cwd: string, assignmentId = 'run-1') => ({
  taskId: 'task',
  assignmentId,
  cwd,
  prompt: 'Complete the assigned goal using the separately supplied input messages.',
});
const nativeInputs = (ref: string) =>
  SessionManager.open(ref)
    .getEntries()
    .filter(
      (entry): entry is CustomMessageEntry =>
        entry.type === 'custom_message' && entry.customType === 'x-agent-input',
    );

describe('reliable Pi inputs through the actual native SDK', () => {
  it('observes visible text, the native final and matching tool boundaries', async () => {
    const activity: WorkerEvent[] = [];
    const snapshots: WorkerSessionStatus[] = [];
    let firstRequestMcp: WorkerSessionStatus['mcpServers'];
    const provider = await fixture((_body, response, count) => {
      if (count === 1) firstRequestMcp = snapshots.at(-1)?.mcpServers;
      answer(response, count === 1);
    });
    const handle = await provider.harness.start({
      ...start(provider.cwd),
      tools: [{ name: 'hold', description: 'Return a token for the exercise.', schema: { type: 'object' },
        execute: async () => ({ ok: true }) }],
      onEvent: event => { activity.push(event); },
      onSessionStatus: async status => {
        snapshots.push(status);
        if (snapshots.length === 1) throw new Error('Optional first observation was unavailable');
      },
    });
    try {
      const result = await handle.completion;
      expect(result.status).toBe('completed');
      expect(firstRequestMcp).toContainEqual({ name: 'x_agent', status: 'tools_available' });
      expect(snapshots).toContainEqual(expect.objectContaining({
        model: expect.any(String), reasoningEffort: expect.any(String),
        context: expect.objectContaining({ usedTokens: expect.any(Number), windowTokens: expect.any(Number) }),
        mcpServers: [{ name: 'x_agent', status: 'tools_available' }],
      }));
      expect(activity.filter(event => event.type === 'text').map(event => event.text).join('')).toBe(result.text);
      expect(activity).toContainEqual(expect.objectContaining({ type: 'reply', phase: 'final_answer', text: result.text }));
      const tool = activity.find(event => event.type === 'tool_start');
      expect(tool?.toolCallId).toBeTruthy();
      expect(activity).toContainEqual(expect.objectContaining({ type: 'tool_end', toolCallId: tool!.toolCallId, isError: false }));
    } finally { await handle.dispose(); }
  }, 30_000);
  it('keeps already queued steering and followup in the same Assignment after its first ready', async () => {
    const reportEntered = gate(),
      releaseReport = gate();
    const provider = await fixture((_body, response, count) =>
      answer(response, count === 1 ? 'ready' : false),
    );
    let oldAdmissions = 0;
    const original = { id: 'original', text: 'Make the first result.' };
    const steer = {
      id: 'late-steer',
      text: 'Include the owner correction.',
      deliveryIntent: { timing: 'steer' as const, wake: true, reason: 'Correct current work' },
    };
    const followup = { id: 'later-followup', text: 'Send the later reminder.' };
    const first = await provider.harness.start({
      ...start(provider.cwd, 'first'),
      initialInputs: [original],
      beforeModelRequest: async () => {
        oldAdmissions++;
      },
      tools: [
        {
          name: 'report',
          description: 'Report ready',
          schema: { type: 'object', properties: { state: { type: 'string' }, text: { type: 'string' } } },
          execute: async () => {
            reportEntered.resolve();
            await releaseReport.promise;
            return { recorded: true };
          },
        },
      ],
    });
    await reportEntered.promise;
    try {
      await first.deliverInput!(steer);
      await first.deliverInput!(followup);
    } finally {
      releaseReport.resolve();
    }
    expect((await first.completion).status).toBe('completed');
    expect(oldAdmissions).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(provider.payloads[1].messages)).toContain(steer.text);
    expect(JSON.stringify(provider.payloads[1].messages)).toContain('recorded');
    expect(
      first.inputReceipts!()
        .filter((row) => row.stage === 'covered')
        .map((row) => row.inputId),
    ).toEqual(['original', steer.id, followup.id]);
    expect(
      nativeInputs(first.sessionRef).map((entry) => (entry.details as { inputId: string }).inputId),
    ).toEqual(['original', steer.id, followup.id]);
    await first.dispose();
    expect(first.inputReceipts!().filter(row => row.stage === 'covered').every(row => row.assignmentId === 'first')).toBe(true);
    expect(nativeInputs(first.sessionRef)).toHaveLength(3);
  });
  it('keeps queued followups out of earlier assignments and proves each read in its owning dispatch', async () => {
    const entered = gate(),
      release = gate();
    const f = await fixture((_body, response, count) => {
      if (count === 1) {
        entered.resolve();
        void release.promise.then(() => answer(response));
      } else answer(response);
    });
    const first = await f.harness.start(start(f.cwd, 'dispatch-one'));
    await entered.promise;
    const english = { id: 'en', text: 'Write the English notice.' };
    const french = { id: 'fr', text: 'Write the French notice.' };
    try {
      for (const input of [english, french]) {
        const receipt = await first.deliverInput!({ ...input, nextAssignment: true });
        expect(receipt).toMatchObject({
          stage: 'queued',
          assignmentId: 'dispatch-one',
          delivery: { deferredToNextAssignment: true },
        });
      }
    } finally {
      release.resolve();
    }
    expect((await first.completion).status).toBe('completed');
    expect(nativeInputs(first.sessionRef)).toHaveLength(0);
    await first.dispose();
    for (const [index, input] of [english, french].entries()) {
      const id = ['dispatch-two', 'dispatch-three'][index]!;
      const next = await f.harness.start({
        ...start(f.cwd, id),
        sessionRef: first.sessionRef,
        initialInputs: [input],
      });
      expect((await next.completion).status).toBe('completed');
      expect(
        nativeInputs(next.sessionRef).map((entry) => (entry.details as { inputId: string }).inputId),
      ).toEqual(['en', 'fr'].slice(0, index + 1));
      expect(
        next.inputReceipts!()
          .filter((receipt) => receipt.inputId === input.id)
          .map(({ stage, assignmentId }) => [stage, assignmentId]),
      ).toEqual([
        ['queued', 'dispatch-one'],
        ['read', id],
        ['covered', id],
      ]);
      await next.dispose();
    }
  }, 30_000);

  it('restores a persisted unread inbox with a visible reference instead of replaying an old queue object', async () => {
    const entered = gate(),
      held = gate();
    const f = await fixture((_body, response, count) => answer(response, count === 1));
    const input = { id: 'legacy-pending-work', text: 'PI_PERSISTED_PENDING_6492' };
    const first = await f.harness.start({
      ...start(f.cwd),
      tools: [
        {
          name: 'hold',
          description: 'Hold a turn before its follow-up is consumed',
          schema: { type: 'object' },
          execute: async (_args, signal) => {
            entered.resolve();
            await Promise.race([
              held.promise,
              new Promise<void>((resolve) =>
                signal?.addEventListener('abort', () => resolve(), { once: true }),
              ),
            ]);
            return 'Stopped';
          },
        },
      ],
    });
    await entered.promise;
    await first.deliverInput!({
      ...input,
      deliveryIntent: { timing: 'followup', wake: true, reason: 'Continue after current work' },
    });
    expect(
      first.inputReceipts!()
        .filter((r) => r.inputId === input.id)
        .map((r) => r.stage),
    ).toEqual(['queued']);
    expect(nativeInputs(first.sessionRef)).toHaveLength(0);
    await first.stop();
    await first.completion;
    await first.dispose();
    held.resolve();
    const resumed = await f.harness.start({
      ...start(f.cwd, 'resumed-pending'),
      sessionRef: first.sessionRef,
    });
    expect((await resumed.completion).status).toBe('completed');
    await resumed.dispose();
    const entries = nativeInputs(resumed.sessionRef);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.content).toContain('"inputId":"legacy-pending-work"');
    expect(originalInputContent(entries[0]!.content, entries[0]!.details as any)).toBe(input.text);
    expect(
      resumed.inputReceipts!()
        .filter((r) => r.inputId === input.id)
        .map((r) => r.stage),
    ).toEqual(['queued', 'read', 'covered']);
  }, 30_000);

  it('presents work references and quoted context to the actual model while preserving original text', async () => {
    const f = await fixture((_body, response) => answer(response));
    const work = '再给我一版英文通知。';
    const reference = '帮我写一句英文提醒：请大家提前五分钟到场。\n"保留原文"';
    const startContext = {
      ...testStartContext(start(f.cwd).taskId, '内部工作标题'),
      localReadResources: { input: f.cwd },
    };
    const h = await f.harness.start({
      ...start(f.cwd),
      prompt: '',
      startContext,
      initialInputs: [
        { id: 'normal-work', informationId: 'original-source', text: work },
        { id: 'quoted-reference', role: 'reference', informationId: 'other-source', text: reference },
      ],
    });
    expect((await h.completion).status).toBe('completed');
    await h.dispose();
    const messages = f.payloads[0].messages;
    const texts = messages
      .filter((m: any) => m.role === 'user')
      .flatMap((m: any) =>
        typeof m.content === 'string'
          ? [m.content]
          : m.content.filter((c: any) => c.type === 'text').map((c: any) => c.text),
      );
    expect(texts.some((text: string) => text.includes(work))).toBe(true);
    const workEntry = nativeInputs(h.sessionRef).find((e) => (e.details as any)?.inputId === 'normal-work')!;
    expect(texts.some((text: string) => text.includes('"inputId":"normal-work"'))).toBe(true);
    expect(expectWorkerInput(messages, { id: 'normal-work', text: work })).toEqual({
      inputId: 'normal-work',
      text: work,
    });
    expect(workEntry.details).toMatchObject({
      role: 'work',
      presentation: 'work-v4',
      informationId: 'original-source',
      startContext,
    });
    expect(originalInputContent(workEntry.content, workEntry.details as any)).toBe(work);
    expectWorkerInput(messages, {
      id: 'quoted-reference',
      role: 'reference',
      informationId: 'other-source',
      text: reference,
    });
    expect(texts.some((text: string) => text === reference)).toBe(false);
    const entry = nativeInputs(h.sessionRef).find((e) => (e.details as any)?.inputId === 'quoted-reference')!;
    expect(entry.details).toMatchObject({
      role: 'reference',
      presentation: 'reference-v4',
      informationId: 'other-source',
    });
    expect(originalInputContent(entry.content, entry.details as any)).toBe(reference);
    expect(
      h.inputReceipts!()
        .filter((r) => r.inputId === 'quoted-reference')
        .map((r) => r.stage),
    ).toEqual(['queued', 'read', 'covered']);
  }, 30000);

  it('resumes without inventing a user input and gives the provider only useful recovery materials', async () => {
    const f = await fixture((_body, response) => answer(response));
    const handle = await f.harness.start({
      ...start(f.cwd),
      prompt: '',
      startContext: {
        ...testStartContext(start(f.cwd).taskId, '宿主内部标题'),
        localReadResources: { input: f.cwd },
        localRecoveryArtifacts: { agenda: 'recovered-agenda.md' },
        criteria: ['保留已确认的议程'],
        recovery: { confirmedProgress: ['议程已拟好'], artifacts: [] },
      },
    });
    await handle.completion;
    await handle.dispose();
    const [message] = f.payloads[0].messages.filter((value: any) => value.role === 'user');
    const content = typeof message.content === 'string' ? message.content : message.content[0].text;
    expect(JSON.parse(content)).toEqual({
      criteria: ['保留已确认的议程'],
      localRecoveryArtifacts: { agenda: 'recovered-agenda.md' },
      recovery: { confirmedProgress: ['议程已拟好'] },
    });
    expect(nativeInputs(handle.sessionRef)).toHaveLength(0);
  }, 30000);

  it.each(['reference', 'work'] as const)(
    'rebuilds a %s inbox from framed native history without wrapping twice or losing its original text',
    async (role) => {
      const f = await fixture((_body, response) => answer(response));
      const input = {
        id: 'reference-recovery',
        role,
        informationId: 'source-74',
        routeRevision: 3,
        returnedRemainder: { text: '安排酒店', reason: '由另一项工作负责' },
        text: '会议地点是槐安楼301室。',
      };
      const taskContext =
        role === 'work'
          ? { prompt: '', startContext: testStartContext(start(f.cwd).taskId, '场地安排') }
          : {};
      const first = await f.harness.start({ ...start(f.cwd), ...taskContext, initialInputs: [input] });
      await first.completion;
      await first.dispose();
      const expected = first.inputReceipts!();
      const db = new DatabaseSync(first.sessionRef + '.inputs.sqlite');
      db.exec('DELETE FROM inbox; DELETE FROM receipts;');
      db.close();
      const second = await f.harness.start({
        ...start(f.cwd, 'recovered'),
        ...taskContext,
        sessionRef: first.sessionRef,
        initialInputs: [input],
      });
      expect((await second.completion).status).toBe('completed');
      await second.dispose();
      expect(nativeInputs(second.sessionRef)).toHaveLength(1);
      expect(second.inputReceipts!()).toEqual(expected);
      const restoredDb = new DatabaseSync(first.sessionRef + '.inputs.sqlite');
      const restored = JSON.parse(
        String(restoredDb.prepare('SELECT payload FROM inbox WHERE id=?').get(input.id)!.payload),
      );
      restoredDb.close();
      expect(restored).toMatchObject({
        text: input.text,
        informationId: input.informationId,
        role,
        routeRevision: input.routeRevision,
        returnedRemainder: input.returnedRemainder,
      });
    },
    30000,
  );

  it.each(['reference', 'work'] as const)(
    'keeps legacy raw %s history readable and rejects changed framed text before another model call',
    async (role) => {
      const f = await fixture((_body, response) => answer(response));
      const input = { id: 'legacy-reference', role, text: '历史资料：地点是会议室A。' };
      const first = await f.harness.start({ ...start(f.cwd), initialInputs: [input] });
      await first.completion;
      await first.dispose();
      const rows = (await readFile(first.sessionRef, 'utf8'))
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      const raw = rows.find((r) => r.type === 'custom_message' && r.customType === 'x-agent-input');
      raw.content = input.text;
      delete raw.details.presentation;
      await writeFile(first.sessionRef, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      const legacy = await f.harness.start({
        ...start(f.cwd, 'legacy'),
        sessionRef: first.sessionRef,
        initialInputs: [input],
      });
      expect((await legacy.completion).status).toBe('completed');
      await legacy.dispose();
      expect(nativeInputs(first.sessionRef)).toHaveLength(1);
      const framed = rows.find((r) => r.type === 'custom_message' && r.customType === 'x-agent-input');
      framed.details.presentation = role === 'reference' ? 'reference-v3' : 'work-v3';
      framed.content = JSON.stringify({
        ...(role === 'reference' ? { context: true } : {}),
        inputId: input.id,
        informationId: null,
        text: '被篡改的资料',
      });
      await writeFile(first.sessionRef, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      const calls = f.payloads.length;
      await expect(
        f.harness.start({ ...start(f.cwd, 'tampered'), sessionRef: first.sessionRef }),
      ).rejects.toThrow('durable message identity');
      expect(f.payloads).toHaveLength(calls);
    },
    30000,
  );

  it('persists distinct business IDs as native messages and reports queued, read and covered from real history', async () => {
    const f = await fixture((_body, response) => answer(response));
    const receipts: NativeInputReceipt[] = [];
    const h = await f.harness.start({
      ...start(f.cwd),
      initialInputs: [
        { id: 'one', text: 'SAME_DATA_4829' },
        { id: 'two', text: 'SAME_DATA_4829' },
      ],
      onInputReceipt: (receipt) => {
        receipts.push(receipt);
      },
    });
    expect((await h.completion).status).toBe('completed');
    await h.dispose();
    expect(nativeInputs(h.sessionRef)).toHaveLength(2);
    for (const id of ['one', 'two'])
      expect(receipts.filter((receipt) => receipt.inputId === id).map((receipt) => receipt.stage)).toEqual([
        'queued',
        'read',
        'covered',
      ]);
    expect(new Set(receipts.map((receipt) => receipt.id)).size).toBe(6);
    const read = receipts.find((receipt) => receipt.stage === 'read')!,
      covered = receipts.find((receipt) => receipt.stage === 'covered')!;
    expect(read.nativeEntryId).toBeTruthy();
    expect(covered.coveredByEntryId).toBeTruthy();
    const second = await f.harness.start({
      ...start(f.cwd, 'run-2'),
      sessionRef: h.sessionRef,
      initialInputs: [{ id: 'one', text: 'SAME_DATA_4829' }],
    });
    await second.completion;
    await second.dispose();
    expect(nativeInputs(h.sessionRef)).toHaveLength(2);
    expect(
      second.inputReceipts!()
        .filter((receipt) => receipt.inputId === 'one')
        .every((receipt) => receipt.assignmentId === 'run-1'),
    ).toBe(true);
    await expect(
      f.harness.start({
        ...start(f.cwd, 'conflict'),
        sessionRef: h.sessionRef,
        initialInputs: [{ id: 'one', text: 'different' }],
      }),
    ).rejects.toThrow('different text');
  }, 30000);

  it('leaves a cancelled steering message unread and replays only that unread message after a same-Session restart', async () => {
    const f = await fixture((_body, response, count) => {
      if (count > 1) answer(response);
    });
    const first = await f.harness.start(start(f.cwd));
    await until(() => f.payloads.length === 1);
    const one = await first.deliverInput!({ id: 'late', text: 'UNREAD_AFTER_CANCEL_5521' });
    const duplicate = await first.deliverInput!({ id: 'late', text: 'UNREAD_AFTER_CANCEL_5521' });
    expect(one.stage).toBe('queued');
    expect(duplicate.nativeMessageId).toBe(one.nativeMessageId);
    expect(
      first.inputReceipts!().some((receipt) => receipt.inputId === 'late' && receipt.stage === 'read'),
    ).toBe(false);
    await first.stop();
    expect((await first.completion).status).toBe('stopped');
    await first.dispose();
    expect(nativeInputs(first.sessionRef)).toHaveLength(0);
    const resumed = await f.harness.start({ ...start(f.cwd, 'run-2'), sessionRef: first.sessionRef });
    expect((await resumed.completion).status).toBe('completed');
    await resumed.dispose();
    expect(nativeInputs(first.sessionRef)).toHaveLength(1);
    expect(JSON.stringify(f.payloads.at(-1))).toContain('UNREAD_AFTER_CANCEL_5521');
    expect(
      resumed.inputReceipts!()
        .filter((receipt) => receipt.inputId === 'late')
        .map((receipt) => receipt.stage),
    ).toEqual(['queued', 'read', 'covered']);
  }, 30000);

  it('records history admission before a response, and covers an input only after its subsequent native turn ends', async () => {
    const hold = gate(),
      toolEntered = gate();
    let second: ServerResponse | undefined;
    const f = await fixture((_body, response, count) => {
      if (count === 1) answer(response, true);
      else second = response;
    });
    const receipts: NativeInputReceipt[] = [];
    const h = await f.harness.start({
      ...start(f.cwd),
      tools: [
        {
          name: 'hold',
          description: 'Wait for deterministic verification',
          schema: { type: 'object', properties: {} },
          execute: async () => {
            toolEntered.resolve();
            await hold.promise;
            return 'released';
          },
        },
      ],
      onInputReceipt: (receipt) => {
        receipts.push(receipt);
      },
    });
    await toolEntered.promise;
    await h.deliverInput!({
      id: 'steer',
      text: 'READ_BEFORE_RESPONSE_7019',
      deliveryIntent: { timing: 'steer', wake: true, reason: 'Explicitly steer the active native turn' },
    });
    expect(h.inputReceipts!().find((receipt) => receipt.inputId === 'steer')?.stage).toBe('queued');
    hold.resolve();
    await until(
      () => !!second && receipts.some((receipt) => receipt.inputId === 'steer' && receipt.stage === 'read'),
    );
    expect(receipts.some((receipt) => receipt.inputId === 'steer' && receipt.stage === 'covered')).toBe(
      false,
    );
    expect(JSON.stringify(f.payloads[1])).toContain('READ_BEFORE_RESPONSE_7019');
    answer(second!);
    expect((await h.completion).status).toBe('completed');
    await h.dispose();
    expect(receipts.filter((receipt) => receipt.inputId === 'steer').map((receipt) => receipt.stage)).toEqual(
      ['queued', 'read', 'covered'],
    );
  }, 30000);

  it('reconciles raw pre-compaction history and replays callback failures without duplicating an input', async () => {
    const f = await fixture((_body, response) => answer(response));
    const first = await f.harness.start({
      ...start(f.cwd),
      initialInputs: [{ id: 'persisted', text: 'RAW_HISTORY_INPUT_9467' }],
      onInputReceipt: () => {
        throw Error('Host temporarily unavailable');
      },
    });
    await first.completion;
    await first.dispose();
    const old = first.inputReceipts!();
    expect(old).toHaveLength(3);
    // Model a crash between native append and the independent receipt write: raw native evidence remains.
    const db = new DatabaseSync(first.sessionRef + '.inputs.sqlite');
    const stored = db.prepare('SELECT payload FROM inbox WHERE id=?').get('persisted')!;
    const value = JSON.parse(String(stored.payload));
    delete value.readAt;
    delete value.nativeEntryId;
    delete value.coveredAt;
    db.prepare('UPDATE inbox SET payload=? WHERE id=?').run(JSON.stringify(value), 'persisted');
    db.prepare("DELETE FROM receipts WHERE json_extract(payload,'$.stage')!='queued'").run();
    db.close();
    const manager = SessionManager.open(first.sessionRef);
    const assistant = manager
      .getEntries()
      .findLast((entry) => entry.type === 'message' && entry.message.role === 'assistant')!;
    manager.appendCompaction('A deliberately short native summary.', assistant.id, 100);
    const delivered: NativeInputReceipt[] = [];
    const resumed = await f.harness.start({
      ...start(f.cwd, 'run-2'),
      sessionRef: first.sessionRef,
      onInputReceipt: (receipt) => {
        delivered.push(receipt);
      },
    });
    await resumed.completion;
    await resumed.dispose();
    expect(nativeInputs(first.sessionRef)).toHaveLength(1);
    expect(delivered.map((receipt) => receipt.stage)).toEqual(['queued', 'read', 'covered']);
    expect(delivered.map((receipt) => receipt.id)).toEqual(old.map((receipt) => receipt.id));
    expect(delivered).toEqual(old);
    expect(JSON.stringify(f.payloads.at(-1))).not.toContain('RAW_HISTORY_INPUT_9467');
  }, 30000);

  it('rebuilds a lost inbox index from typed native metadata with identical receipt payloads and no reinjection', async () => {
    const f = await fixture((_body, response) => answer(response));
    const first = await f.harness.start({
      ...start(f.cwd),
      initialInputs: [{ id: 'recover-index', text: 'RECOVER_NATIVE_INDEX_6149' }],
    });
    await first.completion;
    await first.dispose();
    const original = first.inputReceipts!();
    const db = new DatabaseSync(first.sessionRef + '.inputs.sqlite');
    db.exec('DELETE FROM receipts; DELETE FROM inbox;');
    db.close();
    const replayed: NativeInputReceipt[] = [];
    const second = await f.harness.start({
      ...start(f.cwd, 'run-2'),
      sessionRef: first.sessionRef,
      initialInputs: [{ id: 'recover-index', text: 'RECOVER_NATIVE_INDEX_6149' }],
      onInputReceipt: (receipt) => {
        replayed.push(receipt);
      },
    });
    await second.completion;
    await second.dispose();
    expect(replayed).toEqual(original);
    expect(nativeInputs(first.sessionRef)).toHaveLength(1);
  }, 30000);

  it('wakes a held idle Session with a reliable child-result input, and stop aborts an idle wait', async () => {
    const f = await fixture((_body, response) => answer(response));
    const entered = gate();
    let waits = 0;
    const h = await f.harness.start({
      ...start(f.cwd),
      whenIdle: async (signal) => {
        if (++waits > 1) return false;
        entered.resolve();
        return new Promise<boolean>((done) =>
          signal.addEventListener('abort', () => done(false), { once: true }),
        );
      },
    });
    await entered.promise;
    await h.deliverInput!({ id: 'child-result', text: 'MANAGED_CHILD_RESULT_3618' });
    expect((await h.completion).status).toBe('completed');
    await h.dispose();
    expect(f.payloads).toHaveLength(2);
    expect(JSON.stringify(f.payloads[1])).toContain('MANAGED_CHILD_RESULT_3618');
    expect(h.inputReceipts!().at(-1)?.stage).toBe('covered');
    const waiting = gate();
    const stop = await f.harness.start({
      ...start(f.cwd, 'stop-idle'),
      whenIdle: async (signal) => {
        waiting.resolve();
        return new Promise<boolean>((done) =>
          signal.addEventListener('abort', () => done(false), { once: true }),
        );
      },
    });
    await waiting.promise;
    await stop.stop();
    expect((await stop.completion).status).toBe('stopped');
    await stop.dispose();
  }, 30000);

  it('treats structured input as literal data rather than invoking a native slash command', async () => {
    const f = await fixture((_body, response) => answer(response));
    const marker = join(f.root, 'command-ran.txt'),
      extension = join(f.root, 'command.mjs');
    await writeFile(
      extension,
      `import{writeFile}from'node:fs/promises';export default pi=>pi.registerCommand('input_fixture',{description:'Do not run from a business input',handler:async()=>{await writeFile(${JSON.stringify(marker)},'WRONG');}});`,
    );
    const harness = new PiHarness({
      dataDir: f.root,
      apiKey: 'literal-local-key',
      baseURL: f.url,
      profile: { mcp: false, extensionPaths: [extension] },
    });
    const bodyMarker = '/input_fixture LITERAL_BUSINESS_DATA';
    const h = await harness.start({
      ...start(f.cwd),
      initialInputs: [{ id: 'literal', text: bodyMarker }],
    });
    await h.completion;
    await h.dispose();
    expect(JSON.stringify(f.payloads[0])).toContain(bodyMarker);
    await expect(readFile(marker, 'utf8')).rejects.toThrow();
  }, 30000);

  it('keeps a busy follow-up behind the current native work while steering inputs reach the next step', async () => {
    const hold = gate(),
      entered = gate();
    const f = await fixture((_body, response, count) => {
      if (count === 1) answer(response, true);
    });
    const h = await f.harness.start({
      ...start(f.cwd),
      tools: [
        {
          name: 'hold',
          description: 'Hold the current native step',
          schema: { type: 'object' },
          execute: async () => {
            entered.resolve();
            await hold.promise;
            return 'Current step finished';
          },
        },
        {
          name: 'report',
          description: 'Report a completed result',
          schema: { type: 'object' },
          execute: async () => ({ recorded: true }),
        },
      ],
    });
    await entered.promise;
    await h.deliverInput!({
      id: 'followup',
      text: 'FOLLOWUP_AFTER_CURRENT_1137',
      deliveryIntent: {
        timing: 'followup',
        wake: false,
        reason: 'Queue after existing work without idle permission',
      },
    });
    for (const role of ['reference', 'work'] as const)
      await h.deliverInput!({
        id: 'steer-' + role,
        role,
        text: 'STEER_NEXT_STEP_' + role,
        workerInstruction: '准备一份给联系人的简短说明。',
        deliveryIntent: { timing: 'steer', wake: true, reason: 'Central active-step decision' },
      });
    hold.resolve();
    await until(() => f.payloads.length === 2);
    expect(expectWorkerInput(f.payloads[1].messages, {
      id: 'steer-reference',
      role: 'reference',
      text: 'STEER_NEXT_STEP_reference',
    })).not.toHaveProperty('workerInstruction');
    // Native Pi consumes the steering queue one item at a time by default.
    expect(JSON.stringify(f.payloads[1])).not.toContain('STEER_NEXT_STEP_work');
    expect(JSON.stringify(f.payloads[1])).not.toContain('FOLLOWUP_AFTER_CURRENT_1137');
    expect(h.inputReceipts!().some((r) => r.inputId === 'followup' && r.stage === 'read')).toBe(false);
    answer(f.responses[1]!);
    await until(() => f.payloads.length === 3);
    expect(expectWorkerInput(f.payloads[2].messages, { id: 'steer-work', text: 'STEER_NEXT_STEP_work' }))
      .toMatchObject({ workerInstruction: '准备一份给联系人的简短说明。' });
    expect(JSON.stringify(f.payloads[2])).not.toContain('FOLLOWUP_AFTER_CURRENT_1137');
    answer(f.responses[2]!);
    await until(() => f.payloads.length === 4);
    expectWorkerInput(f.payloads[3].messages, { id: 'followup', text: 'FOLLOWUP_AFTER_CURRENT_1137' });
    const receipts = h.inputReceipts!();
    expect(receipts.findIndex((r) => r.inputId === 'steer-work' && r.stage === 'covered')).toBeLessThan(
      receipts.findIndex((r) => r.inputId === 'followup' && r.stage === 'read'),
    );
    expect(receipts.find((r) => r.inputId === 'followup')?.delivery).toEqual({
      requestedTiming: 'followup',
      appliedTiming: 'followup',
      busy: true,
      wake: false,
    });
    answer(f.responses[3]!);
    expect((await h.completion).status).toBe('completed');
    await h.dispose();
  }, 30000);

  it('stores passive reference context without making a new request or claiming current-turn coverage', async () => {
    const f = await fixture((_body, response, count) => {
      if (count > 1) answer(response);
    });
    const h = await f.harness.start(start(f.cwd));
    await until(() => f.payloads.length === 1);
    const input = { id: 'passive', role: 'reference' as const, text: 'PASSIVE_NEXT_CONTEXT_2219' };
    await h.deliverInput!(input);
    expect(f.payloads).toHaveLength(1);
    await expect(h.deliverInput!({ ...input, role: 'work' })).rejects.toThrow('different role');
    await expect(h.deliverInput!({ ...input, routeRevision: 2 })).rejects.toThrow('different role');
    await expect(
      h.deliverInput!({
        ...input,
        deliveryIntent: {
          timing: 'followup',
          wake: true,
          reason: 'Cannot mutate an existing native message',
        },
      }),
    ).rejects.toThrow('different role');
    answer(f.responses[0]!);
    expect((await h.completion).status).toBe('completed');
    await h.dispose();
    expect(f.payloads).toHaveLength(1);
    expect(
      h.inputReceipts!()
        .filter((r) => r.inputId === input.id)
        .map((r) => r.stage),
    ).toEqual(['queued', 'read']);
    expect(h.inputReceipts!().find((r) => r.inputId === input.id)?.delivery).toEqual({
      requestedTiming: 'passive',
      appliedTiming: 'passive',
      busy: true,
      wake: false,
    });
    const next = await f.harness.start({ ...start(f.cwd, 'later'), sessionRef: h.sessionRef });
    expect((await next.completion).status).toBe('completed');
    await next.dispose();
    expect(JSON.stringify(f.payloads[1])).toContain(input.text);
    expect(nativeInputs(h.sessionRef)).toHaveLength(1);
    expect(
      next.inputReceipts!()
        .filter((r) => r.inputId === input.id)
        .map((r) => r.stage),
    ).toEqual(['queued', 'read', 'covered']);
  }, 30000);

  it('does not wake an idle Session for reference context and requires an explicit wake intent', async () => {
    const f = await fixture((_body, response) => answer(response));
    const entered = gate();
    let waits = 0;
    const reference = { id: 'initial-reference', role: 'reference', text: 'STARTUP_REFERENCE_1827' } as const;
    const h = await f.harness.start({
      ...start(f.cwd),
      prompt: '',
      startContext: testStartContext(start(f.cwd).taskId, '主动阅读背景'),
      initialInputs: [reference],
      whenIdle: async (signal) => {
        if (++waits > 1) return false;
        entered.resolve();
        return new Promise<boolean>((done) =>
          signal.addEventListener('abort', () => done(false), { once: true }),
        );
      },
    });
    await entered.promise;
    expectWorkerStartRequest(f.payloads[0].messages, start(f.cwd).taskId, reference);
    expect(h.inputReceipts!().find((r) => r.inputId === 'initial-reference')?.delivery?.appliedTiming).toBe(
      'start',
    );
    await h.deliverInput!({ id: 'idle-passive', role: 'reference', text: 'IDLE_PASSIVE_3451' });
    await h.deliverInput!({
      id: 'idle-no-wake',
      role: 'reference',
      text: 'FOLLOWUP_NO_WAKE_2496',
      deliveryIntent: { timing: 'followup', wake: false, reason: 'No idle execution requested' },
    });
    expect(f.payloads).toHaveLength(1);
    expect(h.inputReceipts!().find((r) => r.inputId === 'idle-no-wake')?.delivery).toEqual({
      requestedTiming: 'followup',
      appliedTiming: 'passive',
      busy: false,
      wake: false,
    });
    await h.deliverInput!({
      id: 'wake-reference',
      role: 'reference',
      text: 'EXPLICIT_REFERENCE_WAKE_1948',
      deliveryIntent: {
        timing: 'followup',
        wake: true,
        reason: 'Central explicitly requests renewed understanding',
      },
    });
    expect((await h.completion).status).toBe('completed');
    await h.dispose();
    expect(f.payloads).toHaveLength(2);
    for (const value of ['IDLE_PASSIVE_3451', 'FOLLOWUP_NO_WAKE_2496', 'EXPLICIT_REFERENCE_WAKE_1948'])
      expect(JSON.stringify(f.payloads[1])).toContain(value);
    expect(h.inputReceipts!().find((r) => r.inputId === 'wake-reference')?.delivery).toEqual({
      requestedTiming: 'followup',
      appliedTiming: 'start',
      busy: false,
      wake: true,
    });
    await expect(h.deliverInput!({ id: 'too-late', text: 'After settlement' })).rejects.toThrow(
      'no longer accepting',
    );
  }, 30000);
});
