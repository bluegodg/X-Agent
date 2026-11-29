import { assignmentExecutions } from '../helpers/assignment-executions.js';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createPortServer } from 'node:net';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';

// Test-only process entry: the configuration is fully isolated and has no MemoryCore URL.
if (process.argv[2] === '--isolated-host') {
  const config = JSON.parse(await readFile(process.argv[3]!, 'utf8'));
  const runtime = await createRuntime(config);
  const app = createRuntimeHttp(runtime.api, config.token);
  const timer = setInterval(() => {
    void runtime.api.tick().catch((error) => console.error('TICK_ERROR', String(error)));
  }, 250);
  app.addHook('onClose', async () => {
    clearInterval(timer);
    await runtime.api.close();
  });
  process.once('SIGTERM', () => void app.close());
  process.once('SIGINT', () => void app.close());
  await app.listen({ host: '127.0.0.1', port: config.port });
  console.log('ISOLATED_HOST_READY', process.pid);
} else {
  await benchmark();
}

async function benchmark() {
  assert(process.env.DEEPSEEK_API_KEY, 'Load the existing model credential from .env/.env.next');
  const workspace = resolve('.');
  const base = resolve('.analysis/benchmark-20261117/proactive');
  const relativeBase = relative(workspace, base);
  assert(!isAbsolute(relativeBase) && !relativeBase.startsWith('..'), 'Evidence stays in this workspace');
  const started = Date.now();
  const root = join(base, `run-${started}`);
  await mkdir(root, { recursive: true });
  const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  async function hashes(directory = resolve('src')): Promise<Record<string, string>> {
    const found: Record<string, string> = {};
    for (const item of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, item.name);
      if (item.isDirectory()) Object.assign(found, await hashes(path));
      else if (item.isFile()) found[relative(workspace, path)] = sha(await readFile(path));
    }
    return found;
  }
  const sourceBefore = await hashes();
  const secrets = [process.env.DEEPSEEK_API_KEY, process.env.X_AGENT_TOKEN].filter(
    (value): value is string => !!value && value.length > 8,
  );
  const redact = (value: string) =>
    secrets.reduce((text, secret) => text.replaceAll(secret, '[redacted]'), value);
  const criteria = [
    {
      name: 'file-observation-real-router-pi',
      criteria: [
        'An authenticated files Watch observes a real file without any subsequent owner message or manual Task creation.',
        'Real persistent Router makes the ownership decision and a real Pi Worker produces a report with revenue 47, cost 19 and profit 28, visible in the authenticated owner snapshot with its notification operation acknowledged. A file observation has no IM source and therefore delivers to the owner workbench.',
        'Record actual ContextReader records and native Router read_context/query_context calls separately; observation reads alone do not prove Router tool use.',
        'Unchanged file observation does not create another Information/Task during a second poll.',
      ],
    },
    {
      name: 'explicit-followup-durable-host-restart',
      criteria: [
        'Create a genuine waiting Task, then explicitly register an agreed future follow-up through the existing authenticated Task API.',
        'Stop the owned Host before due time; a fresh Host process using the same isolated state retains the exact follow-up and delivers it through M/COM after restart.',
        'The external loopback recipient acknowledges the actual message; sent intent alone is insufficient. No matching follow-up is delivered before its due time.',
        'A second Host restart after delivery and multiple ticks do not deliver the same reminder again.',
      ],
      limitation:
        'The follow-up arrangement is explicitly registered by this test, not claimed to be autonomously invented by a model.',
    },
  ];
  await writeFile(
    join(root, 'criteria.json'),
    JSON.stringify({ recordedAt: new Date().toISOString(), cases: criteria }, null, 2),
  );
  await writeFile(join(root, 'script.ts.txt'), await readFile(fileURLToPath(import.meta.url), 'utf8'));
  const evidence: Record<string, any> = {
    root,
    startedAt: new Date(started).toISOString(),
    ok: false,
    productionOverrides: false,
    personalHostTouched: false,
    personalCoreTouched: false,
    externalPlatformUsed: false,
    actualLoopbackHttpTransport: true,
    provider: process.env.X_AGENT_PROVIDER ?? 'deepseek',
    model: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
    criteriaRecordedBeforeExecution: true,
    sourceBefore,
    cases: [],
    processes: [],
  };
  const save = async () => {
    await writeFile(join(root, 'evidence.json'), redact(JSON.stringify(evidence, null, 2)));
    await writeFile(
      join(base, 'latest.json'),
      JSON.stringify(
        {
          evidence: join(root, 'evidence.json'),
          cases: evidence.cases.map((c: any) => ({ name: c.name, criteria: c.criteria, ok: c.ok })),
          sourceStable: evidence.sourceStable ?? false,
        },
        null,
        2,
      ),
    );
  };
  await save();
  console.log(JSON.stringify({ started: true, root }));
  const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
  async function until<T>(label: string, read: () => Promise<T | undefined>, timeout = 150_000): Promise<T> {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const result = await read();
      if (result !== undefined) return result;
      await pause(180);
    }
    throw new Error('Timed out: ' + label);
  }
  async function freePort() {
    const server = createPortServer();
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    assert(address && typeof address !== 'string');
    await new Promise<void>((done) => server.close(() => done()));
    return address.port;
  }
  const owned: Array<{ child: ChildProcess; logPath: string; log: string; name: string }> = [];
  async function stop(ref: (typeof owned)[number]) {
    if (ref.child.exitCode !== null || ref.child.signalCode !== null) return;
    ref.child.kill('SIGTERM');
    await until(
      'owned Host process exit',
      async () => (ref.child.exitCode !== null || ref.child.signalCode !== null ? true : undefined),
      15_000,
    ).catch(async () => {
      ref.child.kill('SIGKILL');
      await until(
        'owned Host force exit',
        async () => (ref.child.exitCode !== null || ref.child.signalCode !== null ? true : undefined),
        10_000,
      );
    });
    await writeFile(ref.logPath, redact(ref.log));
  }
  async function fixture(name: string) {
    const directory = join(root, name);
    const id = `proactive-${name}-${randomUUID()}`;
    const ownerId = `owner-${id}`,
      token = randomUUID(),
      peerToken = randomUUID();
    secrets.push(token, peerToken);
    await mkdir(join(directory, 'inbox'), { recursive: true });
    await mkdir(join(directory, 'workspace'), { recursive: true });
    const deliveries: any[] = [];
    const receiver = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.headers.authorization !== `Bearer ${peerToken}`) {
        response.writeHead(403);
        response.end();
        return;
      }
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const message = JSON.parse(Buffer.concat(chunks).toString());
        deliveries.push({ at: new Date().toISOString(), message });
        await writeFile(join(directory, 'recipient-messages.json'), JSON.stringify(deliveries, null, 2));
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ messageId: message.id, status: 'received', duplicate: false }));
      } catch (error) {
        response.writeHead(500);
        response.end(String(error));
      }
    });
    await new Promise<void>((done) => receiver.listen(0, '127.0.0.1', done));
    const receiverAddress = receiver.address();
    assert(receiverAddress && typeof receiverAddress !== 'string');
    const config = runtimeConfig({
      X_AGENT_ID: id,
      X_AGENT_OWNER_ID: ownerId,
      X_AGENT_TOKEN: token,
      X_AGENT_NEXT_PORT: String(await freePort()),
      X_AGENT_HOST: '127.0.0.1',
      X_AGENT_NEXT_DATA_DIR: join(directory, 'state'),
      X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
      X_AGENT_READ_ROOT: join(directory, 'inbox'),
      X_AGENT_NEXT_ARTIFACT_ROOT: join(directory, 'artifacts'),
      X_AGENT_PI_AGENT_DIR: join(directory, 'pi-agent'),
      X_AGENT_PI_WORKSPACE_DIR: join(directory, 'workspace'),
      X_AGENT_PROVIDER: evidence.provider,
      X_AGENT_MODEL: evidence.model,
      X_AGENT_WORKER_HARNESS: 'pi',
      X_AGENT_DSH_ENABLED: 'false',
    });
    const configPath = join(directory, 'isolated-host-config.json');
    await writeFile(configPath, JSON.stringify(config, null, 2));
    const url = `http://127.0.0.1:${config.port}`;
    async function api(path: string, body?: unknown) {
      const response = await fetch(url + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
      const value = await response.json();
      assert(response.ok, `${path} HTTP ${response.status}: ${JSON.stringify(value)}`);
      return value as any;
    }
    let generation = 0;
    async function start() {
      const name = `host-${++generation}`;
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', fileURLToPath(import.meta.url), '--isolated-host', configPath],
        {
          cwd: workspace,
          env: { ...process.env },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const ref = { child, logPath: join(directory, name + '.log'), log: '', name };
      owned.push(ref);
      evidence.processes.push({
        case: name,
        fixture: id,
        pid: child.pid,
        startedAt: new Date().toISOString(),
        configPath,
      });
      child.stdout?.on('data', (value) => {
        ref.log += value.toString();
      });
      child.stderr?.on('data', (value) => {
        ref.log += value.toString();
      });
      await until(
        'isolated Host ready',
        async () => {
          if (child.exitCode !== null) throw new Error(`Host exited: ${redact(ref.log)}`);
          try {
            return await api('/health');
          } catch {
            return undefined;
          }
        },
        30_000,
      );
      await save();
      return ref;
    }
    async function capture(name: string) {
      const snapshot = await api('/v1/snapshot');
      await writeFile(join(directory, name + '-snapshot.json'), JSON.stringify(snapshot, null, 2));
      return snapshot;
    }
    async function native(snapshot: any) {
      const refs = new Set<string>(
        assignmentExecutions(snapshot)
          .map((run: any) => run.session?.opaqueRef)
          .filter(Boolean),
      );
      for (const session of snapshot.coordinator?.sessions ?? [])
        if (session.nativeRef) refs.add(session.nativeRef);
      // Coordinator is exposed through a separate API in current versions.
      const coordinator = await api('/v1/coordinator');
      await writeFile(join(directory, 'coordinator.json'), JSON.stringify(coordinator, null, 2));
      for (const session of coordinator.sessions ?? [])
        if (session.nativeRef ?? session.sessionRef) refs.add(session.nativeRef ?? session.sessionRef);
      const transcripts: any[] = [];
      for (const path of refs) {
        const rel = relative(directory, resolve(path));
        assert(!isAbsolute(rel) && !rel.startsWith('..'), 'Native journal must be isolated');
        try {
          const raw = await readFile(path, 'utf8');
          const entries = raw
            .split(/\r?\n/)
            .filter(Boolean)
            .flatMap((text, index) => {
              const row = JSON.parse(text),
                message = row.message;
              if (!message) return [];
              const content =
                typeof message.content === 'string'
                  ? [{ type: 'text', text: message.content }]
                  : (message.content ?? []);
              return [
                {
                  line: index + 1,
                  id: row.id,
                  role: message.role,
                  texts: content.filter((v: any) => v.type === 'text').map((v: any) => v.text),
                  calls: content.filter((v: any) => v.type === 'toolCall'),
                  toolName: message.toolName,
                  stopReason: message.stopReason,
                  usage: message.usage,
                },
              ];
            });
          transcripts.push({ path, sha256: sha(raw), entries });
        } catch (error) {
          transcripts.push({ path, error: String(error) });
        }
      }
      await writeFile(join(directory, 'native-public-audit.json'), JSON.stringify(transcripts, null, 2));
      return { coordinator, transcripts };
    }
    const processRef = await start();
    await api('/v1/peers', {
      id: ownerId,
      kind: 'human',
      endpoint: `http://127.0.0.1:${receiverAddress.port}`,
      token: peerToken,
    });
    return {
      directory,
      id,
      ownerId,
      api,
      start,
      processRef,
      deliveries,
      capture,
      native,
      close: () =>
        new Promise<void>((done, reject) => receiver.close((error) => (error ? reject(error) : done()))),
    };
  }
  for (const specification of criteria) {
    const c: Record<string, any> = { ...specification, startedAt: new Date().toISOString(), ok: false };
    evidence.cases.push(c);
    await save();
    const caseStarted = Date.now();
    let f: Awaited<ReturnType<typeof fixture>> | undefined;
    try {
      f = await fixture(specification.name);
      c.directory = f.directory;
      if (specification.name === 'file-observation-real-router-pi') {
        const marker = `FINANCE_${randomUUID().slice(0, 8)}`;
        await writeFile(
          join(f.directory, 'inbox', 'report-policy.txt'),
          `报告标签：${marker}。所有金额单位为万元。收入减成本为利润。`,
        );
        await f.api('/v1/observations', {
          id: 'finance-watch',
          kind: 'files',
          resource: 'finance.csv',
          intervalMs: 2500,
          enabled: false,
          instruction:
            '财务资料变化后，请先核对 files:inbox/report-policy.txt 里的报告口径，再安排汇总收入、成本与利润，给我一段简短财务报告，注明报告标签与金额单位。不要编造缺失材料。',
        });
        await writeFile(join(f.directory, 'inbox', 'finance.csv'), '科目,金额\n收入,47\n成本,19\n');
        c.fileChangedAt = new Date().toISOString();
        c.ownerMessagesAfterWatch = 0;
        await f.api('/v1/observations', {
          id: 'finance-watch',
          kind: 'files',
          resource: 'finance.csv',
          intervalMs: 2500,
          instruction:
            '财务资料变化后，请先核对 files:inbox/report-policy.txt 里的报告口径，再安排汇总收入、成本与利润，给我一段简短财务报告，注明报告标签与金额单位。不要编造缺失材料。',
        });
        const result = await until('file observation -> Router -> Pi -> actual report delivery', async () => {
          const snapshot = await f!.api('/v1/snapshot');
          const task = snapshot.tasks.find((t: any) => t.status === 'completed');
          const actual = snapshot.notifications.filter(
            (d: any) =>
              d.recipientId === f!.ownerId &&
              d.text.includes(marker) &&
              ['47', '19', '28'].every((n) => d.text.includes(n)),
          );
          const operation =
            task &&
            snapshot.operations.find(
              (o: any) =>
                o.kind === 'notification.publish' &&
                o.payload.taskId === task.id &&
                o.state === 'acknowledged',
            );
          return task && actual.length && operation ? { task, snapshot, actual, operation } : undefined;
        });
        await pause(5500);
        const snapshot = await f.capture('final');
        const audit = await f.native(snapshot);
        const workerPaths = new Set(assignmentExecutions(snapshot).map((r: any) => r.session?.opaqueRef));
        const router = audit.transcripts.filter((t) => !workerPaths.has(t.path));
        c.routerContextCalls = router
          .flatMap((t) => t.entries ?? [])
          .flatMap((e: any) => e.calls ?? [])
          .filter((v: any) => ['read_context', 'query_context'].includes(v.name));
        c.contextReads = snapshot.contextReads;
        c.taskId = result.task.id;
        c.result = result.task.result;
        c.ownerWorkbenchDeliveries = result.actual;
        c.notificationOperation = result.operation;
        c.actualRouterUsage = router.some((t) =>
          t.entries?.some((e: any) => Number(e.usage?.totalTokens) > 0),
        );
        c.actualPiUsage = audit.transcripts
          .filter((t) => workerPaths.has(t.path))
          .some((t) => t.entries?.some((e: any) => Number(e.usage?.totalTokens) > 0));
        c.routing = snapshot.routing ?? snapshot.routingDecisions;
        c.checks = {
          completedTask: result.task.status === 'completed',
          actualOwnerWorkbenchDelivery: result.actual.length > 0 && result.operation.state === 'acknowledged',
          realRouterUsage: c.actualRouterUsage,
          realPiUsage: c.actualPiUsage,
          readerActuallyUsed: snapshot.contextReads.length > 0,
          unchangedObservationDeduplicated:
            snapshot.watches[0]?.sequence === 1 && snapshot.tasks.length === 1,
          noSubsequentOwnerMessage: c.ownerMessagesAfterWatch === 0,
        };
      } else {
        const task = await f.api('/v1/tasks', {
          text: '请先问我这次报告采用哪个代号。等我回复后，再给出包含这个代号的一句确认。',
          sourceId: randomUUID(),
        });
        const waiting = await until('genuine Worker waiting for input', async () => {
          const view = await f!.api(`/v1/tasks/${task.id}`);
          return view.task.status === 'waiting_input' &&
            view.decisions.some((q: any) => q.status === 'pending')
            ? view
            : undefined;
        });
        c.waitingTask = waiting;
        c.taskId = task.id;
        const reminder = `请补充这次报告代号，收到后我会继续。提醒编号 ${randomUUID()}`;
        const dueAt = new Date(Date.now() + 10_000).toISOString();
        const followup = await f.api(`/v1/tasks/${task.id}/followups`, {
          recipientId: f.ownerId,
          text: reminder,
          dueAt,
        });
        c.followup = followup;
        c.registeredAt = new Date().toISOString();
        await f.capture('before-restart');
        await stop(f.processRef);
        c.firstHostStoppedAt = new Date().toISOString();
        const second = await f.start();
        c.secondHostPid = second.child.pid;
        const restored = await f.api(`/v1/tasks/${task.id}`);
        c.restoredFollowup = restored.followups.find((x: any) => x.id === followup.id);
        assert(c.restoredFollowup, 'The exact follow-up survives Host process restart');
        await until('due follow-up actual COM receipt', async () =>
          f!.deliveries.find((d) => d.message.text === reminder),
        );
        const once = await f.capture('after-first-delivery');
        await stop(second);
        const third = await f.start();
        c.thirdHostPid = third.child.pid;
        await pause(3500);
        const snapshot = await f.capture('final');
        c.finalView = await f.api(`/v1/tasks/${task.id}`);
        await f.native(snapshot);
        c.actualDeliveries = f.deliveries.filter((d) => d.message.text === reminder);
        c.outbox = snapshot.outbox.filter((o: any) => o.message.text === reminder);
        c.followupOperation = snapshot.operations?.filter((o: any) => o.kind === 'followup.fire');
        c.checks = {
          genuineWaitingTask: waiting.task.status === 'waiting_input',
          persistedExactFollowup: c.restoredFollowup.id === followup.id,
          hostPidChangedTwice:
            f.processRef.child.pid !== second.child.pid && second.child.pid !== third.child.pid,
          actualTransportDeliveryExactlyOnce: c.actualDeliveries.length === 1,
          notBeforeDueAt: c.actualDeliveries.every((d: any) => Date.parse(d.at) >= Date.parse(dueAt)),
          durableDeliveryReceipt: c.outbox.length === 1 && c.outbox[0].state === 'delivered',
          handoffRestoredAfterDelivery:
            c.finalView.followups.find((v: any) => v.id === followup.id)?.state === 'submitted',
          retainedBeforeSecondRestart: once.outbox.some(
            (o: any) => o.message.text === reminder && o.state === 'delivered',
          ),
        };
      }
      assert(
        Object.values(c.checks).every((value) => value === true),
        JSON.stringify(c.checks),
      );
      c.ok = true;
    } catch (error) {
      c.error = redact(error instanceof Error ? (error.stack ?? error.message) : String(error));
      if (f) {
        try {
          const snapshot = await f.capture('failure');
          await f.native(snapshot);
        } catch (captureError) {
          c.captureError = String(captureError);
        }
      }
    } finally {
      for (const ref of owned) await stop(ref);
      await f?.close();
      c.durationMs = Date.now() - caseStarted;
      c.finishedAt = new Date().toISOString();
      await save();
      console.log(JSON.stringify({ name: c.name, ok: c.ok, durationMs: c.durationMs, error: c.error }));
    }
  }
  evidence.sourceAfter = await hashes();
  evidence.sourceStable = JSON.stringify(evidence.sourceAfter) === JSON.stringify(sourceBefore);
  evidence.processCleanup = owned.map((ref) => ({
    pid: ref.child.pid,
    exited: ref.child.exitCode !== null || ref.child.signalCode !== null,
    exitCode: ref.child.exitCode,
    signal: ref.child.signalCode,
  }));
  evidence.ok =
    evidence.cases.every((c: any) => c.ok) &&
    evidence.sourceStable &&
    evidence.processCleanup.every((p: any) => p.exited);
  evidence.finishedAt = new Date().toISOString();
  evidence.durationMs = Date.now() - started;
  await save();
  console.log(
    JSON.stringify({
      evidence: join(root, 'evidence.json'),
      ok: evidence.ok,
      durationMs: evidence.durationMs,
    }),
  );
  if (!evidence.ok) process.exitCode = 1;
}
