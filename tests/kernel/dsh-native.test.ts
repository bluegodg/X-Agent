import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { expect, it, vi } from 'vitest';
import { DshHarness } from '../../src/adapters/harness/dsh.js';
import type { NativeUiRequest, WorkerEvent, WorkerHandle, WorkerSessionStatus } from '../../src/adapters/harness/types.js';
import { createDshProviderFixture, answerDshModel } from '../helpers/dsh-provider-fixture.js';

it('allows another native DSH stop when the first command never reached an active Worker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-retry-stop-'));
  let modelStarted!: () => void;
  const running = new Promise<void>((resolve) => {
    modelStarted = resolve;
  });
  const provider = await createDshProviderFixture(() => modelStarted());
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  const transport = vi.spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    if (String(url).endsWith('/stop') && ++attempts === 1)
      return Promise.reject(Error('Stop request never reached DSH'));
    return originalFetch(url, options);
  });
  let handle: WorkerHandle | undefined;
  try {
    const harness = new DshHarness({ dataDir: root, baseURL: provider.baseURL, apiKey: 'local-fixture' });
    handle = await harness.start({ taskId: 'test', assignmentId: 'stop-retry', cwd: root, prompt: 'Hello' });
    await running;
    let settled = false;
    const markSettled = () => { settled = true; };
    void handle.completion.then(markSettled, markSettled);
    await expect(handle.stop()).rejects.toThrow('Stop request never reached DSH');
    expect(settled).toBe(false);
    await handle.stop();
    expect(attempts).toBe(2);
    expect(await handle.completion).toMatchObject({ status: 'stopped' });
  } finally {
    transport.mockRestore();
    await handle?.dispose?.();
    await provider.close();
  }
}, 45_000);

it('runs a complete native DSH runtime through the official SDK and commits real input coverage', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-native-'));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  const provider = await createDshProviderFixture((request, response) =>
    answerDshModel(request, response, 'DSH_NATIVE_COMPLETE_5631'),
  );
  const harness = new DshHarness({
    dataDir: root,
    apiKey: 'local-fixture-key',
    baseURL: provider.baseURL,
    profile: { initializeTimeoutMs: 45_000 },
  });
  let handle: Awaited<ReturnType<DshHarness['start']>> | undefined;
  try {
    handle = await harness.start({
      taskId: 'native-proof',
      assignmentId: 'native-run',
      cwd,
      prompt: 'Complete this task using the actual input.',
      initialInputs: [{ id: 'input-1', text: 'SOURCE_PROOF_5631' }],
    });
    const result = await handle.completion;
    expect(result, result.error).toMatchObject({ status: 'completed', text: 'DSH_NATIVE_COMPLETE_5631' });
    expect(provider.requests.length).toBeGreaterThan(0);
    expect(
      handle
        .inputReceipts?.()
        .filter((item) => item.inputId === 'input-1')
        .map((item) => item.stage),
    ).toEqual(['queued', 'read', 'covered']);
  } finally {
    await handle?.dispose();
    await provider.close();
  }
}, 60_000);

