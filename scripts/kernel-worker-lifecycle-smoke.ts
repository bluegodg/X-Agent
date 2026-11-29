import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';
import type { Task, AcceptanceAssessment } from '../src/kernel/tasks/index.js';
import type { WorkerWorkRecord } from '../src/kernel/execution/contracts.js';
import type { PiWorkRecord } from '../src/runtime/adapters/execution/pi-work-registry.js';
import {
  verifyManagedResultPresentation,
  type NativeEvidenceEntry,
} from './verification/pi-managed-result-evidence.js';

// Isolated real-model smoke. No real contacts, old databases or user files are used.
const started = Date.now();
const root = resolve('.x-agent-next/verification', `worker-lifecycle-real-${started}`);
const workspace = join(root, 'workspace'),
  agentDir = join(root, 'agent');
const marker = `JOB_${randomUUID()}`,
  childMarker = `CHILD_${randomUUID()}`;
await mkdir(workspace, { recursive: true });
await mkdir(agentDir, { recursive: true });
const evidence: Record<string, unknown> = {
  startedAt: new Date().toISOString(),
  root,
  realModel: true,
  model: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
  marker,
  childMarker,
  ok: false,
};
const evidencePath = join(root, 'evidence.json');
const save = () => writeFile(evidencePath, JSON.stringify(evidence, null, 2));
await save();
await writeFile(
  join(workspace, 'job.mjs'),
  `import{writeFileSync}from'node:fs';await new Promise(r=>setTimeout(r,1800));writeFileSync('job.txt',${JSON.stringify(marker)});console.log(${JSON.stringify(marker)});`,
);
const profilesFile = join(root, 'profiles.json');
await writeFile(
  profilesFile,
  JSON.stringify({
    profiles: {
      default: {
        id: 'default',
        revision: 'lifecycle-1',
        workspaceDir: workspace,
        agentDir,
        projectTrusted: true,
        mcp: false,
        managedWork: { jobs: true, subagents: true },
      },
    },
  }),
);
let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
const watchdog = setTimeout(() => {
  evidence.error = 'Real lifecycle smoke exceeded the 240 second budget';
  void save().finally(() => process.exit(1));
}, 245_000);
watchdog.unref();
const progress = setInterval(
  () =>
    console.log(
      JSON.stringify({ phase: 'real_worker_lifecycle', elapsed: Math.round((Date.now() - started) / 1000) }),
    ),
  30_000,
);
progress.unref();
try {
  const config = runtimeConfig({
    X_AGENT_ID: `lifecycle-${started}`,
    X_AGENT_OWNER_ID: `owner-${started}`,
    X_AGENT_TOKEN: `lifecycle-${randomUUID()}`,
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'input'),
    X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'artifacts'),
    X_AGENT_PI_PROFILES_FILE: profilesFile,
    X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
    X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
  });
  runtime = await createRuntime(config, {
    decision: { decide: async () => ({ action: 'new', reason: 'Explicit isolated verification task' }) },
  });
  const task = runtime.api.createTask({
    sourceId: `lifecycle-proof-${started}`,
    nodeId: 'host',
    text: `Verify managed work in this exact order. 1) Use the Pi extension's run_job(command="node job.mjs",background=true) once. 2) Use spawn_subagent once to read job.txt in the current workspace with native read. Ask it to quote the actual contents and the literal ${childMarker} in its reply. 3) Wait for the real job and child results. Do not spawn replacements. 4) Write lifecycle-proof.md in the current workspace containing the actual file contents and child reply. Publish it with mcp__x_agent__publish and submit the final result with mcp__x_agent__report.`,
    criteria: [
      {
        id: 'proof',
        kind: 'artifact',
        required: true,
        description:
          'Publish lifecycle-proof.md with the actual job output and the reply of the managed subagent.',
      },
      {
        id: 'evidence',
        kind: 'evidence',
        required: true,
        description:
          'Use the Pi extension to run the job and start its subagent. Consume their results and publish the captured material.',
      },
    ],
  }) as Task;
  evidence.taskId = task.id;
  while (Date.now() - started < 240_000) {
    await runtime.api.tick();
    const current = runtime.services.tasks.get(task.id);
    if (current.status === 'completed') break;
    if (['failed', 'waiting_input', 'waiting_decision', 'cancelled'].includes(current.status))
      throw Error(
        `Task stopped at ${current.status}: ${JSON.stringify(runtime.services.tasks.decisions(task.id))}`,
      );
    await new Promise((done) => setTimeout(done, 200));
  }
  const current = runtime.services.tasks.get(task.id);
  const runs = runtime.services.execution.listExecutions(task.id);
  const work = runtime.services.execution.listWork(task.id);
  const receipts = runtime.services.execution.inputReceipts(task.id);
  evidence.status = current.status;
  evidence.work = work;
  evidence.inputReceipts = receipts;
  evidence.executions = runs.map((run) => ({
    id: run.id,
    state: run.state,
    outcome: run.report?.outcome,
    usage: run.report?.usage,
    error: run.report?.error,
  }));
  assert.equal(current.status, 'completed');
  assert(work.some((item) => item.kind === 'job' && item.state === 'completed'));
  assert(
    work.some(
      (item) =>
        item.kind === 'subagent' &&
        item.state === 'completed' &&
        item.result?.text?.includes(childMarker) &&
        item.result.text.includes(marker),
    ),
  );
  const registryDirectory = join(config.dataDir, 'pi-managed-work');
  const registry = new Map(
    await Promise.all(
      (await readdir(registryDirectory))
        .filter((name) => name.endsWith('.json'))
        .map(async (name) => {
          const journal = JSON.parse(await readFile(join(registryDirectory, name), 'utf8')) as {
            version: number;
            work: PiWorkRecord;
          };
          assert.equal(journal.version, 1, 'Expected an Assignment-owned managed work journal');
          const record = journal.work;
          return [record.id, record] as const;
        }),
    ),
  );
  const presentations = [];
  for (const item of work.filter((item) => item.attachment !== 'handed_off')) {
    const recorded = registry.get(item.id);
    assert(recorded, 'Observed work must retain its actual Harness registry record');
    // A child-owned foreground job returns to that child, rather than requiring a duplicate root wake.
    const consumer = item.parentId ? registry.get(item.parentId)?.ref : item.session?.opaqueRef;
    assert(consumer, 'The native result consumer must be identifiable');
    const history = (await readFile(consumer, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as NativeEvidenceEntry);
    presentations.push(verifyManagedResultPresentation(item, receipts, recorded, history));
  }
  evidence.resultPresentations = presentations;
  const http = createRuntimeHttp(runtime.api, config.token);
  const response = await http
    .inject({
      url: `/v1/tasks/${task.id}`,
      headers: { authorization: `Bearer ${config.token}` },
    })
    .finally(() => http.close());
  assert.equal(response.statusCode, 200);
  const view = response.json<{ assessments: AcceptanceAssessment[]; work: WorkerWorkRecord[] }>();
  evidence.ownerVisibleWork = view.work.map(({ id, kind, state, assignmentId }) => ({
    id,
    kind,
    state,
    assignmentId,
  }));
  for (const item of work) {
    const visible = view.work.find(
      (record) => record.id === item.id && record.assignmentId === item.assignmentId,
    );
    assert.equal(visible?.state, item.state, 'Owner task view must show the actual state of each work item');
    assert.equal(
      visible?.result?.text,
      item.result?.text,
      'Owner task view must expose the recorded work result',
    );
  }
  assert.equal(current.completionSource, 'worker');
  assert.equal(view.assessments.length, 0, 'Worker delivery must not create independent model assessments');
  const final = runs.findLast((run) => run.report?.outcome === 'result');
  assert(final?.session?.kind === 'native');
  const parentHistory = (await readFile(final.session.opaqueRef, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as NativeEvidenceEntry);
  const toolResults = parentHistory.flatMap(({ message }) =>
    message?.role === 'toolResult' && message.toolName
      ? [{ name: message.toolName, succeeded: !message.isError }]
      : [],
  );
  evidence.parentToolResults = toolResults;
  for (const expected of ['run_job', 'spawn_subagent', 'mcp__x_agent__report']) {
    assert(
      toolResults.some((result) => result.name === expected && result.succeeded),
      `Missing successful ${expected} in the native parent Session`,
    );
  }
  assert(
    !toolResults.some((result) =>
      /^mcp__x_agent__(run_job|spawn_subagent|read_work|send_subagent_input|stop_work)$/.test(result.name),
    ),
  );
  const artifact = final.report?.artifacts.find(
    (item) => item.name.replaceAll('\\', '/').split('/').at(-1) === 'lifecycle-proof.md',
  );
  assert(artifact);
  const published = await runtime.api.artifact(artifact.id);
  assert(published.text.includes(marker) && published.text.includes(childMarker));
  const artifactSource = resolve(workspace, artifact.name);
  const withinWorkspace = relative(workspace, artifactSource);
  assert(
    withinWorkspace &&
      !isAbsolute(withinWorkspace) &&
      withinWorkspace !== '..' &&
      !withinWorkspace.startsWith(`..${sep}`),
    'The actual published source must remain in the isolated workspace',
  );
  assert.equal(published.text, await readFile(artifactSource, 'utf8'));
  assert.equal(createHash('sha256').update(published.text).digest('hex'), artifact.contentHash);
  evidence.assessments = view.assessments;
  evidence.artifact = {
    id: artifact.id,
    name: artifact.name,
    source: artifactSource,
    hash: artifact.contentHash,
    bytes: artifact.bytes,
  };
  evidence.ok = true;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  await runtime?.api.close();
  clearTimeout(watchdog);
  clearInterval(progress);
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ ok: evidence.ok, evidence: evidencePath, error: evidence.error }));
}
