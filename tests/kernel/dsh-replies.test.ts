import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DshHarness } from '../../src/adapters/harness/dsh.js';
import type { WorkerEvent, WorkerHandle, WorkerTool } from '../../src/adapters/harness/types.js';
import { answerDshModel, createDshProviderFixture } from '../helpers/dsh-provider-fixture.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture(respond: Parameters<typeof createDshProviderFixture>[0]) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-dsh-replies-'));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  const provider = await createDshProviderFixture(respond);
  cleanups.push(provider.close);
  const harness = new DshHarness({
    dataDir: root,
    apiKey: 'local-replies-fixture',
    baseURL: provider.baseURL,
  });
  const track = (handle: WorkerHandle) => {
    cleanups.push(async () => {
      await handle.stop();
      await handle.dispose();
    });
    return handle;
  };
  return { root, cwd, provider, harness, track };
}

describe('durable native DSH reply facts', () => {
  it.each([false, true])(
    'lets the native final follow an accepted ready report (first needs correction: %s)',
    async (correctFirst) => {
      let submissions = 0;
      let recordedReplyId: string | undefined;
      let nativeCallId: string | undefined;
      const f = await fixture((request, response) =>
        answerDshModel(
          request,
          response,
          submissions > (correctFirst ? 1 : 0)
            ? 'The native final.'
            : {
                name: 'mcp__x_agent__report',
                arguments: { state: 'ready', text: 'The English notice is ready.' },
              },
        ),
      );
      const replies: WorkerEvent[] = [];
      const h = f.track(
        await f.harness.start({
          taskId: 'empty-final',
          assignmentId: 'ready-then-empty',
          cwd: f.cwd,
          prompt: 'Prepare an English notice.',
          tools: [
            {
              name: 'report',
              description: 'Report verified work',
              schema: { type: 'object' },
              execute: async (_input, _signal, context) => {
                submissions++;
                recordedReplyId = context?.toolCallId;
                return correctFirst && submissions === 1
                  ? { recorded: false, instruction: 'Correct the missing input.' }
                  : { recorded: true };
              },
            },
          ],
          beforeToolCall: async (call) => {
            nativeCallId = call.toolCallId;
          },
          onEvent: (event) => {
            if (event.type === 'reply') replies.push(event);
          },
        }),
      );
      expect((await h.completion).status).toBe('completed');
      expect(f.provider.requests).toHaveLength(correctFirst ? 3 : 2);
      expect(submissions).toBe(correctFirst ? 2 : 1);
      expect(replies.map((event) => event.text)).toEqual(['The native final.']);
      const sidecar = JSON.parse(await readFile(h.sessionRef + '.state.json', 'utf8'));
      expect(sidecar.replies).toHaveLength(1);
      expect(recordedReplyId).toMatch(/^mcp:/);
      expect(nativeCallId).toBeTruthy();
      expect(sidecar.submittedReplies).toEqual([
        { assignmentId: 'ready-then-empty', nativeToolCallId: nativeCallId, replyId: recordedReplyId },
      ]);
    },
    60_000,
  );

  it('keeps two followup answers, retries a rejected callback, and never rebrands old Session replies as a new Assignment', async () => {
    const entered = gate(),
      release = gate();
    let sequence = 0;
    const f = await fixture((request, response) => {
      sequence++;
      answerDshModel(
        request,
        response,
        sequence === 1
          ? { name: 'mcp__x_agent__hold', arguments: {} }
          : sequence === 2
            ? '中文会议通知。'
            : sequence === 3
              ? 'English meeting notice.'
              : 'A later Assignment response.',
      );
    });
    const hold: WorkerTool = {
      name: 'hold',
      description: 'Read the local meeting source',
      schema: { type: 'object' },
      execute: async () => {
        entered.resolve();
        await release.promise;
        return 'Meeting at 14:00 in Room A.';
      },
    };
    const replies: WorkerEvent[] = [];
    let rejectFirst = true,
      attempts = 0;
    const first = f.track(
      await f.harness.start({
        taskId: 'meeting',
        assignmentId: 'run-one',
        cwd: f.cwd,
        prompt: 'Prepare the meeting notice.',
        tools: [hold],
        initialInputs: [{ id: 'chinese', text: '帮我写中文会议通知。' }],
        onEvent: (event) => {
          if (event.type !== 'reply') return;
          attempts++;
          if (rejectFirst) {
            rejectFirst = false;
            throw new Error('Host reply persistence unavailable once');
          }
          replies.push(event);
        },
      }),
    );
    await entered.promise;
    await first.deliverInput!({
      id: 'english',
      text: '再给我一版英文通知。',
      deliveryIntent: {
        timing: 'followup',
        wake: true,
        reason: 'Independent version after current response',
      },
    });
    release.resolve();
    expect((await first.completion).status).toBe('completed');
    expect(replies.map((r) => r.text)).toEqual(['中文会议通知。', 'English meeting notice.']);
    expect(attempts).toBeGreaterThanOrEqual(3);
    expect(new Set(replies.map((r) => r.nativeMessageId)).size).toBe(2);
    expect(replies.every((r) => r.nativeMessageId?.includes(':'))).toBe(true);
    const sidecar = JSON.parse(await readFile(first.sessionRef + '.state.json', 'utf8'));
    expect(sidecar.replies).toHaveLength(2);
    expect(sidecar.replies.every((r: any) => r.assignmentId === 'run-one')).toBe(true);
    const fresh: WorkerEvent[] = [];
    const second = f.track(
      await f.harness.start({
        taskId: 'meeting',
        assignmentId: 'run-two',
        sessionRef: first.sessionRef,
        cwd: f.cwd,
        prompt: 'Continue the conversation.',
        onEvent: (event) => {
          if (event.type === 'reply') fresh.push(event);
        },
      }),
    );
    expect((await second.completion).status).toBe('completed');
    expect(fresh.map((r) => r.text)).toEqual(['A later Assignment response.']);
    const restored = JSON.parse(await readFile(first.sessionRef + '.state.json', 'utf8'));
    expect(restored.replies.map((r: any) => r.assignmentId)).toEqual(['run-one', 'run-one', 'run-two']);
  }, 90_000);

  it('lets a nonblocking material report continue to a substantive native answer', async () => {
    const f = await fixture((request, response) =>
      answerDshModel(
        request,
        response,
        request.sequence === 1
          ? { name: 'mcp__x_agent__report', arguments: { state: 'progress', question: '喜欢哪个标题？' } }
          : 'Already prepared the authorized draft.',
      ),
    );
    const replies: WorkerEvent[] = [];
    const calls: Record<string, unknown>[] = [];
    const h = f.track(
      await f.harness.start({
        taskId: 'material-report',
        assignmentId: 'nonblocking',
        cwd: f.cwd,
        prompt: 'Prepare a draft and ask about the optional title.',
        tools: [
          {
            name: 'report',
            description: 'Report current progress or material questions',
            schema: { type: 'object' },
            execute: async (args) => {
              calls.push(args);
              return { recorded: true, blocking: false };
            },
          },
        ],
        onEvent: (event) => {
          if (event.type === 'reply') replies.push(event);
        },
      }),
    );
    expect((await h.completion).status).toBe('completed');
    expect(calls).toHaveLength(1);
    expect(f.provider.requests).toHaveLength(2);
    expect(replies.map((r) => r.text)).toEqual(['Already prepared the authorized draft.']);
  }, 60_000);

  it('concludes only a genuinely blocking report without publishing its tool-use message as an answer', async () => {
    const f = await fixture((request, response) =>
      answerDshModel(request, response, {
        name: 'mcp__x_agent__report',
        arguments: { state: 'blocked', question: '缺少报价，请补充。', blocking: true },
      }),
    );
    const replies: WorkerEvent[] = [];
    const h = f.track(
      await f.harness.start({
        taskId: 'blocking-report',
        assignmentId: 'blocked',
        cwd: f.cwd,
        prompt: 'Read the quotation before writing.',
        tools: [
          {
            name: 'report',
            description: 'Report missing material',
            schema: { type: 'object' },
            execute: async () => ({ recorded: true, blocking: true }),
          },
        ],
        onEvent: (event) => {
          if (event.type === 'reply') replies.push(event);
        },
      }),
    );
    expect((await h.completion).status).toBe('completed');
    expect(f.provider.requests).toHaveLength(1);
    expect(replies).toEqual([]);
  }, 60_000);
});
