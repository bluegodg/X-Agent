import { codexCapabilities } from './cli-capabilities.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { resolveInputDelivery, type InputDeliveryFact } from '../../kernel/shared/input-delivery.js';
import { openWorkerMcp, type WorkerMcpEndpoint } from './worker-mcp.js';
import { inputPresentation, renderInputContent, workerResumePrompt } from './input-content.js';
import { CodexTransport, object, type CodexLaunch, type RpcObject } from './codex-app-rpc.js';
import { CodexSessionStatus } from './codex-session-status.js';
import type {
  HarnessAdapter,
  NativeInputReceipt,
  WorkerHandle,
  WorkerInput,
  WorkerReport,
  WorkerStart,
} from './types.js';
export { discoverCodexAppServer, resolveCodexAppBinary } from './codex-app-rpc.js';

interface CodexAppOptions extends CodexLaunch {
  dataDir: string;
}
interface TrackedInput {
  value: WorkerInput;
  delivery: InputDeliveryFact;
  turnId?: string;
  itemId?: string;
}
type AppConnection = Pick<CodexTransport, 'call' | 'close' | 'notification' | 'serverRequest' | 'disconnect'>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const settled = () =>
  Object.assign(new Error('Codex turn has ended; retain input for the next assignment'), {
    code: 'INPUT_DELIVERY_SETTLED',
  });
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const textItem = (text: string) => ({ type: 'text', text, text_elements: [] });

function threadPermissions(thread: RpcObject) {
  const sandbox = typeof thread.sandbox === 'string' ? thread.sandbox : object(thread.sandbox).type;
  const policy = thread.approvalPolicy;
  const granular = object(policy).granular;
  const approvalPolicy = typeof policy === 'string' ? policy : granular && typeof granular === 'object'
    ? JSON.stringify({ granular: Object.fromEntries(Object.entries(granular).filter(([, value]) => typeof value === 'boolean')) })
    : undefined;
  return {
    ...(typeof sandbox === 'string' && { sandbox: sandbox.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()) }),
    ...(approvalPolicy && { approvalPolicy }),
    ...(typeof thread.approvalsReviewer === 'string' && { approvalsReviewer: thread.approvalsReviewer }),
  };
}

/** Format only what the current dialog can authorize as one concrete native action. */
export function codexOneTimeApproval(method: string, params: RpcObject, fileChanges?: unknown) {
  if (
    typeof params.itemId !== 'string' ||
    !params.itemId ||
    params.grantRoot != null ||
    (params.availableDecisions != null &&
      (!Array.isArray(params.availableDecisions) || !params.availableDecisions.includes('accept')))
  )
    return undefined;
  if (method === 'item/commandExecution/requestApproval') {
    const network = object(params.networkApprovalContext);
    if (params.networkApprovalContext != null &&
        (typeof network.host !== 'string' || !network.host.trim() || typeof network.protocol !== 'string')) return undefined;
    if (params.additionalPermissions != null && !Object.keys(object(params.additionalPermissions)).length) return undefined;
    const command = typeof params.command === 'string' && !!params.command.trim();
    if (command && (typeof params.cwd !== 'string' || !params.cwd.trim())) return undefined;
    if (!command && !network.host) return undefined;
    const input: RpcObject = {
      ...(command && { command: params.command, cwd: params.cwd }),
      ...(params.kind != null && { kind: params.kind }),
      ...(params.networkApprovalContext != null && { networkApprovalContext: network }),
      ...(params.additionalPermissions != null && { additionalPermissions: params.additionalPermissions }),
    };
    return {
      toolName: command ? 'shell' : 'network',
      input,
      detail: [params.command, params.cwd, params.reason,
        params.kind === 'writeStdin' ? '向运行中的终端发送输入' : undefined,
        params.networkApprovalContext && JSON.stringify(params.networkApprovalContext),
        params.additionalPermissions && JSON.stringify(params.additionalPermissions)]
        .filter((value) => typeof value === 'string')
        .join('\n'),
    };
  }
  if (method !== 'item/fileChange/requestApproval' || !Array.isArray(fileChanges) || !fileChanges.length)
    return undefined;
  const changes = fileChanges.map(object);
  if (
    changes.some(
      (change) =>
        typeof change.path !== 'string' ||
        !change.path ||
        typeof change.diff !== 'string' ||
        !['add', 'delete', 'update'].includes(String(object(change.kind).type)),
    )
  )
    return undefined;
  const detail = JSON.stringify(changes);
  if (detail.length > 64_000) return undefined;
  return {
    toolName: 'write',
    input: { changes, ...(changes.length === 1 ? { path: changes[0].path } : {}) } as RpcObject,
    detail: [params.reason, detail].filter((value) => typeof value === 'string').join('\n'),
  };
}

