import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { ServerResponse } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { Task } from '../../src/kernel/tasks/index.js';
import {
  eventually,
  lifecycleFixture,
  nativeAnswer,
  nodeCommand,
  textOf,
} from '../helpers/worker-lifecycle-fixture.js';

it('keeps a full Host Worker alive for a real managed job and consumes its result before business delivery', async () => {
  let parent = 0;
  let command = '';
  const f = await lifecycleFixture({
    remote: false,
    respond: (body, response, count) => {
      parent++;
      const text = JSON.stringify(body.messages);
      const lastTool = body.messages.filter((message: any) => message.role === 'tool').at(-1);
      if (parent === 1)
        return nativeAnswer(response, count, {
          name: 'run_job',
          args: { command, background: true, label: 'Host actual job' },
        });
      if (!text.includes('HOST_ACTUAL_JOB_6148'))
        return nativeAnswer(response, count, 'The attached job is still working.');
      if (!textOf(lastTool?.content).includes('"recorded":true'))
        return nativeAnswer(response, count, {
          name: 'mcp__x_agent__report',
          args: { state: 'ready', text: 'Host actual report sent HOST_ACTUAL_JOB_6148' },
        });
      nativeAnswer(response, count, 'Host work and native result consumption finished HOST_ACTUAL_JOB_6148.');
    },
    accept: (input) => input.report.includes('HOST_ACTUAL_JOB_6148'),
  });
  try {
    const gate = join(f.workspace, 'release');
    const script = join(f.workspace, 'job.mjs');
    await writeFile(
      script,
      `import{existsSync,writeFileSync}from'node:fs';while(!existsSync(${JSON.stringify(gate)}))await new Promise(r=>setTimeout(r,20));console.log('HOST_ACTUAL_JOB_6148');`,
    );
    command = nodeCommand(script);
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'host-managed-job',
      text: 'Run the assigned managed job and use its actual result.',
    })) as Task;
    const work = await eventually(async () => {
      await f.tick();
      return f.runtime.services.execution.listWork(task.id).find((work) => work.state === 'active');
    }, 'Host job registered');
    const toolNames = f.payloads[0].tools.map((tool: { function: { name: string } }) => tool.function.name);
    for (const name of ['run_job', 'spawn_subagent', 'read_work', 'send_subagent_input', 'stop_work']) {
      expect(toolNames).toContain(name);
      expect(toolNames).not.toContain(`mcp__x_agent__${name}`);
    }
    expect(toolNames).toContain('mcp__x_agent__report');
    await eventually(() => (parent >= 2 ? true : undefined), 'Host native main loop reached idle');
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).not.toBe('completed');
    expect(f.acceptanceCalls()).toBe(0);
    await writeFile(gate, 'go');
    await eventually(async () => {
      await f.tick();
      return f.runtime.services.tasks.get(task.id).status === 'completed' ? true : undefined;
    }, 'Host result wakes and delivery');
    expect(
      f.runtime.services.execution.listWork(task.id).find((item) => item.id === work.id)?.resultWake?.stage,
    ).toBe('read');
    expect(
      f.runtime.services.execution
        .inputReceipts(task.id)
        .some((receipt) => receipt.inputId === work.deliveryId && receipt.stage === 'covered'),
    ).toBe(true);
  } catch (error) {
    throw Error(String(error) + '\n' + f.diagnostic());
  } finally {
    await f.close();
  }
}, 45000);

