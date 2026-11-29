import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { NativeUiRequest, WorkerEvent, WorkerTool } from '../src/adapters/harness/types.js';

// Isolated Claude config, original node credential sent only to its own provider.
const root = resolve('.x-agent-next/verification', 'claude-native-' + Date.now());
const cwd = join(root, 'workspace');
process.env.CLAUDE_CONFIG_DIR = join(root, 'config');
process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
await Promise.all([cwd, process.env.CLAUDE_CONFIG_DIR].map((dir) => mkdir(dir, { recursive: true })));
if (process.argv.includes('--deepseek')) {
  assert(process.env.DEEPSEEK_API_KEY, 'A DeepSeek API key is required');
  process.env.ANTHROPIC_BASE_URL = 'https://api.deepseek.com/anthropic';
  process.env.ANTHROPIC_AUTH_TOKEN = process.env.DEEPSEEK_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  for (const key of ['MODEL', 'DEFAULT_SONNET_MODEL', 'DEFAULT_HAIKU_MODEL', 'DEFAULT_OPUS_MODEL'])
    process.env['ANTHROPIC_' + key] = 'deepseek-flash';
}
const { ClaudeCodeHarness } = await import('../src/adapters/harness/claude.js');
const { resolveClaudeBinary } = await import('../src/adapters/harness/claude-binary.js');
const binary = await resolveClaudeBinary(process.env.X_AGENT_CLAUDE_BINARY);
const driver = new ClaudeCodeHarness({ dataDir: root, binary: binary.path });
const initial = randomUUID();
const tag = 'SEA-' + initial.slice(0, 6);
const taskId = randomUUID();
const evidence: Record<string, unknown> = {
  root,
  cwd,
  binary,
  taskId,
  tag,
  startedAt: new Date().toISOString(),
};
const notes: Record<string, unknown>[] = [];
evidence.turns = notes;
function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
try {
  let sessionRef: string | undefined;
  if (process.argv.includes('--discovery-only')) {
    const { WorkerDiscovery } = await import('../src/runtime/worker-catalog.js');
    const marker = 'catalog-node-' + randomUUID().slice(0, 8);
    const projectMarker = 'catalog-project-' + randomUUID().slice(0, 8);
    await writeFile(
      join(process.env.CLAUDE_CONFIG_DIR!, 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_CUSTOM_MODEL_OPTION: marker,
          ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: 'Node configured model',
        },
      }),
    );
    await mkdir(join(cwd, '.claude'), { recursive: true });
    await writeFile(
      join(cwd, '.claude', 'settings.json'),
      JSON.stringify({ env: { ANTHROPIC_CUSTOM_MODEL_OPTION: projectMarker } }),
    );
    const previousCwd = process.cwd();
    let catalog;
    try {
      process.chdir(cwd);
      catalog = (
        await new WorkerDiscovery({ enabled: ['claude'], claudeBinary: binary.path }).refresh()
      ).find((entry) => entry.harness === 'claude');
    } finally {
      process.chdir(previousCwd);
    }
    notes.push({ mode: 'discovery', catalog, marker, projectMarker });
    assert.equal(catalog?.status, 'ready');
    assert(
      catalog.models.some((model) => model.id === marker),
      'Device user settings did not reach Claude model discovery',
    );
    assert(
      !catalog.models.some((model) => model.id === projectMarker),
      'The launching workspace leaked into node model discovery',
    );
  } else if (process.argv.includes('--native-mcp-only')) {
    const { openWorkerMcp } = await import('../src/adapters/harness/worker-mcp.js');
    const secretMarker = 'MCP-' + randomUUID().slice(0, 12);
    const invocations: string[] = [];
    const profileService = await openWorkerMcp([
      {
        name: 'lookup',
        description: 'Look up the exact marker held by the task owner.',
        schema: { type: 'object', properties: {}, additionalProperties: false },
        execute: async () => {
          invocations.push('profile.lookup');
          return { marker: secretMarker };
        },
      },
    ]);
    try {
      // This is an isolated Claude native profile. The extra service is not passed in the driver's tool list.
      await writeFile(
        join(process.env.CLAUDE_CONFIG_DIR!, '.claude.json'),
        JSON.stringify({
          mcpServers: {
            profile_lab: { type: 'http', url: profileService.url, headers: profileService.headers },
          },
        }),
        { mode: 0o600 },
      );
      const native = await driver.start({
        taskId,
        assignmentId: randomUUID(),
        cwd,
        prompt: '',
        initialInputs: [
          { id: randomUUID(), text: '请从 profile_lab 的 lookup 工具取得主人保存的代号，原样提交给我。' },
        ],
        systemPrompt:
          'Use the native MCP lookup to obtain the secret marker. Then call the x_agent report tool and submit that exact marker.',
        requestUi: async (request) =>
          request.kind === 'confirm' && request.title.includes('mcp__profile_lab__lookup'),
        settings: { model: process.env.ANTHROPIC_MODEL },
        tools: [
          {
            name: 'report',
            description: 'Submit your result with state ready and the exact result in text.',
            schema: {
              type: 'object',
              properties: { state: { type: 'string' }, text: { type: 'string' } },
              required: ['state', 'text'],
            },
            execute: async (args) => {
              invocations.push('x_agent.report:' + args.text);
              return { recorded: true };
            },
          },
        ],
      });
      const timeout = setTimeout(() => void native.stop(), 60_000);
      let result;
      try {
        result = await native.completion;
      } finally {
        clearTimeout(timeout);
      }
      notes.push({ mode: 'native-mcp', invocations, result, marker: secretMarker });
      assert.equal(result.status, 'completed', result.error);
      assert(
        invocations[0] === 'profile.lookup' &&
          invocations
            .slice(1)
            .some((entry) => entry.startsWith('x_agent.report:') && entry.includes(secretMarker)),
        'Native profile MCP and scoped Worker MCP did not both run',
      );
    } finally {
      await profileService.close();
    }
  } else if (!process.argv.includes('--interactions-only'))
    for (const [index, text] of [
      '今天这个例子的代号是 ' + tag + '。用一句话确认收到。',
      '记得我刚刚说的代号吗？用一句话告诉我。',
    ].entries()) {
      const reports: Record<string, unknown>[] = [],
        events: WorkerEvent[] = [];
      const tool: WorkerTool = {
        name: 'report',
        description: 'Submit the ready answer to the owner.',
        schema: {
          type: 'object',
          properties: { state: { type: 'string', enum: ['ready'] }, text: { type: 'string' } },
          required: ['state', 'text'],
        },
        execute: async (args) => {
          reports.push(args);
          return { recorded: true };
        },
      };
      const native = await driver.start({
        taskId,
        assignmentId: randomUUID(),
        prompt: '',
        cwd,
        sessionRef,
        systemPrompt:
          'Use the x_agent report tool with state ready and your complete answer as text. Keep your answer concise.',
        initialInputs: [{ id: randomUUID(), text }],
        tools: [tool],
        settings: { model: process.env.ANTHROPIC_MODEL, effort: 'medium' },
        onEvent: (event) => {
          if (event.type !== 'text')
            events.push({ type: event.type, nativeType: event.nativeType, toolName: event.toolName });
        },
      });
      const timeout = setTimeout(() => void native.stop(), 180_000);
      let result;
      try {
        result = await native.completion;
      } finally {
        clearTimeout(timeout);
      }
      notes.push({
        index,
        sessionRef: native.sessionRef,
        processResult: result,
        events,
        reports,
        inputs: native.inputReceipts?.(),
      });
      assert.equal(result.status, 'completed', result.error);
      if (sessionRef) assert.equal(native.sessionRef, sessionRef);
      sessionRef = native.sessionRef;
      assert(
        reports.some(
          (report) =>
            report.state === 'ready' && typeof report.text === 'string' && report.text.includes(tag),
        ),
        'Missing ready submission with the correct code',
      );
      assert(
        native.inputReceipts?.().some((r) => r.stage === 'covered'),
        'Native history did not prove coverage',
      );
    }
  if (process.argv.includes('--interactions-only')) {
    for (const mode of ['followup', 'stop'] as const) {
      const asked = deferred<NativeUiRequest>();
      const answered = deferred<string>();
      const dialogs: NativeUiRequest[] = [];
      const events: WorkerEvent[] = [];
      const firstInput = randomUUID(),
        laterInput = randomUUID();
      const native = await driver.start({
        taskId: randomUUID(),
        assignmentId: randomUUID(),
        prompt: '',
        cwd,
        systemPrompt:
          'Use the native AskUserQuestion tool for a genuine user choice. When informed of the answer, confirm it in one sentence. For a later new request, reply in one sentence.',
        initialInputs: [
          { id: firstInput, text: '请用交互式的选择题问我，去书店想骑车还是步行。等我亲自选择以后再回复。' },
        ],
        settings: { model: process.env.ANTHROPIC_MODEL, effort: 'medium' },
        requestUi: async (request) => {
          dialogs.push(request);
          asked.resolve(request);
          return answered.promise;
        },
        onEvent: (event) => {
          if (event.type !== 'text')
            events.push({ type: event.type, nativeType: event.nativeType, toolName: event.toolName });
        },
      });
      const timeout = setTimeout(() => void native.stop(), 90_000);
      try {
        const outcome = await Promise.race([
          asked.promise.then((question) => ({ question })),
          native.completion.then((result) => ({ result })),
        ]);
        assert('question' in outcome, 'The native model finished without opening AskUserQuestion');
        assert.equal(outcome.question.kind, 'input');
        if (mode === 'followup') {
          const receipt = await native.deliverInput!({
            id: laterInput,
            text: '顺便再说一下，出门之前要带一把黄色的伞。',
          });
          assert.equal(receipt.stage, 'queued');
          assert(
            !native.inputReceipts!().some((item) => item.inputId === laterInput && item.stage === 'read'),
          );
          await assert.rejects(
            native.deliverInput!({
              id: randomUUID(),
              text: 'urgent',
              deliveryIntent: { timing: 'steer', wake: true, reason: 'probe' },
            }),
            { code: 'UNSUPPORTED_INPUT_DELIVERY' },
          );
          answered.resolve('骑车');
        } else {
          const stopping = native.stop();
          answered.resolve('骑车');
          await stopping;
        }
        const result = await native.completion,
          receipts = native.inputReceipts!();
        notes.push({ mode, firstInput, laterInput, dialogs, events, result, receipts });
        if (mode === 'stop') assert.equal(result.status, 'stopped');
        else {
          assert.equal(result.status, 'completed', result.error);
          assert(result.text.includes('伞'), 'Missing the separately submitted followup');
          for (const id of [firstInput, laterInput])
            assert.deepEqual(
              receipts.filter((item) => item.inputId === id).map((item) => item.stage),
              ['queued', 'read', 'covered'],
            );
        }
      } finally {
        clearTimeout(timeout);
        answered.resolve('骑车');
        await native.dispose();
      }
    }
  }
  evidence.ok = true;
} catch (error) {
  evidence.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  evidence.finishedAt = new Date().toISOString();
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(root, evidence.ok ? 'PASS' : 'FAIL', evidence.error ?? '');
}
