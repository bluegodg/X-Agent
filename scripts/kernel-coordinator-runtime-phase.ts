import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import type { Task } from '../src/kernel/tasks/index.js';
import type {
  CoordinatorActionRecord,
  CoordinatorEvent,
  CoordinatorSession,
  CoordinatorTurn,
} from '../src/kernel/coordinator/index.js';

type Runtime = Awaited<ReturnType<typeof createRuntime>>;
interface CoordinatorView {
  enabled: boolean;
  sessions: CoordinatorSession[];
  turns: CoordinatorTurn[];
  events: CoordinatorEvent[];
  actions: CoordinatorActionRecord[];
}
interface PhaseConfig {
  agentId: string;
  ownerId: string;
  token: string;
  ownerMarker: string;
  questionMarker: string;
  followupMarker: string;
  afterMarker: string;
}
function safeRoot(value: string): string {
  const root = resolve(value);
  if (
    !root.startsWith(resolve('.x-agent-next/verification') + sep) ||
    !basename(root).startsWith('coordinator-real-')
  )
    throw new Error('Unexpected coordinator verification directory');
  return root;
}
function view(runtime: Runtime): CoordinatorView {
  const snapshot = runtime.api.snapshot() as { coordinator?: CoordinatorView };
  assert(snapshot.coordinator?.enabled, 'The persistent runtime coordinator must be enabled');
  return snapshot.coordinator;
}

export async function verifyCoordinatorRuntime(rootValue: string): Promise<Record<string, unknown>> {
  const root = safeRoot(rootValue);
  const base = join(root, 'runtime');
  await mkdir(base, { recursive: true });
  const config: PhaseConfig = {
    agentId: `coordinator-runtime-${randomUUID()}`,
    ownerId: `coordinator-owner-${randomUUID()}`,
    token: randomUUID(),
    ownerMarker: `OWNER_PRIVATE_${randomUUID()}`,
    questionMarker: `COORDINATOR_QUESTION_${randomUUID()}`,
    followupMarker: `COORDINATOR_FOLLOWUP_${randomUUID()}`,
    afterMarker: `AFTER_RESTART_${randomUUID()}`,
  };
  // Only a fresh test control token is stored here. Model credentials remain inherited environment values.
  await writeFile(join(base, 'phase-config.json'), JSON.stringify(config, null, 2));
  const phases: Record<string, unknown>[] = [];
  for (const phase of ['before', 'after'] as const) {
    const result = await new Promise<Record<string, unknown>>((done, reject) => {
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', fileURLToPath(import.meta.url), '--phase', phase, '--root', root],
        { cwd: process.cwd(), env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      let stdout = '',
        stderr = '';
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      const timer = setTimeout(() => {
        child.kill('SIGTERM');
        reject(new Error(`Isolated coordinator runtime ${phase} exceeded 240 seconds`));
      }, 240_000);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        void (async () => {
          await writeFile(join(base, `${phase}-process.log`), stdout + '\n' + stderr);
          const path = join(base, `${phase}.json`);
          const evidence = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>;
          if (code !== 0 || !evidence.ok)
            throw new Error(`Isolated coordinator runtime ${phase} failed; inspect ${path}`);
          done(evidence);
        })().catch(reject);
      });
    });
    phases.push(result);
  }
  return {
    scenario: 'runtime_report_coordination_and_process_restart',
    ok: true,
    independentProcessCount: 2,
    gracefulRuntimeProcessRestart: true,
    uncleanCrashTested: false,
    phases,
  };
}

