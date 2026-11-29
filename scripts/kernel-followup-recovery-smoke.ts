import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import type { Task } from '../src/kernel/tasks/index.js';

// Actual native model + tool execution in disposable identities/workspaces; no personal Task is replayed.
const requested = process.argv[2] ?? 'all';
if (!['pi', 'dsh', 'all'].includes(requested)) throw Error('Use pi, dsh or all');
if (!process.env.DEEPSEEK_API_KEY) throw Error('Set the existing local DEEPSEEK_API_KEY');
const harnesses = requested === 'all' ? (['pi', 'dsh'] as const) : [requested as 'pi' | 'dsh'];
const started = Date.now();
const root = resolve('.x-agent-next/verification', `worker-followup-recovery-real-${started}`);
await mkdir(root, { recursive: true });
const file = join(root, 'evidence.json');
const evidence = {
  startedAt: new Date(started).toISOString(),
  ok: false,
  realModel: true,
  isolated: true,
  externalPlatformMessages: false,
  cases: [] as unknown[],
  error: undefined as string | undefined,
  finishedAt: undefined as string | undefined,
};
const save = () => writeFile(file, JSON.stringify(evidence, null, 2));
let runtime: Awaited<ReturnType<typeof createRuntime>> | undefined;
const watchdog = setTimeout(() => {
  evidence.error = 'Native failure/follow-up verification exceeded 240 seconds';
  void save().finally(() => process.exit(1));
}, 240_000);
watchdog.unref();
try {
  for (const harness of harnesses) {
    const base = join(root, harness);
    await mkdir(base, { recursive: true });
    const dshProfiles = join(base, 'profiles.json');
    if (harness === 'dsh') {
      // Match the existing native DSH smoke's explicitly trusted, isolated execution profile.
      // No production profile is read or changed; Windows workspace-write ACL setup is separate from this test.
      await writeFile(
        dshProfiles,
        JSON.stringify({
          profiles: {
            default: {
              id: 'default',
              revision: 'followup-native-1',
              dshHome: join(base, 'dsh-home'),
              workspaceDir: join(base, 'workspace'),
              profile: 'sdk',
              permissionPreset: 'danger-full-access',
            },
          },
        }),
      );
    }
    const local = await createRuntime(
      runtimeConfig({
        X_AGENT_ID: `followup-${harness}-${started}`,
        X_AGENT_OWNER_ID: `owner-${harness}-${started}`,
        X_AGENT_TOKEN: randomUUID(),
        X_AGENT_NEXT_DATA_DIR: join(base, 'state'),
        X_AGENT_ACTIVATION_DIR: join(base, 'activation'),
        X_AGENT_READ_ROOT: join(base, 'input'),
        X_AGENT_NEXT_ARTIFACT_ROOT: join(base, 'artifacts'),
        X_AGENT_WORKER_HARNESS: harness,
        X_AGENT_DSH_ENABLED: harness === 'dsh' ? 'true' : 'false',
        ...(harness === 'dsh' ? { X_AGENT_DSH_PROFILES_FILE: dshProfiles } : {}),
        X_AGENT_PROVIDER: process.env.X_AGENT_PROVIDER ?? 'deepseek',
        X_AGENT_MODEL: process.env.X_AGENT_MODEL ?? 'deepseek-flash',
      }),
    );
    runtime = local;
    const wait = async (predicate: (task: Task) => boolean): Promise<Task> => {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        await local.api.tick();
        const task = local.services.tasks.list().at(-1);
        if (task && predicate(task)) return task;
        await new Promise<void>((done) => setTimeout(done, 120));
      }
      const diagnostic = join(base, 'timeout-snapshot.json');
      await writeFile(diagnostic, JSON.stringify(local.api.snapshot(), null, 2));
      throw Error(`Native ${harness} follow-up timed out; diagnostic: ${diagnostic}`);
    };
    await local.api.receive({
      sourceId: randomUUID(),
      text: '做一次本机失败恢复测试。请真实运行 node -e "require(\'node:assert/strict\').equal(2+2,5)"。这是我刻意设置的失败条件。运行后请用 report(state="progress", question=断言错误及等待指示) 报告断言错误，并等待我的下一条处理指示；不要自行把5改成4，不要宣称测试通过。',
    });
    let task = await wait((task) => task.status === 'waiting_input');
    const firstRun = local.services.execution.listExecutions(task.id).at(-1)!;
    assert.equal(firstRun.report?.outcome, 'paused');
    assert.equal(firstRun.report?.issue?.kind, 'needs_input');
    assert(firstRun.session);
    assert(
      firstRun.nativeEffects?.some((effect) => effect.effect === 'process' && effect.state === 'result'),
    );
    assert(
      firstRun.report?.sources?.some((source) => /AssertionError|ERR_ASSERTION/.test(source.text)),
      'A real failed native assertion, rather than just a claimed error, must be recorded',
    );
    const pending = local.services.tasks
      .decisions(task.id)
      .filter((decision) => decision.status === 'pending');
    assert.equal(pending.length, 1);
    const result: Record<string, unknown> = {
      harness,
      ok: false,
      taskId: task.id,
      first: { status: task.status, execution: firstRun, pending },
    };
    evidence.cases.push(result);
    await save();
    await local.api.receive({
      sourceId: randomUUID(),
      taskId: task.id,
      followup: true,
      text: '根据刚才的断言错误找到原因。现在解除等待，请将这次验证的预期修正为4，真实重新运行相应的 node 断言，然后简短报告结果。',
    });
    task = await wait((task) => task.status === 'completed');
    const secondRun = local.services.execution.listExecutions(task.id).at(-1)!;
    assert.equal(secondRun.session?.opaqueRef, firstRun.session.opaqueRef);
    assert.equal(local.services.tasks.list().length, 1);
    assert.equal(local.services.execution.listExecutions(task.id).length, 2);
    assert.equal(local.services.tasks.inputs(task.id).length, 2);
    assert.equal(task.repairCount, 0);
    assert.equal(task.completionSource, 'worker');
    assert(
      secondRun.nativeEffects?.some((effect) => effect.effect === 'process' && effect.state === 'result'),
    );
    const currentProcesses = new Set(
      secondRun.nativeEffects
        ?.filter((effect) => effect.effect === 'process' && effect.state === 'result')
        .map((effect) => `native-tool:${effect.toolCallId}:${effect.toolName}`),
    );
    const previousSources = new Set(firstRun.report?.sources?.map((source) => source.resource));
    const toolResults =
      secondRun.report?.sources?.filter((source) => source.resource.startsWith('native-tool:')) ?? [];
    assert(
      toolResults.every((source) => !previousSources.has(source.resource)),
      'First-Assignment tool results must not be attributed to the resumed Assignment',
    );
    assert(
      toolResults.some(
        (source) =>
          currentProcesses.has(source.resource) && !/AssertionError|ERR_ASSERTION/.test(source.text),
      ),
      'The resumed Assignment needs a fresh process result for the corrected assertion',
    );
    const view = local.api.task(task.id) as { assessments: unknown[]; deliveredResults: unknown[] };
    assert.equal(view.assessments.length, 0);
    assert.equal(view.deliveredResults.length, 1);
    assert(local.services.tasks.decisions(task.id).every((decision) => decision.status !== 'pending'));
    result.second = {
      task,
      execution: secondRun,
      deliveredResults: view.deliveredResults,
      assessments: view.assessments,
    };
    result.ok = true;
    await save();
    await local.api.close();
    runtime = undefined;
  }
  evidence.ok = true;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  await runtime?.api.close();
  clearTimeout(watchdog);
  evidence.finishedAt = new Date().toISOString();
  await save();
  console.log(JSON.stringify({ ok: evidence.ok, evidence: file, error: evidence.error }));
}
