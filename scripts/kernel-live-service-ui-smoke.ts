import { assignmentExecutions } from './helpers/assignment-executions.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';

// Read-only browser verification of the already running personal Host.
// Usage: node --env-file=.env.next --import tsx scripts/kernel-live-service-ui-smoke.ts <evidenceDir>
// The parent evidence supplies exact Task IDs; this script never creates a runtime or submits work.
const evidenceDirArgument = process.argv[2];
assert(evidenceDirArgument, 'Pass the existing live-service evidence directory');
const evidenceDir = resolve(evidenceDirArgument);
const source = JSON.parse(await readFile(join(evidenceDir, 'evidence.json'), 'utf8')) as {
  cases?: Record<string, unknown> | unknown[];
};
type Case = {
  taskId: string;
  name?: string;
  harness?: string;
  expectedText?: string;
  expectedReplyContains?: string;
};
const cases = [
  ...new Map(
    (Array.isArray(source.cases) ? source.cases : Object.values(source.cases ?? {}))
      .filter(
        (value): value is Case =>
          !!value &&
          typeof value === 'object' &&
          'taskId' in value &&
          typeof value.taskId === 'string' &&
          !!value.taskId,
      )
      .map((value) => [value.taskId, value]),
  ).values(),
];
assert(cases.length, 'The live evidence must name at least one exact Task ID');
const password = process.env.X_AGENT_OWNER_PASSWORD ?? process.env.X_AGENT_TOKEN;
assert(password, 'Provide the workbench login password via X_AGENT_OWNER_PASSWORD for this test');
const origin = 'http://127.0.0.1:4312';
const output = join(evidenceDir, 'live-ui');
await mkdir(output, { recursive: true });
const profile = join(output, `browser-profile-${randomUUID()}`);
const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const redact = (value: string) => value.replaceAll(password, '[redacted]');
const plain = (value: string) =>
  value
    .replace(/^\s*```[^\n]*$/gm, '')
    .replace(/^\s*(?:[-*]|\d+[.)])\s+/gm, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`#>]/g, '')
    .replace(/\s+/g, '')
    .trim();
const evidence: Record<string, unknown> = {
  origin,
  mode: 'Read-only real running Host + actual authenticated Edge rendering',
  sourceEvidence: 'evidence.json',
  startedAt: new Date().toISOString(),
  noRuntimeCreated: true,
  noWorkSubmitted: true,
  checks: [],
};
const checks = evidence.checks as Array<Record<string, unknown>>;
const apiQueries: Array<Record<string, unknown>> = [];
const browserRequests: Array<{ method: string; path: string; status?: number }> = [];
const errors: string[] = [],
  blockedWrites: string[] = [],
  externalRequests: string[] = [];
async function wait<T>(label: string, read: () => Promise<T | undefined>, timeoutMs = 20_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    assert.equal(errors.length, 0, 'Browser JavaScript failed during ' + label);
    const value = await read();
    if (value !== undefined) return value;
    await delay(100);
  }
  throw Error('Timed out: ' + label);
}
const portServer = createServer();
await new Promise<void>((done) => portServer.listen(0, '127.0.0.1', done));
const address = portServer.address();
assert(address && typeof address !== 'string');
const port = address.port;
await new Promise<void>((done, reject) => portServer.close((error) => (error ? reject(error) : done())));
const browser = spawn(
  process.env.X_AGENT_BROWSER_PATH ?? 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  [
    '--headless',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`,
    'about:blank',
  ],
  { windowsHide: true, stdio: 'ignore' },
);
let ws: WebSocket | undefined;
let cdp: ((method: string, params?: Record<string, unknown>) => Promise<any>) | undefined;
browser.on('error', (error) => errors.push(redact('Browser startup: ' + error.message)));
try {
  const target = await wait(
    'independent Edge debugging page',
    async () => {
      try {
        const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Array<{
          type: string;
          url: string;
          webSocketDebuggerUrl: string;
        }>;
        return targets.find((item) => item.type === 'page' && item.url === 'about:blank');
      } catch {
        return undefined;
      }
    },
    30_000,
  );
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise<void>((done, reject) => {
    ws!.addEventListener('open', () => done());
    ws!.addEventListener('error', () => reject(Error('CDP connection failed')));
  });
  let sequence = 0;
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void }>();
  const requestRows = new Map<string, { method: string; path: string; status?: number }>();
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data));
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails;
      errors.push(redact(details.exception?.description ?? details.text ?? 'Browser exception'));
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error')
      errors.push(
        redact(message.params.args.map((arg: any) => arg.description ?? arg.value ?? '').join(' ')),
      );
    if (message.method === 'Fetch.requestPaused') {
      const { request, requestId } = message.params;
      const url = new URL(request.url);
      const writesBusiness =
        url.origin === origin &&
        url.pathname.startsWith('/v1/') &&
        !['GET', 'HEAD', 'OPTIONS'].includes(request.method) &&
        !(request.method === 'POST' && ['/v1/owner/login', '/v1/owner/logout'].includes(url.pathname));
      if (writesBusiness) blockedWrites.push(request.method + ' ' + url.pathname);
      void cdp!(writesBusiness ? 'Fetch.failRequest' : 'Fetch.continueRequest', {
        requestId,
        ...(writesBusiness ? { errorReason: 'BlockedByClient' } : {}),
      }).catch((error) => errors.push(redact(String(error))));
    }
    if (message.method === 'Network.requestWillBeSent') {
      const { request, requestId } = message.params;
      if (/^https?:/.test(request.url)) {
        const url = new URL(request.url);
        if (url.origin === origin) {
          const row = { method: String(request.method), path: url.pathname };
          browserRequests.push(row);
          requestRows.set(requestId, row);
        } else externalRequests.push(url.origin + url.pathname);
      }
    }
    if (message.method === 'Network.responseReceived') {
      const row = requestRows.get(message.params.requestId);
      if (row) row.status = message.params.response.status;
    }
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    if (message.error) request.reject(Error(redact(message.error.message)));
    else request.resolve(message.result);
  });
  cdp = (method, params = {}) =>
    new Promise<any>((resolveCall, reject) => {
      const id = ++sequence;
      const timeout = setTimeout(() => {
        pending.delete(id);
        reject(Error('CDP timeout: ' + method));
      }, 15_000);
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
  const evaluate = async (expression: string): Promise<any> => {
    const value = await cdp!('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (value.exceptionDetails)
      throw Error(redact(value.exceptionDetails.exception?.description ?? value.exceptionDetails.text));
    return value.result.value;
  };
  const visible = (selector: string) =>
    evaluate(
      `(()=>{const n=document.querySelector(${JSON.stringify(selector)});if(!n||n.hidden||getComputedStyle(n).visibility==='hidden')return false;const r=n.getBoundingClientRect();return r.width>0&&r.height>0&&r.right>0&&r.left<innerWidth&&r.bottom>0&&r.top<innerHeight;})()`,
    );
  const taskDetail = async (taskId: string) => {
    const path = '/v1/tasks/' + encodeURIComponent(taskId);
    const { status, detail } = await evaluate(
      `(async()=>{const response=await fetch(${JSON.stringify(path)},{credentials:'same-origin',signal:AbortSignal.timeout(15000)});return {status:response.status,detail:await response.json()}})()`,
    );
    apiQueries.push({ path, status, at: new Date().toISOString() });
    assert.equal(status, 200, 'Exact live Task query must succeed');
    assert.equal(detail.task?.id, taskId, 'HTTP query returned another Task');
    return detail;
  };
  const click = async (selector: string) => {
    const point = await wait('read-only navigation ' + selector, async () => {
      const p = await evaluate(
        `(()=>{const n=document.querySelector(${JSON.stringify(selector)});if(!n||n.disabled)return null;n.scrollIntoView({block:'nearest'});const r=n.getBoundingClientRect(),x=r.left+r.width/2,y=r.top+r.height/2;const h=document.elementFromPoint(x,y);return r.width&&r.height&&(h===n||n.contains(h))?{x,y}:null;})()`,
      );
      return p || undefined;
    });
    await cdp!('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...point });
    await cdp!('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      button: 'left',
      clickCount: 1,
      ...point,
    });
  };
  const screenshot = async (file: string) => {
    assert(
      !(await evaluate('document.body.innerText')).includes(password),
      'Credential appeared in rendered text',
    );
    assert.equal(
      await evaluate("document.querySelector('#owner-password').value"),
      '',
      'Login credential field was not cleared',
    );
    await evaluate('new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)))');
    const png = await cdp!('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
    await writeFile(join(output, file), Buffer.from(png.data, 'base64'));
  };
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Network.enable');
  await cdp('Fetch.enable', { patterns: [{ urlPattern: origin + '/v1/*', requestStage: 'Request' }] });
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp('Page.navigate', { url: origin });
  await wait('password login option', async () => (await visible('#owner-password')) ? true : undefined);
  await evaluate(
    `document.querySelector('#owner-password').value=${JSON.stringify(password)};document.querySelector('#login-form').requestSubmit();`,
  );
  await wait('authenticated real workspace', async () =>
    (await visible('#workspace')) &&
    (await evaluate("document.querySelector('#connection').textContent.includes('已连接')"))
      ? true
      : undefined,
  );
  for (const [index, item] of cases.entries()) {
    const detail = await wait(
      'completed live Task ' + item.taskId,
      async () => {
        const value = await taskDetail(item.taskId);
        if (['failed', 'cancelled', 'transferred'].includes(value.task.status))
          throw Error(`Live Task ${item.taskId} ended as ${value.task.status}`);
        return value.task.status === 'completed' && value.task.result?.text ? value : undefined;
      },
      120_000,
    );
    const final = detail.task.result;
    if (item.harness) assert.equal(detail.task.preferredHarness, item.harness);
    const pendingInputQuestions = detail.decisions.filter(
      (decision: any) => decision.kind === 'needs_input' && decision.status === 'pending',
    );
    assert.equal(pendingInputQuestions.length, 0, 'Completed Task still has an unresolved material question');
    const resolved = detail.decisions.filter(
      (decision: any) => decision.kind === 'needs_input' && decision.status === 'resolved',
    );
    const caseCheck: Record<string, unknown> = {
      taskId: item.taskId,
      name: item.name,
      harness: detail.task.preferredHarness,
      status: detail.task.status,
      resultAssignmentId: final.assignmentId,
      resultText: final.text,
      completedAt: detail.task.completedAt,
      resolvedInputQuestions: resolved.map((decision: any) => ({
        id: decision.id,
        question: decision.question,
        status: decision.status,
        response: decision.response,
      })),
      executionFacts: assignmentExecutions(detail).map((run: any) => ({
        id: run.id,
        assignmentId: run.id,
        state: run.state,
        harness: run.placement?.harness,
      })),
      deliveredResults: detail.deliveredResults?.map((result: any) => ({
        assignmentId: result.assignmentId,
        deliveryState: result.deliveryState,
      })),
    };
    checks.push(caseCheck);
    for (const mode of ['desktop', 'mobile'] as const) {
      await cdp('Emulation.setDeviceMetricsOverride', {
        width: mode === 'mobile' ? 390 : 1440,
        height: mode === 'mobile' ? 844 : 1000,
        deviceScaleFactor: 1,
        mobile: mode === 'mobile',
      });
      if (
        (await visible('#menu-toggle')) &&
        !(await evaluate("document.body.classList.contains('sidebar-open')"))
      )
        await click('#menu-toggle');
      await evaluate(
        `(()=>{const field=document.querySelector('#task-search');field.value=${JSON.stringify(item.taskId)};field.dispatchEvent(new Event('input',{bubbles:true}));})()`,
      );
      const selector = '#tasks [data-task-id=' + JSON.stringify(item.taskId) + ']';
      await wait('exact live Task row', async () => ((await visible(selector)) ? true : undefined));
      const taskPath = '/v1/tasks/' + encodeURIComponent(item.taskId);
      const completedReads = () =>
        browserRequests.filter(
          (request) => request.method === 'GET' && request.path === taskPath && request.status === 200,
        ).length;
      const beforeClick = completedReads();
      await click(selector);
      await wait('selected Task HTTP read completed', async () =>
        completedReads() > beforeClick ? true : undefined,
      );
      // The GET response arrives before the async click handler finishes rendering.
      await delay(200);
      await wait('exact live Task selected', async () =>
        (await evaluate(
          `document.querySelector('#message-form').elements.namedItem('taskId').value===${JSON.stringify(item.taskId)}&&document.querySelector(${JSON.stringify(selector)}).getAttribute('aria-pressed')==='true'`,
        ))
          ? true
          : undefined,
      );
      const replySelector = '#task-detail [data-run-id=' + JSON.stringify(final.assignmentId) + ']';
      const replyText = await wait('native Worker reply shown', async () => {
        const text = await evaluate(`document.querySelector(${JSON.stringify(replySelector)})?.innerText`);
        if (text) caseCheck.lastRenderedReply = text;
        return text && plain(text).includes(plain(final.text)) ? text : undefined;
      });
      const expected = item.expectedReplyContains ?? item.expectedText;
      if (expected)
        assert(
          plain(replyText).includes(plain(expected)),
          'Actual Worker reply differs from expected live marker',
        );
      for (const decision of resolved)
        assert.equal(
          await evaluate(
            `document.querySelector('#decisions [data-decision-id='+CSS.escape(${JSON.stringify(decision.id)})+']')!==null`,
          ),
          false,
          'Resolved input question remains actionable in the pending inbox',
        );
      await evaluate(
        `document.querySelector(${JSON.stringify(replySelector)}).scrollIntoView({block:'center'});`,
      );
      await delay(150);
      const replyViewport = await evaluate(
        `(()=>{const n=document.querySelector(${JSON.stringify(replySelector)}),root=document.querySelector('#task-detail');const r=n.getBoundingClientRect(),v=root.getBoundingClientRect();return {top:r.top,bottom:r.bottom,viewportTop:Math.max(0,v.top),viewportBottom:Math.min(innerHeight,v.bottom)};})()`,
      );
      assert(
        replyViewport.bottom > replyViewport.viewportTop && replyViewport.top < replyViewport.viewportBottom,
        mode + ' final Worker reply is outside the visible task viewport',
      );
      const widths = await evaluate(
        '({client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth})',
      );
      assert(widths.scroll <= widths.client + 1, mode + ' document has horizontal overflow');
      const file = `case-${index + 1}-${mode}.png`;
      await screenshot(file);
      caseCheck[mode] = {
        file,
        widths,
        replyViewport,
        replyMatchesHttp: true,
        resolvedQuestionsNotActionable: true,
      };
    }
    caseCheck.uiCompleted = true;
  }
  assert.equal(blockedWrites.length, 0, 'Read-only browser attempted a business mutation');
  assert.equal(externalRequests.length, 0, 'Workbench issued unexpected external requests');
  assert.equal(errors.length, 0, 'Browser emitted JavaScript errors');
  evidence.passed = true;
} catch (error) {
  evidence.passed = false;
  evidence.error = redact(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
} finally {
  if (cdp && ws?.readyState === WebSocket.OPEN) {
    try {
      await cdp('Runtime.evaluate', {
        awaitPromise: true,
        expression:
          "fetch('/v1/owner/logout',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).catch(()=>{})",
      });
      await cdp('Browser.close');
    } catch {
      /* Only this independent browser is cleaned up below. */
    }
  }
  ws?.close();
  browser.kill();
  evidence.finishedAt = new Date().toISOString();
  evidence.apiQueries = apiQueries;
  evidence.browserRequests = browserRequests;
  evidence.browserErrors = errors;
  evidence.blockedWrites = blockedWrites;
  evidence.externalRequests = externalRequests;
  await writeFile(join(output, 'evidence.json'), redact(JSON.stringify(evidence, null, 2)));
  console.log(
    JSON.stringify(
      { passed: evidence.passed, output, tasksChecked: checks.length, error: evidence.error },
      null,
      2,
    ),
  );
}
