import { claudeCapabilities } from './cli-capabilities.js';
import { spawn } from 'node:child_process';
import { randomUUID, type UUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  getSessionInfo,
  getSessionMessages,
  query,
  type Options,
  type McpServerStatus,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { resolveInputDelivery } from '../../kernel/shared/input-delivery.js';
import { claudeEnvironment, resolveClaudeBinary } from './claude-binary.js';
import { ClaudeInputs } from './claude-inputs.js';
import { observeClaudeStatus } from './claude-status.js';
import { observeWorkerSession } from './session-observation.js';
import { claudeHooks, claudePermissions } from './claude-ui.js';
import { workerResumePrompt } from './input-content.js';
import type { HarnessAdapter, WorkerHandle, WorkerInput, WorkerReport, WorkerStart } from './types.js';
import { openWorkerMcp } from './worker-mcp.js';

type Frame = { id: UUID; content: string[] };
const sessionPattern = /^claude:([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})$/i;
const settled = () =>
  Object.assign(new Error('Retain input for the next Claude assignment'), { code: 'INPUT_DELIVERY_SETTLED' });
function textBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  return Array.isArray(content)
    ? content.flatMap((block) =>
        block?.type === 'text' && typeof block.text === 'string' ? [block.text] : [],
      )
    : [];
}

/** The managed server is loaded alongside any native MCP servers selected by the trusted Claude profile. */
export function assertClaudeWorkerMcp(
  servers: McpServerStatus[],
  expectedUrl: string,
): 'pending' | 'connected' {
  const candidates = servers.filter((server) => server.name === 'x_agent');
  if (!candidates.length) return 'pending';
  const server = candidates[0];
  if (candidates.length !== 1 || server.config?.type !== 'http' || server.config.url !== expectedUrl)
    throw new Error('Claude selected an unexpected MCP server for the reserved x_agent name');
  if (server.status === 'pending') return 'pending';
  if (server.status !== 'connected' || server.serverInfo?.name !== 'x-agent-worker')
    throw new Error('The assignment-scoped Claude MCP server is unavailable');
  return 'connected';
}

class ClaudePromptStream implements AsyncIterable<SDKUserMessage> {
  private frames: SDKUserMessage[] = [];
  private wake?: () => void;
  private closed = false;
  push(frame: Frame, sessionId: string) {
    if (this.closed) throw settled();
    this.frames.push({
      type: 'user',
      uuid: frame.id,
      session_id: sessionId,
      parent_tool_use_id: null,
      message: { role: 'user', content: frame.content.map((text) => ({ type: 'text', text })) },
    });
    this.wake?.();
  }
  end() {
    this.closed = true;
    this.wake?.();
  }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      if (this.frames.length) yield this.frames.shift()!;
      else if (this.closed) return;
      else
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
    }
  }
}

export interface ClaudeCodeHarnessConfig {
  binary?: string;
  dataDir: string;
}
export class ClaudeCodeHarness implements HarnessAdapter {
  readonly kind = 'claude';
  readonly capabilities = claudeCapabilities;
  constructor(private readonly config: ClaudeCodeHarnessConfig) {}

