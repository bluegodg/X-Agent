import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import type { Task } from '../src/kernel/tasks/index.js';
import type { WorkerWorkRecord } from '../src/kernel/execution/contracts.js';

// Explicit native capability verification, separate from natural Router/conversation tests.
// Both the official DSH runtime and its model are real; the Host only chooses this test Task.
const started = Date.now();
const root = resolve('.x-agent-next/verification', `dsh-lifecycle-real-${started}`);
const workspace = join(root, 'workspace');
await mkdir(workspace, { recursive: true });
const jobMarker = `DSH_JOB_${randomUUID()}`;
const childMarker = `DSH_CHILD_${randomUUID()}`;
await writeFile(join(workspace, 'child-source.txt'), childMarker + '\n');
await writeFile(
  join(workspace, 'job.mjs'),
  `import{writeFileSync}from'node:fs';writeFileSync('job.pid',String(process.pid));await new Promise(r=>setTimeout(r,8000));writeFileSync('job-result.txt',${JSON.stringify(jobMarker)}+'\\n');writeFileSync('job-witness.json',JSON.stringify({pid:process.pid,marker:${JSON.stringify(jobMarker)}}));console.log(${JSON.stringify(jobMarker)});`,
);
const profilesFile = join(root, 'profiles.json');
await writeFile(
  profilesFile,
  JSON.stringify({
    profiles: {
      default: {
        id: 'default',
        revision: 'dsh-lifecycle-1',
        workspaceDir: workspace,
        dshHome: join(root, 'dsh'),
        profile: 'sdk',
        permissionPreset: 'danger-full-access',
        initializeTimeoutMs: 60_000,
      },
    },
  }),
);
async function sourcePin(): Promise<string> {
  const files = (await readdir('src', { recursive: true })).filter((file) => file.endsWith('.ts')).sort();
  const hash = createHash('sha256');
  for (const file of files)
    hash
      .update(file)
      .update('\0')
      .update(await readFile(join('src', file)));
  return hash.digest('hex');
}
const productionPin = await sourcePin();
const evidence: Record<string, unknown> = {
  root,
  processId: process.pid,
  startedAt: new Date().toISOString(),
  realModel: true,
  nativeHarness: 'DSH official SDK 0.2.1-alpha.2 / sdk profile',
  model: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
  jobMarker,
  childMarker,
  productionPin,
  ok: false,
};
const evidencePath = join(root, 'evidence.json');
const save = () => writeFile(evidencePath, JSON.stringify(evidence, null, 2));
await save();
let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
let taskId: string | undefined;
const workHistory: Array<{ at: string; taskStatus: string; work: WorkerWorkRecord[] }> = [];
let previousWork = '';
const progress = setInterval(() => {
  console.log(
    JSON.stringify({
      phase: 'native_dsh_job_subagent',
      elapsedSeconds: Math.round((Date.now() - started) / 1000),
      evidence: evidencePath,
    }),
  );
}, 30_000);
progress.unref();
try {
  const config = runtimeConfig({
    X_AGENT_ID: `dsh-lifecycle-${started}`,
    X_AGENT_OWNER_ID: `owner-dsh-lifecycle-${started}`,
    X_AGENT_TOKEN: `isolated-dsh-lifecycle-${randomUUID()}`,
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'input'),
    X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'artifacts'),
    X_AGENT_DSH_ENABLED: 'true',
    X_AGENT_DSH_PROFILES_FILE: profilesFile,
    X_AGENT_WORKER_HARNESS: 'dsh',
    X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
    X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
  });
  runtime = await createRuntime(config, {
    decision: {
      decide: async () => ({ action: 'new', reason: 'Explicit isolated native DSH lifecycle test' }),
    },
  });
  const task = runtime.api.createTask({
    sourceId: `dsh-lifecycle-${started}`,
    harness: 'dsh',
    agentProfileId: 'default',
    nodeId: 'host',
    text: 'This is an explicit native DSH capability verification. Follow this sequence once, without replacement workers. First start the supplied script as a native background Job: pwsh(command="node job.mjs", description="Native lifecycle proof", run_in_background=true). Second launch one native subagent with description="Read child source" and prompt="Use the native read tool to read child-source.txt in your inherited current workspace. Reply with the exact file contents and a short statement that you read it. Do not write files, do not launch further work and do not call any X-Agent report or management tool." You may finish an assistant turn while waiting; the real native completion messages will return. Obtain the actual Job output using job_output if needed and the actual child response. After both work items finish, create lifecycle-proof.md in the current workspace containing the actual Job marker and the actual child reply. Publish the actual file with mcp__x_agent__publish(path="lifecycle-proof.md"), then finish with a normal final answer. Do not emulate a subagent, fabricate output, or declare the overall work complete before both real results arrive. Use native DSH tools, not Pi run_job/spawn_subagent tools.',
    criteria: [
      {
        id: 'native-lifecycle',
        kind: 'artifact',
        required: true,
        description:
          'The published file must contain the actual native background Job result and actual native subagent response, with independently captured real work lifecycle facts.',
      },
    ],
  }) as Task;
  taskId = task.id;
  evidence.taskId = taskId;
  await save();
  while (Date.now() - started < 240_000) {
    await runtime.api.tick();
    const current = runtime.services.tasks.get(taskId);
    const work = runtime.services.execution.listWork(taskId);
    const key = JSON.stringify(work);
    if (key !== previousWork) {
      previousWork = key;
      workHistory.push({
        at: new Date().toISOString(),
        taskStatus: current.status,
        work: structuredClone(work),
      });
      evidence.workHistory = workHistory;
      await save();
    }
    assert(
      !(
        current.status === 'completed' &&
        work.some((item) => ['active', 'stopping', 'unknown'].includes(item.state))
      ),
      'The Task completed while owned native work was still unresolved',
    );
    if (current.status === 'completed') break;
    if (['failed', 'waiting_input', 'waiting_decision', 'cancelled'].includes(current.status))
      throw new Error(
        `Native lifecycle Task stopped at ${current.status}: ${JSON.stringify(runtime.services.tasks.decisions(taskId))}`,
      );
    await delay(200);
  }
  const current = runtime.services.tasks.get(taskId);
  const runs = runtime.services.execution.listExecutions(taskId);
  const work = runtime.services.execution.listWork(taskId);
  evidence.taskStatus = current.status;
  evidence.executions = runs;
  evidence.work = work;
  evidence.workHistory = workHistory;
  evidence.decisions = runtime.services.tasks.decisions(taskId);
  evidence.inputReceipts = runtime.services.execution.inputReceipts(taskId);
  await writeFile(join(root, 'snapshot.json'), JSON.stringify(runtime.api.snapshot(), null, 2));
  assert.equal(current.status, 'completed', 'The real native DSH lifecycle Task did not complete');
  const job = work.find((item) => item.kind === 'job' && !item.parentId);
  const child = work.find((item) => item.kind === 'subagent');
  assert(job && child, 'Both an actual native parent Job and native subagent must be registered');
  for (const item of [job, child]) {
    assert.equal(item.state, 'completed');
    assert(item.settledAt, 'Each actual work item must have a settlement fact');
    assert(
      workHistory.some(
        (snapshot) =>
          snapshot.taskStatus !== 'completed' &&
          snapshot.work.some((value) => value.id === item.id && value.state === 'active'),
      ),
      `No observed active lifecycle for ${item.kind}`,
    );
  }
  assert(
    child.result?.text?.includes(childMarker),
    'The native child result does not contain its source marker',
  );
  const journals = await Promise.all(
    runs.map(async (run) =>
      JSON.parse(
        await readFile(
          join(
            config.dataDir,
            'execution-journal',
            createHash('sha256').update(run.id).digest('hex') + '.json',
          ),
          'utf8',
        ),
      ),
    ),
  );
  const calls = journals.flatMap((journal) => journal.nativeEffects ?? []);
  evidence.nativeCalls = calls;
  assert(
    calls.some(
      (call) =>
        call.toolName === 'pwsh' &&
        call.input?.run_in_background === true &&
        call.input?.command?.includes('job.mjs') &&
        call.state === 'result' &&
        !call.isError,
    ),
    'No successful native pwsh background invocation',
  );
  assert(
    calls.some(
      (call) =>
        ['subagent', 'subagent_fork'].includes(call.toolName) && call.state === 'result' && !call.isError,
    ),
    'No successful native subagent invocation',
  );
  assert(
    calls.some(
      (call) =>
        call.toolName === 'read' &&
        call.toolCallId.startsWith(child.ref + ':') &&
        JSON.stringify(call.input).includes('child-source.txt') &&
        call.resultText?.includes(childMarker) &&
        !call.isError,
    ),
    'The child must actually read its own source through a native tool',
  );
  assert(
    !calls.some((call) => ['run_job', 'spawn_subagent'].includes(call.toolName)),
    'Pi-specific managed tools must not replace native DSH capabilities',
  );
  const witness = JSON.parse(await readFile(join(workspace, 'job-witness.json'), 'utf8'));
  assert(
    witness.pid > 0 && witness.marker === jobMarker,
    'The supplied native Job script did not actually finish',
  );
  assert.equal((await readFile(join(workspace, 'job-result.txt'), 'utf8')).trim(), jobMarker);
  assert.throws(() => process.kill(witness.pid, 0), 'The completed Job process must have exited');
  const artifact = current.result?.artifacts.find((item) => item.name === 'lifecycle-proof.md');
  assert(artifact, 'No canonical lifecycle-proof.md was delivered');
  const delivered = await runtime.api.artifact(artifact.id);
  assert(delivered.text.includes(jobMarker) && delivered.text.includes(childMarker));
  assert.equal(delivered.text, await readFile(join(workspace, 'lifecycle-proof.md'), 'utf8'));
  assert.equal(createHash('sha256').update(delivered.text).digest('hex'), artifact.contentHash);
  const view = runtime.api.task(taskId) as { assessments: unknown[] };
  assert.equal(current.completionSource, 'worker');
  assert.deepEqual(view.assessments, []);
  evidence.processWitness = witness;
  evidence.artifact = {
    id: artifact.id,
    name: artifact.name,
    bytes: artifact.bytes,
    contentHash: artifact.contentHash,
  };
  evidence.ok = true;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
  if (runtime)
    await writeFile(join(root, 'failure-snapshot.json'), JSON.stringify(runtime.api.snapshot(), null, 2));
} finally {
  await runtime?.api.close();
  clearInterval(progress);
  evidence.productionPinAfter = await sourcePin();
  if (evidence.productionPinAfter !== productionPin) {
    evidence.ok = false;
    evidence.sourceChanged = true;
    process.exitCode = 1;
  }
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(
    JSON.stringify({
      ok: evidence.ok,
      evidence: evidencePath,
      error: evidence.error,
      sourceChanged: evidence.sourceChanged,
    }),
  );
}
