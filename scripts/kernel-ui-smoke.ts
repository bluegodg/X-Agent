import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve, join, relative, isAbsolute } from 'node:path';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';
import { runRuntimeCli } from '../src/runtime/cli.js';
import { taskTitle, type Snapshot, type TaskDetail } from '../src/runtime/workbench/models.js';

const base = resolve('.x-agent-next/verification');
const proof = resolve(process.argv[2] ?? '');
const rel = relative(base, proof);
assert(
  rel && !rel.startsWith('..') && !isAbsolute(rel),
  'Pass an isolated kernel-system proof directory inside .x-agent-next/verification',
);
const state = join(proof, 'proof-a/state');
const saved = new DatabaseSync(join(state, 'kernel.sqlite'), { readOnly: true });
let identity: Snapshot['identity'];
try {
  const record = saved.prepare("SELECT payload FROM metadata WHERE id='identity'").get();
  assert(typeof record?.payload === 'string', 'The proof is missing its saved Host identity');
  identity = JSON.parse(record.payload) as Snapshot['identity'];
} finally {
  saved.close();
}
const output = join(proof, 'ui');
await mkdir(output, { recursive: true });
const token = 'isolated-ui-proof-owner-token';
const runtime = await createRuntime(
  runtimeConfig({
    X_AGENT_ID: identity.agentId,
    X_AGENT_OWNER_ID: identity.ownerId,
    X_AGENT_TOKEN: token,
    X_AGENT_NEXT_DATA_DIR: state,
    X_AGENT_ACTIVATION_DIR: join(proof, 'activation'),
    X_AGENT_READ_ROOT: join(proof, 'proof-a/inbox'),
    X_AGENT_HOST_WORKER_ENABLED: 'false',
  }),
);
const app = createRuntimeHttp(runtime.api, token);
await app.listen({ host: '127.0.0.1', port: 0 });
const portServer = createServer();
await new Promise<void>((r) => portServer.listen(0, '127.0.0.1', r));
const address = portServer.address();
assert(address && typeof address !== 'string');
const port = address.port;
await new Promise<void>((r) => portServer.close(() => r()));
const browserPath =
  process.env.X_AGENT_BROWSER_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const browser = spawn(
  browserPath,
  [
    '--headless',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${join(output, 'browser-profile')}`,
    `--remote-debugging-port=${port}`,
    'about:blank',
  ],
  { windowsHide: true, stdio: 'ignore' },
);
let ws: WebSocket | undefined;
const evidence: Record<string, unknown> = {
  url: app.listeningOrigin,
  mode: 'Actual Edge rendering of Assistant UI + authenticated HTTP + actual CLI queries over saved results',
};
try {
  const deadline = Date.now() + 30000;
  let targets: any[] = [];
  while (Date.now() < deadline) {
    try {
      targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as any[];
      if (targets.some((t) => t.type === 'page')) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  const target = targets.find((t) => t.type === 'page');
  assert(target, 'Headless browser did not expose a page');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((r, j) => {
    ws!.addEventListener('open', () => r());
    ws!.addEventListener('error', () => j(new Error('CDP connection failed')));
  });
  let sequence = 0;
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    const request = pending.get(message.id);
    if (request) {
      pending.delete(message.id);
      if (message.error) request.reject(Error(message.error.message));
      else request.resolve(message.result);
    }
  });
  const cdp = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      ws!.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression: string) => {
    const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.text);
    return result.result.value;
  };
  const waitFor = async (expression: string, description: string) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('Timed out waiting for ' + description);
  };
  const snapshot = runtime.api.snapshot() as Snapshot;
  const selected = snapshot.tasks.find(
    (task) =>
      task.status === 'completed' &&
      ((runtime.api.task(task.id) as TaskDetail).deliveredResults ?? []).some(
        (reply) => reply.deliveryState === 'acknowledged' && reply.text,
      ),
  );
  assert(selected, 'The proof must contain a completed task with a delivered reply');
  const task = runtime.api.task(selected.id) as TaskDetail;
  const artifacts = (task.deliveredResults ?? [])
    .filter((reply) => reply.deliveryState === 'acknowledged')
    .flatMap((reply) => reply.artifacts);
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 1365,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  const taskUrl = new URL('/', app.listeningOrigin);
  taskUrl.searchParams.set('task', selected.id);
  await cdp('Page.navigate', { url: taskUrl.toString() });
  await waitFor("document.querySelector('#owner-password') !== null", 'the password field');
  await evaluate(
    `document.querySelector('#owner-password').value=${JSON.stringify(token)};document.querySelector('#login-form').requestSubmit();`,
  );
  await waitFor(
    "document.querySelector('.chat-message-assistant .chat-markdown')?.innerText",
    'the persisted reply',
  );
  assert.equal(await evaluate("document.querySelector('.topbar h1').textContent"), taskTitle(selected));
  assert.equal(await evaluate("document.querySelector('.task-status').textContent"), '已完成');
  assert.equal(
    await evaluate("document.querySelector('#tasks [aria-current=page] span').textContent"),
    taskTitle(selected),
  );
  assert(!(await evaluate('document.body.innerText')).includes(token));
  for (const artifact of artifacts) {
    const path = '/v1/artifacts/' + encodeURIComponent(artifact.id);
    assert(
      await evaluate(`[...document.querySelectorAll('.chat-message-assistant a[download]')].some(link =>
      link.getAttribute('href') === ${JSON.stringify(path)})`),
    );
    assert.equal(await evaluate(`fetch(${JSON.stringify(path)}).then(response=>response.status)`), 200);
  }
  await evaluate("document.querySelector('button[aria-label=任务详情]').click()");
  await waitFor(
    "document.querySelector('section[aria-label=任务详情] h3')?.textContent",
    'the task details drawer',
  );
  assert.equal(
    await evaluate("document.querySelector('section[aria-label=任务详情] dd').textContent"),
    '已完成',
  );
  if (task.assignments.length) {
    assert(
      await evaluate(
        "[...document.querySelectorAll('section[aria-label=任务详情] summary')].some(node => node.textContent === '派工')",
      ),
    );
  }
  await evaluate("document.querySelector('section[aria-label=任务详情] button[aria-label=关闭]').click()");
  await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }).then((r) =>
    writeFile(join(output, 'desktop.png'), Buffer.from(r.data, 'base64')),
  );
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 1,
    mobile: true,
  });
  await new Promise((r) => setTimeout(r, 200));
  const widths = await evaluate(
    '({width:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth})',
  );
  assert(widths.scroll <= widths.width + 1, 'Mobile layout has horizontal overflow');
  await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }).then((r) =>
    writeFile(join(output, 'mobile.png'), Buffer.from(r.data, 'base64')),
  );
  let cli = '';
  await runRuntimeCli(['task', selected.id], {
    env: { X_AGENT_URL: app.listeningOrigin, X_AGENT_TOKEN: token },
    write: (text) => {
      cli += text;
    },
  });
  const cliTask = JSON.parse(cli) as TaskDetail;
  assert.equal(cliTask.task?.id, selected.id);
  assert.equal(cliTask.task?.status, 'completed');
  assert.deepEqual(cliTask.deliveredResults, task.deliveredResults);
  evidence.taskId = selected.id;
  evidence.webAndCliStateMatch = true;
  evidence.artifactsReadable = artifacts.length;
  evidence.mobileWidths = widths;
  evidence.desktop = 'desktop.png';
  evidence.mobile = 'mobile.png';
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.error = String(error);
  process.exitCode = 1;
} finally {
  if (ws?.readyState === WebSocket.OPEN && browser.exitCode === null) {
    const closed = new Promise<void>((resolve) => browser.once('exit', () => resolve()));
    ws.send(JSON.stringify({ id: Number.MAX_SAFE_INTEGER, method: 'Browser.close' }));
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 1500))]);
  }
  ws?.close();
  if (browser.exitCode === null) browser.kill();
  await app.close();
  await runtime.api.close();
  await writeFile(join(output, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify(evidence, null, 2));
}
