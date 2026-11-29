import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { PiHarness } from '../../src/adapters/harness/pi.js';
import type { WorkerGateway } from '../../src/kernel/execution/contracts.js';
import { PiPersistentCoordinatorDriver } from '../../src/runtime/adapters/persistent-coordinator-model.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { nativeAnswer } from '../helpers/worker-lifecycle-fixture.js';

const busyWorker: WorkerGateway = {
  capabilities: () => ({
    persistentSession: true,
    liveInput: true,
    structuredIssues: true,
    memoryRequest: false,
    learningProposal: false,
    cooperativeStop: true,
    detachable: true,
  }),
  start: async ({ assignmentId }) => ({
    commandId: assignmentId,
    assignmentId,
    stage: 'confirmed',
    scope: 'local_assignment',
  }),
  observe: async (assignmentId) => ({
    assignmentId,
    state: 'running',
    observedAt: new Date().toISOString(),
    events: [],
  }),
  deliverInput: async (assignmentId, _placement, input) => ({
    commandId: input.id,
    assignmentId,
    stage: 'delivered',
    scope: 'local_assignment',
  }),
  requestStop: async (assignmentId) => ({
    commandId: assignmentId,
    assignmentId,
    stage: 'confirmed',
    scope: 'local_assignment',
  }),
  detach: async (assignmentId) => ({
    commandId: assignmentId,
    assignmentId,
    stage: 'confirmed',
    scope: 'local_tracking',
  }),
};

it('logs the provider requests and public replies of routing, active delivery and review, including a tool round and an HTTP failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-coordinator-model-log-'));
  const config = runtimeConfig({
    X_AGENT_ID: randomUUID(),
    X_AGENT_OWNER_ID: 'owner',
    X_AGENT_TOKEN: 'fixture-private-token',
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'workspace'),
  });
  await mkdir(config.readRoot);
  const wire: Array<{ messages: Array<Record<string, unknown>>; tools: unknown[] }> = [];
  const providerKey = 'local-model-log-test-key';
  const answers = [
    { name: 'find_tasks', args: { query: 'weekly' } },
    JSON.stringify({ action: 'new', complexity: 'ordinary', reason: 'Independent request' }),
    JSON.stringify({ timing: 'steer', reason: 'Change the current draft' }),
    JSON.stringify({ summary: 'No more action required', actions: [] }),
  ];
  const server = createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    wire.push(JSON.parse(raw));
    const answer = answers[wire.length - 1];
    if (answer !== undefined) return nativeAnswer(response, wire.length, answer);
    response.writeHead(400, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: 'Fixture rejected this review' } }));
  });
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing provider fixture address');
  const driver = new PiPersistentCoordinatorDriver(config, undefined, {
    harnessFactory: (options) =>
      new PiHarness({
        ...options,
        baseURL: `http://127.0.0.1:${address.port}/v1`,
        apiKey: providerKey,
      }),
  });
  const runtime = await createRuntime(config, { coordinatorDriver: driver, worker: () => busyWorker });
  async function settle() {
    for (let i = 0; i < 4; i++) {
      await runtime.api.tick();
      await runtime.services.operations.drain();
      await runtime.flows.coordinator!.drain();
    }
  }
  try {
    await runtime.api.receive({ sourceId: 'initial', text: 'Prepare a short weekly summary' });
    await settle();
    const [task] = runtime.services.tasks.list();
    expect(task?.id).toBeTruthy();
    const routingContent = wire[0].messages.at(-1)?.content;
    const routingText = Array.isArray(routingContent) ? routingContent.find(part => part.type === 'text')?.text : routingContent;
    expect(JSON.parse(String(routingText))).toMatchObject({
      currentOperation: 'routing', formatReminder: expect.stringContaining('complexity'),
    });
    await runtime.api.receive({ sourceId: 'additional', taskId: task!.id, text: 'Use the revised figures' });
    await settle();
    runtime.api.review(task!.id);
    await settle();
    runtime.api.review(task!.id);
    await settle();

    const directory = join(config.dataDir, 'coordinator-native', 'model-calls');
    const files = (await readdir(directory)).filter((name) => name.endsWith('.jsonl')).sort();
    const raw = (await Promise.all(files.map((file) => readFile(join(directory, file), 'utf8')))).join('');
    expect(raw).not.toContain(providerKey);
    const records = raw
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    const sent = records.filter((entry) => entry.type === 'request');
    expect(sent).toHaveLength(wire.length);
    expect(sent.slice(0, 5).map((entry) => entry.operation)).toEqual([
      'routing',
      'routing',
      'delivery',
      'review',
      'review',
    ]);
    const publicMessages = wire.map((body) =>
      body.messages.map(({ reasoning_content: _privateReasoning, ...message }) => message),
    );
    expect(sent.map((entry) => entry.payload.messages)).toEqual(publicMessages);
    expect(sent.map((entry) => entry.payload.tools)).toEqual(wire.map((body) => body.tools));
    expect(sent.every((entry) => entry.transport === 'http')).toBe(true);
    expect(new Set(sent.map((entry) => entry.sessionId)).size).toBe(1);
    expect(sent[0].turnId).toBe(sent[1].turnId);
    expect(sent[0].generationId).not.toBe(sent[1].generationId);
    for (const [index, entry] of sent.entries()) {
      const events = records.filter(
        (row) => row.generationId === entry.generationId && row.attempt === entry.attempt,
      );
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'response', status: index < 4 ? 200 : 400 }),
      );
      if (index < 4) {
        const content = events.find((row) => row.type === 'completion')?.content;
        expect(content).toContainEqual(
          expect.objectContaining(
            index === 0 ? { type: 'toolCall', name: 'find_tasks' } : { type: 'text', text: answers[index] },
          ),
        );
      } else {
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'completion',
            stopReason: 'error',
            error: expect.stringContaining('Fixture rejected this review'),
          }),
        );
      }
    }
  } finally {
    await runtime.api.close();
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 30_000);
