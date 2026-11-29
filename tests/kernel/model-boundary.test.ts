import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PiHarness, installModelRequestBoundary } from '../../src/adapters/harness/pi.js';
import {
  createAgentSession,
  createExtensionRuntime,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import { PiWorkerGateway } from '../../src/runtime/adapters/execution/pi-gateway.js';
import type { AssignmentExecutionSpec, WorkerBridge } from '../../src/kernel/execution/contracts.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const stale = () =>
  Object.assign(new Error('MODEL_CONTEXT_STALE: delivered fact v1 was corrected'), {
    code: 'MODEL_CONTEXT_STALE',
  });
function sse(response: ServerResponse, tool?: { name: string; arguments: Record<string, unknown> }) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const delta = tool
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'call-boundary',
            type: 'function',
            function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
          },
        ],
      }
    : { role: 'assistant', content: 'Result after the authorized tool' };
  response.write(
    `data: ${JSON.stringify({ id: 'boundary-response', object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
  );
  response.end(
    `data: ${JSON.stringify({ id: 'boundary-response', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } })}\n\ndata: [DONE]\n\n`,
  );
}
async function provider(handler: (count: number, response: ServerResponse) => void) {
  let count = 0;
  const server: Server = createServer(async (request, response) => {
    for await (const _chunk of request) {
    }
    handler(++count, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Provider fixture has no address');
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { url: `http://127.0.0.1:${address.port}/v1`, count: () => count };
}
async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const result = await read();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw Error('Boundary fixture did not settle');
}
function spec(): AssignmentExecutionSpec {
  return {
    taskId: 'boundary-task',
    workerId: 'boundary-worker',
    assignmentId: 'boundary-assignment',
    epoch: 1,
    placement: { harness: 'pi', nodeId: 'host' },
    modelProfileId: 'default',
    criteria: ['Use actual source'],
    inputs: [{ id: 'initial-request', text: 'Read source.txt with mcp__x_agent__get_resource; then report a result.' }],
    memory: [{ id: 'fact', version: 1, text: 'Old default', sourceRef: 'owner' }],
    authorization: {
      readResources: ['input'],
      writeResources: ['artifacts'],
      httpOrigins: [],
      allowMemory: true,
      allowLearning: true,
      allowDelegation: false,
      externalPeers: [],
    },
  };
}