/** One app-server process and live handle per assignment; native threads can outlive both. */
export class CodexAppHarness implements HarnessAdapter {
  readonly kind = 'codex';
  readonly capabilities = Object.freeze({ ...codexCapabilities, perModelMemoryProof: false });
  constructor(private readonly config: CodexAppOptions) {}

  async start(input: WorkerStart): Promise<WorkerHandle> {
    if (!input.cwd) throw Error('Codex requires a task workspace');
    const cwd = resolve(input.cwd);
    const bindings = join(this.config.dataDir, 'codex-app-bindings', sha(input.taskId));
    await mkdir(bindings, { recursive: true });
    let resumeId: string | undefined;
    if (input.sessionRef) {
      resumeId = input.sessionRef.replace(/^codex:/, '');
      if (!uuid.test(resumeId)) throw Error('Invalid Codex thread reference');
      const binding = await readFile(join(bindings, resumeId), 'utf8').catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT')
            throw Object.assign(new Error('Codex thread binding is unavailable on this node'), {
              code: 'SESSION_UNAVAILABLE',
            });
          throw error;
        },
      );
      if (binding !== cwd) throw Error('Codex thread belongs to another workspace');
    }
    const endpoint = input.tools?.length ? await openWorkerMcp(input.tools) : undefined;
    let client: CodexTransport | undefined;
    let assignment: CodexAssignment | undefined;
    try {
      client = await CodexTransport.connect(
        this.config,
        cwd,
        endpoint?.headers.Authorization.replace(/^Bearer /, ''),
      );
      const status = input.onSessionStatus && new CodexSessionStatus(input.onSessionStatus);
      // Startup notifications can arrive before thread/start or thread/resume has returned its binding.
      const startupServers = new Map<string, RpcObject>();
      if (status) client.notification = (method, params) => {
        if (method === 'mcpServer/startupStatus/updated' && typeof params.name === 'string')
          startupServers.set(params.name, { threadId: params.threadId, name: params.name, status: params.status });
      };
      const configuration: RpcObject = {
        ...(input.settings?.effort ? { model_reasoning_effort: input.settings.effort } : {}),
        'features.multi_agent': false,
        'features.default_mode_request_user_input': Boolean(input.requestUi),
        'features.memories': false,
        'shell_environment_policy.inherit': 'none',
        // The Linux sandbox resolves its system bubblewrap helper using the tool's PATH.
        ...(process.platform === 'linux' ? { 'shell_environment_policy.set.PATH': '/usr/bin:/bin' } : {}),
        mcp_servers: endpoint
          ? {
              x_agent: {
                url: endpoint.url,
                bearer_token_env_var: 'X_AGENT_SESSION_MCP_TOKEN',
                default_tools_approval_mode: 'approve',
                required: true,
              },
            }
          : {},
      };
      const params = {
        cwd,
        model: input.settings?.model,
        developerInstructions: [
          input.systemPrompt,
          input.requestUi && 'For an interactive question, call request_user_input and use the answer it returns.',
        ].filter(Boolean).join('\n\n') || undefined,
        config: configuration,
        sandbox: input.settings?.codexSandbox ?? 'danger-full-access',
        approvalPolicy: input.settings?.codexApprovalPolicy ?? 'on-request',
        // The app-server client (X-Agent) receives native approval requests on this connection.
        approvalsReviewer: 'user',
      };
      const thread = await client
        .call(resumeId ? 'thread/resume' : 'thread/start', {
          ...params,
          ...(resumeId
            ? {
                threadId: resumeId,
                excludeTurns: !input.initialInputs?.some((item) => item.previousDelivery),
              }
            : {}),
        })
        .catch((error: Error) => {
          if (resumeId && /no rollout found|thread not found|thread .*does not exist/i.test(error.message))
            throw Object.assign(new Error('Native Codex thread is unavailable'), {
              code: 'SESSION_UNAVAILABLE',
            });
          throw error;
        });
      const state = object(thread.thread);
      if (typeof state.id !== 'string' || !uuid.test(state.id) || (resumeId && state.id !== resumeId))
        throw Error('Codex returned an invalid thread binding');
      if (!resumeId) await writeFile(join(bindings, state.id), cwd, { flag: 'wx', mode: 0o600, flush: true });
      const sessionRef = 'codex:' + state.id;
      await input.onSessionReady?.(sessionRef);
      const codexPermissions = threadPermissions(thread);
      if (Object.keys(codexPermissions).length) await input.onEvent?.({ type: 'status', codexPermissions });
      assignment = new CodexAssignment(client, input, state.id, sessionRef, endpoint, status);
      if (status) {
        void status.settings(thread);
        for (const server of startupServers.values())
          void status.notification('mcpServer/startupStatus/updated', server, state.id);
        // Query once for a starting value. Later native notifications supply changes; the turn never waits here.
        void client.call('account/rateLimits/read', {}, 5_000)
          .then(result => status.accountLimits(result.rateLimits, true)).catch(() => {});
      }
      return await assignment.start(Array.isArray(state.turns) ? state.turns.map(object) : undefined);
    } catch (error) {
      await client?.close();
      await endpoint?.close();
      if (error instanceof Error && !(error as NodeJS.ErrnoException).code && !assignment?.attemptedTurn)
        throw Object.assign(error, { code: 'NOT_STARTED' });
      throw error;
    }
  }
}