it('runs jobs and a real Pi child on an independent node, sends supplemental input through strict HTTP, and waits for read results before delivery', async () => {
  let parent = 0,
    child = 0,
    command = '';
  let heldChild: ServerResponse | undefined;
  let published = false,
    reported = false;
  const f = await lifecycleFixture({
    remote: true,
    respond: (body, response, count) => {
      const system = textOf(body.messages.find((message: any) => message.role === 'system')?.content);
      if (system.includes('You are a managed subagent of X-Agent Task')) {
        child++;
        if (child === 1) {
          heldChild = response;
          return;
        }
        return nativeAnswer(
          response,
          count,
          JSON.stringify(body.messages).includes('CHILD_SUPPLEMENT_9126')
            ? 'CHILD_ACTUAL_VALUE_3852'
            : 'CHILD_MISSING_SUPPLEMENT',
        );
      }
      parent++;
      const text = JSON.stringify(body.messages);
      if (parent === 1)
        return nativeAnswer(response, count, {
          name: 'run_job',
          args: { command, background: true, label: 'Node actual job' },
        });
      if (parent === 2)
        return nativeAnswer(response, count, {
          name: 'spawn_subagent',
          args: {
            prompt: 'CHILD_TASK_MARKER: examine the supplemental input and return its actual value.',
            label: 'Actual Pi child',
          },
        });
      if (!text.includes('NODE_ACTUAL_JOB_7169') || !text.includes('CHILD_ACTUAL_VALUE_3852'))
        return nativeAnswer(response, count, 'Wait for the owned job and child results.');
      if (!published) {
        published = true;
        return nativeAnswer(response, count, {
          name: 'mcp__x_agent__publish',
          args: { path: 'lifecycle-result.md' },
        });
      }
      const lastTool = body.messages.filter((message: any) => message.role === 'tool').at(-1);
      if (textOf(lastTool?.content).includes('"recorded":true')) reported = true;
      if (!reported) {
        return nativeAnswer(response, count, {
          name: 'mcp__x_agent__report',
          args: {
            state: 'ready',
            text: 'Delivered actual job artifact with consumed CHILD_ACTUAL_VALUE_3852.',
          },
        });
      }
      nativeAnswer(response, count, 'Actual attached work has finished and its results were consumed.');
    },
    accept: (input) =>
      input.artifacts.some((artifact: any) => artifact.text === 'NODE_ACTUAL_JOB_7169') &&
      input.report.includes('CHILD_ACTUAL_VALUE_3852'),
  });
  try {
    const gate = join(f.workspace, 'release-job'),
      script = join(f.workspace, 'job.mjs');
    await writeFile(
      script,
      `import{existsSync,writeFileSync}from'node:fs';while(!existsSync(${JSON.stringify(gate)}))await new Promise(r=>setTimeout(r,20));writeFileSync(${JSON.stringify(join(f.workspace, 'lifecycle-result.md'))},'NODE_ACTUAL_JOB_7169');console.log('NODE_ACTUAL_JOB_7169');`,
    );
    command = nodeCommand(script);
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'node-managed-work',
      text: 'Complete the assigned work using its managed job and subagent, then publish the actual lifecycle-result.md.',
      nodeId: f.nodeId,
      criteria: [
        {
          id: 'actual-file',
          kind: 'artifact',
          required: true,
          description: 'A real lifecycle-result.md produced by the managed job.',
        },
      ],
    })) as Task;
    const childWork = await eventually(async () => {
      await f.tick();
      return f.runtime.services.execution
        .listWork(task.id)
        .find((work) => work.kind === 'subagent' && work.state === 'active');
    }, 'real child registered in D');
    await eventually(
      () => (parent >= 3 && heldChild ? true : undefined),
      'parent idle while child model is held',
    );
    await f.tick();
    expect(f.runtime.services.tasks.get(task.id).status).toBe('running');
    expect(f.acceptanceCalls()).toBe(0);
    await f.owner(`/v1/tasks/${task.id}/assignments/${childWork.assignmentId}/work/${childWork.id}/control`, {
      action: 'input',
      input: { id: 'owner-child-supplement', text: 'CHILD_SUPPLEMENT_9126' },
    });
    await eventually(async () => {
      const ref = f.runtime.services.execution
        .listWork(task.id)
        .find((item) => item.id === childWork.id)?.ref;
      if (!ref) return undefined;
      try {
        const db = new DatabaseSync(ref + '.inputs.sqlite', { readOnly: true });
        try {
          return db.prepare('SELECT id FROM inbox WHERE id=?').get('owner-child-supplement')
            ? true
            : undefined;
        } finally {
          db.close();
        }
      } catch {
        return undefined;
      }
    }, 'child supplemental input durably queued');
    nativeAnswer(
      heldChild!,
      1000,
      'The initial child response ended; inspect the queued supplemental input.',
    );
    await eventually(async () => {
      await f.tick();
      return f.runtime.services.execution
        .listWork(task.id)
        .find(
          (work) =>
            work.id === childWork.id && work.state === 'completed' && work.resultWake?.stage === 'read',
        );
    }, 'child result consumed by parent');
    expect(child).toBe(2);
    expect(f.acceptanceCalls()).toBe(0);
    const childHistory = await readFile(
      f.runtime.services.execution.listWork(task.id).find((item) => item.id === childWork.id)!.ref!,
      'utf8',
    );
    expect(childHistory).toContain('CHILD_SUPPLEMENT_9126');
    await writeFile(gate, 'go');
    await eventually(async () => {
      await f.tick();
      return f.runtime.services.tasks.get(task.id).status === 'completed' ? true : undefined;
    }, 'Node result read and final artifact delivery');
    const work = f.runtime.services.execution.listWork(task.id);
    expect(work).toHaveLength(2);
    expect(work.every((item) => item.state === 'completed' && item.resultWake?.stage === 'read')).toBe(true);
    const receipts = f.runtime.services.execution.inputReceipts(task.id);
    for (const item of work)
      expect(
        receipts.some((receipt) => receipt.inputId === item.deliveryId && receipt.stage === 'covered'),
      ).toBe(true);
    expect(await readFile(join(f.workspace, 'lifecycle-result.md'), 'utf8')).toBe('NODE_ACTUAL_JOB_7169');
  } catch (error) {
    throw Error(String(error) + '\n' + f.diagnostic());
  } finally {
    await f.close();
  }
}, 60000);

