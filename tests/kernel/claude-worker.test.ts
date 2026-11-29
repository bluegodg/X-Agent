import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClaudeInputs } from '../../src/adapters/harness/claude-inputs.js';
import { assertClaudeWorkerMcp, ClaudeCodeHarness } from '../../src/adapters/harness/claude.js';
import { claudeEnvironment, resolveClaudeBinary } from '../../src/adapters/harness/claude-binary.js';
import { claudeHooks, claudePermissions } from '../../src/adapters/harness/claude-ui.js';
import type { NativeUiRequest, WorkerEvent, WorkerSessionStatus, WorkerStart } from '../../src/adapters/harness/types.js';
import { observeClaudeStatus } from '../../src/adapters/harness/claude-status.js';
import type { CanUseTool, HookCallback } from '@anthropic-ai/claude-agent-sdk';
import { answerDshMessages, createDshProviderFixture } from '../helpers/dsh-provider-fixture.js';

const roots: string[] = [];
const journals: ClaudeInputs[] = [];
const installedClaude = await resolveClaudeBinary('sdk').catch(() => undefined);
afterEach(async () => {
  journals.splice(0).forEach((journal) => journal.close());
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function setup() {
  const path = await mkdtemp(join(tmpdir(), 'x-agent-claude-'));
  roots.push(path);
  const store = join(path, 'journal.sqlite');
  const session = randomUUID();
  const start: WorkerStart = { taskId: randomUUID(), assignmentId: randomUUID(), prompt: '' };
  const open = (worker = start) => {
    const journal = new ClaudeInputs(store, session, worker);
    journals.push(journal);
    return journal;
  };
  return { start, open };
}
const options = (toolUseID: string): Parameters<CanUseTool>[2] => ({
  toolUseID,
  requestId: randomUUID(),
  signal: new AbortController().signal,
});

describe('Claude native Session adapter facts', () => {
  it.skipIf(!installedClaude)('routes a real Claude permission prompt and streams one matching final reply', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x-agent-claude-activity-'));
    roots.push(root);
    const cwd = join(root, 'work');
    const config = join(root, 'config');
    await Promise.all([mkdir(cwd), mkdir(config)]);
    await writeFile(join(config, 'settings.json'), JSON.stringify({ permissions: { ask: ['Write'] } }));
    const visible = 'A locally verified Claude reply.';
    const outputPath = join(root, 'permission-test.txt');
    const requests: NativeUiRequest[] = [];
    const snapshots: WorkerSessionStatus[] = [];
    const provider = await createDshProviderFixture((request, response) => {
      if (/\/messages(?:\?|$)/.test(request.path)) {
        const hasResult = request.body.messages.some((message: { content?: Array<{ type: string }> | string }) =>
          Array.isArray(message.content) && message.content.some(block => block.type === 'tool_result'),
        );
        answerDshMessages(request, response, hasResult ? visible : { name: 'Write', arguments: { file_path: outputPath, content: visible } });
      }
      else if (request.path.includes('count_tokens')) response.end('{"input_tokens":8}');
      else response.writeHead(404).end();
    });
    const events: WorkerEvent[] = [];
    try {
      vi.stubEnv('CLAUDE_CONFIG_DIR', config);
      vi.stubEnv('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', '1');
      vi.stubEnv('ANTHROPIC_BASE_URL', new URL(provider.baseURL).origin);
      vi.stubEnv('ANTHROPIC_API_KEY', 'local-fixture-anthropic-key');
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
      const harness = new ClaudeCodeHarness({ dataDir: root, binary: installedClaude!.path });
      const handle = await harness.start({
        cwd, taskId: randomUUID(), assignmentId: randomUUID(),
        prompt: '', initialInputs: [{ id: randomUUID(), text: 'Save a greeting to the supplied file and send the greeting.' }],
        settings: { model: 'claude-sonnet-4-6' },
        onEvent(event) { events.push(event); },
        onSessionStatus(status) {
          snapshots.push(status);
          throw new Error('Observation sink offline');
        },
        requestUi: async request => { requests.push(request); return true; },
      });
      const timeout = setTimeout(() => void handle.stop(), 35_000);
      try {
        expect(await handle.completion).toMatchObject({ status: 'completed', text: visible });
      } finally {
        clearTimeout(timeout);
      }
      const stream = events.filter((event) => event.type === 'text');
      const finals = events.filter((event) => event.type === 'reply' && event.phase === 'final_answer');
      expect(stream.map((event) => event.text).join('')).toBe(visible);
      expect(events).toContainEqual(expect.objectContaining({ nativeType: 'claude_permissions', text: 'Claude 会话实际权限模式 · default' }));
      expect(requests).toHaveLength(1);
      expect(snapshots).toContainEqual(expect.objectContaining({
        model: 'claude-sonnet-4-6',
        mcpServers: expect.arrayContaining([{ name: 'x_agent', status: 'connected' }]),
      }));
      expect(snapshots).toContainEqual(expect.objectContaining({
        context: expect.objectContaining({ usedTokens: expect.any(Number), windowTokens: expect.any(Number), basis: 'last_request' }),
      }));
      expect(requests[0]).toMatchObject({ kind: 'confirm', permission: { tool: 'Write', input: { file_path: outputPath } } });
      expect(await readFile(outputPath, 'utf8')).toBe(visible);
      expect(finals).toHaveLength(1);
      expect(finals[0]).toMatchObject({ text: visible, nativeMessageId: stream[0].nativeMessageId });
    } finally {
      vi.unstubAllEnvs();
      await provider.close();
    }
  }, 60_000);
  it('keeps distinct account windows and preserves a missing fraction as unknown', () => {
    const observe = observeClaudeStatus();
    const frame = { type: 'rate_limit_event', uuid: randomUUID(), session_id: randomUUID() } as const;
    observe({ ...frame, rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.9 } } as const);
    const status = observe({ ...frame, rate_limit_info: { status: 'allowed', rateLimitType: 'seven_day' } } as const);
    expect(status?.rateLimits).toMatchObject({ scope: 'account', windows: [
      { windowMinutes: 300, usedPercent: 90 }, { windowMinutes: 10080, usedPercent: undefined },
    ] });
  });
  it('shares native provider settings with discovery while keeping Host and unrelated provider credentials out', () => {
    vi.stubEnv('ANTHROPIC_DEFAULT_SONNET_MODEL', 'test-device-model');
    vi.stubEnv('X_AGENT_TOKEN', 'test-host-secret');
    vi.stubEnv('DEEPSEEK_API_KEY', 'test-unrelated-secret');
    vi.stubEnv('CLAUDE_CODE_SDK_URL', 'test-parent-transport');
    try {
      const env = claudeEnvironment();
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('test-device-model');
      for (const name of ['X_AGENT_TOKEN', 'DEEPSEEK_API_KEY', 'CLAUDE_CODE_SDK_URL'])
        expect(env).not.toHaveProperty(name);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('pins the managed MCP name to this assignment while allowing independent native MCP services', () => {
    const url = 'http://127.0.0.1:34567/mcp';
    const managed = {
      name: 'x_agent',
      status: 'connected' as const,
      config: { type: 'http' as const, url },
      serverInfo: { name: 'x-agent-worker', version: '1' },
    };
    const independent = {
      ...managed,
      name: 'native_profile',
      config: { type: 'http' as const, url: 'http://127.0.0.1:45678/mcp' },
    };
    expect(assertClaudeWorkerMcp([independent, managed], url)).toBe('connected');
    expect(() => assertClaudeWorkerMcp([{ ...independent, name: 'x_agent' }, managed], url)).toThrow(
      'reserved',
    );
    expect(() => assertClaudeWorkerMcp([{ ...independent, name: 'x_agent' }], url)).toThrow('reserved');
    expect(() =>
      assertClaudeWorkerMcp([{ ...managed, serverInfo: { name: 'other', version: '1' } }], url),
    ).toThrow('unavailable');
  });
  it('proves read against both native UUID and exact content; a clean native completion covers only read inputs', async () => {
    const { open } = await setup();
    const journal = open();
    const work = { id: 'request', text: '写一段欢迎词。' };
    const additional = { id: 'extra', text: '加上英文版。' };
    const first = (await journal.reserve([work], true))!;
    const next = (await journal.reserve([additional], false))!;
    expect(JSON.parse(first.content[0])).toEqual({ inputId: 'request', text: work.text });
    expect(await journal.reserve([work], false)).toBeUndefined();
    await expect(journal.reserve([{ ...work, text: 'different' }], false)).rejects.toThrow('Conflicting');
    await journal.read(randomUUID(), first.content);
    await journal.read(first.id, ['different native text']);
    await journal.cover(first.id, 'assistant-not-proof');
    expect(journal.receipts().map((entry) => entry.stage)).toEqual(['queued', 'queued']);
    await journal.read(first.id, first.content);
    await journal.cover(first.id, 'native-assistant');
    await journal.cover(first.id, 'duplicate-completion');
    expect(
      journal
        .receipts()
        .filter((entry) => entry.inputId === work.id)
        .map((entry) => entry.stage),
    ).toEqual(['queued', 'read', 'covered']);
    expect(
      journal
        .receipts()
        .filter((entry) => entry.inputId === additional.id)
        .map((entry) => entry.stage),
    ).toEqual(['queued']);
    expect(next.id).not.toBe(first.id);
  });

  it('does not replay an unconfirmed previous assignment on the same native session', async () => {
    const { start, open } = await setup();
    const original = open();
    const work = { id: 'original', text: 'read the log' };
    const sent = (await original.reserve([work], true))!;
    original.dispatch(sent.id);
    const recovered = open({ ...start, assignmentId: randomUUID() });
    await expect(recovered.reserve([work], true)).rejects.toThrow('without confirmed consumption');
    await original.read(sent.id, sent.content);
    expect(await recovered.reserve([work], true)).toBeUndefined();
    const next = await recovered.reserve([{ id: 'next', text: 'continue' }], true);
    expect(next?.id).not.toBe(sent.id);
  });

  it('a followup that was still solely in the adapter queue can move to the next assignment exactly once', async () => {
    const { start, open } = await setup();
    const original = open();
    const work = { id: 'later', text: '补一个英文版本' };
    const waiting = (await original.reserve([work], false))!;
    const recovered = open({ ...start, assignmentId: randomUUID() });
    const resumed = (await recovered.reserve([work], true))!;
    expect(resumed.id).not.toBe(waiting.id);
    expect(() => original.dispatch(waiting.id)).toThrow('changed assignment');
    recovered.dispatch(resumed.id);
    expect(() => recovered.dispatch(resumed.id)).toThrow('already dispatched');
  });

  it('reconciles an uncertain Claude input from the original native user frame, even if its journal row was lost', async () => {
    const { start, open } = await setup();
    const journal = open();
    const input = { id: 'old', text: 'An original request.', previousDelivery: { assignmentId: 'previous' } };
    const fresh = { id: 'new', text: 'Add a date.' };
    const frameId = randomUUID();
    const lookup = vi.fn(async () => [
      { id: frameId, text: [JSON.stringify({ inputId: 'old', text: input.text })] },
    ]);
    expect(await journal.reconcile([input, fresh], lookup)).toEqual([fresh]);
    expect(journal.receipts()).toMatchObject([
      {
        inputId: 'old',
        assignmentId: 'previous',
        stage: 'read',
        nativeEntryId: frameId,
        nativeMessageId: frameId,
        evidence: 'native_history',
      },
    ]);
    expect((await journal.reserve([fresh], true))?.content).toEqual([
      JSON.stringify({ inputId: 'new', text: fresh.text }),
    ]);
    const next = open({ ...start, assignmentId: 'third' });
    await expect(next.reconcile([input], async () => [])).rejects.toThrow('remains unresolved');
    await expect(next.reconcile([{ ...input, text: 'Different.' }], lookup)).rejects.toThrow('Conflicting');
    expect(await next.reconcile([fresh], lookup)).toEqual([fresh]);
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('keeps every question and its answer, including free-text answers to multiple-choice questions', async () => {
    const { start } = await setup();
    const requests: NativeUiRequest[] = [];
    const worker = {
      ...start,
      requestUi: async (request: NativeUiRequest) => {
        requests.push(request);
        return requests.length === 1 ? '自行车' : '电车, 公交';
      },
    };
    const canUse = claudePermissions(worker);
    const questions = [
      {
        question: '首选是什么？',
        header: '首选',
        options: [{ label: '自行车', description: '骑行' }],
        multiSelect: false,
      },
      { question: '备选是什么？', options: [{ label: '电车' }, { label: '公交' }], multiSelect: true },
    ];
    const result = await canUse('AskUserQuestion', { questions }, options('native-call'));
    expect(result).toEqual({
      behavior: 'allow',
      updatedInput: { questions, answers: { '首选是什么？': '自行车', '备选是什么？': '电车, 公交' } },
    });
    expect(requests.map((entry) => entry.id)).toEqual(['native-call:question:0', 'native-call:question:1']);
    expect(requests.every((entry) => !entry.permission)).toBe(true);
    expect(requests[0].message).toContain('骑行');
    expect(requests[1].message).toContain('多项');
  });

  it('keeps two identical live AskUserQuestion calls independent even when answered in reverse order', async () => {
    const { start } = await setup();
    const pending = new Map<string, (answer: string) => void>();
    const ask = claudePermissions({
      ...start,
      requestUi: request => new Promise(resolve => pending.set(request.id, resolve)),
    });
    const input = { questions: [{ question: '大写还是小写？' }] };
    const first = ask('AskUserQuestion', input, options('first'));
    const second = ask('AskUserQuestion', input, options('second'));
    expect([...pending.keys()]).toEqual(['first:question:0', 'second:question:0']);
    pending.get('second:question:0')!('小写');
    expect(await second).toMatchObject({ updatedInput: { answers: { '大写还是小写？': '小写' } } });
    pending.get('first:question:0')!('大写');
    expect(await first).toMatchObject({ updatedInput: { answers: { '大写还是小写？': '大写' } } });
  });

  it('binds each permission request to its actual native tool call, including identical calls on resume', async () => {
    const { start } = await setup();
    const request = { command: 'git status' };
    const received: NativeUiRequest[] = [];
    const pending = claudePermissions({
      ...start,
      requestUi: async (item) => {
        received.push(item);
        throw Error('owner is deciding');
      },
    });
    await expect(pending('Bash', request, options('old-tool-id'))).rejects.toThrow('deciding');
    const decided = claudePermissions({
      ...start,
      assignmentId: randomUUID(),
      requestUi: async (item) => {
        received.push(item);
        return false;
      },
    });
    expect(await decided('Bash', request, options('resumed-tool-id'))).toMatchObject({ behavior: 'deny' });
    await decided('Bash', request, options('new-operation'));
    expect(received.map((entry) => entry.id)).toEqual(['old-tool-id', 'resumed-tool-id', 'new-operation']);
    expect(received.every((entry) => entry.permission?.tool === 'Bash' && entry.permission.input.command === 'git status')).toBe(true);
    expect(
      await claudePermissions(start)('Read', { file_path: 'a.txt' }, options('id')),
    ).toMatchObject({ behavior: 'deny' });
  });

  it('runs the pre-tool authorization boundary, rejects detached bash work, and records failed native tools', async () => {
    const { start } = await setup();
    const beforeToolCall = vi.fn(async () => {
      throw Error('authorization changed');
    });
    const afterToolCall = vi.fn(async () => {});
    const onEvent = vi.fn();
    const hooks = claudeHooks({ ...start, beforeToolCall, afterToolCall, onEvent }, async () => {})!;
    const event = {
      session_id: randomUUID(),
      cwd: 'dir',
      transcript_path: 'transcript',
      tool_use_id: 'call',
      tool_name: 'Bash',
      tool_input: { command: 'git status' },
    };
    const invoke = (callback: HookCallback, event: Parameters<HookCallback>[0]) =>
      callback(event, undefined, { signal: new AbortController().signal });
    const before = hooks.PreToolUse![0].hooks[0];
    const denied = await invoke(before, { ...event, hook_event_name: 'PreToolUse' });
    expect(denied).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'authorization changed' },
    });
    await invoke(before, {
      ...event,
      hook_event_name: 'PreToolUse',
      tool_input: { ...event.tool_input, run_in_background: true },
    });
    expect(beforeToolCall).toHaveBeenCalledTimes(1);
    await invoke(hooks.PostToolUseFailure![0].hooks[0], {
      ...event,
      hook_event_name: 'PostToolUseFailure',
      error: 'native failure',
    });
    expect(afterToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ toolCallId: 'call', isError: true, content: ['native failure'] }),
    );
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({
      type: 'tool_end', toolCallId: 'call', toolName: 'Bash', isError: true, output: 'native failure',
    }));
  });
});