describe('actual Pi SDK provider request freshness boundary', () => {
  it('guards the actual SDK default compaction summary transport, not only normal prompt requests', async () => {
    let requests = 0;
    const payloads: string[] = [];
    const server = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk.toString();
      requests++;
      payloads.push(body);
      sse(response);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('No summary fixture address');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    );
    async function session(allowed: boolean) {
      const directory = await mkdtemp(join(tmpdir(), 'pi-summary-boundary-'));
      const runtime = await ModelRuntime.create({
        authPath: join(directory, 'auth.json'),
        modelsPath: null,
        allowModelNetwork: false,
      });
      await runtime.setRuntimeApiKey('deepseek', 'summary-local-key');
      let checked = 0;
      installModelRequestBoundary(runtime, async () => {
        checked++;
        if (!allowed) throw stale();
      });
      const model = runtime.getModel('deepseek', 'deepseek-flash');
      if (!model) throw Error('No fixed SDK model');
      const manager = SessionManager.create(directory, join(directory, 'sessions'));
      for (let i = 0; i < 4; i++) {
        manager.appendMessage({
          role: 'user',
          content: `Earlier conversation memory-v1 ${i} `.repeat(1000),
          timestamp: Date.now(),
        });
        manager.appendMessage({
          role: 'assistant',
          content: [{ type: 'text', text: `Earlier answer ${i} `.repeat(1000) }],
          api: 'openai-completions',
          provider: 'deepseek',
          model: 'deepseek-flash',
          usage: {
            input: 50,
            output: 50,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 100,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: 'stop',
          timestamp: Date.now(),
        });
      }
      const loader: ResourceLoader = {
        getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
        getSkills: () => ({ skills: [], diagnostics: [] }),
        getPrompts: () => ({ prompts: [], diagnostics: [] }),
        getThemes: () => ({ themes: [], diagnostics: [] }),
        getAgentsFiles: () => ({ agentsFiles: [] }),
        getSystemPrompt: () => '',
        getSystemPromptSource: () => undefined,
        getAppendSystemPrompt: () => [],
        getAppendSystemPromptSources: () => [],
        extendResources: () => {},
        reload: async () => {},
      };
      const created = await createAgentSession({
        cwd: directory,
        agentDir: directory,
        modelRuntime: runtime,
        model: { ...model, baseUrl },
        resourceLoader: loader,
        sessionManager: manager,
        settingsManager: SettingsManager.inMemory({
          transport: 'sse',
          cacheWarming: 'off',
          retry: { enabled: false },
          compaction: { enabled: true, keepRecentTokens: 100, reserveTokens: 100 },
        }),
        tools: [],
      });
      cleanups.push(async () => {
        await created.session.abort();
        created.session.dispose();
      });
      return { session: created.session, checked: () => checked };
    }
    const valid = await session(true);
    const compacted = await valid.session.compact('Summarize the old conversation');
    expect(compacted.summary).toContain('Result after the authorized tool');
    expect(requests).toBeGreaterThan(0);
    expect(payloads.some((payload) => payload.includes('Earlier conversation memory-v1'))).toBe(true);
    const sent = requests;
    const rejected = await session(false);
    let began = false;
    const unsubscribe = rejected.session.subscribe((event) => {
      if (event.type === 'compaction_start') began = true;
    });
    await expect(rejected.session.compact('Summarize the old conversation')).rejects.toThrow(
      'MODEL_CONTEXT_STALE',
    );
    unsubscribe();
    expect(began).toBe(true);
    expect(rejected.checked()).toBeGreaterThan(0);
    expect(requests).toBe(sent);
  }, 25000);
  it('continues the native multi-model loop automatically while the delivered context remains current', async () => {
    let advances = 0;
    const advancesAtRequest: number[] = [];
    const remote = await provider((count, response) => {
      advancesAtRequest.push(advances);
      sse(response, count === 1 ? { name: 'mcp__x_agent__advance', arguments: {} } : undefined);
    });
    const directory = await mkdtemp(join(tmpdir(), 'pi-current-boundary-'));
    let checks = 0;
    const harness = new PiHarness({
      dataDir: directory,
      provider: 'deepseek',
      model: 'deepseek-flash',
      apiKey: 'local-current-key',
      baseURL: remote.url,
    });
    const handle = await harness.start({
      taskId: 'task',
      assignmentId: 'run',
      prompt: 'Call advance and then finish.',
      cwd: directory,
      beforeModelRequest: async () => {
        checks++;
      },
      tools: [
        {
          name: 'advance',
          description: 'Read material',
          schema: { type: 'object', properties: {}, additionalProperties: false },
          execute: async () => {
            advances++;
            return { current: true };
          },
        },
      ],
    });
    cleanups.push(async () => {
      await handle.stop();
      handle.dispose();
    });
    const result = await handle.completion;
    expect(result.status).toBe('completed');
    expect(remote.count()).toBe(2);
    expect(advancesAtRequest).toEqual([0, 1]);
    expect(checks).toBeGreaterThanOrEqual(2);
  }, 20000);
  it('blocks the next native tool-loop model request immediately after correction without waiting for a Host tick', async () => {
    let version = 1;
    let admitted = 0;
    const remote = await provider((count, response) =>
      sse(response, count === 1 ? { name: 'mcp__x_agent__advance', arguments: {} } : undefined),
    );
    const directory = await mkdtemp(join(tmpdir(), 'pi-boundary-'));
    const harness = new PiHarness({
      dataDir: directory,
      provider: 'deepseek',
      model: 'deepseek-flash',
      apiKey: 'local-boundary-key',
      baseURL: remote.url,
    });
    const handle = await harness.start({
      taskId: 'task',
      assignmentId: 'run',
      prompt: 'Call advance and then finish.',
      cwd: directory,
      beforeModelRequest: async () => {
        if (version !== 1) throw stale();
        admitted++;
      },
      tools: [
        {
          name: 'advance',
          description: 'Read the material and continue',
          schema: { type: 'object', properties: {}, additionalProperties: false },
          execute: async () => {
            version = 2;
            return { read: true };
          },
        },
      ],
    });
    cleanups.push(async () => {
      await handle.stop();
      handle.dispose();
    });
    const result = await handle.completion;
    expect(admitted).toBeGreaterThan(0);
    expect(version).toBe(2);
    expect(remote.count()).toBe(1);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('MODEL_CONTEXT_STALE');
  }, 20000);

  it('checks the transport retry instead of reusing an admission obtained before a failed provider response', async () => {
    let version = 1;
    const remote = await provider((_count, response) => {
      version = 2;
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'Temporary provider failure' } }));
    });
    const directory = await mkdtemp(join(tmpdir(), 'pi-retry-boundary-'));
    const harness = new PiHarness({
      dataDir: directory,
      provider: 'deepseek',
      model: 'deepseek-flash',
      apiKey: 'local-retry-key',
      baseURL: remote.url,
    });
    const handle = await harness.start({
      taskId: 'task',
      assignmentId: 'run',
      prompt: 'Return a short result.',
      cwd: directory,
      beforeModelRequest: async () => {
        if (version !== 1) throw stale();
      },
    });
    cleanups.push(async () => {
      await handle.stop();
      handle.dispose();
    });
    const result = await handle.completion;
    expect(remote.count()).toBe(1);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('MODEL_CONTEXT_STALE');
  }, 20000);

  it('reports a fenced controlled Worker as recoverably interrupted rather than failed', async () => {
    let version = 1;
    const remote = await provider((count, response) => {
      sse(
        response,
        count === 1
          ? { name: 'mcp__x_agent__get_resource', arguments: { resource: 'files:inbox/source.txt' } }
          : undefined,
      );
      if (count === 1) version = 2;
    });
    const directory = await mkdtemp(join(tmpdir(), 'pi-gateway-boundary-'));
    const input = join(directory, 'input');
    await mkdir(input);
    await writeFile(join(input, 'source.txt'), 'Actual source bytes');
    const bridge: WorkerBridge = {
      beforeModelRequest: async () => {
        if (version !== 1) throw stale();
      },
      checkActive: async () => true,
      requestMemory: async () => [],
      proposeLearning: async () => ({ id: 'candidate', state: 'pending' }),
      delegate: async () => ({ id: 'child', state: 'requested' }),
    };
    const gateway = new PiWorkerGateway({
      nodeId: 'host',
      dataDir: directory,
      resources: { input },
      artifactRoot: join(directory, 'artifacts'),
      modelProfiles: {
        default: {
          provider: 'deepseek',
          model: 'deepseek-flash',
          apiKey: 'local-gateway-key',
          baseURL: remote.url,
        },
      },
      bridge,
    });
    cleanups.push(() => gateway.close());
    const run = spec();
    await gateway.start(run);
    const observation = await until(async () => {
      const value = await gateway.observe(run.assignmentId, run.placement);
      return value.report ? value : undefined;
    });
    expect(remote.count()).toBe(1);
    expect(observation.state).toBe('interrupted');
    expect(observation.report?.outcome).toBe('interrupted');
    expect(observation.report?.error).toContain('MODEL_CONTEXT_STALE');
    expect(observation.report?.sources?.[0]?.text).toBe('Actual source bytes');
  }, 20000);

  it('does not send a provider request when the authority cannot be reached', async () => {
    const remote = await provider((_count, response) => sse(response));
    const directory = await mkdtemp(join(tmpdir(), 'pi-offline-boundary-'));
    const harness = new PiHarness({
      dataDir: directory,
      provider: 'deepseek',
      model: 'deepseek-flash',
      apiKey: 'local-offline-key',
      baseURL: remote.url,
    });
    const handle = await harness.start({
      taskId: 'task',
      assignmentId: 'run',
      prompt: 'Return a result.',
      cwd: directory,
      beforeModelRequest: async () => {
        throw new Error('Authority unavailable');
      },
    });
    cleanups.push(async () => {
      await handle.stop();
      handle.dispose();
    });
    const result = await handle.completion;
    expect(remote.count()).toBe(0);
    expect(result.status).toBe('failed');
    expect(result.error).toContain('Authority unavailable');
  }, 20000);
});