it('cascades an owner stop to a real node job process tree and a live Pi child before confirming cancellation', async () => {
  let parent = 0,
    command = '';
  let childSeen = false;
  const f = await lifecycleFixture({
    remote: true,
    respond: (body, response, count) => {
      const system = textOf(body.messages.find((message: any) => message.role === 'system')?.content);
      if (system.includes('You are a managed subagent of X-Agent Task')) {
        childSeen = true;
        return;
      }
      if (++parent === 1)
        return nativeAnswer(response, count, {
          name: 'run_job',
          args: { command, background: true, label: 'Stop-owned process tree' },
        });
      if (parent === 2)
        return nativeAnswer(response, count, {
          name: 'spawn_subagent',
          args: {
            prompt: 'Keep working until the controller cancels this verification.',
            label: 'Stop-owned Pi child',
          },
        });
      nativeAnswer(response, count, 'Attached work is still active; the parent waits for it.');
    },
    accept: () => false,
  });
  try {
    const pidFile = join(f.workspace, 'job-pid.txt'),
      script = join(f.workspace, 'stop-job.mjs');
    await writeFile(
      script,
      `import{writeFileSync,existsSync}from'node:fs';writeFileSync(${JSON.stringify(pidFile)},String(process.pid));while(!existsSync(${JSON.stringify(join(f.workspace, 'release-job'))}))await new Promise(r=>setTimeout(r,20));`,
    );
    command = nodeCommand(script);
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'node-stop-managed-work',
      text: 'Start the owned job and child for cancellation verification.',
      nodeId: f.nodeId,
    })) as Task;
    await eventually(async () => {
      await f.tick();
      const work = f.runtime.services.execution.listWork(task.id);
      return parent >= 3 && childSeen && work.length === 2 && work.every((item) => item.state === 'active')
        ? true
        : undefined;
    }, 'parent waits with two real owned executions');
    const pid = await eventually(async () => {
      try {
        return Number(await readFile(pidFile, 'utf8')) || undefined;
      } catch {
        return undefined;
      }
    }, 'actual job process identity');
    await f.owner(`/v1/tasks/${task.id}/stop`, {});
    await eventually(async () => {
      await f.tick();
      return f.runtime.services.tasks.get(task.id).status === 'cancelled' ? true : undefined;
    }, 'Task cancellation follows actual descendant stop');
    const work = f.runtime.services.execution.listWork(task.id);
    expect(work).toHaveLength(2);
    expect(work.every((item) => item.state === 'stopped')).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
    expect(f.acceptanceCalls()).toBe(0);
  } catch (error) {
    throw Error(String(error) + '\n' + f.diagnostic());
  } finally {
    await f.close();
  }
}, 60000);

