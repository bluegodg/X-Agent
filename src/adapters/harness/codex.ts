import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import type { HarnessAdapter, WorkerEvent, WorkerHandle, WorkerReport, WorkerStart } from './types.js';

export interface CodexHarnessConfig {
  dataDir: string;
  /** Native executable, not a shell command string or PowerShell wrapper. */
  binary?: string;
  /** Trusted launch arguments, for example a Node CLI entrypoint. */
  prefixArgs?: string[];
  model?: string;
  enabled?: boolean;
  /** Set only after the exact native permission profile/environment passed an isolation probe. */
  isolationVerified?: boolean;
  timeoutMs?: number;
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function defaultCodexBinary(): string {
  if (process.platform !== 'win32') return 'codex';
  if (!process.env.APPDATA) throw new Error('Set a native Codex binary path');
  return join(
    process.env.APPDATA,
    'npm',
    'node_modules',
    '@openai',
    'codex',
    'node_modules',
    '@openai',
    `codex-win32-${process.arch}`,
    'vendor',
    process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc',
    'bin',
    'codex.exe',
  );
}

/** Explicit profiles restrict reads too; --sandbox would override this profile and is intentionally absent. */
export function codexArguments(config: CodexHarnessConfig, sessionId?: string): string[] {
  const args = [
    'exec',
    '--json',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--ignore-rules',
    '--strict-config',
    '-c',
    'approval_policy="never"',
    '-c',
    'default_permissions="x-agent-task"',
    '-c',
    'permissions.x-agent-task.extends=":workspace"',
    '-c',
    'permissions.x-agent-task.filesystem={":root"="deny",":minimal"="read",":tmpdir"="deny",":slash_tmp"="deny",":workspace_roots"={"."="write"}}',
    '-c',
    'permissions.x-agent-task.network.enabled=false',
    '-c',
    'shell_environment_policy.inherit="none"',
    '-c',
    'web_search="disabled"',
    '-c',
    'mcp_servers={}',
    '-c',
    'project_doc_max_bytes=0',
    '-c',
    'features.memories=false',
    '-c',
    'memories.use_memories=false',
    '-c',
    'memories.generate_memories=false',
    '-c',
    'skills.include_instructions=false',
    '-c',
    'skills.bundled.enabled=false',
    '-c',
    'features.plugins=false',
    '-c',
    'features.hooks=false',
    '-c',
    'features.multi_agent=false',
  ];
  if (config.model) args.push('--model', config.model);
  if (sessionId) args.push('resume', sessionId, '-');
  else args.push('-');
  return args;
}

/** Keep Host, memory and peer credentials out of the child process environment. */
function childEnvironment(): NodeJS.ProcessEnv {
  const allowed =
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|CODEX_HOME|OPENAI_API_KEY|LANG|LC_ALL)$/i;
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => allowed.test(key)));
}

