import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { expect } from 'vitest';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { PiWorkerGateway } from '../../src/runtime/adapters/execution/pi-gateway.js';
import { PiHarness } from '../../src/adapters/harness/pi.js';
import type { WorkerGateway, WorkerObservation } from '../../src/kernel/execution/contracts.js';

export const textOf = (value: any): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((item) => item.text ?? '').join('\n')
      : JSON.stringify(value ?? '');
export function toolWork(body: any, kind: 'job' | 'subagent') {
  for (const message of [...body.messages].reverse()) {
    if (message.role !== 'tool') continue;
    try {
      const result = JSON.parse(textOf(message.content));
      const work = result.work ?? result;
      if (work.kind === kind && work.id) return work;
    } catch {}
  }
}
export function nativeAnswer(
  response: ServerResponse,
  count: number,
  result: string | { name: string; args: unknown },
) {
  const call = typeof result !== 'string';
  const delta = call
    ? {
        role: 'assistant',
        tool_calls: [
          {
            index: 0,
            id: 'lifecycle-call-' + count,
            type: 'function',
            function: { name: result.name, arguments: JSON.stringify(result.args) },
          },
        ],
      }
    : { role: 'assistant', content: result };
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.write(
    'data: ' +
      JSON.stringify({
        id: 'lifecycle-' + count,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta, finish_reason: null }],
      }) +
      '\n\n',
  );
  response.end(
    'data: ' +
      JSON.stringify({
        id: 'lifecycle-' + count,
        object: 'chat.completion.chunk',
        choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
      }) +
      '\n\ndata: [DONE]\n\n',
  );
}
export async function eventually<T>(
  read: () => T | undefined | Promise<T | undefined>,
  label: string,
  timeout = 25000,
): Promise<T> {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const result = await read();
    if (result !== undefined) return result;
    await new Promise((done) => setTimeout(done, 20));
  }
  throw Error('Lifecycle integration timed out: ' + label);
}
export async function lifecycleFixture(options: {
  remote: boolean;
  respond: (body: any, response: ServerResponse, count: number) => void;
  accept: (input: any) => boolean;
}) {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-lifecycle-node-'));
  const nodeId = options.remote ? 'edge' : 'host',
    workspace = join(root, 'workspace'),
    agentDir = join(root, 'agent'),
    workerDir = join(root, 'worker');
  await Promise.all([mkdir(workspace), mkdir(agentDir), mkdir(join(root, 'input'))]);
  const payloads: any[] = [];
  const provider = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const value = JSON.parse(body);
    payloads.push(value);
    options.respond(value, response, payloads.length);
  });
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done));
  const address = provider.address();
  if (!address || typeof address === 'string') throw Error('No model fixture port');
  const profiles = {
    default: {
      id: 'default',
      revision: '1',
      agentDir,
      workspaceDir: workspace,
      mcp: false,
      managedWork: { jobs: true, subagents: true },
    },
  };
  const models = {
    default: {
      provider: 'deepseek',
      model: 'deepseek-flash',
      apiKey: 'local-lifecycle-fixture-only',
      baseURL: `http://127.0.0.1:${address.port}/v1`,
    },
  };
  let acceptanceCalls = 0;
  const inputCallbacks: string[] = [];
  const ownerToken = 'lifecycle-owner-private-token',
    nodeToken = 'lifecycle-node-private-token';
  // Device observation tasks are now real work. Keep their Host path deterministic;
  // only the independently configured execution node is under native integration test.
  const observationRuns = new Map<string, WorkerObservation>();
  const observationWorker: WorkerGateway = {
    capabilities: () => ({
      persistentSession: false,
      liveInput: false,
      structuredIssues: false,
      memoryRequest: false,
      learningProposal: false,
      cooperativeStop: true,
      detachable: true,
    }),
    start: async (spec) => {
      if (
        !spec.inputs.some((input) => input.role !== 'reference' && input.text.startsWith('Execution device '))
      )
        throw Error('Only device observations may use the isolated Host stub');
      observationRuns.set(spec.assignmentId, {
        assignmentId: spec.assignmentId,
        state: 'result',
        events: [],
        observedAt: new Date().toISOString(),
        report: {
          assignmentId: spec.assignmentId,
          epoch: spec.epoch,
          outcome: 'result',
          text: 'Device observation recorded; no action was requested.',
          artifacts: [],
          handledInputIds: spec.inputs.filter((input) => input.role !== 'reference').map((input) => input.id),
        },
      });
      return {
        commandId: spec.assignmentId,
        assignmentId: spec.assignmentId,
        stage: 'confirmed',
        scope: 'local_assignment',
      };
    },
    observe: async (id) =>
      observationRuns.get(id) ?? {
        assignmentId: id,
        state: 'unknown',
        events: [],
        observedAt: new Date().toISOString(),
      },
    deliverInput: async (id, _placement, input) => ({
      commandId: input.id,
      assignmentId: id,
      stage: 'delivered',
      scope: 'local_assignment',
    }),
    requestStop: async (id) => ({
      commandId: id,
      assignmentId: id,
      stage: 'confirmed',
      scope: 'local_assignment',
    }),
    detach: async (id) => ({ commandId: id, assignmentId: id, stage: 'confirmed', scope: 'local_tracking' }),
    pendingEffects: async () => false,
  };
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: 'lifecycle-agent',
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: ownerToken,
      X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: join(root, 'input'),
      X_AGENT_PROVIDER: 'fixture',
      X_AGENT_MODEL: 'fixture',
    }),
    {
      reviewReply: async input => input.text,
      decision: {
        decide: async () => ({ action: 'new', reason: 'Only explicitly created fixture Tasks' }),
      },
      ...(!options.remote
        ? {
            worker: (bridge: any) =>
              new PiWorkerGateway({
                nodeId,
                dataDir: workerDir,
                resources: { input: join(root, 'input'), artifacts: join(root, 'output') },
                artifactRoot: join(root, 'output'),
                modelProfiles: models,
                agentProfiles: profiles,
                bridge,
                harnessFactory: (config) => ({
                  start: (args) =>
                    new PiHarness(config).start({
                      ...args,
                      onInputReceipt: async (receipt) => {
                        inputCallbacks.push('begin ' + receipt.inputId + ' ' + receipt.stage);
                        try {
                          await args.onInputReceipt?.(receipt);
                          inputCallbacks.push('end ' + receipt.inputId + ' ' + receipt.stage);
                        } catch (error) {
                          inputCallbacks.push('error ' + String(error));
                          throw error;
                        }
                      },
                    }),
                }),
              }),
          }
        : { worker: () => observationWorker }),
    },
  );
  const app = createRuntimeHttp(runtime.api, ownerToken);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const owner = async (route: string, body: unknown) => {
    const response = await fetch(app.listeningOrigin + route, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ownerToken, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBeLessThan(300);
    return result;
  };
  let child: ChildProcess | undefined;
  let errors = '';
  const configFile = join(root, 'node-config.json');
  await writeFile(
    configFile,
    JSON.stringify({
      hostUrl: app.listeningOrigin,
      nodeId,
      token: nodeToken,
      dataDir: workerDir,
      resources: { input: join(root, 'input'), artifacts: join(root, 'output') },
      artifactRoot: join(root, 'output'),
      modelProfiles: models,
      agentProfiles: profiles,
      roles: ['tools', 'harness'],
      pollIntervalMs: 10,
    }),
    { mode: 0o600 },
  );
  const kill = async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const ended = once(child, 'exit');
      child.kill('SIGKILL');
      await ended;
    }
  };
  const startNode = () => {
    child = spawn(
      process.execPath,
      ['--import', 'tsx', resolve('tests/helpers/worker-lifecycle-node-process.ts'), configFile],
      { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    child.stderr!.on('data', (data) => {
      errors = (errors + String(data)).slice(-10000);
    });
  };
  if (options.remote) {
    await owner('/v1/nodes', {
      id: nodeId,
      token: nodeToken,
      roles: ['tools', 'harness'],
      harnesses: ['pi'],
      resources: ['input', 'artifacts'],
    });
    startNode();
    await eventually(
      () => (runtime.services.execution.online(nodeId) ? true : undefined),
      'independent node online',
    );
  }
  const tick = async () => {
    await runtime.api.tick();
  };
  const close = async () => {
    await Promise.all(
      ['release', 'release-job'].map((name) =>
        writeFile(join(workspace, name), 'fixture cleanup').catch(() => {}),
      ),
    );
    await new Promise((done) => setTimeout(done, 500));
    await kill();
    await app.close();
    await runtime.api.close();
    provider.closeAllConnections();
    await new Promise<void>((done) => provider.close(() => done()));
    const rel = relative(resolve(tmpdir()), resolve(root));
    if (!rel || isAbsolute(rel) || rel.startsWith('..') || !rel.startsWith('x-agent-lifecycle-node-'))
      throw Error('Unsafe fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  };
  const diagnostic = () =>
    JSON.stringify({
      errors,
      inputCallbacks,
      payloads: payloads.length,
      tail: payloads.slice(-2).map((body) => body.messages.slice(-3)),
      tasks: runtime.services.tasks.list(),
      runs: runtime.services.execution.listExecutions(),
      work: runtime.services.execution.listWork(),
    });
  return {
    root,
    nodeId,
    workspace,
    workerDir,
    agentDir,
    runtime,
    app,
    owner,
    payloads,
    tick,
    close,
    kill,
    startNode,
    acceptanceCalls: () => acceptanceCalls,
    diagnostic,
    modelURL: models.default.baseURL,
  };
}
export function nodeCommand(script: string) {
  const quote = (value: string) =>
    process.platform === 'win32'
      ? "'" + value.replaceAll("'", "''") + "'"
      : "'" + value.replaceAll("'", "'\\''") + "'";
  return (process.platform === 'win32' ? '& ' : '') + quote(process.execPath) + ' ' + quote(script);
}
