import { randomUUID } from 'node:crypto';
import { readFile, writeFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Task } from '../../src/kernel/tasks/index.js';
import {
  answerDshModel,
  waitForDshEvidence,
  type DshProviderRequest,
} from '../helpers/dsh-provider-fixture.js';
import { createDshWorkerFixture } from '../helpers/dsh-worker-fixture.js';
import type { ServerResponse } from 'node:http';

const nativeCommand = (path: string) => {
  const quote = (value: string) =>
    "'" + value.replaceAll("'", process.platform === 'win32' ? "''" : "'\\''") + "'";
  return (process.platform === 'win32' ? '& ' : '') + quote(process.execPath) + ' ' + quote(path);
};

it('stops a real DSH native background job on an independent node and waits for actual process exit', async () => {
  let command = '',
    started = false;
  const f = await createDshWorkerFixture({
    remote: true,
    respond: (request, response) => {
      if (!request.body.tools?.some((tool: any) => tool.name === 'mcp__x_agent__report'))
        return answerDshModel(request, response, 'DSH job stop verification');
      if (!started) {
        started = true;
        return answerDshModel(request, response, {
          name: process.platform === 'win32' ? 'pwsh' : 'bash',
          arguments: { command, description: 'Run the owned DSH job stop witness', run_in_background: true },
        });
      }
      answerDshModel(request, response, 'The attached native job is still responsible for the work.');
    },
  });
  try {
    const pidFile = join(f.workspace, 'job.pid'),
      script = join(f.workspace, 'job.mjs');
    await writeFile(
      script,
      `import{writeFileSync,existsSync}from'node:fs';writeFileSync(${JSON.stringify(pidFile)},String(process.pid));while(!existsSync(${JSON.stringify(join(f.workspace, 'release'))}))await new Promise(r=>setTimeout(r,20));`,
    );
    command = nativeCommand(script);
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'dsh-native-stop',
      harness: 'dsh',
      nodeId: f.nodeId,
      text: 'Run the assigned native background job and wait for its real result.',
    })) as Task;
    const work = await waitForDshEvidence(
      async () => {
        await f.tick();
        return f.runtime.services.execution
          .listWork(task.id)
          .find((work) => work.kind === 'job' && work.state === 'active');
      },
      'actual native DSH job registration',
      45_000,
    );
    const pid = await waitForDshEvidence(async () => {
      try {
        return Number(await readFile(pidFile, 'utf8')) || undefined;
      } catch {
        return undefined;
      }
    }, 'actual native job PID');
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(f.independentAssessments()).toEqual([]);
    await f.owner(`/v1/tasks/${task.id}/stop`, {});
    await waitForDshEvidence(
      async () => {
        await f.tick();
        return f.runtime.services.tasks.get(task.id).status === 'cancelled' ? true : undefined;
      },
      'parent and native job confirmed stopped',
      45_000,
    );
    expect(f.runtime.services.execution.listWork(task.id).find((value) => value.id === work.id)?.state).toBe(
      'stopped',
    );
    expect(() => process.kill(pid, 0)).toThrow();
    expect(f.independentAssessments()).toEqual([]);
  } catch (error) {
    throw new Error(String(error) + '\n' + f.diagnostic());
  } finally {
    await f.close();
  }
}, 100_000);

