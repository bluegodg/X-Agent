import { expect, it } from 'vitest';
import type { Task } from '../../src/kernel/tasks/index.js';
import { createDshWorkerFixture } from '../helpers/dsh-worker-fixture.js';
import { answerDshModel, waitForDshEvidence } from '../helpers/dsh-provider-fixture.js';

it('keeps the actual native DSH turn running after a nonblocking material question and closes it through one ready report', async () => {
  let stage = 0;
  const f = await createDshWorkerFixture({
    respond: (request, response) => {
      if (!request.body.tools?.some((tool: any) => tool.name === 'mcp__x_agent__report'))
        return answerDshModel(request, response, 'Native material continuation fixture');
      stage++;
      if (stage === 1) {
        expect(request.body.tools.some((tool: any) => tool.name.endsWith('resolve_input_question'))).toBe(
          false,
        );
        return answerDshModel(request, response, {
          name: 'mcp__x_agent__report',
          arguments: {
            state: 'progress',
            question: 'Would you prefer another title? The authorized draft can proceed unchanged.',
          },
        });
      }
      if (stage === 2)
        return answerDshModel(request, response, {
          name: 'mcp__x_agent__report',
          arguments: {
            state: 'progress',
            text: 'Continued the authorized draft after asking the optional material question.',
          },
        });
      if (stage === 3)
        return answerDshModel(request, response, {
          name: 'mcp__x_agent__report',
          arguments: { state: 'ready', text: 'The authorized draft is ready with its existing title.' },
        });
      return answerDshModel(request, response, 'The draft is ready.');
    },
  });
  try {
    const task = (await f.owner('/v1/tasks', {
      sourceId: 'dsh-nonblocking-material',
      harness: 'dsh',
      agentProfileId: 'default',
      text: 'Ask about the optional title preference, continue the already authorized draft with the existing title, then report that draft.',
      criteria: [
        {
          id: 'draft',
          description: 'Deliver the authorized draft with its existing title.',
          kind: 'content',
          required: true,
        },
      ],
    })) as Task;
    await waitForDshEvidence(
      async () => {
        await f.tick();
        const current = f.runtime.services.tasks.get(task.id);
        if (['waiting_input', 'waiting_decision', 'failed', 'cancelled'].includes(current.status))
          throw Error(`Native DSH stopped before its ready report: ${current.status}`);
        return current.status === 'completed' ? current : undefined;
      },
      'nonblocking question, continued tools and ready report in one native DSH run',
      45_000,
    );
    expect(stage).toBeGreaterThanOrEqual(3);
    expect(f.runtime.services.execution.listExecutions(task.id)).toHaveLength(1);
    const question = f.runtime.services.tasks
      .decisions(task.id)
      .find((decision) => decision.kind === 'needs_input');
    expect(question).toMatchObject({
      status: 'resolved',
      workerIssue: { origin: 'worker_material', blocking: false },
    });
    expect(f.runtime.services.tasks.get(task.id).result?.text).toBe(
      'The authorized draft is ready with its existing title.',
    );
    expect(f.provider.failures).toEqual([]);
  } catch (error) {
    throw Error(String(error) + '\n' + f.diagnostic());
  } finally {
    await f.close();
  }
}, 75_000);
