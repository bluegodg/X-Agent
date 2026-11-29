import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import {
  CodexAppHarness,
  codexOneTimeApproval,
  resolveCodexAppBinary,
} from '../../src/adapters/harness/codex-app.js';
import { mergeInputReceipts } from '../../src/kernel/execution/work.js';
import { CodexTransport, object } from '../../src/adapters/harness/codex-app-rpc.js';
import { workerActivity } from '../../src/runtime/adapters/execution/worker-activity.js';
import type { AssignmentExecutionSpec } from '../../src/kernel/execution/contracts.js';
import type { NativeInputReceipt, NativeUiRequest, WorkerEvent, WorkerSessionStatus, WorkerStart } from '../../src/adapters/harness/types.js';

// The real app-server speaks Responses to a deterministic local provider. No login or network provider is needed.
const binary = await resolveCodexAppBinary().catch(() => undefined);
it('Codex approves only the displayed command or item-scoped file patch', () => {
  const command = 'item/commandExecution/requestApproval',
    file = 'item/fileChange/requestApproval';
  const plain = { itemId: 'item', command: 'echo hello', cwd: '/task', reason: 'Print a greeting' };
  expect(codexOneTimeApproval(command, plain)?.detail).toContain('echo hello\n/task');
  for (const scope of [
    { networkApprovalContext: { protocol: 'https', host: 'other.test' } },
    { additionalPermissions: { network: { enabled: true } } },
  ]) {
    const action = codexOneTimeApproval(command, { ...plain, ...scope });
    expect(action?.input).toMatchObject(scope);
    expect(action?.detail).toContain(JSON.stringify(Object.values(scope)[0]));
  }
  for (const extra of [
    { networkApprovalContext: { protocol: 'https' } },
    { additionalPermissions: {} },
    { grantRoot: '/workspace' },
    { availableDecisions: ['cancel'] },
    { command: null },
  ])
    expect(codexOneTimeApproval(command, { ...plain, ...extra })).toBeUndefined();
  const changes = [
    { path: '/task/a.txt', kind: { type: 'update', move_path: '/task/b.txt' }, diff: '-old\n+new' },
  ];
  expect(codexOneTimeApproval(file, { itemId: 'edit' }, changes)?.detail).toContain('/task/b.txt');
  expect(codexOneTimeApproval(file, { itemId: 'edit', grantRoot: '/task' }, changes)).toBeUndefined();
  expect(codexOneTimeApproval(file, { itemId: 'edit', reason: 'Change one file' })).toBeUndefined();
});
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
it('Codex exposes only trusted system paths for Linux sandbox helper discovery', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'x-agent-codex-shell-policy-'));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  const call = vi.fn().mockRejectedValue(new Error('captured thread start'));
  const connect = vi.spyOn(CodexTransport, 'connect').mockResolvedValue(
    Object.assign(Object.create(CodexTransport.prototype), { call, close: async () => {} }),
  );
  const nativePlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    const harness = new CodexAppHarness({ dataDir: cwd });
    for (const platform of ['linux', 'win32', 'darwin']) {
      Object.defineProperty(process, 'platform', { ...nativePlatform, value: platform });
      await expect(harness.start({ taskId: 'task', assignmentId: 'first', cwd, prompt: '' }))
        .rejects.toThrow('captured thread start');
      const [method, params] = call.mock.lastCall!;
      expect(method).toBe('thread/start');
      expect(params).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'on-request', approvalsReviewer: 'user' });
      const { config } = params;
      expect(config['shell_environment_policy.inherit']).toBe('none');
      expect(config['shell_environment_policy.set.PATH']).toBe(platform === 'linux' ? '/usr/bin:/bin' : undefined);
    }
  } finally {
    Object.defineProperty(process, 'platform', nativePlatform);
    connect.mockRestore();
  }
});

