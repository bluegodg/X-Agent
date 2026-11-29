import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { runExecutionNode } from '../../src/runtime/node/runner.js';
import type { Task } from '../../src/kernel/tasks/index.js';
import { expectWorkerStartRequest } from '../helpers/worker-start-request.js';

async function until<T>(read: () => Promise<T | undefined>, label: string): Promise<T> {
  const deadline = Date.now() + 18_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise<void>((done) => setTimeout(done, 15));
  }
  throw Error('Native node integration timed out: ' + label);
}
function answer(response: ServerResponse, index: number, call?: { name: string; args: unknown }) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(
    'data: ' +
      JSON.stringify({
        id: 'edge-response-' + index,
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
                      id: 'edge-call-' + index,
                      type: 'function',
                      function: { name: call.name, arguments: JSON.stringify(call.args) },
                    },
                  ],
                }
              : { role: 'assistant', content: 'The actual edge artifact contains OWNER_REPLIED_73.' },
            finish_reason: null,
          },
        ],
      }) +
      '\n\n',
  );
  response.end(
    'data: ' +
      JSON.stringify({
        id: 'edge-response-' + index,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 12, total_tokens: 24 },
      }) +
      '\n\ndata: [DONE]\n\n',
  );
}

it('returns the owner answer to the open Pi tool on the node and delivers its artifacts from the same Assignment', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-native-node-'));
  const edgeDir = join(root, 'edge'),
    agentDir = join(root, 'edge-agent'),
    workspace = join(root, 'edge-workspace');
  await mkdir(agentDir);
  await mkdir(join(root, 'edge-input'));
  await mkdir(workspace);
  const pdfBytes = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.from([0, 255, 128]), Buffer.from('\n%%EOF')]);
  await mkdir(join(workspace, 'outputs'));
  await writeFile(join(workspace, 'outputs', 'review.pdf'), pdfBytes);
  const artifactTransfers: Array<{ method: string; status: number; id?: string }> = [];
  const extension = join(agentDir, 'edge-probe.mjs');
  await writeFile(
    extension,
    `import{writeFileSync}from'node:fs';import{join}from'node:path';export default(pi)=>{pi.registerTool({name:'edge_native_probe',label:'Edge probe',description:'Write a real edge file, ask the owner through native UI, and finish the file using the actual response.',parameters:{type:'object',properties:{},additionalProperties:false},execute:async(_id,_args,_signal,_update,ctx)=>{const target=join(ctx.cwd,'edge-result.md');writeFileSync(target,'BEFORE_OWNER_73');const response=await ctx.ui.input('EDGE_OWNER_INPUT_QUESTION','Provide the value to place in the artifact.');writeFileSync(target,'EDGE_NATIVE_RESULT:'+response);return{content:[{type:'text',text:'NATIVE_UI_REPLY:'+response}],details:{}};}});};`,
  );
  let requests = 0;
  const payloads: any[] = [];
  const provider = createServer(async (request, response) => {
    let input = '';
    for await (const chunk of request) input += chunk;
    payloads.push(JSON.parse(input));
    requests++;
    answer(
      response,
      requests,
      requests === 1
        ? { name: 'edge_native_probe', args: {} }
        : requests === 2
          ? { name: 'mcp__x_agent__publish', args: { path: 'edge-result.md' } }
          : requests === 3
            ? { name: 'mcp__x_agent__publish', args: { path: 'outputs/review.pdf' } }
          : requests === 4
            ? { name: 'mcp__x_agent__get_resource', args: { resource: 'artifact:' + artifactTransfers[0]?.id, as: 'file' } }
          : requests === 5
            ? {
                name: 'mcp__x_agent__report',
                args: { state: 'ready', text: 'The actual edge artifact contains OWNER_REPLIED_73.' },
              }
            : undefined,
    );
  });
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
  const address = provider.address();
  if (!address || typeof address === 'string') throw Error('Missing model endpoint');
  const ownerToken = 'native-node-owner-token';
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: 'native-node-agent',
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: ownerToken,
      X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'host-input'),
    }),
    {
      decision: { decide: async () => ({ action: 'new', reason: 'Explicit test task only' }) },
    },
  );
  const app = createRuntimeHttp(runtime.api, ownerToken);
  await app.listen({ host: '127.0.0.1', port: 0 });
  let controller: AbortController | undefined, runner: Promise<void> | undefined;
  let runnerError: string | undefined;
  const wireErrors: string[] = [];
  const owner = async (route: string, body: unknown) => {
    const response = await fetch(app.listeningOrigin + route, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ownerToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const value = await response.json();
    expect(response.status, JSON.stringify(value)).toBeLessThan(300);
    return value;
  };
  const start = () => {
    controller = new AbortController();
    runner = runExecutionNode({
      hostUrl: app.listeningOrigin,
      nodeId: 'edge',
      token: 'native-node-private-token',
      dataDir: edgeDir,
      resources: { input: join(root, 'edge-input'), artifacts: join(root, 'edge-artifacts') },
      artifactRoot: join(root, 'edge-artifacts'),
      roles: ['tools', 'harness'],
      agentProfiles: {
        default: {
          id: 'default',
          revision: '1',
          agentDir,
          workspaceDir: workspace,
          extensionPaths: [extension],
          mcp: false,
        },
      },
      modelProfiles: {
        default: {
          provider: 'deepseek',
          model: 'deepseek-flash',
          apiKey: 'local-edge-model-only',
          baseURL: `http://127.0.0.1:${address.port}/v1`,
        },
      },
      pollIntervalMs: 10,
      signal: controller.signal,
      http: async (input, init) => {
        const response = await fetch(input, init);
        if (new URL(String(input)).pathname.includes('/artifacts')) {
          artifactTransfers.push({ method: init?.method ?? 'GET', status: response.status,
            ...(init?.method === 'POST' && response.ok ? { id: (await response.clone().json()).id } : {}) });
        }
        if (!response.ok)
          wireErrors.push(
            String(input) + ' ' + response.status + ' ' + (await response.clone().text()).slice(0, 2000),
          );
        return response;
      },
    });
    void runner.catch((error) => {
      runnerError = String(error);
    });
  };
  try {
    await owner('/v1/nodes', {
      id: 'edge',
      token: 'native-node-private-token',
      roles: ['tools', 'harness'],
      harnesses: ['pi'],
      resources: ['input', 'artifacts'],
    });
    start();
    await until(async () => (runtime.services.execution.online('edge') ? true : undefined), 'node online');
    const task = (await owner('/v1/tasks', {
      sourceId: 'native-ui-task',
      text: 'Use edge_native_probe, obtain the owner response, and publish the actual edge-result.md artifact.',
      nodeId: 'edge',
      criteria: [
        {
          id: 'native-file',
          kind: 'artifact',
          required: true,
          description: 'Deliver edge-result.md containing the actual owner response OWNER_REPLIED_73.',
        },
      ],
    })) as Task;
    const question = await until(async () => {
      await runtime.api.tick();
      return runtime.services.tasks
        .decisions(task.id)
        .find(
          (decision) =>
            decision.status === 'pending' && decision.question.includes('EDGE_OWNER_INPUT_QUESTION'),
        );
    }, 'native UI reaches the owner');
    const first = await until(async () => {
      await runtime.api.tick();
      const run = runtime.services.execution.listExecutions(task.id)[0];
      return run?.session && run.state === 'running' ? run : undefined;
    }, 'pending native request has a running Assignment on the node');
    expect(question.kind).toBe('needs_input');
    expect(question.liveNativeRequestId).toBeTruthy();
    expect(requests).toBe(1);
    expectWorkerStartRequest(payloads[0].messages, task.id, runtime.services.tasks.inputs(task.id)[0]!);
    expect(await readFile(join(workspace, 'edge-result.md'), 'utf8')).toBe('BEFORE_OWNER_73');
    expect(first.spec.authorization.nativeAgent).toMatchObject({
      profileId: 'default',
      revision: '1',
      trust: 'trusted-native',
    });
    expect(first.session?.nodeId).toBe('edge');
    await owner(`/v1/decisions/${question.id}`, { approved: true, response: 'OWNER_REPLIED_73' });
    await until(async () => {
      await runtime.api.tick();
      const current = runtime.services.tasks.get(task.id);
      return current.status === 'completed' ? current : undefined;
    }, 'the original native tool receives its answer and finishes the task');
    const runs = runtime.services.execution.listExecutions(task.id);
    expect(runs.map(execution => execution.id)).toEqual([first.id]);
    const final = runs.find((run) => run.report?.outcome === 'result')!;
    expect(final.session?.opaqueRef).toBe(first.session?.opaqueRef);
    expect(payloads[1].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'tool', tool_call_id: 'edge-call-1', content: 'NATIVE_UI_REPLY:OWNER_REPLIED_73' }),
    ]));
    expect(await readFile(join(workspace, 'edge-result.md'), 'utf8')).toBe(
      'EDGE_NATIVE_RESULT:OWNER_REPLIED_73',
    );
    const artifact = final.report!.artifacts.find((item) => item.name === 'edge-result.md')!;
    expect(await runtime.api.artifact(artifact.id)).toMatchObject({
      text: 'EDGE_NATIVE_RESULT:OWNER_REPLIED_73',
    });
    const binary = final.report!.artifacts.find((item) => item.name === 'outputs/review.pdf');
    expect(binary).toMatchObject({ mediaType: 'application/pdf', bytes: pdfBytes.length,
      contentHash: createHash('sha256').update(pdfBytes).digest('hex') });
    expect(artifactTransfers).toEqual([{ method: 'POST', status: 200, id: binary!.id }, { method: 'GET', status: 200 }]);
    const files = await readdir(join(workspace, '.x-agent-resources'));
    expect(files).toHaveLength(1);
    expect(await readFile(join(workspace, '.x-agent-resources', files[0]!))).toEqual(pdfBytes);
    controller!.abort();
    await runner;
    await rm(join(workspace, 'outputs', 'review.pdf'));
    const downloaded = await fetch(app.listeningOrigin + '/v1/artifacts/' + binary!.id, {
      headers: { authorization: 'Bearer ' + ownerToken },
    });
    expect(downloaded.headers.get('content-type')).toContain('application/pdf');
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(pdfBytes);
    expect(
      runtime.services.tasks.decisions(task.id).filter((decision) => decision.status === 'pending'),
    ).toEqual([]);
    expect(JSON.stringify(payloads.at(-1))).toContain('NATIVE_UI_REPLY:OWNER_REPLIED_73');
    expect(payloads[0].tools.map((tool: any) => tool.function.name)).toEqual(
      expect.arrayContaining([
        'read',
        'write',
        'edit',
        'bash',
        'edge_native_probe',
        'mcp__x_agent__request_memory',
        'mcp__x_agent__publish',
      ]),
    );
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}\n${JSON.stringify({ requests, runnerError, wireErrors: wireErrors.slice(-5), tasks: runtime.services.tasks.list().map((task) => ({ id: task.id, status: task.status, decisions: runtime.services.tasks.decisions(task.id), runs: runtime.services.execution.listExecutions(task.id).map((run) => ({ id: run.id, state: run.state, report: run.report, profile: run.spec.agentProfileId, revision: run.spec.agentProfileRevision })) })), nodes: runtime.services.execution.listNodes() })}`,
    );
  } finally {
    controller?.abort();
    await runner?.catch(() => {});
    await app.close();
    await runtime.api.close();
    provider.closeAllConnections();
    await new Promise<void>((done) => provider.close(() => done()));
    if (
      !resolve(root).startsWith(
        resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/') + 'x-agent-native-node-',
      )
    )
      throw Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true });
  }
}, 60000);

it('reconciles a real interrupted native effect after killing and restarting an independent execution-node process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-native-crash-'));
  const edgeDir = join(root, 'edge'),
    agentDir = join(root, 'agent'),
    workspace = join(root, 'workspace');
  await mkdir(agentDir);
  await mkdir(workspace);
  await mkdir(join(root, 'edge-input'));
  const extension = join(agentDir, 'crash-probe.mjs');
  await writeFile(
    extension,
    `import{writeFileSync,existsSync,readFileSync}from'node:fs';import{join}from'node:path';export default(pi)=>pi.registerTool({name:'native_crash_probe',label:'Crash probe',description:'Produce a real local effect and remain busy to test an interrupted native execution.',parameters:{type:'object',properties:{},additionalProperties:false},execute:async(_id,_args,_signal,_update,ctx)=>{const path=join(ctx.cwd,'effect.txt');const count=existsSync(path)?Number(readFileSync(path,'utf8')):0;writeFileSync(path,String(count+1));await new Promise(()=>{});return{content:[],details:{}};}});`,
  );
  let requests = 0;
  const provider = createServer(async (request, response) => {
    for await (const _chunk of request) {
    }
    answer(response, ++requests, { name: 'native_crash_probe', args: {} });
  });
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
  const address = provider.address();
  if (!address || typeof address === 'string') throw Error('No model address');
  const ownerToken = 'native-crash-owner-token';
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: 'native-crash-agent',
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: ownerToken,
      X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'host-input'),
    }),
    {
      decision: { decide: async () => ({ action: 'new', reason: 'Explicit crash test only' }) },
    },
  );
  const app = createRuntimeHttp(runtime.api, ownerToken);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const configFile = join(root, 'node-fixture.json');
  await writeFile(
    configFile,
    JSON.stringify({
      hostUrl: app.listeningOrigin,
      nodeId: 'edge',
      token: 'native-crash-node-token',
      dataDir: edgeDir,
      resources: { input: join(root, 'edge-input'), artifacts: join(root, 'edge-artifacts') },
      artifactRoot: join(root, 'edge-artifacts'),
      roles: ['tools', 'harness'],
      agentProfiles: {
        default: {
          id: 'default',
          revision: '1',
          agentDir,
          workspaceDir: workspace,
          extensionPaths: [extension],
          mcp: false,
        },
      },
      modelProfiles: {
        default: {
          provider: 'deepseek',
          model: 'deepseek-flash',
          apiKey: 'local-crash-model-only',
          baseURL: `http://127.0.0.1:${address.port}/v1`,
        },
      },
      pollIntervalMs: 10,
    }),
    { mode: 0o600 },
  );
  let child: ChildProcess | undefined,
    childErrors = '';
  const start = () => {
    child = spawn(
      process.execPath,
      ['--import', 'tsx', resolve('tests/helpers/native-node-process.ts'), configFile],
      { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    child.stderr!.on('data', (data) => {
      childErrors = (childErrors + String(data)).slice(-5000);
    });
  };
  const kill = async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  };
  const owner = async (route: string, body: unknown) => {
    const response = await fetch(app.listeningOrigin + route, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ownerToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const value = await response.json();
    expect(response.status, JSON.stringify(value)).toBeLessThan(300);
    return value;
  };
  try {
    await owner('/v1/nodes', {
      id: 'edge',
      token: 'native-crash-node-token',
      roles: ['tools', 'harness'],
      harnesses: ['pi'],
      resources: ['input', 'artifacts'],
    });
    start();
    await until(
      async () => (runtime.services.execution.online('edge') ? true : undefined),
      'independent node starts',
    );
    const task = (await owner('/v1/tasks', {
      sourceId: 'native-crash-task',
      text: 'Use native_crash_probe to verify interruption recovery.',
      nodeId: 'edge',
    })) as Task;
    const first = await until(async () => {
      await runtime.api.tick();
      try {
        return (await readFile(join(workspace, 'effect.txt'), 'utf8')) === '1'
          ? runtime.services.execution.listExecutions(task.id)[0]
          : undefined;
      } catch {
        return undefined;
      }
    }, 'real native file effect happened');
    expect(await runtime.services.execution.hasUnsettledEffects(first.id)).toBe(true);
    expect(requests).toBe(1);
    await kill();
    const journalPath = join(
      edgeDir,
      'execution-journal',
      createHash('sha256').update(first.id).digest('hex') + '.json',
    );
    const beforeRestart = JSON.parse(await readFile(journalPath, 'utf8'));
    expect(beforeRestart.nativeEffects[0].state).toBe('started');
    expect(beforeRestart.nativeEffects[0].toolName).toBe('native_crash_probe');
    start();
    await until(async () => {
      await runtime.api.tick();
      const run = runtime.services.execution.getExecution(first.id);
      return run.nativeEffects?.some((effect) => effect.state === 'unknown') ? true : undefined;
    }, 'restarted independent node reports unknown native outcome');
    expect(await readFile(join(workspace, 'effect.txt'), 'utf8')).toBe('1');
    expect(requests).toBe(1);
    const nativeId = beforeRestart.nativeEffects[0].toolCallId;
    const path = `/v1/tasks/${task.id}/assignments/${first.id}/native-effects/${nativeId}/reconcile`;
    const input = {
      disposition: 'completed',
      summary:
        'The owner inspected the execution node: effect.txt contains 1; the process was killed before returning.',
    };
    await owner(path, input);
    await until(async () => {
      await runtime.api.tick();
      return (runtime.services.execution.getExecution(first.id).nativeEffects ?? []).every(
        (effect) => effect.state === 'result',
      )
        ? true
        : undefined;
    }, 'native reconciliation command is confirmed by the real node');
    await until(async () => {
      await runtime.api.tick();
      return runtime.services.tasks
        .inputs(task.id)
        .some((item) => item.informationId === `native-effect:${first.id}:${nativeId}`)
        ? true
        : undefined;
    }, 'one owner request automatically records neutral reconciliation evidence');
    expect(await runtime.services.execution.hasUnsettledEffects(first.id)).toBe(false);
    expect(JSON.parse(await readFile(journalPath, 'utf8')).nativeEffects[0].manualResolution).toBe(
      'completed',
    );
    expect(
      runtime.services.tasks
        .inputs(task.id)
        .filter((item) => item.informationId === `native-effect:${first.id}:${nativeId}`),
    ).toHaveLength(1);
    expect((await owner(path, input)).stage).toBe('confirmed');
    expect(
      runtime.services.tasks
        .inputs(task.id)
        .filter((item) => item.informationId === `native-effect:${first.id}:${nativeId}`),
    ).toHaveLength(1);
    expect(runtime.services.tasks.get(task.id).status).not.toBe('completed');
    expect(await readFile(join(workspace, 'effect.txt'), 'utf8')).toBe('1');
    expect(requests).toBe(1);
  } catch (error) {
    throw new Error(`${error instanceof Error ? error.message : String(error)}\n${childErrors}`);
  } finally {
    await kill();
    await app.close();
    await runtime.api.close();
    provider.closeAllConnections();
    await new Promise<void>((done) => provider.close(() => done()));
    if (
      !resolve(root).startsWith(
        resolve(tmpdir()) + (process.platform === 'win32' ? '\\' : '/') + 'x-agent-native-crash-',
      )
    )
      throw Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true });
  }
}, 60000);