for (const crashWindow of ['queued', 'read'] as const)
  it(`recovers an independent node killed after input was ${crashWindow}, without adding the same native message twice`, async () => {
    let phase: 'initial' | 'recovered' = 'initial';
    let held: { response: ServerResponse; count: number } | undefined;
    let requestsBeforeCrash = 0;
    const marker = 'CRASH_SUPPLEMENT_' + crashWindow.toUpperCase() + '_2186';
    const f = await lifecycleFixture({
      remote: true,
      respond: (body, response, count) => {
        if (phase === 'initial') {
          requestsBeforeCrash++;
          if (requestsBeforeCrash === 1)
            return nativeAnswer(response, count, { name: 'read', args: { path: 'seed.txt' } });
          held = { response, count };
          return;
        }
        const text = JSON.stringify(body.messages);
        const lastTool = body.messages.filter((message: any) => message.role === 'tool').at(-1);
        if (!text.includes(marker)) return nativeAnswer(response, count, 'Recovered input is missing.');
        if (!textOf(lastTool?.content).includes('"recorded":true'))
          return nativeAnswer(response, count, {
            name: 'mcp__x_agent__report',
            args: { state: 'ready', text: 'The resumed real native Session consumed ' + marker },
          });
        nativeAnswer(response, count, 'Native recovery finished with the actual supplemental input.');
      },
      accept: (input) => input.report.includes(marker),
    });
    try {
      await writeFile(join(f.workspace, 'seed.txt'), 'A real read makes the native Session durable.');
      const task = (await f.owner('/v1/tasks', {
        sourceId: 'native-crash-' + crashWindow,
        text: 'Read the seed, then incorporate the separately supplied supplemental input.',
        nodeId: f.nodeId,
      })) as Task;
      await eventually(async () => {
        await f.tick();
        return requestsBeforeCrash === 2 && held ? true : undefined;
      }, 'native Session persisted before holding its next model stream');
      const originalRun = f.runtime.services.execution.listExecutions(task.id)[0]!;
      const originalSession = await eventually(() => {
        const session = f.runtime.services.execution.getExecution(originalRun.id).session;
        return session?.opaqueRef ? session.opaqueRef : undefined;
      }, 'original native Session locator');
      await f.owner(`/v1/tasks/${task.id}/input`, { sourceId: 'supplement-' + crashWindow, text: marker });
      const input = await eventually(async () => {
        await f.tick();
        return f.runtime.services.tasks.inputs(task.id).find((item) => item.text === marker);
      }, 'Task supplemental input persisted');
      await eventually(async () => {
        await f.tick();
        return f.runtime.services.execution
          .inputReceipts(task.id)
          .some((receipt) => receipt.inputId === input.id && receipt.assignmentId === originalRun.id && receipt.stage === 'queued')
          ? true
          : undefined;
      }, 'native queued fact crossed strict Node HTTP');
      const entries = async () =>
        (await readFile(originalSession, 'utf8'))
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
          .filter((entry) => entry.type === 'custom_message' && entry.details?.inputId === input.id);
      expect(await entries()).toHaveLength(0);
      if (crashWindow === 'read') {
        const prior = held!;
        held = undefined;
        nativeAnswer(
          prior.response,
          prior.count,
          'Now process the supplemental input queued during this turn.',
        );
        await eventually(async () => {
          await f.tick();
          return requestsBeforeCrash >= 3 && held && (await entries()).length === 1 ? true : undefined;
        }, 'supplement appended to real native history before the next model response');
        await eventually(async () => {
          await f.tick();
          return f.runtime.services.execution
            .inputReceipts(task.id)
            .some((receipt) => receipt.inputId === input.id && receipt.assignmentId === originalRun.id && receipt.stage === 'read')
            ? true
            : undefined;
        }, 'actual read fact reached T before killing the node');
        expect(
          f.runtime.services.execution
            .inputReceipts(task.id)
            .some((receipt) => receipt.inputId === input.id && receipt.stage === 'covered'),
        ).toBe(false);
      }
      await f.kill();
      phase = 'recovered';
      f.startNode();
      await eventually(async () => {
        await f.tick();
        return f.runtime.services.tasks.get(task.id).status === 'completed' ? true : undefined;
      }, 'real node restart resumes the business Task and consumes unrepeated native input');
      const dispatches = f.runtime.services.execution.listExecutions(task.id);
      // The live followup remains in the original dispatch. Only the killed node needs a replacement.
      expect(dispatches.map((dispatch) => dispatch.epoch)).toEqual([1, 2]);
      expect(dispatches.at(-2)!.state).toBe('interrupted');
      expect(dispatches.at(-1)!.session?.opaqueRef).toBe(originalSession);
      expect(await entries()).toHaveLength(1);
      const receipts = f.runtime.services.execution
        .inputReceipts(task.id)
        .filter((receipt) => receipt.inputId === input.id);
      expect(receipts.some((receipt) => receipt.stage === 'covered' && receipt.coveredByEntryId)).toBe(true);
      expect(new Set(receipts.map((receipt) => receipt.nativeMessageId)).size).toBe(1);
      expect(
        f.runtime.services.tasks
          .inputs(task.id)
          .find((item) => item.id === input.id)
          ?.consumptionHistory?.some((receipt) => receipt.stage === 'covered' && receipt.nativeEntryId),
      ).toBe(true);
    } catch (error) {
      throw Error(error instanceof Error ? error.stack + '\n' + f.diagnostic() : String(error));
    } finally {
      await f.close();
    }
  }, 60000);

