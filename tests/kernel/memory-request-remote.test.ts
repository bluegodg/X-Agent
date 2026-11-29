import { it, expect } from 'vitest';
import { createServer } from 'node:http';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../../src/runtime/composition.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { runExecutionNode } from '../../src/runtime/node/runner.js';
import type { Task } from '../../src/kernel/tasks/index.js';

async function until<T>(read: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + 18000;
  while (Date.now() < end) {
    const value = await read();
    if (value !== undefined) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Remote memory decision did not settle');
}
it.each([false, true])(
  'round-trips a pending memory decision through HTTP/Node/Pi and continues after owner approval=%s',
  async (approved) => {
    let requests = 0;
    let memoryDispositionReachedModel = false;
    let closingToolCallId: string | undefined;
    let sentPrivateFact = false;
    const provider = createServer(async (req, res) => {
      let input = '';
      for await (const data of req) input += String(data);
      requests++;
      const messages = JSON.parse(input).messages as Array<{
        role: string;
        content: unknown;
        tool_call_id?: string;
      }>;
      sentPrivateFact ||= JSON.stringify(messages).includes('The language preference is Chinese.');
      if (requests === 3) {
        const content = JSON.stringify(
          [...messages].reverse().find((message) => message.role === 'tool')?.content,
        );
        memoryDispositionReachedModel = approved
          ? content.includes('Chinese')
          : content.includes('denied') && content.includes('deliveryId');
      }
      if (requests === 4 && messages.at(-1)?.role === 'tool')
        closingToolCallId = messages.at(-1)?.tool_call_id;
      const tool = requests <= 3;
      const reportText = approved
        ? 'Finished using the approved Chinese preference.'
        : 'Finished without using memory, as the owner requested.';
      const delta = tool
        ? {
            role: 'assistant',
            tool_calls: [
              {
                index: 0,
                id: `memory-${requests}`,
                type: 'function',
                function: {
                  name: requests === 3 ? 'mcp__x_agent__report' : 'mcp__x_agent__request_memory',
                  arguments: JSON.stringify(
                    requests === 3
                      ? { state: 'ready', text: reportText }
                      : { query: 'language preference', purpose: 'Prepare this response' },
                  ),
                },
              },
            ],
          }
        : {
            role: 'assistant',
            content: 'Reported.',
          };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ id: `memory-response-${requests}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
      );
      res.end(
        `data: ${JSON.stringify({ id: `memory-response-${requests}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 8, total_tokens: 16 } })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((r) => provider.listen(0, '127.0.0.1', r));
    const address = provider.address();
    if (!address || typeof address === 'string') throw Error('No provider address');
    const directory = await mkdtemp(join(tmpdir(), 'memory-remote-disposition-'));
    const runtime = await createRuntime(
      runtimeConfig({
        X_AGENT_ID: 'memory-remote',
        X_AGENT_OWNER_ID: 'owner',
        X_AGENT_TOKEN: 'memory-remote-owner-token',
        X_AGENT_NEXT_DATA_DIR: join(directory, 'host'),
        X_AGENT_ACTIVATION_DIR: join(directory, 'activation'),
        X_AGENT_READ_ROOT: join(directory, 'input'),
      }),
      {
        decision: { decide: async () => ({ action: 'new', reason: 'Only explicit test tasks' }) },
      },
    );
    const app = createRuntimeHttp(runtime.api, 'memory-remote-owner-token');
    await app.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    let runner: Promise<void> | undefined;
    try {
      await runtime.api.learn({ key: 'language-preference', text: 'The language preference is Chinese.' });
      runtime.api.registerNode({
        id: 'edge',
        token: 'memory-remote-node-token',
        roles: ['harness'],
        harnesses: ['pi'],
        resources: [],
      });
      runner = runExecutionNode({
        hostUrl: app.listeningOrigin,
        nodeId: 'edge',
        token: 'memory-remote-node-token',
        dataDir: join(directory, 'edge'),
        resources: {},
        artifactRoot: join(directory, 'output'),
        roles: ['harness'],
        modelProfiles: {
          default: {
            provider: 'deepseek',
            model: 'deepseek-flash',
            apiKey: 'local-provider-only',
            baseURL: `http://127.0.0.1:${address.port}/v1`,
          },
        },
        pollIntervalMs: 15,
        signal: controller.signal,
      });
      await until(async () => (runtime.services.execution.online('edge') ? true : undefined));
      const task = runtime.services.tasks.create({
        principal: runtime.api.owner,
        informationId: 'explicit-memory-context',
        threadId: 'memory-remote-thread',
        text: 'Ask for a language preference; if memory is declined, finish without using it.',
        nodeId: 'edge',
        authorization: {
          id: 'no-memory-task',
          revision: 1,
          actorId: 'owner',
          readScopes: [],
          writeScopes: [],
          allowedPeers: [],
          allowedAudience: [],
          allowMemory: false,
          allowRetention: false,
          allowExternal: false,
          allowedNodes: ['edge'],
        },
      });
      const question = await until(async () => {
        await runtime.api.tick();
        return runtime.services.tasks
          .decisions(task.id)
          .find((d) => d.kind === 'memory_authorization' && d.status === 'pending');
      });
      await until(async () => {
        await runtime.services.execution.poll();
        const run = runtime.services.execution.listExecutions(task.id)[0];
        return run?.report?.outcome === 'paused' ? true : undefined;
      });
      expect(requests).toBe(1);
      expect(runtime.services.tasks.get(task.id).status).toBe('waiting_decision');
      const awaitingApproval = runtime.services.tasks.assignments(task.id);
      expect(awaitingApproval).toHaveLength(1);
      expect(awaitingApproval[0]).toMatchObject({ state: 'active' });
      expect(awaitingApproval[0]!.readyReplyId).toBeUndefined();
      await runtime.api.decide(question.id, {
        approved,
        response: approved
          ? 'Use the approved preference for this task.'
          : 'Continue without this private context.',
      });
      const completed = await until<Task>(async () => {
        await runtime.api.tick();
        const current = runtime.services.tasks.get(task.id);
        return current.status === 'completed' ? current : undefined;
      });
      expect(completed.id).toBe(task.id);
      // Business delivery can finish before Pi reads the ready receipt and ends its native turn.
      await until(async () => {
        await runtime.services.execution.poll();
        return runtime.services.execution
          .listExecutions(task.id)
          .find(
            (execution) =>
              execution.id === completed.currentAssignmentId && execution.report?.outcome === 'result',
          );
      });
      expect(requests).toBe(4);
      expect(closingToolCallId).toBe('memory-3');
      expect(runtime.services.tasks.assignments(task.id).at(-1)).toMatchObject({
        id: completed.currentAssignmentId,
        state: 'closed',
        readyReplyId: completed.result!.replyId,
      });
      expect(completed.result?.text).toBe(
        approved
          ? 'Finished using the approved Chinese preference.'
          : 'Finished without using memory, as the owner requested.',
      );
      expect(memoryDispositionReachedModel).toBe(true);
      expect(sentPrivateFact).toBe(approved);
      expect(
        runtime.services.tasks.decisions(task.id).filter((d) => d.kind === 'memory_authorization'),
      ).toHaveLength(1);
      expect(runtime.services.tasks.decisions(task.id).some((d) => d.status === 'pending')).toBe(false);
      const attempts = runtime.services.memory.coordinator
        .deliveries()
        .filter((d) => d.taskId === task.id && d.query === 'language preference');
      expect(attempts).toHaveLength(2);
      expect(attempts[0]!.status).toBe('denied');
      expect(attempts[1]!.status).toBe(approved ? 'delivered' : 'denied');
    } finally {
      controller.abort();
      await runner?.catch(() => {});
      await app.close();
      await runtime.api.close();
      provider.closeAllConnections();
      await new Promise<void>((r) => provider.close(() => r()));
    }
  },
  30000,
);
