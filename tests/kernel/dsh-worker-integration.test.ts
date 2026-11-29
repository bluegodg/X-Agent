import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ServerResponse } from 'node:http';
import { expect, it } from 'vitest';
import type { Task } from '../../src/kernel/tasks/index.js';
import { createDshWorkerFixture } from '../helpers/dsh-worker-fixture.js';
import { expectWorkerStartRequest } from '../helpers/worker-start-request.js';
import {
  answerDshModel,
  waitForDshEvidence,
  type DshProviderRequest,
} from '../helpers/dsh-provider-fixture.js';

for (const remote of [false, true])
  it(`runs native DSH ${remote ? 'on an independent NodeRunner' : 'on the Host'} with real file tools, persistence and business delivery`, async () => {
    const marker = `DSH_SOURCE_${randomUUID()}`;
    const supplement = `DSH_SUPPLEMENT_${randomUUID()}`;
    let stage = 0;
    let readyIncludesSupplement = false;
    const submittedTexts: string[] = [];
    let first: { request: DshProviderRequest; response: ServerResponse } | undefined;
    let released = !remote;
    const f = await createDshWorkerFixture({
      remote,
      respond: (request, response) => {
        if (!request.body.tools?.some((tool: any) => tool.name === 'mcp__x_agent__report')) {
          answerDshModel(request, response, 'Native DSH file verification');
          return;
        }
        if (remote && !released && !first) {
          first = { request, response };
          return;
        }
        stage++;
        if (stage === 1)
          return answerDshModel(request, response, {
            name: 'read',
            arguments: { file_path: 'native-source.txt' },
          });
        if (stage === 2) {
          if (!JSON.stringify(request.body.messages).includes(marker))
            throw new Error('Native file result did not enter the real DSH model context');
          return answerDshModel(request, response, {
            name: 'write',
            arguments: { file_path: 'dsh-result.md', content: `# Native DSH result\n${marker}\n` },
          });
        }
        if (stage === 3)
          return answerDshModel(request, response, {
            name: 'mcp__x_agent__publish',
            arguments: { path: 'dsh-result.md' },
          });
        const readSupplement = remote && JSON.stringify(request.body.messages).includes(supplement);
        if (stage === 4 || (readSupplement && !readyIncludesSupplement)) {
          readyIncludesSupplement = readSupplement;
          const text = `Read the actual source and published dsh-result.md containing ${marker}.${readSupplement ? ` The native followup was ${supplement}.` : ''}`;
          submittedTexts.push(text);
          return answerDshModel(request, response, {
            name: 'mcp__x_agent__report',
            arguments: { state: 'ready', text },
          });
        }
        answerDshModel(request, response, `Native DSH execution finished using ${marker}.`);
      },
    });
    try {
      await writeFile(join(f.workspace, 'native-source.txt'), marker);
      const task = (await f.owner('/v1/tasks', {
        sourceId: `dsh-native-${remote}`,
        harness: 'dsh',
        agentProfileId: 'default',
        nodeId: f.nodeId,
        text: 'Use the native DSH read and write tools to read native-source.txt, create dsh-result.md, publish that actual file and report its result.',
        criteria: [
          {
            id: 'actual-artifact',
            description: 'Publish an actual native file containing the original source value',
            kind: 'artifact',
            required: true,
          },
        ],
      })) as Task;
      if (remote) {
        await waitForDshEvidence(async () => {
          await f.tick();
          return first;
        }, 'first remote native model request');
        await f.owner(`/v1/tasks/${task.id}/input`, {
          text: supplement,
          sourceId: 'dsh-supplement-stable-source',
        });
        await waitForDshEvidence(async () => {
          await f.tick();
          const input = f.runtime.services.tasks.inputs(task.id).find((input) => input.text === supplement);
          return input?.deliveryHistory?.length ? input : undefined;
        }, 'remote supplemental input delivery intent');
        released = true;
        stage++;
        answerDshModel(first!.request, first!.response, {
          name: 'read',
          arguments: { file_path: 'native-source.txt' },
        });
      }
      await waitForDshEvidence(
        async () => {
          await f.tick();
          const current = f.runtime.services.tasks.get(task.id);
          if (['failed', 'waiting_input', 'waiting_decision', 'cancelled'].includes(current.status))
            throw new Error('Native DSH Task stopped at ' + current.status);
          return current.status === 'completed' ? current : undefined;
        },
        'actual DSH artifact and durable delivery',
        55_000,
      );

      const executions = f.runtime.services.execution.listExecutions(task.id);
      expect(executions).toHaveLength(1);
      const original = executions[0]!;
      const final = executions.at(-1)!;
      expect(final?.placement.harness).toBe('dsh');
      expect(final?.session?.harness).toBe('dsh');
      expect(final?.spec.agentProfileId).toBe('default');
      expect(final?.spec.agentProfileRevision).toBe('dsh-fixture-1');
      expect(
        original.nativeEffects?.some((effect) => effect.toolName === 'read' && effect.state === 'result'),
      ).toBe(true);
      expect(
        original.nativeEffects?.some((effect) => effect.toolName === 'write' && effect.state === 'result'),
      ).toBe(true);
      const { deliveredResults } = f.runtime.api.task(task.id) as {
        deliveredResults: Array<{
          assignmentId: string;
          replyId: string;
          text: string;
          artifacts: Array<{ id: string; name: string }>;
        }>;
      };
      expect(deliveredResults.map((reply) => reply.text)).toEqual(submittedTexts);
      expect(deliveredResults.map((reply) => reply.assignmentId)).toEqual(submittedTexts.map(() => original.id));
      expect(new Set(deliveredResults.map((reply) => reply.replyId)).size).toBe(submittedTexts.length);
      const artifact = deliveredResults[0]!.artifacts.find((item) => item.name === 'dsh-result.md');
      expect(artifact).toBeDefined();
      expect(
        deliveredResults.flatMap((reply) => reply.artifacts.filter((item) => item.name === 'dsh-result.md')),
      ).toHaveLength(1);
      expect((await f.runtime.api.artifact(artifact!.id)).text).toBe(`# Native DSH result\n${marker}\n`);
      expect(f.runtime.services.tasks.get(task.id).completionSource).toBe('worker');
      expect((await f.runtime.api.artifact(artifact!.id)).text).toBe(await f.read('dsh-result.md'));
      expect(f.independentAssessments()).toEqual([]);
      const receipts = f.runtime.services.execution.inputReceipts(task.id);
      const firstRequest = f.provider.requests.find((request) =>
        request.body.tools?.some((tool: { name?: string }) => tool.name === 'mcp__x_agent__report'),
      )!;
      const workerPrompt = JSON.stringify(firstRequest.body.system ?? firstRequest.body.messages);
      expect(workerPrompt).toContain('For an interactive question, call ask_user_question');
      expect(workerPrompt).toContain('mcp__x_agent__get_resource');
      expect(workerPrompt).toContain('mcp__x_agent__publish');
      expectWorkerStartRequest(
        firstRequest.body.messages,
        task.id,
        f.runtime.services.tasks.inputs(task.id)[0]!,
      );
      expect(
        receipts.some(
          (receipt) => receipt.stage === 'covered' && receipt.nativeEntryId && receipt.coveredByEntryId,
        ),
      ).toBe(true);
      if (remote) {
        expect(final.session?.opaqueRef).toBe(original.session?.opaqueRef);
        const extra = f.runtime.services.tasks.inputs(task.id).find((input) => input.text === supplement)!;
        const extraReceipts = receipts.filter((receipt) => receipt.inputId === extra.id);
        // ExecutionService keeps the furthest native receipt for each input in an Assignment.
        expect(extraReceipts).toEqual([expect.objectContaining({
          assignmentId: original.id, stage: 'covered', nativeEntryId: expect.any(String),
          delivery: expect.objectContaining({ requestedTiming: 'followup' }),
        })]);
        expect(
          f.provider.requests.some((request) => JSON.stringify(request.body.messages).includes(supplement)),
        ).toBe(true);
      }
      expect(f.provider.failures).toEqual([]);
    } catch (error) {
      throw new Error(String(error) + '\n' + f.diagnostic());
    } finally {
      if (first && !released) first.response.destroy();
      await f.close();
    }
  }, 90_000);

