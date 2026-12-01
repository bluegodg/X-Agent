import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';
import { OwnerLogin } from '../src/runtime/owner-access.js';
import { KernelDatabase } from '../src/runtime/storage/database.js';
import { OwnedProcessTree } from '../src/runtime/adapters/execution/pi-process-tree.js';
import type {
  ExecutionReport,
  ExecutionInput,
  InputConsumptionReceipt,
  AssignmentExecutionSpec,
  WorkerGateway,
  WorkerObservation,
  WorkerActivity,
} from '../src/kernel/execution/contracts.js';
import type { CoreRecord, MemoryCorePort } from '../src/kernel/memory/index.js';
import type { Task } from '../src/kernel/tasks/index.js';

// UI regression only: the real application/HTTP/storage run with controlled model,
// memory and worker ports. No API keys, external messages or production state are used.
const root = resolve('.x-agent-next/verification', `workbench-${Date.now()}`);
const password = `isolated-workbench-owner-${randomUUID()}`;
const observations = new Map<string, WorkerObservation>();
const simulatedExecutions = new Map<string, AssignmentExecutionSpec>();
const receivedInputs: Array<{ assignmentId: string; text: string }> = [];
const workControls: Array<{ assignmentId: string; workId: string; action: string }> = [];
const coreRecords = new Map<string, CoreRecord[]>();
const conversationGreeting = '你好，工作台对话验证。';
const conversationFollowup = '你还记得我刚才的问候吗？';
const conversationFirstAnswer = '你好，这是一条由 Worker 生成的工作台对话回复。';
const conversationNextAnswer = '记得，你刚才说“你好，工作台对话验证。”，这是同一会话的后续 Worker 回复。';
let allowFollowupResult = false;
let releaseConversationRouting: (() => void) | undefined;
const conversationRoutingGate = new Promise<void>((done) => {
  releaseConversationRouting = done;
});
// These are controlled-port facts for this UI fixture, not native SDK/model evidence.
// A simulated turn reads the supplied input, then covers it before returning its reply.
function simulatedConsumption(
  spec: AssignmentExecutionSpec,
  input: ExecutionInput,
): InputConsumptionReceipt[] {
  const at = new Date().toISOString();
  const common = {
    inputId: input.id,
    taskId: spec.taskId,
    assignmentId: spec.assignmentId,
    epoch: spec.epoch,
    nativeMessageId: `ui-simulated-message:${spec.assignmentId}:${input.id}`,
    nativeEntryId: `ui-simulated-entry:${spec.assignmentId}:${input.id}`,
    at,
  };
  return [
    {
      ...common,
      id: `ui-simulated-read:${spec.assignmentId}:${input.id}`,
      stage: 'read',
      evidence: 'native_history',
    },
    {
      ...common,
      id: `ui-simulated-covered:${spec.assignmentId}:${input.id}`,
      stage: 'covered',
      coveredByEntryId: `ui-simulated-turn:${spec.assignmentId}:${input.id}`,
      evidence: 'turn_end',
    },
  ];
}
const heldResponses = new Map<string, { arrived: boolean; gate: Promise<void>; release(): void }>();
function holdMessageResponse(text: string) {
  let release!: () => void;
  const gate = new Promise<void>((done) => {
    release = done;
  });
  const entry = { arrived: false, gate, release };
  heldResponses.set(text, entry);
  return entry;
}
const core: MemoryCorePort = {
  health: async () => ({ available: true, keywordIndex: true }),
  add: async (generation, session, content) => {
    const record = { id: randomUUID(), content };
    coreRecords.set(`${generation}:${session}`, [record]);
    return [record.id];
  },
  query: async (generation, session) => coreRecords.get(`${generation}:${session}`) ?? [],
  search: async (generation, query) =>
    [...coreRecords]
      .filter(([key]) => key.startsWith(`${generation}:`))
      .flatMap(([, values]) => values)
      .filter((record) => record.content.includes(query)),
  deleteSession: async (generation, session) => {
    coreRecords.delete(`${generation}:${session}`);
  },
};
const worker: WorkerGateway = {
  capabilities: () => ({
    persistentSession: false,
    liveInput: true,
    structuredIssues: true,
    memoryRequest: true,
    learningProposal: false,
    cooperativeStop: true,
    detachable: true,
    inputConsumption: true,
    backgroundWork: true,
    subagents: true,
  }),
  start: async (spec: AssignmentExecutionSpec) => {
    simulatedExecutions.set(spec.assignmentId, structuredClone(spec));
    const nextConversation = spec.inputs.some((input) => input.text.includes(conversationFollowup));
    const conversation =
      nextConversation || spec.inputs.some((input) => input.text.includes(conversationGreeting));
    const finished = conversation || spec.inputs.some((input) => input.text.includes('已完成的财务摘要'));
    const report: ExecutionReport | undefined = finished
      ? {
          assignmentId: spec.assignmentId,
          epoch: spec.epoch,
          outcome: 'result',
          handledInputIds: spec.inputs.filter((input) => input.role !== 'reference').map((input) => input.id),
          text: conversation
            ? nextConversation
              ? conversationNextAnswer
              : conversationFirstAnswer
            : '已完成财务摘要：收入 47，成本 19，利润 28。',
          artifacts: conversation
            ? []
            : [
                {
                  id: `upload-${spec.assignmentId}`,
                  taskId: spec.taskId,
                  assignmentId: spec.assignmentId,
                  name: '财务摘要.md',
                  mediaType: 'text/markdown',
                  text: '# 财务摘要\n收入 47，成本 19，利润 28。',
                },
              ],
        }
      : undefined;
    observations.set(spec.assignmentId, {
      assignmentId: spec.assignmentId,
      state: finished ? 'result' : 'running',
      events: [],
      inputs: spec.inputs.flatMap((input) => simulatedConsumption(spec, input)),
      report,
      observedAt: new Date().toISOString(),
    });
    return {
      commandId: `start-${spec.assignmentId}`,
      assignmentId: spec.assignmentId,
      stage: 'confirmed',
      scope: 'local_assignment',
    };
  },
  observe: async (id) => {
    const observation = observations.get(id);
    if (!observation) throw Error('Unknown isolated UI run');
    if (!allowFollowupResult && observation.report?.text === conversationNextAnswer)
      return { ...observation, state: 'running', report: undefined };
    return observation;
  },
  reconcileNativeTool: async (assignmentId, _placement, toolCallId, disposition) => {
    const previous = observations.get(assignmentId);
    assert(previous);
    assert(previous.nativeEffects?.some((effect) => effect.toolCallId === toolCallId));
    observations.set(assignmentId, {
      ...previous,
      nativeEffects: previous.nativeEffects!.map((effect) =>
        effect.toolCallId === toolCallId
          ? { ...effect, state: 'result', finishedAt: new Date().toISOString() }
          : effect,
      ),
    });
    return {
      commandId: `ui-native-reconcile:${assignmentId}:${toolCallId}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_assignment',
      detail: disposition,
    };
  },
  controlWork: async (assignmentId, _placement, control) => {
    const previous = observations.get(assignmentId);
    assert(previous);
    const work = previous.work?.find((item) => item.id === control.workId);
    assert(work, 'The UI must control an actual observed work record');
    assert.equal(control.action, 'stop', 'Only the isolated stop scenario is configured');
    workControls.push({ assignmentId, workId: work.id, action: control.action });
    const stopped = {
      ...work,
      state: 'stopped' as const,
      updatedAt: new Date().toISOString(),
      settledAt: new Date().toISOString(),
      result: { text: 'The isolated execution port confirms this specific job stopped.' },
      resultWake: { stage: 'withdrawn' as const, generation: 0 },
    };
    observations.set(assignmentId, {
      ...previous,
      work: previous.work!.map((item) => (item.id === work.id ? stopped : item)),
      observedAt: new Date().toISOString(),
    });
    return {
      commandId: `ui-work-stop:${assignmentId}:${work.id}`,
      assignmentId,
      stage: 'confirmed',
      scope: 'local_assignment',
      work: stopped,
    };
  },
  deliverInput: async (assignmentId, _placement, input) => {
    receivedInputs.push({ assignmentId, text: input.text });
    const spec = simulatedExecutions.get(assignmentId),
      previous = observations.get(assignmentId);
    assert(spec && previous, 'A live input must belong to an existing isolated UI run');
    const report =
      previous.report &&
      spec.inputs.some((item) => item.text.includes(conversationGreeting)) &&
      input.text.includes(conversationFollowup)
        ? {
            ...previous.report,
            text: conversationNextAnswer,
            handledInputIds: [
              ...new Set([
                ...(previous.report.handledInputIds ?? []),
                ...(input.role === 'reference' ? [] : [input.id]),
              ]),
            ],
          }
        : previous.report;
    observations.set(assignmentId, {
      ...previous,
      inputs: [...(previous.inputs ?? []), ...simulatedConsumption(spec, input)],
      report,
      observedAt: new Date().toISOString(),
    });
    return { commandId: input.id, assignmentId, stage: 'delivered', scope: 'local_assignment' };
  },
  requestStop: async (assignmentId) => {
    const previous = observations.get(assignmentId);
    if (previous) observations.set(assignmentId, { ...previous, state: 'stopped' });
    return { commandId: `stop-${assignmentId}`, assignmentId, stage: 'confirmed', scope: 'local_assignment' };
  },
  detach: async (assignmentId) => ({
    commandId: `detach-${assignmentId}`,
    assignmentId,
    stage: 'confirmed',
    scope: 'local_tracking',
  }),
};

await mkdir(root, { recursive: true });
const projectDir = join(root, 'settings-project');
await mkdir(projectDir);
const runtime = await createRuntime(
  runtimeConfig({
    X_AGENT_ID: `workbench-${randomUUID()}`,
    X_AGENT_OWNER_ID: 'workbench-owner',
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'inbox'),
    X_AGENT_WORKSPACE_ROOTS: JSON.stringify([{ path: projectDir, access: 'write' }]),
    X_AGENT_CONCURRENCY: '8',
    X_AGENT_CODEX_ENABLED: 'false',
    X_AGENT_CLAUDE_ENABLED: 'false',
  }),
  {
    memoryCore: core,
    reviewReply: async input => input.text,
    decision: {
      decide: async (input) => {
        if (input.information.text === conversationGreeting) await conversationRoutingGate;
        return { action: 'new', reason: `Isolated UI request: ${input.information.text}` };
      },
    },
    worker: () => worker,
  },
);
const app = createRuntimeHttp(runtime.api, runtime.config.token, new OwnerLogin(runtime.config.token, {
  dataDir: runtime.config.dataDir,
  tokenAsPassword: false,
}));
let transcriptReads = 0;
const workspaceWriteRequests = new Map<string, string[]>();
let holdTranscript: { arrived: boolean; gate: Promise<void>; release(): void } | undefined;
app.addHook('onSend', async (request, reply, payload) => {
  if (request.headers['idempotency-key'] && /^\/v1\/workspaces\//.test(request.url)) {
    const attempts = workspaceWriteRequests.get(request.url) ?? [];
    attempts.push(String(request.headers['idempotency-key']));
    workspaceWriteRequests.set(request.url, attempts);
    if (attempts.length === 1 && reply.statusCode === 200) {
      reply.code(503);
      return JSON.stringify({ error: '测试：写入后回执丢失' });
    }
  }
  if (request.url.includes('/transcript?')) {
    transcriptReads++;
    if (holdTranscript && !holdTranscript.arrived) {
      holdTranscript.arrived = true;
      await holdTranscript.gate;
    }
  }
  const text = (request.body as { text?: string } | undefined)?.text;
  const held = text && heldResponses.get(text);
  if (request.url === '/v1/messages' && held) {
    held.arrived = true;
    await held.gate;
  }
  return payload;
});
await app.listen({ host: '127.0.0.1', port: 0 });
async function settle() {
  for (let i = 0; i < 8; i++) await runtime.api.tick();
}
const completed = runtime.api.createTask({
  text: '已完成的财务摘要：列出收入、成本和利润。',
  sourceId: 'ui-completed',
}) as Task;
const awaiting = runtime.api.createTask({
  text: '准备需要主人确认的项目方案',
  sourceId: 'ui-awaiting',
}) as Task;
await settle();
const awaitingCurrent = runtime.services.tasks.get(awaiting.id);
assert.equal(
  runtime.services.tasks.get(completed.id).status,
  'completed',
  'UI seed result was not delivered',
);
assert(awaitingCurrent.currentAssignmentId, 'The UI decision fixture needs its own actual Assignment');
await runtime.api.learn({ key: 'preference.language', text: '技术文档默认使用中文。' });
runtime.api.registerPeer({
  id: 'isolated-finance-colleague',
  kind: 'human',
  displayName: '财务同事（验证联系人）',
});
runtime.api.registerNode({
  id: 'isolated-work-pc',
  token: `node-${randomUUID()}`,
  roles: ['tools', 'harness'],
  resources: ['input', 'artifacts'],
  harnesses: ['pi'],
});
runtime.api.registerPeer({ id: 'isolated-agent-colleague', kind: 'agent' });
const hostErrors: string[] = [];
const timer = setInterval(() => {
  void runtime.api.tick().catch((error) => hostErrors.push(String(error)));
}, 50);

const port = await new Promise<number>((resolvePort, reject) => {
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    assert(address && typeof address !== 'string');
    server.close((error) => (error ? reject(error) : resolvePort(address.port)));
  });
});
const browser = spawn(
  process.env.X_AGENT_BROWSER_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  [
    '--headless',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    `--user-data-dir=${join(root, 'browser-profile')}`,
    `--remote-debugging-port=${port}`,
    'about:blank',
  ],
  { windowsHide: true, stdio: 'ignore' },
);
const browserTree = new OwnedProcessTree(browser);
let ws: WebSocket | undefined;
const errors: unknown[] = [];
const externalRequests: string[] = [];
const workControlHttpRequests: string[] = [];
const feedbackReadHttpRequests: string[] = [];
let confirmDialog: string | undefined;
const evidence: Record<string, unknown> = {
  root,
  mode: 'Real Edge + real HTTP/SQLite; controlled model/Core/Worker ports',
  isolated: true,
  externalModelCalls: 0,
  checks: {},
  startedAt: new Date().toISOString(),
};
const checks = evidence.checks as Record<string, unknown>;
const delay = (ms: number) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
async function wait<T>(name: string, read: () => Promise<T | undefined>, timeout = 12000): Promise<T> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (errors.length) throw Error(`Browser JavaScript error before ${name}: ${JSON.stringify(errors[0])}`);
    const value = await read();
    if (value !== undefined) return value;
    await delay(60);
  }
  throw Error(`Timed out: ${name}`);
}
try {
  const target = await wait(
    'browser debugging target',
    async () => {
      try {
        const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
          type: string;
          webSocketDebuggerUrl: string;
        }>;
        return targets.find(
          (value) => value.type === 'page' && 'url' in value && value.url === 'about:blank',
        );
      } catch {
        return undefined;
      }
    },
    30000,
  );
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((resolveOpen, reject) => {
    ws!.addEventListener('open', () => resolveOpen());
    ws!.addEventListener('error', () => reject(Error('CDP connection failed')));
  });
  let sequence = 0;
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails);
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error')
      errors.push(message.params);
    if (message.method === 'Page.javascriptDialogOpening') {
      const accept = confirmDialog !== undefined && message.params.message.includes(confirmDialog);
      if (!accept) errors.push({ unexpectedDialog: message.params.message });
      confirmDialog = undefined;
      void cdp('Page.handleJavaScriptDialog', { accept }).catch(error => errors.push(String(error)));
    }
    if (
      message.method === 'Network.requestWillBeSent' &&
      /^https?:/.test(message.params.request.url) &&
      !message.params.request.url.startsWith(`${app.listeningOrigin}/`)
    )
      externalRequests.push(message.params.request.url);
    if (message.method === 'Network.requestWillBeSent' && message.params.request.method === 'POST') {
      const url = new URL(message.params.request.url);
      if (
        url.origin === app.listeningOrigin &&
        /\/assignments\/[^/]+\/work\/[^/]+\/control$/.test(url.pathname)
      )
        workControlHttpRequests.push(url.pathname);
      if (url.origin === app.listeningOrigin && /^\/v1\/feedback\/[^/]+\/read$/.test(url.pathname))
        feedbackReadHttpRequests.push(url.pathname);
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(Error(message.error.message));
    else request.resolve(message.result);
  });
  const cdp = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((resolveCall, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(Error('Browser command timed out: ' + method));
      }, 15000);
      pending.set(id, {
        resolve(value) {
          clearTimeout(timeout);
          resolveCall(value);
        },
        reject(error) {
          clearTimeout(timeout);
          reject(error);
        },
      });
      ws!.send(JSON.stringify({ id, method, params }));
    });
  const evaluate = async (expression: string) => {
    const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails)
      throw Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  };
  const visible = (selector: string) =>
    evaluate(
      `(()=>{const node=document.querySelector(${JSON.stringify(selector)});if(!node||node.hidden||getComputedStyle(node).display==='none'||getComputedStyle(node).visibility==='hidden')return false;const rect=node.getBoundingClientRect();return rect.width>0&&rect.height>0&&rect.right>0&&rect.left<innerWidth&&rect.bottom>0&&rect.top<innerHeight;})()`,
    );
  const click = async (selector: string) => {
    let previousPoint: { x: number; y: number } | undefined;
    const point = await wait(`clickable control ${selector}`, async () => {
      const candidate = await evaluate(
        `(()=>{const node=document.querySelector(${JSON.stringify(selector)});if(!node||node.disabled)return null;node.scrollIntoView({block:'nearest',inline:'nearest'});const rect=node.getBoundingClientRect();const x=rect.left+rect.width/2,y=rect.top+rect.height/2;if(rect.width<=0||rect.height<=0||x<0||x>=innerWidth||y<0||y>=innerHeight)return null;const hit=document.elementFromPoint(x,y);if(hit!==node&&!node.contains(hit))return null;return {x,y};})()`,
      );
      if (!candidate) return undefined;
      const stable =
        previousPoint &&
        Math.abs(previousPoint.x - candidate.x) < 0.5 &&
        Math.abs(previousPoint.y - candidate.y) < 0.5;
      previousPoint = candidate;
      return stable ? candidate : undefined;
    });
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...point });
  };
  const shown = (name: string, selector: string) => wait(name, async () => (await visible(selector)) || undefined);
  const byText = async (selector: string, text: string) => evaluate(
    "(document.querySelector(" + JSON.stringify(selector) + ")?.innerText ?? '').includes(" + JSON.stringify(text) + ")",
  );
  const has = (name: string, selector: string, text: string) =>
    wait(name, async () => (await byText(selector, text)) || undefined);
  const clickText = async (selector: string, label: string) => {
    await wait('button ' + label, async () => (await evaluate(
      "(() => { const node = [...document.querySelectorAll(" + JSON.stringify(selector) + ")].find(n => n.textContent.trim() === " + JSON.stringify(label) + "); if (!node) return false; node.setAttribute('data-smoke-control', 'selected'); return true; })()",
    )) || undefined);
    await click('[data-smoke-control="selected"]');
    await evaluate("document.querySelector('[data-smoke-control=selected]')?.removeAttribute('data-smoke-control')");
  };
  const fill = async (selector: string, value: string) => {
    await evaluate("document.querySelector(" + JSON.stringify(selector) + ")?.scrollIntoView({block:'nearest'})");
    await shown('input ' + selector, selector);
    await evaluate(
      "(() => { const node = document.querySelector(" + JSON.stringify(selector) + "); const prototype = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, " + JSON.stringify(value) + "); node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true })); })()",
    );
  };
  const submit = async (selector: string, values: Record<string, string>) => {
    for (const [name, value] of Object.entries(values))
      await fill(selector + ' [name="' + name + '"]', value);
    await click(selector + ' button:is([type=submit], :not([type]))');
  };
  const screenshot = async (file: string) => {
    const { data } = await cdp('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await writeFile(join(root, file), Buffer.from(data, 'base64'));
  };
  const assertNoOverflow = async (label: string) => {
    const widths = await evaluate('({viewport: innerWidth, scroll: document.documentElement.scrollWidth})');
    assert(widths.scroll <= widths.viewport + 1, label + ' overflows horizontally');
    return widths;
  };
  const assertColor = async (selector: string, property: 'color' | 'backgroundColor', expected: 'red' | 'green' | 'lake blue') => {
    const color: string = await evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).${property}`);
    const channels = color.match(/[\d.]+/g)?.slice(0, 3).map(Number);
    assert(channels?.length === 3 && color.startsWith('rgb'), `Unexpected browser color: ${color}`);
    const [red, green, blue] = channels;
    // Checking the hue fraction also works for the pale fill on a selected task.
    const matches = expected === 'lake blue'
      ? blue > green && green > red && green - red >= (blue - red) * 0.55
      : expected === 'red' ? red > Math.max(green, blue) + 8 : green > Math.max(red, blue) + 8;
    assert(matches, `${selector} ${property} should be ${expected}, received ${color}`);
  };
  const mascotPath = '/assets/x-agent-mascot.png';
  const iconPath = '/assets/x-agent-icon.png';
  const workingPath = '/assets/x-agent-working.gif';
  const sidebarMark = '.sidebar-brand img.brand-mark';
  const welcomeMark = '#empty-state img.brand-mark';
  const replyMark = (motion: string) => `#task-detail [data-reply-motion="${motion}"]`;
  const setMotionPreference = (value: 'reduce' | 'no-preference') =>
    cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value }] });
  const assertMascot = async (selector: string, path: string) => {
    await shown('visible mascot in ' + selector, selector);
    const image = await wait('decoded ' + path + ' in ' + selector, async () => {
      const decoded = await evaluate(`(async () => {
        const mascot = document.querySelector(${JSON.stringify(selector)});
        if (mascot?.currentSrc !== ${JSON.stringify(app.listeningOrigin + path)} || !mascot.complete) return null;
        await mascot.decode();
        return { path: new URL(mascot.currentSrc).pathname, width: mascot.naturalWidth, height: mascot.naturalHeight };
      })()`);
      return decoded ?? undefined;
    });
    assert(image.width > 0 && image.height > 0, 'Missing mascot pixels in ' + selector);
    return image;
  };
  const taskRow = (id: string) => '#tasks .task-row[data-task-id="' + id + '"]';
  const assertWelcomeLogoFits = async () => {
    assert(await evaluate(`(() => {
      const logo = document.querySelector('.welcome-emblem img').getBoundingClientRect();
      const frame = document.querySelector('.welcome-emblem').getBoundingClientRect();
      const heading = document.querySelector('#empty-state h2').getBoundingClientRect();
      return logo.width > 0 && logo.left >= frame.left - 1 && logo.right <= frame.right + 1 &&
        logo.bottom <= frame.bottom + 1 && logo.bottom < heading.top;
    })()`), 'The welcome mascot should fit its frame above the heading');
  };
  const showTask = (id: string) => click(taskRow(id));
  const awaitingRow = taskRow(awaiting.id);
  const completedRow = taskRow(completed.id);

  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Network.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 990, deviceScaleFactor: 1, mobile: false });
  await setMotionPreference('no-preference');
  await cdp('Page.navigate', { url: app.listeningOrigin + '/' });
  await shown('first-run password screen', '#password-confirm');
  assert.equal((await fetch(app.listeningOrigin + '/v1/snapshot')).status, 401);
  for (const [path, contentType, signature] of [
    [mascotPath, 'image/png', '89504e470d0a1a0a'],
    [iconPath, 'image/png', '89504e470d0a1a0a'],
    [workingPath, 'image/gif', '474946383961'],
  ] as const) {
    const response = await fetch(app.listeningOrigin + path, { redirect: 'error' });
    assert.equal(response.status, 200, 'Public branding asset ' + path);
    assert.equal(response.headers.get('content-type')?.split(';')[0], contentType);
    assert.equal(Buffer.from(await response.arrayBuffer()).subarray(0, signature.length / 2).toString('hex'), signature);
  }
  const loginMascot = await assertMascot('.login-card img.brand-mark', mascotPath);
  const faviconUrl = await evaluate("document.querySelector('link[rel~=icon]')?.href");
  assert.equal(faviconUrl, app.listeningOrigin + iconPath);
  const favicon = await evaluate(`(async () => {
    const icon = new Image();
    icon.src = ${JSON.stringify(faviconUrl)};
    await icon.decode();
    return { width: icon.naturalWidth, height: icon.naturalHeight };
  })()`);
  assert(favicon.width > 0 && favicon.height > 0, 'The tab icon must decode before sign-in');
  await screenshot('first-start.png');
  await submit('#login-form', { password, confirmation: password + 'x' });
  await has('password confirmation required', '#login-form [role=alert]', '两次输入');
  await assertColor('#login-form [role=alert]', 'color', 'red');
  await submit('#login-form', { password, confirmation: password });
  await shown('authenticated application', '#message-text');
  const { cookies } = await cdp('Network.getCookies', { urls: [app.listeningOrigin + '/v1/snapshot'] });
  const sessionCookie = cookies.find((cookie: { name: string }) => cookie.name.startsWith('x_agent_owner_'));
  assert.equal(sessionCookie?.httpOnly, true);
  assert.equal(sessionCookie?.sameSite, 'Strict');
  assert.equal(await evaluate("sessionStorage.getItem('x-agent-token')"), null);
  assert.equal(await evaluate('document.cookie'), '');
  await cdp('Page.reload');
  await shown('authenticated application after reload', '#message-text');
  await has('welcome screen', '#empty-state', '有什么可以帮你');
  await shown('only active task has a visible spinner', awaitingRow + ' .task-running');
  const runningMark = await assertMascot(sidebarMark, workingPath);
  const runningWelcomeMark = await assertMascot(welcomeMark, workingPath);
  await setMotionPreference('reduce');
  const reducedMotionMark = await assertMascot(sidebarMark, iconPath);
  const reducedMotionWelcomeMark = await assertMascot(welcomeMark, mascotPath);
  await setMotionPreference('no-preference');
  await assertMascot(sidebarMark, workingPath);
  await assertMascot(welcomeMark, workingPath);
  await fill('#task-search', '无匹配的测试标题');
  await has('search hides the running task', '#tasks', '没有匹配的工作');
  await assertMascot(sidebarMark, workingPath);
  await fill('#task-search', '');

  const question = runtime.services.tasks.reportIssue({
    taskId: awaiting.id,
    assignmentId: awaitingCurrent.currentAssignmentId!,
    kind: 'needs_decision',
    question: '这份项目方案是否按中文版本继续准备？',
  });
  await has('last active task now needs an owner reply', awaitingRow + ' .task-needs-reply', '需要回复');
  assert(!runtime.services.tasks.list().some(task => task.status === 'running'));
  const idleMark = await assertMascot(sidebarMark, iconPath);
  const idleWelcomeMark = await assertMascot(welcomeMark, mascotPath);
  await assertWelcomeLogoFits();
  const ongoing = runtime.api.createTask({ text: '整理下周的项目会议材料', sourceId: 'ui-ongoing' }) as Task;
  const ongoingRow = taskRow(ongoing.id);
  runtime.api.createTask({
    text: '文本安全检查 <img src=x onerror="window.__workbenchUnsafe=1">',
    sourceId: 'ui-text-safety',
  });
  await shown('running task has a visible spinner', ongoingRow + ' .task-running');
  await assertMascot(sidebarMark, workingPath);
  await assertMascot(welcomeMark, workingPath);
  checks.mascot = {
    login: loginMascot,
    sidebar: {
      running: runningMark,
      idle: idleMark,
      reducedMotion: reducedMotionMark,
      restoredAfterMotionChange: true,
      runningWhileFiltered: true,
      restartedWithNewTask: true,
    },
    landing: {
      running: runningWelcomeMark,
      idle: idleWelcomeMark,
      reducedMotion: reducedMotionWelcomeMark,
      restoredAfterMotionChange: true,
      restartedWithNewTask: true,
    },
    favicon: { path: iconPath, ...favicon },
    bothAssetsPublicPngs: true,
    workingAssetPublicGif: true,
  };
  assert(await evaluate(`document.querySelector(${JSON.stringify(ongoingRow + ' .task-running')})
    .getAnimations({subtree: true}).some(animation => animation.effect.getTiming().iterations === Infinity)`),
    'The running indicator must keep animating');
  await shown('unopened completed result has an unread dot', completedRow + ' .task-dot');
  await has('a task waiting for the owner asks for a reply', awaitingRow + ' .task-needs-reply', '需要回复');
  await assertColor(awaitingRow + ' .task-needs-reply', 'color', 'lake blue');
  assert(!(await visible(awaitingRow + ' .task-running')));
  assert(!(await visible(ongoingRow + ' .task-dot')));
  assert(!(await evaluate('document.body.innerText')).includes(password));
  await has('escaped task title is rendered', '#tasks', '文本安全检查');
  assert.equal(await evaluate('window.__workbenchUnsafe'), undefined);
  assert.equal(await evaluate("document.querySelectorAll('img[src=x]').length"), 0);
  await assertWelcomeLogoFits();
  await screenshot('home-desktop.png');
  checks.login = { unauthorizedBeforeSetup: true, mismatchRejected: true, sameSiteHttpOnlyCookie: true, sessionPersistsAcrossReload: true };

  const suggestionCount = await evaluate("document.querySelectorAll('.chat-suggestions button').length");
  assert(suggestionCount > 0);
  await clickText('nav.sidebar-bottom button', '设置');
  await clickText('nav.settings-navigation button', '项目工作区');
  await clickText('.settings-editor summary', '登记已有目录');
  await submit('#register-workspace', { name: '写入核对', nodeId: 'host', rootPath: projectDir, access: 'write' });
  await clickText('#registered-workspaces button', '浏览目录');
  await clickText('#workspace-browser button', '新建目录');
  await submit('#workspace-browser form', { name: 'meeting' });
  await has('unknown mkdir shown', '#workspace-browser', '待核对的目录创建');
  await rename(join(projectDir, 'meeting'), join(projectDir, 'renamed'));
  await clickText('#workspace-browser button', '关闭');
  await clickText('#registered-workspaces button', '浏览目录');
  await clickText('#workspace-browser button', '重试原操作');
  await wait('mkdir receipt reconciled', async () => !(await byText('#workspace-browser', '待核对的目录创建')) || undefined);
  await assert.rejects(stat(join(projectDir, 'meeting')), { code: 'ENOENT' });
  await evaluate(`(() => {
    const input = document.querySelector('#workspace-browser input[type=file]');
    const transfer = new DataTransfer(); transfer.items.add(new File(['original'], 'draft.txt'));
    input.files = transfer.files; input.dispatchEvent(new Event('change', {bubbles:true}));
  })()`);
  await has('unknown upload shown', '#workspace-browser', '待核对的文件上传');
  assert.equal(await readFile(join(projectDir, 'draft.txt'), 'utf8'), 'original');
  await writeFile(join(projectDir, 'draft.txt'), 'later edit');
  await cdp('Page.reload');
  await clickText('nav.sidebar-bottom button', '设置');
  await clickText('nav.settings-navigation button', '项目工作区');
  await clickText('#registered-workspaces button', '浏览目录');
  await clickText('#workspace-browser button', '重试原操作');
  await wait('upload receipt reconciled', async () => !(await byText('#workspace-browser', '待核对的文件上传')) || undefined);
  assert.equal(await readFile(join(projectDir, 'draft.txt'), 'utf8'), 'later edit');
  assert.equal(workspaceWriteRequests.size, 2);
  for (const ids of workspaceWriteRequests.values()) {
    assert.equal(ids.length, 2);
    assert.equal(ids[0], ids[1]);
  }
  checks.workspaceWriteReceipts = Object.fromEntries(workspaceWriteRequests);
  await clickText('#workspace-browser button', '关闭');
  await click('#new-task');

  const initialTaskCount = runtime.services.tasks.list().length;
  await click('.chat-suggestions button');
  await wait('draft suggestion focuses composer', async () => (await evaluate(
    "document.activeElement?.id === 'message-text' && document.querySelector('#message-text').value.length > 0",
  )) || undefined);
  assert.equal(runtime.services.tasks.list().length, initialTaskCount, 'A suggestion submitted a task immediately');
  await fill('#message-text', conversationGreeting);
  await click('#message-form button[aria-label="发送"]');
  await has('pending greeting visible in Assistant UI user bubble', '.chat-message-user', conversationGreeting);
  assert(!runtime.services.tasks.list().some(task => task.goal === conversationGreeting));
  releaseConversationRouting?.();

  const conversationTask = await wait('greeting completes via the actual Host', async () =>
    runtime.services.tasks.list().find(task => task.goal === conversationGreeting && task.status === 'completed'),
  );
  await has('first answer displayed', '.chat-message-assistant', conversationFirstAnswer);
  await fill('#message-text', conversationFollowup);
  await evaluate("document.querySelector('#message-text').focus()");
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await shown('followup is running in the current Task', replyMark('running'));
  await assertMascot(replyMark('running') + ' img', workingPath);
  await shown('the first delivered answer stays static during followup', '.chat-message-assistant [data-reply-motion="idle"]');
  assert.equal(await evaluate("document.querySelectorAll('.chat-message-user [data-reply-motion]').length"), 0);
  await setMotionPreference('reduce');
  await assertMascot(replyMark('running') + ' img', iconPath);
  await setMotionPreference('no-preference');
  await assertMascot(replyMark('running') + ' img', workingPath);
  await screenshot('reply-running.png');
  allowFollowupResult = true;
  await shown('live completion animates once on the current Task', replyMark('completed'));
  assert.equal(await evaluate("document.querySelectorAll('[data-reply-motion=completed]').length"), 1);
  assert(await evaluate("document.querySelector('[data-reply-motion=completed]').getAnimations({subtree:true}).some(animation => animation.effect.getTiming().iterations === 1)"));
  await screenshot('reply-completed.png');
  await has('both answers displayed in the same thread', '#task-detail', conversationNextAnswer);
  assert(await byText('#task-detail', conversationFirstAnswer));
  assert.equal(runtime.services.tasks.get(conversationTask.id).result?.text, conversationNextAnswer);
  assert.equal((await evaluate("document.querySelectorAll('.chat-message-user').length")), 2);
  assert.equal((await evaluate("document.querySelectorAll('.chat-message-assistant').length")), 2);
  await wait('both delivered replies settle with their own avatar', async () =>
    (await evaluate("document.querySelectorAll('.chat-message-assistant [data-reply-motion=idle]').length === 2")) || undefined);
  assert(await evaluate(`[...document.querySelectorAll('.chat-message-assistant')].every(row => {
    const mark = row.querySelector('[data-reply-motion]').getBoundingClientRect();
    return mark.right <= row.querySelector('.chat-bubble').getBoundingClientRect().left;
  })`));
  await cdp('Page.reload');
  await has('both answers persist across reload', '#task-detail', conversationNextAnswer);
  assert.equal(await evaluate("document.querySelectorAll('.chat-message-assistant [data-reply-motion=idle]').length"), 2);
  assert(await byText('#task-detail', conversationFirstAnswer));
  checks.conversation = { id: conversationTask.id, suggestionPrefilledOnly: true, beforeRouting: true, sameTaskWithBothDifferentAnswers: true, sentByClickAndEnter: true, restoredAfterReload: true };
  await screenshot('conversation-desktop.png');

  const delayedMessage = '迟到 HTTP 响应应保留新会话的同文草稿。';
  const delayed = holdMessageResponse(delayedMessage);
  await click('#new-task');
  await fill('#message-text', delayedMessage);
  await click('#message-form button[aria-label="发送"]');
  await wait('submitted message has a held HTTP response', async () => delayed.arrived || undefined);
  await click('#new-task');
  await fill('#message-text', delayedMessage);
  delayed.release();
  await wait('delayed response no longer disables the composer', async () => (await evaluate(
    "!document.querySelector('#message-form button[aria-label=发送]').disabled",
  )) || undefined);
  assert.equal(await evaluate("document.querySelector('#message-text').value"), delayedMessage);
  assert.equal(await evaluate("new URLSearchParams(location.search).has('task')"), false);
  assert(await visible('#empty-state'));
  checks.lateMessageIsolation = { switchedThreadNotOverwritten: true, identicalDraftPreserved: true };

  await showTask(completed.id);
  await has('persisted financial result', '#task-detail', '利润 28');
  await shown('opening another already completed task is static while other tasks run', replyMark('idle'));
  assert.equal(await evaluate("document.querySelector('#task-detail [data-reply-motion]:not([data-reply-motion=idle])')"), null);
  await shown('opened completed task is selected without its unread dot', completedRow + '[aria-current="page"]:not(:has(.task-dot))');
  await assertColor(completedRow + '[aria-current="page"]', 'backgroundColor', 'lake blue');
  const attachment = await wait<string>('download using the real artifact route', async () =>
    (await evaluate("document.querySelector('.chat-artifact')?.href")) || undefined,
  );
  assert(new URL(attachment).pathname.startsWith('/v1/artifacts/'));
  const artifact = await evaluate("fetch(" + JSON.stringify(attachment) + ").then(async response => ({ status: response.status, text: await response.text(), disposition: response.headers.get('content-disposition') }))");
  assert.equal(artifact.status, 200);
  assert.equal(artifact.text, '# 财务摘要\n收入 47，成本 19，利润 28。');
  assert.match(artifact.disposition, /attachment/i);
  await click('.chat-artifact-toggle');
  await has('Markdown title in the delivered artifact preview', '.chat-artifact-document h1', '财务摘要');
  await has('Markdown body in the delivered artifact preview', '.chat-artifact-document p', '利润 28');
  await screenshot('task-artifact-preview.png');
  await click('.chat-artifact-toggle');
  assert(!(await visible('.chat-artifact-document')));
  checks.artifact = { authenticatedDownload: true, inlinePreview: true, body: artifact.text };
  await screenshot('task-desktop.png');
  checks.desktopWidths = await assertNoOverflow('desktop');

  const archive = new KernelDatabase(join(root, 'state', 'kernel.sqlite'));
  try {
    const assignment = [...simulatedExecutions.values()].find(item => item.taskId === completed.id);
    assert(assignment);
    const binding = { taskId: completed.id, assignmentId: assignment.assignmentId, harness: assignment.placement.harness };
    let sequence = 0;
    const native = (event: Omit<WorkerActivity, 'at' | 'sequence'>) =>
      archive.transcript.save(binding, { ...event, sequence: ++sequence, at: new Date().toISOString() });
    native({ type: 'started' });
    native({ type: 'input', text: '请重新核算收支。' });
    native({ type: 'text', nativeMessageId: 'draft', text: '核算中' });
    native({ type: 'tool_start', toolCallId: 'math', toolName: '核算', text: '47 - 19' });
    const archivedAgents = { dsh: 'DSH', codex: 'Codex', claude: 'Claude Code' };
    for (const harness of Object.keys(archivedAgents)) {
      archive.transcript.save({ ...binding, harness, assignmentId: 'archived-' + harness }, {
        type: 'started', sequence: 1, at: new Date().toISOString(),
      });
    }
    await has('Task view label and default selection', '#task-normal-view[aria-pressed="true"]', 'Task 视角');
    await assertColor('#task-normal-view[aria-pressed="true"]', 'backgroundColor', 'lake blue');
    await has('Coordinator view label', '#task-worker-view[aria-pressed="false"]', '中控视角');
    assert.equal(transcriptReads, 0, 'Normal view should not fetch the Worker transcript');
    await click('#task-worker-view');
    await has('Coordinator view selected', '#task-worker-view[aria-pressed="true"]', '中控视角');
    await assertColor('#task-worker-view[aria-pressed="true"]', 'backgroundColor', 'lake blue');
    await has('live Worker output', '#worker-transcript', '核算中');
    for (const [harness, name] of Object.entries({ pi: 'Pi · Assignment', ...archivedAgents })) {
      await has('Assignment logo for ' + harness, `.worker-assignment-header:has(svg[data-agent-logo="${harness}"] > path)`, name);
    }
    await click('#worker-transcript .worker-call summary');
    await has('tool arguments', '#worker-transcript .worker-call[open]', '47 - 19');
    native({ type: 'tool_end', toolCallId: 'math', toolName: '核算', text: '28' });
    native({ type: 'reply', phase: 'final_answer', nativeMessageId: 'draft', text: '原生最终文案 <img src=x onerror=alert(1)>' });
    native({ type: 'tool_start', toolCallId: 'read', toolName: 'read', text: 'summary.md' });
    native({ type: 'tool_end', toolCallId: 'read', toolName: 'read', text: '已读取摘要' });
    native({ type: 'tool_start', toolCallId: 'command', toolName: 'bash', text: 'verify summary.md' });
    native({ type: 'tool_end', toolCallId: 'command', toolName: 'bash', text: '核对通过' });
    native({ type: 'tool_start', toolCallId: 'fail', toolName: 'read', text: 'missing.md' });
    native({ type: 'tool_end', toolCallId: 'fail', toolName: 'read', text: '文件不存在', isError: true });
    native({ type: 'settled', text: 'completed' });
    await has('tool result arrives while expanded', '#worker-transcript .worker-call[open]', '28');
    await has('streaming draft replaced by final', '#worker-transcript', '原生最终文案');
    assert.equal(await evaluate("document.querySelectorAll('#worker-transcript .worker-output').length"), 1);
    assert(await evaluate("Boolean(document.querySelector('#worker-transcript .worker-call[open]').compareDocumentPosition(document.querySelector('#worker-transcript .worker-output')) & Node.DOCUMENT_POSITION_FOLLOWING)"));
    assert.equal(await evaluate("document.querySelectorAll('#worker-transcript img').length"), 0);
    assert(await visible('#message-text'), 'Composer remains visible in Worker view');
    const group = '.worker-tools:has(.worker-tool-summary)';
    await has('routine tools collapsed together', group + ' .worker-tool-summary[aria-expanded="false"]', '读取文件 1 次 · 运行命令 1 次');
    assert(!(await visible(group + ' .worker-call[data-state="returned"]')));
    await has('failure is visible while the group is collapsed', group + ' .worker-call[data-state="failed"]', '文件不存在');
    await screenshot('worker-view.png');
    await click(group + ' .worker-tool-summary');
    await click(group + ' .worker-call[data-state="returned"] summary');
    await has('expanded tool keeps original result', group + ' .worker-call[open]', '已读取摘要');
    await click('#task-normal-view');
    await has('normal view retains delivered text', '#task-detail', '利润 28');
    const transcriptCount = transcriptReads;
    await delay(1300);
    assert.equal(transcriptReads, transcriptCount, 'Closing Worker view should stop transcript requests');

    let release!: () => void;
    const gate = new Promise<void>(resolveGate => { release = resolveGate; });
    holdTranscript = { arrived: false, gate, release };
    await click('#task-worker-view');
    await wait('first Worker response is held', async () => holdTranscript?.arrived || undefined);
    await showTask(ongoing.id);
    holdTranscript.release();
    holdTranscript = undefined;
    await has('selected task shown after a late Worker response', '#task-detail', '整理下周的项目会议材料');
    await shown('completed result stays read after leaving it', completedRow + ':not([aria-current]):not(:has(.task-dot))');
    assert(!(await visible('#worker-transcript')));
    assert(!(await byText('#task-detail', '原生最终文案')));
    checks.workerTranscript = { input: true, streamingDraft: true, toolArguments: true, expandedIncrementalToolResult: true, toolSummaryAndVisibleFailure: true, final: true, lazy: true, composerRemains: true, selectionProtectedFromLateResponse: true, assignmentAgentLogos: true };
  } finally {
    archive.close();
  }

  await click('button[aria-label="待办事项"]');
  await has('pending decision prompt', '.drawer', question.question);
  await clickText('.drawer button', '查看任务');
  const decisionCard = `#task-detail [data-decision-id="${question.id}"]`;
  await has('inline decision on its own task', decisionCard, question.question);
  await has('opening the question keeps the reply prompt', awaitingRow + '[aria-current="page"] .task-needs-reply', '需要回复');
  assert(!(await visible('.drawer')));
  assert.equal(await evaluate(`document.querySelectorAll(${JSON.stringify(decisionCard)}).length`), 1);
  const waitingCard = `.chat-message-assistant:has([data-decision-id="${question.id}"]) [data-reply-motion="waiting"]`;
  await shown('the unanswered question has the waiting avatar', waitingCard);
  const waitingMarkIsMoving = () => evaluate(`document.querySelector(${JSON.stringify(waitingCard)})
    .getAnimations({subtree:true}).some(animation => animation.effect.getTiming().iterations === Infinity)`);
  await wait('waiting animation loops', async () => (await waitingMarkIsMoving()) || undefined);
  await setMotionPreference('reduce');
  await wait('waiting animation respects reduced motion', async () => !(await waitingMarkIsMoving()) || undefined);
  await setMotionPreference('no-preference');
  await screenshot('task-inline-decision.png');
  await fill(decisionCard + ' textarea', '同意，按中文版本继续。');
  await click(decisionCard + ' button[type=submit]');
  const resolved = await wait('approval is saved in the real task service', async () => {
    const decision = runtime.services.tasks.decision(question.id);
    return decision?.status === 'resolved' ? decision : undefined;
  });
  assert.equal(resolved.response, '同意，按中文版本继续。');
  await has('persisted inline decision receipt', decisionCard + ' .attention-receipt', '已同意');
  await assertColor(decisionCard + ' .attention-receipt[data-state="resolved"] span', 'color', 'green');
  await shown('answered task resumes with a spinner and clears its reply prompt', awaitingRow + ':not(:has(.task-needs-reply)) .task-running');
  await shown('answer returns the avatar to working', replyMark('running'));
  assert(!(await visible(replyMark('waiting'))));
  assert(!(await visible(decisionCard + ' form')));
  await cdp('Page.reload');
  await has('inline decision receipt survives reload', decisionCard + ' .attention-receipt', '已同意');
  await shown('completed result stays read across reload', completedRow + ':not(:has(.task-dot))');
  checks.recentTaskIndicators = { runningSpinner: true, completedUnreadUntilOpened: true, readSurvivesReload: true, ownerReplyPromptUntilAnswered: true };
  checks.replyMascot = { runningFollowup: true, earlierRepliesStatic: true, leftOfReply: true, completionOnce: true,
    completedTaskOpensStatic: true, waitingOnQuestion: true, resumesAfterAnswer: true, reducedMotion: true };
  await click('button[aria-label="待办事项"]');
  await has('approved decision removed', '.drawer', '暂无待办事项');
  await click('.drawer button[aria-label="关闭"]');
  checks.approval = { decisionId: question.id, status: resolved.status, answer: resolved.response, inline: true, stableReceipt: true };

  const originalRequest = runtime.services.information.receive({
    principal: runtime.api.owner, sourceId: 'ui-clarification', text: '请帮我找到会议纪要，供下次讨论。',
  }).information;
  const clarification = runtime.services.information.requestClarification(originalRequest.id, '你想看哪场会议的纪要？');
  await clickText('#tasks .task-row:has(.task-needs-reply) .task-row-title', originalRequest.text);
  const clarificationCard = `#task-detail [data-clarification-id="${clarification.id}"]`;
  await has('clarification appears after its originating message', clarificationCard, clarification.question);
  await fill(clarificationCard + ' textarea', '上次项目启动会。');
  await click(clarificationCard + ' button[type=submit]');
  const answer = await wait('clarification answer persisted by the real information flow', async () => {
    const entry = runtime.services.information.getClarification(clarification.id);
    return entry.state === 'resolved' ? entry : undefined;
  });
  assert(answer.responseInformationId);
  assert.equal(runtime.services.information.get(answer.responseInformationId).text, '上次项目启动会。');
  await has('clarification shows resolved receipt', clarificationCard + ' .attention-receipt', '已回复');
  await has('original user message still visible after clarification routing', '#task-detail', originalRequest.text);
  await has('clarification answer visible', '#task-detail', '上次项目启动会。');
  assert(!(await byText('#task-detail', 'Original request:')));
  checks.inlineClarification = { status: answer.state, sentThroughInformationFlow: true };

  await showTask(ongoing.id);
  const supplement = '请把待确认会议人员也写进去。';
  await fill('#message-text', supplement);
  await click('#message-form button[aria-label="发送"]');
  await wait('supplement actually reaches the ongoing assignment', async () => receivedInputs.some(input =>
    input.text === supplement && input.assignmentId === runtime.services.tasks.get(ongoing.id).currentAssignmentId,
  ) || undefined);
  await has('supplement appears on the same Task', '#task-detail', supplement);
  checks.supplement = { actualOngoingAssignmentReceived: true };

  await click('button[aria-label="任务详情"]');
  await clickText('.drawer summary', '修改任务要求');
  const revision = '整理下周项目会议材料并列出议程';
  await fill('.drawer textarea[name=goal]', revision);
  await click('.drawer details[open] button[type=submit]');
  await wait('task requirements updated', async () => runtime.services.tasks.get(ongoing.id).goal === revision || undefined);
  await click('.drawer button[aria-label="关闭"]');
  checks.taskRequirements = { taskId: ongoing.id, goalSaved: true };

  const nativeTask = runtime.api.createTask({ sourceId: 'ui-native-reconciliation', text: '核对已中断的原生动作' }) as Task;
  await settle();
  const execution = runtime.services.execution.listExecutions(nativeTask.id)[0];
  assert(execution);
  const toolCallId = 'ui-native-call';
  observations.set(execution.id, {
    ...observations.get(execution.id)!,
    state: 'paused',
    nativeEffects: [{ toolCallId, toolName: 'native_script', effect: 'process', state: 'unknown', startedAt: new Date().toISOString() }],
  });
  await runtime.services.execution.poll();
  runtime.services.tasks.reportIssue({
    taskId: nativeTask.id,
    assignmentId: execution.id,
    kind: 'needs_decision',
    question: '原生动作结果待核对；核对后再决定是否继续任务。',
  });
  await showTask(nativeTask.id);
  await click('button[aria-label="任务详情"]');
  await clickText('.drawer summary', '核对操作 · native_script');
  await fill('.drawer select[name=disposition]', 'completed');
  await fill('.drawer textarea[name=summary]', '已检查执行设备上的输出文件，动作只执行了一次。');
  await click('.drawer details[open] button[type=submit]');
  await wait('native reconciliation saved', async () =>
    runtime.services.execution.getExecution(execution.id).nativeEffects?.[0]?.state === 'result' &&
    runtime.services.tasks.inputs(nativeTask.id).some(input => input.text.includes(toolCallId)) || undefined,
  );
  assert.equal(runtime.services.tasks.get(nativeTask.id).status, 'waiting_decision');
  checks.nativeReconciliation = { actualHttpAndTaskService: true, didNotAutomaticallyResume: true };

  const workId = 'ui-active-owned-job';
  const workSelector = '[data-work-id="' + workId + '"]';
  const at = new Date().toISOString();
  const workObservation: WorkerObservation = {
    ...observations.get(execution.id)!,
    work: [{
      id: workId, taskId: nativeTask.id, assignmentId: execution.id, epoch: execution.epoch,
      workerId: nativeTask.workerId, kind: 'job', state: 'active', attachment: 'attached', ownerId: execution.id,
      label: '等待停止确认的后台作业', deliveryId: 'work-result:' + workId, updatedAt: at,
    }],
    observedAt: at,
  };
  observations.set(execution.id, workObservation);
  runtime.services.execution.applyObservation(execution.id, workObservation);
  await has('managed work state visible', workSelector, '等待停止确认的后台作业');
  confirmDialog = '请求停止这项后台工作';
  await clickText(workSelector + ' button', '停止工作');
  await has('specific job confirmed stopped', workSelector, '已停止');
  assert.deepEqual(workControls, [{ assignmentId: execution.id, workId, action: 'stop' }]);
  assert(workControlHttpRequests.includes('/v1/tasks/' + nativeTask.id + '/assignments/' + execution.id + '/work/' + workId + '/control'));
  assert.equal(runtime.services.tasks.get(nativeTask.id).status, 'waiting_decision');
  await click('.drawer button[aria-label="关闭"]');
  checks.managedWork = { actualHttpAndExecution: true, stoppedInDrawer: true, didNotAutomaticallyResumeTask: true };

  const feedbackKey = 'controlled-ui-feedback';
  const feedbackMessage = '受控 UI 验证：服务暂时等待恢复。';
  runtime.services.feedback.report({
    key: feedbackKey, source: 'runtime', code: 'CONTROLLED_UI_WAITING', state: 'waiting', severity: 'warning',
    taskId: ongoing.id, audience: 'owner', requiresAction: true, message: feedbackMessage,
    impact: '任务与授权保持原状态。', next: '等待服务恢复。',
  });
  const noticeId = runtime.services.feedback.incident(feedbackKey)!.latestNoticeId!;
  await click('button[aria-label="运行提示"]');
  await has('feedback notice appears', '.drawer', feedbackMessage);
  await clickText('.drawer article button', '标为已读');
  await wait('notice acknowledged by browser', async () => runtime.services.feedback.notice(noticeId).readAt || undefined);
  assert(feedbackReadHttpRequests.includes('/v1/feedback/' + noticeId + '/read'));
  assert.equal(runtime.services.feedback.incident(feedbackKey)!.state, 'waiting');
  runtime.services.feedback.resolve(feedbackKey, '受控 UI 验证：服务已恢复。');
  await has('recovery notice appears', '.drawer', '服务已恢复');
  await click('.drawer button[aria-label="关闭"]');
  checks.feedback = { readThroughActualHttp: true, readingDoesNotResolveIncident: true, recoveryShown: true };

  await clickText('nav.sidebar-bottom button', '设置');
  await shown('account password form', '#account-password-form');
  await assertColor('#account-password-form button.primary', 'backgroundColor', 'lake blue');
  checks.theme = { selectedTaskRow: 'lake blue', selectedView: 'lake blue', primaryAction: 'lake blue', replyPrompt: 'lake blue', error: 'red', resolvedReceipt: 'green' };
  await screenshot('settings-desktop.png');
  await clickText('nav.settings-navigation button', '长期记忆');
  await shown('memory recall settings', '#recall-form');
  const memoryText = '报告保持简明，并在最后列出行动项。';
  const memoryForm = '#learn-form';
  await clickText('.settings-content summary', '添加记忆');
  await submit(memoryForm, { key: 'preference.report-format', text: memoryText });
  await wait('memory saved by the web form', async () =>
    runtime.services.memory.knowledge.currentFacts().some(fact => fact.text === memoryText) || undefined,
  );
  await submit('#recall-form', { query: '报告' });
  await has('saved memory returned by recall', '#recall-result', memoryText);
  await clickText('nav.settings-navigation button', '主动观察');
  await clickText('.settings-content summary', '添加目标或承诺');
  const agendaTitle = '私下留意读书会材料';
  await submit('#agenda-goal-form', { title: agendaTitle, success: '新材料到达时在私人议程形成摘录' });
  const agendaGoal = await wait('private goal saved by the owner form', async () =>
    runtime.services.agenda.goals().find(goal => goal.title === agendaTitle));
  assert.equal(agendaGoal.allowWork,false);
  assert.equal(agendaGoal.communication,'private');
  await clickText('.settings-content summary',agendaTitle+' · 进行中');
  await clickText('.settings-content .record button','停止关注');
  await wait('stop follows the original goal', async()=>runtime.services.agenda.goal(agendaGoal.id)?.status==='cancelled' || undefined);
  checks.workAgenda = { privateByDefault:true, createdAndCancelledThroughWorkbench:true };
  await clickText('nav.settings-navigation button', '联系人与策略');
  const intakeForm = '#task-intake-form';
  await shown('task intake settings', intakeForm);
  const intakeValues = () => evaluate("Object.fromEntries(new FormData(document.querySelector('#task-intake-form')))");
  assert.deepEqual(await intakeValues(), { contact: 'allow', noncontact: 'deny' });
  await submit(intakeForm, { contact: 'ask', noncontact: 'deny' });
  await has('owner changed task intake', intakeForm + ' [role=status]', '接单策略已保存');
  assert.deepEqual(runtime.api.taskIntakeSettings(), { contact: 'ask', noncontact: 'deny' });
  checks.taskIntakeSettings = { observedDefaults: true, savedOnHost: true };
  await clickText('nav.settings-navigation button', 'Worker 预设');
  const dispatchForm = '#dispatch-preferences-form';
  const preferences = { nodeId: 'isolated-work-pc', ordinaryHarness: 'pi', complexHarness: 'codex' };
  await shown('Worker dispatch settings', dispatchForm);
  assert.equal(await evaluate("!!document.querySelector('#dispatch-preferences-form option[value=\"peer:isolated-agent-colleague\"]')"), false);
  await submit(dispatchForm, preferences);
  await has('dispatch preferences saved', dispatchForm + ' [role=status]', '派工偏好已保存');
  assert.deepEqual(runtime.api.view('workerDispatchPreferences'), preferences);
  await submit(dispatchForm, { nodeId: '' });
  await wait('cleared preferred node', async () =>
    !('nodeId' in (runtime.api.view('workerDispatchPreferences') as object)) || undefined);
  await clickText('nav.settings-navigation button', '执行设备');
  await has('registered device is listed', '.settings-content', 'isolated-work-pc');
  await clickText('nav.sidebar-bottom button', '运行记录');
  await has('host records', '.records-page', '中控协调');
  checks.settings = { unifiedAccount: true, memorySaveAndRecall: true, dispatchPreferences: true, device: true, records: true };

  await click('#new-task');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await shown('mobile composer', '#message-text');
  checks.mobileWidths = await assertNoOverflow('mobile');
  await assertWelcomeLogoFits();
  await screenshot('home-mobile.png');
  await click('button[aria-label="打开导航"]');
  await shown('mobile slide-out navigation', '.sidebar.mobile-open');
  await clickText('.sidebar.mobile-open nav.sidebar-bottom button', '设置');
  await shown('mobile settings password form', '#account-password-form');
  assert(await evaluate(`Array.from(document.querySelectorAll('.settings-navigation button')).every(button => {
    const label = document.createRange();
    label.selectNodeContents(button);
    return label.getBoundingClientRect().right <= button.getBoundingClientRect().right;
  })`), 'Each mobile settings label must fit inside its own button');
  await screenshot('settings-mobile.png');
  const mobileSettingsSections = ['Worker 预设', '执行设备', '项目工作区', '联系人与策略', '主动观察', '长期记忆', '账户与安全'];
  for (const section of mobileSettingsSections) {
    await clickText('nav.settings-navigation button', section);
    await has('mobile settings section ' + section, '#settings-panel-title', section);
    await assertNoOverflow('mobile settings ' + section);
  }
  checks.mobileSettingsSections = mobileSettingsSections;

  const otherLogin = await fetch(app.listeningOrigin + '/v1/owner/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'Smoke test second device' },
    body: JSON.stringify({ password }),
  });
  assert.equal(otherLogin.status, 200);
  const otherCookie = otherLogin.headers.get('set-cookie')?.split(';')[0];
  assert(otherCookie);
  const otherDeviceStatus = () => fetch(app.listeningOrigin + '/v1/snapshot',
    { headers: { cookie: otherCookie } }).then(response => response.status);
  assert.equal(await otherDeviceStatus(), 200);

  const updatedPassword = 'updated-' + password;
  await submit('#account-password-form', { currentPassword: password, newPassword: updatedPassword, confirmation: updatedPassword });
  await has('password change confirmed on mobile', '#account-notice', '密码已更新');
  assert.equal(await evaluate("fetch('/v1/snapshot').then(r=>r.status)"), 200);
  assert.equal(await otherDeviceStatus(), 401);
  await click('#logout');
  await shown('logged out', '#owner-password');
  assert.equal(await evaluate("fetch('/v1/snapshot').then(r=>r.status)"), 401);
  await submit('#login-form', { password });
  await shown('old password rejected', '#login-form [role=alert]');
  await submit('#login-form', { password: updatedPassword });
  await shown('new password returns to the selected settings page', '#account-password-form');
  assert.equal(await evaluate("fetch('/v1/snapshot').then(r=>r.status)"), 200);
  checks.mobileControls = { navigation: true, settings: true, changedPassword: true, otherDeviceRevoked: true, previousPasswordRejected: true, serverLogout: true };

  assert.deepEqual(errors, [], 'Browser JavaScript error');
  assert.deepEqual(hostErrors, [], 'Isolated Host tick error');
  assert.deepEqual(externalRequests, [], 'Unexpected external request');
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  releaseConversationRouting?.();
  for (const held of heldResponses.values()) held.release();
  holdTranscript?.release();
  clearInterval(timer);
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
  if (browser.exitCode === null && browser.pid)
    await Promise.race([new Promise<void>(done => browser.once('exit', () => done())), delay(1200)]);
  ws?.close();
  if (browser.exitCode === null && browser.pid) await browserTree.stop();
  await app.close();
  await runtime.api.close();
  evidence.consoleErrors = errors;
  evidence.externalRequests = externalRequests;
  evidence.finishedAt = new Date().toISOString();
  await writeFile(join(root, 'evidence.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ passed: evidence.passed, root, checks, error: evidence.error }, null, 2));
}