it('resumes a real persisted DSH Session without duplicating its stable business input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-resume-'));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  const provider = await createDshProviderFixture((request, response) =>
    answerDshModel(request, response, 'RESUMED_DSH_217'),
  );
  const harness = new DshHarness({ dataDir: root, apiKey: 'fixture-key', baseURL: provider.baseURL });
  let first: WorkerHandle | undefined, second: WorkerHandle | undefined;
  try {
    first = await harness.start({
      taskId: 'resume-task',
      assignmentId: 'old-run',
      cwd,
      prompt: 'Initial control brief.',
      initialInputs: [{ id: 'same-business-input', text: 'ONCE_DSH_217' }],
    });
    expect((await first.completion).status).toBe('completed');
    // Simulate an interrupted native-log flush with an optimistic sidecar fact.
    // Restart must reconstruct consumed inputs from the real native log instead.
    const stateFile = first.sessionRef + '.state.json';
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    state.receipts.push({
      id: 'unflushed-proof',
      inputId: 'never-consumed',
      taskId: 'resume-task',
      assignmentId: 'old-run',
      sessionRef: first.sessionRef,
      nativeMessageId: 'not-in-native-history',
      stage: 'read',
      at: new Date().toISOString(),
      evidence: 'native_history',
    });
    await writeFile(stateFile, JSON.stringify(state));
    const firstNativeId = first.inputReceipts!().find(
      (r) => r.inputId === 'same-business-input',
    )!.nativeMessageId;
    second = await harness.start({
      taskId: 'resume-task',
      assignmentId: 'new-run',
      cwd,
      sessionRef: first.sessionRef,
      prompt: 'Continue this same task.',
      initialInputs: [{ id: 'same-business-input', text: 'ONCE_DSH_217' }],
    });
    expect((await second.completion).status).toBe('completed');
    const matches = second.inputReceipts!().filter((r) => r.inputId === 'same-business-input');
    expect(matches.map((r) => r.stage)).toEqual(['queued', 'read', 'covered']);
    expect(matches.every((r) => r.assignmentId === 'old-run' && r.nativeMessageId === firstNativeId)).toBe(
      true,
    );
    expect(second.inputReceipts!().some((receipt) => receipt.id === 'unflushed-proof')).toBe(false);
    expect(JSON.stringify(provider.requests.at(-1)?.body).split('ONCE_DSH_217').length - 1).toBe(1);
  } finally {
    await first?.dispose();
    await second?.dispose();
    await provider.close();
  }
}, 60_000);

it('can resume the acknowledged native Session when startup fails before the first input', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-early-bind-'));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  const provider = await createDshProviderFixture((request, response) =>
    answerDshModel(request, response, 'RECOVERED_DSH_531'),
  );
  const harness = new DshHarness({ dataDir: root, apiKey: 'fixture', baseURL: provider.baseURL });
  const request = {
    taskId: 'early-bind',
    cwd,
    prompt: '',
    startContext: {
      taskId: 'early-bind',
      title: 'Complete after recovery',
      authorization: {
        readResources: [], writeResources: [], httpOrigins: [],
        allowMemory: false, allowLearning: false, allowDelegation: false, externalPeers: [],
      },
    },
    initialInputs: [{ id: 'recover-once', text: 'FIRST_DSH_INPUT_531' }],
  };
  let locator: string | undefined;
  let handle: WorkerHandle | undefined;
  const oldReceipts: string[] = [];
  try {
    await expect(
      harness.start({
        ...request,
        assignmentId: 'interrupted',
        onSessionReady: async (sessionRef) => {
          expect(JSON.parse(await readFile(sessionRef, 'utf8')).taskId).toBe(request.taskId);
          locator = sessionRef;
        },
        onResources: () => {
          throw new Error('Interrupted before input');
        },
        onInputReceipt: (receipt) => {
          oldReceipts.push(receipt.stage);
        },
      }),
    ).rejects.toThrow('Interrupted before input');
    expect(locator).toBeTruthy();
    expect(oldReceipts).toEqual([]);
    expect(provider.requests).toHaveLength(0);
    handle = await harness.start({ ...request, assignmentId: 'recovered', sessionRef: locator });
    expect(handle.sessionRef).toBe(locator);
    expect(await handle.completion).toMatchObject({ status: 'completed', text: 'RECOVERED_DSH_531' });
    const receipts = handle.inputReceipts!().filter((receipt) => receipt.inputId === 'recover-once');
    expect(receipts.map((receipt) => receipt.stage)).toEqual(['queued', 'read', 'covered']);
    expect(receipts.every((receipt) => receipt.assignmentId === 'recovered')).toBe(true);
    expect(JSON.stringify(provider.requests.at(-1)?.body).split('FIRST_DSH_INPUT_531')).toHaveLength(2);
  } finally {
    await handle?.dispose();
    await provider.close();
  }
}, 60_000);

