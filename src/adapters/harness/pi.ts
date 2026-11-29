import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  createAgentSession,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionFactory,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { createPiAgentResources, isolatedResources, piModelFiles, type PiAgentProfile } from './pi-resources.js';
import { createRouterUiContext } from './pi-ui.js';
import { PiInputInbox } from './pi-inputs.js';
import { workerResumePrompt } from './input-content.js';
import { modelFetchPayload, publicModelContent, publicModelPayload } from './pi-model-trace.js';
import { openWorkerMcp, type WorkerMcpEndpoint } from './worker-mcp.js';
import { observeWorkerSession } from './session-observation.js';
import { resolveInputDelivery } from '../../kernel/shared/input-delivery.js';
export type {
  PiAgentProfile,
  PiResourceManifest,
  PiSettingsOverrides,
  PiToolPolicy,
} from './pi-resources.js';
import type {
  HarnessAdapter,
  ModelTraceDetail,
  WorkerEvent,
  WorkerHandle,
  WorkerReport,
  WorkerStart,
  WorkerTool,
  WorkerInput,
} from './types.js';

export interface PiHarnessConfig {
  dataDir: string;
  provider?: string;
  model?: string;
  apiKey?: string;
  baseURL?: string;
  maxTokens?: number;
  /** Router model calls use an isolated profile. Task Workers use the native Pi agent runtime. */
  mode?: 'agent' | 'model';
  profile?: PiAgentProfile;
  /** Optional local native definitions. Defaults preserve Pi and extension-provided implementations. */
  nativeToolFactory?: (cwd: string) => ToolDefinition[];
}

/** Pi's MCP client returns the standard CallToolResult as the tool's structuredContent. */
function workerReceipt(content: unknown) {
  return (
    content as
      | {
          structuredContent?: { 'x-agent/replyId'?: string };
        }
      | undefined
  )?.structuredContent;
}