it('recovers a retained remote Assignment only after the native Session is confirmed missing', async () => {
  let held: { response: ServerResponse; count: number } | undefined;
  let awaitingFinance = true;
  const marker = 'FINANCE_RESULT_4719';
  const f = await lifecycleFixture({
    remote: true,
    respond: (body, response, count) => {
      if (awaitingFinance) {
        if (!body.messages.some((message: any) => message.role === 'tool'))
          return nativeAnswer(response, count, { name: 'read', args: { path: 'seed.txt' } });
        held = { response, count };
        return;
      }
      if (!JSON.stringify(body.messages).includes(marker))
        return nativeAnswer(response, count, 'Waiting for finance.');
      const lastTool = body.messages.filter((message: any) => message.role === 'tool').at(-1);
      if (!textOf(lastTool?.content).includes('"recorded":true'))
        return nativeAnswer(response, count, {
          name: 'mcp__x_agent__report', args: { state: 'ready', text: marker },
        });
      nativeAnswer(response, count, marker);
    },
    accept: (input) => input.report === marker,
  });
  try {
    await writeFile(join(f.workspace, 'seed.txt'), 'Working paper.');
    const task = await f.owner('/v1/tasks', {
      sourceId: 'finance-missing-session', text: 'Summarize the verified finance result.', nodeId: f.nodeId,
    }) as Task;
    await eventually(async () => { await f.tick(); return held; }, 'initial durable native Session');
    const { tasks, execution } = f.runtime.services;
    const dependency = tasks.delegateRequest(task.id, f.runtime.api.owner, {
      peerId: 'finance', goal: 'Verify the balance.', required: true,
    });
    awaitingFinance = false;
    nativeAnswer(held!.response, held!.count, 'Waiting for finance.');
    const old = await eventually(async () => {
      await f.tick();
      const first = execution.listExecutions(task.id)[0];
      return tasks.get(task.id).status === 'waiting_external' && first?.state === 'result' && first.session ? first : undefined;
    }, 'original Assignment waiting after its native turn ended');
    await rename(old.session!.opaqueRef, old.session!.opaqueRef + '.missing');
    await tasks.receiveDependency(dependency.id, 'finance', { kind: 'result', text: marker });
    expect(tasks.get(task.id).currentAssignmentId).toBe(old.id);
    await eventually(async () => {
      await f.tick();
      return tasks.get(task.id).status === 'completed' ? true : undefined;
    }, 'missing Session confirmed and rebuilt from Host recovery context');
    const [first, recovered] = execution.listExecutions(task.id);
    expect(execution.listExecutions(task.id)).toHaveLength(2);
    expect(first?.state).toBe('interrupted');
    expect(first?.report?.error ?? first?.report?.text).toContain('Session');
    expect(recovered?.session?.opaqueRef).toBeTruthy();
    expect(recovered?.session?.opaqueRef).not.toBe(old.session!.opaqueRef);
    const input = tasks.inputs(task.id).find(item => item.dependencyResult?.dependencyId === dependency.id)!;
    const reads = execution.inputReceipts(task.id).filter(receipt => receipt.inputId === input.id && receipt.stage !== 'queued');
    expect(new Set(reads.map(receipt => receipt.assignmentId))).toEqual(new Set([recovered!.id]));
    expect((f.runtime.api.task(task.id) as { deliveredResults: Array<{ text: string }> }).deliveredResults.map(result => result.text)).toEqual([marker]);
  } catch (error) {
    throw Error(error instanceof Error ? error.stack + '\n' + f.diagnostic() : String(error));
  } finally {
    await f.close();
  }
}, 60_000);