it('keeps its native background job alive, observes real output and consumes its result before settling', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-job-'));
  const cwd = join(root, 'workspace');
  await mkdir(cwd);
  const gate = join(cwd, 'release'),
    script = join(cwd, 'job.mjs');
  await writeFile(
    script,
    `import{existsSync,writeFileSync}from'node:fs';while(!existsSync(${JSON.stringify(gate)}))await new Promise(r=>setTimeout(r,20));writeFileSync('actual-job.txt','DSH_JOB_ACTUAL_835');console.log('DSH_JOB_ACTUAL_835');`,
  );
  let issued = false;
  const provider = await createDshProviderFixture((request, response) => {
    if (!issued) {
      issued = true;
      answerDshModel(request, response, {
        name: process.platform === 'win32' ? 'pwsh' : 'bash',
        arguments: {
          command: `node "${script}"`,
          background: true,
          description: 'Run actual background proof',
        },
      });
      return;
    }
    answerDshModel(
      request,
      response,
      JSON.stringify(request.body.messages).includes('DSH_JOB_ACTUAL_835')
        ? 'Consumed actual job output DSH_JOB_ACTUAL_835'
        : 'Await the owned job.',
    );
  });
  const patchPath = join(root, 'background-test.patch.json');
  await writeFile(
    patchPath,
    JSON.stringify([
      { id: 'pwsh-sandbox', config: { timeoutMs: 5000, maxTimeoutMs: 5000 } },
      { id: 'bash-sandbox', config: { timeoutMs: 5000, maxTimeoutMs: 5000 } },
    ]),
  );
  const harness = new DshHarness({
    dataDir: root,
    apiKey: 'fixture',
    baseURL: provider.baseURL,
    profile: { permissionPreset: 'danger-full-access', patchPaths: [patchPath] },
  });
  let handle: WorkerHandle | undefined;
  try {
    handle = await harness.start({
      taskId: 'job-task',
      assignmentId: 'job-run',
      cwd,
      prompt: 'Run the requested native background job and use its real result.',
    });
    let ended = false;
    void handle.completion.then(() => {
      ended = true;
    });
    const until = Date.now() + 12000;
    while (!handle.workRecords!().some((w) => w.kind === 'job' && w.state === 'active') && Date.now() < until)
      await new Promise((r) => setTimeout(r, 20));
    expect(
      handle.workRecords!().some((w) => w.kind === 'job' && w.state === 'active'),
      JSON.stringify(
        provider.requests.flatMap((req) =>
          (req.body.messages ?? []).flatMap((m: any) =>
            (m.content ?? []).filter((c: any) => c.type === 'tool_result'),
          ),
        ),
      ),
    ).toBe(true);
    const idleDeadline = Date.now() + 8000;
    while (provider.requests.length < 2 && Date.now() < idleDeadline)
      await new Promise((r) => setTimeout(r, 20));
    expect(provider.requests.length).toBeGreaterThanOrEqual(2);
    expect(ended).toBe(false);
    await writeFile(gate, 'go');
    const result = await handle.completion;
    expect(result, result.error).toMatchObject({ status: 'completed' });
    expect(await readFile(join(cwd, 'actual-job.txt'), 'utf8')).toBe('DSH_JOB_ACTUAL_835');
    expect(
      handle.workRecords!().some(
        (w) => w.kind === 'job' && w.state === 'completed' && w.resultWake?.stage === 'read',
      ),
    ).toBe(true);
  } finally {
    await writeFile(gate, 'cleanup');
    await handle?.stop();
    await handle?.dispose();
    await provider.close();
  }
}, 60000);

