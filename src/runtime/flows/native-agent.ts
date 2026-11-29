import { createHash } from 'node:crypto';
import type { NativeUiRequest as HarnessUiRequest } from '../../adapters/harness/types.js';
import type {
  ExecutionService,
  AssignmentExecutionSpec,
  AssignmentExecution,
} from '../../kernel/execution/index.js';
import type { TaskService, Task, TaskInput, DecisionRequest } from '../../kernel/tasks/index.js';
import type { PolicyRule } from '../../kernel/policy/index.js';
import type { TaskMemoryCoordinator, DisclosurePlan } from '../../kernel/memory/index.js';
import type {
  Entity,
  Repository,
  UnitOfWork,
  Identity,
  Principal,
  Clock,
  IdGenerator,
  AuthorizationScope,
} from '../../kernel/shared/ports.js';

export type NativeUiRequest = HarnessUiRequest;
export interface NativeToolCall {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  parentToolCallId?: string;
  effect?: 'read' | 'local' | 'process' | 'external' | 'opaque';
  recipientIds?: string[];
}
export interface NativeToolResult {
  isError?: boolean;
  error?: string;
  content?: unknown;
  structuredContent?: unknown;
}
export class NativeInteractionRequiredError extends Error {
  readonly code = 'NATIVE_INTERACTION_REQUIRED';
  readonly statusCode = 409;
  constructor(
    readonly decisionId: string,
    readonly question: string,
    readonly disposition: 'pending' | 'rejected',
    readonly interactionKind: 'profile' | 'ui' | 'recipient' | 'disclosure',
    readonly taskId: string,
    readonly assignmentId: string,
  ) {
    super(question);
    this.name = 'NativeInteractionRequiredError';
  }
}

interface NativeQuestion extends Entity {
  kind: 'native_question';
  category: NativeInteractionRequiredError['interactionKind'];
  taskId: string;
  workerId: string;
  assignmentId: string;
  key: string;
  fingerprint: string;
  decisionId: string;
  createdAt: string;
}
interface NativeCallRecord extends Entity {
  kind: 'native_call';
  taskId: string;
  workerId: string;
  assignmentId: string;
  epoch: number;

  toolCallId: string;
  toolName: string;
  parentToolCallId?: string;
  inputHash: string;
  effect: NativeToolCall['effect'];
  recipientIds: string[];
  state: 'authorized' | 'returned' | 'failed';
  admittedAt: string;
  disclosureId?: string;
  admissionRef?: string;
  finishedAt?: string;
  resultHash?: string;
  error?: string;
}
interface NativeDisclosureBinding extends Entity {
  kind: 'native_disclosure';
  planId: string;
  taskId: string;
  assignmentId: string;
  toolCallId: string;
  decisionId?: string;
}
export interface NativePermissionContext {
  ownerId: string;
  ownerDirected: boolean;
  task: Pick<Task, 'id' | 'goal' | 'requesterId' | 'criteria' | 'authorization'>;
  assignmentId: string;
  placement: AssignmentExecutionSpec['placement'];
  workspace?: AssignmentExecutionSpec['workspace'];
  instructions: Array<{ actorId: string; text: string }>;
  ownerDecisions: Array<Pick<DecisionRequest, 'question' | 'status' | 'response' | 'resolvedAt'>>;
  nativeQuestions: Array<{ question: string; answered: boolean }>;
  policies: PolicyRule[];
}
export interface NativePermissionVerdict {
  outcome: 'approve' | 'deny' | 'ask_owner';
  reason: string;
  turnId?: string;
}
interface NativePermissionRecord extends Entity {
  taskId: string;
  assignmentId: string;
  requestId: string;
  tool: string;
  createdAt: string;
  fingerprint: string;
  authority: string;
  invalidatedAt?: string;
  verdict?: NativePermissionVerdict;
}
export interface NativeAgentFlowOptions {
  tasks: TaskService;
  execution: Pick<ExecutionService, 'getExecution' | 'memoryReferences'>;
  q: TaskMemoryCoordinator;
  metadata: Repository<Entity>;
  uow: UnitOfWork;
  identity: Identity;
  clock: Clock;
  ids: IdGenerator;
  permissionPolicies?(): PolicyRule[];
  isOwnerWorkInput?(input: TaskInput): boolean;
  reviewPermission?(key: string, context: NativePermissionContext, request: NativeUiRequest): Promise<NativePermissionVerdict>;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
function canonical(value: unknown): string {
  const visit = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(visit);
    if (input && typeof input === 'object')
      return Object.fromEntries(
        Object.entries(input)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, visit(item)]),
      );
    if (typeof input === 'function' || typeof input === 'bigint' || typeof input === 'symbol')
      throw new Error('Native call data must be JSON serializable');
    return input;
  };
  return JSON.stringify(visit(value));
}
const finishedTasks = new Set(['completed', 'cancelled', 'failed', 'cancel_requested']);

