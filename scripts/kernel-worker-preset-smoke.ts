import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';
import type { WorkerCatalogEntry } from '../src/runtime/worker-catalog.js';
import type { WorkerPresetSnapshot } from '../src/kernel/shared/worker-preset.js';
import type { AssignmentExecution } from '../src/kernel/execution/contracts.js';

// Use only the selected CLI's configured provider and an isolated task/workspace.
const harness = process.argv[2];
if (harness !== 'codex' && harness !== 'claude') throw Error('Select codex or claude');
const remote = process.argv[3] === 'remote';
const root = resolve('.x-agent-next/verification', 'worker-preset-' + harness + '-' + Date.now());
const token = randomUUID();
const marker = 'hello-' + randomUUID().slice(0, 8);
const nodeId = remote ? 'work-pc' : 'host';
await mkdir(root, { recursive: true });
if (harness === 'claude' && process.env.X_AGENT_SMOKE_CLAUDE_DEEPSEEK === 'true') {
  if (!process.env.DEEPSEEK_API_KEY) throw Error('DeepSeek test credential is unavailable');
  process.env.ANTHROPIC_AUTH_TOKEN = process.env.DEEPSEEK_API_KEY;
  process.env.ANTHROPIC_BASE_URL = 'https://api.deepseek.com/anthropic';
  for (const family of ['SONNET', 'OPUS', 'HAIKU'])
    process.env['ANTHROPIC_DEFAULT_' + family + '_MODEL'] = 'deepseek-flash';
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude-home');
}
const config = runtimeConfig({
  X_AGENT_TOKEN: token,
  X_AGENT_ID: 'test-' + randomUUID(),
  X_AGENT_OWNER_ID: 'owner-' + randomUUID(),
  X_AGENT_NEXT_DATA_DIR: join(root, 'host'),
  X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
  X_AGENT_READ_ROOT: join(root, 'input'),
  X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'results'),
  X_AGENT_CODEX_ENABLED: String(!remote && harness === 'codex'),
  X_AGENT_CLAUDE_ENABLED: String(!remote && harness === 'claude'),
  X_AGENT_CODEX_BINARY: process.env.X_AGENT_CODEX_BINARY,
  X_AGENT_CLAUDE_BINARY: process.env.X_AGENT_CLAUDE_BINARY,
});
const runtime = await createRuntime(config);
const app = createRuntimeHttp(runtime.api, token);
const url = await app.listen({ host: '127.0.0.1', port: 0 });
let node: ReturnType<typeof spawn> | undefined;
let nodeExit: Promise<unknown> | undefined;
const evidence: Record<string, unknown> = {
  harness,
  nodeId,
  root,
  realRouter: true,
  realWorker: true,
  marker,
  ok: false,
};
async function post(path: string, payload: object) {
  const response = await fetch(url + path, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = await response.json();
  if (!response.ok) throw Error(path + ' ' + response.status + ' ' + JSON.stringify(json));
  return json;
}
try {
  if (remote) {
    const nodeToken = randomUUID();
    await post('/v1/nodes', {
      id: nodeId,
      token: nodeToken,
      roles: ['harness', 'tools'],
      harnesses: [harness],
      resources: ['input', 'artifacts'],
    });
    node = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        "import {executionNodeMain} from './src/runtime/node/main.ts';process.on('message',()=>process.emit('SIGINT'));await executionNodeMain();process.disconnect();",
      ],
      {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
        windowsHide: true,
        env: {
          ...process.env,
          X_AGENT_HOST_URL: url,
          X_AGENT_NODE_TOKEN: nodeToken,
          X_AGENT_NODE_ID: nodeId,
          X_AGENT_NODE_DATA_DIR: join(root, 'device'),
          X_AGENT_NODE_READ_ROOT: config.readRoot,
          X_AGENT_NODE_WRITE_ROOT: config.artifactRoot,
          X_AGENT_NODE_DSH_ENABLED: 'false',
          X_AGENT_NODE_CODEX_ENABLED: String(harness === 'codex'),
          X_AGENT_NODE_CLAUDE_ENABLED: String(harness === 'claude'),
        },
      },
    );
    nodeExit = once(node, 'exit');
    evidence.nodeProcessId = node.pid;
    evidence.hostProcessId = process.pid;
  }
  await post('/v1/nodes/' + nodeId + '/worker-catalog/refresh', {});
  let entry: WorkerCatalogEntry | undefined;
  for (let i = 0; i < 250; i++) {
    const { nodes } = runtime.api.snapshot() as {
      nodes: Array<{ id: string; workerCatalog: WorkerCatalogEntry[] }>;
    };
    entry = nodes.find((n) => n.id === nodeId)?.workerCatalog.find((e) => e.harness === harness);
    if (entry) break;
    await sleep(250);
  }
  evidence.discovery = entry;
  assert.equal(entry?.status, 'ready');
  if (remote) {
    // Let the separate device-online event route under the original default before selecting the
    // welcome task's preset. Its result must never count as the requested owner's delivery.
    await runtime.api.tick();
    evidence.existingTasksBeforePreset = runtime.services.tasks.list().map((task) => task.id);
  }
  const model = process.env.X_AGENT_SMOKE_MODEL
    ? entry!.models.find((m) => m.id === process.env.X_AGENT_SMOKE_MODEL)
    : entry!.models.find((m) => m.id === (harness === 'claude' ? 'sonnet' : 'gpt-5.4-mini')) ?? entry!.models[0];
  assert(model, 'Requested model is not in this node catalog');
  const preset = (await post('/v1/worker-presets', {
    name: 'Concise welcome',
    harness,
    nodeId,
    agentProfileId: 'default',
    model: model.id,
    ...(model.efforts?.includes('low') && { effort: 'low' }),
    style: 'Use one short sentence when possible.',
    defaultForOwner: true,
  })) as WorkerPresetSnapshot;
  evidence.preset = preset;
  await post('/v1/messages', {
    sourceId: randomUUID(),
    text: 'Write a one-sentence welcome containing the exact code ' + marker + '.',
  });
  const started = Date.now();
  let completed = false;
  while (Date.now() - started < 180000) {
    await runtime.api.tick();
    const task = runtime.services.tasks.list().find((candidate) => candidate.goal.includes(marker));
    if (task) {
      const details = runtime.api.task(task.id) as {
        deliveredResults: Array<{ text: string; replyId: string; deliveryState: string }>;
        assignments: Array<{ execution?: AssignmentExecution }>;
      };
      const execution = details.assignments.at(-1)?.execution;
      evidence.task = {
        id: task.id,
        status: task.status,
        preset: task.workerPreset,
        placement: execution?.placement,
        session: execution?.session,
        report: execution?.report && {
          outcome: execution.report.outcome,
          text: execution.report.text,
          issue: execution.report.issue,
        },
        inputs: execution?.inputs,
        activity: execution?.activity,
        deliveredResults: details.deliveredResults,
      };
      if (
        task.status === 'completed' &&
        details.deliveredResults.some((d) => d.text.includes(marker) && d.deliveryState === 'acknowledged')
      ) {
        assert.equal(task.workerPreset?.revision, preset.revision);
        assert.equal(execution?.placement.nodeId, nodeId);
        assert.equal(execution?.placement.harness, harness);
        assert(execution?.session);
        assert(execution.inputs?.some((x) => x.stage === 'covered' || x.stage === 'read'));
        assert.equal(execution.report?.outcome, 'result');
        assert(
          details.deliveredResults.some(
            (d) => d.replyId && d.text.includes(marker) && d.deliveryState === 'acknowledged',
          ),
        );
        completed = true;
        break;
      }
      if (['idle', 'failed', 'waiting_decision', 'cancelled', 'waiting_input'].includes(task.status)) break;
    }
    await sleep(150);
  }
  assert(completed, 'Owner did not receive a completed ready result');
  evidence.ok = true;
} catch (error) {
  evidence.error = String(error);
  process.exitCode = 1;
} finally {
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(join(root, 'evidence.json'), evidence.ok);
  if (node?.connected) node.send('close');
  if (node && nodeExit) {
    const timer = setTimeout(() => node?.kill(), 12000);
    timer.unref();
    try {
      await nodeExit;
    } finally {
      clearTimeout(timer);
    }
  }
  await app.close();
  await runtime.api.close();
}