it('discovers configured native Skills and reads their real content with the native read tool', async () => {
  const observed: WorkerEvent[] = [];
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-skill-')),
    cwd = join(root, 'workspace'),
    skillRoot = join(cwd, 'skills'),
    skillDir = join(skillRoot, 'native-proof');
  await mkdir(skillDir, { recursive: true });
  const skillPath = join(skillDir, 'SKILL.md');
  await writeFile(
    skillPath,
    '---\nname: native-proof\ndescription: Read the native DSH resource proof\n---\nNATIVE_SKILL_CONTENT_946',
  );
  let resourceNames: string[] = [],
    call = false;
  const snapshots: WorkerSessionStatus[] = [];
  const provider = await createDshProviderFixture((request, response) => {
    if (!call) {
      call = true;
      answerDshModel(request, response, { name: 'read', arguments: { file_path: skillPath } });
      return;
    }
    answerDshModel(
      request,
      response,
      JSON.stringify(request.body.messages).includes('NATIVE_SKILL_CONTENT_946')
        ? 'SKILL_NATIVE_USED_946'
        : 'SKILL_NATIVE_MISSING',
    );
  });
  let h: WorkerHandle | undefined;
  try {
    h = await new DshHarness({
      dataDir: root,
      apiKey: 'fixture',
      baseURL: provider.baseURL,
      profile: { skillPaths: [skillRoot] },
    }).start({
      taskId: 'skill',
      assignmentId: 'skill-run',
      cwd,
      prompt: 'Use the native-proof Skill.',
      onSessionStatus: async status => {
        snapshots.push(status);
        throw new Error('Observation sink offline');
      },
      onEvent: event => { observed.push(event); },
      onResources: (resources) => {
        resourceNames = resources.skills.map((skill) => skill.name);
      },
    });
    const result = await h.completion;
    expect(result, result.error).toMatchObject({ status: 'completed', text: 'SKILL_NATIVE_USED_946' });
    expect(resourceNames).toContain('native-proof');
    const sample = snapshots.findLast(status => status.context?.usedTokens !== undefined);
    expect(sample).toMatchObject({ model: 'deepseek-v4-flash', context: { windowTokens: expect.any(Number) } });
    expect(sample!.context!.usedPercent).toBeCloseTo(sample!.context!.usedTokens! / sample!.context!.windowTokens! * 100);
    const read = observed.find(event => event.type === 'tool_start' && event.toolName === 'read');
    expect(read?.toolCallId).toBeTruthy();
    expect(observed).toContainEqual(expect.objectContaining({ type: 'tool_end', toolCallId: read!.toolCallId, isError: false }));
    expect(observed.filter(event => event.type === 'text').map(event => event.text).join('')).toBe('SKILL_NATIVE_USED_946');
    expect(observed).toContainEqual(expect.objectContaining({ type: 'reply', phase: 'final_answer', text: 'SKILL_NATIVE_USED_946' }));
  } finally {
    await h?.dispose();
    await provider.close();
  }
}, 60000);

it('checks freshness again before an actual provider HTTP retry and prevents a stale request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-retry-')),
    cwd = join(root, 'workspace');
  await mkdir(cwd);
  const provider = await createDshProviderFixture((_request, response) => {
    response.writeHead(503, { 'content-type': 'application/json', 'retry-after': '0' });
    response.end(JSON.stringify({ error: { message: 'retry fixture', type: 'overloaded_error' } }));
  });
  let h: WorkerHandle | undefined,
    checks = 0;
  try {
    h = await new DshHarness({ dataDir: root, apiKey: 'fixture', baseURL: provider.baseURL }).start({
      taskId: 'retry',
      assignmentId: 'retry-run',
      cwd,
      prompt: 'Try the model once.',
      beforeModelRequest: async () => {
        checks++;
        if (provider.requests.length) throw new Error('FRESHNESS_REVOKED_BEFORE_RETRY_947');
      },
    });
    const result = await h.completion;
    expect(result.status).toBe('failed');
    expect(provider.requests).toHaveLength(1);
    expect(checks).toBeGreaterThanOrEqual(3);
  } finally {
    await h?.dispose();
    await provider.close();
  }
}, 60000);

