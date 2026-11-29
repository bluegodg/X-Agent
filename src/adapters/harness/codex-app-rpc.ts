import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants } from 'node:fs';
import { access, realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { defaultCodexBinary } from './codex.js';

const run = promisify(execFile);
export interface CodexLaunch {
  binary?: string;
  codexHome?: string;
}
export type RpcObject = Record<string, unknown>;
export function object(value: unknown): RpcObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as RpcObject) : {};
}
export async function resolveCodexAppBinary(binary?: string): Promise<string> {
  const filename = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const candidates = binary
    ? [binary]
    : [
        ...(process.env.PATH ?? '')
          .split(delimiter)
          .filter(isAbsolute)
          .map((dir) => join(dir, filename)),
        ...(process.platform === 'win32' && process.env.APPDATA ? [defaultCodexBinary()] : []),
      ];
  for (const candidate of candidates) {
    if (!isAbsolute(candidate) || (process.platform === 'win32' && !candidate.toLowerCase().endsWith('.exe')))
      continue;
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch {
      /* try next installed binary */
    }
  }
  throw Object.assign(new Error('Codex native executable was not found'), { code: 'ENOENT' });
}

interface DeferredResponse {
  resolve(value: RpcObject): void;
  reject(error: Error): void;
}

export class CodexTransport {
  private nextId = 1;
  private readonly pending = new Map<number, DeferredResponse>();
  private closing?: Promise<void>;
  private exited = false;
  readonly closed: Promise<void>;
  notification: (method: string, params: RpcObject) => void = () => {};
  serverRequest: (method: string, params: RpcObject, id: number | string) => Promise<unknown> = async () => {
    throw new Error('Unsupported Codex request');
  };
  disconnect: (error: Error) => void = () => {};

  private constructor(private readonly child: ChildProcessWithoutNullStreams) {
    this.closed = new Promise((resolve) => {
      child.once('close', () => {
        this.exited = true;
        this.fail(new Error('Codex app-server disconnected'));
        resolve();
      });
    });
    child.on('error', (error) => this.fail(error));
    child.stdin.on('error', (error) => this.fail(error));
    child.stderr.resume(); // Untrusted native diagnostics may contain private deployment data.
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line: string) => {
      try {
        const frame = object(JSON.parse(line));
        const { id, method } = frame;
        if (typeof method === 'string') {
          if (typeof id === 'number' || typeof id === 'string') {
            void this.serverRequest(method, object(frame.params), id)
              .then(
                (result) => this.send({ id, result }),
                () =>
                  this.send({
                    id,
                    error: { code: -32603, message: 'Worker request unsupported or unanswered' },
                  }),
              )
              .catch(() => {});
          } else this.notification(method, object(frame.params));
          return;
        }
        if (typeof id !== 'number') return;
        const waiter = this.pending.get(id);
        if (!waiter) return;
        this.pending.delete(id);
        const error = object(frame.error);
        if (frame.error) waiter.reject(new Error(String(error.message ?? 'Codex RPC failed')));
        else waiter.resolve(object(frame.result));
      } catch {
        this.fail(new Error('Invalid Codex app-server protocol frame'));
      }
    });
  }
  static async connect(config: CodexLaunch, cwd?: string, token?: string): Promise<CodexTransport> {
    const executable = await resolveCodexAppBinary(config.binary);
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (
        /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|CODEX_HOME|CODEX_API_KEY|OPENAI_API_KEY|OPENAI_BASE_URL|HTTPS?_PROXY|NO_PROXY|LANG|LC_ALL|SSL_CERT_FILE|SystemDrive)$/i.test(
          key,
        )
      )
        env[key] = value;
    }
    if (config.codexHome) env.CODEX_HOME = config.codexHome;
    if (token) env.X_AGENT_SESSION_MCP_TOKEN = token;
    const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    const client = new CodexTransport(child);
    try {
      await client.call('initialize', {
        clientInfo: { name: 'x_agent_worker', version: '1.0' },
        capabilities: { experimentalApi: true },
      });
      client.send({ method: 'initialized', params: {} });
      return client;
    } catch (error) {
      await client.close();
      throw error;
    }
  }
  private send(frame: RpcObject) {
    if (this.exited || !this.child.stdin.writable) throw Error('Codex app-server is closed');
    this.child.stdin.write(JSON.stringify(frame) + '\n');
  }
  private fail(error: Error) {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    if (!this.closing) this.disconnect(error);
  }
  call(method: string, params: RpcObject, timeout = 30_000): Promise<RpcObject> {
    const id = this.nextId++;
    return new Promise<RpcObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex ${method} timed out`));
      }, timeout);
      timer.unref();
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.send({ id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }
  close(): Promise<void> {
    return (this.closing ??= this.shutdown());
  }
  private async shutdown(): Promise<void> {
    if (this.exited) return;
    this.child.stdin.end();
    const timer = setTimeout(() => {
      if (!this.child.pid || this.exited) return;
      if (process.platform === 'win32') {
        execFile(
          'taskkill.exe',
          ['/PID', String(this.child.pid), '/T', '/F'],
          { windowsHide: true },
          () => {},
        );
      } else {
        try {
          process.kill(-this.child.pid, 'SIGKILL');
        } catch {
          /* already exited */
        }
      }
    }, 1800);
    timer.unref();
    let deadline: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.closed,
        new Promise<never>((_, reject) => {
          deadline = setTimeout(() => reject(Error('Codex process did not exit after termination')), 8000);
          deadline.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
      clearTimeout(deadline);
    }
  }
}

export async function discoverCodexAppServer(config: CodexLaunch = {}) {
  const binary = await resolveCodexAppBinary(config.binary);
  const { stdout } = await run(binary, ['--version'], { timeout: 5000, windowsHide: true });
  const client = await CodexTransport.connect({ ...config, binary });
  try {
    const models: { id: string; label: string; efforts: string[]; defaultEffort?: string }[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.call('model/list', { cursor, limit: 100, includeHidden: false });
      if (!Array.isArray(page.data)) throw Error('Codex returned an invalid model catalog');
      for (const model of page.data.map(object)) {
        if (model.hidden || typeof model.model !== 'string') continue;
        models.push({
          id: model.model,
          label: String(model.displayName ?? model.model),
          efforts: Array.isArray(model.supportedReasoningEfforts)
            ? model.supportedReasoningEfforts
                .map((item) => object(item).reasoningEffort)
                .filter((value): value is string => typeof value === 'string')
            : [],
          ...(typeof model.defaultReasoningEffort === 'string'
            ? { defaultEffort: model.defaultReasoningEffort }
            : {}),
        });
      }
      cursor = typeof page.nextCursor === 'string' && page.nextCursor ? page.nextCursor : undefined;
      if (cursor && cursors.has(cursor)) throw Error('Codex model catalog pagination did not advance');
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return { version: stdout.trim(), models };
  } finally {
    await client.close();
  }
}
