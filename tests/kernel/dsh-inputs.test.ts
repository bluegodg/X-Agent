import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ServerResponse } from 'node:http';
import {
  expectWorkerInput,
  expectWorkerStartRequest,
  testStartContext,
} from '../helpers/worker-start-request.js';
import { DshHarness } from '../../src/adapters/harness/dsh.js';
import type { WorkerHandle } from '../../src/adapters/harness/types.js';
import {
  createDshProviderFixture,
  answerDshModel,
  waitForDshEvidence,
  type DshProviderRequest,
} from '../helpers/dsh-provider-fixture.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});
function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function fixture(respond: Parameters<typeof createDshProviderFixture>[0]) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-dsh-inputs-'));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  const provider = await createDshProviderFixture(respond);
  cleanup.push(provider.close);
  const harness = new DshHarness({
    dataDir: root,
    apiKey: 'isolated-dsh-input-fixture-key',
    baseURL: provider.baseURL,
    profile: { dshHome: join(root, 'dsh-home'), permissionPreset: 'danger-full-access' },
  });
  const track = (handle: WorkerHandle) => {
    cleanup.push(async () => {
      await handle.stop();
      await handle.dispose();
    });
    return handle;
  };
  return { root, cwd, provider, harness, track };
}
const start = (cwd: string, assignmentId = 'run-one') => ({
  taskId: 'input-fixture-task',
  assignmentId,
  cwd,
  prompt: 'Complete current authorized work from the separately identified inputs.',
});