  async start(input: WorkerStart): Promise<WorkerHandle> {
    if (!input.cwd) throw new Error('Claude requires an assigned workspace');
    if (input.startContext?.memory?.length)
      throw new Error(
        'This Claude configuration cannot revalidate private memory before each native model request.',
      );
    const cwd = resolve(input.cwd);
    const root = join(this.config.dataDir, 'claude-worker');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const unavailable = () =>
      Object.assign(new Error('The original Claude Session is unavailable for this task and workspace'), {
        code: 'SESSION_UNAVAILABLE',
      });
    const id = input.sessionRef
      ? (sessionPattern.exec(input.sessionRef)?.[1] as UUID | undefined)
      : randomUUID();
    if (!id) throw unavailable();
    const binding = join(root, id + '.json');
    if (input.sessionRef) {
      const saved = await readFile(binding, 'utf8')
        .then((text) => JSON.parse(text) as { taskId: string; cwd: string })
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') throw unavailable();
          throw error;
        });
      if (saved.taskId !== input.taskId || saved.cwd !== cwd || !(await getSessionInfo(id, { dir: cwd })))
        throw unavailable();
    } else {
      await writeFile(binding, JSON.stringify({ taskId: input.taskId, cwd }), { mode: 0o600, flag: 'wx' });
    }
    const binary = await resolveClaudeBinary(this.config.binary);
    const configDir = await mkdtemp(join(root, 'connection-'));
    const inbox = new ClaudeInputs(join(root, 'input-receipts.sqlite'), id, input);
    const stream = new ClaudePromptStream();
    const abort = new AbortController();
    let workerMcp: Awaited<ReturnType<typeof openWorkerMcp>> | undefined;
    let session: ReturnType<typeof query> | undefined;
    let exited: Promise<void> | undefined;
    let stopping = false;
    let closed = false;
    let accepting = true;
    let current: Frame | undefined;
    let assistantId: string | undefined;
    let startupComplete = false;
    let lifecycle = Promise.resolve();
    const pending: Frame[] = [];
    function sequence<T>(action: () => Promise<T>): Promise<T> {
      const result = lifecycle.then(action);
      lifecycle = result.then(
        () => {},
        () => {},
      );
      return result;
    }
    const cleanup = async () => {
      if (closed) return;
      closed = true;
      accepting = false;
      stream.end();
      session?.close();
      await workerMcp?.close();
      await rm(configDir, { recursive: true, force: true });
      inbox.close();
    };
    const checkRead = async () => {
      if (!current) return;
      const target = current.id;
      const receipts = inbox.receipts().filter((receipt) => receipt.nativeMessageId === target);
      if (
        !receipts.length ||
        receipts
          .filter((item) => item.stage === 'queued')
          .every((item) => receipts.some((other) => other.inputId === item.inputId && other.stage === 'read'))
      )
        return;
      const history = await getSessionMessages(id, { dir: cwd });
      const message = history.find(
        (entry) => entry.type === 'user' && entry.uuid === target && !entry.parent_tool_use_id,
      );
      if (message) await inbox.read(target, textBlocks((message.message as { content?: unknown })?.content));
    };
    let lastVisibleFinal: string | undefined;
    const send = (frame: Frame) => {
      inbox.dispatch(frame.id);
      current = frame;
      assistantId = undefined;
      lastVisibleFinal = undefined;
      stream.push(frame, id);
    };
    let lastResult: WorkerReport | undefined;
    try {
      const initial = await inbox.reconcile(input.initialInputs ?? [], async () => {
        const history = await getSessionMessages(id, { dir: cwd });
        return history
          .filter((entry) => entry.session_id === id && entry.type === 'user' && !entry.parent_tool_use_id)
          .map((entry) => ({
            id: entry.uuid,
            text: textBlocks((entry.message as { content?: unknown }).content),
          }));
      });
      const prompt = input.prompt || (input.startContext ? workerResumePrompt(input.startContext) : '');
      if (!initial.length && !prompt) throw new Error('Claude requires a work input or resume context');
      const tools = (input.tools ?? []).filter((tool) => tool.name !== 'request_memory');
      workerMcp = await openWorkerMcp(tools);
      // CLI 2.1.186 accepts --mcp-config file but cannot receive MCP headers in the SDK initialize handshake.
      // Only this short-lived, owner-scoped file contains the token. Process arguments contain its path.
      const mcpFile = join(configDir, 'mcp.json');
      await writeFile(
        mcpFile,
        JSON.stringify({
          mcpServers: { x_agent: { type: 'http', url: workerMcp.url, headers: workerMcp.headers } },
        }),
        { mode: 0o600, flag: 'wx' },
      );
      const settings = input.settings;
      const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
      if (settings?.effort && !efforts.includes(settings.effort))
        throw new Error('Unsupported Claude effort setting');
      const options: Options = {
        cwd,
        pathToClaudeCodeExecutable: binary.path,
        abortController: abort,
        env: claudeEnvironment(),
        // Use the device account's native access and let canUseTool handle individual permission prompts.
        sandbox: { enabled: false },
        permissionMode: 'default',
        persistSession: true,
        ...(input.sessionRef ? { resume: id } : { sessionId: id }),
        ...(settings?.model ? { model: settings.model } : {}),
        ...(settings?.effort ? { effort: settings.effort as Options['effort'] } : {}),
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append: [
            input.systemPrompt,
            input.requestUi &&
              'For an interactive question, call AskUserQuestion and use the answers returned for your questions.',
          ].filter(Boolean).join('\n\n'),
        },
        settingSources: ['user', 'project', 'local'],
        strictMcpConfig: false,
        includePartialMessages: true,
        extraArgs: { 'mcp-config': mcpFile, 'replay-user-messages': null },
        // Detached work is enabled only by adapters that can prove its lifecycle, ownership and cleanup.
        disallowedTools: [
          'Agent',
          'Task',
          'TeamCreate',
          'SendMessage',
          'ScheduleWakeup',
          'CronCreate',
          'RemoteTrigger',
        ],
        canUseTool: claudePermissions({ ...input, tools }),
        hooks: claudeHooks(input, async (tool) => {
          if (
            tool.startsWith('mcp__x_agent__') &&
            (!session ||
              assertClaudeWorkerMcp(await session.mcpServerStatus(), workerMcp!.url) !== 'connected')
          )
            throw new Error('The managed Claude MCP connection is unavailable');
          await checkRead();
        }),
        spawnClaudeCodeProcess: (spec) => {
          const child = spawn(spec.command, spec.args, {
            cwd: spec.cwd,
            env: spec.env,
            stdio: ['pipe', 'pipe', 'pipe'],
            signal: spec.signal,
            windowsHide: true,
          });
          child.stderr.resume();
          exited = new Promise<void>((done) => {
            child.once('close', () => done());
          });
          return child;
        },
      };
      session = query({ prompt: stream, options });
      const ready = AbortSignal.timeout(45_000);
      const abortStartup = () => abort.abort(new Error('Claude initialization timed out'));
      ready.addEventListener('abort', abortStartup, { once: true });
      try {
        await session.initializationResult();
        while (assertClaudeWorkerMcp(await session.mcpServerStatus(), workerMcp.url) === 'pending')
          await sleep(75, undefined, { signal: abort.signal });
        await input.onSessionReady?.(inbox.ref);
        await input.beforeModelRequest?.();
      } finally {
        ready.removeEventListener('abort', abortStartup);
      }
      const first = initial.length
        ? await inbox.reserve(initial, true)
        : { id: randomUUID(), content: [prompt] };
      if (!first)
        throw new Error(
          'All supplied Claude inputs already have delivery records; refusing to execute them again',
        );
      send(first);
      startupComplete = true;
      await input.onEvent?.({ type: 'started', nativeType: 'claude_session' });
    } catch (error) {
      abort.abort();
      await cleanup();
      if (exited) await exited;
      throw Object.assign(error instanceof Error ? error : new Error(String(error)), {
        code: startupComplete ? 'HARNESS_START_UNCERTAIN' : 'NOT_STARTED',
      });
    }
    const activeSession = session;
    const observeStatus = input.onSessionStatus && observeClaudeStatus();
    const completion = (async (): Promise<WorkerReport> => {
      try {
        let streamingMessage: string | undefined;
        for await (const message of activeSession) {
          if (!('session_id' in message) || !message.session_id) continue;
          if (message.session_id !== id) throw new Error('Claude returned an unexpected Session');
          if ('parent_tool_use_id' in message && message.parent_tool_use_id) continue;
          if (observeStatus) void observeWorkerSession(input.onSessionStatus, () => observeStatus(message));
          if (message.type === 'system' && message.subtype === 'init')
            await input.onEvent?.({ type: 'status', nativeType: 'claude_permissions',
              text: 'Claude 会话实际权限模式 · ' + message.permissionMode });
          if (message.type === 'stream_event' && message.event.type === 'message_start')
            streamingMessage = message.event.message.id;
          if (
            message.type === 'stream_event' &&
            message.event.type === 'content_block_delta' &&
            message.event.delta.type === 'text_delta'
          )
            await input.onEvent?.({
              type: 'text',
              nativeType: 'text_delta',
              nativeMessageId: streamingMessage,
              text: message.event.delta.text,
            });
          if (message.type === 'system' && message.subtype === 'compact_boundary')
            await input.onEvent?.({ type: 'status', nativeType: 'compact_boundary', text: 'Context compacted' });
          if (message.type === 'assistant' && !message.error) {
            assistantId = message.uuid;
            await checkRead();
            const body = textBlocks(message.message.content).join('\n');
            if (body) {
              const phase = message.message.content.some((block) => block.type === 'tool_use')
                ? 'commentary' : 'final_answer';
              if (phase === 'final_answer') lastVisibleFinal = body;
              await input.onEvent?.({
                type: 'reply',
                nativeType: 'assistant',
                phase,
                nativeMessageId: message.message.id || message.uuid,
                text: body,
              });
            }
          }
          if (message.type === 'result') {
            const success = message.subtype === 'success' && !message.is_error;
            const body = message.subtype === 'success' ? message.result : '';
            const error = message.subtype === 'success' ? body : message.errors.join('\n');
            if (success && body && lastVisibleFinal !== body)
              await input.onEvent?.({
                type: 'reply',
                nativeType: 'result',
                phase: 'final_answer',
                nativeMessageId: message.uuid,
                text: body,
              });
            lastResult = {
              status: success ? 'completed' : 'failed',
              text: body,
              sessionRef: inbox.ref,
              ...(!success ? { error: error || 'Claude native execution failed' } : {}),
              usage: {
                input: message.usage.input_tokens,
                output: message.usage.output_tokens,
                totalTokens: message.usage.input_tokens + message.usage.output_tokens,
                cost: message.total_cost_usd,
              },
            };
            await sequence(async () => {
              await checkRead();
              if (success && current && assistantId) await inbox.cover(current.id, assistantId);
              if (success && !stopping && pending.length) {
                await input.beforeModelRequest?.();
                send(pending.shift()!);
              } else {
                accepting = false;
                stream.end();
              }
            });
          }
        }
        if (stopping) return { status: 'stopped', text: '', sessionRef: inbox.ref };
        return (
          lastResult ?? {
            status: 'failed',
            text: '',
            error: 'Claude exited without a terminal result',
            sessionRef: inbox.ref,
          }
        );
      } catch (error) {
        return stopping
          ? { status: 'stopped', text: '', sessionRef: inbox.ref }
          : {
              status: 'failed',
              text: '',
              error: error instanceof Error ? error.message : String(error),
              sessionRef: inbox.ref,
            };
      } finally {
        accepting = false;
        await lifecycle;
        await cleanup();
        if (exited) await exited;
      }
    })();
    const deliver = (item: WorkerInput) =>
      sequence(async () => {
        if (!accepting || stopping || item.nextAssignment) throw settled();
        const intent = resolveInputDelivery(item.role ?? 'work', item.deliveryIntent);
        if (item.role === 'reference' || intent.timing !== 'followup')
          throw Object.assign(
            new Error('Claude supports followup; exact steer and passive context are unavailable'),
            { code: 'UNSUPPORTED_INPUT_DELIVERY' },
          );
        const frame = await inbox.reserve([item], false);
        if (frame) pending.push(frame);
        const receipt = inbox.queued(item.id);
        if (!receipt) throw new Error('The Claude input belongs to an earlier assignment');
        return receipt;
      });
    return {
      sessionRef: inbox.ref,
      completion,
      deliverInput: deliver,
      inputReceipts: () => inbox.receipts(),
      addInput: async (text) => {
        await deliver({ id: randomUUID(), text });
        return { delivery: 'queued' };
      },
      stop: async () => {
        if (!closed) {
          stopping = true;
          accepting = false;
          // A resolved interrupt only acknowledges the request. completion also waits for OS process closure.
          void activeSession.interrupt().catch(() => {});
          stream.end();
          abort.abort();
        }
        await completion;
      },
      dispose: async () => {
        if (!closed) {
          stopping = true;
          stream.end();
          abort.abort();
        }
        await completion;
      },
    };
  }
}
