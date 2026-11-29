import { assignmentExecutions } from '../helpers/assignment-executions.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { createMemoryServices, type MemoryRepositories } from '../../src/kernel/memory/index.js';
import { TencentGenerationAdapter } from '../../src/runtime/adapters/memory/tencent.js';
import { TencentMemoryCoreAdapter } from '../../src/memory/tencent.js';
import type { AuthorizationScope } from '../../src/kernel/shared/ports.js';

type AnyRecord = Record<string, any>;
assert(
  process.env.DEEPSEEK_API_KEY,
  'Load model credentials through Node env-file flags; no env file contents are read',
);
const base = resolve('.analysis/benchmark-20261117/memory-communication');
const root = join(base, `run-${Date.now()}`);
await mkdir(root, { recursive: true });
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const token = randomUUID() + randomUUID();
const hostToken = randomUUID() + randomUUID();
const corePath = resolve('.analysis/tencent-runtime-2002196f/MemoryCore');
const secrets = [token, hostToken, process.env.DEEPSEEK_API_KEY].filter((value): value is string => !!value);
const redact = (value: string) =>
  secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value);
const cases = [
  {
    name: 'core-l0-isolation',
    criteria: [
      'Real Tencent process healthy',
      'Actual L0 readback, BM25 and logical-Agent isolation',
      'Session deletion verified',
    ],
  },
  {
    name: 'generation-correction-withdrawal',
    criteria: [
      'Actual Core projection and isolated generation replacement',
      'Late old-generation write cannot enter current retrieval',
      'Withdrawal effective and projected',
    ],
  },
  {
    name: 'router-pi-online-memory',
    criteria: [
      'Ordinary authenticated HTTP message reaches real Router/Pi',
      'Worker consumes bound Q memory and reports the unique learned marker',
      'Actual native usage and final delivery',
    ],
  },
  {
    name: 'router-pi-offline-core',
    criteria: [
      'Owned Core actually stopped',
      'Local learning remains durable; real Router/Pi work and delivery continue',
      'Core outage visible and projection remains pending',
    ],
  },
  {
    name: 'core-restart-maintenance-replay',
    criteria: [
      'Restart same isolated Core data on same owned port',
      'Pending Host projection catches up and current fact is searchable',
      'No user or model resampling',
    ],
  },
  {
    name: 'two-host-parallel-collaboration',
    criteria: [
      'Two independent Host processes and HTTP communication',
      'Ordinary message creates main Task; explicit owner delegation is recorded',
      'Real second-Host Pi result returns and is consumed by main Worker; original Task completes',
    ],
  },
];
const plan = {
  frozenAt: new Date().toISOString(),
  entry: resolve('scripts/benchmark/memory-communication-live.ts'),
  cases,
  policy: {
    samples: 1,
    maximumCaseMs: 150000,
    noProductionChanges: true,
    personalCorePortExcluded: 8431,
    realIm: false,
  },
  layers: {
    memory: 'Real Core L0/BM25; deterministic domain integrity probes',
    routerWorker: 'Real configured provider and Pi; no Runtime overrides',
    extraction: 'Core L1-L3 LLM/embedding disabled explicitly; quality unmeasured',
  },
};
await writeFile(join(root, 'plan.json'), JSON.stringify(plan, null, 2));
await writeFile(join(base, 'plan.json'), JSON.stringify({ ...plan, currentRun: root }, null, 2));
await writeFile(join(root, 'script.ts.txt'), await readFile(new URL(import.meta.url), 'utf8'));
async function sourceHashes(directory: string): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(result, await sourceHashes(path));
    else result[path] = hash(await readFile(path));
  }
  return result;
}
const evidence: AnyRecord = {
  startedAt: new Date().toISOString(),
  root,
  ok: false,
  plan,
  cases: [],
  sourceHashes: await sourceHashes(resolve('src')),
  actualCore: true,
  coreLlmExtractionEnabled: false,
  realRouter: true,
  realPiWorker: true,
  fixtureModels: false,
  personalCoreUsed: false,
  personalHostUsed: false,
  externalImUsed: false,
};
const save = () => writeFile(join(root, 'evidence.json'), redact(JSON.stringify(evidence, null, 2)) + '\n');
await save();
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
async function until<T>(
  label: string,
  read: () => Promise<T | undefined> | T | undefined,
  milliseconds = 90000,
): Promise<T> {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await pause(150);
  }
  throw Error('Timed out: ' + label);
}
async function runCase(name: string, work: (c: AnyRecord) => Promise<void>) {
  const definition = cases.find((item) => item.name === name)!;
  const record: AnyRecord = { ...definition, ok: false, startedAt: new Date().toISOString(), evidence: {} };
  evidence.cases.push(record);
  await save();
  try {
    await work(record);
    record.ok = true;
  } catch (error) {
    record.error = redact(error instanceof Error ? (error.stack ?? error.message) : String(error));
  }
  record.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ name, ok: record.ok, error: record.error?.split('\n').slice(0, 2) }));
}
async function freePort() {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert(address && typeof address !== 'string');
  await new Promise<void>((done) => server.close(() => done()));
  assert.notEqual(address.port, 8431);
  return address.port;
}
const corePort = await freePort();
const coreUrl = `http://127.0.0.1:${corePort}`;
const coreData = join(root, 'core-data');
const configPath = join(root, 'core.yaml');
await writeFile(
  configPath,
  `deployMode: standalone\nstateBackend: local\nserver:\n  host: 127.0.0.1\n  port: ${corePort}\ndata:\n  baseDir: ${JSON.stringify(coreData)}\nllm:\n  baseUrl: http://127.0.0.1:1\n  apiKey: ''\n  model: disabled-verification\nmemory:\n  capture:\n    enabled: false\n  extraction:\n    enabled: false\n  llm:\n    enabled: false\n  embedding:\n    provider: none\n  bm25:\n    enabled: true\n    language: zh\n  pipeline:\n    everyNConversations: 1000000\n    enableWarmup: false\n    l1IdleTimeoutSeconds: 86400\nworker:\n  pollMs: 1000\n  concurrency: 1\n`,
);
await writeFile(
  join(root, 'isolation.json'),
  JSON.stringify({ corePath, coreUrl, coreData, configPath }, null, 2),
);
let coreChild: ChildProcess | undefined;
let coreLogs = '',
  coreErrors = '',
  coreLaunch = 0;