it('fences withdrawn native DSH memory and resumes in a fresh Session with newly authorized context', async () => {
  const oldValue = `MEMORY_OLD_${randomUUID()}`,
    newValue = `MEMORY_NEW_${randomUUID()}`;
  let held: { request: DshProviderRequest; response: ServerResponse } | undefined;
  let reported = false;
  let observeFreshContext: (() => Promise<void>) | undefined;
  const freshContextBoundaries: Array<{
    state: string;
    stopStage?: string;
    stopScope?: string;
    reportOutcome?: string;
    reportMatchesAssignment: boolean;
    hasUnsettledEffects: boolean;
    workStates: string[];
    assignmentChanged: boolean;
    contextInvalidated?: boolean;
  }> = [];
  const f = await createDshWorkerFixture({
    remote: true,
    respond: async (request, response) => {
      if (!request.body.tools?.some((tool: any) => tool.name === 'mcp__x_agent__report'))
        return answerDshModel(request, response, 'Native DSH memory boundary verification');
      const text = JSON.stringify(request.body);
      if (text.includes(oldValue) && !held) {
        held = { request, response };
        return;
      }
      if (!text.includes(newValue))
        return answerDshModel(request, response, {
          name: 'mcp__x_agent__request_memory',
          arguments: {
            query: 'dsh.memory.color',
            purpose: 'Read the authorized current preference for this task',
          },
        });
      await observeFreshContext?.();
      if (!reported) {
        reported = true;
        return answerDshModel(request, response, {
          name: 'mcp__x_agent__report',
          arguments: { state: 'ready', text: `The current dsh.memory.color value is ${newValue}.` },
        });
      }
      answerDshModel(request, response, `Used only the current value ${newValue}.`);
    },
  });
  try {
    await f.runtime.api.learn({ key: 'dsh.memory.color', text: oldValue });
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'dsh-memory-fence',
      harness: 'dsh',
      nodeId: f.nodeId,
      text: 'Report the current dsh.memory.color preference from your authorized memory.',
      criteria: [
        {
          id: 'current-memory',
          kind: 'content',
          required: true,
          description: 'Use the current effective dsh.memory.color value.',
        },
      ],
    })) as Task;
    await waitForDshEvidence(
      async () => {
        await f.tick();
        return held;
      },
      'old native DSH memory request admitted',
      45_000,
    );
    const oldRun = f.runtime.services.execution.listExecutions(task.id)[0]!;
    observeFreshContext = async () => {
      const stopped = f.runtime.services.execution.getExecution(oldRun.id);
      freshContextBoundaries.push({
        state: stopped.state,
        stopStage: stopped.stopReceipt?.stage,
        stopScope: stopped.stopReceipt?.scope,
        reportOutcome: stopped.report?.outcome,
        reportMatchesAssignment:
          stopped.report?.assignmentId === stopped.id && stopped.report.assignmentId === stopped.id,
        hasUnsettledEffects: await f.runtime.services.execution.hasUnsettledEffects(stopped.id),
        workStates: (stopped.work ?? []).map((work) => work.state),
        assignmentChanged: f.runtime.services.tasks.get(task.id).currentAssignmentId !== oldRun.id,
        contextInvalidated: stopped.contextInvalidated,
      });
    };
    expect(f.runtime.services.execution.memoryReferences(oldRun.id).length).toBeGreaterThan(0);
    await f.runtime.api.forget('dsh.memory.color');
    expect(f.runtime.services.execution.getExecution(oldRun.id).contextInvalidated).toBe(true);
    await f.runtime.api.learn({ key: 'dsh.memory.color', text: newValue });
    if (held && !held.response.destroyed)
      answerDshModel(held.request, held.response, {
        name: 'mcp__x_agent__report',
        arguments: { state: 'ready', text: `Stale value ${oldValue}` },
      });
    // Actual withdrawal retires context under existing authorization. It must
    // stop the old execution and recover automatically, without owner cancel /
    // resume or an artificial context-review approval.
    await waitForDshEvidence(
      async () => {
        await f.tick();
        return f.runtime.services.tasks.get(task.id).status === 'completed' ? true : undefined;
      },
      'fresh DSH memory context delivered after Worker verification',
      60_000,
    );
    const runs = f.runtime.services.execution.listExecutions(task.id);
    const final = runs.findLast((run) => run.report?.outcome === 'result');
    expect(final?.session?.opaqueRef).not.toBe(oldRun.session?.opaqueRef);
    expect(f.runtime.services.execution.memoryReferences(final!.id).length).toBeGreaterThan(0);
    expect(final?.report?.text).toContain(newValue);
    expect(final?.report?.text).not.toContain(oldValue);
    expect(freshContextBoundaries.length).toBeGreaterThan(0);
    for (const boundary of freshContextBoundaries) {
      // A queued remote stop command can still have an older "accepted"
      // receipt. The independently observed native completion is authoritative:
      // DSH only returns its stopped report after closing the SDK process.
      expect(boundary.state).toBe('stopped');
      expect(boundary.reportOutcome).toBe('stopped');
      expect(boundary.reportMatchesAssignment).toBe(true);
      expect(boundary.hasUnsettledEffects).toBe(false);
      expect(boundary.workStates.every((state) => ['completed', 'failed', 'stopped'].includes(state))).toBe(
        true,
      );
      expect(boundary.assignmentChanged).toBe(true);
      expect(boundary.contextInvalidated).toBe(true);
    }
    expect(
      f.runtime.services.tasks.decisions(task.id).filter((decision) => decision.kind === 'context_review'),
    ).toEqual([]);
    expect(f.runtime.services.tasks.get(task.id).status).toBe('completed');
    expect(f.independentAssessments()).toEqual([]);
    expect(JSON.parse(f.diagnostic()).nodeErrors).not.toContain('DSH_NODE_WIRE bridge 500');
    expect(
      f.provider.requests.filter((request) => JSON.stringify(request.body).includes(oldValue)),
    ).toHaveLength(1);
  } catch (error) {
    throw new Error(String(error) + '\n' + f.diagnostic());
  } finally {
    held?.response.destroy();
    await f.close();
  }
}, 120_000);