it('delivers both sealed replies once after the execution node is killed between two notices', async () => {
  const notices = ['中文原件：周三十点碰面。', 'English copy: meet at ten on Wednesday.'];
  let restarted = false;
  let step = 0;
  const f = await lifecycleFixture({
    remote: true,
    respond: (body, response, count) => {
      const text = restarted ? notices[1]! : notices[0]!;
      if (restarted && !JSON.stringify(body.messages).includes('ENGLISH_COPY'))
        return nativeAnswer(response, count, 'Missing the English request.');
      if (++step === 1)
        return nativeAnswer(response, count, {
          name: 'write',
          args: { path: 'outputs/notice.md', content: text },
        });
      if (step === 2)
        return nativeAnswer(response, count, {
          name: 'mcp__x_agent__report',
          args: { state: 'ready', text },
        });
      nativeAnswer(response, count, text);
    },
    accept: () => false,
  });
  try {
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'two-notices',
      text: '写一份中文会议通知',
      nodeId: f.nodeId,
    })) as Task;
    const { tasks, execution } = f.runtime.services;
    const view = () =>
      f.runtime.api.task(task.id) as {
        deliveredResults: {
          assignmentId: string;
          replyId: string;
          text: string;
          artifacts: { id: string }[];
        }[];
      };
    await eventually(async () => {
      await f.tick();
      return view().deliveredResults[0]?.text === notices[0] && tasks.get(task.id).status === 'completed'
        ? true
        : undefined;
    }, 'first dispatch completed and its reply reached the owner');
    expect(view().deliveredResults.map((reply) => reply.text)).toEqual([notices[0]]);
    const old = execution.listExecutions(task.id)[0]!;
    await f.kill();
    await f.owner(`/v1/tasks/${task.id}/input`, {
      sourceId: 'translation',
      text: '再写一份英文通知。ENGLISH_COPY',
    });
    await eventually(async () => {
      await f.tick();
      return tasks.inputs(task.id).some((input) => input.text.includes('ENGLISH_COPY')) ? true : undefined;
    }, 'Host persisted the followup while the device was offline');
    expect(view().deliveredResults.map((reply) => reply.text)).toEqual([notices[0]]);
    restarted = true;
    step = 0;
    f.startNode();
    await eventually(async () => {
      await f.tick();
      return tasks.get(task.id).status === 'completed' && view().deliveredResults.length >= 2
        ? true
        : undefined;
    }, 'recovered Task commits the two separate replies');
    for (let i = 0; i < 3; i++) await f.tick();
    const replies = view().deliveredResults;
    expect(replies.map((reply) => reply.text)).toEqual(notices);
    expect(new Set(replies.map((reply) => reply.replyId)).size).toBe(2);
    expect(replies[0]!.assignmentId).toBe(old.id);
    expect(replies[1]!.assignmentId).not.toBe(old.id);
    expect(execution.getExecution(replies[1]!.assignmentId).session?.opaqueRef).toBe(old.session?.opaqueRef);
    for (const [index, reply] of replies.entries()) {
      expect(reply.artifacts).toHaveLength(1);
      const file = (await f.runtime.api.artifact(reply.artifacts[0]!.id)) as { text: string };
      expect(file.text).toBe(notices[index]);
    }
    await eventually(async () => {
      await f.tick();
      const snapshot = f.runtime.api.snapshot() as { notifications: { taskId: string; text: string }[] };
      const messages = snapshot.notifications.filter(
        (item) => item.taskId === task.id && notices.includes(item.text),
      );
      return messages.length >= 2 ? messages.map((item) => item.text) : undefined;
    }, 'both published to the owner in submission order').then((messages) =>
      expect(messages).toEqual(notices),
    );
  } catch (error) {
    throw Error(String(error) + '\n' + f.diagnostic());
  } finally {
    await f.close();
  }
}, 60000);