/** Native execution is trusted code, not a sandbox. This bridge owns interaction and disclosed-call facts. */
export class NativeAgentFlow {
  constructor(private readonly options: NativeAgentFlowOptions) {}

  /** Business questions commit before their typed interruption crosses the native callback. */
  private transaction<T>(work: () => T): T {
    const outcome = this.options.uow.run(() => {
      try {
        return { value: work() };
      } catch (error) {
        if (error instanceof NativeInteractionRequiredError) return { error };
        throw error;
      }
    });
    if ('error' in outcome) throw outcome.error;
    return outcome.value;
  }

  private bound(spec: AssignmentExecutionSpec) {
    const task = this.options.tasks.get(spec.taskId);
    const dispatchExecution = this.options.execution.getExecution(spec.assignmentId);
    if (
      task.currentAssignmentId !== spec.assignmentId ||
      task.assignmentEpoch !== spec.epoch ||
      task.workerId !== spec.workerId ||
      dispatchExecution.taskId !== task.id ||
      dispatchExecution.id !== spec.assignmentId ||
      dispatchExecution.epoch !== spec.epoch ||
      dispatchExecution.supersededBy ||
      finishedTasks.has(task.status) ||
      !['starting', 'running', 'unknown'].includes(dispatchExecution.state) ||
      dispatchExecution.contextInvalidated ||
      task.executionContextFence?.assignmentId === spec.assignmentId
    )
      throw Object.assign(new Error('Native interaction has a stale execution or memory binding'), {
        code: 'MODEL_CONTEXT_STALE',
      });
    return { task, dispatchExecution };
  }
  private session(dispatchExecution: AssignmentExecution) {
    return dispatchExecution.session ?? dispatchExecution.spec.session;
  }
  private sameContext(originAssignmentId: string, spec: AssignmentExecutionSpec): boolean {
    if (originAssignmentId === spec.assignmentId) return true;
    let previous: AssignmentExecution;
    try {
      previous = this.options.execution.getExecution(originAssignmentId);
    } catch {
      return false;
    }
    const current = this.options.execution.getExecution(spec.assignmentId);
    const profile = (dispatchExecution: AssignmentExecution) => [
      dispatchExecution.placement.harness,
      dispatchExecution.spec.agentProfileId ??
        dispatchExecution.spec.authorization.nativeAgent?.profileId ??
        'default',
      dispatchExecution.spec.agentProfileRevision ??
        dispatchExecution.spec.authorization.nativeAgent?.revision ??
        '',
    ];
    if (canonical(profile(previous)) !== canonical(profile(current))) return false;
    const left = this.session(previous),
      right = this.session(current);
    return (
      !!left &&
      !!right &&
      left.kind === right.kind &&
      left.harness === right.harness &&
      left.nodeId === right.nodeId &&
      left.opaqueRef === right.opaqueRef &&
      left.contextGeneration === right.contextGeneration
    );
  }
  private question(
    spec: AssignmentExecutionSpec,
    category: NativeQuestion['category'],
    key: string,
    fingerprint: string,
    prompt: string,
    kind: 'needs_input' | 'needs_decision' | 'scope_change',
    requestedScope?: Partial<AuthorizationScope>,
    forceNew = false,
    ownerApprovalEscalation = false,
  ): NativeQuestion {
    // requestUi is awaited by the native caller. Keep that exact call open while it exists.
    const liveRequest = category === 'ui';
    const liveRecordId = liveRequest
      ? `native-live-question:${digest(canonical([spec.taskId, spec.assignmentId, key]))}`
      : undefined;
    if (!forceNew) {
      const found = liveRecordId
        ? (this.options.metadata.get(liveRecordId) as NativeQuestion | undefined)
        : (this.options.metadata.list() as NativeQuestion[]).reverse().find(
            (record) =>
              record.kind === 'native_question' &&
              record.category === category &&
              record.taskId === spec.taskId &&
              record.workerId === spec.workerId &&
              record.key === key &&
              record.fingerprint === fingerprint &&
              (category === 'profile' || this.sameContext(record.assignmentId, spec)),
          );
      if (found) {
        if (found.fingerprint !== fingerprint) throw new Error('Native request identity changed its content');
        return found;
      }
    }
    const decision = this.options.tasks.reportIssue({
      taskId: spec.taskId,
      assignmentId: spec.assignmentId,
      kind,
      question: prompt,
      requestedScope,
      recipientId: this.options.identity.ownerId,
      ...(liveRequest && { liveNativeRequestId: key }),
      ...(ownerApprovalEscalation && { ownerApprovalEscalation: true }),
    });
    const record: NativeQuestion = {
      id: liveRecordId ?? `native-question:${this.options.ids.next()}`,
      kind: 'native_question',
      category,
      taskId: spec.taskId,
      workerId: spec.workerId,
      assignmentId: spec.assignmentId,
      key,
      fingerprint,
      decisionId: decision.id,
      createdAt: this.options.clock.now(),
    };
    this.options.metadata.save(record);
    return record;
  }
  private decision(record: NativeQuestion): DecisionRequest {
    const decision = this.options.tasks.decision(record.decisionId);
    if (!decision || decision.taskId !== record.taskId)
      throw new Error('Native question is missing its task decision');
    return decision;
  }
  private required(spec: AssignmentExecutionSpec, record: NativeQuestion, question?: string): never {
    const decision = this.decision(record);
    throw new NativeInteractionRequiredError(
      decision.id,
      question ?? decision.question,
      decision.status === 'rejected' || decision.status === 'cancelled' ? 'rejected' : 'pending',
      record.category,
      spec.taskId,
      spec.assignmentId,
    );
  }
  private grant(spec: AssignmentExecutionSpec): void {
    const { task } = this.bound(spec);
    const profileId = spec.agentProfileId ?? spec.authorization.nativeAgent?.profileId ?? 'default';
    const revision = spec.agentProfileRevision ?? spec.authorization.nativeAgent?.revision;
    if (
      (task.authorization.nativeAgent?.harness ?? 'pi') === spec.placement.harness &&
      task.authorization.nativeAgent?.profileId === profileId &&
      task.authorization.nativeAgent.trust === 'trusted-native' &&
      (!task.authorization.nativeAgent.revision || task.authorization.nativeAgent.revision === revision)
    )
      return;
    const proposed = {
      ...(spec.placement.harness !== 'pi' ? { harness: spec.placement.harness } : {}),
      profileId,
      trust: 'trusted-native' as const,
      ...(revision ? { revision } : {}),
    };
    const record = this.question(
      spec,
      'profile',
      profileId,
      canonical(proposed),
      `Authorize native Agent profile ${profileId} for this task? Its configured skills, extensions, MCP and shell dispatchExecution as trusted native code, not an OS sandbox.`,
      'scope_change',
      { nativeAgent: proposed },
    );
    this.required(spec, record);
  }
  private permissionContext(spec: AssignmentExecutionSpec, requestId: string): NativePermissionContext {
    const { task } = this.bound(spec);
    const { id, requesterId, goal, criteria, authorization } = task;
    const decisions = this.options.tasks.decisions(id);
    const answeredBy = new Map<string, string>();
    for (const decision of decisions) {
      if (decision.kind !== 'needs_input' || decision.status !== 'resolved' || !decision.resolvedBy) continue;
      const answerId = decision.answerInformationId ?? (decision.closedNativeRequestId && `decision:${decision.id}`);
      if (answerId) answeredBy.set(answerId, decision.resolvedBy);
    }
    // Material answers and collaborator results continue execution without authorizing additional actions.
    const work = this.options.tasks.inputs(id).filter(input =>
      input.role !== 'reference' && input.disposition !== 'returned' && !input.dependencyResult &&
      answeredBy.get(input.informationId) !== input.actorId);
    const instructions = work.map(({ actorId, text }) => ({ actorId, text }));
    const ownerDirected = work.length > 0 && work.every(input => this.options.isOwnerWorkInput?.(input));
    const ownerId = this.options.identity.ownerId;
    const ownerDecisions = decisions
      .filter(decision => decision.ownerApprovalEscalation && decision.resolvedBy === this.options.identity.ownerId &&
        (decision.status === 'resolved' || decision.status === 'rejected') &&
        !(decision.assignmentId === spec.assignmentId && decision.liveNativeRequestId === requestId))
      .map(({ question, status, response, resolvedAt }) => ({ question, status, response, resolvedAt }));
    const materialQuestions = decisions.filter(decision =>
      decision.assignmentId === spec.assignmentId && decision.kind === 'needs_input' && decision.recipientId === ownerId &&
      (decision.status === 'pending' || (decision.status === 'resolved' && decision.resolvedBy === ownerId)));
    const nativeQuestions: NativePermissionContext['nativeQuestions'] = [];
    if (materialQuestions.length) {
      // The native question binding survives the return of its live tool call.
      const nativeDecisionIds = new Set((this.options.metadata.list() as NativeQuestion[])
        .filter(record => record.kind === 'native_question' && record.category === 'ui' &&
          record.taskId === id && record.assignmentId === spec.assignmentId)
        .map(record => record.decisionId));
      for (const decision of materialQuestions) {
        if (nativeDecisionIds.has(decision.id))
          nativeQuestions.push({ question: decision.question.split('\n', 1)[0]!, answered: decision.status === 'resolved' });
      }
    }
    const now = this.options.clock.now();
    const policies = (this.options.permissionPolicies?.() ?? []).filter(rule =>
      [requesterId, authorization.actorId, this.options.identity.ownerId, '*'].includes(rule.principalId) &&
      (!rule.expiresAt || Date.parse(rule.expiresAt) > Date.parse(now)));
    return { ownerId: this.options.identity.ownerId, ownerDirected,
      task: { id, requesterId, goal, criteria, authorization },
      assignmentId: spec.assignmentId, placement: spec.placement, workspace: spec.workspace, instructions, ownerDecisions, nativeQuestions, policies };
  }