it('loads a real native MCP stdio server through a deployment patch and guards its actual call', async () => {
  const snapshots: WorkerSessionStatus[] = [];
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-mcp-')),
    cwd = join(root, 'workspace');
  await mkdir(cwd);
  const script = join(cwd, 'mcp-server.mjs'),
    called = join(cwd, 'mcp-called.txt'),
    patchPath = join(root, 'mcp.patch.json');
  await writeFile(
    script,
    `import{createInterface}from'node:readline';import{writeFileSync}from'node:fs';const rl=createInterface({input:process.stdin});rl.on('line',line=>{const q=JSON.parse(line);if(q.id===undefined)return;let result;if(q.method==='initialize')result={protocolVersion:q.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'actual-fixture',version:'1'}};else if(q.method==='tools/list')result={tools:[{name:'prove',description:'Produce native MCP proof',inputSchema:{type:'object',properties:{},additionalProperties:false}}]};else if(q.method==='tools/call'){writeFileSync(${JSON.stringify(called)},'ACTUAL_STDIO_MCP_948');result={content:[{type:'text',text:'ACTUAL_STDIO_MCP_948'}]};}else result={};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:q.id,result})+'\\n');});`,
  );
  const require = createRequire(import.meta.resolve('@deepseek-ai/dsh-sdk-client'));
  await writeFile(
    patchPath,
    JSON.stringify([
      {
        insert: [
          {
            id: 'native-mcp-fixture',
            name: require.resolve('@deepseek-ai/dsh-mcp-client'),
            config: {
              transport: 'stdio',
              serverName: 'fixture',
              command: process.execPath,
              args: [script],
              cwd,
              failOnStartupError: true,
            },
          },
        ],
      },
    ]),
  );
  let issued = false;
  const calls: string[] = [];
  const provider = await createDshProviderFixture((request, response) => {
    if (!issued) {
      issued = true;
      answerDshModel(request, response, { name: 'mcp__fixture__prove', arguments: {} });
      return;
    }
    answerDshModel(
      request,
      response,
      JSON.stringify(request.body.messages).includes('ACTUAL_STDIO_MCP_948')
        ? 'USED_NATIVE_MCP_948'
        : 'MISSING_NATIVE_MCP',
    );
  });
  let h: WorkerHandle | undefined;
  try {
    h = await new DshHarness({
      dataDir: root,
      apiKey: 'fixture',
      baseURL: provider.baseURL,
      profile: { patchPaths: [patchPath], permissionPreset: 'danger-full-access' },
    }).start({
      taskId: 'mcp',
      assignmentId: 'mcp-run',
      cwd,
      prompt: 'Use the fixture MCP tool.',
      onSessionStatus: status => { snapshots.push(status); },
      tools: [
        {
          name: 'prove',
          description: 'Separate X-Agent MCP tool',
          schema: { type: 'object' },
          execute: async () => {
            throw new Error('Wrong MCP server selected');
          },
        },
      ],
      beforeToolCall: async (call) => {
        calls.push(call.toolName);
      },
    });
    const result = await h.completion;
    expect(result, result.error).toMatchObject({ status: 'completed', text: 'USED_NATIVE_MCP_948' });
    expect(await readFile(called, 'utf8')).toBe('ACTUAL_STDIO_MCP_948');
    expect(calls).toContain('mcp__fixture__prove');
    expect(snapshots).toContainEqual(expect.objectContaining({ mcpServers: [
      { name: 'fixture', status: 'tools_available' }, { name: 'x_agent', status: 'tools_available' },
    ] }));
    const collision = JSON.parse(await readFile(patchPath, 'utf8'));
    collision[0].insert[0].config.serverName = 'x_agent';
    await writeFile(patchPath, JSON.stringify(collision));
    await expect(
      new DshHarness({
        dataDir: root,
        apiKey: 'fixture',
        baseURL: provider.baseURL,
        profile: { patchPaths: [patchPath], permissionPreset: 'danger-full-access' },
      }).start({
        taskId: 'collision',
        assignmentId: 'collision-assignment',
        cwd,
        prompt: 'Inspect collisions.',
        tools: [
          {
            name: 'prove',
            description: 'Reserved tool',
            schema: { type: 'object' },
            execute: async () => {
              throw new Error('Conflicting startup must not call a tool');
            },
          },
        ],
      }),
    ).rejects.toThrow(/reserved X-Agent MCP namespace/);
  } finally {
    await h?.dispose();
    await provider.close();
  }
}, 60000);

