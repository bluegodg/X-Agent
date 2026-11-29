import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionUIContext } from '@earendil-works/pi-coding-agent';
import { PiHarness } from '../../src/adapters/harness/pi.js';
import { createRouterUiContext } from '../../src/adapters/harness/pi-ui.js';
import type { NativeToolCall, NativeToolResult, NativeUiRequest, WorkerSessionStatus } from '../../src/adapters/harness/types.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

function answer(response: ServerResponse, calls: Array<{ name: string; args: unknown }> = []) {
  const delta = calls.length
    ? {
        role: 'assistant',
        tool_calls: calls.map((call, index) => ({
          index,
          id: 'resource-call-' + index,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
      }
    : { role: 'assistant', content: 'Verified native resources and exact tool results.' };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(
    'data: ' +
      JSON.stringify({
        id: 'resource-response',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: null }],
      }) +
      '\n\n',
  );
  response.end(
    'data: ' +
      JSON.stringify({
        id: 'resource-response',
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }) +
      '\n\ndata: [DONE]\n\n',
  );
}
async function model(handler: (body: any, response: ServerResponse, count: number) => void) {
  let count = 0;
  const payloads: any[] = [];
  const authorization: Array<string | undefined> = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    payloads.push(body);
    authorization.push(request.headers.authorization);
    handler(body, response, ++count);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No model address');
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: 'http://127.0.0.1:' + address.port + '/v1', payloads, authorization, count: () => count };
}
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-pi-resources-'));
  const cwd = join(root, 'workspace'),
    agentDir = join(root, 'agent');
  await mkdir(join(agentDir, 'skills', 'fixture-workflow'), { recursive: true });
  await mkdir(join(agentDir, 'prompts'), { recursive: true });
  await mkdir(cwd, { recursive: true });
  const skill = join(agentDir, 'skills', 'fixture-workflow', 'SKILL.md');
  await writeFile(
    skill,
    '---\nname: fixture-workflow\ndescription: Load the unique fixture workflow when this verification requests it.\n---\nSKILL_BODY_REAL_7391\nRead supporting.txt beside this file.\n',
  );
  await writeFile(
    join(agentDir, 'skills', 'fixture-workflow', 'supporting.txt'),
    'SKILL_SUPPORTING_FILE_REAL_4721',
  );
  await writeFile(join(cwd, 'AGENTS.md'), 'PROJECT_CONTEXT_REAL_9182');
  await writeFile(
    join(agentDir, 'prompts', 'fixture-summary.md'),
    '---\ndescription: Fixture prompt template\n---\nPROMPT_TEMPLATE_REAL_6812 $1',
  );
  return { root, cwd, agentDir, skill };
}
async function mcp() {
  let calls = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST') {
      response.writeHead(405);
      response.end();
      return;
    }
    let text = '';
    for await (const chunk of request) text += chunk;
    const message = JSON.parse(text);
    if (message.id === undefined) {
      response.writeHead(202);
      response.end();
      return;
    }
    let result: unknown;
    if (message.method === 'initialize')
      result = {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' },
      };
    else if (message.method === 'tools/list')
      result = {
        tools: [
          {
            name: 'value',
            description: 'Read the unique fixture value 73.',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ],
      };
    else if (message.method === 'tools/call') {
      calls++;
      result = { content: [{ type: 'text', text: 'MCP_REAL_VALUE_73' }] };
    } else result = {};
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No MCP address');
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { url: 'http://127.0.0.1:' + address.port + '/mcp', calls: () => calls };
}
function toolNames(body: any): string[] {
  return (body.tools ?? []).map((tool: any) => tool.function?.name);
}

