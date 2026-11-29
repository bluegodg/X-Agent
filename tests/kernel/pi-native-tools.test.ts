import { createHash } from 'node:crypto';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PiWorkerGateway, type PiGatewayOptions } from '../../src/runtime/adapters/execution/pi-gateway.js';
import {
  classifyNativeTool,
  nativeResultText,
  readNativeArtifact,
} from '../../src/runtime/adapters/execution/pi-native-tools.js';
import { MAX_ARTIFACT_BYTES, type AssignmentExecutionSpec, type WorkerObservation } from '../../src/kernel/execution/contracts.js';
import type { WorkerReport, WorkerStart } from '../../src/adapters/harness/types.js';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function directory() {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-native-tools-'));
  cleanup.push(async () => {
    if (
      !resolve(root).startsWith(
        resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/') + 'x-agent-native-tools-',
      )
    )
      throw Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true });
  });
  return root;
}
function answer(response: ServerResponse, count: number, call?: { name: string; args: unknown }) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(
    'data: ' +
      JSON.stringify({
        id: 'native-response-' + count,
        object: 'chat.completion.chunk',
        choices: [
          {
            index: 0,
            delta: call
              ? {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: 'native-call-' + count,
                      type: 'function',
                      function: { name: call.name, arguments: JSON.stringify(call.args) },
                    },
                  ],
                }
              : { role: 'assistant', content: 'Native execution verified.' },
            finish_reason: null,
          },
        ],
      }) +
      '\n\n',
  );
  response.end(
    'data: ' +
      JSON.stringify({
        id: 'native-response-' + count,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
      }) +
      '\n\ndata: [DONE]\n\n',
  );
}
async function model(handler: (body: any, response: ServerResponse, count: number) => void) {
  const bodies: any[] = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const body = JSON.parse(text);
    bodies.push(body);
    handler(body, response, bodies.length);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No model address');
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
  });
  return { url: 'http://127.0.0.1:' + address.port + '/v1', bodies };
}
function spec(overrides: Partial<AssignmentExecutionSpec> = {}): AssignmentExecutionSpec {
  return {
    taskId: 'native-task',
    workerId: 'worker',
    assignmentId: 'assignment-1',
    epoch: 1,
    placement: { nodeId: 'host', harness: 'pi' },
    modelProfileId: 'default',
    agentProfileId: 'default',
    agentProfileRevision: 'test-1',
    criteria: ['Actual file contains final result'],
    inputs: [
      {
        id: 'initial-request',
        text: 'Use the full native Agent, publish the actual result, and report to the Router.',
      },
    ],
    memory: [],
    authorization: {
      readResources: ['input'],
      writeResources: ['artifacts'],
      httpOrigins: [],
      allowMemory: true,
      allowLearning: true,
      allowDelegation: false,
      externalPeers: [],
      nativeAgent: { profileId: 'default', revision: 'test-1', trust: 'trusted-native' },
    },
    ...overrides,
  };
}
async function options(root: string, url = 'http://127.0.0.1:1/v1'): Promise<PiGatewayOptions> {
  await mkdir(join(root, 'input'), { recursive: true });
  await mkdir(join(root, 'agent'), { recursive: true });
  return {
    nodeId: 'host',
    dataDir: join(root, 'data'),
    resources: { input: join(root, 'input') },
    artifactRoot: join(root, 'artifacts'),
    modelProfiles: { default: { apiKey: 'local-native-model-fixture', baseURL: url } },
    agentProfiles: {
      default: {
        id: 'default',
        revision: 'test-1',
        agentDir: join(root, 'agent'),
        mcp: false,
        settings: { defaultTools: ['+powershell'] },
      },
    },
    bridge: {
      checkActive: async () => true,
      beforeNativeTool: async (run) => {
        if (!run.authorization.nativeAgent)
          throw Object.assign(Error('Authorize the native profile'), {
            code: 'NATIVE_INTERACTION_REQUIRED',
            decisionId: 'native-permission',
            question: 'Authorize the native profile',
            interactionKind: 'scope',
          });
      },
      afterNativeTool: async () => {},
      requestMemory: async () => [],
      proposeLearning: async () => ({ id: 'candidate', state: 'pending' }),
      delegate: async () => ({ id: 'collab', state: 'requested' }),
    },
  };
}
async function settled(gateway: PiWorkerGateway, run: AssignmentExecutionSpec): Promise<WorkerObservation> {
  for (let i = 0; i < 1200; i++) {
    const observed = await gateway.observe(run.assignmentId, run.placement);
    if (observed.report) return observed;
    await new Promise<void>((done) => setTimeout(done, 10));
  }
  throw Error('Native Pi did not settle');
}