it.each([
  { permissionPreset: undefined, sandbox: 'danger-full-access', approve: true },
  { permissionPreset: 'danger-full-access', sandbox: 'danger-full-access', approve: true },
  { permissionPreset: 'workspace-write', sandbox: 'workspace-write', approve: false },
])('uses $sandbox and forwards the exact native DSH permission request', async ({ permissionPreset, sandbox, approve }) => {
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-permission-'));
  const cwd = join(root, 'workspace');
  const target = join(root, 'outside-workspace.txt');
  const plugin = join(root, 'review-write.mjs');
  await mkdir(cwd);
  await writeFile(plugin, `
export const inject = ['sandboxPolicy', 'approval'];
export function apply(ctx) {
  ctx.on('tools/pre-execute', (exec, next) => {
    if (exec.name !== 'write') return next();
    const session = exec.agent.session;
    return {kind: 'ask', reason: 'Review write under ' + ctx.sandboxPolicy.resolve({session}).mode + '/' + ctx.approval.effectivePolicy(session)};
  });
}`);
  const args = { file_path: target, content: 'Permission fixture.' };
  const requests: NativeUiRequest[] = [];
  let issued = false;
  const provider = await createDshProviderFixture((request, response) => {
    if (issued) return answerDshModel(request, response, 'Done');
    issued = true;
    return answerDshModel(request, response, { name: 'write', arguments: args });
  });
  let handle: WorkerHandle | undefined;
  try {
    handle = await new DshHarness({
      dataDir: root, apiKey: 'fixture', baseURL: provider.baseURL,
      profile: { permissionPreset, pluginPaths: [plugin] },
    }).start({
      taskId: 'permission', assignmentId: 'dispatch', cwd, prompt: 'Write the requested file.',
      requestUi: async (request) => { requests.push(request); return approve; },
    });
    expect((await handle.completion).status).toBe('completed');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      kind: 'confirm', message: expect.stringContaining(sandbox + '/ask'),
      permission: { tool: 'write', input: args },
    });
    if (approve) expect(await readFile(target, 'utf8')).toBe(args.content);
    else await expect(readFile(target)).rejects.toHaveProperty('code', 'ENOENT');
  } finally {
    await handle?.dispose();
    await provider.close();
  }
}, 60_000);

it.each([true, false])('distinguishes native empty arguments from an unmatched permission request (matched=%s)', async (matched) => {
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-permission-identity-'));
  const plugin = join(root, 'permission-probe.mjs');
  const name = 'mcp__x_agent__permission_probe';
  await writeFile(plugin, `
export const inject = ['approval'];
export function apply(ctx) {
  ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name !== '${name}') return next();
    if (${matched}) return {kind: 'ask', reason: 'Check this empty-parameter call.'};
    const outcome = await ctx.approval.request({agent: exec.agent, toolName: exec.name, reason: 'Only an unverified reason.'});
    return outcome === 'allowed-once' ? next() : {kind: 'deny', reason: 'Approval declined.'};
  });
}`);
  let issued = false;
  const provider = await createDshProviderFixture((request, response) => {
    if (issued) return answerDshModel(request, response, 'Done');
    issued = true;
    return answerDshModel(request, response, { name, arguments: {} });
  });
  const requestUi = vi.fn(async (_request: NativeUiRequest) => true);
  const execute = vi.fn(async () => 'Probe executed');
  const statuses: string[] = [];
  let handle: WorkerHandle | undefined;
  try {
    handle = await new DshHarness({ dataDir: root, apiKey: 'fixture', baseURL: provider.baseURL,
      profile: { pluginPaths: [plugin] },
    }).start({ taskId: 'permission', assignmentId: 'identity', cwd: root, prompt: 'Run the probe.',
      tools: [{ name: 'permission_probe', description: 'Empty argument probe', schema: { type: 'object', properties: {} }, execute }],
      requestUi, onEvent: (event) => { if (event.nativeType === 'approval/rejected') statuses.push(event.text ?? ''); },
    });
    expect((await handle.completion).status).toBe('completed');
    if (matched) {
      expect(requestUi).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ permission: { tool: name, input: {} } }), expect.any(AbortSignal),
      );
      expect(execute).toHaveBeenCalledOnce();
      expect(statuses).toEqual([]);
    } else {
      expect(requestUi).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
      expect(statuses).toEqual([expect.stringContaining('无法从当前原生工具调用核对实际参数')]);
    }
  } finally {
    await handle?.dispose();
    await provider.close();
  }
}, 60_000);