it('rebuilds a missing native DSH log from the recovery package while preserving the Task and its locator history', async () => {
  const answer = `REBUILT_OWNER_INPUT_${randomUUID()}`;
  let asked = false,
    reported = false;
  const f = await createDshWorkerFixture({
    respond(request, response) {
      if (!request.body.tools?.some((tool: any) => tool.name === 'mcp__x_agent__report'))
        return answerDshModel(request, response, 'Native DSH missing log verification');
      if (!asked) {
        asked = true;
        return answerDshModel(request, response, {
          name: 'mcp__x_agent__report',
          arguments: { state: 'progress', question: 'Which value should the rebuilt Session use?' },
        });
      }
      if (!JSON.stringify(request.body.messages).includes(answer))
        return answerDshModel(request, response, 'Wait for the recovery input.');
      if (!reported) {
        reported = true;
        return answerDshModel(request, response, {
          name: 'mcp__x_agent__report',
          arguments: { state: 'ready', text: `Recovered original task with ${answer}` },
        });
      }
      return answerDshModel(request, response, `Completed with ${answer}`);
    },
  });
  try {
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'dsh-native-missing-log',
      harness: 'dsh',
      nodeId: 'host',
      text: 'Ask for the value and then report it after recovery.',
    })) as Task;
    const decision = await waitForDshEvidence(async () => {
      await f.tick();
      return f.runtime.services.tasks
        .decisions(task.id)
        .find((value) => value.status === 'pending' && value.kind === 'needs_input');
    }, 'native question before missing log');
    await waitForDshEvidence(async () => {
      await f.tick();
      return f.runtime.services.execution.listExecutions(task.id).some((run) => run.state === 'paused')
        ? true
        : undefined;
    }, 'native Session closed safely');
    const prior = f.runtime.services.execution.listExecutions(task.id)[0]!;
    const locator = JSON.parse(await readFile(prior.session!.opaqueRef, 'utf8'));
    const sessions = join(f.workerDir, 'home', 'sessions');
    const files = (await readdir(sessions, { recursive: true })).filter(
      (file) => file.includes(locator.sessionId) && /\.jsonl(?:\.zstd)?$/.test(file),
    );
    expect(files).toHaveLength(1);
    const nativeLog = join(sessions, files[0]!);
    await rename(nativeLog, nativeLog + '.test-unavailable');
    expect(JSON.parse(await readFile(prior.session!.opaqueRef, 'utf8')).sessionId).toBe(locator.sessionId);
    await readFile(prior.session!.opaqueRef + '.state.json', 'utf8');
    await f.owner(`/v1/decisions/${decision.id}`, { approved: true, response: answer });
    await waitForDshEvidence(
      async () => {
        await f.tick();
        return f.runtime.services.tasks.get(task.id).status === 'completed' ? true : undefined;
      },
      'missing native log automatically rebuilt',
      55_000,
    );
    const final = f.runtime.services.execution.listExecutions(task.id).at(-1)!;
    expect(final.session!.opaqueRef).not.toBe(prior.session!.opaqueRef);
    expect(final.session!.contextGeneration).toBeGreaterThan(prior.session!.contextGeneration);
    expect(final.spec.recovery?.inputs.map((input) => input.id)).toContain(prior.spec.inputs[0]!.id);
    expect(final.spec.recovery).not.toHaveProperty('goal');
    expect(final.report?.text).toContain(answer);
  } catch (error) {
    throw new Error(String(error) + '\n' + f.diagnostic());
  } finally {
    await f.close();
  }
}, 90_000);