async function stopProcess(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (process.platform === 'win32') {
    // PID belongs to the exact process created by this adapter. Never enumerate unrelated processes.
    await new Promise<void>((done) => {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.once('error', () => {
        child.kill();
        done();
      });
      killer.once('close', () => done());
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
    const force = setTimeout(() => {
      try {
        if (child.exitCode === null && child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, 1500);
    force.unref();
    child.once('close', () => clearTimeout(force));
  }
}

/** CLI management adapter. Native execution is disabled until isolation has been explicitly verified. */
export class CodexHarness implements HarnessAdapter {
  readonly kind = 'codex';
  readonly capabilities: Readonly<Record<string, boolean | string>>;
  constructor(private readonly config: CodexHarnessConfig) {
    this.capabilities = Object.freeze({
      available: config.enabled === true && config.isolationVerified === true,
      persistentSession: true,
      queuedInput: false,
      liveInput: false,
      customTools: false,
      memoryRequestTool: false,
      memoryDelivery: true,
      perModelMemoryProof: false,
      nativeArtifacts: true,
      cooperativeStop: false,
      processTreeStop: true,
      isolation: 'explicit native permission profile; exact environment must be verified before enabling',
    });
  }

  async start(input: WorkerStart): Promise<WorkerHandle> {
    if (!this.config.enabled || !this.config.isolationVerified)
      throw new Error(
        'Codex adapter is disabled: verify native filesystem/network isolation and explicitly enable it first',
      );
    if (!input.cwd) throw new Error('Codex requires a task-specific staged workspace');
    const cwd = await realpath(resolve(input.cwd));
    const dataDir = resolve(this.config.dataDir);
    const workspaces = join(dataDir, 'codex-workspaces');
    await mkdir(workspaces, { recursive: true });
    const taskKey = createHash('sha256').update(input.taskId).digest('hex');
    const taskWorkspace = join(workspaces, taskKey);
    await mkdir(taskWorkspace, { recursive: true });
    const relativeCwd = relative(await realpath(taskWorkspace), cwd);
    if (relativeCwd !== '')
      throw new Error('Codex cwd must be the dedicated task workspace returned by workspaceForTask()');
    const bindings = join(dataDir, 'codex-bindings', taskKey);
    await mkdir(bindings, { recursive: true });
    let resumedId: string | undefined;
    if (input.sessionRef) {
      resumedId = input.sessionRef.replace(/^codex:/, '');
      if (!uuid.test(resumedId)) throw new Error('Invalid Codex native Session reference');
      const binding = JSON.parse(await readFile(join(bindings, `${resumedId}.json`), 'utf8')) as {
        taskId?: string;
        sessionId?: string;
      };
      if (binding.taskId !== input.taskId || binding.sessionId !== resumedId)
        throw new Error('Codex Session is not bound to this Task');
    }
    const binary = this.config.binary ?? defaultCodexBinary();
    if (/\.(ps1|cmd|bat)$/i.test(binary))
      throw new Error('Use the native Codex executable; shell wrappers are not accepted');
    if (
      this.config.prefixArgs?.some((argument) => argument.startsWith('-')) ||
      (this.config.prefixArgs?.length ?? 0) > 1
    ) {
      throw new Error('Only a single trusted CLI entrypoint may prefix Codex arguments');
    }
    const args = [...(this.config.prefixArgs ?? []), ...codexArguments(this.config, resumedId)];
    const child = spawn(binary, args, {
      cwd,
      env: childEnvironment(),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const emit = (event: WorkerEvent) => input.onEvent?.(event);
    let sessionId = resumedId;
    let stopRequested = false;
    let closed = false;
    let buffer = '';
    let stderr = '';
    let text = '';
    let failure: string | undefined;
    let turnCompleted = false;
    let resolveReady!: (sessionRef: string) => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<string>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // A resumed binding is known before the process emits its first event.
    if (sessionId) resolveReady(`codex:${sessionId}`);
    const safeError = (value: string): string => {
      let result = value;
      if (process.env.OPENAI_API_KEY) result = result.replaceAll(process.env.OPENAI_API_KEY, '[redacted]');
      return result.slice(0, 4000);
    };
    const event = (raw: unknown): void => {
      if (!raw || typeof raw !== 'object') throw new Error('Codex event is not an object');
      const value = raw as Record<string, any>;
      if (value.type === 'thread.started') {
        if (typeof value.thread_id !== 'string' || !uuid.test(value.thread_id))
          throw new Error('Invalid native thread id');
        if (sessionId && sessionId !== value.thread_id)
          throw new Error('Codex resumed a different native Session');
        sessionId = value.thread_id;
        void writeFile(
          join(bindings, `${sessionId}.json`),
          JSON.stringify({ taskId: input.taskId, sessionId, cwd }),
          'utf8',
        ).then(
          () => {
            resolveReady(`codex:${sessionId}`);
          },
          (error) => {
            failure = String(error);
            rejectReady(new Error(failure));
            void stopProcess(child);
          },
        );
        emit({ type: 'started', nativeType: value.type, text: sessionId });
      } else if (value.type === 'item.completed' && value.item?.type === 'agent_message') {
        text = String(value.item.text ?? '');
        emit({ type: 'text', nativeType: value.type, text });
      } else if (value.type === 'item.started' && value.item?.type === 'command_execution') {
        emit({ type: 'tool_start', nativeType: value.type, toolName: 'native_command' });
      } else if (value.type === 'item.completed' && value.item?.type === 'command_execution') {
        emit({ type: 'tool_end', nativeType: value.type, toolName: 'native_command' });
      } else if (value.type === 'turn.completed') {
        turnCompleted = true;
        emit({ type: 'status', nativeType: value.type, input: { nativeUsage: value.usage } });
      } else if (value.type === 'turn.failed' || value.type === 'error') {
        failure = safeError(
          String(value.error?.message ?? value.message ?? 'Codex reported execution failure'),
        );
        emit({ type: 'error', nativeType: value.type, text: failure });
      }
    };
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1_100_000) {
        failure = 'Codex event exceeded limit';
        void stopProcess(child);
        return;
      }
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try {
          event(JSON.parse(line));
        } catch (error) {
          failure = safeError(String(error));
          void stopProcess(child);
        }
      }
    });
    child.stderr.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-8000);
    });
    const completion = new Promise<WorkerReport>((done) => {
      child.once('error', (error) => {
        failure = safeError(error.message);
        rejectReady(new Error(failure));
      });
      child.once('close', (code) => {
        closed = true;
        if (buffer.trim()) {
          try {
            event(JSON.parse(buffer));
          } catch {
            failure ??= 'Incomplete or invalid Codex event';
          }
        }
        if (!sessionId)
          rejectReady(
            new Error(safeError(failure || stderr.trim() || 'Codex did not start a native Session')),
          );
        if (!stopRequested && (code !== 0 || !turnCompleted))
          failure ??= safeError(stderr.trim() || `Codex exited without a completed turn (code ${code})`);
        const status: WorkerReport['status'] = stopRequested ? 'stopped' : failure ? 'failed' : 'completed';
        emit({ type: failure && !stopRequested ? 'error' : 'settled', text: failure ?? status });
        done({
          status,
          text,
          sessionRef: sessionId ? `codex:${sessionId}` : '',
          ...(failure ? { error: failure } : {}),
        });
      });
    });
    const timeout = setTimeout(() => {
      failure = 'Codex execution timed out';
      void stopProcess(child);
    }, this.config.timeoutMs ?? 180_000);
    timeout.unref();
    void completion.finally(() => clearTimeout(timeout));
    child.stdin.on('error', () => {});
    child.stdin.end(
      `${input.systemPrompt ?? 'You are a task Worker for X-Agent.'}\n\n${input.prompt}\n\nUse only this staged task workspace. There is no live Router tool or memory backend access. Return concrete results and unresolved needs honestly.\n`,
    );
    const sessionRef = await ready;
    return {
      sessionRef,
      completion,
      addInput: async () => {
        throw new Error('Codex exec does not support live input; retain this input for the next Assignment');
      },
      stop: async () => {
        if (closed) return;
        stopRequested = true;
        await stopProcess(child);
        await completion;
      },
      dispose: () => {
        if (!closed) {
          stopRequested = true;
          void stopProcess(child);
        }
      },
    };
  }

  /** Host stages only granted inputs here and imports outputs after execution. */
  async workspaceForTask(taskId: string): Promise<string> {
    const key = createHash('sha256').update(taskId).digest('hex');
    const workspace = resolve(this.config.dataDir, 'codex-workspaces', key);
    await mkdir(workspace, { recursive: true });
    return workspace;
  }
}