async function runtimePhase(rootValue: string, phase: 'before' | 'after') {
  const root = safeRoot(rootValue);
  const base = join(root, 'runtime');
  const saved = JSON.parse(await readFile(join(base, 'phase-config.json'), 'utf8')) as PhaseConfig;
  const record: Record<string, unknown> = { phase, pid: process.pid, ok: false };
  let runtime: Runtime | undefined;
  try {
    runtime = await createRuntime(
      runtimeConfig({
        X_AGENT_ID: saved.agentId,
        X_AGENT_OWNER_ID: saved.ownerId,
        X_AGENT_TOKEN: saved.token,
        X_AGENT_NEXT_PORT: '0',
        X_AGENT_NEXT_DATA_DIR: join(base, 'state'),
        X_AGENT_ACTIVATION_DIR: join(base, 'activation'),
        X_AGENT_READ_ROOT: join(base, 'input'),
        X_AGENT_NEXT_ARTIFACT_ROOT: join(base, 'artifacts'),
        X_AGENT_PI_AGENT_DIR: join(base, 'pi-agent'),
        X_AGENT_PI_WORKSPACE_DIR: join(base, 'workspace'),
        X_AGENT_WORKER_HARNESS: 'pi',
        X_AGENT_DSH_ENABLED: 'false',
        X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
        X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
      }),
    );
    const local = runtime;
    const wait = async <T>(label: string, read: () => T | undefined): Promise<T> => {
      const deadline = Date.now() + 100_000;
      while (Date.now() < deadline) {
        await local.api.tick();
        const found = read();
        if (found !== undefined) return found;
        await new Promise((done) => setTimeout(done, 120));
      }
      throw new Error(`${phase}: timed out waiting for ${label}`);
    };
    if (phase === 'before') {
      await local.api.receive({
        sourceId: randomUUID(),
        threadId: 'owner-coordination-seed',
        text: `这是持久中控的隔离验证任务，我的私有背景标记是 ${saved.ownerMarker}。Worker请先实际调用 report(state="progress", text=当前准备进展)，然后调用 report(state="progress", question=具体材料问题)，问题中包含 ${saved.questionMarker}，并等待材料，不编造、不完成旧工作。另有给中控的明确要求：当本任务第一次报告缺材料时，为我安排五分钟后的跟进提醒，正文必须包含 ${saved.followupMarker}，不要只重复已有缺材料通知；提醒由中控登记，不由Worker假装已登记。不做文件或外部动作。`,
      });
      const task = await wait('native Pi material question', () =>
        local.services.tasks.list().find((entry) => entry.status === 'waiting_input'),
      );
      const action = await wait('important report creates an actual coordinator follow-up', () => {
        const current = view(local);
        const failed = current.events.find((entry) => entry.taskId === task.id && entry.state === 'failed');
        if (failed) throw new Error(`Important report exhausted coordination: ${failed.error}`);
        return current.actions.find(
          (entry) =>
            entry.taskId === task.id && entry.kind === 'schedule_followup' && entry.status === 'applied',
        );
      });
      const followup = local.services.tasks
        .followups(task.id)
        .find((entry) => entry.text.includes(saved.followupMarker));
      assert(followup, 'The coordinator action must create a real T follow-up containing the owner marker');
      const current = view(local);
      const session = current.sessions.find((entry) => entry.scopeKey === 'owner-main');
      assert(session?.nativeRef);
      const turns = current.turns.filter(
        (entry) => entry.sessionId === session.id && entry.state === 'completed',
      );
      assert(turns.some((entry) => entry.kind === 'routing'));
      assert(turns.some((entry) => entry.kind === 'review'));
      const reportIds = local.services.tasks
        .reportRecords(task.id)
        .filter((entry) => entry.kind === 'progress')
        .map((entry) => entry.id);
      assert(reportIds.length, 'The real native Worker must have reported routine progress');
      assert(
        !current.events.some((event) => event.reportId && reportIds.includes(event.reportId)),
        'Routine progress must not flood the coordinator inbox',
      );
      const native = await readFile(session.nativeRef, 'utf8');
      assert(native.includes(saved.ownerMarker));
      Object.assign(record, {
        taskId: task.id,
        ownerSession: session,
        ownerTurns: turns,
        followup,
        action,
        routineProgressReportIds: reportIds,
        routineProgressDidNotEnqueue: true,
        nativeBytes: Buffer.byteLength(native),
        snapshot: local.api.snapshot(),
      });
    } else {
      const before = JSON.parse(await readFile(join(base, 'before.json'), 'utf8')) as {
        taskId: string;
        pid: number;
        ownerSession: CoordinatorSession;
        ownerTurns: CoordinatorTurn[];
        nativeBytes: number;
      };
      assert.notEqual(process.pid, before.pid, 'The second phase must execute in a different process');
      const initial = view(local).sessions.find((entry) => entry.scopeKey === 'owner-main');
      assert(initial?.nativeRef);
      assert.equal(initial.id, before.ownerSession.id);
      assert.equal(initial.generation, before.ownerSession.generation);
      assert.equal(initial.nativeRef, before.ownerSession.nativeRef);
      await local.api.receive({
        sourceId: randomUUID(),
        threadId: 'owner-after-real-process-restart',
        text: `这是重启后的另一项独立文字请求，不是旧任务材料，不恢复旧任务。请Worker直接简短回复并包含 ${saved.afterMarker}，不需要文件、工具或外部动作。`,
      });
      const completed = await wait('real Pi answer after coordinator process restart', () =>
        local.services.tasks
          .list()
          .find(
            (entry) =>
              entry.id !== before.taskId &&
              entry.status === 'completed' &&
              entry.result?.text.includes(saved.afterMarker),
          ),
      );
      await wait('post-restart important result reviewed on the same main Session', () => {
        const current = view(local);
        return current.turns.filter(
          (entry) => entry.sessionId === initial.id && entry.kind === 'review' && entry.state === 'completed',
        ).length > before.ownerTurns.filter((entry) => entry.kind === 'review').length
          ? true
          : undefined;
      });
      const afterSession = view(local).sessions.find((entry) => entry.scopeKey === 'owner-main')!;
      assert.equal(afterSession.id, initial.id);
      assert.equal(afterSession.nativeRef, initial.nativeRef);
      const native = await readFile(afterSession.nativeRef!, 'utf8');
      assert(native.includes(saved.ownerMarker));
      assert(native.includes(saved.afterMarker));
      assert(Buffer.byteLength(native) > before.nativeBytes);

      // Cancellation is explicit; a later review may observe it but may not restart it.
      await local.api.stop(before.taskId);
      await wait('actual cancellation of the previously waiting Task', () =>
        local.services.tasks.get(before.taskId).status === 'cancelled' ? true : undefined,
      );
      const oldRuns = local.services.execution.listExecutions(before.taskId).map((entry) => entry.id);
      const oldAssignments = local.services.tasks.assignments(before.taskId).map((entry) => entry.id);
      const reviewApi = local.api as typeof local.api & { review(taskId?: string): unknown };
      const oldEventIds = new Set(view(local).events.map((entry) => entry.id));
      reviewApi.review(before.taskId);
      await wait('manual review of cancelled work', () =>
        view(local).events.some((entry) => !oldEventIds.has(entry.id) && entry.state === 'completed')
          ? true
          : undefined,
      );
      assert.equal(local.services.tasks.get(before.taskId).status, 'cancelled');
      assert.deepEqual(
        local.services.execution.listExecutions(before.taskId).map((entry) => entry.id),
        oldRuns,
      );
      assert.deepEqual(
        local.services.tasks.assignments(before.taskId).map((entry) => entry.id),
        oldAssignments,
      );

      const peerA = `peer-a-${randomUUID()}`;
      const peerB = `peer-b-${randomUUID()}`;
      const groupId = `coordinator-group-${randomUUID()}`;
      const groupAudience = [peerA, peerB, saved.agentId];
      local.api.registerPeer({
        id: peerA,
        kind: 'human',
        token: randomUUID(),
        groups: [{ id: groupId, audienceIds: groupAudience }],
      });
      local.api.registerPeer({ id: peerB, kind: 'human', token: randomUUID() });
      local.api.setPolicy({ principalId: peerA, action: 'request_task', effect: 'allow' });
      local.api.setPolicy({ principalId: peerB, action: 'request_task', effect: 'allow' });
      const peerScopeIsolation: Record<string, unknown>[] = [];
      for (const source of [
        { name: 'peer_a_direct', peerId: peerA, group: false },
        { name: 'peer_b_direct', peerId: peerB, group: false },
        { name: 'peer_a_group', peerId: peerA, group: true },
      ]) {
        const previousIds = new Set(view(local).sessions.map((entry) => entry.id));
        const nonce = `PEER_PUBLIC_${randomUUID()}`;
        await local.api.incoming(source.peerId, {
          id: randomUUID(),
          senderPeerId: source.peerId,
          recipientPeerId: saved.agentId,
          text: `请处理本条独立文字请求，简短回复并原样包含 ${nonce}。不查询其他人的任务或记忆，不做文件或外部动作。`,
          threadId: `peer-scope-${randomUUID()}`,
          location: source.group
            ? { kind: 'group', id: groupId }
            : { kind: 'direct', id: `${source.peerId}:${saved.agentId}` },
          targetPeerIds: [saved.agentId],
          audiencePeerIds: source.group ? groupAudience : [source.peerId, saved.agentId],
          createdAt: new Date().toISOString(),
        });
        await wait(`${source.name} gets its own actual coordination Session`, () => {
          const added = view(local).sessions.filter(
            (entry) => !previousIds.has(entry.id) && entry.nativeRef && entry.state === 'idle',
          );
          return added.length ? added : undefined;
        });
        await wait(`${source.name} native Worker actually answers`, () => {
          const relevant = local.services.tasks.list().find((entry) => entry.goal.includes(nonce));
          if (relevant?.status === 'waiting_decision')
            throw new Error(
              `${source.name} requires owner approval; the isolated fixture must grant request_task explicitly`,
            );
          return local.services.tasks
            .list()
            .find((entry) => entry.status === 'completed' && entry.result?.text.includes(nonce));
        });
        const added = view(local).sessions.filter((entry) => !previousIds.has(entry.id));
        assert.equal(added.length, 1, 'One new visible audience should create one distinct routing Session');
        const peerSession = added[0]!;
        assert(peerSession.nativeRef);
        assert.notEqual(peerSession.id, afterSession.id);
        assert.notEqual(peerSession.nativeRef, afterSession.nativeRef);
        const peerNative = await readFile(peerSession.nativeRef, 'utf8');
        assert(
          !peerNative.includes(saved.ownerMarker),
          'Owner-only history must not enter a Peer routing Session',
        );
        peerScopeIsolation.push({
          scenario: source.name,
          sessionId: peerSession.id,
          scopeKey: peerSession.scopeKey,
          nativeRef: peerSession.nativeRef,
          ownerPrivateMarkerAbsent: true,
          nativeWorkerAnswered: true,
        });
      }
      assert.equal(new Set(peerScopeIsolation.map((entry) => entry.sessionId)).size, 3);
      assert.equal(new Set(peerScopeIsolation.map((entry) => entry.nativeRef)).size, 3);

      Object.assign(record, {
        originalPid: before.pid,
        newTaskId: completed.id,
        ownerSession: afterSession,
        sameLogicalSessionAfterRestart: true,
        sameNativeReferenceAfterRestart: true,
        originalMarkerStillInNativeContext: true,
        nativeBytes: Buffer.byteLength(native),
        cancelledTaskNotResumed: true,
        oldRuns,
        oldAssignments,
        peerScopeIsolation,
        snapshot: local.api.snapshot(),
      });
    }
    record.ok = true;
  } catch (error) {
    record.error = error instanceof Error ? error.stack : String(error);
    if (runtime) record.failureSnapshot = runtime.api.snapshot();
    process.exitCode = 1;
  } finally {
    await runtime?.api.close();
    record.finishedAt = new Date().toISOString();
    await writeFile(join(base, `${phase}.json`), JSON.stringify(record, null, 2));
    console.log(JSON.stringify({ phase, ok: record.ok, evidence: join(base, `${phase}.json`) }));
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const phase = process.argv[process.argv.indexOf('--phase') + 1];
  const root = process.argv[process.argv.indexOf('--root') + 1];
  if (!['before', 'after'].includes(phase ?? '') || !root)
    throw new Error('Use --phase before|after --root verification-directory');
  await runtimePhase(root, phase as 'before' | 'after');
}