it('preserves a real DSH native side effect as unknown after a hard node restart until the owner reconciles it', async () => {
  let command = '',
    calls = 0,
    continuing = false,
    reported = false;
  const checkedResult = `CHECKED_NATIVE_JOB_${randomUUID()}`;
  const f = await createDshWorkerFixture({
    remote: true,
    respond(request, response) {
      if (!request.body.tools?.some((tool: any) => tool.name === 'mcp__x_agent__report'))
        return answerDshModel(request, response, 'Native DSH crash verification');
      if (continuing) {
        if (!JSON.stringify(request.body.messages).includes(checkedResult))
          return answerDshModel(request, response, 'Wait for the checked native work result.');
        if (!reported) {
          reported = true;
          return answerDshModel(request, response, {
            name: 'mcp__x_agent__report',
            arguments: { state: 'ready', text: `Used ${checkedResult} without replay.` },
          });
        }
        return answerDshModel(request, response, `Finished using ${checkedResult}`);
      }
      calls++;
      if (calls > 1) throw new Error('The killed native effect was unexpectedly replayed or continued.');
      return answerDshModel(request, response, {
        name: process.platform === 'win32' ? 'pwsh' : 'bash',
        arguments: { command, description: 'Owned crash witness, verify its durable side effect' },
      });
    },
  });
  try {
    const witness = join(f.workspace, 'effect-count.txt'),
      script = join(f.workspace, 'crash.mjs');
    await writeFile(
      script,
      `import{readFileSync,writeFileSync,existsSync}from'node:fs';let n=existsSync(${JSON.stringify(witness)})?Number(readFileSync(${JSON.stringify(witness)},'utf8')):0;writeFileSync(${JSON.stringify(witness)},String(n+1));while(!existsSync(${JSON.stringify(join(f.workspace, 'release'))}))await new Promise(r=>setTimeout(r,20));`,
    );
    command = nativeCommand(script);
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'dsh-crash-effect',
      harness: 'dsh',
      nodeId: f.nodeId,
      text: 'Run the native crash witness once; do not repeat an uncertain action.',
    })) as Task;
    await waitForDshEvidence(async () => {
      await f.tick();
      try {
        return (await readFile(witness, 'utf8')) === '1' ? true : undefined;
      } catch {
        return undefined;
      }
    }, 'native side effect actually happened');
    const first = f.runtime.services.execution.listExecutions(task.id)[0]!;
    await f.killNode();
    f.startNode();
    const effect = await waitForDshEvidence(async () => {
      await f.tick();
      return f.runtime.services.execution
        .getExecution(first.id)
        .nativeEffects?.find((effect) => effect.state === 'unknown');
    }, 'restarted node persists the unknown native effect');
    expect(await readFile(witness, 'utf8')).toBe('1');
    expect(calls).toBe(1);
    expect(f.independentAssessments()).toEqual([]);
    expect(await f.runtime.services.execution.hasUnsettledEffects(first.id)).toBe(true);
    await f.owner(
      `/v1/tasks/${task.id}/assignments/${first.id}/native-effects/${effect.toolCallId}/reconcile`,
      {
        disposition: 'completed',
        summary:
          'Owner checked the owned witness file: its durable counter is exactly 1. The process response was lost.',
      },
    );
    await waitForDshEvidence(async () => {
      await f.tick();
      return f.runtime.services.execution
        .getExecution(first.id)
        .nativeEffects?.every((effect) => effect.state === 'result')
        ? true
        : undefined;
    }, 'actual node confirms the native tool reconciliation');
    const unknown = f.runtime.services.execution.listWork(task.id).filter((work) => work.state === 'unknown');
    expect(unknown.length).toBeGreaterThan(0);
    // A shell call and its native job have distinct facts. Confirming the tool
    // response cannot silently settle the independently registered native job.
    expect(await f.runtime.services.execution.hasUnsettledEffects(first.id)).toBe(true);
    await writeFile(join(f.workspace, 'release'), 'owner checked the completed witness');
    for (const work of unknown)
      await f.owner(`/v1/tasks/${task.id}/assignments/${first.id}/work/${work.id}/control`, {
        action: 'reconcile',
        disposition: 'completed',
        summary:
          'Owner checked the owned witness is exactly 1 and released the owned process; no automatic replay is permitted. ' +
          checkedResult,
      });
    await waitForDshEvidence(async () => {
      await f.tick();
      return f.runtime.services.execution.listWork(task.id).every((work) => work.state === 'completed')
        ? true
        : undefined;
    }, 'actual node persists the separate native work reconciliation');
    expect(await readFile(witness, 'utf8')).toBe('1');
    expect(calls).toBe(1);
    expect(f.runtime.services.tasks.get(task.id).status).not.toBe('completed');
    expect(
      f.runtime.services.tasks
        .inputs(task.id)
        .filter((input) => input.informationId === `native-effect:${first.id}:${effect.toolCallId}`),
    ).toHaveLength(1);
    const question = f.runtime.services.tasks
      .decisions(task.id)
      .find((decision) => decision.status === 'pending');
    expect(question).toBeDefined();
    continuing = true;
    await f.owner(`/v1/decisions/${question!.id}`, {
      approved: true,
      response: 'Continue with the checked native work outcome.',
    });
    await waitForDshEvidence(
      async () => {
        await f.tick();
        return f.runtime.services.tasks.get(task.id).status === 'completed' ? true : undefined;
      },
      'same Task consumes reconciled native work without replay',
      45_000,
    );
    expect(await readFile(witness, 'utf8')).toBe('1');
    const final = f.runtime.services.execution.listExecutions(task.id).at(-1)!;
    expect(final.session!.opaqueRef).not.toBe(first.session!.opaqueRef);
    expect(final.session!.contextGeneration).toBeGreaterThan(first.session!.contextGeneration);
    expect(final.report?.text).toContain(checkedResult);
    for (const work of unknown) {
      expect(f.runtime.services.execution.workResultReceipt(final.id, work.id)?.stage).toBe('covered');
      const historical = f.runtime.services.execution.listWork(task.id).find((item) => item.id === work.id)!;
      expect(historical.assignmentId).toBe(first.id);
      expect(historical.resultWake?.stage).not.toBe('read');
    }
  } catch (error) {
    throw new Error(String(error) + '\n' + f.diagnostic());
  } finally {
    await f.close();
  }
}, 90_000);