describe('native DSH input scheduling through the actual Harness process', () => {
  it('keeps host fields outside ordinary Worker messages and resumes with only usable material', async () => {
    const f = await fixture((request, response) => answerDshModel(request, response, '已阅读。'));
    const input = { id: 'agenda-input', informationId: 'source-only-9582', text: '给读书会写三项简短议程。' };
    const context = {
      ...testStartContext(start(f.cwd).taskId, 'Host-only title'),
      localReadResources: { input: join(f.cwd, 'host-only-input') },
    };
    const first = f.track(
      await f.harness.start({
        ...start(f.cwd),
        prompt: '',
        startContext: context,
        initialInputs: [input],
      }),
    );
    expect((await first.completion).status).toBe('completed');
    const firstBody = f.provider.requests[0]!.body;
    expect(expectWorkerInput(firstBody.messages, input)).toEqual({ inputId: input.id, text: input.text });
    expect(firstBody).not.toHaveProperty('dsh_session_log');
    for (const hostField of [input.informationId, 'host-only-input', context.title]) {
      expect(JSON.stringify(firstBody).includes(hostField)).toBe(false);
    }
    const persisted = JSON.parse(await readFile(first.sessionRef + '.state.json', 'utf8'));
    expect(persisted.inputs[0]).toMatchObject({ id: input.id, informationId: input.informationId });

    const recovery = { confirmedProgress: ['已核对参会人数。'] };
    const second = f.track(
      await f.harness.start({
        ...start(f.cwd, 'resume-agenda'),
        prompt: '',
        startContext: { ...context, recovery },
        sessionRef: first.sessionRef,
      }),
    );
    expect((await second.completion).status).toBe('completed');
    const resumedMessages = f.provider.requests
      .at(-1)!
      .body.messages.filter((message: { role: string }) => message.role === 'user');
    const content = resumedMessages.at(-1).content;
    const blocks: string[] =
      typeof content === 'string'
        ? [content]
        : content
            .filter((part: { type: string }) => part.type === 'text')
            .map((part: { text: string }) => part.text);
    expect(blocks).toContain(JSON.stringify({ recovery }));
  }, 40_000);

  it.each([
    { format: 'raw', tampered: false },
    { format: 'raw', tampered: true },
    { format: 'work-v3', tampered: false },
  ])(
    'restores a pending $format message without changing its identity (tampered=$tampered)',
    async ({ format, tampered }) => {
      const entered = gate(),
        held = gate();
      const f = await fixture((request, response) => {
        if (request.sequence === 1)
          answerDshModel(request, response, { name: 'mcp__x_agent__hold', arguments: {} });
        else answerDshModel(request, response, 'Continued the preserved input.');
      });
      const input = {
        id: 'legacy-pending-work',
        informationId: 'source-legacy-4592',
        text: 'LEGACY_PENDING_WORK_4592',
      };
      const originalText = tampered ? 'TAMPERED_PENDING_BODY_4592' : input.text;
      const oldContext = {
        ...testStartContext(start(f.cwd).taskId, 'Private old title'),
        localReadResources: { input: 'legacy-private-path' },
      };
      const oldContent =
        format === 'work-v3'
          ? JSON.stringify({
              ...oldContext,
              inputId: input.id,
              informationId: input.informationId,
              text: originalText,
            })
          : originalText;
      const plugin = join(f.root, 'legacy-pending.mjs');
      const marker = join(f.root, 'legacy-seeded.json');
      await writeFile(
        plugin,
        `
import { readFile, writeFile } from 'node:fs/promises';
export const name = 'fixture-legacy-pending';
export const inject = ['agents', 'sessionPersistence'];
export async function apply(ctx) {
  const config = JSON.parse(await readFile(process.env.X_AGENT_DSH_CONFIG, 'utf8'));
  const { freezeMessage } = await import(config.llmModule);
  ctx.on('agent/inbox/inserted', async ({ agent, message }) => {
    if (message.source.kind !== 'x-agent' || message.source.inputId !== ${JSON.stringify(input.id)} || message.source.presentation !== 'work-v4') return;
    const { presentation, ...originalSource } = message.source;
    const source = { ...originalSource, ...${JSON.stringify(format === 'work-v3' ? { presentation: format, startContext: oldContext } : {})} };
    const index = agent.inbox.nextTurn.findIndex(item => item.id === message.id);
    const legacy = freezeMessage({ ...message, source, content: [{ type: 'text', text: ${JSON.stringify(oldContent)} }] });
    agent.inbox.replace(message.id, legacy);
    await ctx.sessionPersistence.flush();
    await writeFile(${JSON.stringify(marker)}, JSON.stringify({ id: message.id, index, source, pid: process.pid }));
  });
}
`,
      );
      const old = new DshHarness({
        dataDir: f.root,
        apiKey: 'isolated-dsh-input-fixture-key',
        baseURL: f.provider.baseURL,
        profile: {
          dshHome: join(f.root, 'dsh-home'),
          permissionPreset: 'danger-full-access',
          pluginPaths: [plugin],
        },
      });
      const first = f.track(
        await old.start({
          ...start(f.cwd),
          tools: [
            {
              name: 'hold',
              description: 'Hold the native turn before queued input is consumed',
              schema: { type: 'object' },
              execute: async (_args, signal) => {
                entered.resolve();
                await Promise.race([
                  held.promise,
                  new Promise<void>((resolve) =>
                    signal?.addEventListener('abort', () => resolve(), { once: true }),
                  ),
                ]);
                return 'Stopped current work';
              },
            },
          ],
        }),
      );
      await entered.promise;
      await first.deliverInput!({
        ...input,
        deliveryIntent: { timing: 'followup', wake: true, reason: 'Continue after current work' },
      });
      const seeded = await waitForDshEvidence(async () => {
        try {
          return JSON.parse(await readFile(marker, 'utf8'));
        } catch {
          return undefined;
        }
      }, 'persisted legacy queue');
      expect(seeded.index).toBe(0);
      expect(first.inputReceipts!().some((r) => r.inputId === input.id && r.stage === 'read')).toBe(false);
      // Abruptly stop only this fixture's flushed native process: explicit stop may intentionally clear work.
      process.kill(seeded.pid);
      await first.completion;
      held.resolve();
      const calls = f.provider.requests.length;
      const restored = f.track(
        await f.harness.start({ ...start(f.cwd, 'restored-old-queue'), sessionRef: first.sessionRef }),
      );
      const result = await restored.completion;
      if (tampered) {
        expect(result.status).toBe('failed');
        expect(f.provider.requests).toHaveLength(calls);
        expect(restored.inputReceipts!().some((r) => r.inputId === input.id && r.stage === 'read')).toBe(
          false,
        );
      } else {
        expect(result.status, result.error).toBe('completed');
        const body = JSON.stringify(f.provider.requests.at(-1)!.body.messages);
        expect(body).toContain('inputId');
        expect(body).toContain(input.id);
        expect(body.split(input.text)).toHaveLength(2);
        for (const hostField of [input.informationId, 'Private old title', 'legacy-private-path']) {
          expect(body).not.toContain(hostField);
        }
        const reads = restored.inputReceipts!().filter((r) => r.inputId === input.id && r.stage === 'read');
        expect(reads).toHaveLength(1);
        expect(reads[0]!.nativeMessageId).toBe(seeded.id);
      }
    },
    60_000,
  );

  it.each(['reference', 'work'] as const)(
    'makes %s identity visible and reconstructs its original content from native history',
    async (role) => {
      const f = await fixture((request, response) =>
        answerDshModel(request, response, 'Reference understood.'),
      );
      const text = '帮我写一句英文提醒：请大家提前五分钟到场。';
      const input = {
        id: 'reference-request',
        role,
        informationId: 'request-for-another-task',
        routeRevision: 3,
        workerInstruction: '准备一份给联系人的简短说明。',
        returnedRemainder: { text: '安排酒店', reason: '由另一项工作负责' },
        text,
      };
      const taskContext =
        role === 'work'
          ? { prompt: '', startContext: testStartContext(start(f.cwd).taskId, '会议提醒') }
          : {};
      const first = f.track(
        await f.harness.start({ ...start(f.cwd), ...taskContext, initialInputs: [input] }),
      );
      expect((await first.completion).status).toBe('completed');
      const payload = expectWorkerInput(f.provider.requests[0]!.body.messages, input);
      if (role === 'work') {
        expect(payload).not.toHaveProperty('title');
        expect(payload.routingContext).toContain('already reassigned');
        expect(payload.returnedRemainder).toEqual(input.returnedRemainder);
        expect(payload.workerInstruction).toBe(input.workerInstruction);
      } else expect(payload).not.toHaveProperty('workerInstruction');
      const originalReceipts = first.inputReceipts!().filter((r) => r.inputId === input.id);
      expect(originalReceipts.filter((r) => r.inputId === input.id).map((r) => r.stage)).toEqual([
        'queued',
        'read',
        'covered',
      ]);
      const path = first.sessionRef + '.state.json';
      const before = JSON.parse(await readFile(path, 'utf8'));
      expect(before.inputs.find((i: any) => i.id === input.id)).toMatchObject({ text, role });
      before.inputs = [];
      before.receipts = [];
      await writeFile(path, JSON.stringify(before));
      const second = f.track(
        await f.harness.start({
          ...start(f.cwd, 'reference-restored'),
          ...taskContext,
          sessionRef: first.sessionRef,
          initialInputs: [input],
        }),
      );
      expect((await second.completion).status).toBe('completed');
      const restored = JSON.parse(await readFile(path, 'utf8'));
      expect(restored.inputs.filter((i: any) => i.id === input.id)).toHaveLength(1);
      expect(restored.inputs.find((i: any) => i.id === input.id)).toMatchObject({
        text,
        role,
        informationId: input.informationId,
        routeRevision: input.routeRevision,
        returnedRemainder: input.returnedRemainder,
      });
      expect(second.inputReceipts!().filter((r) => r.inputId === input.id)).toEqual(originalReceipts);
    },
    60_000,
  );

  it('uses the native follow-up queue instead of steering it ahead of current work', async () => {
    const entered = gate(),
      held = gate();
    const requests: Array<{ request: DshProviderRequest; response: ServerResponse }> = [];
    const f = await fixture((request, response) => {
      requests.push({ request, response });
      if (requests.length === 1)
        answerDshModel(request, response, { name: 'mcp__x_agent__hold', arguments: {} });
    });
    const h = f.track(
      await f.harness.start({
        ...start(f.cwd),
        tools: [
          {
            name: 'hold',
            description: 'Keep the current native step running',
            schema: { type: 'object' },
            execute: async () => {
              entered.resolve();
              await held.promise;
              return 'Finished original step';
            },
          },
        ],
      }),
    );
    await entered.promise;
    await h.deliverInput!({
      id: 'followup',
      text: 'DSH_FOLLOWUP_LATER_3827',
      deliveryIntent: { timing: 'followup', wake: false, reason: 'Finish current work first' },
    });
    for (const role of ['reference', 'work'] as const)
      await h.deliverInput!({
        id: 'steer-' + role,
        role,
        text: 'DSH_STEER_NOW_' + role,
        deliveryIntent: { timing: 'steer', wake: true, reason: 'Central next-step instruction' },
      });
    held.resolve();
    await waitForDshEvidence(async () => (requests.length === 2 ? true : undefined), 'steering model step');
    // Inspect the business messages consumed by this model step.
    const steeringMessages = requests[1]!.request.body.messages;
    for (const role of ['reference', 'work'] as const)
      expectWorkerInput(steeringMessages, { id: 'steer-' + role, text: 'DSH_STEER_NOW_' + role, role });
    expect(JSON.stringify(steeringMessages)).not.toContain('DSH_FOLLOWUP_LATER_3827');
    expect(h.inputReceipts!().some((r) => r.inputId === 'followup' && r.stage === 'read')).toBe(false);
    answerDshModel(requests[1]!.request, requests[1]!.response, 'Current work finished.');
    await waitForDshEvidence(
      async () => (requests.length === 3 ? true : undefined),
      'native next-turn follow-up',
    );
    expectWorkerInput(requests[2]!.request.body.messages, {
      id: 'followup',
      text: 'DSH_FOLLOWUP_LATER_3827',
    });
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
    answerDshModel(requests[2]!.request, requests[2]!.response, 'Follow-up finished.');
    expect((await h.completion).status).toBe('completed');
    expect(f.provider.failures).toEqual([]);
  }, 40000);

  it('delivers a queued followup in the same DSH Assignment after its first ready', async () => {
    const entered = gate(), release = gate();
    const followup = { id: 'translation', text: '再提交一份英文通知 DSH_FOLLOWUP_5612',
      deliveryIntent: { timing: 'followup' as const, wake: true, reason: 'Separate English version' } };
    const f = await fixture(async (request, response) => {
      if (request.sequence === 1) {
        entered.resolve();
        await release.promise;
      }
      const submitted = request.sequence % 2 === 0;
      answerDshModel(request, response, submitted ? 'Finished.' : {
        name: 'mcp__x_agent__report',
        arguments: { state: 'ready', text: JSON.stringify(request.body.messages).includes(followup.text) ? 'English' : '中文' },
      });
    });
    const reports: unknown[] = [];
    const handle = f.track(await f.harness.start({
      ...start(f.cwd),
      assignmentId: 'original',
      initialInputs: [{ id: 'notice', text: '请写中文通知' }],
      tools: [{
        name: 'report', description: 'Submit the current answer', schema: { type: 'object' as const },
        execute: async (args) => { reports.push(args.text); return { recorded: true }; },
      }],
    }));
    await entered.promise;
    try {
      expect(await handle.deliverInput!(followup)).toMatchObject({ stage: 'queued' });
    } finally {
      release.resolve();
    }
    expect((await handle.completion).status).toBe('completed');
    expect(reports).toEqual(['中文', 'English']);
    expect(handle.inputReceipts!().filter((receipt) => receipt.inputId === followup.id)
      .map((receipt) => [receipt.stage, receipt.assignmentId])).toEqual([
      ['queued', 'original'], ['read', 'original'], ['covered', 'original'],
    ]);
  }, 60000);
  it('retains future followups at the first dispatch and consumes each once when its new dispatch resumes the Session', async () => {
    const seenFirst = gate(),
      release = gate();
    const f = await fixture(async (request, response) => {
      if (request.sequence === 1) {
        seenFirst.resolve();
        await release.promise;
      }
      answerDshModel(
        request,
        response,
        request.sequence % 2 === 0
          ? 'Finished.'
          : {
              name: 'mcp__x_agent__report',
              arguments: { state: 'ready', text: '已完成' },
            },
      );
    });
    const base = {
      ...start(f.cwd),
      startContext: testStartContext(start(f.cwd).taskId, '会议通知'),
      tools: [
        {
          name: 'report',
          description: 'Submit the current answer',
          schema: { type: 'object' as const },
          execute: async () => ({ recorded: true }),
        },
      ],
    };
    const original = { id: 'chinese', text: '请写一份中文会议通知。' };
    const english = { id: 'english', text: '再给我一份英文版。' };
    const venue = { id: 'venue', text: '再单独写一句地点说明。' };
    const first = f.track(
      await f.harness.start({ ...base, assignmentId: 'dispatch-1', initialInputs: [original] }),
    );
    await seenFirst.promise;
    const firstReceipt = await first.deliverInput!({ ...english, nextAssignment: true });
    expect(await first.deliverInput!({ ...english, nextAssignment: true })).toEqual(firstReceipt);
    await first.deliverInput!({ ...venue, nextAssignment: true });
    expect(firstReceipt).toMatchObject({
      assignmentId: 'dispatch-1',
      stage: 'queued',
      delivery: { deferredToNextAssignment: true, wake: false },
    });
    release.resolve();
    expect((await first.completion).status).toBe('completed');
    expect(f.provider.requests).toHaveLength(2);
    const runNext = (assignmentId: string, input: typeof english) =>
      f.harness.start({
        ...base,
        assignmentId,
        sessionRef: first.sessionRef,
        initialInputs: [input],
      });
    const second = f.track(await runNext('dispatch-2', english));
    expect((await second.completion).status).toBe('completed');
    expectWorkerInput(f.provider.requests[2]!.body.messages, english);
    expect(JSON.stringify(f.provider.requests[2]!.body.messages)).not.toContain(venue.text);
    const third = f.track(await runNext('dispatch-3', venue));
    expect((await third.completion).status).toBe('completed');
    expectWorkerInput(f.provider.requests[4]!.body.messages, venue);
    expect(f.provider.requests).toHaveLength(6);
    for (const [inputId, current] of [
      [english.id, 'dispatch-2'],
      [venue.id, 'dispatch-3'],
    ]) {
      const receipts = third.inputReceipts!().filter((receipt) => receipt.inputId === inputId);
      expect(receipts.map((receipt) => [receipt.stage, receipt.assignmentId])).toEqual([
        ['queued', 'dispatch-1'],
        ['read', current],
        ['covered', current],
      ]);
      expect(receipts[0]!.delivery?.deferredToNextAssignment).toBe(true);
      expect(receipts[1]!.delivery?.appliedTiming).toBe('start');
    }
    expect(f.provider.failures).toEqual([]);
  }, 60000);

  it('keeps passive context outside native work queues until independently requested work actually runs', async () => {
    const requests: Array<{ request: DshProviderRequest; response: ServerResponse }> = [];
    const f = await fixture((request, response) => {
      requests.push({ request, response });
    });
    const h = f.track(await f.harness.start(start(f.cwd)));
    await waitForDshEvidence(
      async () => (requests.length === 1 ? true : undefined),
      'initial native request',
    );
    const input = { id: 'passive', role: 'reference' as const, text: 'DSH_PASSIVE_CONTEXT_7231' };
    const queued = await h.deliverInput!(input);
    expect(queued.stage).toBe('queued');
    expect(queued.delivery).toEqual({
      requestedTiming: 'passive',
      appliedTiming: 'passive',
      busy: true,
      wake: false,
    });
    await expect(h.deliverInput!({ ...input, role: 'work' })).rejects.toThrow('different role');
    answerDshModel(
      requests[0]!.request,
      requests[0]!.response,
      'Original work ended without another request.',
    );
    expect((await h.completion).status).toBe('completed');
    expect(requests).toHaveLength(1);
    expect(
      h.inputReceipts!()
        .filter((r) => r.inputId === input.id)
        .map((r) => r.stage),
    ).toEqual(['queued']);
    const resumed = f.track(await f.harness.start({ ...start(f.cwd, 'run-two'), sessionRef: h.sessionRef }));
    await waitForDshEvidence(
      async () => (requests.length === 2 ? true : undefined),
      'independently resumed request',
    );
    expect(JSON.stringify(requests[1]!.request.body)).toContain(input.text);
    answerDshModel(requests[1]!.request, requests[1]!.response, 'New work now used the stored context.');
    expect((await resumed.completion).status).toBe('completed');
    expect(
      resumed.inputReceipts!()
        .filter((r) => r.inputId === input.id)
        .map((r) => r.stage),
    ).toEqual(['queued', 'read', 'covered']);
    expect(f.provider.failures).toEqual([]);
  }, 40000);

  it('does not wake idle reference context and starts only for an explicit central wake', async () => {
    const f = await fixture((request, response) => answerDshModel(request, response, 'Native work is done.'));
    const entered = gate();
    let waits = 0;
    const reference = { id: 'startup-ref', role: 'reference', text: 'DSH_STARTUP_REFERENCE_1947' } as const;
    const h = f.track(
      await f.harness.start({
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
      }),
    );
    await entered.promise;
    expect(f.provider.requests).toHaveLength(1);
    expectWorkerStartRequest(f.provider.requests[0]!.body.messages, start(f.cwd).taskId, reference);
    expect(h.inputReceipts!().find((r) => r.inputId === 'startup-ref')?.delivery?.appliedTiming).toBe(
      'start',
    );
    await h.deliverInput!({ id: 'idle-ref', role: 'reference', text: 'DSH_IDLE_REFERENCE_2741' });
    await h.deliverInput!({
      id: 'idle-no-wake',
      role: 'reference',
      text: 'DSH_NO_WAKE_1953',
      deliveryIntent: { timing: 'followup', wake: false, reason: 'No renewed work requested' },
    });
    expect(f.provider.requests).toHaveLength(1);
    expect(h.inputReceipts!().some((r) => r.inputId === 'idle-ref' && r.stage === 'read')).toBe(false);
    await h.deliverInput!({
      id: 'wake-ref',
      role: 'reference',
      text: 'DSH_EXPLICIT_WAKE_4381',
      deliveryIntent: { timing: 'followup', wake: true, reason: 'Central requests renewed understanding' },
    });
    expect((await h.completion).status).toBe('completed');
    expect(f.provider.requests).toHaveLength(2);
    for (const text of ['DSH_IDLE_REFERENCE_2741', 'DSH_NO_WAKE_1953', 'DSH_EXPLICIT_WAKE_4381'])
      expect(JSON.stringify(f.provider.requests[1]!.body)).toContain(text);
    expect(h.inputReceipts!().find((r) => r.inputId === 'wake-ref')?.delivery).toEqual({
      requestedTiming: 'followup',
      appliedTiming: 'start',
      busy: false,
      wake: true,
    });
    await expect(h.deliverInput!({ id: 'after-end', text: 'Too late' })).rejects.toMatchObject({
      code: 'INPUT_DELIVERY_SETTLED',
    });
  }, 40000);
});