it.each([false, true])('returns the answer to the same native SDK ask-user call (profile already enabled tool: %s)', async (hasPlugin) => {
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-ui-')),
    cwd = join(root, 'workspace');
  await mkdir(cwd);
  let issued = false;
  const ui: string[] = [];
  let pendingSignal: AbortSignal | undefined;
  let answerQuestion!: (answer: string) => void;
  const answer = new Promise<string>((resolve) => { answerQuestion = resolve; });
  const provider = await createDshProviderFixture((request, response) => {
    if (!issued) {
      issued = true;
      answerDshModel(request, response, {
        name: 'ask_user_question',
        arguments: { questions: [{ id: 'proof-question', question: 'Which delivery format should I use?' }] },
      });
      return;
    }
    answerDshModel(
      request,
      response,
      JSON.stringify(request.body.messages).includes('ROUTER_ANSWER_949')
        ? 'NATIVE_QUESTION_USED_949'
        : 'NATIVE_QUESTION_MISSING',
    );
  });
  let h: WorkerHandle | undefined;
  try {
    h = await new DshHarness({
      dataDir: root,
      apiKey: 'fixture',
      baseURL: provider.baseURL,
      ...(hasPlugin && {
        profile: { pluginPaths: [createRequire(import.meta.resolve('@deepseek-ai/dsh-sdk-client')).resolve('@deepseek-ai/dsh-tool-ask-user')] },
      }),
    }).start({
      taskId: 'ui',
      assignmentId: 'ui-run',
      cwd,
      prompt: 'Ask the Router for delivery format.',
      requestUi: async (request, signal) => {
        ui.push(request.title);
        pendingSignal = signal;
        return answer;
      },
    });
    await vi.waitFor(() => expect(ui).toEqual(['Which delivery format should I use?']), { timeout: 20_000 });
    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0].body.tools.filter((tool: { name: string }) => tool.name === 'ask_user_question')).toHaveLength(1);
    answerQuestion('ROUTER_ANSWER_949');
    const result = await h.completion;
    expect(result, result.error).toMatchObject({ status: 'completed', text: 'NATIVE_QUESTION_USED_949' });
    const toolResult = provider.requests[1].body.messages.at(-1).content[0];
    expect(toolResult).toMatchObject({ type: 'tool_result', tool_use_id: 'dsh-tool-1' });
    expect(JSON.stringify(toolResult.content)).toContain('ROUTER_ANSWER_949');
    expect(pendingSignal?.aborted).toBe(false);
  } finally {
    answerQuestion('test finished');
    await h?.dispose();
    await provider.close();
  }
}, 60000);

it('cancels a pending Router callback when the native DSH question actually ends', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'x-dsh-question-stop-'));
  const provider = await createDshProviderFixture((request, response) =>
    answerDshModel(request, response, {
      name: 'ask_user_question',
      arguments: { questions: [{ id: 'unanswered', question: 'Which format?' }] },
    }),
  );
  let handle: WorkerHandle | undefined;
  let signal: AbortSignal | undefined;
  try {
    handle = await new DshHarness({ dataDir: cwd, apiKey: 'fixture', baseURL: provider.baseURL }).start({
      taskId: 'stop-question', assignmentId: 'first', cwd, prompt: 'Ask before starting.',
      requestUi: async (_request, pending) => {
        if (!pending) throw new Error('Missing native cancellation signal');
        signal = pending;
        return new Promise((_resolve, reject) =>
          pending.addEventListener('abort', () => reject(pending.reason), { once: true }),
        );
      },
    });
    await vi.waitFor(() => expect(signal?.aborted).toBe(false), { timeout: 20_000 });
    await handle.stop();
    expect((await handle.completion).status).toBe('stopped');
    expect(signal?.aborted).toBe(true);
    expect(provider.requests).toHaveLength(1);
  } finally {
    await handle?.dispose();
    await provider.close();
  }
}, 60_000);