/** Install on an adapter-owned SDK runtime; the same path serves prompts and native summaries. */
export function installModelRequestBoundary(
  modelRuntime: ModelRuntime,
  beforeModelRequest?: () => Promise<void>,
  onModelTrace?: WorkerStart['onModelTrace'],
): void {
  // Extension event handlers catch errors and continue, so rejection belongs in real provider options.
  const streamSimple = modelRuntime.streamSimple.bind(modelRuntime);
  const controlledFetch = new Set([
    'openai-completions',
    'openai-responses',
    'anthropic-messages',
    'azure-openai-responses',
    'pi-messages',
    'openai-codex-responses',
  ]);
  modelRuntime.streamSimple = (requestModel, context, options) => {
    const identity = onModelTrace && {
      generationId: randomUUID(),
      api: requestModel.api,
      provider: requestModel.provider,
      model: requestModel.id,
    };
    let attempts = 0;
    const emit = (event: ModelTraceDetail) => {
      if (!identity || !onModelTrace) return;
      try {
        onModelTrace({ ...identity, ...event });
      } catch {
        /* A log sink cannot abort a model call. */
      }
    };
    const publicError = (error: unknown) =>
      (error instanceof Error ? error.message : String(error))
        .replace(/Bearer\s+[^\s"',}]+/gi, 'Bearer [redacted]')
        .replace(/((?:api[_-]?key|token)["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi, '$1[redacted]')
        .slice(0, 2048);
    const sender = options?.fetch ?? globalThis.fetch;
    const nativeTransport = !controlledFetch.has(requestModel.api) || options?.transport === 'websocket';
    const stream = nativeTransport
      ? streamSimple(requestModel, context, {
          ...options,
          onPayload: async (payload, model) => {
            const transformed = await options?.onPayload?.(payload, model);
            await beforeModelRequest?.();
            if (identity)
              emit({
                type: 'request',
                transport: 'sdk',
                attempt: ++attempts,
                payload: publicModelPayload(transformed ?? payload),
              });
            return transformed;
          },
        })
      : streamSimple(requestModel, context, {
          ...options,
          // This SDK uses the supplied transport for prompts, summaries and retries.
          // Check at the real send, not also during payload construction.
          fetch: async (...args) => {
            const payload = identity ? await modelFetchPayload(...args) : undefined;
            await beforeModelRequest?.();
            if (!identity) return sender(...args);
            const attempt = ++attempts;
            emit({ type: 'request', transport: 'http', attempt, payload });
            try {
              const response = await sender(...args);
              emit({ type: 'response', attempt, status: response.status });
              return response;
            } catch (error) {
              emit({ type: 'response', attempt, error: publicError(error) });
              throw error;
            }
          },
        });
    if (identity) {
      // result() observes the SDK's existing final-result promise without consuming or teeing its stream.
      void stream.result().then(
        (message) =>
          emit({
            type: 'completion',
            attempt: attempts,
            stopReason: message.stopReason,
            content: publicModelContent(message),
            usage: message.usage,
            responseId: message.responseId,
            ...(message.errorMessage ? { error: publicError(message.errorMessage) } : {}),
          }),
        (error) =>
          emit({
            type: 'completion',
            attempt: attempts,
            stopReason: 'error',
            content: [],
            error: publicError(error),
          }),
      );
    }
    return stream;
  };
}

/** Convert local tool callbacks to Pi's schema and native tool invocation contract. */
function piToolDefinitions(tools: WorkerTool[]): ToolDefinition[] {
  const names = new Set<string>();
  return tools.map((tool) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(tool.name) || names.has(tool.name)) {
      throw new Error(`Invalid or duplicate tool name: ${tool.name}`);
    }
    names.add(tool.name);
    if (tool.schema.type !== 'object') throw new Error(`Tool ${tool.name} requires an object schema`);
    return {
      name: tool.name,
      label: tool.name,
      description: tool.description,
      // Pi validates this JSON schema before execution. Tool implementations still validate their boundary.
      parameters: tool.schema as ToolDefinition['parameters'],
      execute: async (toolCallId, input, signal) => {
        signal?.throwIfAborted();
        const result = await tool.execute(input as Record<string, unknown>, signal, { toolCallId });
        return {
          content: [
            {
              type: 'text' as const,
              text: typeof result === 'string' ? result : JSON.stringify(result ?? null),
            },
          ],
          details: {},
        };
      },
    };
  });
}

export class PiHarness implements HarnessAdapter {
  readonly kind = 'pi';
  readonly capabilities = Object.freeze({
    persistentSession: true,
    queuedInput: true,
    inputSteer: true,
    inputFollowup: true,
    passiveContext: true,
    referenceWake: true,
    cooperativeStop: true,
    customTools: true,
    remoteTools: true,
    skills: true,
    extensions: true,
    mcp: true,
    nativeTools: true,
    memoryDelivery: true,
    perModelMemoryProof: false,
    sessionPortability: 'native files or host-prepared context; no universal live migration',
  });

  constructor(private readonly config: PiHarnessConfig) {}

  async start(input: WorkerStart): Promise<WorkerHandle> {
    if (!input.taskId || !input.assignmentId || (!input.startContext && !input.prompt.trim()))
      throw new Error('Task, Assignment and a prompt or Worker context are required');
    const workerMcp =
      this.config.mode !== 'model' && (input.tools?.length || input.requestMemory)
        ? await openWorkerMcp(input.tools ?? [], { requestMemory: input.requestMemory })
        : undefined;
    try {
      return await this.openSession(input, workerMcp);
    } catch (error) {
      await workerMcp?.close();
      throw error;
    }
  }

  private async openSession(input: WorkerStart, workerMcp?: WorkerMcpEndpoint): Promise<WorkerHandle> {
    const emit = (event: WorkerEvent) => input.onEvent?.(event);
    const taskKey = createHash('sha256').update(input.taskId).digest('hex');
    const sessionDir = resolve(this.config.dataDir, 'pi-sessions', taskKey);
    const runtimeDir = resolve(this.config.dataDir, 'pi-runtime');
    await Promise.all([mkdir(sessionDir, { recursive: true }), mkdir(runtimeDir, { recursive: true })]);
    let validatedRef: string | undefined;
    if (input.sessionRef) {
      const scoped = relative(sessionDir, resolve(input.sessionRef));
      if (!scoped || scoped.startsWith('..') || isAbsolute(scoped))
        throw new Error('Session reference is outside this task');
      try {
        validatedRef = await realpath(resolve(input.sessionRef));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT')
          throw Object.assign(new Error('The native Pi Session file is missing', { cause: error }), {
            code: 'SESSION_UNAVAILABLE',
          });
        throw error;
      }
      const actualScope = relative(await realpath(sessionDir), validatedRef);
      if (!actualScope || actualScope.startsWith('..') || isAbsolute(actualScope))
        throw new Error('Session reference resolves outside this task');
    }
    const mode = this.config.mode ?? 'agent';
    const managesAssignment = workerMcp && input.tools?.some((tool) => tool.name === 'report');
    const tools = mode === 'model' ? piToolDefinitions(input.tools ?? []) : [];
    const managedWork = new Map(
      piToolDefinitions(mode === 'agent' ? (input.managedWorkTools ?? []) : []).map((tool) => [
        tool.name,
        tool,
      ]),
    );
    const isManagedWork = (name: string): boolean => {
      const definition = managedWork.get(name);
      // Another installed extension can own the same name. Only our implementation journals its own work.
      return definition !== undefined && session.getToolDefinition(name) === definition;
    };
    const cwd = resolve(input.cwd ?? this.config.profile?.workspaceDir ?? process.cwd());
    const safeError = (error: unknown): string => {
      let value = error instanceof Error ? error.message : String(error);
      if (this.config.apiKey) value = value.replaceAll(this.config.apiKey, '[redacted]');
      return value.slice(0, 2048);
    };
    let nativeBoundaryError: string | undefined;
    const managementExtension: ExtensionFactory = (pi) => {
      if (input.requestUi && managesAssignment)
        pi.on('before_agent_start', (event) => {
          if (pi.getActiveTools().includes('ask_user'))
            return {
              systemPrompt: event.systemPrompt +
                "\n\nFor an interactive question, use this profile's ask_user extension and use its returned answer.",
            };
        });
      // Pi persists nested calls on the outer tool result. Keep accepted reply identities with it.
      const nestedReplies = new Map<string, Array<{ toolCallId: string; replyId: string }>>();
      pi.on('agent_end', () => nestedReplies.clear());
      pi.on('tool_call', async (event) => {
        if (isManagedWork(event.toolName)) return;
        try {
          await input.beforeToolCall?.(event);
        } catch (error) {
          if (
            (error as { code?: string }).code === 'NATIVE_INTERACTION_REQUIRED' &&
            (error as { disposition?: string }).disposition === 'rejected'
          )
            return { block: true, reason: safeError(error) };
          nativeBoundaryError = safeError(error);
          return { block: true, terminate: true, reason: nativeBoundaryError };
        }
      });
      pi.on('tool_result', async (event) => {
        try {
          if (!isManagedWork(event.toolName)) await input.afterToolCall?.(event);
        } catch (error) {
          // The native action already happened. Reporting cannot change its result.
          emit({
            type: 'error',
            text: `Native result reporting is pending: ${safeError(error)}. Do not repeat the action.`,
          });
        }
        if (!workerMcp) return;
        const children = nestedReplies.get(event.toolCallId) ?? [];
        nestedReplies.delete(event.toolCallId);
        const receipt =
          !event.isError && event.toolName === 'mcp__x_agent__report'
            ? workerReceipt(event.structuredContent)
            : undefined;
        if (event.parentToolCallId) {
          const replyId = receipt?.['x-agent/replyId'];
          if (replyId) children.push({ toolCallId: event.toolCallId, replyId });
          if (children.length)
            nestedReplies.set(event.parentToolCallId, [
              ...(nestedReplies.get(event.parentToolCallId) ?? []),
              ...children,
            ]);
        } else if (children.length) {
          const details =
            event.details && typeof event.details === 'object' && !Array.isArray(event.details)
              ? event.details
              : { nativeDetails: event.details };
          return { details: { ...details, 'x-agent/nestedReplies': children } };
        }
      });
    };
    const resources =
      mode === 'agent'
        ? await createPiAgentResources({
            cwd,
            dataDir: this.config.dataDir,
            profile: this.config.profile,
            appendSystemPrompt: input.systemPrompt,
            managementExtension,
            managedWorkExtension: managedWork.size
              ? (pi) => {
                  for (const tool of managedWork.values()) pi.registerTool(tool);
                }
              : undefined,
            workerMcp,
          })
        : undefined;
    if (resources) await input.onResources?.(resources.manifest);
    const resourceDir = resources?.manifest.agentDir ?? runtimeDir;
    const modelFiles = piModelFiles(resourceDir, this.config.dataDir);
    if (resources && modelFiles.deviceDir !== resourceDir &&
        !resources.settings.getDefaultProvider() && !resources.settings.getDefaultModel()) {
      const native = SettingsManager.create(cwd, modelFiles.deviceDir);
      resources.settings.applyOverrides({
        defaultProvider: native.getDefaultProvider(), defaultModel: native.getDefaultModel(),
      });
    }
    const modelRuntime = await ModelRuntime.create({
      authPath: modelFiles.authPath,
      modelsPath: resources ? modelFiles.modelsPath : null,
      allowModelNetwork: false,
    });
    if (input.beforeModelRequest || input.onModelTrace)
      installModelRequestBoundary(modelRuntime, input.beforeModelRequest, input.onModelTrace);
    const modelId = this.config.model ?? (this.config.baseURL ? resources?.settings.getDefaultModel() ?? 'deepseek-flash' : undefined);
    const provider = this.config.provider ?? resources?.settings.getDefaultProvider() ?? (this.config.baseURL ? 'deepseek' : undefined);
    if (this.config.apiKey && provider) await modelRuntime.setRuntimeApiKey(provider, this.config.apiKey);
    // Without an override, the SDK restores the Session model or selects its native default.
    const configuredModel = !modelId ? undefined : provider ? modelRuntime.getModel(provider, modelId)
      : (await modelRuntime.getAvailable()).find(candidate => candidate.id === modelId);
    if (modelId && !configuredModel) throw new Error(`Pi has no configured model ${provider ?? 'native'}/${modelId}`);
    const model = configuredModel && {
      ...configuredModel,
      ...(this.config.baseURL ? { baseUrl: this.config.baseURL } : {}),
      ...(this.config.maxTokens ? { maxTokens: this.config.maxTokens } : {}),
    };
    const manager = validatedRef ? SessionManager.open(validatedRef) : SessionManager.create(cwd, sessionDir);
    if (!validatedRef && input.startContext) {
      // Pi normally creates the file on the first user/assistant message. A typed
      // input can now start the Session itself and needs a durable read receipt immediately.
      const file = manager.getSessionFile()!;
      await writeFile(file, JSON.stringify(manager.getHeader()) + '\n', {
        flag: 'wx',
        mode: 0o600,
        flush: true,
      });
      manager.setSessionFile(file);
    }
    const effort = input.settings?.effort;
    const thinkingLevel =
      mode === 'model'
        ? 'off'
        : effort
          && model ? getSupportedThinkingLevels(model).find((level) => level === effort)
          : undefined;
    if (mode !== 'model' && effort && !thinkingLevel)
      throw new Error('Selected model does not provide that Pi thinking level');
    const { session } = await createAgentSession({
      cwd,
      agentDir: resources?.manifest.agentDir ?? runtimeDir,
      modelRuntime,
      model,
      ...(thinkingLevel && { thinkingLevel }),
      resourceLoader:
        resources?.loader ?? isolatedResources(input.systemPrompt ?? 'You are an X-Agent reasoning model.'),
      settingsManager:
        resources?.settings ??
        SettingsManager.inMemory({
          transport: 'sse',
          cacheWarming: 'off',
          retry: { enabled: true, maxRetries: 1 },
          compaction: { enabled: true },
        }),
      sessionManager: manager,
      ...(mode === 'model' ? { tools: tools.map((tool) => tool.name) } : {}),
      customTools: [...(mode === 'agent' ? (this.config.nativeToolFactory?.(cwd) ?? []) : []), ...tools],
    });
    const sessionRef = session.sessionFile;
    if (!sessionRef) {
      session.dispose();
      throw new Error('Pi did not create a persistent Session reference');
    }
    try {
      await input.onSessionReady?.(sessionRef);
      if (mode === 'agent')
        await session.bindExtensions({
          mode: 'rpc',
          uiContext: createRouterUiContext(session.extensionRunner.getUIContext(), input),
          onError: (error) => input.onEvent?.({ type: 'error', text: safeError(error.error) }),
        });
      if (managesAssignment) {
        const finishTurn = session.agent.finishTurn;
        session.agent.finishTurn = async (turn, signal) => {
          const decision = await finishTurn?.(turn, signal);
          // Pi drains steering after finishTurn. Leave its native extensions' queues untouched.
          if (decision?.action !== 'end') {
            const steering = inbox.unread().filter((pending) => pending.delivery?.appliedTiming === 'steer');
            for (const value of session.agent.steeringMode === 'all' ? steering : steering.slice(0, 1))
              await inbox.queue(session, value, 'steer');
          }
          return decision ?? undefined;
        };
      }
      if (workerMcp) {
        // Retain MCP reply identity when Pi projects the live result into Session history.
        const nativeAfterToolCall = session.agent.afterToolCall;
        session.agent.afterToolCall = async (call, signal) => {
          const changes = await nativeAfterToolCall?.(call, signal);
          if (call.isError || !call.toolCall.name.startsWith('mcp__x_agent__')) return changes;
          const receipt = workerReceipt(call.result.structuredContent);
          if (!receipt) return changes;
          return {
            ...changes,
            // The Session transcript retains details; structuredContent is only on the live result.
            details: { ...(changes?.details ?? call.result.details), ...receipt },
          };
        };
      }
    } catch (error) {
      await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
      throw error;
    }
    const historyLength = session.messages.length;
    let stopRequested = false;
    let disposed = false;
    let finished = false;
    let acceptingInputs = true;
    const lifetime = new AbortController();
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    let inputWake = deferred();
    const wake = () => {
      inputWake.resolve();
      inputWake = deferred();
    };
    const inbox = new PiInputInbox({
      taskId: input.taskId,
      assignmentId: input.assignmentId,
      sessionRef,
      manager,
      onReceipt: input.onInputReceipt,
      onCallbackError: (error) =>
        emit({ type: 'status', text: `Native input receipt retained for retry: ${safeError(error)}` }),
    });
    try {
      for (const value of input.initialInputs ?? [])
        inbox.enqueue(value, {
          startup: true,
          delivery: {
            requestedTiming: resolveInputDelivery(value.role ?? 'work', value.deliveryIntent).timing,
            appliedTiming: 'start',
            busy: false,
            wake: false,
          },
        });
    } catch (error) {
      await inbox.close();
      if (mode === 'agent') await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      session.dispose();
      throw error;
    }
    const sampleSession = () => observeWorkerSession(mode === 'agent' ? input.onSessionStatus : undefined, () => {
      const usage = session.getContextUsage();
      const callable = new Set([...session.getActiveToolNames(), ...session.getCallableToolNames()]);
      const servers = new Set<string>();
      for (const { name, namespace } of session.getAllTools()) {
        if (!callable.has(name) || !namespace?.name.startsWith('mcp__')) continue;
        servers.add(namespace.aliases?.[0] ?? namespace.name.slice('mcp__'.length));
      }
      const mcpServers = [...servers].sort().map(name => ({ name, status: 'tools_available' }));
      if (workerMcp && !servers.has('x_agent')) mcpServers.push({ name: 'x_agent', status: 'not_observed' });
      return {
        model: session.model?.id,
        reasoningEffort: session.thinkingLevel,
        mcpServers,
        ...(usage && { context: { windowTokens: usage.contextWindow,
          usedTokens: usage.tokens ?? undefined, usedPercent: usage.percent ?? undefined,
          basis: usage.tokens !== null ? 'estimate' : undefined } }),
      };
    });
    const unsubscribe = session.subscribe((event) => {
      if (event.type === 'agent_start') {
        // Pi finishes before_agent_start (including direct MCP discovery) before this event.
        void sampleSession();
      } else if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
        emit({ type: 'text', nativeType: event.type, text: event.assistantMessageEvent.delta });
      } else if (event.type === 'tool_execution_start') {
        emit({ type: 'tool_start', nativeType: event.type, toolCallId: event.toolCallId, toolName: event.toolName, input: event.args });
      } else if (event.type === 'tool_execution_end') {
        emit({ type: 'tool_end', nativeType: event.type, toolCallId: event.toolCallId, toolName: event.toolName,
          output: event.result, isError: event.isError });
      } else if (event.type === 'compaction_start' || event.type === 'compaction_end') {
        emit({ type: 'status', nativeType: event.type, text: event.type === 'compaction_start' ? 'Compacting context' : 'Context compaction finished' });
        if (event.type === 'compaction_end') void sampleSession();
      } else if (event.type === 'agent_settled') {
        void sampleSession();
        emit({ type: 'status', nativeType: event.type, text: 'native idle' });
      } else if (event.type === 'turn_end') {
        if (event.message.role === 'assistant') {
          inbox.turnEnded(event.message);
          const nativeMessageId = inbox.nativeEntryId(event.message);
          const text = event.message.content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n');
          if (text && nativeMessageId && ['stop', 'toolUse'].includes(event.message.stopReason))
            emit({ type: 'reply', phase: event.message.stopReason === 'stop' ? 'final_answer' : 'commentary',
              nativeType: 'turn_end', nativeMessageId, text });
        }
      }
    });
    let cleanupPromise: Promise<void> | undefined;
    const cleanup = (): Promise<void> =>
      (cleanupPromise ??= (async () => {
        try {
          if (mode === 'agent')
            await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
        } finally {
          try {
            await inbox.close();
          } finally {
            unsubscribe();
            session.dispose();
            await workerMcp?.close();
          }
        }
      })());
    const deliver = async (value: WorkerInput) => {
      if (!acceptingInputs || finished || stopRequested || disposed)
        throw Object.assign(
          new Error('Assignment is no longer accepting input; resume its Session in a new Assignment'),
          {
            code: 'INPUT_DELIVERY_SETTLED',
          },
        );
      const intent = resolveInputDelivery(value.role ?? 'work', value.deliveryIntent);
      const busy = session.isStreaming;
      const receipt = inbox.enqueue(value, {
        delivery: {
          ...(value.nextAssignment ? { deferredToNextAssignment: true } : {}),
          requestedTiming: intent.timing,
          appliedTiming: value.nextAssignment
            ? 'followup'
            : busy
              ? intent.timing
              : intent.wake
                ? 'start'
                : 'passive',
          busy,
          wake: intent.wake,
        },
      });
      if (receipt.stage === 'queued' && !value.nextAssignment) {
        const row = inbox.unread().find((item) => item.id === value.id);
        if (row && (busy || !intent.wake) && !(managesAssignment && busy && intent.timing === 'steer'))
          await inbox.queue(session, row, busy ? intent.timing : 'passive');
        // Passive context must not release a held idle Session or create a new model turn.
        if (intent.wake) wake();
      }
      return inbox
        .receipts()
        .filter((item) => item.inputId === value.id)
        .at(-1)!;
    };
    const completion = Promise.resolve().then(async (): Promise<WorkerReport> => {
      emit({ type: 'started', text: session.model ? `${session.model.provider}/${session.model.id}` : undefined });
      void sampleSession();
      let error: string | undefined;
      try {
        const pending = inbox.unread();
        if (input.startContext && pending.length) {
          const firstWork = pending.findIndex((value) => value.role !== 'reference');
          const trigger = firstWork >= 0 ? firstWork : 0;
          // Pi places the trigger before its nextTurn queue. Preserve source order,
          // including references that were received before the first work input.
          for (const value of pending.slice(0, trigger)) await inbox.queue(session, value, 'passive');
          for (const value of pending.slice(trigger + 1)) await inbox.queue(session, value, 'nextTurn');
          if (!stopRequested) await inbox.queue(session, pending[trigger]!, 'start', input.startContext);
        } else {
          for (const value of pending) await inbox.queue(session, value, 'nextTurn');
          if (!stopRequested)
            await session.prompt(input.startContext ? workerResumePrompt(input.startContext) : input.prompt, {
              expandPromptTemplates: !input.startContext && mode === 'agent',
            });
        }
        while (!stopRequested) {
          const awakened = inputWake.promise;
          await session.waitForIdle();
          // Native writes and receipt callbacks have different clocks. Drain durable
          // receipt delivery before asking the work registry whether the parent can
          // finish; otherwise a queued wake can busy-spin and starve its own fs ack.
          await inbox.flush();
          const last = session.messages.findLast((message) => message.role === 'assistant');
          if (
            nativeBoundaryError ||
            (last?.role === 'assistant' && ['error', 'aborted'].includes(last.stopReason))
          )
            break;
          const unread = inbox.unread();
          if (unread.length) {
            const waking = unread.filter(
              (value) => resolveInputDelivery(value.role ?? 'work', value.deliveryIntent).wake,
            );
            for (const value of unread.filter((value) => !waking.includes(value)))
              await inbox.queue(session, value, 'passive');
            if (waking.length) {
              for (const value of waking.slice(1)) await inbox.queue(session, value, 'nextTurn');
              await inbox.queue(session, waking[0]!, 'start');
              continue;
            }
          }
          if (!input.whenIdle) break;
          const look = new AbortController();
          const signal = AbortSignal.any([lifetime.signal, look.signal]);
          let abort!: () => void;
          const stopped = new Promise<boolean>((resolve) => {
            abort = () => resolve(false);
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
          });
          let again: boolean;
          try {
            again = await Promise.race([input.whenIdle(signal), awakened.then(() => true), stopped]);
          } finally {
            look.abort();
            signal.removeEventListener('abort', abort);
          }
          if (
            !again &&
            !inbox
              .unread()
              .some((value) => resolveInputDelivery(value.role ?? 'work', value.deliveryIntent).wake)
          )
            break;
        }
        acceptingInputs = false;
        await inbox.flush();
        const messages = session.messages;
        const last = [...messages].reverse().find((message) => message.role === 'assistant');
        if (last?.role === 'assistant' && (last.stopReason === 'error' || last.stopReason === 'aborted')) {
          error = last.errorMessage ?? `Model stopped: ${last.stopReason}`;
        }
        error = nativeBoundaryError ?? error;
      } catch (cause) {
        error = safeError(cause);
      } finally {
        acceptingInputs = false;
        finished = true;
      }
      const status: WorkerReport['status'] = stopRequested ? 'stopped' : error ? 'failed' : 'completed';
      const usage = session.messages.slice(historyLength).reduce(
        (sum, message) => {
          if (message.role === 'assistant') {
            sum.modelResponses++;
            sum.input += message.usage.input;
            sum.output += message.usage.output;
            sum.cacheRead += message.usage.cacheRead;
            sum.cacheWrite += message.usage.cacheWrite;
            sum.totalTokens += message.usage.totalTokens;
            sum.cost += message.usage.cost.total;
          }
          return sum;
        },
        { input: 0, output: 0, totalTokens: 0, cost: 0, cacheRead: 0, cacheWrite: 0, modelResponses: 0 },
      );
      emit({
        type: error && status !== 'stopped' ? 'error' : 'settled',
        text: error ? safeError(error) : status,
      });
      await cleanup();
      return {
        status,
        text: session.getLastAssistantText() ?? '',
        sessionRef,
        ...(error ? { error: safeError(error) } : {}),
        usage,
      };
    });
    return {
      sessionRef,
      completion,
      inputReceipts: () => inbox.receipts(),
      deliverInput: deliver,
      addInput: async (text) => {
        await deliver({ id: `native-input:${randomUUID()}`, text });
        emit({ type: 'input', text, delivery: 'queued' });
        return { delivery: 'queued' };
      },
      stop: async () => {
        stopRequested = true;
        lifetime.abort();
        wake();
        await session.abort();
      },
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        if (!finished) {
          stopRequested = true;
          lifetime.abort();
          wake();
          await session.abort();
        }
        await cleanup();
      },
    };
  }
}