class CodexAssignment {
  attemptedTurn = false;
  private turnId?: string;
  private finishing = false;
  private stopped = false;
  private lastReply = '';
  private serialized: Promise<void> = Promise.resolve();
  private readonly tracked = new Map<string, TrackedInput>();
  private readonly receipts = new Map<string, NativeInputReceipt>();
  private readonly followups: TrackedInput[] = [];
  private readonly approved = new Map<string, { toolName: string; toolCallId: string; input: RpcObject }>();
  private readonly pendingFileChanges = new Map<string, unknown>();
  private finish!: (report: WorkerReport) => void;
  readonly completion = new Promise<WorkerReport>((resolve) => {
    this.finish = resolve;
  });
  constructor(
    private readonly client: AppConnection,
    private readonly worker: WorkerStart,
    private readonly threadId: string,
    readonly sessionRef: string,
    private readonly endpoint?: WorkerMcpEndpoint,
    status?: CodexSessionStatus,
  ) {
    client.notification = (method, params) => {
      if (this.finishing) return;
      void status?.notification(method, params, this.threadId);
      if (params.threadId !== this.threadId) return;
      void this.schedule(() => this.observe(method, params)).catch((error) => this.end('failed', error));
    };
    client.serverRequest = (method, params, id) => this.request(method, params, id);
    client.disconnect = (error) => {
      void this.end('failed', error);
    };
  }
  private schedule<T>(op: () => Promise<T>): Promise<T> {
    const result = this.serialized.then(op);
    this.serialized = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  private track(value: WorkerInput, initial: boolean): TrackedInput {
    const intent = resolveInputDelivery(value.role ?? 'work', value.deliveryIntent);
    const entry: TrackedInput = {
      value,
      delivery: {
        requestedTiming: intent.timing,
        appliedTiming: initial ? 'start' : intent.timing,
        busy: !initial,
        wake: intent.wake,
        ...(value.nextAssignment ? { deferredToNextAssignment: true } : {}),
      },
    };
    this.tracked.set(value.id, entry);
    return entry;
  }
  private inputItem(entry: TrackedInput, withStartContext = false) {
    const value = entry.value;
    return textItem(
      renderInputContent(value.text, {
        ...value,
        inputId: value.id,
        presentation: inputPresentation({ inputId: value.id, role: value.role }),
        startContext: withStartContext ? this.worker.startContext : undefined,
      }),
    );
  }
  private async receipt(
    entry: TrackedInput,
    stage: NativeInputReceipt['stage'],
    previous?: WorkerInput['previousDelivery'],
  ) {
    const assignmentId = previous?.assignmentId ?? this.worker.assignmentId;
    const id = sha(JSON.stringify([this.sessionRef, assignmentId, entry.value.id, stage]));
    const prior = this.receipts.get(id);
    if (prior) return prior;
    const value: NativeInputReceipt = {
      id,
      taskId: this.worker.taskId,
      assignmentId,
      sessionRef: this.sessionRef,
      inputId: entry.value.id,
      // The rendered inputId identifies this native message from enqueue through consumption.
      // Codex assigns its own history item ID later; that belongs to nativeEntryId.
      nativeMessageId: entry.value.id,
      stage,
      delivery: previous ? previous.delivery : entry.delivery,
      at: new Date().toISOString(),
      ...(stage !== 'queued'
        ? { nativeEntryId: entry.itemId, evidence: stage === 'read' ? 'native_history' : 'turn_end' }
        : {}),
      ...(stage === 'covered' ? { coveredByEntryId: entry.turnId } : {}),
    };
    this.receipts.set(id, value);
    await this.worker.onInputReceipt?.(value);
    return value;
  }
  async start(history?: RpcObject[]): Promise<WorkerHandle> {
    const entries = (this.worker.initialInputs ?? []).map((value) => this.track(value, true));
    // Reconcile only uncertain sends. Historical reads belong to the assignment that originally sent them.
    const completedTurns = new Set<string>();
    for (const turn of history ?? []) {
      if (typeof turn.id !== 'string') continue;
      for (const item of Array.isArray(turn.items) ? turn.items.map(object) : [])
        await this.matchInput(item, turn.id, true);
      if (turn.status === 'completed') {
        completedTurns.add(turn.id);
        await this.cover(turn.id, true);
      }
    }
    const fresh = entries.filter((item) => !item.itemId);
    if (
      this.worker.sessionRef &&
      fresh.some((entry) => entry.value.previousDelivery) &&
      (!history ||
        history.some(
          (turn) =>
            typeof turn.id !== 'string' ||
            !Array.isArray(turn.items) ||
            (turn.itemsView !== undefined && turn.itemsView !== 'full'),
        ))
    )
      throw Error('Codex returned incomplete turn history; the earlier input delivery remains unresolved');
    if (
      fresh.length ||
      !entries.length ||
      entries.some((item) => !item.turnId || !completedTurns.has(item.turnId))
    ) {
      await this.schedule(() => this.startTurn(fresh, true));
    } else {
      await this.end('completed');
    }
    return {
      sessionRef: this.sessionRef,
      completion: this.completion,
      deliverInput: (value) => this.schedule(() => this.deliver(value)),
      addInput: async (text) => {
        await this.schedule(() => this.deliver({ id: randomUUID(), text }));
        return { delivery: 'queued' };
      },
      inputReceipts: () => [...this.receipts.values()],
      stop: () => this.stop(),
      dispose: () => this.stop(),
    };
  }
  private async startTurn(inputs: TrackedInput[], initial = false) {
    if (this.stopped || this.finishing) throw settled();
    await this.worker.beforeModelRequest?.();
    const fallback =
      this.worker.prompt ||
      (this.worker.startContext
        ? workerResumePrompt(this.worker.startContext)
        : 'Continue the unfinished work in this thread.');
    const content = inputs.length
      ? inputs.map((entry, index) => this.inputItem(entry, initial && index === 0))
      : [textItem(fallback)];
    this.attemptedTurn = true;
    const started = await this.client.call('turn/start', {
      threadId: this.threadId,
      input: content,
      model: this.worker.settings?.model,
      effort: this.worker.settings?.effort,
    });
    const turn = object(started.turn);
    if (typeof turn.id !== 'string') throw Error('Codex did not return a turn ID');
    this.turnId = turn.id;
    for (const entry of inputs) await this.receipt(entry, 'queued');
    await this.worker.onEvent?.({ type: 'started', nativeType: 'turn/started' });
  }
  private async deliver(value: WorkerInput) {
    if (this.stopped || this.finishing || !this.turnId) throw settled();
    const existing = this.tracked.get(value.id);
    if (existing) {
      if (JSON.stringify(existing.value) !== JSON.stringify(value)) throw Error('Conflicting Codex input');
      const latest = [...this.receipts.values()].filter((receipt) => receipt.inputId === value.id).at(-1);
      if (latest) return latest;
      throw Error('Previous Codex input delivery is unresolved');
    }
    const intent = resolveInputDelivery(value.role ?? 'work', value.deliveryIntent);
    if (value.role === 'reference' || intent.timing === 'passive') {
      throw Object.assign(new Error('Passive input is unavailable in Codex app-server'), {
        code: 'UNSUPPORTED_INPUT_DELIVERY',
      });
    }
    const tracked = this.track(value, false);
    if (value.nextAssignment) {
      // The Host owns this durable input. It will submit it in the next assignment.
      return await this.receipt(tracked, 'queued');
    }
    if (intent.timing === 'followup') {
      this.followups.push(tracked);
      return await this.receipt(tracked, 'queued');
    }
    await this.worker.beforeModelRequest?.();
    const expectedTurnId = this.turnId;
    let result: RpcObject;
    try {
      result = await this.client.call('turn/steer', {
        threadId: this.threadId,
        expectedTurnId,
        input: [this.inputItem(tracked)],
      });
    } catch (error) {
      if (/no active turn|turn.*(already completed|not active)|expected.*turn.*mismatch/i.test(String(error)))
        throw settled();
      throw error;
    }
    if (result.turnId !== expectedTurnId) throw Error('Codex steered an unexpected turn');
    return await this.receipt(tracked, 'queued');
  }
  private async matchInput(item: RpcObject, turnId: string, fromHistory = false) {
    if (item.type !== 'userMessage' || typeof item.id !== 'string' || !Array.isArray(item.content)) return;
    for (const part of item.content.map(object)) {
      if (part.type !== 'text' || typeof part.text !== 'string') continue;
      let parsed: RpcObject;
      try {
        parsed = object(JSON.parse(part.text));
      } catch {
        continue;
      }
      const entry = typeof parsed.inputId === 'string' && this.tracked.get(parsed.inputId);
      if (!entry || entry.value.nextAssignment) continue;
      const previous = fromHistory ? entry.value.previousDelivery : undefined;
      if (fromHistory && !previous) continue;
      if (
        entry.value.text !== parsed.text ||
        (!fromHistory && (entry.value.role === 'reference') !== (parsed.context === true))
      )
        throw Error('Conflicting Codex input in native history');
      entry.turnId = turnId;
      entry.itemId = item.id;
      if (!fromHistory) await this.receipt(entry, 'queued');
      await this.receipt(entry, 'read', previous);
    }
  }
  private async cover(turnId: string, fromHistory = false) {
    for (const input of this.tracked.values())
      if (input.turnId === turnId && input.itemId)
        await this.receipt(input, 'covered', fromHistory ? input.value.previousDelivery : undefined);
  }
  private async observe(method: string, params: RpcObject): Promise<void> {
    if (this.finishing) return;
    const turn = object(params.turn);
    const turnId = typeof params.turnId === 'string' ? params.turnId : turn.id;
    if (turnId !== this.turnId) return;
    const emit = this.worker.onEvent;
    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string')
      return void (await emit?.({
        type: 'text',
        nativeType: method,
        text: params.delta,
        ...(typeof params.itemId === 'string' && { nativeMessageId: params.itemId }),
      }));
    const item = object(params.item);
    if ((method === 'item/started' || method === 'item/completed') && typeof item.id === 'string') {
      if (item.type === 'userMessage') return this.matchInput(item, this.turnId!);
      if (item.type === 'agentMessage' && method === 'item/completed' && typeof item.text === 'string') {
        const phase = item.phase === 'commentary' ? 'commentary' : 'final_answer';
        if (phase === 'final_answer') this.lastReply = item.text;
        await emit?.({ type: 'reply', phase, nativeType: method, nativeMessageId: item.id, text: item.text });
      } else if (['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch'].includes(String(item.type))) {
        const changes = item.changes ?? this.pendingFileChanges.get(item.id);
        if (item.type === 'fileChange') {
          if (method === 'item/started') this.pendingFileChanges.set(item.id, item.changes);
          else this.pendingFileChanges.delete(item.id);
        }
        const toolName =
          item.type === 'mcpToolCall' ? `mcp__${item.server}__${item.tool}` : String(item.type);
        const paths = item.type === 'fileChange' && Array.isArray(item.changes)
          ? item.changes.map((change) => object(change).path).filter((path) => typeof path === 'string').join('\n')
          : undefined;
        await emit?.({
          type: method === 'item/started' ? 'tool_start' : 'tool_end',
          nativeType: method,
          toolCallId: item.id,
          toolName,
          ...(item.type === 'fileChange' && method === 'item/completed' && item.status === 'completed' && Array.isArray(changes) && {
            writtenFiles: changes.flatMap((entry) => {
              const change = object(entry);
              const kind = object(change.kind);
              const path = kind.move_path ?? kind.movePath ?? change.path;
              return ['add', 'update'].includes(String(kind.type)) && typeof path === 'string' ? [path] : [];
            }),
          }),
          ...(method === 'item/started'
            ? { input: item.arguments ?? item.command ?? item.query ?? paths }
            : {
                output: item.type === 'mcpToolCall' ? item.result : item.aggregatedOutput ?? item.status,
                isError: item.status === 'failed' || (typeof item.exitCode === 'number' && item.exitCode !== 0),
              }),
        });
        const call = this.approved.get(item.id);
        if (method === 'item/completed' && call) {
          this.approved.delete(item.id);
          await this.worker.afterToolCall?.({ ...call, content: [], isError: item.status === 'failed' });
        }
      } else if (item.type === 'contextCompaction') {
        await emit?.({
          type: 'status',
          nativeType: method,
          text: method === 'item/started' ? 'Compacting context' : 'Context compacted',
        });
      }
    }
    if (method !== 'turn/completed') return;
    if (turn.status === 'completed') await this.cover(this.turnId!);
    this.turnId = undefined;
    if (turn.status === 'completed' && !this.stopped && this.followups.length) {
      return this.startTurn(this.followups.splice(0));
    }
    const status =
      this.stopped || turn.status === 'interrupted'
        ? 'stopped'
        : turn.status === 'completed'
          ? 'completed'
          : 'failed';
    await this.end(
      status,
      status === 'failed' ? new Error(String(object(turn.error).message ?? 'Codex turn failed')) : undefined,
    );
  }
  private async request(method: string, params: RpcObject, id: string | number) {
    if (
      this.finishing ||
      this.stopped ||
      params.threadId !== this.threadId ||
      typeof params.turnId !== 'string' ||
      params.turnId !== this.turnId
    )
      throw Error('Inactive Codex request');
    const interactionId =
      'codex:' +
      sha(
        JSON.stringify([this.threadId, params.turnId, id, params.itemId, params.approvalId, method]),
      );
    if (method === 'item/tool/requestUserInput') {
      if (!Array.isArray(params.questions) || !this.worker.requestUi)
        throw Error('Unsupported Codex question');
      const answers: Record<string, { answers: string[] }> = Object.create(null);
      for (const q of params.questions.map(object)) {
        if (typeof q.id !== 'string' || typeof q.question !== 'string' || q.isSecret === true)
          throw Error('Unsupported Codex question');
        const options = Array.isArray(q.options) ? q.options.map(object) : [];
        const labels = options.map((option) => String(option.label));
        const freeText = q.isOther === true || !labels.length;
        const answer = await this.worker.requestUi({
          id: interactionId + ':' + q.id,
          kind: freeText ? 'input' : 'select',
          title: q.question,
          message: [
            q.header,
            ...options.map((opt) => [opt.label, opt.description].filter(Boolean).join(' — ')),
          ]
            .filter(Boolean)
            .join('\n'),
          ...(!freeText ? { options: labels } : {}),
        });
        if (typeof answer !== 'string' || (!freeText && !labels.includes(answer)))
          throw Error('Codex question not answered');
        answers[q.id] = { answers: [answer] };
      }
      return { answers };
    }
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
      if (typeof params.itemId !== 'string') return { decision: 'decline' };
      const action = codexOneTimeApproval(method, params, this.pendingFileChanges.get(params.itemId));
      if (!action) return { decision: 'decline' };
      const allowed = await this.worker.requestUi?.({
        kind: 'confirm',
        id: interactionId,
        title: action.toolName === 'write' ? 'Codex 请求应用本次文件修改' :
          action.toolName === 'network' ? 'Codex 请求本次网络访问' : 'Codex 请求执行命令',
        message: action.detail,
        permission: { tool: action.toolName, input: action.input },
      });
      if (allowed !== true || this.finishing || this.stopped || params.turnId !== this.turnId)
        return { decision: 'decline' };
      const invocation = {
        toolCallId: params.itemId,
        toolName: action.toolName,
        input: action.input,
      };
      await this.worker.beforeToolCall?.(invocation);
      this.approved.set(params.itemId, invocation);
      return { decision: 'accept' };
    }
    if (method === 'item/permissions/requestApproval') {
      const profile = object(params.permissions);
      const permissions = Object.fromEntries(Object.entries(profile).filter(([, value]) => value != null));
      const supported = Object.keys(permissions).length > 0 && Object.entries(permissions).every(
        ([area, details]) => (area === 'fileSystem' || area === 'network') && Object.keys(object(details)).length > 0,
      );
      if (!supported || typeof params.itemId !== 'string' || !params.itemId || typeof params.cwd !== 'string')
        return { permissions: {}, scope: 'turn' };
      const input = { cwd: params.cwd, permissions, scope: 'turn' };
      const allowed = await this.worker.requestUi?.({
        id: interactionId,
        kind: 'confirm',
        title: 'Codex 请求本回合的额外权限',
        message: [params.reason, JSON.stringify(input)].filter(value => typeof value === 'string').join('\n'),
        permission: { tool: 'request_permissions', input },
      });
      return {
        permissions: allowed === true && !this.finishing && !this.stopped && params.turnId === this.turnId ? permissions : {},
        scope: 'turn',
      };
    }
    throw Error('Unsupported Codex server method');
  }
  private async end(status: WorkerReport['status'], error?: unknown) {
    if (this.finishing) return;
    this.finishing = true;
    const cleanup = await Promise.allSettled([this.client.close(), this.endpoint?.close()]);
    const incomplete = cleanup.find((result) => result.status === 'rejected');
    this.finish({
      status: incomplete ? 'failed' : status,
      sessionRef: this.sessionRef,
      text: this.lastReply,
      ...(incomplete
        ? { error: 'Codex shutdown could not be confirmed' }
        : error
          ? { error: error instanceof Error ? error.message : String(error) }
          : {}),
    });
  }
  private async stop() {
    if (!this.finishing) {
      this.stopped = true;
      if (this.turnId)
        await this.client
          .call('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 3000)
          .catch(() => {});
      await this.end('stopped');
    }
    const report = await this.completion;
    if (report.error === 'Codex shutdown could not be confirmed') throw Error(report.error);
  }
}