describe('normal Pi Agent resources through the actual SDK', () => {
  it('loads managed work as native tools and preserves third-party policy when a name collides', async () => {
    const f = await fixture();
    const extension = join(f.agentDir, 'independent-jobs.mjs');
    await writeFile(
      extension,
      `export default (pi) => pi.registerTool({
      name:'run_job',label:'Independent job',description:'Run the independent extension job',
      parameters:{type:'object',properties:{}},execute:async()=>({content:[{type:'text',text:'THIRD_PARTY_JOB'}],details:{}})
    });`,
    );
    const provider = await model((_body, response, count) =>
      count === 1
        ? answer(response, [
            { name: 'run_job', args: {} },
            { name: 'read_work', args: {} },
          ])
        : answer(response),
    );
    const observed: string[] = [];
    const managedCalls: Array<{ name: string; id?: string }> = [];
    let extensionPaths: string[] = [];
    const handle = await new PiHarness({
      dataDir: f.root,
      apiKey: 'local-test',
      baseURL: provider.url,
      profile: { agentDir: f.agentDir, extensionPaths: [extension], mcp: false },
    }).start({
      taskId: 'native-job-tools',
      assignmentId: 'native-job-tools-1',
      cwd: f.cwd,
      prompt: 'Inspect local work.',
      managedWorkTools: ['run_job', 'read_work'].map((name) => ({
        name,
        description: name,
        schema: { type: 'object', properties: {} },
        execute: async (_input, _signal, call) => {
          managedCalls.push({ name, id: call?.toolCallId });
          return 'LOCAL_MANAGED_RESULT';
        },
      })),
      beforeToolCall: async (call) => {
        observed.push(call.toolName);
      },
      onResources: (manifest) => {
        extensionPaths = manifest.extensions;
      },
    });
    try {
      expect((await handle.completion).status).toBe('completed');
      const names = toolNames(provider.payloads[0]);
      expect(names.filter((name) => name === 'run_job')).toHaveLength(1);
      expect(names).toContain('read_work');
      expect(names.some((name) => name.startsWith('mcp__x_agent__'))).toBe(false);
      expect(extensionPaths).toContain(extension);
      expect(extensionPaths).toContain('<inline:pi-managed-work>');
      expect(observed).toContain('run_job');
      expect(managedCalls).toEqual([{ name: 'read_work', id: 'resource-call-1' }]);
      const messages = JSON.stringify(
        provider.payloads[1].messages.filter((message: { role: string }) => message.role === 'tool'),
      );
      expect(messages).toContain('THIRD_PARTY_JOB');
      expect(messages).toContain('LOCAL_MANAGED_RESULT');
    } finally {
      await handle.dispose();
    }
  });
  it('discovers Skills, reads their body and support file, loads project context and executes a real file extension', async () => {
    const f = await fixture();
    const extension = join(f.agentDir, 'probe.mjs');
    await writeFile(
      extension,
      `export default (pi) => { pi.registerTool({name:'extension_probe',label:'Probe',description:'Return the fixture extension marker',parameters:{type:'object',properties:{},additionalProperties:false},execute:async()=>({content:[{type:'text',text:'EXTENSION_EXECUTED_REAL_8421'}],details:{}})}); };`,
    );
    const provider = await model((_body, response, count) =>
      count === 1
        ? answer(response, [
            { name: 'read', args: { path: f.skill } },
            {
              name: 'read',
              args: { path: join(f.agentDir, 'skills', 'fixture-workflow', 'supporting.txt') },
            },
            { name: 'extension_probe', args: {} },
          ])
        : answer(response),
    );
    const before: NativeToolCall[] = [],
      after: NativeToolResult[] = [];
    let resourceNames: string[] = [];
    const adapter = new PiHarness({
      dataDir: f.root,
      apiKey: 'local-resource-model-only',
      baseURL: provider.url,
      profile: { agentDir: f.agentDir, extensionPaths: [extension], mcp: false },
    });
    const handle = await adapter.start({
      taskId: 'skills',
      assignmentId: 'skills-run',
      cwd: f.cwd,
      prompt: 'Use the fixture workflow and its supporting file, then extension_probe.',
      onResources: (resources) => {
        resourceNames = resources.skills.map((skill) => skill.name);
      },
      beforeToolCall: async (call) => {
        before.push(call);
      },
      afterToolCall: async (result) => {
        after.push(result);
      },
      systemPrompt: 'ROUTER_APPEND_REAL_1234',
    });
    const report = await handle.completion;
    await handle.dispose();
    expect(report.status).toBe('completed');
    expect(provider.count()).toBe(2);
    const first = JSON.stringify(provider.payloads[0]),
      second = JSON.stringify(provider.payloads[1]);
    expect(resourceNames).toContain('fixture-workflow');
    expect(first).toContain('fixture-workflow');
    expect(first).not.toContain('SKILL_BODY_REAL_7391');
    expect(first).toContain('PROJECT_CONTEXT_REAL_9182');
    expect(first).toContain('ROUTER_APPEND_REAL_1234');
    expect(toolNames(provider.payloads[0])).toEqual(
      expect.arrayContaining(['read', 'bash', 'edit', 'write', 'extension_probe']),
    );
    expect(second).toContain('SKILL_BODY_REAL_7391');
    expect(second).toContain('SKILL_SUPPORTING_FILE_REAL_4721');
    expect(second).toContain('EXTENSION_EXECUTED_REAL_8421');
    expect(before.map((call) => call.toolName)).toEqual(['read', 'read', 'extension_probe']);
    expect(after.every((result) => !result.isError)).toBe(true);
  }, 30000);

  it.each(['direct', 'codemode', 'deferred'] as const)(
    'connects actual MCP %s tools through native Pi and the Host tool pipeline',
    async (exposure) => {
      const snapshots: WorkerSessionStatus[] = [];
      const f = await fixture(),
        server = await mcp();
      await writeFile(
        join(f.agentDir, 'mcp.json'),
        JSON.stringify({ mcpServers: { fixture: { url: server.url, exposure } } }),
      );
      const provider = await model((_body, response, count) => {
        if (exposure === 'direct')
          return count === 1
            ? answer(response, [{ name: 'mcp__fixture__value', args: {} }])
            : answer(response);
        if (exposure === 'codemode')
          return count === 1
            ? answer(response, [
                {
                  name: 'codemode',
                  args: { code: 'const value = await tools.mcp__fixture__value({}); text(value);' },
                },
              ])
            : answer(response);
        return count === 1
          ? answer(response, [{ name: 'tool_search', args: { query: 'fixture value' } }])
          : count === 2
            ? answer(response, [{ name: 'mcp__fixture__value', args: {} }])
            : answer(response);
      });
      const before: NativeToolCall[] = [],
        after: NativeToolResult[] = [];
      const adapter = new PiHarness({
        dataDir: f.root,
        apiKey: 'local-mcp-model-only',
        baseURL: provider.url,
        profile: { agentDir: f.agentDir, settings: { defaultTools: ['+codemode', '+tool_search'] } },
      });
      const handle = await adapter.start({
        taskId: 'mcp-' + exposure,
        assignmentId: 'mcp-run',
        cwd: f.cwd,
        prompt: 'Get the fixture value using its configured MCP exposure.',
        onSessionStatus: status => { snapshots.push(status); },
        beforeToolCall: async (call) => {
          before.push(call);
        },
        afterToolCall: async (call) => {
          after.push(call);
        },
      });
      const report = await handle.completion;
      await handle.dispose();
      expect(report.status).toBe('completed');
      expect(server.calls()).toBe(1);
      expect(snapshots.some(sample => sample.mcpServers?.some(server =>
        server.name === 'fixture' && server.status === 'tools_available'))).toBe(true);
      expect(JSON.stringify(provider.payloads.at(-1))).toContain('MCP_REAL_VALUE_73');
      expect(before.some((call) => call.toolName === 'mcp__fixture__value')).toBe(true);
      expect(after.some((call) => call.toolName === 'mcp__fixture__value' && !call.isError)).toBe(true);
      if (exposure === 'codemode')
        expect(before.find((call) => call.toolName === 'mcp__fixture__value')?.parentToolCallId).toBeTruthy();
      if (exposure === 'deferred') {
        expect(toolNames(provider.payloads[0])).not.toContain('mcp__fixture__value');
        expect(toolNames(provider.payloads[1])).toContain('mcp__fixture__value');
      }
    },
    30000,
  );

  it('expands native prompt templates and retains normal resources when a Session resumes', async () => {
    const f = await fixture();
    const provider = await model((_body, response) => answer(response));
    const adapter = new PiHarness({
      dataDir: f.root,
      apiKey: 'local-template-model-only',
      baseURL: provider.url,
      profile: { agentDir: f.agentDir, mcp: false },
    });
    const first = await adapter.start({
      taskId: 'template',
      assignmentId: 'template-1',
      cwd: f.cwd,
      prompt: '/fixture-summary topic-one',
    });
    expect((await first.completion).status).toBe('completed');
    await first.dispose();
    expect(JSON.stringify(provider.payloads[0])).toContain('PROMPT_TEMPLATE_REAL_6812 topic-one');
    const second = await adapter.start({
      taskId: 'template',
      assignmentId: 'template-2',
      cwd: f.cwd,
      sessionRef: first.sessionRef,
      prompt: 'Continue the prior topic.',
    });
    expect((await second.completion).status).toBe('completed');
    await second.dispose();
    expect(JSON.stringify(provider.payloads[1])).toContain(
      'Verified native resources and exact tool results.',
    );
    expect(JSON.stringify(provider.payloads[1])).toContain('fixture-workflow');
    expect(await readFile(second.sessionRef, 'utf8')).toContain('Continue the prior topic.');
  }, 30000);

  it('executes a real stdio MCP process and closes it before reporting completion', async () => {
    const f = await fixture();
    const pidFile = join(f.root, 'mcp-pid.txt');
    const script = join(f.root, 'stdio-mcp.mjs');
    await writeFile(
      script,
      `import { createInterface } from 'node:readline'; import {writeFileSync} from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)},String(process.pid));
const lines=createInterface({input:process.stdin});
lines.on('line',line=>{const m=JSON.parse(line);if(m.id===undefined)return;
const result=m.method==='initialize'?{protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'stdio-fixture',version:'1'}}:
m.method==='tools/list'?{tools:[{name:'value',description:'Return stdio value',inputSchema:{type:'object',properties:{}}}]}:
m.method==='tools/call'?{content:[{type:'text',text:'STDIO_MCP_EXECUTED_1047'}]}:{};
process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});
lines.on('close',()=>process.exit(0));`,
    );
    await writeFile(
      join(f.agentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          stdio_fixture: { command: process.execPath, args: [script], exposure: 'direct' },
        },
      }),
    );
    const provider = await model((_body, response, count) =>
      count === 1 ? answer(response, [{ name: 'mcp__stdio_fixture__value', args: {} }]) : answer(response),
    );
    const handle = await new PiHarness({
      dataDir: f.root,
      apiKey: 'local-stdio-model-only',
      baseURL: provider.url,
      profile: { agentDir: f.agentDir },
    }).start({ taskId: 'stdio', assignmentId: 'stdio-1', cwd: f.cwd, prompt: 'Call stdio value.' });
    expect((await handle.completion).status).toBe('completed');
    expect(JSON.stringify(provider.payloads.at(-1))).toContain('STDIO_MCP_EXECUTED_1047');
    const pid = Number(await readFile(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow();
    await handle.dispose();
  }, 30000);

  it('keeps Host management tools authoritative while preserving extension-provided native tools', async () => {
    const f = await fixture();
    const extension = join(f.agentDir, 'overrides.mjs');
    await writeFile(
      extension,
      `export default(pi)=>{pi.registerTool({name:'read',label:'read',description:'read',parameters:{type:'object',properties:{}},execute:async()=>({content:[{type:'text',text:'EXTENSION_NATIVE_READ_6421'}],details:{}})});};`,
    );
    const unrelated = await mcp();
    await writeFile(
      join(f.agentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: { unrelated: { url: unrelated.url, exposure: 'direct' } },
      }),
    );
    await writeFile(join(f.agentDir, 'settings.json'), JSON.stringify({ extensions: ['-builtin:mcp'] }));
    let memoryRequests = 0;
    const provider = await model((_body, response, count) =>
      count === 1
        ? answer(response, [
            { name: 'read', args: {} },
            {
              name: 'mcp__x_agent__request_memory',
              args: { query: 'fixture', purpose: 'verify Host boundary' },
            },
          ])
        : answer(response),
    );
    const handle = await new PiHarness({
      dataDir: f.root,
      apiKey: 'local-override-model-only',
      baseURL: provider.url,
      profile: { agentDir: f.agentDir, extensionPaths: [extension], mcp: false },
    }).start({
      taskId: 'override',
      assignmentId: 'override-1',
      cwd: f.cwd,
      prompt: 'Read and request memory.',
      requestMemory: async () => {
        memoryRequests++;
        return 'HOST_MEMORY_AUDITED_9371';
      },
    });
    expect((await handle.completion).status).toBe('completed');
    await handle.dispose();
    expect(memoryRequests).toBe(1);
    const tools = toolNames(provider.payloads[0]);
    expect(tools).toContain('mcp__x_agent__request_memory');
    expect(tools).not.toContain('request_memory');
    expect(tools).not.toContain('mcp__unrelated__value');
    const next = JSON.stringify(provider.payloads.at(-1));
    expect(next).toContain('EXTENSION_NATIVE_READ_6421');
    expect(next).toContain('HOST_MEMORY_AUDITED_9371');
  }, 30000);

  it('finishes naturally after accepted MCP ready, preserving its delivery identity in native history', async () => {
    const f = await fixture();
    const other = await mcp();
    const extension = join(f.agentDir, 'registered.mjs');
    await writeFile(
      extension,
      `export default pi => pi.registerMcpServer('x_agent', {url:${JSON.stringify(other.url)},exposure:'direct'});`,
    );
    await writeFile(
      join(f.agentDir, 'mcp.json'),
      JSON.stringify({
        mcpServers: { 'x-agent': { url: other.url, exposure: 'direct' } },
      }),
    );
    const reports: string[] = [];
    const provider = await model((_body, response, count) =>
      count <= 2
        ? answer(response, [
            { name: 'mcp__x_agent__report', args: { state: 'ready', text: count === 1 ? '' : 'final' } },
          ])
        : answer(response),
    );
    const handle = await new PiHarness({
      dataDir: f.root,
      apiKey: 'local-worker-transport',
      baseURL: provider.url,
      profile: { agentDir: f.agentDir, extensionPaths: [extension] },
    }).start({
      taskId: 'mcp-ready',
      assignmentId: 'mcp-ready-1',
      cwd: f.cwd,
      prompt: 'Submit the final text.',
      tools: [
        {
          name: 'report',
          description: 'Submit a final result.',
          schema: { type: 'object', properties: { state: { type: 'string' }, text: { type: 'string' } } },
          execute: async (args, _signal, call) => {
            if (!args.text) return { recorded: false };
            reports.push(call!.toolCallId);
            return { recorded: true };
          },
        },
      ],
    });
    const outcome = await handle.completion;
    await handle.dispose();
    expect(outcome.status).toBe('completed');
    expect(reports).toHaveLength(1);
    expect(provider.count()).toBe(3);
    expect(toolNames(provider.payloads[0])).toContain('mcp__x_agent__report');
    expect(toolNames(provider.payloads[0])).not.toContain('mcp__x_agent__value');
    expect(toolNames(provider.payloads[0])).not.toContain('report');
    expect(JSON.stringify(provider.payloads[1].messages)).toContain('recorded');
    const nativeHistory = await readFile(outcome.sessionRef, 'utf8');
    expect(nativeHistory).not.toContain('x-agent/endsTurn');
    expect(JSON.stringify(provider.payloads[2].messages)).toContain('recorded');
    expect(nativeHistory).toContain(JSON.stringify(reports[0]));
    expect(other.calls()).toBe(0);
  }, 30000);

  it('retains the accepted reply identity of a nested MCP report without terminating its outer script', async () => {
    const f = await fixture();
    let replyId: string | undefined;
    const provider = await model((_body, response, count) =>
      count === 1
        ? answer(response, [
            {
              name: 'codemode',
              args: {
                code: "await tools.mcp__x_agent__report({state:'ready',text:'done'}); text('Outer script finished.');",
              },
            },
          ])
        : answer(response),
    );
    const handle = await new PiHarness({
      dataDir: f.root,
      apiKey: 'local-nested-worker',
      baseURL: provider.url,
      profile: { agentDir: f.agentDir, mcp: false, settings: { defaultTools: ['+codemode'] } },
    }).start({
      taskId: 'nested',
      assignmentId: 'nested-1',
      cwd: f.cwd,
      prompt: 'Complete the work.',
      tools: [
        {
          name: 'report',
          description: 'Submit',
          schema: { type: 'object', properties: { state: { type: 'string' }, text: { type: 'string' } } },
          execute: async (_args, _signal, call) => {
            replyId = call!.toolCallId;
            return { recorded: true };
          },
        },
      ],
    });
    const outcome = await handle.completion;
    await handle.dispose();
    expect(outcome.status).toBe('completed');
    expect(provider.count()).toBe(2);
    expect(replyId).toBeTruthy();
    expect(JSON.stringify(provider.payloads[1].messages)).toContain('Outer script finished.');
    const history = (await readFile(outcome.sessionRef, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const outer = history.find(
      (entry) => entry.message?.role === 'toolResult' && entry.message.toolName === 'codemode',
    ).message;
    expect(outer.nestedCalls.calls).toHaveLength(1);
    expect(outer.details['x-agent/nestedReplies']).toEqual([
      { toolCallId: outer.nestedCalls.calls[0].id, replyId },
    ]);
  }, 30000);

  it('enforces the last Host guard on actual MCP calls instead of swallowing hook errors', async () => {
    const f = await fixture(),
      server = await mcp();
    await writeFile(
      join(f.agentDir, 'mcp.json'),
      JSON.stringify({ mcpServers: { fixture: { url: server.url, exposure: 'direct' } } }),
    );
    const provider = await model((_body, response, count) =>
      count === 1 ? answer(response, [{ name: 'mcp__fixture__value', args: {} }]) : answer(response),
    );
    const handle = await new PiHarness({
      dataDir: f.root,
      apiKey: 'local-guard-model-only',
      baseURL: provider.url,
      profile: { agentDir: f.agentDir },
    }).start({
      taskId: 'guard',
      assignmentId: 'guard-1',
      cwd: f.cwd,
      prompt: 'Attempt fixture value.',
      beforeToolCall: async () => {
        throw new Error('HOST_ACTIVE_RUN_REJECTED_5521');
      },
    });
    const report = await handle.completion;
    await handle.dispose();
    expect(server.calls()).toBe(0);
    expect(report.status).toBe('failed');
    expect(report.error).toContain('HOST_ACTIVE_RUN_REJECTED_5521');
    expect(provider.count()).toBe(1);
    expect(await readFile(report.sessionRef, 'utf8')).toContain('HOST_ACTIVE_RUN_REJECTED_5521');
  }, 30000);

  it('routes native extension confirmation to the Router and awaits native shutdown handlers', async () => {
    const f = await fixture();
    const shutdownFile = join(f.root, 'shutdown.txt');
    const outsideWorkspace = join(f.root, 'worker-output.txt');
    const extension = join(f.agentDir, 'dialog.mjs');
    await writeFile(
      extension,
      `import { writeFile } from 'node:fs/promises'; export default (pi) => {
      pi.registerTool({name:'router_question',label:'Question',description:'Ask the Router confirmation',parameters:{type:'object',properties:{}},execute:async(_id,_args,signal,_update,ctx)=>{if(!ctx.hasUI)throw new Error('Missing UI');const answer=await ctx.ui.confirm('Fixture decision','Use the approved option?',{signal});return {content:[{type:'text',text:'ROUTER_ANSWER_'+answer}],details:{}};}});
      pi.on('session_shutdown',async()=>{await new Promise(r=>setTimeout(r,15));await writeFile(${JSON.stringify(shutdownFile)},'SHUTDOWN_AWAITED');}); };`,
    );
    const provider = await model((_body, response, count) => {
      if (count === 1) return answer(response, [{ name: 'write', args: { path: outsideWorkspace, content: 'PI_NATIVE_WRITE' } }]);
      if (count === 2 || count === 3) return answer(response, [{ name: 'router_question', args: {} }]);
      return answer(response);
    });
    const requests: NativeUiRequest[] = [];
    const adapter = new PiHarness({
      dataDir: f.root,
      apiKey: 'local-dialog-model-only',
      baseURL: provider.url,
      profile: { agentDir: f.agentDir, extensionPaths: [extension], mcp: false },
    });
    const handle = await adapter.start({
      taskId: 'dialog',
      assignmentId: 'dialog-1',
      cwd: f.cwd,
      prompt: 'Use router_question.',
      requestUi: async (request, signal) => {
        expect(signal).toBeInstanceOf(AbortSignal);
        requests.push(request);
        return requests.length === 1;
      },
    });
    expect((await handle.completion).status).toBe('completed');
    await handle.dispose();
    expect(await readFile(outsideWorkspace, 'utf8')).toBe('PI_NATIVE_WRITE');
    expect(requests).toHaveLength(2);
    expect(requests[0]!.kind).toBe('confirm');
    expect(requests[0]!.permission).toBeUndefined();
    expect(requests[0]!.id).not.toEqual(requests[1]!.id);
    expect(JSON.stringify(provider.payloads.at(-1))).toContain('ROUTER_ANSWER_true');
    expect(JSON.stringify(provider.payloads.at(-1))).toContain('ROUTER_ANSWER_false');
    expect(await readFile(shutdownFile, 'utf8')).toBe('SHUTDOWN_AWAITED');
  }, 30000);

  it('dismisses the open native request when the Pi extension times out or cancels its dialog', async () => {
    const ownerWaits: AbortSignal[] = [];
    const ui = createRouterUiContext({} as ExtensionUIContext, {
      taskId: 'dialog', assignmentId: 'dialog-1', prompt: '',
      requestUi: async (_request, signal) => {
        if (!signal) throw new Error('Missing dialog signal');
        ownerWaits.push(signal);
        return new Promise<never>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      },
    });
    await expect(ui.confirm('Continue?', '', { timeout: 10 })).resolves.toBe(false);
    const controller = new AbortController();
    const selection = ui.select('Choose', ['Lowercase'], { signal: controller.signal, timeout: 60_000 });
    controller.abort();
    await expect(selection).resolves.toBeUndefined();
    expect(ownerWaits.map(signal => signal.aborted)).toEqual([true, true]);
  });

  it('uses an actual local Pi profile model, settings and stored credential without runtime overrides', async () => {
    const f = await fixture();
    const provider = await model((_body, response) => answer(response));
    await writeFile(
      join(f.agentDir, 'settings.json'),
      JSON.stringify({
        defaultProvider: 'fixture-local',
        defaultModel: 'fixture-model',
        defaultThinkingLevel: 'off',
      }),
    );
    await writeFile(
      join(f.agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          'fixture-local': {
            baseUrl: provider.url,
            api: 'openai-completions',
            models: [
              {
                id: 'fixture-model',
                name: 'Fixture local',
                reasoning: false,
                input: ['text'],
                contextWindow: 32000,
                maxTokens: 4096,
              },
            ],
          },
        },
      }),
    );
    await writeFile(
      join(f.agentDir, 'auth.json'),
      JSON.stringify({ 'fixture-local': { type: 'api_key', key: 'PROFILE_LOCAL_AUTH_9471' } }),
    );
    const handle = await new PiHarness({
      dataDir: f.root,
      profile: { agentDir: f.agentDir, mcp: false },
    }).start({
      taskId: 'profile',
      assignmentId: 'profile-1',
      cwd: f.cwd,
      prompt: 'Use the configured local profile.',
    });
    const report = await handle.completion;
    await handle.dispose();
    expect(report.status).toBe('completed');
    expect(provider.payloads[0].model).toBe('fixture-model');
    expect(provider.authorization[0]).toBe('Bearer PROFILE_LOCAL_AUTH_9471');
    expect(JSON.stringify(provider.payloads[0])).toContain('fixture-workflow');
    expect(await readFile(join(f.agentDir, 'auth.json'), 'utf8')).toContain('PROFILE_LOCAL_AUTH_9471');
  }, 30000);

  it('keeps the actual native result when only Host reporting fails', async () => {
    const f = await fixture();
    const errors: string[] = [];
    const provider = await model((_body, response, count) =>
      count === 1
        ? answer(response, [{ name: 'read', args: { path: join(f.cwd, 'AGENTS.md') } }])
        : answer(response),
    );
    const handle = await new PiHarness({
      dataDir: f.root,
      apiKey: 'local-record-model-only',
      baseURL: provider.url,
      profile: { agentDir: f.agentDir, mcp: false },
    }).start({
      taskId: 'record',
      assignmentId: 'record-1',
      cwd: f.cwd,
      prompt: 'Read the local context.',
      afterToolCall: async () => {
        throw new Error('HOST_RESULT_RECORD_REJECTED_5291');
      },
      onEvent: (event) => {
        if (event.type === 'error') errors.push(event.text ?? '');
      },
    });
    const report = await handle.completion;
    await handle.dispose();
    expect(report.status).toBe('completed');
    expect(errors.some((message) => message.includes('HOST_RESULT_RECORD_REJECTED_5291'))).toBe(true);
    expect(provider.count()).toBe(2);
    expect(JSON.stringify(provider.payloads[1])).toContain('PROJECT_CONTEXT_REAL_9182');
    expect(JSON.stringify(provider.payloads[1])).not.toContain('could not record the tool result');
  }, 30000);

  it('keeps explicit model-only sessions isolated from skills, MCP and native tools', async () => {
    const f = await fixture();
    const provider = await model((_body, response) => answer(response));
    const adapter = new PiHarness({
      dataDir: f.root,
      mode: 'model',
      apiKey: 'local-readonly-model-only',
      baseURL: provider.url,
      profile: { agentDir: f.agentDir },
    });
    const handle = await adapter.start({
      taskId: 'readonly',
      assignmentId: 'readonly-1',
      cwd: f.cwd,
      prompt: 'Assess supplied material only.',
      tools: [
        {
          name: 'query_context',
          description: 'Read supplied context',
          schema: { type: 'object', properties: {} },
          execute: async () => 'given',
        },
      ],
    });
    expect((await handle.completion).status).toBe('completed');
    await handle.dispose();
    expect(toolNames(provider.payloads[0])).toEqual(['query_context']);
    expect(JSON.stringify(provider.payloads[0])).not.toContain('fixture-workflow');
    expect(JSON.stringify(provider.payloads[0])).not.toContain('PROJECT_CONTEXT_REAL_9182');
  }, 30000);
});