  private async requestPermission(spec: AssignmentExecutionSpec, request: NativeUiRequest): Promise<boolean> {
    if (request.kind !== 'confirm' || !request.id?.trim() || !request.title?.trim() ||
        !request.permission?.tool?.trim() || !request.permission.input ||
        typeof request.permission.input !== 'object' || Array.isArray(request.permission.input))
      throw new Error('Expected a concrete native permission request');
    const id = 'native-permission:' + digest(canonical([spec.assignmentId, request.id]));
    const fingerprint = digest(canonical(request));
    const context = this.transaction(() => {
      this.grant(spec);
      return this.permissionContext(spec, request.id);
    });
    const authorizationKey = ({ instructions: _instructions, ownerDecisions: _ownerDecisions, nativeQuestions: _nativeQuestions, ...scope }: NativePermissionContext) =>
      digest(canonical(scope));
    const directionsKey = (snapshot: NativePermissionContext) =>
      digest(canonical([snapshot.instructions, snapshot.ownerDecisions, snapshot.nativeQuestions]));
    const authority = authorizationKey(context);
    const instructionKey = directionsKey(context);
    const record = this.options.uow.run(() => {
      const previous = this.options.metadata.get(id) as NativePermissionRecord | undefined;
      if (previous && previous.fingerprint !== fingerprint)
        throw new Error('Native permission request identity changed its content');
      if (previous) return previous;
      const fresh: NativePermissionRecord = {
        id, taskId: spec.taskId, assignmentId: spec.assignmentId, requestId: request.id,
        tool: request.permission!.tool, fingerprint, authority, createdAt: this.options.clock.now(),
      };
      this.options.metadata.save(fresh);
      return fresh;
    });
    const invalidate = (): false => this.options.uow.run(() => {
      const current = this.options.metadata.get(id) as NativePermissionRecord;
      if (!current.invalidatedAt)
        this.options.metadata.save({ ...current, invalidatedAt: this.options.clock.now() } as NativePermissionRecord);
      this.options.tasks.expireNativeRequest(spec.taskId, spec.assignmentId, request.id);
      return false;
    });
    if (record.invalidatedAt) return false;
    if (record.authority !== authority) return invalidate();
    let verdict = record.verdict;
    if (!verdict) {
      // The Router runs outside the transaction. A failed or unavailable reviewer leaves the decision to the owner.
      try {
        verdict = await this.options.reviewPermission?.(id + ':' + instructionKey, context, request);
      } catch {
        verdict = undefined;
      }
      verdict ??= { outcome: 'ask_owner', reason: '中控未能完成本次权限判断，需要主人决定。' };
    }
    const reviewed = verdict;
    return this.transaction(() => {
      this.grant(spec);
      const current = this.options.metadata.get(id) as NativePermissionRecord;
      if (current.invalidatedAt) return false;
      const latest = this.permissionContext(spec, request.id);
      if (authorizationKey(latest) !== authority) return invalidate();
      // A follow-up cannot cancel a live owner prompt. If instructions changed while the Router was
      // judging, let the owner resolve the exact action rather than apply an outdated automatic verdict.
      let decided: NativePermissionVerdict = current.verdict ?? (
        directionsKey(latest) === instructionKey ? reviewed :
        { outcome: 'ask_owner', reason: '判断期间任务收到新要求，请主人确认这一次具体操作。', turnId: reviewed.turnId }
      );
      if (!current.verdict && latest.ownerDirected && decided.outcome === 'ask_owner') {
        decided = { outcome: 'deny', reason: '未能确认该操作属于主人已经交代的事项。', turnId: decided.turnId };
      }
      if (!current.verdict) this.options.metadata.save({ ...current, verdict: decided } as NativePermissionRecord);
      if (decided.outcome !== 'ask_owner') return decided.outcome === 'approve';
      const prompt = ['是否允许这一次操作？', request.message, canonical(request.permission)].filter(Boolean).join('\n');
      const question = this.question(spec, 'ui', request.id, canonical(request), prompt, 'needs_decision', undefined, false, true);
      const decision = this.decision(question);
      if (decision.status === 'pending') this.required(spec, question);
      return decision.status === 'resolved';
    });
  }