it('Codex carries Worker permission defaults across nodes and honors each explicit preset override', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'x-agent-codex-permissions-'));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  const call = vi.fn().mockRejectedValue(new Error('captured thread start'));
  const connect = vi.spyOn(CodexTransport, 'connect').mockResolvedValue(
    Object.assign(Object.create(CodexTransport.prototype), { call, close: async () => {} }),
  );
  const harness = new CodexAppHarness({ dataDir: cwd });
  const settingsCases: Array<[WorkerStart['settings'], Record<string, string>]> = [
    [undefined, { sandbox: 'danger-full-access', approvalPolicy: 'on-request' }],
    [{ codexApprovalPolicy: 'never' }, { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
    [{ codexSandbox: 'read-only' }, { sandbox: 'read-only', approvalPolicy: 'on-request' }],
    [{ codexSandbox: 'workspace-write', codexApprovalPolicy: 'on-request' }, { sandbox: 'workspace-write', approvalPolicy: 'on-request' }],
  ];
  try {
    for (const [settings, expected] of settingsCases) {
      for (const writeResources of [[], ['artifacts']]) {
        await expect(harness.start({
          taskId: 'task', assignmentId: 'first', cwd, prompt: '', settings,
          startContext: { taskId: 'task', title: 'Opening', authorization: {
            readResources: ['input'], writeResources, externalPeers: [], httpOrigins: [],
            allowMemory: false, allowLearning: false, allowDelegation: false,
          } },
        })).rejects.toThrow('captured thread start');
        const [, params] = call.mock.lastCall!;
        expect(Object.fromEntries(Object.entries(params).filter(([key]) =>
          ['sandbox', 'approvalPolicy', 'approvalsReviewer'].includes(key)))).toEqual({ ...expected, approvalsReviewer: 'user' });
      }
    }
  } finally {
    connect.mockRestore();
  }
});

function emitTurn(response: ServerResponse, output: Record<string, unknown>, index: number) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const id = 'resp_' + index;
  const send = (event: string, body: Record<string, unknown>) =>
    response.write('event: ' + event + '\ndata: ' + JSON.stringify({ type: event, ...body }) + '\n\n');
  send('response.created', { response: { id, status: 'in_progress', output: [] } });
  send('response.output_item.added', { output_index: 0, item: output });
  send('response.output_item.done', { output_index: 0, item: output });
  send('response.completed', { response: { id, status: 'completed', output: [output], usage: {
    input_tokens: 1450, input_tokens_details: { cached_tokens: 0 },
    output_tokens: 50, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1500,
  } } });
  response.end();
}

it('answers a Codex permission request for this turn only and grants exactly the reviewed scope', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'x-agent-codex-approval-'));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  const threadId = '26daed3e-817a-4a1c-930e-80c0beb3eda8';
  const turnId = 'turn-one';
  const rpc: CodexTransport = Object.assign(Object.create(CodexTransport.prototype), {
    call: async (method: string) => method === 'thread/start' ? { thread: { id: threadId } } : { turn: { id: turnId } },
    close: async () => {},
  });
  const connect = vi.spyOn(CodexTransport, 'connect').mockResolvedValue(rpc);
  const requestUi = vi.fn<(request: NativeUiRequest) => Promise<boolean>>().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  try {
    const handle = await new CodexAppHarness({ dataDir: cwd }).start({ taskId: 'task', assignmentId: 'new', cwd, prompt: 'Read the requested material.', requestUi });
    const fileSystem = { read: [cwd], write: null };
    const params = { threadId, turnId, itemId: 'item-1', cwd, permissions: { fileSystem, network: null } };
    const method = 'item/permissions/requestApproval';
    expect(await rpc.serverRequest(method, params, 1)).toEqual({ permissions: { fileSystem }, scope: 'turn' });
    expect(requestUi.mock.calls[0][0]).toMatchObject({ kind: 'confirm', permission: {
      tool: 'request_permissions', input: { cwd, permissions: { fileSystem }, scope: 'turn' },
    } });
    expect(await rpc.serverRequest(method, params, 2)).toEqual({ permissions: {}, scope: 'turn' });
    expect(await rpc.serverRequest(method, { ...params, permissions: { futureScope: { all: true } } }, 3)).toEqual({ permissions: {}, scope: 'turn' });
    expect(requestUi).toHaveBeenCalledTimes(2);
    await handle.dispose?.();
  } finally {
    connect.mockRestore();
  }
});