it('pauses a native DSH session for missing input and resumes the same Task and Session after the owner replies', async () => {
  const answer = `OWNER_ANSWER_${randomUUID()}`;
  let asked = false,
    reported = false;
  const f = await createDshWorkerFixture({
    respond: (request, response) => {
      if (!request.body.tools?.some((tool: any) => tool.name === 'mcp__x_agent__report'))
        return answerDshModel(request, response, 'Native DSH question verification');
      if (!asked) {
        asked = true;
        return answerDshModel(request, response, {
          name: 'mcp__x_agent__report',
          arguments: { state: 'progress', question: 'Which source value should this task use?' },
        });
      }
      if (!JSON.stringify(request.body.messages).includes(answer))
        return answerDshModel(
          request,
          response,
          'Waiting for the durable owner reply input to enter this native Session.',
        );
      if (!reported) {
        reported = true;
        return answerDshModel(request, response, {
          name: 'mcp__x_agent__report',
          arguments: { state: 'ready', text: `Used the actual owner reply ${answer}.` },
        });
      }
      answerDshModel(request, response, `Native DSH continued the original Task using ${answer}.`);
    },
  });
  try {
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'dsh-native-question',
      harness: 'dsh',
      nodeId: 'host',
      text: 'Ask which source value to use, wait for the owner reply, then report the actual answer.',
      criteria: [
        {
          id: 'actual-owner-input',
          kind: 'content',
          required: true,
          description: 'Report the actual owner-provided source value',
        },
      ],
    })) as Task;
    const question = await waitForDshEvidence(async () => {
      await f.tick();
      return f.runtime.services.tasks
        .decisions(task.id)
        .find((question) => question.kind === 'needs_input' && question.status === 'pending');
    }, 'native DSH question reaches T');
    await waitForDshEvidence(async () => {
      await f.tick();
      return f.runtime.services.execution
        .listExecutions(task.id)
        .some((run) => run.report?.outcome === 'paused')
        ? true
        : undefined;
    }, 'native DSH pauses safely');
    const original = f.runtime.services.execution.listExecutions(task.id)[0]!;
    expect(f.runtime.services.tasks.get(task.id).status).toBe('waiting_input');
    expect(f.independentAssessments()).toEqual([]);
    await f.owner(`/v1/decisions/${question.id}`, { approved: true, response: answer });
    await waitForDshEvidence(
      async () => {
        await f.tick();
        return f.runtime.services.tasks.get(task.id).status === 'completed' ? true : undefined;
      },
      'native DSH resumes with owner reply',
      55_000,
    );

    const runs = f.runtime.services.execution.listExecutions(task.id);
    expect(runs.length).toBeGreaterThan(1);
    expect(runs.at(-1)?.session?.opaqueRef).toBe(original.session?.opaqueRef);
    expect(runs.at(-1)?.epoch).toBeGreaterThan(original.epoch);
    expect(f.runtime.services.tasks.get(task.id).id).toBe(task.id);
    const input = f.runtime.services.tasks.inputs(task.id).find((input) => input.text.includes(answer));
    expect(input).toBeDefined();
    expect(
      f.runtime.services.execution
        .inputReceipts(task.id)
        .some((receipt) => receipt.inputId === input!.id && receipt.stage === 'covered'),
    ).toBe(true);
  } catch (error) {
    throw new Error(String(error) + '\n' + f.diagnostic());
  } finally {
    await f.close();
  }
}, 90_000);