  requestUi(spec: AssignmentExecutionSpec, request: NativeUiRequest): boolean | string | undefined | Promise<boolean> {
    if (request.permission) return this.requestPermission(spec, request);
    return this.transaction(() => {
      this.grant(spec);
      if (
        !request.id?.trim() ||
        !request.title?.trim() ||
        !['confirm', 'input', 'select', 'editor'].includes(request.kind)
      )
        throw new Error('Native UI request requires a stable identity, kind and title');
      const text = [
        request.title,
        request.message,
        request.options?.length ? `Choose one: ${request.options.join(' | ')}` : undefined,
        request.kind === 'editor'
          ? 'Provide the replacement text. Use a JSON string "" for an intentionally empty value.'
          : undefined,
      ]
        .filter(Boolean)
        .join('\n');
      const record = this.question(
        spec,
        'ui',
        request.id,
        canonical(request),
        text,
        request.kind === 'confirm' ? 'needs_decision' : 'needs_input',
      );
      const decision = this.decision(record);
      if (decision.status === 'pending') this.required(spec, record);
      if (decision.status !== 'resolved') return request.kind === 'confirm' ? false : undefined;
      if (request.kind === 'confirm') return true;
      const response = decision.response ?? '';
      let value = response;
      if (response.startsWith('"')) {
        try {
          const parsed = JSON.parse(response);
          if (typeof parsed === 'string') value = parsed;
        } catch {
          /* A normal text response is allowed. */
        }
      }
      if (request.kind === 'select' && !request.options?.includes(value)) {
        this.options.tasks.nativeDialogFact(spec.taskId, spec.assignmentId, request.id, 'returned');
        const correction = this.question(
          spec,
          'ui',
          request.id,
          canonical(request),
          `The previous reply is not one of the presented options. ${text}`,
          'needs_input',
          undefined,
          true,
        );
        this.required(spec, correction);
      }
      return value;
    });
  }
  permissionReviews(taskId: string) {
    return (this.options.metadata.list() as NativePermissionRecord[])
      .filter(record => record.id.startsWith('native-permission:') && record.taskId === taskId)
      .map(({ assignmentId, requestId, tool, createdAt, verdict, invalidatedAt }) => ({ assignmentId, requestId, tool, createdAt, verdict, invalidatedAt }));
  }
  private callId(spec: AssignmentExecutionSpec, call: NativeToolCall): string {
    if (!call.toolCallId?.trim() || !call.toolName?.trim())
      throw new Error('Native tool call identity is required');
    return `native-call:${digest(canonical([spec.taskId, spec.assignmentId, call.toolCallId]))}`;
  }
  beforeTool(spec: AssignmentExecutionSpec, call: NativeToolCall): void {
    this.transaction(() => {
      this.grant(spec);
      const { task } = this.bound(spec);
      const id = this.callId(spec, call);
      const inputText = canonical({ tool: call.toolName, arguments: call.input });
      const inputHash = digest(inputText);
      const existing = this.options.metadata.get(id) as NativeCallRecord | undefined;
      if (existing && (existing.inputHash !== inputHash || existing.toolName !== call.toolName))
        throw new Error('Native tool call identity was reused for different arguments');
      if (existing && existing.effect !== (call.effect ?? 'opaque'))
        throw new Error('Native tool call effect changed after admission');
      if (existing?.state === 'returned' || existing?.state === 'failed')
        throw new Error('A finalized native call cannot execute again');
      let recipients = [...new Set(call.recipientIds ?? existing?.recipientIds ?? [])];
      if (existing && canonical([...recipients].sort()) !== canonical([...existing.recipientIds].sort()))
        throw new Error('Native tool recipients changed after admission');
      let plan: DisclosurePlan | undefined;
      let admissionRef = existing?.admissionRef;
      if (call.effect === 'external') {
        if (recipients.some((id) => !id.trim() || id.length > 500))
          throw new Error('Native recipient identity is invalid');
        if (!recipients.length) {
          const record = this.question(
            spec,
            'recipient',
            call.toolName,
            inputHash,
            `Identify the actual recipients for native external tool ${call.toolName}. Reply with a JSON array of recipient IDs. Arguments: ${inputText}`,
            'needs_input',
          );
          const decision = this.decision(record);
          if (decision.status !== 'resolved') this.required(spec, record);
          try {
            const parsed = JSON.parse(decision.response ?? '');
            if (
              Array.isArray(parsed) &&
              parsed.length &&
              parsed.every((id) => typeof id === 'string' && id.trim() && id.length <= 500)
            )
              recipients = [...new Set(parsed)];
          } catch {
            /* Invalid explicit audience cannot become a disclosure. */
          }
          if (!recipients.length) {
            const correction = this.question(
              spec,
              'recipient',
              call.toolName,
              inputHash,
              `The actual audience is still unavailable. Reply with a nonempty JSON array of recipient IDs for ${call.toolName}. Arguments: ${inputText}`,
              'needs_input',
              undefined,
              true,
            );
            this.required(spec, correction);
          }
        }
        const memoryRefs = this.options.execution
          .memoryReferences(spec.assignmentId)
          .map((ref) => ({ ...ref, sourceRefs: [] }));
        const binding = existing?.disclosureId ? this.binding(existing.disclosureId) : undefined;
        plan = existing?.disclosureId
          ? this.options.q.disclosures().find((item) => item.id === existing.disclosureId)
          : undefined;
        if (!plan) {
          plan = this.options.q.prepareDisclosure({
            taskId: task.id,
            assignmentId: spec.assignmentId,
            requesterId: this.options.identity.agentId,
            recipientIds: recipients,
            purpose: `Execute native external tool ${call.toolName}`,
            text: inputText,
            sourceRefs: [{ id, kind: 'report' }],
            memoryRefs,
            authorization: task.authorization,
            workerOrigin: true,
          });
          this.options.metadata.save({
            id: `native-disclosure:${plan.id}`,
            kind: 'native_disclosure',
            planId: plan.id,
            taskId: task.id,
            assignmentId: spec.assignmentId,
            toolCallId: call.toolCallId,
          } as NativeDisclosureBinding);
        }
        // Q also adds the Router's actual decision context. Consent must cover that complete lineage.
        const fingerprint = canonical([
          inputText,
          [...recipients].sort(),
          plan.memoryRefs.map((ref) => [ref.id, ref.version]).sort(),
        ]);
        if (plan.state === 'needs_decision') {
          const record = this.question(
            spec,
            'disclosure',
            call.toolName,
            fingerprint,
            `Review native disclosure for ${call.toolName} to ${recipients.join(', ')}. ${plan.reason ?? ''}\nExact arguments: ${inputText}`,
            'scope_change',
            {
              allowExternal: true,
              allowedPeers: [...new Set([...task.authorization.allowedPeers, ...recipients])],
              allowedAudience: [...new Set([...task.authorization.allowedAudience, ...recipients])],
            },
          );
          this.options.metadata.save({
            ...this.binding(plan.id)!,
            decisionId: record.decisionId,
          } as NativeDisclosureBinding);
          const decision = this.decision(record);
          if (decision.status === 'pending') this.required(spec, record);
          if (decision.status !== 'resolved') {
            this.options.q.rejectDisclosure(plan.id, this.owner(), decision.id);
            this.required(spec, record);
          }
          this.options.q.approveDisclosure(plan.id, this.owner(), decision.id);
        } else if (binding?.decisionId) this.resolveDecision(binding.decisionId, true);
        if (!this.options.q.readyDisclosure(plan.id)) {
          const currentBinding = this.binding(plan.id);
          if (currentBinding?.decisionId)
            throw new NativeInteractionRequiredError(
              currentBinding.decisionId,
              'Native disclosure remains blocked by current policy, source versions or actual audience. Change the material or policy; approval cannot relabel stale memory.',
              'rejected',
              'disclosure',
              task.id,
              spec.assignmentId,
            );
          const record = this.question(
            spec,
            'disclosure',
            call.toolName,
            fingerprint,
            `The pending native call ${call.toolName} lost its disclosure authorization. Review actual recipients ${recipients.join(', ')} and exact arguments: ${inputText}`,
            'scope_change',
            {
              allowExternal: true,
              allowedPeers: [...new Set([...task.authorization.allowedPeers, ...recipients])],
              allowedAudience: [...new Set([...task.authorization.allowedAudience, ...recipients])],
            },
          );
          this.options.metadata.save({
            ...this.binding(plan.id)!,
            decisionId: record.decisionId,
          } as NativeDisclosureBinding);
          this.required(spec, record);
        }
        admissionRef ??= `native-admission:${this.options.ids.next()}`;
        this.options.q.recordIssuedDisclosure(plan.id, admissionRef);
      }
      if (['waiting_input', 'waiting_decision'].includes(this.options.tasks.get(task.id).status))
        throw new Error('Native execution is waiting for a task decision');
      this.options.metadata.save({
        id,
        kind: 'native_call',
        taskId: task.id,
        workerId: spec.workerId,
        assignmentId: spec.assignmentId,
        epoch: spec.epoch,
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        parentToolCallId: call.parentToolCallId,
        inputHash,
        effect: call.effect ?? 'opaque',
        recipientIds: recipients,
        state: 'authorized',
        admittedAt: existing?.admittedAt ?? this.options.clock.now(),
        disclosureId: plan?.id,
        admissionRef,
      } as NativeCallRecord);
    });
  }
  afterTool(spec: AssignmentExecutionSpec, call: NativeToolCall, result: NativeToolResult): void {
    this.options.uow.run(() => {
      const id = this.callId(spec, call);
      const record = this.options.metadata.get(id) as NativeCallRecord | undefined;
      const dispatchExecution = this.options.execution.getExecution(spec.assignmentId);
      if (
        !record ||
        record.taskId !== spec.taskId ||
        record.assignmentId !== spec.assignmentId ||
        record.epoch !== spec.epoch ||
        dispatchExecution.taskId !== spec.taskId ||
        dispatchExecution.id !== spec.assignmentId ||
        dispatchExecution.epoch !== spec.epoch ||
        record.inputHash !== digest(canonical({ tool: call.toolName, arguments: call.input }))
      )
        throw new Error('Native tool result has no matching admitted call');
      const resultHash = digest(canonical(result));
      if (record.finishedAt) {
        if (record.resultHash !== resultHash)
          throw new Error('Native result conflicts with its recorded outcome');
        return;
      }
      if (record.disclosureId && record.admissionRef)
        this.options.q.confirmIssuedDisclosure(record.disclosureId, record.admissionRef, {
          stage: result.isError ? 'failed' : 'received',
          evidenceRef: id,
        });
      this.options.metadata.save({
        ...record,
        state: result.isError ? 'failed' : 'returned',
        finishedAt: this.options.clock.now(),
        resultHash,
        error: result.isError
          ? (result.error ?? 'The native tool returned an error').slice(0, 2048)
          : undefined,
      } as NativeCallRecord);
    });
  }
  private owner() {
    return { id: this.options.identity.ownerId, kind: 'owner' as const, verified: true };
  }
  private binding(id: string): NativeDisclosureBinding | undefined {
    const record = this.options.metadata.get(`native-disclosure:${id}`) as
      NativeDisclosureBinding | undefined;
    return record?.kind === 'native_disclosure' ? record : undefined;
  }
  ownsDisclosure(id: string): boolean {
    return !!this.binding(id);
  }
  /** Declining a native dialog is a value returned to its caller, not a blocked business task. */
  decisionContinuation(id: string): 'resume' | undefined {
    return this.options.metadata
      .list()
      .some(
        (record) =>
          (record as NativeQuestion).kind === 'native_question' &&
          (record as NativeQuestion).category === 'ui' &&
          (record as NativeQuestion).decisionId === id,
      )
      ? 'resume'
      : undefined;
  }
  resolveDecision(decisionId: string, approved: boolean): void {
    for (const binding of this.options.metadata.list() as NativeDisclosureBinding[]) {
      if (binding.kind !== 'native_disclosure' || binding.decisionId !== decisionId) continue;
      const decision = this.options.tasks.decisions(binding.taskId).find((item) => item.id === decisionId);
      if (!decision || (approved ? decision.status !== 'resolved' : decision.status !== 'rejected'))
        throw new Error('Native disclosure decision has not been recorded by T');
      const historical = this.options.q.disclosures().find((item) => item.id === binding.planId);
      if (historical?.state === 'delivered') continue;
      if (approved) this.options.q.approveDisclosure(binding.planId, this.owner(), decisionId);
      else this.options.q.rejectDisclosure(binding.planId, this.owner(), decisionId);
    }
  }
  applyOwnerDecision(decision: DecisionRequest, approved: boolean, task: Task, owner: Principal): Task {
    this.resolveDecision(decision.id, approved);
    if (
      !approved &&
      !decision.liveNativeRequestId &&
      this.decisionContinuation(decision.id) === 'resume' &&
      task.currentAssignmentId === decision.assignmentId &&
      !['queued', 'running'].includes(task.status) &&
      !['completed', 'transferred', 'failed', 'cancelled', 'cancel_requested'].includes(task.status) &&
      !this.options.tasks.blockingDecisions(task.id).length
    )
      return this.options.tasks.resume(task.id, owner);
    return task;
  }
  approveDisclosure(id: string) {
    return this.options.uow.run(() => {
      const binding = this.binding(id);
      if (!binding?.decisionId) throw new Error('Native disclosure has no task decision');
      const previous = this.options.q.disclosures().find((item) => item.id === id);
      if (previous?.state === 'delivered') return previous;
      this.options.tasks.resolveDecision(binding.decisionId, this.owner(), { approved: true });
      this.resolveDecision(binding.decisionId, true);
      return (
        this.options.q.readyDisclosure(id) ?? this.options.q.disclosures().find((item) => item.id === id)
      );
    });
  }
}