it('reports Codex native session settings, live MCP, latest context and account windows without waiting for the quota lookup', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'x-agent-codex-status-'));
  cleanups.push(() => rm(cwd, { recursive: true, force: true }));
  const threadId = '26daed3e-817a-4a1c-930e-80c0beb3eda8';
  const patches: WorkerSessionStatus[] = [];
  let finishLookup!: (result: Record<string, unknown>) => void;
  const rpc: CodexTransport = Object.assign(Object.create(CodexTransport.prototype), {
    call: vi.fn(async (method: string) => {
      if (method === 'thread/start') {
        rpc.notification('mcpServer/startupStatus/updated', { name: 'x_agent', status: 'starting' });
        return { thread: { id: threadId }, model: 'native-model', reasoningEffort: 'high', serviceTier: 'priority' };
      }
      if (method === 'account/rateLimits/read') return new Promise(resolve => { finishLookup = resolve; });
      return { turn: { id: 'turn-one' } };
    }),
    close: async () => {},
  });
  const connect = vi.spyOn(CodexTransport, 'connect').mockResolvedValue(rpc);
  try {
    const handle = await new CodexAppHarness({ dataDir: cwd }).start({
      taskId: 'task', assignmentId: 'first', cwd, prompt: 'hello', onSessionStatus: patch => { patches.push(patch); },
    });
    const usage = { last: { totalTokens: 1500 }, total: { totalTokens: 3400 }, modelContextWindow: 10000 };
    rpc.notification('thread/tokenUsage/updated', { threadId: 'other-thread', tokenUsage: usage });
    expect(patches.some(patch => patch.context)).toBe(false);
    rpc.notification('thread/tokenUsage/updated', { threadId, tokenUsage: usage });
    rpc.notification('mcpServer/startupStatus/updated', { name: 'x_agent', status: 'ready', error: 'hidden' });
    rpc.notification('thread/settings/updated', { threadId, threadSettings: { model: 'new-model', effort: 'low' } });
    rpc.notification('thread/settings/updated', { threadId, threadSettings: { effort: null, serviceTier: null } });
    const limits = {
      limitId: 'codex', primary: { windowDurationMins: 300, usedPercent: 25, resetsAt: 1900800000 },
      secondary: { windowDurationMins: 10080, usedPercent: 8, resetsAt: null },
    };
    rpc.notification('account/rateLimits/updated', { rateLimits: limits });
    rpc.notification('account/rateLimits/updated', { rateLimits: { ...limits, limitId: 'another-product' } });
    finishLookup({ rateLimits: { ...limits, primary: { ...limits.primary, usedPercent: 0 } } });
    await new Promise(resolve => setImmediate(resolve));
    expect(patches).toEqual([
      { model: 'native-model', reasoningEffort: 'high', serviceTier: 'priority' },
      { mcpServers: [{ name: 'x_agent', status: 'starting' }] },
      { context: { usedTokens: 1500, windowTokens: 10000, basis: 'last_request' } },
      { mcpServers: [{ name: 'x_agent', status: 'ready' }] },
      { model: 'new-model', reasoningEffort: 'low' },
      { reasoningEffort: 'unset', serviceTier: 'unset' },
      { rateLimits: { scope: 'account', limitId: 'codex', windows: [
        { windowMinutes: 300, usedPercent: 25, resetsAt: new Date(1900800000000).toISOString() },
        { windowMinutes: 10080, usedPercent: 8 },
      ] } },
    ]);
    expect(vi.mocked(rpc.call).mock.calls.filter(([name]) => name === 'account/rateLimits/read')).toHaveLength(1);
    await handle.dispose?.();
  } finally {
    connect.mockRestore();
  }
});

