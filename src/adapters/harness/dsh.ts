import { randomUUID, createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { mkdir, readFile, writeFile, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HarnessClient } from '@deepseek-ai/dsh-sdk-client';
import { getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import type { DshAgentProfile } from './dsh-types.js';
import { dshManagementPlugin } from './dsh-plugin.js';
import { openWorkerMcp } from './worker-mcp.js';
import { observeWorkerSession } from './session-observation.js';
import type {
  HarnessAdapter,
  NativeInputReceipt,
  NativeWorkReceipt,
  WorkerHandle,
  WorkerReport,
  WorkerSessionStatus,
  WorkerStart,
  WorkerInput,
} from './types.js';
import { resolveInputDelivery } from '../../kernel/shared/input-delivery.js';

export interface DshHarnessConfig {
  dataDir: string;
  provider?: string;
  model?: string;
  apiKey?: string;
  baseURL?: string;
  maxTokens?: number;
  profile?: DshAgentProfile;
}
interface NativeObservation {
  status: string;
  sessionStatus?: WorkerSessionStatus;
  lastText: string;
  failure?: string;
  receipts: NativeInputReceipt[];
  work: NativeWorkReceipt[];
  replies?: NativeReply[];
}
interface NativeReply {
  assignmentId: string;
  nativeMessageId: string;
  text: string;
  at: string;
}
const delay = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** Official DSH SDK process + a deployment-local native service bridge; no replacement Agent Loop. */
export class DshHarness implements HarnessAdapter {
  readonly kind = 'dsh';
  readonly capabilities = Object.freeze({
    persistentSession: true,
    queuedInput: true,
    inputSteer: true,
    inputFollowup: true,
    passiveContext: true,
    referenceWake: true,
    cooperativeStop: true,
    customTools: true,
    skills: true,
    nativeTools: true,
    extensions: true,
    backgroundWork: true,
    subagents: true,
    memoryDelivery: true,
    perModelMemoryProof: false,
  });
  constructor(private readonly config: DshHarnessConfig) {}
  async start(input: WorkerStart): Promise<WorkerHandle> {
    if (!input.taskId || !input.assignmentId || (!input.startContext && !input.prompt.trim()))
      throw new Error('Task, Assignment and a prompt or structured start context are required');
    const profile = this.config.profile ?? {};
    const profileName = profile.profile ?? 'sdk';
    const taskKey = createHash('sha256').update(input.taskId).digest('hex');
    const folder = resolve(this.config.dataDir, 'dsh-sessions', taskKey);
    const cwd = resolve(input.cwd ?? profile.workspaceDir ?? process.cwd());
    await Promise.all([mkdir(folder, { recursive: true }), mkdir(cwd, { recursive: true })]);
    let sessionId = `x-agent-${randomUUID()}`,
      sessionRef = join(folder, `${sessionId}.json`);
    const dshHome = resolve(profile.dshHome ?? join(this.config.dataDir, 'dsh-home'));
    if (input.sessionRef) {
      const location = relative(folder, resolve(input.sessionRef));
      if (!location || location.startsWith('..') || isAbsolute(location))
        throw new Error('DSH Session reference is outside this Task');
      let old: { taskId: string; sessionId: string; dshHome: string };
      try {
        sessionRef = await realpath(input.sessionRef);
        old = JSON.parse(await readFile(sessionRef, 'utf8')) as typeof old;
      } catch (error) {
        if ((error as { code?: string }).code === 'ENOENT')
          throw Object.assign(new Error('The native DSH Session locator is unavailable'), {
            code: 'SESSION_UNAVAILABLE',
          });
        throw error;
      }
      if (old.taskId !== input.taskId || old.dshHome !== dshHome)
        throw new Error('DSH Session ownership or home changed');
      sessionId = old.sessionId;
      try {
        const sidecar = JSON.parse(await readFile(sessionRef + '.state.json', 'utf8')) as {
          work: NativeWorkReceipt[];
        };
        if (sidecar.work.some((record) => !['completed', 'failed', 'stopped'].includes(record.state))) {
          throw Object.assign(
            new Error(
              'The original DSH runtime owns unresolved native work; use a recovery package after execution reconciliation',
            ),
            { code: 'SESSION_UNAVAILABLE' },
          );
        }
      } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
      }
    }
    const launchDir = join(folder, `launch-${randomUUID()}`);
    await mkdir(launchDir, { recursive: true });
    const token = randomUUID() + randomUUID();
    let receipts: NativeInputReceipt[] = [],
      work: NativeWorkReceipt[] = [];
    let stopped = false,
      disposed = false,
      settled = false,
      accepting = true;
    let stopAttempt: Promise<void> | undefined;
    let deliveryVersion = 0;
    const deliveries = new Set<Promise<NativeInputReceipt>>();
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
    const controller = new AbortController();
    const seenReceipts = new Set<string>(),
      seenWork = new Map<string, string>();
    // The native plugin can announce a child, prepare it, and reconcile it via observe().
    // Only publish each changed fact once. A failed callback stays eligible for reconciliation.
    let workDelivery = Promise.resolve();
    const publishWork = (item: NativeWorkReceipt) => {
      const send = workDelivery.then(async () => {
        const fingerprint = JSON.stringify(item);
        if (seenWork.get(item.id) === fingerprint) return;
        await input.onWork?.(item);
        seenWork.set(item.id, fingerprint);
      });
      workDelivery = send.catch(() => {});
      return send;
    };
    const seenReplies = new Map<string, string>();
    const observedTools = new Set<string>();
    const pendingReplies = new Map<string, NativeReply>();
    const sessionMcp = new Map<string, Promise<Awaited<ReturnType<typeof openWorkerMcp>>>>();
    const mcpFor = (nativeSession: string) => {
      const child = work.find(
        (record) => record.kind === 'subagent' && record.ref === nativeSession && record.state === 'active',
      );
      if (nativeSession !== sessionId && !child)
        throw new Error('No active native Worker owns this MCP connection');
      let connection = sessionMcp.get(nativeSession);
      if (!connection) {
        const tools = (input.tools ?? []).filter(
          (tool) => !child || !['report', 'input_handback'].includes(tool.name),
        );
        const requestMemory = child
          ? input.requestMemory && input.requestMemoryForRecipient
            ? (query: string, purpose: string) => input.requestMemoryForRecipient!(query, purpose, child.id)
            : undefined
          : input.requestMemory;
        connection = openWorkerMcp(tools, { requestMemory });
        sessionMcp.set(nativeSession, connection);
      }
      return connection;
    };
    const closeSessionMcp = async (nativeSession: string) => {
      const pending = sessionMcp.get(nativeSession);
      sessionMcp.delete(nativeSession);
      if (pending) await (await pending).close();
    };
    let replyDelivery = Promise.resolve();
    const recordReply = async (reply: NativeReply) => {
      if (reply.assignmentId !== input.assignmentId) return;
      if (!reply.nativeMessageId?.startsWith(sessionId + ':') || typeof reply.text !== 'string')
        throw new Error('Native reply does not belong to this Session');
      const seen = seenReplies.get(reply.nativeMessageId);
      if (seen !== undefined && seen !== reply.text)
        throw new Error('Native reply identity conflicts with its recorded content');
      const pending = pendingReplies.get(reply.nativeMessageId);
      if (pending && pending.text !== reply.text)
        throw new Error('Native reply identity conflicts with its pending content');
      if (seen === undefined) pendingReplies.set(reply.nativeMessageId, reply);
      replyDelivery = replyDelivery
        .catch(() => {})
        .then(async () => {
          for (const candidate of pendingReplies.values()) {
            await input.onEvent?.({
              type: 'reply',
              phase: 'final_answer',
              nativeType: 'turn/end',
              nativeMessageId: candidate.nativeMessageId,
              text: candidate.text,
            });
            seenReplies.set(candidate.nativeMessageId, candidate.text);
            pendingReplies.delete(candidate.nativeMessageId);
          }
        });
      await replyDelivery;
    };
    const redact = (error: unknown) => {
      let text = error instanceof Error ? error.message : String(error);
      if (this.config.apiKey) text = text.replaceAll(this.config.apiKey, '[redacted]');
      return text.replaceAll(token, '[redacted]').slice(0, 3000);
    };
    const prefixCall = (call: Record<string, unknown>, nativeSession: string) =>
      ({
        ...call,
        toolCallId: nativeSession === sessionId ? call.toolCallId : `${nativeSession}:${call.toolCallId}`,
      }) as Parameters<NonNullable<WorkerStart['beforeToolCall']>>[0];
    const host = createServer(async (request, response) => {
      try {
        if (request.headers.authorization !== `Bearer ${token}`) {
          response.writeHead(401);
          response.end('{}');
          return;
        }
        let raw = '';
        for await (const part of request) {
          raw += part;
          if (Buffer.byteLength(raw) > 4_000_000) throw new Error('Native bridge payload too large');
        }
        const body = JSON.parse(raw) as Record<string, any>;
        let value: unknown;
        if (body.kind === 'before_model') {
          await input.beforeModelRequest?.();
          if (body.sessionId === sessionId && body.sessionStatus)
            void observeWorkerSession(input.onSessionStatus, () => body.sessionStatus);
        } else if (body.kind === 'visible_text') {
          if (body.sessionId !== sessionId || typeof body.text !== 'string')
            throw new Error('DSH text does not belong to this Session');
          await input.onEvent?.({ type: 'text', nativeType: 'text-delta', text: body.text });
        } else if (body.kind === 'before_tool') {
          const call = prefixCall(body.call, body.sessionId);
          await input.beforeToolCall?.(call);
          if (body.sessionId === sessionId)
            await input.onEvent?.({ type: 'tool_start', nativeType: 'tools/pre-execute', toolName: call.toolName,
              toolCallId: call.toolCallId, input: call.input });
        } else if (body.kind === 'after_tool') {
          await input.afterToolCall?.(
            prefixCall(body.call, body.sessionId) as Parameters<NonNullable<WorkerStart['afterToolCall']>>[0],
          );
          const call = body.call;
          if (body.sessionId === sessionId && !observedTools.has(call.toolCallId)) {
            observedTools.add(call.toolCallId);
            await input.onEvent?.({ type: 'tool_end', nativeType: 'tools/post-execute', toolName: call.toolName,
              toolCallId: call.toolCallId, isError: !!call.isError,
              output: call.toolName === 'mcp__x_agent__report' ? call.structuredContent : call.content });
          }
        } else if (body.kind === 'unverified_permission') {
          await input.onEvent?.({
            type: 'status', nativeType: 'approval/rejected', toolName: body.toolName,
            ...(body.callId && { toolCallId: prefixCall({ toolCallId: body.callId }, body.sessionId).toolCallId }),
            text: 'DSH 权限请求已拒绝：无法从当前原生工具调用核对实际参数。',
          });
        } else if (body.kind === 'ui') {
          if (!input.requestUi) throw new Error('Native DSH interaction requires the Router');
          const pending = new AbortController();
          const onClose = () => {
            if (!response.writableEnded) pending.abort();
          };
          response.once('close', onClose);
          if (response.destroyed) onClose();
          try {
            value = await input.requestUi(body.request, pending.signal);
          } finally {
            response.off('close', onClose);
          }
        } else if (body.kind === 'open_mcp') {
          const { url, headers } = await mcpFor(body.sessionId);
          value = { url, headers };
        } else if (body.kind === 'close_mcp') {
          await closeSessionMcp(body.sessionId);
        } else if (body.kind === 'work') {
          const record = body.work as NativeWorkReceipt;
          work = [...work.filter((old) => old.id !== record.id), record];
          await publishWork(record);
        } else if (body.kind === 'input_receipt') {
          const receipt = body.receipt as NativeInputReceipt;
          receipts = [...receipts.filter((old) => old.id !== receipt.id), receipt];
          if (!seenReceipts.has(receipt.id)) {
            await input.onInputReceipt?.(receipt);
            seenReceipts.add(receipt.id);
          }
        } else if (body.kind === 'reply') {
          await recordReply(body.reply as NativeReply);
        } else if (body.kind === 'prepare_child') {
          const record = body.work as NativeWorkReceipt;
          work = [...work.filter((old) => old.id !== record.id), record];
          await publishWork(record);
          value = (await input.prepareSubagent?.(record, String(body.prompt))) ?? [];
        } else throw new Error('Unknown native bridge operation');
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ value: value ?? null }));
      } catch (error) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: redact(error), code: (error as { code?: string }).code }));
      }
    });
    await new Promise<void>((done, reject) => {
      host.once('error', reject);
      host.listen(0, '127.0.0.1', done);
    });
    const address = host.address();
    if (!address || typeof address === 'string') throw new Error('No native Host bridge address');
    const require = createRequire(import.meta.resolve('@deepseek-ai/dsh-sdk-client'));
    const pluginFile = join(launchDir, 'management.mjs'),
      configFile = join(launchDir, 'config.json'),
      readyFile = join(launchDir, 'ready.json'),
      patchFile = join(launchDir, 'management.patch.json');
    const provider =
      this.config.provider === 'deepseek'
        ? 'deepseek-official'
        : (this.config.provider ?? (this.config.baseURL ? 'deepseek-official' : undefined));
    const directDeepSeek = !provider || provider === 'deepseek-official';
    const model =
      directDeepSeek && this.config.model === 'deepseek-flash'
        ? 'deepseek-v4-flash'
        : (this.config.model ?? (this.config.baseURL ? 'deepseek-v4-flash' : undefined));
    await writeFile(pluginFile, dshManagementPlugin, { mode: 0o600 });
    await writeFile(
      configFile,
      JSON.stringify({
        taskId: input.taskId,
        assignmentId: input.assignmentId,
        cwd,
        sessionId,
        sessionRef,
        stateFile: sessionRef + '.state.json',
        observeSessionStatus: !!input.onSessionStatus,
        readyFile,
        provider,
        model,
        maxTokens: this.config.maxTokens,
        bridgeUrl: `http://127.0.0.1:${address.port}`,
        llmModule: pathToFileURL(require.resolve('@deepseek-ai/dsh-llm')).href,
        persistenceModule: pathToFileURL(require.resolve('@deepseek-ai/dsh-session-persistence')).href,
        mcpClientModule: pathToFileURL(require.resolve('@deepseek-ai/dsh-mcp-client')).href,
        ...(profileName === 'sdk' && input.requestUi && {
          askUserModule: pathToFileURL(require.resolve('@deepseek-ai/dsh-tool-ask-user')).href,
        }),
        sandboxPolicyModule: pathToFileURL(require.resolve('@deepseek-ai/dsh-sandbox-policy')).href,
        approvalModule: pathToFileURL(require.resolve('@deepseek-ai/dsh-user-approval')).href,
        permissionPreset: profile.permissionPreset,
        hasUserInterface: !!input.requestUi,
        systemPrompt: input.systemPrompt,
        hasWorkerMcp: !!(input.tools?.length || input.requestMemory),
        resume: !!input.sessionRef,
      }),
      { mode: 0o600 },
    );
    const catalogRoute = provider && !directDeepSeek && getBuiltinProviders().some(id => id === provider);
    const keyEnv = directDeepSeek ? 'DEEPSEEK_API_KEY' : 'X_AGENT_DSH_MODEL_KEY';
    // Keep managed Session files in their original home. The default Worker can
    // use the device user's native DSH sign-in without copying its credentials.
    const nativeHome = resolve(process.env.DSH_HOME || join(homedir(), '.dsh'));
    const useNativeCredentials = dshHome === resolve(this.config.dataDir, 'dsh-home') &&
      !existsSync(join(dshHome, '.credentials.yaml')) && nativeHome !== dshHome &&
      (existsSync(join(nativeHome, '.credentials.yaml')) || existsSync(join(nativeHome, '.env')));
    const patch: unknown[] = [
      ...(useNativeCredentials ? [{id: 'credentials', config: { dshHome: nativeHome }}] : []),
      ...(catalogRoute ? [{
        id: 'llm-pi-ai',
        config: { providers: { [provider]: {
          ...(this.config.apiKey && { apiKeyEnv: keyEnv }),
          ...(this.config.baseURL && { baseURL: this.config.baseURL }),
        } } },
      }] : []),
      ...(directDeepSeek && this.config.baseURL
        ? [{ id: 'llm-deepseek', config: { apiKeyEnv: 'DEEPSEEK_API_KEY', baseURL: this.config.baseURL } }]
        : []),
      ...(profile.skillPaths
        ? [{ id: 'skill-filesystem', config: { dshHome, customSkillDirs: profile.skillPaths } }]
        : []),
      { id: 'tool-jobs', config: { completionDelivery: 'wakeup' } },
      // The native journal contains private source references and task authorization.
      { id: 'session-log-deepseek', config: { enabled: false } },
      ...(profile.pluginPaths?.length
        ? [
            {
              insert: profile.pluginPaths.map((file, index) => ({
                id: `x-agent-profile-plugin-${index}`,
                name: file,
              })),
            },
          ]
        : []),
      { insert: [{ id: 'x-agent-worker-management', name: pluginFile }] },
    ];
    await writeFile(patchFile, JSON.stringify(patch), { mode: 0o600 });
    const client = new HarnessClient({
      profile: profileName,
      patches: [...(profile.patchPaths ?? []), patchFile],
      dshHome,
      processCwd: cwd,
      env: {
        ...process.env,
        ...(this.config.apiKey ? { [keyEnv]: this.config.apiKey } : {}),
        X_AGENT_DSH_CONFIG: configFile,
        X_AGENT_DSH_TOKEN: token,
      },
      initializeTimeoutMs: profile.initializeTimeoutMs ?? 30_000,
      shutdownTimeoutMs: 1500,
    });
    let nativeUrl = '';
    const native = async <T>(method: string, payload: unknown = {}): Promise<T> => {
      const response = await fetch(`${nativeUrl}/${method}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(method === 'wait' ? 24 * 60 * 60_000 : 60_000),
      });
      const result = (await response.json()) as { value: T; error?: string; code?: string };
      if (!response.ok)
        throw Object.assign(new Error(result.error ?? 'Native DSH operation failed'), { code: result.code });
      return result.value;
    };
    const record = async (observation: NativeObservation) => {
      if (observation.sessionStatus && Object.keys(observation.sessionStatus).length)
        void observeWorkerSession(input.onSessionStatus, () => observation.sessionStatus);
      receipts = observation.receipts;
      work = observation.work;
      for (const receipt of receipts)
        if (!seenReceipts.has(receipt.id)) {
          await input.onInputReceipt?.(receipt);
          seenReceipts.add(receipt.id);
        }
      for (const item of work) await publishWork(item);
      for (const reply of observation.replies ?? []) await recordReply(reply);
    };
    try {
      // The SDK handshake requires a default route for its own control Session;
      // the managed Session below receives only explicit deployment overrides.
      await client.initialize({
        cwd,
        provider: provider ?? 'deepseek-official',
        model: model ?? 'deepseek-v4-flash',
        ...(this.config.maxTokens ? { maxTokens: this.config.maxTokens } : {}),
      });
      const until = Date.now() + (profile.initializeTimeoutMs ?? 30_000);
      while (!nativeUrl && Date.now() < until) {
        try {
          nativeUrl = (JSON.parse(await readFile(readyFile, 'utf8')) as { url: string }).url;
        } catch {
          await delay(30);
        }
      }
      if (!nativeUrl) throw new Error('DSH management plugin did not initialize');
      await record(await native<NativeObservation>('bind'));
      if (!input.sessionRef)
        await writeFile(
          sessionRef,
          JSON.stringify({ taskId: input.taskId, sessionId, dshHome, harness: 'dsh' }),
          { mode: 0o600, flag: 'wx', flush: true },
        );
      await input.onSessionReady?.(sessionRef);
      const resources = await native<{ skills: Array<{ name: string; filePath: string; baseDir: string }> }>(
        'resources',
      );
      await input.onResources?.({
        cwd,
        agentDir: dshHome,
        skills: resources.skills,
        contextFiles: [],
        extensions: profile.pluginPaths ?? [],
        prompts: [],
        diagnostics: [],
      });
    } catch (error) {
      await client.close().catch(() => {});
      await Promise.allSettled([...sessionMcp.keys()].map(closeSessionMcp));
      host.closeAllConnections();
      await new Promise<void>((done) => host.close(() => done()));
      throw error;
    }
    let cleanup: Promise<void> | undefined;
    const close = () =>
      (cleanup ??= (async () => {
        try {
          await client.close();
        } finally {
          await Promise.allSettled([...sessionMcp.keys()].map(closeSessionMcp));
          host.closeAllConnections();
          await new Promise<void>((done) => host.close(() => done()));
        }
      })());
    const deliver = (value: WorkerInput & { quiet?: boolean }): Promise<NativeInputReceipt> => {
      if (!accepting || settled || stopped)
        return Promise.reject(
          Object.assign(new Error('Worker no longer accepts inputs'), {
            code: 'INPUT_DELIVERY_SETTLED',
          }),
        );
      const intent = resolveInputDelivery(value.role ?? 'work', value.deliveryIntent);
      deliveryVersion++;
      const delivery = (async () => {
        const receipt = await native<NativeInputReceipt>('input', { ...value, deliveryIntent: intent });
        await record(await native<NativeObservation>('observe'));
        if (!value.quiet && intent.wake && !receipt.delivery?.deferredToNextAssignment) wake();
        return receipt;
      })();
      deliveries.add(delivery);
      void delivery.finally(() => deliveries.delete(delivery)).catch(() => {});
      return delivery;
    };
    const completion = Promise.resolve().then(async (): Promise<WorkerReport> => {
      input.onEvent?.({ type: 'started', text: [provider, model].filter(Boolean).join('/') || undefined });
      let observation: NativeObservation | undefined, error: string | undefined;
      try {
        if (input.startContext) {
          await record(
            await native<NativeObservation>('start', {
              inputs: input.initialInputs ?? [],
              context: input.startContext,
            }),
          );
        } else {
          for (const value of input.initialInputs ?? []) await deliver({ ...value, quiet: true });
          await deliver({ id: `x-agent-brief:${input.assignmentId}`, text: input.prompt });
        }
        for (;;) {
          const before = deliveryVersion;
          const awakened = inputWake.promise;
          observation = await native<NativeObservation>('wait');
          await record(observation);
          if (stopped || observation.failure) break;
          if (observation.work.some((work) => work.state === 'unknown')) {
            await input.tools
              ?.find((tool) => tool.name.endsWith('request_decision'))
              ?.execute({ question: 'Reconcile unknown native DSH jobs or subagents before continuing.' });
            break;
          }
          let again = false;
          if (input.whenIdle) {
            const look = new AbortController();
            try {
              again = await Promise.race([
                input.whenIdle(AbortSignal.any([controller.signal, look.signal])),
                awakened.then(() => true),
              ]);
            } finally {
              look.abort();
            }
          }
          if (again) continue;
          await Promise.allSettled([...deliveries]);
          if (before !== deliveryVersion) continue;
          // No await between sealing admission and returning the native terminal observation.
          accepting = false;
          break;
        }
        error = observation?.failure;
      } catch (cause) {
        error = redact(cause);
      }
      // Native wait can resolve while a stop is still on the wire. Finish observing its outcome before teardown.
      if (stopAttempt) await stopAttempt.catch(() => {});
      settled = true;
      accepting = false;
      await close();
      return {
        status: stopped ? 'stopped' : error ? 'failed' : 'completed',
        text: observation?.lastText ?? '',
        sessionRef,
        ...(error ? { error } : {}),
      };
    });
    return {
      sessionRef,
      completion,
      deliverInput: deliver,
      addInput: async (text) => {
        await deliver({ id: randomUUID(), text });
        return { delivery: 'queued' };
      },
      inputReceipts: () => structuredClone(receipts),
      workRecords: () => structuredClone(work),
      controlWork: async (control) => {
        const item = await native<NativeWorkReceipt>('work_control', control);
        await record(await native<NativeObservation>('observe'));
        return item;
      },
      stop: () => {
        if (stopAttempt) return stopAttempt;
        if (stopped || settled) return Promise.resolve();
        accepting = false;
        stopAttempt = (async () => {
          const observation = await native<NativeObservation>('stop');
          stopped = true;
          controller.abort();
          wake();
          try {
            await record(observation);
          } finally {
            await close();
          }
        })().catch((error) => {
          // Before native confirmation, preserve the live control channel for an explicit retry.
          stopAttempt = undefined;
          throw error;
        });
        return stopAttempt;
      },
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        stopped = true;
        accepting = false;
        controller.abort();
        wake();
        await close();
      },
    };
  }
}