it('keeps killed-node managed work unknown until owner reconciliation, then delivers the checked result to a rebuilt native Session without replaying the process', async () => {
  let phase: 'initial' | 'unreconciled' | 'reconciled' = 'initial';
  let parent = 0,
    prematureRequests = 0,
    command = '';
  const marker = 'OWNER_CONFIRMED_JOB_RESULT_5834';
  const f = await lifecycleFixture({
    remote: true,
    respond: (body, response, count) => {
      if (phase === 'initial') {
        if (++parent === 1)
          return nativeAnswer(response, count, {
            name: 'run_job',
            args: { command, background: true, label: 'Crash-owned physical work' },
          });
        return nativeAnswer(
          response,
          count,
          'The real owned process is running; wait for its actual outcome.',
        );
      }
      if (phase === 'unreconciled') {
        prematureRequests++;
        return nativeAnswer(
          response,
          count,
          'A new model turn must not run before the unknown work is checked.',
        );
      }
      const messages = JSON.stringify(body.messages);
      const lastTool = body.messages.filter((message: any) => message.role === 'tool').at(-1);
      if (!messages.includes(marker)) return nativeAnswer(response, count, 'Checked work result is missing.');
      if (!textOf(lastTool?.content).includes('"recorded":true'))
        return nativeAnswer(response, count, {
          name: 'mcp__x_agent__report',
          args: { state: 'ready', text: 'The rebuilt Session consumed ' + marker },
        });
      nativeAnswer(
        response,
        count,
        'The checked result was consumed without rerunning its original process.',
      );
    },
    accept: (input) => input.report.includes(marker),
  });
  try {
    const executed = join(f.workspace, 'executed.txt'),
      physicalResult = join(f.workspace, 'physical-result.txt'),
      physicalPid = join(f.workspace, 'physical-pid.txt'),
      physicalExit = join(f.workspace, 'physical-exit.txt'),
      gate = join(f.workspace, 'release-job'),
      script = join(f.workspace, 'crash-job.mjs');
    await writeFile(
      script,
      `import{appendFileSync,existsSync,writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(physicalPid)},String(process.pid));process.on('exit',()=>writeFileSync(${JSON.stringify(physicalExit)},String(process.pid)));appendFileSync(${JSON.stringify(executed)},${JSON.stringify('EXECUTED\n')});while(!existsSync(${JSON.stringify(gate)}))await new Promise(r=>setTimeout(r,20));writeFileSync(${JSON.stringify(physicalResult)},${JSON.stringify(marker)});console.log(${JSON.stringify(marker)});`,
    );
    command = nodeCommand(script);
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'managed-unknown-recovery',
      text: 'Start the physical work once, and use only its checked outcome.',
      nodeId: f.nodeId,
    })) as Task;
    const work = await eventually(async () => {
      await f.tick();
      const item = f.runtime.services.execution.listWork(task.id).find((item) => item.state === 'active');
      try {
        return item && parent >= 2 && (await readFile(executed, 'utf8')) === 'EXECUTED\n' ? item : undefined;
      } catch {
        return undefined;
      }
    }, 'one real process effect and parent idle');
    const oldSession = f.runtime.services.execution.getExecution(work.assignmentId).session!.opaqueRef;
    const physicalProcessId = Number(await readFile(physicalPid, 'utf8'));
    assertPhysicalPid(physicalProcessId);
    await f.kill();
    phase = 'unreconciled';
    await writeFile(gate, 'The test independently permits and checks physical completion.');
    await eventually(async () => {
      try {
        return (await readFile(physicalResult, 'utf8')) === marker &&
          Number(await readFile(physicalExit, 'utf8')) === physicalProcessId
          ? true
          : undefined;
      } catch {
        return undefined;
      }
    }, 'physical process outcome independently observable after parent process death');
    expect(() => process.kill(physicalProcessId, 0)).toThrow();
    f.startNode();
    const question = await eventually(async () => {
      await f.tick();
      const unknown = f.runtime.services.execution.listWork(task.id).find((item) => item.id === work.id);
      return unknown?.state === 'unknown'
        ? f.runtime.services.tasks.decisions(task.id).find((decision) => decision.status === 'pending')
        : undefined;
    }, 'native unknown outcome persisted and owner question raised');
    await f.tick();
    expect(prematureRequests).toBe(0);
    expect(f.acceptanceCalls()).toBe(0);
    expect(await readFile(executed, 'utf8')).toBe('EXECUTED\n');
    await f.owner(`/v1/tasks/${task.id}/assignments/${work.assignmentId}/work/${work.id}/control`, {
      action: 'reconcile',
      disposition: 'completed',
      summary: marker,
      requestId: 'checked-physical-outcome',
    });
    await eventually(async () => {
      await f.tick();
      return f.runtime.services.execution.listWork(task.id).find((item) => item.id === work.id)?.state ===
        'completed'
        ? true
        : undefined;
    }, 'owner checked reconciliation travels to the independent node and back');
    // A missing original Session forces the documented recovery-package path, rather than
    // accidentally draining the old Session's inbox or claiming that old delivery was read.
    await rename(oldSession, oldSession + '.retained-for-verification');
    phase = 'reconciled';
    await f.owner(`/v1/decisions/${question.id}`, {
      approved: true,
      response: 'Continue using the independently checked process outcome.',
    });
    await eventually(async () => {
      await f.tick();
      return f.runtime.services.tasks.get(task.id).status === 'completed' ? true : undefined;
    }, 'same Task resumes in a rebuilt Session with the owner checked work result');
    const runs = f.runtime.services.execution.listExecutions(task.id);
    expect(runs).toHaveLength(2);
    expect(runs[1]!.session?.opaqueRef).not.toBe(oldSession);
    expect(runs[1]!.session?.contextGeneration).toBeGreaterThan(runs[0]!.session!.contextGeneration);
    expect(await readFile(executed, 'utf8')).toBe('EXECUTED\n');
    expect(f.runtime.services.execution.listWork(task.id)).toHaveLength(1);
    expect(
      f.runtime.services.execution
        .inputReceipts(task.id)
        .some(
          (receipt) =>
            receipt.inputId === work.deliveryId &&
            receipt.assignmentId === runs[1]!.id &&
            receipt.stage === 'covered',
        ),
    ).toBe(true);
    // Recovery records actual result presentation without requiring a synthetic stop/withdrawal.
    // The new Session's input receipt remains bound to that new receiving Assignment.
    expect(f.runtime.services.execution.listWork(task.id)[0]!.resultWake?.stage).toBe('read');
    expect(f.runtime.services.execution.workResultReceipt(runs[1]!.id, work.id)?.stage).toBe('covered');
  } catch (error) {
    throw Error(String(error) + '\n' + f.diagnostic());
  } finally {
    await f.close();
  }
}, 65000);

function assertPhysicalPid(pid: number) {
  expect(Number.isInteger(pid) && pid > 0 && pid !== process.pid).toBe(true);
}