async function fixture(
  reply: (body: Record<string, any>, index: number) => Promise<Record<string, unknown>>,
  deviceConfig: string[] = [],
) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-codex-app-'));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 }));
  const home = join(root, 'home'),
    cwd = join(root, 'work');
  await Promise.all([mkdir(home), mkdir(cwd)]);
  const observed: Record<string, any>[] = [];
  const server = createServer(async (request, response) => {
    if (!request.url?.endsWith('/responses')) {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const body = JSON.parse(raw.toString());
    const index = observed.push(body);
    try {
      emitTurn(response, await reply(body, index), index);
    } catch {
      response.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((res) => server.close(() => res()));
  });
  const address = server.address();
  if (!address || typeof address !== 'object') throw Error('listen failed');
  await writeFile(
    join(home, 'config.toml'),
    [
      'model = "gpt-5.4"',
      'model_provider = "test"',
      ...deviceConfig,
      '[model_providers.test]',
      'name = "Test"',
      'wire_api = "responses"',
      'requires_openai_auth = false',
      'base_url = "http://127.0.0.1:' + address.port + '/v1"',
      'supports_websockets = false',
      'request_max_retries = 0',
      'stream_max_retries = 0',
    ].join('\n'),
  );
  const harness = new CodexAppHarness({ binary, dataDir: root, codexHome: home });
  const receipts: NativeInputReceipt[] = [];
  async function start(input: Partial<WorkerStart> = {}) {
    const handle = await harness.start({
      taskId: 'task',
      assignmentId: 'first',
      cwd,
      prompt: '',
      systemPrompt: 'Use the configured Worker reporting tool when finished.',
      initialInputs: [{ id: 'input-one', text: 'Write a short welcome.' }],
      settings: { model: 'gpt-5.4', effort: 'low' },
      onInputReceipt: (receipt) => {
        receipts.push(receipt);
      },
      ...input,
    });
    cleanups.push(async () => {
      await handle.dispose?.();
    });
    return handle;
  }
  return { start, observed, receipts, root };
}
const message = (text: string) => ({
  type: 'message',
  id: 'msg_' + text,
  role: 'assistant',
  phase: 'final_answer',
  content: [{ type: 'output_text', text, annotations: [] }],
});

it.skipIf(!binary)('reports permissions resolved by the actual Codex thread, including preset edits on resume', async () => {
  const { start } = await fixture(async () => message('done'), [
    'sandbox_mode = "read-only"',
    'approval_policy = "never"',
  ]);
  const activity: WorkerEvent[] = [];
  const onEvent = (event: WorkerEvent) => { activity.push(event); };
  const sessionStatus: WorkerSessionStatus[] = [];
  const first = await start({ onEvent, onSessionStatus: patch => { sessionStatus.push(patch); } });
  expect(await first.completion).toMatchObject({ status: 'completed' });
  expect(sessionStatus).toContainEqual(expect.objectContaining({ model: 'gpt-5.4', reasoningEffort: 'low' }));
  expect(activity.map((event, index) => workerActivity(event, index + 1))).toContainEqual(
    expect.objectContaining({ type: 'status', codexPermissions: expect.objectContaining({ sandbox: 'danger-full-access', approvalPolicy: 'on-request', approvalsReviewer: 'user' }) }),
  );

  activity.length = 0;
  const resumed = await start({
    assignmentId: 'second', sessionRef: first.sessionRef, onEvent,
    settings: { codexApprovalPolicy: 'never' },
    initialInputs: [{ id: 'input-two', text: 'Continue.' }],
  });
  expect(await resumed.completion).toMatchObject({ status: 'completed', sessionRef: first.sessionRef });
  expect(activity.find(event => event.codexPermissions)?.codexPermissions).toMatchObject({
    sandbox: 'danger-full-access', approvalPolicy: 'never',
  });
}, 60_000);

it.skipIf(!binary)('applies current Worker defaults when resuming a thread with old permission settings', async () => {
  const { start } = await fixture(async () => message('done'), [
    'sandbox_mode = "danger-full-access"',
    'approval_policy = "never"',
  ]);
  const activity: WorkerEvent[] = [];
  const onEvent = (event: WorkerEvent) => { activity.push(event); };
  const control = await start({ taskId: 'device-defaults', onEvent });
  expect(await control.completion).toMatchObject({ status: 'completed' });
  expect(activity.find(event => event.codexPermissions)?.codexPermissions).toMatchObject({
    sandbox: 'danger-full-access', approvalPolicy: 'on-request',
  });
  activity.length = 0;
  const old = await start({ onEvent, settings: { codexSandbox: 'read-only', codexApprovalPolicy: 'on-request' } });
  expect(await old.completion).toMatchObject({ status: 'completed' });
  expect(activity.find(event => event.codexPermissions)?.codexPermissions).toMatchObject({
    sandbox: 'read-only', approvalPolicy: 'on-request',
  });
  activity.length = 0;
  const resumed = await start({
    assignmentId: 'new', sessionRef: old.sessionRef, onEvent,
    initialInputs: [{ id: 'input-two', text: 'Continue.' }],
  });
  expect(await resumed.completion).toMatchObject({ status: 'completed', sessionRef: old.sessionRef });
  expect(activity.find(event => event.codexPermissions)?.codexPermissions).toMatchObject({
    sandbox: 'danger-full-access', approvalPolicy: 'on-request',
  });
}, 60_000);

it.skipIf(!binary)(
  'Codex forwards a native user question to the Host and returns the selected answer to the turn',
  async () => {
    const { start, observed } = await fixture(async (_body, index) =>
      index === 1
        ? {
            type: 'function_call',
            id: 'fc_question',
            call_id: 'ask',
            name: 'request_user_input',
            arguments: JSON.stringify({
              questions: [
                {
                  id: 'lang',
                  header: 'Language',
                  question: 'Which language should I use?',
                  options: [
                    { label: 'Chinese', description: 'Use Chinese' },
                    { label: 'English', description: 'Use English' },
                  ],
                },
              ],
            }),
          }
        : message('answered'),
    );
    const questions: string[] = [];
    let observedQuestion!: () => void;
    const entered = new Promise<void>((resolve) => { observedQuestion = resolve; });
    let approveAnswer!: (answer: string) => void;
    const ownerAnswer = new Promise<string>((resolve) => { approveAnswer = resolve; });
    const handle = await start({
      requestUi: async (request) => {
        questions.push(request.title);
        observedQuestion();
        return ownerAnswer;
      },
    });
    await entered;
    expect(observed).toHaveLength(1);
    approveAnswer('English');
    expect(await handle.completion).toMatchObject({ status: 'completed' });
    expect(questions, JSON.stringify(observed[1]?.input?.slice(-1))).toEqual([
      'Which language should I use?',
    ]);
    expect(JSON.stringify(observed[1].input.at(-1))).toContain('English');
  },
  60_000,
);

it.skipIf(!binary)(
  'Codex keeps a running-turn followup out of the first native request and consumes it in the next turn',
  async () => {
    let entered!: () => void, release!: () => void;
    const pending = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { start, observed, receipts } = await fixture(async (_body, index) => {
      if (index === 1) {
        entered();
        await gate;
      }
      return message('turn-' + index);
    });
    const handle = await start();
    try {
      await pending;
      const receipt = await handle.deliverInput!({
        id: 'second',
        text: 'Translate the welcome into English.',
      });
      expect(receipt.stage).toBe('queued');
      expect(receipts.some((item) => item.inputId === 'second' && item.stage === 'read')).toBe(false);
      release();
      expect(await handle.completion).toMatchObject({ status: 'completed', text: 'turn-2' });
      expect(JSON.stringify(observed[0].input)).not.toContain('Translate the welcome');
      expect(JSON.stringify(observed[1].input)).toContain('Translate the welcome');
      const covered = receipts.filter((item) => item.stage === 'covered');
      expect(new Set(covered.map((item) => item.coveredByEntryId)).size).toBe(2);
    } finally {
      release();
    }
  },
  60_000,
);

it.skipIf(!binary)(
  'Codex uses native settings, consumes the Worker MCP call and resumes the bound thread',
  async () => {
    const reportCalls: unknown[] = [];
    const activity: WorkerEvent[] = [];
    const sessionStatus: WorkerSessionStatus[] = [];
    const { start, observed, receipts } = await fixture(async (body, index) => {
      if (index === 1) {
        const server = body.tools.find((tool: { name?: string }) => tool.name?.startsWith('mcp__x_agent'));
        return {
          type: 'function_call',
          id: 'fc_one',
          name: 'report',
          namespace: server?.name,
          arguments: JSON.stringify({ state: 'ready', text: 'welcome' }),
          call_id: 'call_one',
        };
      }
      return message(index === 2 ? 'Finished naturally after the ready report.' : 'continued');
    });
    const handle = await start({
      onEvent: event => { activity.push(event); },
      onSessionStatus: patch => { sessionStatus.push(patch); },
      tools: [
        {
          name: 'report',
          description: 'Record the Worker result.',
          schema: {
            type: 'object',
            properties: { state: { type: 'string' }, text: { type: 'string' } },
            required: ['state', 'text'],
          },
          execute: async (args) => {
            reportCalls.push(args);
            return { recorded: true };
          },
        },
      ],
    });
    const first = await handle.completion;
    expect(sessionStatus).toContainEqual({ mcpServers: [{ name: 'x_agent', status: 'ready' }] });
    expect(sessionStatus).toContainEqual(expect.objectContaining({ context: expect.objectContaining({ usedTokens: 1500 }) }));
    const reportStart = activity.find(event => event.type === 'tool_start' && event.toolName?.includes('report'));
    expect(reportStart?.toolCallId).toBeTruthy();
    const reportEnd = activity.find(event => event.type === 'tool_end' && event.toolCallId === reportStart!.toolCallId);
    expect(reportEnd && workerActivity(reportEnd, 1).text).toBe('{"recorded":true}');
    expect(activity).toContainEqual(expect.objectContaining({ type: 'reply', phase: 'final_answer', text: first.text }));
    expect(first).toMatchObject({ status: 'completed', text: 'Finished naturally after the ready report.' });
    const registry = observed[0]?.tools?.map(
      (tool: { name?: string; type: string; tools?: Array<{ name: string }> }) => [
        tool.name ?? tool.type,
        tool.tools?.map((child) => child.name),
      ],
    );
    expect(reportCalls, JSON.stringify([registry, observed[1]?.input?.slice(-1)])).toEqual([
      { state: 'ready', text: 'welcome' },
    ]);
    expect(observed[0]).toMatchObject({ model: 'gpt-5.4', reasoning: { effort: 'low' } });
    expect(JSON.stringify(observed[0])).toContain('Write a short welcome.');
    expect(receipts.map((receipt) => receipt.stage)).toEqual(['queued', 'read', 'covered']);
    const placement = { nodeId: 'host', harness: 'codex' };
    const session = {
      kind: 'native' as const,
      ...placement,
      opaqueRef: handle.sessionRef,
      contextGeneration: 1,
    };
    const spec: AssignmentExecutionSpec = {
      assignmentId: 'first',
      taskId: 'task',
      workerId: 'worker',
      epoch: 1,
      placement,
      modelProfileId: 'default',
      inputs: [],
      criteria: [],
      memory: [],
      authorization: {
        readResources: [],
        writeResources: [],
        externalPeers: [],
        httpOrigins: [],
        allowMemory: false,
        allowLearning: false,
        allowDelegation: false,
      },
    };
    const committed = mergeInputReceipts(
      {
        taskId: spec.taskId,
        workerId: spec.workerId,
        epoch: spec.epoch,
        placement,
        id: spec.assignmentId,
        spec,
        session,
        state: 'running',
        seenEventIds: [],
        startedAt: receipts[0].at,
        updatedAt: receipts[2].at,
      },
      receipts.map((fact) => ({ ...fact, epoch: 1, session })),
    );
    expect(committed.values).toMatchObject([
      {
        stage: 'covered',
        inputId: 'input-one',
        nativeMessageId: 'input-one',
        nativeEntryId: expect.any(String),
        coveredByEntryId: expect.any(String),
      },
    ]);
    const resumed = await start({
      assignmentId: 'second',
      sessionRef: handle.sessionRef,
      initialInputs: [{ id: 'input-two', text: 'Revise it.' }],
    });
    expect(await resumed.completion).toMatchObject({
      status: 'completed',
      text: 'continued',
      sessionRef: handle.sessionRef,
    });
    expect(JSON.stringify(observed.at(-1)?.input)).toContain('Write a short welcome.');
    expect(new Set(resumed.inputReceipts!().map(({ inputId }) => inputId))).toEqual(new Set(['input-two']));
    await expect(start({ taskId: 'another-task', sessionRef: handle.sessionRef })).rejects.toMatchObject({
      code: 'SESSION_UNAVAILABLE',
    });
  },
  65_000,
);

it.skipIf(!binary)(
  'Codex reconciles uncertain inputs in their original assignment and sends only missing inputs with new materials',
  async () => {
    const { start, observed } = await fixture(async (_body, index) => message('answer-' + index));
    const first = await start();
    await first.completion;
    const previousDelivery = { assignmentId: 'first', delivery: first.inputReceipts!()[0].delivery };
    const resumed = await start({
      assignmentId: 'second',
      sessionRef: first.sessionRef,
      initialInputs: [
        { id: 'input-one', text: 'Write a short welcome.', role: 'reference', previousDelivery },
        { id: 'missing', text: 'Translate it.', previousDelivery },
      ],
      startContext: {
        taskId: 'task',
        title: 'Welcome',
        criteria: ['Use the newly supplied venue.'],
        authorization: {
          readResources: [],
          writeResources: [],
          httpOrigins: [],
          externalPeers: [],
          allowMemory: false,
          allowLearning: false,
          allowDelegation: false,
        },
      },
    });
    expect(await resumed.completion).toMatchObject({ status: 'completed', sessionRef: first.sessionRef });
    const userInputs = observed[1].input
      .filter((item: { role?: string }) => item.role === 'user')
      .flatMap((item: { content: { text: string }[] }) => item.content)
      .map((part: { text: string }) => part.text)
      .filter((text: string) => text.startsWith('{"') && text.includes('"inputId"'))
      .map((text: string) => JSON.parse(text));
    expect(userInputs).toEqual([
      { inputId: 'input-one', text: 'Write a short welcome.' },
      { inputId: 'missing', text: 'Translate it.', criteria: ['Use the newly supplied venue.'] },
    ]);
    const receipts = resumed.inputReceipts!();
    const withoutTimestamp = ({ at: _at, ...fact }: NativeInputReceipt) => fact;
    expect(receipts.filter((item) => item.inputId === 'input-one').map(withoutTimestamp)).toEqual(
      first.inputReceipts!()
        .filter((item) => item.stage !== 'queued')
        .map(withoutTimestamp),
    );
    expect(
      receipts.filter((item) => item.assignmentId === 'second').map(({ inputId, stage }) => [inputId, stage]),
    ).toEqual([
      ['missing', 'queued'],
      ['missing', 'read'],
      ['missing', 'covered'],
    ]);

    await expect(
      start({
        assignmentId: 'third',
        sessionRef: first.sessionRef,
        initialInputs: [{ id: 'input-one', text: 'Different source text.', previousDelivery }],
      }),
    ).rejects.toThrow('Conflicting Codex input in native history');
    const call = CodexTransport.prototype.call;
    const incomplete = vi.spyOn(CodexTransport.prototype, 'call').mockImplementation(async function (
      this: CodexTransport,
      method,
      params,
      timeout,
    ) {
      const response = await call.call(this, method, params, timeout);
      if (method === 'thread/resume')
        object(response.thread).turns = [{ id: 'old-turn', itemsView: 'notLoaded', items: [] }];
      return response;
    });
    try {
      await expect(
        start({
          assignmentId: 'fourth',
          sessionRef: first.sessionRef,
          initialInputs: [{ id: 'input-one', text: 'Write a short welcome.', previousDelivery }],
        }),
      ).rejects.toThrow('earlier input delivery remains unresolved');
    } finally {
      incomplete.mockRestore();
    }
    expect(observed).toHaveLength(2);
  },
  65_000,
);

it.skipIf(!binary)(
  'Codex accepts steer only for the live turn; independent followup stays queued and interrupt settles',
  async () => {
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { start, receipts } = await fixture(async () => {
      enter();
      await gate;
      return message('answer');
    });
    try {
      const handle = await start();
      await entered;
      const steering = await handle.deliverInput!({
        id: 'change',
        text: 'Use Chinese.',
        deliveryIntent: { timing: 'steer', wake: true, reason: 'Correct current work' },
      });
      expect(steering.stage).toBe('queued');
      const deferred = await handle.deliverInput!({
        id: 'after',
        text: 'Now translate it.',
        nextAssignment: true,
      });
      expect(deferred).toMatchObject({ stage: 'queued', delivery: { deferredToNextAssignment: true } });
      await handle.stop();
      expect((await handle.completion).status).toBe('stopped');
      expect(receipts.some((receipt) => receipt.inputId === 'after' && receipt.stage === 'read')).toBe(false);
    } finally {
      release();
    }
  },
  60_000,
);
