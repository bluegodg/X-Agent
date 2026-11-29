import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { createNativeGateways } from '../../src/runtime/adapters/execution/native-gateways.js';
import type { DshAgentProfile } from '../../src/adapters/harness/dsh-types.js';
import type { WorkerBridge, WorkerGateway, WorkerObservation } from '../../src/kernel/execution/contracts.js';
import {
  createDshProviderFixture,
  waitForDshEvidence,
  type DshProviderRequest,
} from './dsh-provider-fixture.js';
import type { ServerResponse } from 'node:http';

/** Real native DSH and public Root/HTTP; only model responses and attribution are controlled. */
export async function createDshWorkerFixture(options: {
  remote?: boolean;
  respond(request: DshProviderRequest, response: ServerResponse): void | Promise<void>;
}) {
  const root = await mkdtemp(join(tmpdir(), 'x-dsh-worker-'));
  const workspace = join(root, 'workspace'),
    workerDir = join(root, 'worker'),
    input = join(root, 'input');
  await Promise.all([mkdir(workspace), mkdir(input)]);
  const provider = await createDshProviderFixture(options.respond);
  const nodeId = options.remote ? 'dsh-edge' : 'host';
  const profiles: Record<string, DshAgentProfile> = {
    default: {
      id: 'default',
      revision: 'dsh-fixture-1',
      dshHome: join(workerDir, 'home'),
      workspaceDir: workspace,
      profile: 'sdk',
      permissionPreset: 'danger-full-access',
      initializeTimeoutMs: 45_000,
    },
  };
  const profileFile = join(root, 'dsh-profiles.json');
  await writeFile(profileFile, JSON.stringify({ profiles }), { mode: 0o600 });
  const models = {
    default: {
      provider: 'deepseek',
      model: 'deepseek-flash',
      apiKey: 'local-dsh-model-fixture',
      baseURL: provider.baseURL,
    },
  };
  const ownerToken = 'dsh-fixture-owner-private-token',
    nodeToken = 'dsh-fixture-node-private-token';
  let owned: ReturnType<typeof createNativeGateways> | undefined;
  const runtime = await createRuntime(
    runtimeConfig({
      X_AGENT_ID: 'dsh-fixture-agent',
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: ownerToken,
      X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
      X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
      X_AGENT_READ_ROOT: input,
      X_AGENT_DSH_ENABLED: 'true',
      X_AGENT_DSH_PROFILES_FILE: profileFile,
    }),
    {
      reviewReply: async input => input.text,
      decision: {
        decide: async () => ({ action: 'new', reason: 'Only explicit native DSH verification Tasks' }),
      },
      worker: (bridge: WorkerBridge): WorkerGateway => {
        // Only DSH is under native integration test. Device observation Tasks use
        // a deterministic local gateway, so inherited user model credentials
        // cannot start unrelated cloud-backed Pi sessions.
        const observationRuns = new Map<string, WorkerObservation>();
        owned = createNativeGateways({
          nodeId: 'host',
          dataDir: options.remote ? join(root, 'host-native') : workerDir,
          artifactRoot: join(root, 'output'),
          resources: { input, artifacts: join(root, 'output') },
          modelProfiles: models,
          agentProfiles: {
            default: { id: 'default', revision: '1', agentDir: join(root, 'pi'), mcp: false },
          },
          dshProfiles: profiles,
          bridge,
        });
        const native = owned;
        return {
          capabilities: (placement) =>
            placement.harness === 'pi'
              ? {
                  persistentSession: false,
                  liveInput: false,
                  structuredIssues: false,
                  memoryRequest: false,
                  learningProposal: false,
                  cooperativeStop: true,
                  detachable: true,
                }
              : native.capabilities(placement),
          start: async (spec) => {
            if (spec.placement.harness !== 'pi') return native.start(spec);
            if (
              !spec.inputs.some((input) => input.role !== 'reference' && input.text.startsWith('Execution device '))
            )
              throw new Error('Only device observation Tasks may use the isolated Pi stub');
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
                handledInputIds: spec.inputs
                  .filter((input) => input.role !== 'reference')
                  .map((input) => input.id),
              },
            });
            return {
              commandId: spec.assignmentId,
              assignmentId: spec.assignmentId,
              stage: 'confirmed',
              scope: 'local_assignment',
            };
          },
          observe: async (id, placement) => observationRuns.get(id) ?? native.observe(id, placement),
          deliverInput: async (id, placement, input) =>
            placement.harness !== 'pi'
              ? native.deliverInput(id, placement, input)
              : { commandId: input.id, assignmentId: id, stage: 'delivered', scope: 'local_assignment' },
          requestStop: async (id, placement) =>
            placement.harness !== 'pi'
              ? native.requestStop(id, placement)
              : { commandId: id, assignmentId: id, stage: 'confirmed', scope: 'local_assignment' },
          detach: async (id, placement) =>
            placement.harness !== 'pi'
              ? native.detach(id, placement)
              : { commandId: id, assignmentId: id, stage: 'confirmed', scope: 'local_tracking' },
          pendingEffects: (id, placement) =>
            placement.harness === 'pi' ? Promise.resolve(false) : native.pendingEffects(id, placement),
          reconcileNativeTool: (id, placement, tool, disposition) =>
            native.reconcileNativeTool(id, placement, tool, disposition),
          controlWork: (id, placement, control) => native.controlWork(id, placement, control),
        };
      },
    },
  );
  const app = createRuntimeHttp(runtime.api, ownerToken);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const owner = async (route: string, body?: unknown) => {
    const response = await fetch(app.listeningOrigin + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        authorization: 'Bearer ' + ownerToken,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = await response.json();
    if (!response.ok)
      throw new Error(`DSH fixture owner ${route}: ${response.status} ${JSON.stringify(value)}`);
    return value as any;
  };
  const configFile = join(root, 'node.json');
  await writeFile(
    configFile,
    JSON.stringify({
      hostUrl: app.listeningOrigin,
      nodeId,
      token: nodeToken,
      dataDir: workerDir,
      resources: { input, artifacts: join(root, 'output') },
      artifactRoot: join(root, 'output'),
      modelProfiles: models,
      dshProfiles: profiles,
      roles: ['tools', 'harness'],
      pollIntervalMs: 20,
    }),
    { mode: 0o600 },
  );
  let child: ChildProcess | undefined;
  let nodeErrors = '';
  const killNode = async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  };
  const startNode = () => {
    child = spawn(
      process.execPath,
      ['--import', 'tsx', resolve('tests/helpers/dsh-node-process.ts'), configFile],
      { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'], cwd: process.cwd() },
    );
    child.stderr!.on('data', (value) => {
      nodeErrors = (nodeErrors + String(value)).slice(-16_000);
    });
  };
  if (options.remote) {
    await owner('/v1/nodes', {
      id: nodeId,
      token: nodeToken,
      roles: ['tools', 'harness'],
      resources: ['input', 'artifacts'],
      harnesses: ['pi', 'dsh'],
      agentProfiles: [
        { harness: 'dsh', id: 'default', revision: 'dsh-fixture-1' },
        { harness: 'pi', id: 'default', revision: '1' },
      ],
    });
    startNode();
    await waitForDshEvidence(
      () => (runtime.services.execution.online(nodeId) ? true : undefined),
      'independent DSH node online',
    );
  }
  const close = async () => {
    await writeFile(join(workspace, 'release'), 'cleanup').catch(() => {});
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exited,
        new Promise((resolve) => {
          timer = setTimeout(resolve, 15_000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      await killNode();
    }
    await app.close();
    await runtime.api.close();
    await owned?.close();
    await provider.close();
    const rel = relative(resolve(tmpdir()), resolve(root));
    if (!rel || isAbsolute(rel) || rel.startsWith('..') || !rel.startsWith('x-dsh-worker-'))
      throw new Error('Unsafe DSH fixture cleanup');
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  };
  return {
    root,
    workspace,
    workerDir,
    input,
    runtime,
    app,
    owner,
    provider,
    profileFile,
    profiles,
    nodeId,
    close,
    killNode,
    startNode,
    tick: () => runtime.api.tick(),
    independentAssessments: () =>
      runtime.services.tasks
        .list()
        .flatMap((task) => (runtime.api.task(task.id) as { assessments: unknown[] }).assessments),
    diagnostic: () =>
      JSON.stringify({
        nodeErrors,
        modelFailures: provider.failures,
        requestCount: provider.requests.length,
        tail: provider.requests
          .slice(-2)
          .map((request) => JSON.stringify(request.body.messages?.slice(-3)).slice(-4000)),
        tasks: runtime.services.tasks.list(),
        runs: runtime.services.execution.listExecutions().map((run) => ({
          id: run.id,
          state: run.state,
          contextInvalidated: run.contextInvalidated,
          report: run.report?.text,
          session: run.session,
          nativeEffects: run.nativeEffects,
        })),
        work: runtime.services.execution.listWork(),
      }),
    read: (name: string) => readFile(join(workspace, name), 'utf8'),
  };
}