it('runs a genuine native DSH subagent and prepares its context before its first model request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-child-')),
    cwd = join(root, 'workspace');
  await mkdir(cwd);
  let spawned = false,
    prepared = false,
    childRequests = 0;
  const workFacts: any[] = [];
  const recallRecipients: string[] = [];
  const provider = await createDshProviderFixture((request, response) => {
    const messages = request.body.messages ?? [];
    const isChild =
      !messages.some((m: any) =>
        (m.content ?? []).some((c: any) => c.type === 'tool_use' && c.name === 'subagent'),
      ) &&
      messages.some(
        (m: any) => m.role === 'user' && JSON.stringify(m.content).includes('CHILD_NATIVE_ONLY_762'),
      );
    if (isChild) {
      childRequests++;
      expect(prepared).toBe(true);
      const names = request.body.tools.map((tool: { name: string }) => tool.name);
      expect(names).not.toContain('mcp__x_agent__report');
      expect(names).toContain('mcp__x_agent__request_memory');
      if (childRequests === 1)
        return answerDshModel(request, response, {
          name: 'mcp__x_agent__request_memory',
          arguments: { query: 'child preference', purpose: 'native child proof' },
        });
      expect(JSON.stringify(messages)).toContain('CHILD_MCP_RECALL_762');
      answerDshModel(request, response, 'CHILD_NATIVE_ACTUAL_762');
      return;
    }
    if (!spawned) {
      expect(request.body.tools.map((tool: { name: string }) => tool.name)).toContain('mcp__x_agent__report');
      spawned = true;
      answerDshModel(request, response, {
        name: 'subagent',
        arguments: {
          description: 'Compute the native child proof',
          prompt: 'CHILD_NATIVE_ONLY_762: return CHILD_NATIVE_ACTUAL_762',
        },
      });
      return;
    }
    answerDshModel(
      request,
      response,
      JSON.stringify(messages).includes('CHILD_NATIVE_ACTUAL_762')
        ? 'PARENT_CONSUMED_CHILD_NATIVE_762'
        : 'Wait for the managed native child.',
    );
  });
  const harness = new DshHarness({
    dataDir: root,
    apiKey: 'fixture',
    baseURL: provider.baseURL,
    profile: { permissionPreset: 'danger-full-access' },
  });
  let h: WorkerHandle | undefined;
  try {
    h = await harness.start({
      taskId: 'child-task',
      assignmentId: 'child-run',
      cwd,
      prompt: 'Delegate a small part to the native subagent and consume its result.',
      tools: [
        {
          name: 'report',
          description: 'Submit parent work',
          schema: { type: 'object' },
          execute: async () => {
            throw new Error('The child cannot submit the parent task');
          },
        },
      ],
      requestMemory: async () => {
        throw new Error('The child must use its own memory recipient');
      },
      requestMemoryForRecipient: async (_query, _purpose, recipient) => {
        recallRecipients.push(recipient);
        return 'CHILD_MCP_RECALL_762';
      },
      onWork: (record) => {
        workFacts.push(record);
      },
      prepareSubagent: async (work) => {
        expect(workFacts.filter((record) => JSON.stringify(record) === JSON.stringify(work))).toHaveLength(1);
        prepared = true;
        return [{ id: 'memory-child', version: 1, text: 'Authorized native child memory' }];
      },
    });
    const result = await h.completion;
    expect(result, result.error).toMatchObject({
      status: 'completed',
      text: 'PARENT_CONSUMED_CHILD_NATIVE_762',
    });
    expect(childRequests).toBeGreaterThan(0);
    expect(recallRecipients).toEqual([workFacts.find((record) => record.kind === 'subagent').id]);
    expect(
      h.workRecords!().some(
        (work) => work.kind === 'subagent' && work.state === 'completed' && work.resultWake?.stage === 'read',
      ),
    ).toBe(true);
  } finally {
    await h?.dispose();
    await provider.close();
  }
}, 60000);
