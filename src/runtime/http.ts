import Fastify, { type FastifyRequest } from 'fastify';
import { createReadStream } from 'node:fs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { OwnerLogin } from './owner-access.js';
import { workerSessionSnapshot } from './contracts/worker-session-status.js';
import { registerOwnerAccess } from './owner-http.js';
import { agendaGoalSchema, agendaFeedbackSchema } from './contracts/work-agenda.js';
import { taskCriteria } from './contracts/task-criteria.js';
import { z } from 'zod';
import { modelSettingsUpdate, workerModelTarget } from './model-settings.js';
import { DecisionConflictError } from '../kernel/tasks/index.js';
import { AgendaConflictError } from '../kernel/coordinator/agenda.js';
import { MAX_ARTIFACT_BYTES, MAX_REPORT_ARTIFACTS } from '../kernel/execution/contracts.js';
import type { RuntimeApi } from './api-contract.js';
import { readWorkbenchAsset, workbenchBrandImages, workbenchHtml } from './workbench/assets.js';
import { peerFeedbackContent, peerFeedbackPayload } from './contracts/peer-feedback.js';
import { workerHarnesses, workerCatalogEntrySchema, workerPresetInputSchema } from './worker-catalog.js';
import { registerOwnerWorkspaceRoutes } from './workspace-http.js';
import { registerWorkspaceNodeRoutes } from './workspace-node-http.js';
import { registerWorkspaceSyncRoutes } from './workspace-sync-http.js';
import { workspaceObservationFields } from './adapters/execution/workspace-observation-schema.js';
import { attachNodeControlSocket, type NodeControlApi, type OtherSocketUpgrade } from './node-control-socket.js';
import type { OneBotDirectAdapter } from './adapters/communication/onebot.js';
import type { QqBotAdapter } from './adapters/communication/qqbot.js';
import type { Server } from 'node:http';

const id = z.string().min(1).max(500);
const text = z.string().trim().min(1).max(200_000);
const ids = z.array(id).max(100);
const iso = z.string().datetime({ offset: true });
const object = z.record(z.string(), z.unknown());
const params = z.object({ id });
const policyEffect = z.enum(['allow', 'ask', 'deny']);
const feishuContactAccount = z.object({
  provider: z.literal('feishu'), accountId: z.string().max(128).regex(/^cli_[a-zA-Z0-9_-]+$/),
  contactId: z.string().max(128).regex(/^ou_[a-zA-Z0-9_-]+$/),
}).strict();
const qqBotContactAccount = z.object({
  provider: z.literal('qqbot'), accountId: z.string().regex(/^[1-9]\d{0,19}$/),
  contactId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
}).strict();
const imOwnerAccount = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('onebot'), accountId: z.string().regex(/^[1-9]\d{0,19}$/),
    contactId: z.string().regex(/^[1-9]\d{0,19}$/),
  }).strict(),
  feishuContactAccount, qqBotContactAccount,
]);
const scope = z
  .object({
    readScopes: ids.optional(),
    writeScopes: ids.optional(),
    allowedPeers: ids.optional(),
    allowedAudience: ids.optional(),
    allowMemory: z.boolean().optional(),
    allowExternal: z.boolean().optional(),
    allowRetention: z.boolean().optional(),
    allowedNodes: ids.optional(),
    nativeAgent: z
      .object({
        harness: id.optional(),
        profileId: id,
        revision: id.optional(),
        trust: z.literal('trusted-native'),
      })
      .strict()
      .optional(),
  })
  .strict();
const workCollaboration = z
  .object({
    type: z.enum(['request', 'accepted', 'rejected', 'progress', 'result', 'input', 'cancel', 'cancelled']),
    id,
    goal: text.optional(),
    result: text.optional(),
    input: text.optional(),
    questionId: id.optional(),
    issue: z
      .object({ id, kind: z.enum(['needs_input', 'needs_decision', 'scope_change']), question: text })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.type === 'result' && !value.result) || (value.type === 'input' && !value.input))
      context.addIssue({ code: 'custom', message: 'Missing collaboration content' });
  });
const collaboration = z.union([workCollaboration, peerFeedbackPayload]);
const message = z
  .object({
    id,
    senderPeerId: id,
    recipientPeerId: id,
    text,
    threadId: id,
    location: z.object({ kind: z.enum(['direct', 'group']), id, topicId: id.optional() }).strict(),
    targetPeerIds: ids,
    audiencePeerIds: ids,
    createdAt: iso,
    replyTo: id.optional(),
    correlationId: id.optional(),
    collaboration: collaboration.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.collaboration?.type !== 'feedback') return;
    const result = peerFeedbackContent.safeParse(value);
    if (!result.success)
      for (const issue of result.error.issues)
        context.addIssue({ code: 'custom', path: issue.path, message: issue.message });
  });
const session = z
  .object({
    kind: z.enum(['native', 'external']),
    harness: id,
    nodeId: id,
    opaqueRef: id,
    contextGeneration: z.number().int().nonnegative(),
  })
  .strict();
const artifact = z
  .object({
    id,
    taskId: id,
    assignmentId: id,
    name: id,
    mediaType: id,
    text: z.string().max(1_000_000).optional(),
    locator: z.string().max(4000).optional(),
    contentHash: id.optional(),
    bytes: z.number().int().nonnegative().optional(),
  })
  .strict();
const issue = z
  .object({
    id,
    kind: z.enum(['needs_input', 'needs_decision', 'scope_change']),
    question: text,
    recipientId: id.optional(),
    requestedScope: ids.optional(),
    sourceRefs: ids,
    origin: z.enum(['worker_material', 'native_ui']).optional(),
    blocking: z.boolean().optional(),
    afterInputId: id.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.blocking === false && (value.kind !== 'needs_input' || value.origin !== 'worker_material'))
      context.addIssue({
        code: 'custom',
        path: ['blocking'],
        message: 'Only ordinary Worker material questions may be nonblocking',
      });
  });