async function startCore() {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'Path',
    'SystemRoot',
    'WINDIR',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'ComSpec',
    'HOMEDRIVE',
    'HOMEPATH',
  ])
    if (process.env[key]) env[key] = process.env[key];
  Object.assign(env, {
    TDAI_GATEWAY_CONFIG: configPath,
    TDAI_GATEWAY_HOST: '127.0.0.1',
    TDAI_GATEWAY_PORT: String(corePort),
    TDAI_DATA_DIR: coreData,
    TDAI_METADATA_SQLITE_BASE_DIR: join(coreData, 'metadata'),
    TDAI_GATEWAY_API_KEY: token,
    TDAI_LLM_API_KEY: '',
    TDAI_LLM_BASE_URL: 'http://127.0.0.1:1',
    TDAI_LLM_MODEL: 'disabled-verification',
    TDAI_SKILL_ENABLED: 'false',
  });
  coreChild = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('scripts/benchmark/memory-communication-core-process.mjs'), root],
    { cwd: corePath, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
  );
  coreLaunch++;
  coreChild.stdout?.on('data', (value) => {
    coreLogs += String(value);
  });
  coreChild.stderr?.on('data', (value) => {
    coreErrors += String(value);
  });
  evidence.coreProcesses ??= [];
  evidence.coreProcesses.push({ pid: coreChild.pid, launch: coreLaunch, at: new Date().toISOString() });
  await until(
    'Owned isolated Core online',
    async () => {
      if (coreChild?.exitCode !== null) throw Error('Core exited: ' + coreErrors.slice(-1000));
      try {
        return (await direct.health()).available ? true : undefined;
      } catch {
        return undefined;
      }
    },
    45000,
  );
}
async function stopChild(child: ChildProcess, message: string) {
  if (child.exitCode !== null) return;
  const ended = new Promise<void>((done) => child.once('exit', () => done()));
  child.send?.({ type: message });
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      ended,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Owned child graceful stop timed out')), 10000);
      }),
    ]);
  } catch {
    child.kill();
    await ended;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
const identity = {
  agentId: `memory-bench-${randomUUID().slice(0, 8)}`,
  ownerId: `owner-${randomUUID().slice(0, 8)}`,
};
const direct = new TencentMemoryCoreAdapter({
  baseUrl: coreUrl,
  apiKey: token,
  ownerId: identity.ownerId,
  logicalAgentId: identity.agentId,
  serviceId: 'benchmark-isolated',
  timeoutMs: 1500,
});
let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
let app: ReturnType<typeof createRuntimeHttp> | undefined;
let database: KernelDatabase | undefined;
const hosts: Array<{
  child: ChildProcess;
  id: string;
  token: string;
  url: string;
  api: (path: string, body?: unknown) => Promise<any>;
  directory: string;
  logs: () => string;
}> = [];
async function http(url: string, auth: string, path: string, body?: unknown) {
  const started = Date.now();
  const response = await fetch(url + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${auth}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const value = await response.json();
  evidence.http ??= [];
  evidence.http.push({
    url,
    path,
    method: body === undefined ? 'GET' : 'POST',
    status: response.status,
    elapsedMs: Date.now() - started,
  });
  assert(response.ok, path + ' HTTP ' + response.status);
  return value as any;
}
async function auditNative(path: string) {
  assert(path.startsWith(root), 'Native evidence must stay isolated');
  const text = await readFile(path, 'utf8');
  const rows = text
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return {
    path,
    sha256: hash(text),
    lines: rows.length,
    tools: rows.flatMap((row, i) =>
      row.message?.role === 'assistant'
        ? (row.message.content ?? [])
            .filter((content: any) => content.type === 'toolCall')
            .map((content: any) => ({
              line: i + 1,
              name: content.name,
              id: content.id,
              arguments: content.arguments,
            }))
        : [],
    ),
    usage: rows.filter((row) => row.message?.usage).map((row) => row.message.usage),
  };
}
try {
  evidence.coreSource = {
    path: corePath,
    commit: execFileSync('git', ['-C', corePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    files: Object.fromEntries(
      await Promise.all(
        ['src/gateway/server.ts', 'src/gateway/config.ts', 'package-lock.json'].map(async (path) => [
          path,
          hash(await readFile(join(corePath, path))),
        ]),
      ),
    ),
  };
  await runCase('core-l0-isolation', async (c) => {
    await startCore();
    const marker = 'L0_' + randomUUID();
    const text = JSON.stringify({ text: `Synthetic quartz record ${marker}` });
    const accepted = await direct.add('direct-l0', text);
    const rows = await direct.query('direct-l0');
    const hits = await direct.search(marker);
    assert(rows.some((row) => accepted.includes(row.id) && row.content === text));
    assert(hits.some((hit) => hit.content === text));
    const other = new TencentMemoryCoreAdapter({
      baseUrl: coreUrl,
      apiKey: token,
      ownerId: identity.ownerId,
      logicalAgentId: identity.agentId + '-other',
      serviceId: 'benchmark-isolated',
      timeoutMs: 1500,
    });
    assert.equal((await other.search(marker)).length, 0);
    await direct.deleteSession('direct-l0');
    assert.equal((await direct.query('direct-l0')).length, 0);
    c.evidence = {
      coreUrl,
      corePid: coreChild?.pid,
      health: await direct.health(),
      accepted,
      rows,
      hits,
      logicalAgentIsolation: true,
      actualDelete: true,
    };
  });
  await runCase('generation-correction-withdrawal', async (c) => {
    database = new KernelDatabase(join(root, 'generation.sqlite'));
    const repositories: MemoryRepositories = {
      facts: database.repository('memory_facts'),
      versions: database.repository('memory_versions'),
      candidates: database.repository('learning_candidates'),
      deliveries: database.repository('memory_deliveries'),
      disclosures: database.repository('disclosures'),
      generations: database.repository('projection_generations'),
      projections: database.repository('memory_projections'),
      invalidations: database.repository('memory_invalidations'),
      state: database.repository('memory_state'),
    };
    const core = new TencentGenerationAdapter({
      baseUrl: coreUrl,
      apiKey: token,
      ownerId: identity.ownerId,
      logicalAgentId: identity.agentId + '-generation',
      serviceId: 'benchmark-isolated',
      timeoutMs: 1500,
    });
    const memory = createMemoryServices({
      repositories,
      uow: database,
      identity,
      clock: { now: () => new Date().toISOString() },
      ids: { next: randomUUID },
      hash,
      core,
    });
    const authorization: AuthorizationScope = {
      id: 'benchmark',
      revision: 1,
      actorId: identity.ownerId,
      readScopes: [],
      writeScopes: [],
      allowedPeers: [],
      allowedAudience: [],
      allowMemory: true,
      allowRetention: true,
      allowExternal: false,
      allowedNodes: ['host'],
    };
    const principal = { id: identity.ownerId, kind: 'owner' as const, verified: true };
    const proposed = {
      source: 'owner' as const,
      principal,
      authorization,
      key: 'benchmark.language',
      text: 'Synthetic reports use Chinese.',
      sourceRefs: ['benchmark:one'],
      explicit: true,
    };
    memory.gateway.submitCandidate(proposed);
    await memory.maintenance.flush();
    const original = memory.knowledge.state().activeGenerationId!;
    assert(original);
    assert((await core.search(original, 'Chinese')).some((hit) => hit.content.includes('Chinese')));
    memory.gateway.submitCandidate({
      ...proposed,
      text: 'Synthetic reports use English.',
      sourceRefs: ['benchmark:two'],
    });
    const replacement = await until('Correction generation activated', async () => {
      await memory.maintenance.flush();
      const active = memory.knowledge.state().activeGenerationId;
      return active && active !== original ? active : undefined;
    });
    assert.equal(repositories.generations.get(original)?.state, 'retired');
    const marker = 'LATE_' + randomUUID();
    await core.add(original, 'late-old-scope', marker);
    assert(!(await core.search(replacement, marker)).some((hit) => hit.content.includes(marker)));
    memory.knowledge.forget(proposed.key, principal);
    await until('Withdrawal generation activated', async () => {
      await memory.maintenance.flush();
      return memory.knowledge.state().activeGenerationId !== replacement ? true : undefined;
    });
    assert.equal(memory.knowledge.currentFacts().length, 0);
    c.evidence = {
      original,
      replacement,
      final: memory.knowledge.state(),
      generations: repositories.generations.list(),
      operations: repositories.projections.list(),
      lateMarker: marker,
    };
  });
  const api = (path: string, body?: unknown) => http(app!.listeningOrigin, hostToken, path, body);
  await runCase('router-pi-online-memory', async (c) => {
    await mkdir(join(root, 'inbox'), { recursive: true });
    runtime = await createRuntime(
      runtimeConfig({
        X_AGENT_ID: identity.agentId,
        X_AGENT_OWNER_ID: identity.ownerId,
        X_AGENT_TOKEN: hostToken,
        X_AGENT_NEXT_PORT: '0',
        X_AGENT_NEXT_DATA_DIR: join(root, 'host-state'),
        X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
        X_AGENT_READ_ROOT: join(root, 'inbox'),
        X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'host-artifacts'),
        X_AGENT_PI_AGENT_DIR: join(root, 'pi-agent'),
        X_AGENT_WORKER_HARNESS: 'pi',
        X_AGENT_MEMORY_URL: coreUrl,
        X_AGENT_MEMORY_TOKEN: token,
        X_AGENT_MEMORY_SERVICE_ID: 'benchmark-isolated',
        X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
        X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
      }),
    );
    app = createRuntimeHttp(runtime.api, hostToken);
    await app.listen({ host: '127.0.0.1', port: 0 });
    const marker = 'QUARTZ_' + randomUUID().slice(0, 8);
    await api('/v1/memory', {
      key: 'benchmark.quartz',
      text: 'Synthetic benchmark.quartz project code is ' + marker + '.',
    });
    await until('Host online projection', async () => {
      await runtime!.api.tick();
      const state = runtime!.services.memory.knowledge.state();
      return state.activeGenerationId ? true : undefined;
    });
    const incoming = await api('/v1/messages', {
      sourceId: randomUUID(),
      threadId: randomUUID(),
      text: '请使用长期记忆中 benchmark.quartz 的项目代号回答，只输出该代号。不要读写文件、不要运行命令或联系外界。',
    });
    const task = await until('Real Router/Pi uses actual memory', async () => {
      await runtime!.api.tick();
      const info = runtime!.services.information.get(incoming.information.id);
      if (!info.taskId) return undefined;
      const view = runtime!.api.task(info.taskId) as any;
      return view.task.status === 'completed' ? view : undefined;
    });
    assert(task.task.result.text.includes(marker));
    assert(task.deliveredResults.length > 0);
    assert.deepEqual(task.assessments, []);
    const worker = await auditNative(assignmentExecutions(task).at(-1).session.opaqueRef);
    assert(worker.usage.some((usage: any) => usage.totalTokens > 0));
    c.evidence = {
      marker,
      informationId: incoming.information.id,
      task,
      worker,
      coordinator: runtime.services.coordinator.snapshot(),
      snapshot: runtime.api.snapshot(),
    };
    assert(
      c.evidence.coordinator.turns.some(
        (turn: any) => turn.key.startsWith('routing:') && turn.state === 'completed' && turn.nativeRef,
      ),
    );
  });
  await runCase('router-pi-offline-core', async (c) => {
    assert(runtime && app, 'Online Host required');
    assert(coreChild);
    await stopChild(coreChild, 'stop-isolated-core');
    let unavailable = false;
    try {
      unavailable = !(await direct.health()).available;
    } catch {
      unavailable = true;
    }
    assert(unavailable);
    const marker = 'OFFLINE_' + randomUUID().slice(0, 8);
    await api('/v1/memory', { key: 'benchmark.offline', text: 'Synthetic durable offline fact ' + marker });
    const incoming = await api('/v1/messages', {
      sourceId: randomUUID(),
      threadId: randomUUID(),
      text: '请只回复一句“离线测试收到”。不需要长期记忆、文件、工具或外部通信。',
    });
    const view = await until('Real Router/Pi while real Core is stopped', async () => {
      await runtime!.api.tick();
      const info = runtime!.services.information.get(incoming.information.id);
      if (!info.taskId) return undefined;
      const view = runtime!.api.task(info.taskId) as any;
      return view.task.status === 'completed' ? view : undefined;
    });
    assert(view.deliveredResults.length > 0);
    assert(view.task.result.text.includes('离线测试收到'));
    const snapshot = runtime.api.snapshot() as any;
    assert(
      snapshot.memory.facts.some(
        (fact: any) => fact.key === 'benchmark.offline' && fact.text.includes(marker),
      ),
    );
    await until('Owner sees Core offline feedback', async () => {
      await runtime!.api.tick();
      const s = runtime!.api.snapshot() as any;
      return s.feedback.incidents.some((incident: any) => incident.code === 'MEMORY_CORE_UNAVAILABLE')
        ? true
        : undefined;
    });
    const worker = await auditNative(assignmentExecutions(view).at(-1).session.opaqueRef);
    assert(worker.usage.some((usage: any) => usage.totalTokens > 0));
    c.evidence = {
      marker,
      coreExit: coreChild.exitCode,
      coreOffline: true,
      task: view,
      worker,
      snapshot: runtime.api.snapshot(),
    };
  });
  await runCase('core-restart-maintenance-replay', async (c) => {
    assert(runtime);
    await startCore();
    const generationCore = new TencentGenerationAdapter({
      baseUrl: coreUrl,
      apiKey: token,
      ownerId: identity.ownerId,
      logicalAgentId: identity.agentId,
      serviceId: 'benchmark-isolated',
      timeoutMs: 1500,
    });
    const result = await until('Pending projection follows real Core restart', async () => {
      await runtime!.api.tick();
      const state = runtime!.services.memory.knowledge.state();
      if (!state.activeGenerationId) return undefined;
      const hits = await generationCore.search(state.activeGenerationId, 'Synthetic durable offline fact');
      return hits.some((hit) => hit.content.includes('OFFLINE_')) ? { state, hits } : undefined;
    });
    c.evidence = { ...result, snapshot: runtime.api.snapshot(), restartCount: coreLaunch };
  });
  await runCase('two-host-parallel-collaboration', async (c) => {
    const boot = async (label: string) => {
      const directory = join(root, label);
      await mkdir(join(directory, 'inbox'), { recursive: true });
      const p = await freePort();
      const auth = randomUUID() + randomUUID();
      secrets.push(auth);
      const id = label + '-' + randomUUID().slice(0, 8);
      const env = {
        X_AGENT_ID: id,
        X_AGENT_OWNER_ID: 'owner-' + id,
        X_AGENT_TOKEN: auth,
        X_AGENT_NEXT_PORT: String(p),
        X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
        X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
        X_AGENT_READ_ROOT: join(directory, 'inbox'),
        X_AGENT_NEXT_ARTIFACT_ROOT: join(directory, 'artifacts'),
        X_AGENT_PI_AGENT_DIR: join(directory, 'pi-agent'),
        X_AGENT_WORKER_HARNESS: 'pi',
        X_AGENT_DSH_ENABLED: 'false',
        X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
        X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
      };
      const envPath = join(directory, 'host.json');
      await writeFile(envPath, JSON.stringify(env), { mode: 0o600 });
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', resolve('scripts/benchmark/memory-communication-host-process.ts'), envPath],
        { cwd: process.cwd(), env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
      );
      let logs = '';
      child.stdout?.on('data', (value) => {
        logs += String(value);
      });
      child.stderr?.on('data', (value) => {
        logs += String(value);
      });
      const url = `http://127.0.0.1:${p}`;
      const host = {
        child,
        id,
        token: auth,
        url,
        directory,
        logs: () => logs,
        api: (path: string, body?: unknown) => http(url, auth, path, body),
      };
      hosts.push(host);
      await until(
        label + ' health',
        async () => {
          if (child.exitCode !== null) throw Error(logs.slice(-1000));
          try {
            return await host.api('/health');
          } catch {
            return undefined;
          }
        },
        30000,
      );
      return host;
    };
    const a = await boot('host-a'),
      b = await boot('host-b');
    const pair = randomUUID() + randomUUID();
    secrets.push(pair);
    await a.api('/v1/peers', { id: b.id, kind: 'agent', endpoint: b.url, token: pair });
    await b.api('/v1/peers', { id: a.id, kind: 'agent', endpoint: a.url, token: pair });
    await b.api('/v1/policies', { principalId: a.id, action: 'request_task', effect: 'allow' });
    const incoming = await a.api('/v1/messages', {
      sourceId: randomUUID(),
      threadId: randomUUID(),
      text: '请先通过 report(question=...) 询问我需要总结的数据，然后等我补充。拿到同事提供的核算结果后，再用一句中文给最终财务总结。不要读写文件、运行命令、查外部信息或读写长期记忆。',
    });
    const main = await until('Real A Router and Pi reaches material wait', async () => {
      const s = await a.api('/v1/snapshot');
      const info = s.information.find((value: any) => value.id === incoming.information.id);
      const task = info?.taskId ? s.tasks.find((value: any) => value.id === info.taskId) : undefined;
      return task?.status === 'waiting_input' ? task : undefined;
    });
    const dependency = await a.api('/v1/tasks/' + main.id + '/delegate', {
      peerId: b.id,
      goal: '请计算47减19，返回算式和结果28。只使用本消息中的数据，勿读写文件、命令、长期记忆或外部服务。',
      required: true,
    });
    const answer = await a.api('/v1/messages', {
      sourceId: randomUUID(),
      threadId: main.threadId,
      taskId: main.id,
      text: '数据为收入47、成本19。请一边准备简短总结，一边等待已经授权的同事核算；最终必须引用对方回传的真实结果。不需要额外提问或另行委派。',
    });
    const completed = await until(
      'Real B result returns and A consumes before final',
      async () => {
        const view = await a.api('/v1/tasks/' + main.id);
        return view.task.status === 'completed' &&
          view.dependencies.some((d: any) => d.id === dependency.id && d.state === 'result_received')
          ? view
          : undefined;
      },
      150000,
    );
    const consumed = completed.inputs.find(
      (input: any) =>
        input.dependencyResult?.dependencyId === dependency.id && input.disposition === 'handled',
    );
    assert(consumed);
    assert(
      consumed.consumptionHistory.some(
        (receipt: any) =>
          receipt.assignmentId === completed.task.result.assignmentId &&
          ['read', 'covered'].includes(receipt.stage),
      ),
    );
    assert(completed.task.result.text.includes('28'));
    assert(completed.deliveredResults.length > 0);
    assert.deepEqual(completed.assessments, []);
    const finalA = await a.api('/v1/snapshot'),
      finalB = await b.api('/v1/snapshot');
    assert(finalB.tasks.some((task: any) => task.status === 'completed'));
    assert(finalA.outbox.some((message: any) => message.message.collaboration?.type === 'request'));
    const nativeA = await auditNative(assignmentExecutions(completed).at(-1).session.opaqueRef);
    const bTask = finalB.tasks.find((task: any) => task.status === 'completed');
    const bView = await b.api('/v1/tasks/' + bTask.id);
    const nativeB = await auditNative(assignmentExecutions(bView).at(-1).session.opaqueRef);
    assert(
      nativeA.usage.some((u: any) => u.totalTokens > 0) && nativeB.usage.some((u: any) => u.totalTokens > 0),
    );
    c.evidence = {
      hosts: hosts.map((host) => ({ id: host.id, url: host.url, pid: host.child.pid })),
      incoming: incoming.information.id,
      answer: answer.information.id,
      dependency,
      completed,
      consumed,
      nativeA,
      nativeB,
      finalA,
      finalB,
      parallelObservation:
        'Owner authorized dependent collaboration while main task stayed active; worker overlap is recorded by Assignment timestamps, not assumed',
    };
  });
} catch (error) {
  evidence.setupError = redact(String(error));
} finally {
  for (const host of hosts) {
    await stopChild(host.child, 'stop-benchmark-host');
    await writeFile(join(host.directory, 'host.log'), redact(host.logs()));
  }
  if (app) await app.close().catch(() => {});
  if (runtime)
    await runtime.api.close().catch((error) => {
      evidence.cleanupError = redact(String(error));
    });
  database?.close();
  if (coreChild) await stopChild(coreChild, 'stop-isolated-core');
  await writeFile(join(root, 'core.stdout.log'), redact(coreLogs));
  await writeFile(join(root, 'core.stderr.log'), redact(coreErrors));
  evidence.sourceAfter = await sourceHashes(resolve('src'));
  evidence.productSourceUnchanged =
    JSON.stringify(evidence.sourceHashes) === JSON.stringify(evidence.sourceAfter);
  evidence.finishedAt = new Date().toISOString();
  evidence.ok =
    evidence.cases.length === cases.length &&
    evidence.cases.every((c: any) => c.ok) &&
    evidence.productSourceUnchanged;
  await save();
  await writeFile(
    join(base, 'latest.json'),
    JSON.stringify(
      {
        at: evidence.finishedAt,
        root,
        evidence: join(root, 'evidence.json'),
        ok: evidence.ok,
        cases: evidence.cases.map(({ name, ok, error }: AnyRecord) => ({
          name,
          ok,
          error: error?.split('\n')[0],
        })),
      },
      null,
      2,
    ),
  );
  console.log(
    JSON.stringify({
      ok: evidence.ok,
      evidence: join(root, 'evidence.json'),
      cases: evidence.cases.map(({ name, ok, error }: AnyRecord) => ({
        name,
        ok,
        error: error?.split('\n')[0],
      })),
    }),
  );
  if (!evidence.ok) process.exitCode = 1;
}
