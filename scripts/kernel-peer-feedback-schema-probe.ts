import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createRuntime } from '../src/runtime/composition.js';
import { runtimeConfig } from '../src/runtime/config.js';
import { createRuntimeHttp } from '../src/runtime/http.js';
import type { CommunicationMessage } from '../src/communication/index.js';

// Negative contract probe. A completed probe is not a claim that the product is correct.
// Uses actual loopback HTTP and durable COM/Flow, without models or the personal Host.
const root = resolve('.x-agent-next/verification/flow-matrix-20261115');
const started = Date.now();
const state = join(root, `peer-feedback-schema-state-${started}`);
await mkdir(state, { recursive: true });
const file = join(root, 'peer-feedback-schema.json');
const ownerToken = randomUUID(),
  peerToken = randomUUID();
const config = runtimeConfig({
  X_AGENT_ID: `peer-schema-${started}`,
  X_AGENT_OWNER_ID: `peer-schema-owner-${started}`,
  X_AGENT_TOKEN: ownerToken,
  X_AGENT_NEXT_DATA_DIR: join(state, 'kernel'),
  X_AGENT_ACTIVATION_DIR: join(state, 'activation'),
  X_AGENT_READ_ROOT: join(state, 'input'),
  X_AGENT_NEXT_ARTIFACT_ROOT: join(state, 'artifacts'),
  X_AGENT_PI_AGENT_DIR: join(state, 'pi-agent'),
  X_AGENT_DSH_ENABLED: 'false',
});
let modelCalls = 0;
const overrides = {
  decision: {
    decide: async (): Promise<never> => {
      modelCalls++;
      throw Error('A peer feedback contract probe must never call a model');
    },
  },
};
let runtime = await createRuntime(config, overrides);
let server = createRuntimeHttp(runtime.api, ownerToken);
await server.listen({ host: '127.0.0.1', port: 0 });
const evidence: Record<string, any> = {
  startedAt: new Date(started).toISOString(),
  probeCompleted: false,
  productContractSatisfied: false,
  negativeProbe: true,
  isolated: true,
  actualHttp: true,
  modelCalls: 0,
  personalHostUsed: false,
  stateDirectory: state,
  codeContracts: {
    http: { source: 'src/runtime/http.ts:62', regex: '^[A-Za-z0-9_.:-]{1,120}$' },
    flow: { source: 'src/runtime/flows/communication.ts:66', regex: '^[A-Z][A-Z0-9_]{0,99}$' },
  },
  cases: [],
};
const save = () => writeFile(file, JSON.stringify(evidence, null, 2));
await save();
const view = () => ({
  inbox: runtime.services.communication.listInbox().map((entry) => ({
    id: entry.id,
    messageId: entry.message.id,
    state: entry.state,
    attempts: entry.attempts,
    lastError: entry.lastError,
    nextAttemptAt: entry.nextAttemptAt,
    feedbackCode: entry.message.collaboration?.code,
  })),
  taskCount: runtime.services.tasks.list().length,
  informationCount: runtime.services.information.list().length,
  feedback: runtime.api.feedback(),
});
try {
  const peerRegistration = await fetch(server.listeningOrigin + '/v1/peers', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + ownerToken, 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'schema-peer', kind: 'agent', token: peerToken }),
  });
  assert.equal(peerRegistration.status, 200, 'Owner-authenticated actual HTTP Peer registration failed');
  const definitions = [
    { name: 'uppercase_control', code: 'NETWORK_TIMEOUT', expectedFlowAcceptance: true },
    { name: 'lowercase_dot', code: 'network.timeout', expectedFlowAcceptance: false },
    { name: 'uppercase_101_characters', code: 'A'.repeat(101), expectedFlowAcceptance: false },
  ];
  for (const definition of definitions) {
    const message: CommunicationMessage = {
      id: `feedback:${definition.name}:${started}`,
      senderPeerId: 'schema-peer',
      recipientPeerId: config.agentId,
      text: 'A peer runtime reported a network timeout for this isolated schema probe.',
      threadId: `schema-thread:${definition.name}`,
      location: { kind: 'direct', id: 'schema-peer-channel' },
      targetPeerIds: [config.agentId],
      audiencePeerIds: ['schema-peer', config.agentId],
      createdAt: new Date().toISOString(),
      collaboration: {
        type: 'feedback',
        incidentId: `schema-incident:${definition.name}`,
        code: definition.code,
        state: 'retrying',
        severity: 'warning',
        impact: 'The isolated peer operation is delayed.',
        next: 'This is a bounded schema probe; no task execution is requested.',
      },
    };
    const response = await fetch(server.listeningOrigin + '/v1/communication/inbox', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + peerToken, 'content-type': 'application/json' },
      body: JSON.stringify(message),
    });
    const body = await response.json();
    const result: Record<string, any> = {
      ...definition,
      messageId: message.id,
      codeLength: definition.code.length,
      httpStatus: response.status,
      response: body,
      afterHttpAcceptance: view(),
    };
    evidence.cases.push(result);
    assert([200, 202].includes(response.status), 'The HTTP boundary did not accept the advertised code');
    await runtime.api.tick();
    result.afterProcessing = view();
    const entry = runtime.services.communication.listInbox().find((item) => item.message.id === message.id)!;
    result.observedFlowAccepted = entry.state === 'processed';
    result.ownerPeerFeedbackCreated = (
      runtime.api.feedback() as { incidents: Array<{ informationId?: string }> }
    ).incidents.some((item) => item.informationId === message.id);
    await save();
  }
  const ownerResponse = await fetch(server.listeningOrigin + '/v1/feedback', {
    headers: { authorization: 'Bearer ' + ownerToken },
  });
  evidence.ownerFeedbackHttpBeforeRestart = {
    status: ownerResponse.status,
    body: await ownerResponse.json(),
  };
  evidence.beforeRestart = view();
  await server.close();
  await runtime.api.close();
  runtime = await createRuntime(config, overrides);
  server = createRuntimeHttp(runtime.api, ownerToken);
  await server.listen({ host: '127.0.0.1', port: 0 });
  evidence.immediatelyAfterRestart = view();
  // Real time advances past the first inbox retry; no database clocks or records are altered.
  await new Promise<void>((done) => setTimeout(done, 650));
  await runtime.api.tick();
  evidence.afterRestartRetry = view();
  const ownerAfter = await fetch(server.listeningOrigin + '/v1/feedback', {
    headers: { authorization: 'Bearer ' + ownerToken },
  });
  evidence.ownerFeedbackHttpAfterRestart = { status: ownerAfter.status, body: await ownerAfter.json() };
  evidence.modelCalls = modelCalls;
  const control = evidence.cases.find((item: any) => item.name === 'uppercase_control');
  assert(
    control.observedFlowAccepted && control.ownerPeerFeedbackCreated,
    'The valid-code control did not prove the normal path',
  );
  assert.equal(modelCalls, 0, 'Feedback unexpectedly reached a model');
  assert.equal(runtime.services.tasks.list().length, 0, 'Peer feedback unexpectedly created work');
  evidence.mismatches = evidence.cases
    .filter((item: any) => [200, 202].includes(item.httpStatus) && !item.observedFlowAccepted)
    .map((item: any) => ({
      name: item.name,
      messageId: item.messageId,
      code: item.code,
      durableAfterRestart: runtime.services.communication
        .listInbox()
        .find((entry) => entry.message.id === item.messageId),
    }));
  evidence.probeCompleted = true;
  evidence.productContractSatisfied = evidence.mismatches.length === 0;
  evidence.finding = evidence.productContractSatisfied
    ? 'No accepted-but-unprocessable feedback was observed.'
    : 'HTTP accepted feedback codes rejected by the Flow schema. They remain received/retrying after restart, without owner feedback for these messages; feedback recursion suppression prevents a replacement warning.';
  if (!evidence.productContractSatisfied) process.exitCode = 1;
} catch (error) {
  evidence.error = error instanceof Error ? error.stack : String(error);
  process.exitCode = 1;
} finally {
  await server.close();
  await runtime.api.close();
  evidence.finishedAt = new Date().toISOString();
  evidence.modelCalls = modelCalls;
  // Both credentials are random probe-local values; never serialize them into the evidence.
  const text = JSON.stringify(evidence, null, 2)
    .replaceAll(ownerToken, '[redacted]')
    .replaceAll(peerToken, '[redacted]');
  await writeFile(file, text);
  console.log(
    JSON.stringify(
      {
        probeCompleted: evidence.probeCompleted,
        productContractSatisfied: evidence.productContractSatisfied,
        mismatches: evidence.mismatches?.length,
        modelCalls,
        evidence: file,
        error: evidence.error,
      },
      null,
      2,
    ),
  );
}