const nativeEffect = z
  .object({
    toolCallId: id,
    toolName: id,
    state: z.enum(['started', 'result', 'unknown']),
    effect: z.enum(['read', 'local', 'process', 'external', 'opaque']),
    startedAt: iso,
    finishedAt: iso.optional(),
  })
  .strict();
const agentProfiles = z.array(z.object({ harness: id.optional(), id, revision: id, workspaceKey: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict()).max(64);
const harnessCapability = z
  .object({
    persistentSession: z.boolean(),
    liveInput: z.boolean(),
    structuredIssues: z.boolean(),
    memoryRequest: z.boolean(),
    learningProposal: z.boolean(),
    cooperativeStop: z.boolean(),
    detachable: z.boolean(),
    inputConsumption: z.boolean().optional(),
    inputHandback: z.boolean().optional(),
    inputQuestionResolution: z.boolean().optional(),
    inputSteer: z.boolean().optional(),
    inputFollowup: z.boolean().optional(),
    passiveContext: z.boolean().optional(),
    referenceWake: z.boolean().optional(),
    backgroundWork: z.boolean().optional(),
    subagents: z.boolean().optional(),
  })
  .strict();
const harnessCapabilities = z.record(id, harnessCapability);
const inputDeliveryIntent = z
  .object({
    timing: z.enum(['steer', 'followup', 'passive']),
    wake: z.boolean(),
    reason: text,
    source: z.enum(['rule', 'router', 'system']).optional(),
  })
  .strict();
const inputDeliveryFact = z
  .object({
    requestedTiming: z.enum(['steer', 'followup', 'passive']),
    appliedTiming: z.enum(['steer', 'followup', 'passive', 'start']),
    busy: z.boolean(),
    wake: z.boolean(),
    deferredToNextAssignment: z.boolean().optional(),
  })
  .strict();
const inputConsumption = z
  .object({
    id,
    inputId: id,
    taskId: id,
    assignmentId: id,
    epoch: z.number().int().positive(),
    stage: z.enum(['queued', 'read', 'covered']),
    nativeMessageId: id.optional(),
    nativeEntryId: id.optional(),
    coveredByEntryId: id.optional(),
    session: session.optional(),
    at: iso,
    evidence: z.enum(['native_history', 'turn_end']).optional(),
    delivery: inputDeliveryFact.optional(),
  })
  .strict();
const managedWork = z
  .object({
    id,
    taskId: id,
    assignmentId: id,
    epoch: z.number().int().positive(),
    workerId: id.optional(),
    session: session.optional(),
    kind: z.enum(['job', 'subagent']),
    state: z.enum(['active', 'stopping', 'completed', 'failed', 'stopped', 'unknown']),
    attachment: z.enum(['attached', 'handed_off']).optional(),
    ownerId: id.optional(),
    parentId: id.optional(),
    ref: z.string().max(4000).optional(),
    label: z.string().max(4000).optional(),
    deliveryId: id.optional(),
    updatedAt: iso,
    settledAt: iso.optional(),
    result: z
      .object({ text: z.string().max(200_000).optional(), error: z.string().max(200_000).optional() })
      .strict()
      .optional(),
    resultWake: z
      .object({
        stage: z.enum(['pending', 'queued', 'read', 'withdrawn']),
        inputId: id.optional(),
        nativeMessageId: id.optional(),
        generation: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const workControl = z
  .object({
    workId: id,
    action: z.enum(['stop', 'input', 'handoff', 'reattach', 'reconcile']),
    requestId: id.optional(),
    input: z.object({ id, text }).strict().optional(),
    disposition: z.enum(['completed', 'not_executed']).optional(),
    summary: text.optional(),
  })
  .strict();
const nativeCall = z
  .object({
    toolCallId: id,
    toolName: id,
    input: object,
    parentToolCallId: id.optional(),
    effect: z.enum(['read', 'local', 'process', 'external', 'opaque']).optional(),
    recipientIds: ids.optional(),
  })
  .strict();
const nativeUi = z
  .object({
    id,
    kind: z.enum(['confirm', 'input', 'select', 'editor']),
    permission: z.object({ tool: id, input: z.record(z.string(), z.unknown()) }).strict().optional(),
    title: text,
    message: text.optional(),
    options: z.array(text).max(100).optional(),
    placeholder: z.string().max(4000).optional(),
    prefill: z.string().max(200_000).optional(),
  })
  .strict();
const report = z
  .object({
    replyId: id.optional(),
    readyReported: z.literal(true).optional(),
    progressOnly: z.boolean().optional(),
    unsubmittedText: z.string().max(200_000).optional(),
    assignmentId: id,
    epoch: z.number().int().nonnegative(),
    outcome: z.enum(['result', 'paused', 'failed', 'stopped', 'interrupted']),
    handledInputIds: z.array(id).max(5000).optional(),
    text: z.string().max(200_000),
    artifacts: z.array(artifact).max(MAX_REPORT_ARTIFACTS),
    sources: z
      .array(
        z
          .object({
            id,
            resource: z.string().min(1).max(4000),
            nodeId: id,
            text: z.string().max(1_000_000),
            contentHash: z.string().regex(/^[a-fA-F0-9]{64}$/),
          })
          .strict(),
      )
      .max(16)
      .optional(),
    issue: issue.optional(),
    session: session.optional(),
    usage: z
      .object({
        input: z.number().nonnegative(),
        output: z.number().nonnegative(),
        totalTokens: z.number().nonnegative(),
        modelResponses: z.number().int().nonnegative().optional(),
        estimatedCost: z.number().nonnegative().optional(),
      })
      .strict()
      .optional(),
    error: text.optional(),
    nativeEffects: z.array(nativeEffect).max(5000).optional(),
    inputs: z.array(inputConsumption).max(5000).optional(),
    work: z.array(managedWork).max(2000).optional(),
  })
  .strict();
const event = z
  .object({
    id,
    assignmentId: id,
    epoch: z.number().int().nonnegative(),
    at: iso,
    type: z.enum([
      'started',
      'progress',
      'input_received',
      'native_dialog',
      'needs_input',
      'needs_decision',
      'scope_change',
      'reply',
      'result',
      'stopped',
      'error',
    ]),
    text: z.string().max(200_000).optional(),
    issue: issue.optional(),
    report: report.optional(),
    inputId: id.optional(),
    nativeDialog: z.object({ requestId: id, state: z.enum(['returned', 'closed']) }).strict().optional(),
    runtimeNotice: z
      .object({ code: z.literal('NATIVE_REPORT_PENDING'), state: z.enum(['retrying', 'resolved']) })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.type === 'reply' &&
      (!value.report?.replyId ||
        value.report.outcome !== 'result' ||
        value.report.progressOnly ||
        value.report.assignmentId !== value.assignmentId ||
        value.report.epoch !== value.epoch)
    )
      context.addIssue({
        code: 'custom',
        path: ['report'],
        message: 'A reply event requires a sealed answer bound to this execution',
      });
  });
const codexPermissions = z.object({
  sandbox: z.string().max(128).optional(),
  approvalPolicy: z.string().max(1024).optional(),
  approvalsReviewer: z.string().max(128).optional(),
}).strict().optional();
const observation = z
  .object({
    ...workspaceObservationFields,
    sessionStatus: workerSessionSnapshot.optional(),
    assignmentId: id,
    state: z.enum(['starting', 'running', 'paused', 'result', 'failed', 'stopped', 'interrupted', 'unknown']),
    session: session.optional(),
    events: z.array(event).max(1000),
    activity: z.array(z.object({
      sequence: z.number().int().positive(), at: iso,
      type: z.enum(['started','text','reply','tool_start','tool_end','settled','status','error']),
      text: z.string().max(1024).optional(), toolName: z.string().max(128).optional(),
      codexPermissions,
    }).strict()).max(48).optional(),
    report: report.optional(),
    observedAt: iso,
    nativeEffects: z.array(nativeEffect).max(5000).optional(),
    inputs: z.array(inputConsumption).max(5000).optional(),
    work: z.array(managedWork).max(2000).optional(),
  })
  .strict();
const receipt = z
  .object({
    commandId: id,
    assignmentId: id,
    stage: z.enum(['accepted', 'delivered', 'confirmed', 'unsupported']),
    scope: z.enum(['local_tracking', 'local_assignment', 'remote_assignment']),
    state: id.optional(),
    detail: text.optional(),
    result: z.unknown().optional(),
    error: text.optional(),
    effectState: z.enum(['succeeded', 'failed', 'uncertain']).optional(),
    delivery: inputDeliveryFact.optional(),
    session: session.optional(),
  })
  .strict();
const nodeEvents = z
  .object({
    observations: z.array(observation).max(100).optional(),
    receipts: z.array(receipt).max(100).optional(),
  })
  .strict();
const nodeHeartbeat = nodeEvents.extend({
  bootId: id,
  workerCatalog: z.array(workerCatalogEntrySchema).max(4).refine(
    (entries) => new Set(entries.map((entry) => entry.harness)).size === entries.length,
  ).optional(),
  catalogRefreshId: id.optional(),
  roles: z.array(z.enum(['tools', 'harness'])).max(2).optional(),
  resources: ids.optional(),
  harnesses: ids.optional(),
  agentProfiles: agentProfiles.optional(),
  harnessCapabilities: harnessCapabilities.optional(),
});
const controlFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('heartbeat'), id, body: nodeHeartbeat, workspace: z.boolean() }).strict(),
  z.object({ type: z.literal('events'), id, body: nodeEvents }).strict(),
]);
export function attachRuntimeNodeControl(server: Server, api: NodeControlApi, otherUpgrade?: OtherSocketUpgrade) {
  return attachNodeControlSocket(server, api, input => controlFrame.parse(input), otherUpgrade);
}
const transcriptUpload = z.object({
  items: z.array(z.object({
    assignmentId: id,
    activity: z.object({
      sequence: z.number().int().positive(),
      at: iso,
      type: z.enum(['started', 'input', 'text', 'reply', 'tool_start', 'tool_end', 'settled', 'status', 'error']),
      text: z.string().max(200_000).optional(),
      toolName: z.string().max(128).optional(),
      nativeMessageId: id.optional(),
      toolCallId: id.optional(),
      phase: z.enum(['commentary', 'final_answer']).optional(),
      codexPermissions,
      isError: z.boolean().optional(),
    }).strict(),
  }).strict()).min(1).max(100),
}).strict();
const bridgeBase = { requestId: id, assignmentId: id, epoch: z.number().int().nonnegative() };
const bridge = z.discriminatedUnion('kind', [
  z.object({ ...bridgeBase, kind: z.literal('session_recovery'), input: z.object({}).strict() }).strict(),
  z
    .object({ ...bridgeBase, kind: z.literal('work'), input: z.object({ work: managedWork }).strict() })
    .strict(),
  z
    .object({
      ...bridgeBase,
      kind: z.literal('native_before'),
      input: z.object({ call: nativeCall }).strict(),
    })
    .strict(),
  z
    .object({
      ...bridgeBase,
      kind: z.literal('native_after'),
      input: z
        .object({
          call: nativeCall,
          result: z
            .object({ isError: z.boolean().optional(), error: z.string().max(200_000).optional() })
            .strict(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({ ...bridgeBase, kind: z.literal('native_ui'), input: z.object({ request: nativeUi }).strict() })
    .strict(),
  z.object({ ...bridgeBase, kind: z.literal('active'), input: z.object({}).strict() }).strict(),
  z.object({ ...bridgeBase, kind: z.literal('model_boundary'), input: z.object({}).strict() }).strict(),
  z
    .object({
      ...bridgeBase,
      kind: z.literal('handback'),
      input: z
        .object({
          inputId: id,
          routeRevision: z.number().int().positive(),
          reason: text,
          remainderText: text.optional(),
        })
        .strict(),
    })
    .strict(),
  z.object({ ...bridgeBase, kind: z.literal('artifact_read'), input: z.object({ id }).strict() }).strict(),
  z
    .object({
      ...bridgeBase,
      kind: z.literal('memory'),
      input: z.object({ query: text, purpose: text, executionRecipientId: id.optional() }).strict(),
    })
    .strict(),
  z
    .object({
      ...bridgeBase,
      kind: z.literal('learning'),
      input: z.object({ text, sourceRefs: ids, subjectId: id.optional() }).strict(),
    })
    .strict(),
  z
    .object({
      ...bridgeBase,
      kind: z.literal('delegate'),
      input: z.object({ peerId: id, goal: text, sourceRefs: ids, required: z.boolean() }).strict(),
    })
    .strict(),
  z
    .object({ ...bridgeBase, kind: z.literal('tool'), input: z.object({ name: id, args: object }).strict() })
    .strict(),
  z
    .object({
      ...bridgeBase,
      kind: z.literal('artifact'),
      input: artifact.extend({ text: z.string().max(1_000_000) }),
    })
    .strict(),
]);

function bearer(request: FastifyRequest): string | undefined {
  const authorization = request.headers.authorization;
  return typeof authorization === 'string' && /^Bearer [^\s]+$/.test(authorization)
    ? authorization.slice(7)
    : undefined;
}
function failure(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}
/** Transport boundary only: authentication, wire validation and public application calls. */
export function createRuntimeHttp(api: RuntimeApi, token: string, login = new OwnerLogin(token),
  onebot?: Pick<OneBotDirectAdapter, 'handleUpgrade' | 'close'>, qqbot?: Pick<QqBotAdapter, 'registerWebhook'>) {
  if (token.length < 16) throw new Error('Owner token must contain at least 16 characters');
  const server = Fastify({ logger: false, bodyLimit: 5_000_000 });
  qqbot?.registerWebhook(server);
  const closeControl = attachRuntimeNodeControl(server.server, api, (request, socket, head) => {
    if (request.url !== '/v1/im/onebot/ws' || !onebot) return false;
    onebot.handleUpgrade(request, socket, head);
    return true;
  });
  server.addHook('preClose', async () => { closeControl(); onebot?.close(); });
  const owner = registerOwnerAccess(server, login, bearer);
  const node = async (request: FastifyRequest) => {
    const nodeId = params.parse(request.params).id;
    const provided = bearer(request);
    if (!provided || !api.authenticateNode(nodeId, provided))
      throw failure('Node authentication required', 401);
  };
  server.setErrorHandler((error, _request, reply) => {
    if (error instanceof DecisionConflictError || error instanceof AgendaConflictError)
      return reply.code(409).send({ error: error.message });
    if (error instanceof z.ZodError)
      return reply
        .code(400)
        .send({ error: 'Invalid request', fields: error.issues.map((issue) => issue.path.join('.')) });
    const candidate = error as Error & { statusCode?: number; code?: string; workspaceWriteSettled?: boolean };
    if (candidate.workspaceWriteSettled) reply.header('x-workspace-write-settled', 'true');
    const workspaceMessages: Record<string,string> = {
      WORKSPACE_NODE_OFFLINE:'工作区所在设备当前离线。重新上线后可取回原文件。',
      WORKSPACE_NODE_TIMEOUT:'设备未及时返回文件，请稍后再试。',
      WORKSPACE_WRITE_UNCONFIRMED:'尚未确认这次写入，请使用原操作编号核对结果。',
    };
    if (candidate.code && Object.hasOwn(workspaceMessages,candidate.code))
      return reply.code(candidate.statusCode ?? 503).send({code:candidate.code,error:workspaceMessages[candidate.code]});
    if (
      candidate.code &&
      [
        'MODEL_CONTEXT_STALE',
        'MODEL_BOUNDARY_UNAVAILABLE',
        'MEMORY_AUTHORIZATION_REQUIRED',
        'NATIVE_INTERACTION_REQUIRED',
      ].includes(candidate.code)
    ) {
      const detail = candidate as Error & {
        code: string;
        decisionId?: string;
        deliveryId?: string;
        taskId?: string;
        assignmentId?: string;
        question?: string;
        disposition?: string;
        interactionKind?: string;
      };
      return reply.code(409).send({
        error: 'The execution context requires Router coordination',
        code: detail.code,
        ...(typeof detail.decisionId === 'string' ? { decisionId: detail.decisionId.slice(0, 500) } : {}),
        ...(typeof detail.deliveryId === 'string' ? { deliveryId: detail.deliveryId.slice(0, 500) } : {}),
        ...(typeof detail.taskId === 'string' ? { taskId: detail.taskId.slice(0, 500) } : {}),
        ...(typeof detail.assignmentId === 'string'
          ? { assignmentId: detail.assignmentId.slice(0, 500) }
          : {}),
        ...(typeof detail.question === 'string' ? { question: detail.question.slice(0, 4000) } : {}),
        ...(['profile', 'ui', 'recipient', 'disclosure'].includes(detail.interactionKind ?? '')
          ? { interactionKind: detail.interactionKind }
          : {}),
        ...(['pending', 'rejected'].includes(detail.disposition ?? '')
          ? { disposition: detail.disposition }
          : {}),
      });
    }
    const status =
      candidate.statusCode ??
      (/not found/i.test(candidate.message)
        ? 404
        : /not authorized|verified owner|not permitted/i.test(candidate.message)
          ? 403
          : /invalid|empty|required|cannot|conflict|already|resolve .*first/i.test(candidate.message)
            ? 400
            : 500);
    return reply
      .code(status)
      .send({ error: status >= 500 ? 'Request could not be completed' : candidate.message });
  });
  server.addHook('onSend', async (_request, reply) => {
    reply
      .header('x-content-type-options', 'nosniff')
      .header('referrer-policy', 'no-referrer')
      .header('cache-control', 'no-store');
  });
  server.get('/health', async () => api.health());
  registerOwnerWorkspaceRoutes(server, api.workspaces, owner);
  registerWorkspaceNodeRoutes(server, api.workspaceNodes, node);
  registerWorkspaceSyncRoutes(server,api.workspaceSync,id=>{
    const location=api.workspaces.list().find(workspace=>workspace.id===id);
    if(!location) throw failure('未登记此工作区',404);
    return location;
  },owner,node);
  server.get('/', async (_request, reply) =>
    reply
      .header(
        'content-security-policy',
        "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
      )
      .type('text/html; charset=utf-8')
      .send(workbenchHtml),
  );
  server.get('/app.js', async (_request, reply) =>
    reply.type('application/javascript; charset=utf-8').send(await readWorkbenchAsset('app.js')),
  );
  server.get('/app.css', async (_request, reply) =>
    reply.type('text/css; charset=utf-8').send(await readWorkbenchAsset('app.css')),
  );
  for (const image of workbenchBrandImages) {
    const contentType = image.endsWith('.gif') ? 'image/gif' : 'image/png';
    server.get(`/assets/${image}`, async (_request, reply) => reply.type(contentType).send(await readWorkbenchAsset(image)));
  }
  const transcriptFont = createRequire(import.meta.url).resolve('@fontsource-variable/inter/files/inter-latin-wght-normal.woff2');
  server.get('/assets/inter-latin-wght-normal.woff2', async (_request, reply) =>
    reply.type('font/woff2').header('cache-control', 'public, max-age=86400').send(createReadStream(transcriptFont)));
  const noViewParameters = z.object({}).strict();
  server.get('/v1/snapshot', { preHandler: owner }, async (request) => {
    noViewParameters.parse(request.query);
    return api.snapshot();
  });
  server.get('/v1/feedback', { preHandler: owner }, async () => api.feedback());
  server.post('/v1/feedback/:id/read', { preHandler: owner }, async (request) =>
    api.acknowledgeFeedback(params.parse(request.params).id),
  );
  server.get('/v1/coordinator', { preHandler: owner }, async () => api.coordinator());
  server.get('/v1/agenda', { preHandler: owner }, async request => {
    const query = z.object({ offset:z.coerce.number().int().nonnegative().default(0), limit:z.coerce.number().int().min(1).max(100).default(30) }).parse(request.query);
    return api.agenda.view(query.offset,query.limit);
  });
  server.get('/v1/agenda/tasks/:id', { preHandler:owner }, async request => api.agenda.facts(params.parse(request.params).id));
  server.post('/v1/agenda/notices/:id/read', { preHandler:owner }, async request => api.agenda.markRead(params.parse(request.params).id));
  server.post('/v1/agenda/settings', { preHandler:owner }, async request => {
    const settings = z.object({ enabled:z.boolean(), intervalMinutes:z.number().int().min(15).max(10080) }).strict().parse(request.body);
    return api.agenda.configure(settings.enabled,settings.intervalMinutes);
  });
  server.post('/v1/agenda/goals/:id', { preHandler:owner }, async request => {
    const { revision, ...input } = agendaGoalSchema.parse(request.body);
    return api.agenda.putGoal(params.parse(request.params).id,input,revision);
  });
  server.post('/v1/agenda/goals/:id/feedback', { preHandler:owner }, async request => {
    const {revision,...feedback} = agendaFeedbackSchema.parse(request.body);
    return api.agenda.respond(params.parse(request.params).id,revision,feedback);
  });
  server.get('/v1/owner/im-accounts', { preHandler: owner }, async () => api.imOwnerAccounts.ownerAccounts());
  server.post('/v1/owner/im-accounts', { preHandler: owner }, async (request) =>
    api.imOwnerAccounts.bindOwnerAccount(imOwnerAccount.parse(request.body)));
  server.delete('/v1/owner/im-accounts/:provider/:accountId/:contactId', { preHandler: owner }, async (request) =>
    api.imOwnerAccounts.unbindOwnerAccount(imOwnerAccount.parse(request.params)));
  server.get('/v1/owner/task-intake', { preHandler: owner }, async () => api.taskIntakeSettings());
  server.get('/v1/owner/models', { preHandler: owner }, async (_request, reply) =>
    reply.header('Cache-Control', 'no-store').send(await api.hostModels.view()));
  server.get('/v1/owner/models/status', { preHandler: owner }, async () => ({ needsSetup: await api.hostModels.needsSetup() }));
  server.put('/v1/owner/models', { preHandler: owner, bodyLimit: 12_288 }, async request => {
    api.hostModels.save(modelSettingsUpdate.parse(request.body));
    return { ok: true };
  });
  server.put('/v1/owner/devices/:nodeId/models/:harness', { preHandler: owner, bodyLimit: 12_288 }, async request => {
    api.hostModels.save(modelSettingsUpdate.parse(request.body), workerModelTarget.parse(request.params));
    return { ok: true };
  });
  server.get('/v1/nodes/:id/model-settings/:harness', { preHandler: node }, async (request, reply) => {
    const { id: nodeId, harness } = z.object({ id, harness: workerModelTarget.shape.harness }).parse(request.params);
    const model = api.hostModels.worker({nodeId, harness});
    if (model?.apiKey && request.headers['x-agent-model-key'] !== 'accept')
      throw failure('请通过 HTTPS 连接执行设备以使用为它设置的密钥。', 400);
    return reply.header('cache-control', 'no-store').send({ model: model ?? null });
  });
  server.put('/v1/owner/task-intake', { preHandler: owner }, async (request) =>
    api.setTaskIntakeSettings(z.object({ contact: policyEffect, noncontact: policyEffect }).strict().parse(request.body)));
  server.get('/v1/owner/trusted-contacts', { preHandler: owner }, async () => api.imOwnerAccounts.taskContacts());
  server.put('/v1/owner/trusted-contacts/:provider/:accountId/:contactId', { preHandler: owner }, async (request) => {
    const account = feishuContactAccount.parse(request.params);
    const { trusted } = z.object({ trusted: z.boolean() }).strict().parse(request.body);
    return api.imOwnerAccounts.setTrustedContact(account, trusted);
  });
  server.post('/v1/owner/qqbot/friendship/:accountId/:contactId/refresh', { preHandler: owner }, async request => {
    const { accountId, contactId } = qqBotContactAccount.omit({ provider: true }).parse(request.params);
    return api.imOwnerAccounts.refreshQqFriendship(accountId, contactId);
  });
  server.post('/v1/coordinator/review', { preHandler: owner }, async (request) => {
    const body = z
      .object({ taskId: id.optional() })
      .strict()
      .parse(request.body ?? {});
    return api.review(body.taskId);
  });
  for (const [route, key] of Object.entries({
    tasks: 'tasks',
    assignments: 'assignments',
    decisions: 'decisions',
    followups: 'followups',
    policies: 'policies',
    nodes: 'nodes',
    devices: 'nodes',
    'worker-presets': 'workerPresets',
    'worker-dispatch-preferences': 'workerDispatchPreferences',
    peers: 'peers',
    channels: 'channels',
    deliveries: 'deliveries',
    disclosures: 'disclosures',
    clarifications: 'clarifications',
    events: 'events',
    memory: 'memory',
  } as const))
    server.get(`/v1/${route}`, { preHandler: owner }, async () => api.view(key));
  server.post('/v1/worker-presets', { preHandler: owner }, async (request) =>
    api.saveWorkerPreset(workerPresetInputSchema.parse(request.body)));
  server.put('/v1/worker-dispatch-preferences', { preHandler: owner }, async (request) =>
    api.saveWorkerDispatchPreferences(request.body));
  server.post('/v1/nodes/:id/worker-catalog/refresh', { preHandler: owner }, async (request) => {
    z.object({}).strict().parse(request.body ?? {});
    return api.refreshWorkerCatalog(params.parse(request.params).id);
  });
  server.get('/v1/tasks/:id', { preHandler: owner }, async (request) => {
    noViewParameters.parse(request.query);
    return api.task(params.parse(request.params).id);
  });
  server.get('/v1/tasks/:id/transcript', { preHandler: owner }, async (request) => {
    const { after } = z.object({ after: z.coerce.number().int().nonnegative().default(0) }).strict().parse(request.query);
    return api.taskTranscript(params.parse(request.params).id, after);
  });
  server.post('/v1/tasks/:id/memory-authorization', { preHandler: owner }, async (request) =>
    api.updateMemoryAuthorization(
      params.parse(request.params).id,
      z.object({ allowMemory: z.boolean() }).strict().parse(request.body).allowMemory,
    ),
  );
  server.post('/v1/tasks', { preHandler: owner }, async (request) => {
    const body = z
      .object({
        text,
        sourceId: id.optional(),
        threadId: id.optional(),
        resultDelivery: z.enum(['together', 'independent']).optional(),
        criteria: taskCriteria.optional(),
        harness: z.enum([...workerHarnesses, 'external']).optional(),
        complexity: z.enum(['ordinary', 'complex']).optional(),
        presetId: id.optional(),
        workspaceId: id.optional(),
        agentProfileId: id.optional(),
        nodeId: id.optional(),
      })
      .strict()
      .refine((input) => !input.presetId || (!input.harness && !input.agentProfileId && !input.nodeId), {
        path: ['presetId'], message: 'Select a preset or explicit deployment overrides',
      })
      .parse(request.body);
    return api.createTask({ ...body, sourceId: body.sourceId ?? randomUUID() });
  });
  server.post('/v1/observations', { preHandler: owner }, async (request) =>
    api.observe(
      z
        .object({
          id: id.optional(),
          kind: z.enum(['files', 'http', 'timer']),
          resource: text,
          intervalMs: z.number().int().min(1000).max(31_536_000_000),
          instruction: text,
          enabled: z.boolean().optional(),
        })
        .strict()
        .parse(request.body),
    ),
  );
  server.post('/v1/observations/:id/enabled', { preHandler: owner }, async (request) => {
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(request.body);
    return api.setObservationEnabled(params.parse(request.params).id, enabled);
  });
  const receive = z
    .object({
      sourceId: id.optional(),
      text,
      threadId: id.optional(),
      taskId: id.optional(),
      replyTo: id.optional(),
      followup: z.boolean().optional(),
      clarificationRef: id.optional(),
      location: z
        .object({ kind: z.enum(['direct', 'group']), id, audienceIds: ids, targetIds: ids })
        .strict()
        .optional(),
    })
    .strict();
  server.post('/v1/messages', { preHandler: owner }, async (request) => {
    const body = receive.parse(request.body);
    return api.receive({ ...body, sourceId: body.sourceId ?? randomUUID() });
  });
  server.post('/v1/clarifications/:id/reply', { preHandler: owner }, async (request) =>
    api.replyClarification(
      params.parse(request.params).id,
      z.object({ text, sourceId: id.optional() }).strict().parse(request.body),
    ),
  );
  server.post('/v1/tasks/:id/input', { preHandler: owner }, async (request) => {
    const taskId = params.parse(request.params).id;
    const body = z
      .object({ text, sourceId: id.optional(), threadId: id.optional() })
      .strict()
      .parse(request.body);
    return api.receive({ ...body, sourceId: body.sourceId ?? randomUUID(), taskId, followup: true });
  });
  server.get('/v1/routing', { preHandler: owner }, async (request) => {
    const query = z.object({ informationId: id.optional() }).strict().parse(request.query);
    return api.routing(query.informationId);
  });
  server.post('/v1/information/:id/retry', { preHandler: owner }, async (request) =>
    api.retryInformation(params.parse(request.params).id),
  );
  server.post('/v1/tasks/:id/context', { preHandler: owner }, async (request) => {
    const body = z
      .object({
        informationId: id.optional(),
        sourceId: id.optional(),
        text: text.optional(),
        threadId: id.optional(),
        reason: text.optional(),
        subscribe: z.boolean().optional(),
        deliveryIntent: inputDeliveryIntent.optional(),
      })
      .strict()
      .refine(
        (value) => Boolean(value.informationId) !== Boolean(value.text),
        'Provide informationId or text',
      )
      .parse(request.body);
    return api.reference(params.parse(request.params).id, body);
  });
  for (const action of ['stop', 'resume', 'accept'] as const)
    server.post(`/v1/tasks/:id/${action}`, { preHandler: owner }, async (request) =>
      api[action](params.parse(request.params).id),
    );
  server.post('/v1/tasks/:id/migrate', { preHandler: owner }, async (request) =>
    api.migrate(
      params.parse(request.params).id,
      z.object({ nodeId: id, toolNodeId: id.optional() }).strict().parse(request.body),
    ),
  );
  const assignmentPath = '/v1/tasks/:id/assignments/:assignmentId';
  server.post(assignmentPath + '/work/:workId/control', { preHandler: owner }, async (request) => {
    const path = z.object({ id, assignmentId: id, workId: id }).strict().parse(request.params);
    const body = workControl.omit({ workId: true }).parse(request.body);
    return api.controlWork(path.id, path.assignmentId, { ...body, workId: path.workId });
  });
  server.post(
    assignmentPath + '/native-effects/:toolCallId/reconcile',
    { preHandler: owner },
    async (request) => {
      const path = z.object({ id, assignmentId: id, toolCallId: id }).strict().parse(request.params);
      const body = z
        .object({ disposition: z.enum(['completed', 'not_executed']), summary: text.optional() })
        .strict()
        .parse(request.body);
      return api.reconcileNativeEffect(path.id, path.assignmentId, path.toolCallId, body);
    },
  );
  server.post('/v1/tasks/:id/requirements', { preHandler: owner }, async (request) =>
    api.updateRequirements(
      params.parse(request.params).id,
      z
        .object({
          goal: text.optional(),
          criteria: taskCriteria.optional(),
          response: text.optional(),
        })
        .strict()
        .refine((value) => !!(value.goal || value.criteria || value.response), 'Requirements are empty')
        .parse(request.body),
    ),
  );
  server.post('/v1/tasks/:id/delegate', { preHandler: owner }, async (request) =>
    api.delegate(
      params.parse(request.params).id,
      z
        .object({
          peerId: id,
          goal: text,
          required: z.boolean().optional(),
          audienceIds: ids.optional(),
          replacesDependencyId: id.optional(),
        })
        .strict()
        .parse(request.body),
    ),
  );
  server.post('/v1/tasks/:id/followups', { preHandler: owner }, async (request) =>
    api.followup(
      params.parse(request.params).id,
      z
        .object({ recipientId: id, text, dueAt: iso.optional(), decisionId: id.optional() })
        .strict()
        .parse(request.body),
    ),
  );
  server.post('/v1/decisions/:id', { preHandler: owner }, async (request) =>
    api.decide(
      params.parse(request.params).id,
      z
        .object({ approved: z.boolean(), response: text.optional(), scope: scope.optional() })
        .strict()
        .parse(request.body),
    ),
  );
  server.post('/v1/memory', { preHandler: owner }, async (request) =>
    api.learn(
      z
        .object({ key: id, text, subjectId: id.optional(), allowedRecipients: ids.optional() })
        .strict()
        .parse(request.body),
    ),
  );
  server.delete('/v1/memory/:key', { preHandler: owner }, async (request) =>
    api.forget(z.object({ key: id }).parse(request.params).key),
  );
  server.post('/v1/memory/recall', { preHandler: owner }, async (request) =>
    api.recall(z.object({ query: text }).strict().parse(request.body).query),
  );
  server.post('/v1/memory/candidates/:id/resolve', { preHandler: owner }, async (request) =>
    api.resolveLearning(
      params.parse(request.params).id,
      z.object({ approved: z.boolean() }).strict().parse(request.body).approved,
    ),
  );
  server.post('/v1/memory/rebuild', { preHandler: owner }, async () => api.rebuildMemory());
  server.post('/v1/disclosures/:id/approve', { preHandler: owner }, async (request) =>
    api.approveDisclosure(params.parse(request.params).id),
  );
  server.post('/v1/disclosures/:id/replace', { preHandler: owner }, async (request) =>
    api.replaceDisclosure(
      params.parse(request.params).id,
      z
        .object({
          text,
          memoryRefs: z
            .array(z.object({ id, version: z.number().int().positive() }).strict())
            .max(100)
            .optional(),
          direct: z.boolean().optional(),
        })
        .strict()
        .parse(request.body),
    ),
  );
  server.post('/v1/peers', { preHandler: owner }, async (request) =>
    api.registerPeer(
      z
        .object({
          id,
          kind: z.enum(['human', 'agent']),
          displayName: id.optional(),
          endpoint: z.url().optional(),
          token: z.string().min(16).max(4096).optional(),
          outgoingToken: z.string().min(16).max(4096).optional(),
          groups: z
            .array(z.object({ id, audienceIds: ids }).strict())
            .max(100)
            .optional(),
        })
        .strict()
        .parse(request.body),
    ),
  );
  server.post('/v1/channels/:id', { preHandler: owner }, async (request) =>
    api.channel(
      params.parse(request.params).id,
      z
        .object({ close: z.boolean().optional() })
        .strict()
        .parse(request.body ?? {}).close,
    ),
  );
  const inbox = async (request: FastifyRequest) => {
    const provided = bearer(request);
    const peerId = provided ? api.authenticatePeer(provided) : undefined;
    if (!peerId) throw failure('Peer authentication required', 401);
    const body = message.parse(request.body);
    if (body.senderPeerId !== peerId) throw failure('Message sender does not match authenticated Peer', 403);
    return api.incoming(peerId, body);
  };
  server.post('/v1/communication/inbox', inbox);
  server.post('/v1/peer/messages', inbox);
  server.post('/v1/nodes', { preHandler: owner }, async (request) =>
    api.registerNode(
      z
        .object({
          id,
          token: z.string().min(16).max(4096),
          roles: z
            .array(z.enum(['tools', 'harness']))
            .min(1)
            .max(2),
          resources: ids,
          harnesses: ids,
          agentProfiles: agentProfiles.optional(),
          harnessCapabilities: harnessCapabilities.optional(),
        })
        .strict()
        .parse(request.body),
    ),
  );
  server.post('/v1/nodes/:id/heartbeat', { preHandler: node }, async (request) =>
    api.nodeHeartbeat(
      params.parse(request.params).id,
      nodeHeartbeat.parse(request.body),
    ),
  );
  server.post('/v1/nodes/:id/poll', { preHandler: node }, async (request) => {
    z.object({})
      .strict()
      .parse(request.body ?? {});
    return api.nodePoll(params.parse(request.params).id);
  });
  server.get('/v1/nodes/:id/file-commands/:commandId', { preHandler: node }, async request => {
    const path = z.object({ id, commandId: id }).parse(request.params);
    return api.nodeFileCommand(path.id, path.commandId);
  });
  server.post('/v1/nodes/:id/events', { preHandler: node }, async (request) =>
    api.nodeEvents(params.parse(request.params).id, nodeEvents.parse(request.body)),
  );
  server.post('/v1/nodes/:id/transcript', { preHandler: node }, async (request) => {
    const { items } = transcriptUpload.parse(request.body);
    api.nodeTranscript(params.parse(request.params).id, items);
    return { received: true };
  });
  server.post('/v1/nodes/:id/bridge', { preHandler: node }, async (request) => {
    const input = bridge.parse(request.body);
    const result = await api.nodeBridge(params.parse(request.params).id, input);
    return input.kind === 'native_ui' ? { value: result ?? null } : result;
  });
  server.register(async (files) => {
    files.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit: MAX_ARTIFACT_BYTES },
      (_request, body, done) => done(null, body),
    );
    const binding = z.object({ assignmentId: id, epoch: z.coerce.number().int().positive() });
    const metadata = binding.extend({
      name: id,
      mediaType: z.string().min(1).max(150),
      contentHash: z.string().regex(/^[0-9a-f]{64}$/),
    }).strict();
    files.post(
      '/v1/nodes/:id/artifacts',
      { onRequest: node, bodyLimit: MAX_ARTIFACT_BYTES },
      async (request) => {
        if (!Buffer.isBuffer(request.body)) throw failure('Raw artifact bytes required', 415);
        return api.uploadNodeArtifact(params.parse(request.params).id, metadata.parse(request.query), request.body);
      },
    );
    files.get('/v1/nodes/:id/artifacts/:artifactId', { onRequest: node }, async (request, reply) => {
      const route = z.object({ id, artifactId: id }).parse(request.params);
      const query = binding.strict().parse(request.query);
      const result = await api.downloadNodeArtifact(route.id, query.assignmentId, query.epoch, route.artifactId);
      return reply
        .header('x-artifact-name', encodeURIComponent(result.name))
        .header('x-content-sha256', result.contentHash)
        .header('x-content-type-options', 'nosniff')
        .type(result.mediaType)
        .send(Buffer.from(result.content));
    });
  });
  server.post('/v1/policies', { preHandler: owner }, async (request) =>
    api.setPolicy(
      z
        .object({
          id: id.optional(),
          principalId: id,
          action: z.enum(['request_task', 'supply_input', 'read_context', 'disclose', 'retain']),
          effect: z.enum(['allow', 'ask', 'deny']),
          resourcePrefix: text.optional(),
          recipientId: id.optional(),
          audienceIds: ids.optional(),
          expiresAt: iso.optional(),
        })
        .strict()
        .parse(request.body),
    ),
  );
  server.get('/v1/artifacts/:id', { preHandler: owner }, async (request, reply) => {
    const result = await api.downloadArtifact(params.parse(request.params).id);
    return reply
      .header('x-content-type-options', 'nosniff')
      .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(result.name)}`)
      .type(result.mediaType)
      .send(Buffer.from(result.content));
  });
  return server;
}
