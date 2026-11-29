import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';

assert(process.env.DEEPSEEK_API_KEY, 'Existing real provider credential required');
const root = resolve(`.x-agent-next/verification/cli-http-live-${Date.now()}`);
await mkdir(root, { recursive: true });
const token = randomUUID();
const id = `cli-proof-${randomUUID()}`;
const evidence: Record<string, any> = {
  root,
  startedAt: new Date().toISOString(),
  realRouter: true,
  realPi: true,
  actualCliChildProcess: true,
  actualHttp: true,
  personalHostTouched: false,
  ok: false,
  cases: [],
};
const secrets = [token, process.env.DEEPSEEK_API_KEY, process.env.X_AGENT_TOKEN].filter(
  (v): v is string => !!v,
);
const redact = (s: string) => secrets.reduce((v, secret) => v.replaceAll(secret, '[redacted]'), s);
const save = () => writeFile(join(root, 'evidence.json'), redact(JSON.stringify(evidence, null, 2)));
await writeFile(join(root, 'script.ts.txt'), await readFile(new URL(import.meta.url), 'utf8'));
const runtime = await createRuntime(
  runtimeConfig({
    X_AGENT_ID: id,
    X_AGENT_OWNER_ID: `${id}-owner`,
    X_AGENT_TOKEN: token,
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'input'),
    X_AGENT_NEXT_ARTIFACT_ROOT: join(root, 'artifacts'),
    X_AGENT_PI_AGENT_DIR: join(root, 'pi-agent'),
    X_AGENT_PI_WORKSPACE_DIR: join(root, 'workspace'),
    X_AGENT_WORKER_HARNESS: 'pi',
    X_AGENT_DSH_ENABLED: 'false',
    X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
    X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
  }),
);
const server = createRuntimeHttp(runtime.api, token);
await server.listen({ host: '127.0.0.1', port: 0 });
const url = server.listeningOrigin!;
const errors: string[] = [];
const taskView = (taskId: string) =>
  runtime.api.task(taskId) as {
    deliveredResults: Array<{ deliveryState: string; assignmentId: string; replyId?: string; text: string }>;
  };
const deliveredCount = (taskId: string) =>
  taskView(taskId).deliveredResults.filter((item) => item.deliveryState === 'acknowledged').length;
const currentReplyDelivered = (taskId: string) => {
  const result = runtime.services.tasks.get(taskId).result;
  return (
    !!result &&
    taskView(taskId).deliveredResults.some(
      (item) =>
        item.deliveryState === 'acknowledged' &&
        item.assignmentId === result.assignmentId &&
        item.replyId === result.replyId &&
        item.text === result.text,
    )
  );
};
let ticking = false;
const timer = setInterval(() => {
  if (ticking) return;
  ticking = true;
  void runtime.api
    .tick()
    .catch((e) => errors.push(String(e)))
    .finally(() => {
      ticking = false;
    });
}, 100);
async function cli(...args: string[]) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/runtime/cli.ts', ...args], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, X_AGENT_URL: url, X_AGENT_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '',
    diagnostic = '';
  child.stdout.on('data', (data) => {
    output += String(data);
  });
  child.stderr.on('data', (data) => {
    diagnostic += String(data);
  });
  const code = await new Promise<number | null>((done, reject) => {
    child.once('error', reject);
    child.once('close', done);
  });
  assert.equal(code, 0, diagnostic);
  return JSON.parse(output);
}
async function wait<T>(label: string, read: () => T | undefined): Promise<T> {
  const end = Date.now() + 120_000;
  while (Date.now() < end) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((done) => setTimeout(done, 100));
  }
  throw Error(`Timed out: ${label}`);
}
async function scenario(name: string, criteria: string[], work: (record: any) => Promise<void>) {
  const record: any = { name, criteria, ok: false, startedAt: new Date().toISOString() };
  evidence.cases.push(record);
  await save();
  try {
    await work(record);
    record.ok = true;
  } catch (error) {
    record.error = String(error);
  }
  record.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ name, ok: record.ok, error: record.error }));
}
let taskId: string | undefined;
try {
  await scenario(
    'unaccepted-http-input',
    ['Missing identity and malformed input are rejected.', 'No Task is created from rejected input.'],
    async (record) => {
      const unauthenticated = await fetch(url + '/v1/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'Should not be accepted' }),
      });
      assert([401, 403].includes(unauthenticated.status));
      const malformed = await fetch(url + '/v1/messages', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(malformed.status, 400);
      assert.equal(runtime.services.tasks.list().length, 0);
      record.statuses = [unauthenticated.status, malformed.status];
    },
  );
  await scenario(
    'cli-status-over-real-http',
    [
      'An actual CLI process reads the isolated Host.',
      'Its Task list matches authoritative persisted state.',
    ],
    async (record) => {
      const snapshot = await cli('status');
      assert.equal(snapshot.tasks.length, runtime.services.tasks.list().length);
      record.taskCount = snapshot.tasks.length;
    },
  );
  await scenario(
    'cli-natural-greeting',
    [
      'Ordinary CLI text goes through the real Router and Pi.',
      'A delivered final answer responds to the greeting without an extra ready step.',
    ],
    async (record) => {
      record.accepted = await cli('message', '你好呀，请用一句中文和我打个招呼。无需访问文件或长期记忆。');
      const task = await wait('greeting delivery', () => {
        const tasks = runtime.services.tasks.list();
        const done = tasks.find((task) => task.status === 'completed');
        return done && currentReplyDelivered(done.id) ? done : undefined;
      });
      taskId = task.id;
      assert(/你好|您好|好呀|很高兴|嗨/.test(task.result?.text ?? ''));
      record.taskId = taskId;
      record.result = task.result;
    },
  );
  await scenario(
    'cli-followup-and-task-consistency',
    [
      'An actual CLI followup reaches the selected Task.',
      'The new answer is delivered and CLI/HTTP persisted views agree.',
    ],
    async (record) => {
      assert(taskId, 'Greeting prerequisite failed');
      const before = runtime.services.tasks.inputs(taskId).length;
      record.accepted = await cli('message', '再帮我写一句简短的早安祝福，包含“今天也请加油”。', taskId);
      const task = await wait('followup answer', () => {
        const current = runtime.services.tasks.get(taskId!);
        return current.status === 'completed' &&
          runtime.services.tasks.inputs(taskId!).length > before &&
          current.result?.text.includes('今天也请加油')
          ? current
          : undefined;
      });
      await wait('followup delivery', () =>
        deliveredCount(task.id) >= 2 && currentReplyDelivered(task.id) ? true : undefined,
      );
      const cliView = await cli('task', task.id);
      assert.equal(cliView.task.id, task.id);
      assert.equal(cliView.task.status, task.status);
      assert.equal(cliView.task.result.text, task.result?.text);
      record.taskId = task.id;
      record.result = task.result;
      record.inputCount = runtime.services.tasks.inputs(task.id).length;
      record.replyCount = deliveredCount(task.id);
    },
  );
  evidence.tickErrors = errors;
  evidence.snapshot = runtime.api.snapshot();
  evidence.ok = evidence.cases.every((c: any) => c.ok) && errors.length === 0;
} finally {
  clearInterval(timer);
  while (ticking) await new Promise((done) => setTimeout(done, 20));
  await server.close();
  await runtime.api.close();
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ ok: evidence.ok, root, evidence: join(root, 'evidence.json') }));
  if (!evidence.ok) process.exitCode = 1;
}