describe('native Pi execution boundary', () => {
  it('classifies declared effects and actual recipients without guessing shell semantics', () => {
    expect(
      classifyNativeTool({ toolCallId: 'shell', toolName: 'bash', input: { command: 'curl example.test' } })
        .effect,
    ).toBe('process');
    expect(
      classifyNativeTool(
        { toolCallId: 'mail', toolName: 'mcp__mail__send', input: { message: { to: ['peer-b', 'peer-a'] } } },
        [
          {
            pattern: 'mcp__mail__*',
            effect: 'external',
            recipientIds: ['peer-a'],
            recipientArgument: 'message.to',
          },
        ],
      ),
    ).toMatchObject({ effect: 'external', recipientIds: ['peer-a', 'peer-b'] });
    expect(classifyNativeTool({ toolCallId: 'other', toolName: 'extension_probe', input: {} }).effect).toBe(
      'opaque',
    );
  });
  it('reads exact text and binary bytes, keeping only oversized files on the node', async () => {
    const root = await directory();
    await writeFile(join(root, 'out.md'), 'ACTUAL_73');
    expect(await readNativeArtifact(root, 'out.md')).toMatchObject({
      kind: 'text',
      text: 'ACTUAL_73',
      contentHash: createHash('sha256').update('ACTUAL_73').digest('hex'),
    });
    await writeFile(join(root, 'out.bin'), Buffer.from([0, 1, 255]));
    expect(await readNativeArtifact(root, 'out.bin')).toMatchObject({
      kind: 'bytes', bytes: 3, content: Buffer.from([0, 1, 255]), mediaType: 'application/octet-stream',
    });
    await truncate(join(root, 'out.bin'), MAX_ARTIFACT_BYTES + 1);
    expect(await readNativeArtifact(root, 'out.bin')).toMatchObject({ kind: 'native-reference', bytes: MAX_ARTIFACT_BYTES + 1 });
    await expect(readNativeArtifact(root, '../outside.md')).rejects.toThrow();
    expect(
      nativeResultText({
        toolCallId: 'r',
        toolName: 'read',
        input: {},
        isError: false,
        content: [
          { type: 'text', text: 'MODEL_SAW_73' },
          { type: 'image', data: 'secret-binary' },
        ],
      }),
    ).toBe('MODEL_SAW_73');
  });
  it('runs actual native read/write/edit and a script, publishes real artifacts, and resumes its native Session', async () => {
    const root = await directory();
    const shell = process.platform === 'win32' ? 'powershell' : 'bash';
    const calls = [
      { name: 'write', args: { path: 'outputs/notes.txt', content: 'REAL_NATIVE_41' } },
      { name: 'read', args: { path: 'outputs/notes.txt' } },
      { name: 'edit', args: { path: 'outputs/notes.txt', oldText: '41', newText: '42' } },
      {
        name: 'write',
        args: {
          path: 'workflow.mjs',
          content:
            "import {readFileSync,writeFileSync} from 'node:fs'; writeFileSync('result.md',readFileSync('outputs/notes.txt','utf8')+' SCRIPT_EXECUTED'); console.log('SCRIPT_REAL_8921');",
        },
      },
      { name: shell, args: { command: 'node workflow.mjs', timeout: 10 } },
      { name: 'mcp__x_agent__publish', args: { path: 'result.md' } },
      {
        name: 'mcp__x_agent__report',
        args: { state: 'ready', text: 'The real script produced result.md from the edited source.' },
      },
    ];
    const provider = await model((_body, response, count) => answer(response, count, calls[count - 1]));
    const gateway = new PiWorkerGateway(await options(root, provider.url));
    cleanup.push(() => gateway.close());
    const first = spec();
    await gateway.start(first);
    const result = await settled(gateway, first);
    expect(result.report!.outcome, JSON.stringify(result.report)).toBe('result');
    expect(result.report!.artifacts.find((artifact) => artifact.name === 'result.md')?.text).toBe(
      'REAL_NATIVE_42 SCRIPT_EXECUTED',
    );
    expect(
      result.report!.artifacts.find((artifact) => /(?:^|[\\/])notes\.txt$/.test(artifact.name))?.text,
    ).toBe('REAL_NATIVE_42');
    expect(result.report!.artifacts.some((artifact) => artifact.name === 'workflow.mjs')).toBe(false);
    expect(
      result.report!.sources!.some(
        (source) => source.resource.startsWith('native-tool:') && source.text.includes('REAL_NATIVE_41'),
      ),
    ).toBe(true);
    expect(result.nativeEffects!.map((effect) => effect.toolName)).toEqual([
      'write',
      'read',
      'edit',
      'write',
      shell,
    ]);
    expect(result.nativeEffects!.every((effect) => effect.state === 'result')).toBe(true);
    expect(await gateway.pendingEffects(first.assignmentId, first.placement)).toBe(false);
    const names = provider.bodies[0].tools.map((tool: any) => tool.function.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'read',
        'write',
        'edit',
        'bash',
        'mcp__x_agent__get_resource',
        'mcp__x_agent__request_memory',
        'mcp__x_agent__report',
        'mcp__x_agent__publish',
      ]),
    );
    expect(names).not.toContain('mcp__x_agent__read');
    expect(names).not.toContain('mcp__x_agent__get_task_resource');
    const next = spec({
      assignmentId: 'assignment-2',
      epoch: 2,
      session: result.session,
      inputs: [{ id: 'continue-request', text: 'Continue the same native Session.' }],
    });
    await gateway.start(next);
    const resumed = await settled(gateway, next);
    expect(resumed.session!.opaqueRef).toBe(result.session!.opaqueRef);
    expect(JSON.stringify(provider.bodies.at(-1))).toContain('SCRIPT_REAL_8921');
  }, 30000);
  it('blocks native effects without a grant and preserves a Router issue rather than executing the write', async () => {
    const root = await directory();
    const provider = await model((_body, response, count) =>
      answer(response, count, {
        name: 'write',
        args: { path: 'must-not-exist.txt', content: 'UNAUTHORIZED' },
      }),
    );
    const gateway = new PiWorkerGateway(await options(root, provider.url));
    cleanup.push(() => gateway.close());
    const run = spec();
    delete run.authorization.nativeAgent;
    await gateway.start(run);
    const observed = await settled(gateway, run);
    expect(observed.report!.outcome).toBe('paused');
    expect(observed.report!.issue).toMatchObject({ id: 'native-permission', kind: 'needs_decision' });
    expect(observed.nativeEffects).toEqual([]);
    const workspace = join(
      root,
      'data',
      'pi-workspaces',
      createHash('sha256').update(run.taskId).digest('hex'),
    );
    await expect(readFile(join(workspace, 'must-not-exist.txt'))).rejects.toThrow();
  }, 30000);
  it('continues normal native reads beyond the bounded report evidence excerpt', async () => {
    const root = await directory();
    const workspace = join(root, 'workspace');
    await mkdir(workspace);
    await writeFile(join(workspace, 'source.txt'), 'NATIVE_MANY_READS_42');
    const provider = await model((_body, response, count) =>
      answer(response, count, count <= 18 ? { name: 'read', args: { path: 'source.txt' } } : undefined),
    );
    const config = await options(root, provider.url);
    config.agentProfiles!.default!.workspaceDir = workspace;
    const gateway = new PiWorkerGateway(config);
    cleanup.push(() => gateway.close());
    const run = spec();
    await gateway.start(run);
    const result = await settled(gateway, run);
    expect(result.report!.outcome).toBe('result');
    expect(result.report!.sources).toHaveLength(16);
    expect(result.nativeEffects).toHaveLength(18);
    expect(result.events.some((event) => event.text?.includes('bounded report evidence'))).toBe(true);
    expect(provider.bodies).toHaveLength(19);
  }, 30000);
  it('lets the native Agent choose another action after an explicitly rejected tool request', async () => {
    const root = await directory();
    const calls = [
      { name: 'write', args: { path: 'denied.md', content: 'MUST_NOT_WRITE' } },
      { name: 'write', args: { path: 'outputs/allowed.md', content: 'NORMAL_ALTERNATIVE_73' } },
    ];
    const provider = await model((_body, response, count) => answer(response, count, calls[count - 1]));
    const config = await options(root, provider.url);
    const before = config.bridge.beforeNativeTool!;
    config.bridge.beforeNativeTool = async (run, call) => {
      await before(run, call);
      if (call.input.path === 'denied.md')
        throw Object.assign(Error('The owner rejected this action; use an allowed alternative.'), {
          code: 'NATIVE_INTERACTION_REQUIRED',
          disposition: 'rejected',
          interactionKind: 'disclosure',
          decisionId: 'previous-rejection',
          question: 'The owner rejected this action; use an allowed alternative.',
        });
    };
    const gateway = new PiWorkerGateway(config);
    cleanup.push(() => gateway.close());
    const run = spec();
    await gateway.start(run);
    const result = await settled(gateway, run);
    expect(result.report!.outcome).toBe('result');
    expect(result.report!.issue).toBeUndefined();
    expect(
      result.report!.artifacts.find((artifact) => /(?:^|[\\/])allowed\.md$/.test(artifact.name))?.text,
    ).toBe('NORMAL_ALTERNATIVE_73');
    expect(result.nativeEffects).toHaveLength(1);
    expect(result.nativeEffects![0].toolCallId).toBe('native-call-2');
    expect(JSON.stringify(provider.bodies[1])).toContain('owner rejected');
  }, 30000);
  it('rejects a stale local profile revision before starting a native Session', async () => {
    const root = await directory();
    const config = await options(root);
    config.agentProfiles!.default!.revision = 'different-runtime-revision';
    const gateway = new PiWorkerGateway(config);
    cleanup.push(() => gateway.close());
    await expect(gateway.start(spec())).rejects.toMatchObject({ code: 'NOT_STARTED' });
  });
  it('stops an actual native script and can continue its retained Session without replaying the stopped command', async () => {
    const root = await directory();
    const workspace = join(root, 'workspace');
    await mkdir(workspace);
    await writeFile(
      join(workspace, 'waiting.mjs'),
      "import{writeFileSync}from'node:fs';writeFileSync('started.txt','STARTED_REAL_481');setTimeout(()=>writeFileSync('completed.txt','UNEXPECTED_REPLAY'),8000);",
    );
    const shell = process.platform === 'win32' ? 'powershell' : 'bash';
    const calls = [
      { name: shell, args: { command: 'node waiting.mjs', timeout: 15 } },
      { name: 'read', args: { path: 'started.txt' } },
      {
        name: 'mcp__x_agent__report',
        args: { state: 'ready', text: 'Continued without repeating the cancelled process.' },
      },
    ];
    const provider = await model((_body, response, count) => answer(response, count, calls[count - 1]));
    const config = await options(root, provider.url);
    config.agentProfiles!.default!.workspaceDir = workspace;
    const gateway = new PiWorkerGateway(config);
    cleanup.push(() => gateway.close());
    const first = spec();
    await gateway.start(first);
    let started = false;
    for (let i = 0; i < 400; i++) {
      try {
        await readFile(join(workspace, 'started.txt'));
        started = true;
        break;
      } catch {
        await new Promise<void>((done) => setTimeout(done, 10));
      }
    }
    expect(started).toBe(true);
    expect((await gateway.requestStop(first.assignmentId, first.placement)).stage).toBe('confirmed');
    const stopped = await settled(gateway, first);
    expect(stopped.report!.outcome).toBe('stopped');
    expect(provider.bodies).toHaveLength(1);
    await expect(readFile(join(workspace, 'completed.txt'))).rejects.toThrow();
    if (await gateway.pendingEffects(first.assignmentId, first.placement))
      await gateway.reconcileNativeTool(first.assignmentId, first.placement, 'native-call-1', 'completed');
    const next = spec({
      assignmentId: 'assignment-2',
      epoch: 2,
      session: stopped.session,
      inputs: [{ id: 'read-started', text: 'Read started.txt; do not repeat the stopped process.' }],
    });
    await gateway.start(next);
    const resumed = await settled(gateway, next);
    expect(resumed.report!.outcome, JSON.stringify(resumed.report)).toBe('result');
    expect(resumed.session!.opaqueRef).toBe(stopped.session!.opaqueRef);
    expect(resumed.nativeEffects!.map((effect) => effect.toolName)).toEqual(['read']);
    await expect(readFile(join(workspace, 'completed.txt'))).rejects.toThrow();
  }, 30000);
  it('persists returned native output and artifacts before a failing Router result hook', async () => {
    const root = await directory();
    const provider = await model((_body, response, count) =>
      answer(
        response,
        count,
        count === 1
          ? {
              name: 'write',
              args: { path: 'outputs/saved.md', content: 'ACTUAL_WRITE_BEFORE_BRIDGE_FAILURE_73' },
            }
          : undefined,
      ),
    );
    const config = await options(root, provider.url);
    let reports = 0;
    config.bridge.afterNativeTool = async () => {
      if (++reports === 1) throw Error('Temporary Router result reporting failure');
    };
    const gateway = new PiWorkerGateway(config);
    cleanup.push(() => gateway.close());
    const run = spec();
    await gateway.start(run);
    const result = await settled(gateway, run);
    expect(result.report!.outcome).toBe('result');
    expect(provider.bodies).toHaveLength(2);
    expect(reports).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(provider.bodies[1].messages)).toContain('Successfully wrote');
    expect(JSON.stringify(provider.bodies[1].messages)).not.toContain('could not record the tool result');
    expect(result.nativeEffects![0].state).toBe('result');
    expect(result.report!.artifacts[0].text).toBe('ACTUAL_WRITE_BEFORE_BRIDGE_FAILURE_73');
    const journal = JSON.parse(
      await readFile(
        join(
          root,
          'data',
          'execution-journal',
          createHash('sha256').update(run.assignmentId).digest('hex') + '.json',
        ),
        'utf8',
      ),
    );
    expect(journal.nativeEffects[0].resultText).toContain('saved.md');
    expect(journal.nativeEffects[0].isError).toBe(false);
  }, 30000);
  it('keeps native cwd local to its Harness, while resource reads still go to the chosen tool node', async () => {
    const root = await directory();
    const config = await options(root);
    await writeFile(join(root, 'input', 'source.txt'), 'HOST_SHADOW_DO_NOT_READ');
    let input!: WorkerStart;
    let finish!: (report: WorkerReport) => void;
    config.harnessFactory = () => ({
      start: async (start) => {
        input = start;
        return {
          sessionRef: join(root, 'session.jsonl'),
          completion: new Promise<WorkerReport>((done) => {
            finish = done;
          }),
          addInput: async () => ({ delivery: 'queued' }),
          stop: async () => finish({ status: 'stopped', text: '', sessionRef: '' }),
          dispose: async () => {},
        };
      },
    });
    config.bridge.executeTool = async (_run, tool) => {
      expect(tool.name).toBe('read_file');
      return { content: 'REMOTE_REAL_SOURCE_93' };
    };
    const gateway = new PiWorkerGateway(config);
    cleanup.push(() => gateway.close());
    const run = spec({ placement: { nodeId: 'host', toolNodeId: 'device', harness: 'pi' } });
    await gateway.start(run);
    expect(resolve(input.cwd!)).not.toBe(resolve(join(root, 'input')));
    expect(
      await input
        .tools!.find((tool) => tool.name === 'get_resource')!
        .execute({ resource: 'files:inbox/source.txt' }),
    ).toMatchObject({ text: 'REMOTE_REAL_SOURCE_93' });
    finish({ status: 'completed', text: 'remote read', sessionRef: '' });
    expect((await settled(gateway, run)).report!.sources![0]).toMatchObject({
      nodeId: 'device',
      text: 'REMOTE_REAL_SOURCE_93',
    });
  });
  it('shares an in-flight native stop and retries explicitly after a rejected stop without confirming it', async () => {
    const config = await options(await directory());
    const run = spec();
    let report!: (value: WorkerReport) => void;
    const completion = new Promise<WorkerReport>((resolve) => {
      report = resolve;
    });
    let rejectFirst!: (error: Error) => void;
    const first = new Promise<void>((_, reject) => {
      rejectFirst = reject;
    });
    let entered!: () => void;
    const inStop = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let calls = 0;
    const gateway = new PiWorkerGateway({
      ...config,
      harnessFactory: () => ({
        start: async () => ({
          sessionRef: 'controlled-session',
          completion,
          addInput: async () => ({ delivery: 'queued' }),
          stop: async () => {
            calls++;
            if (calls === 1) {
              entered();
              return first;
            }
            report({ status: 'stopped', text: '', sessionRef: 'controlled-session' });
          },
          dispose: () => {},
        }),
      }),
    });
    cleanup.push(() => gateway.close());
    await gateway.start(run);
    try {
      const both = Promise.allSettled([
        gateway.requestStop(run.assignmentId, run.placement),
        gateway.requestStop(run.assignmentId, run.placement),
      ]);
      await inStop;
      expect((await gateway.observe(run.assignmentId, run.placement)).report).toBeUndefined();
      rejectFirst(Error('Native stop temporarily unavailable'));
      const results = await both;
      expect(calls).toBe(1);
      for (const result of results)
        expect(result).toMatchObject({
          status: 'rejected',
          reason: Error('Native stop temporarily unavailable'),
        });
      const observed = await gateway.observe(run.assignmentId, run.placement);
      expect(observed.state).not.toBe('stopped');
      expect(observed.report).toBeUndefined();
      await expect(gateway.requestStop(run.assignmentId, run.placement)).resolves.toMatchObject({
        assignmentId: run.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
        state: 'stopped',
      });
      expect(calls).toBe(2);
    } finally {
      report({ status: 'stopped', text: '', sessionRef: 'controlled-session' });
    }
  });
  it('does not replay an interrupted native intent after restart and requires explicit outcome reconciliation', async () => {
    const root = await directory();
    const config = await options(root);
    const run = spec();
    const journal = join(
      root,
      'data',
      'execution-journal',
      createHash('sha256').update(run.assignmentId).digest('hex') + '.json',
    );
    await mkdir(join(root, 'data', 'execution-journal'), { recursive: true });
    await writeFile(
      journal,
      JSON.stringify({
        version: 1,
        spec: run,
        state: 'running',
        inputs: [],
        events: [],
        nativeEffects: [
          {
            toolCallId: 'unfinished',
            toolName: 'bash',
            input: { command: 'opaque command' },
            effect: 'process',
            state: 'started',
            startedAt: new Date().toISOString(),
          },
        ],
      }),
    );
    const gateway = new PiWorkerGateway(config);
    cleanup.push(() => gateway.close());
    const observed = await gateway.observe(run.assignmentId, run.placement);
    expect(observed.state).toBe('paused');
    expect(observed.nativeEffects![0].state).toBe('unknown');
    expect(observed.report!.issue!.sourceRefs).toContain(`native-call:${run.assignmentId}:unfinished`);
    expect(await gateway.pendingEffects(run.assignmentId, run.placement)).toBe(true);
    expect((await gateway.requestStop(run.assignmentId, run.placement)).stage).toBe('accepted');
    await gateway.reconcileNativeTool(run.assignmentId, run.placement, 'unfinished', 'not_executed');
    expect(await gateway.pendingEffects(run.assignmentId, run.placement)).toBe(false);
    expect(JSON.parse(await readFile(journal, 'utf8')).nativeEffects[0].manualResolution).toBe(
      'not_executed',
    );
    await expect(
      gateway.reconcileNativeTool(run.assignmentId, run.placement, 'unfinished', 'completed'),
    ).rejects.toThrow('conflicts');
  });
});
