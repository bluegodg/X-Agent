import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';

const harness = process.argv[2];
if (harness !== 'pi' && harness !== 'dsh') throw Error('Select pi or dsh');
if (!process.env.DEEPSEEK_API_KEY) throw Error('Missing local DeepSeek credential');
const id = randomUUID();
const root = resolve('.x-agent-next/verification', `busy-stop-${harness}-${Date.now()}-${id.slice(0, 8)}`);
const workspace = join(root, 'workspace');
await mkdir(workspace, { recursive: true });
// An independent OS witness: started only by the Worker's real terminal tool and bounded even if the Host dies.
await writeFile(
  join(workspace, 'busy-check.mjs'),
  [
    "import { existsSync, renameSync, writeFileSync } from 'node:fs';",
    "import { setTimeout as sleep } from 'node:timers/promises';",
    `writeFileSync('started.tmp', JSON.stringify({ pid: process.pid, id: ${JSON.stringify(id)} }));`,
    "renameSync('started.tmp', 'started.json');",
    'const deadline = Date.now() + 180_000;',
    "while (Date.now() < deadline && !existsSync('release')) await sleep(100);",
    "writeFileSync('finished', 'normal exit');",
    "console.log('The timed check completed.');",
  ].join('\n'),
);
const dshProfiles = join(root, 'dsh-profiles.json');
if (harness === 'dsh')
  await writeFile(
    dshProfiles,
    JSON.stringify({
      profiles: { default: { workspaceDir: workspace, permissionPreset: 'danger-full-access' } },
    }),
  );
const config = runtimeConfig({
  X_AGENT_TOKEN: randomUUID(),
  X_AGENT_ID: `busy-stop-${id}`,
  X_AGENT_OWNER_ID: `owner-${id}`,
  X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
  X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
  X_AGENT_READ_ROOT: workspace,
  X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'artifacts'),
  X_AGENT_PI_WORKSPACE_DIR: workspace,
  X_AGENT_PI_AGENT_DIR: join(root, 'pi'),
  X_AGENT_DSH_WORKSPACE_DIR: workspace,
  ...(harness === 'dsh' && { X_AGENT_DSH_PROFILES_FILE: dshProfiles }),
  X_AGENT_WORKER_HARNESS: harness,
  X_AGENT_DSH_ENABLED: String(harness === 'dsh'),
  X_AGENT_CODEX_ENABLED: 'false',
  X_AGENT_CLAUDE_ENABLED: 'false',
  X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
  X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
});
const runtime = await createRuntime(config);
const http = createRuntimeHttp(runtime.api, config.token);
const evidencePath = join(root, 'evidence.json');
const events: Array<{ at: string; event: string; details: unknown }> = [];
const evidence = { harness, model: config.model, root, ok: false, error: '', events };
const record = (event: string, details: unknown) =>
  events.push({ at: new Date().toISOString(), event, details });
const save = () => writeFile(evidencePath, JSON.stringify(evidence, null, 2));
const witnessPath = join(workspace, 'started.json');
const finishedPath = join(workspace, 'finished');
let taskId: string | undefined;
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}
async function post(path: string, payload: object) {
  const res = await http.inject({
    method: 'POST',
    url: path,
    headers: { authorization: 'Bearer ' + config.token },
    payload,
  });
  assert.equal(res.statusCode, 200, path + ': ' + res.body);
  return res.json();
}
async function until(check: () => boolean, timeout: number, description: string) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    await runtime.api.tick();
    if (check()) return;
    await sleep(100);
  }
  throw Error(description);
}
try {
  const text = '请在当前工作目录的终端里前台运行 node busy-check.mjs，等它结束后把实际输出发给我。';
  const { information } = await post('/v1/messages', { sourceId: id, text });
  assert.equal(information.text, text);
  record('owner_message', { id: information.id, text });
  await until(
    () => {
      const task = runtime.services.tasks.list().find((candidate) =>
        runtime.services.tasks.inputs(candidate.id).some((input) => input.informationId === information.id),
      );
      if (task) {
        taskId = task.id;
        assert(
          !['idle', 'failed', 'completed', 'waiting_decision', 'cancelled'].includes(task.status),
          'Worker did not stay in the requested command: ' + task.status,
        );
      }
      return !!task && existsSync(witnessPath);
    },
    120_000,
    'The Worker never entered the requested terminal command',
  );
  const task = runtime.services.tasks.get(taskId!);
  const assignment = runtime.services.execution.listExecutions(task.id).at(-1)!;
  const routing = runtime.services.coordinator
    .snapshot()
    .turns.find((turn) => turn.kind === 'routing' && turn.state === 'completed');
  assert(routing?.nativeRef, 'Missing completed native Router routing turn');
  assert.equal(assignment.placement.harness, harness);
  const witness = JSON.parse(await readFile(witnessPath, 'utf8')) as { pid: number; id: string };
  assert.equal(witness.id, id);
  assert(Number.isInteger(witness.pid) && witness.pid > 0 && witness.pid !== process.pid);
  assert(alive(witness.pid) && !existsSync(finishedPath));
  record('command_running', {
    taskId,
    assignmentId: assignment.id,
    placement: assignment.placement,
    witness,
    routing,
  });
  await save();
  const stopIntent = await post(`/v1/tasks/${task.id}/stop`, {});
  record('owner_stop', stopIntent);
  assert(['cancel_requested', 'cancelled'].includes(stopIntent.status));
  await until(
    () => runtime.services.tasks.get(task.id).status === 'cancelled',
    40_000,
    'The Host did not confirm owner cancellation',
  );
  const stopped = runtime.services.execution.getExecution(assignment.id);
  const pidAliveAtConfirmation = alive(witness.pid);
  record('stop_observed', {
    stopReceipt: stopped.stopReceipt,
    state: stopped.state,
    report: stopped.report,
    pidAliveAtConfirmation,
  });
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.report?.assignmentId, assignment.id);
  assert.equal(stopped.report?.outcome, 'stopped');
  assert.equal(stopped.stopReceipt?.assignmentId, assignment.id);
  assert.equal(stopped.stopReceipt?.stage, 'confirmed');
  assert.equal(stopped.stopReceipt.scope, 'local_assignment');
  assert.equal(
    pidAliveAtConfirmation,
    false,
    'Host confirmed stop while the terminal command was still alive',
  );
  assert(!existsSync(finishedPath), 'The command exited normally before cancellation');
  await runtime.api.tick();
  const view = runtime.api.task(task.id) as { deliveredResults: unknown[] };
  assert.equal(view.deliveredResults.length, 0, 'A stopped command produced a business delivery');
  evidence.ok = true;
} catch (error) {
  evidence.error = error instanceof Error ? (error.stack ?? error.message) : String(error);
  process.exitCode = 1;
} finally {
  if (taskId) record('final_task', runtime.api.task(taskId));
  await save();
  await writeFile(join(workspace, 'release'), 'fixture cleanup');
  await http.close();
  await runtime.api.close();
  console.log(JSON.stringify({ harness, ok: evidence.ok, error: evidence.error, evidencePath }));
}
