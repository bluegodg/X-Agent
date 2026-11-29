import { writePrivateFile } from './private-file.js';
import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readFileSync,
} from 'node:fs';
import { isIPv4 } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';

export function isLoopbackAddress(address: string): boolean {
  return address === '::1' || address === '[::1]' || (isIPv4(address) && address.startsWith('127.'));
}

export function localControlAddress(binding?: string): string | undefined {
  if (!binding || binding === 'localhost' || binding === '0.0.0.0') return '127.0.0.1';
  if (binding === '::' || binding === '::1' || binding === '[::1]') return '::1';
  return isLoopbackAddress(binding) ? binding : undefined;
}

function ownerKeyPath(directory: string): string {
  return join(resolve(directory), 'owner-access', 'local-owner.key');
}

function readLocalKey(directory: string): string | undefined {
  let handle: number | undefined;
  try {
    handle = openSync(ownerKeyPath(directory), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = fstatSync(handle);
    if (!info.isFile() || info.size !== 64 || (process.platform !== 'win32' && (info.mode & 0o077) !== 0))
      throw new Error('本机管理凭据应为仅本用户可读写的私有文件；也可显式配置 X_AGENT_TOKEN。');
    const value = readFileSync(handle, 'utf8');
    if (!/^[a-f0-9]{64}$/.test(value))
      throw new Error('本机管理凭据文件无效。可在 .env.next 设置自己的 X_AGENT_TOKEN 并重启，恢复管理访问。');
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  } finally {
    if (handle !== undefined) closeSync(handle);
  }
}

function configuredKey(value?: string): string | undefined {
  if (
    !value ||
    ['replace-with-a-unique-long-owner-token', 'replace-with-a-long-random-owner-token'].includes(value)
  )
    return;
  if (value.length < 16 || /\s/.test(value))
    throw new Error('X_AGENT_TOKEN 至少需要 16 个非空白字符；留空时 Host 会自动创建私有凭据。');
  return value;
}

export function hostOwnerKey(value: string | undefined, directory: string): string {
  const configured = configuredKey(value);
  if (configured) return configured;
  const existing = readLocalKey(directory);
  if (existing) return existing;
  const generated = randomBytes(32).toString('hex');
  if (writePrivateFile(ownerKeyPath(directory), generated, 'create')) return generated;
  const winner = readLocalKey(directory);
  if (!winner) throw new Error('本机管理凭据在创建期间被移除，请重试。');
  return winner;
}

export function cliOwnerKey(env: NodeJS.ProcessEnv, destination: URL): string {
  const configured = configuredKey(env.X_AGENT_TOKEN);
  if (configured) return configured;
  const port = destination.port || (destination.protocol === 'https:' ? '443' : '80');
  const binding = localControlAddress(env.X_AGENT_HOST);
  const localAddress = destination.hostname.replace(/^\[|\]$/g, '');
  if (
    isLoopbackAddress(localAddress) &&
    localAddress === binding &&
    port === String(Number(env.X_AGENT_NEXT_PORT ?? 4312))
  ) {
    const existing = readLocalKey(env.X_AGENT_NEXT_DATA_DIR ?? '.x-agent-next');
    if (existing) return existing;
  }
  throw new Error('本机首次使用请先运行 pnpm dev；连接其他 Host 请设置 X_AGENT_TOKEN。');
}

function equalSecret(left: string, right: string): boolean {
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(left), digest(right));
}

const derivePassword = promisify(scrypt);
export const ownerSessionSeconds = 30 * 24 * 60 * 60;

type StoredPassword = { salt: string; verifier: string; deployment_marker: string | null };
type BrowserRecord = {
  digest: string;
  device_id: string;
  label: string | null;
  created_at: number | null;
  last_seen_at: number | null;
};

async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  const verifier = ((await derivePassword(password, salt, 64)) as Buffer).toString('hex');
  return { salt, verifier };
}

function validPassword(password: string): boolean {
  return password.length >= 12 && password.length <= 256 && password.trim().length > 0;
}

function authError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode });
}

/** A single owner has a web password and revocable browser sessions. Program access uses the Host key. */
export class OwnerLogin {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly configuredPassword?: string;
  private readonly tokenAsPassword: boolean;
  private readonly attempts = new Map<string, { count: number; until: number }>();
  private pending = 0;
  private activeScope?: string;

  constructor(
    private readonly key: string,
    options: { dataDir?: string; password?: string; tokenAsPassword?: boolean; now?: () => number } = {},
  ) {
    if (options.password !== undefined) {
      if (!validPassword(options.password))
        throw new Error('X_AGENT_OWNER_PASSWORD 需为 12 至 256 个字符，且不能全为空白。');
      this.configuredPassword = this.digest('password', options.password);
    }
    this.tokenAsPassword = options.tokenAsPassword ?? true;
    this.now = options.now ?? Date.now;
    const dbPath = options.dataDir
      ? join(resolve(options.dataDir), 'owner-access', 'browser.sqlite')
      : ':memory:';
    if (options.dataDir && !existsSync(dbPath)) writePrivateFile(dbPath, '', 'create');
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS owner_password (id INTEGER PRIMARY KEY CHECK(id = 1), salt TEXT NOT NULL, verifier TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_sessions (digest TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
    `);
    if ((this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0) === 0) {
      this.transaction(() => {
        if (this.db.prepare('PRAGMA user_version').get()?.user_version !== 0) return;
        this.db.exec(`
          ALTER TABLE owner_password ADD COLUMN deployment_marker TEXT;
          ALTER TABLE browser_sessions ADD COLUMN device_id TEXT;
          ALTER TABLE browser_sessions ADD COLUMN label TEXT;
          ALTER TABLE browser_sessions ADD COLUMN created_at INTEGER;
          ALTER TABLE browser_sessions ADD COLUMN last_seen_at INTEGER;
          UPDATE browser_sessions SET device_id = lower(hex(randomblob(16)));
          CREATE UNIQUE INDEX browser_session_device ON browser_sessions(device_id);
          PRAGMA user_version = 1;
        `);
      });
    }
  }

  close(): void {
    this.db.close();
  }

  activate(): void {
    // Only an active Host may retire sessions. Opening the store for a competing startup does not.
    this.reconcileScope(this.scope());
  }

  isPrimary(token: string): boolean {
    return equalSecret(token, this.key);
  }

  hasPassword(): boolean {
    return !!this.configuredPassword || this.tokenAsPassword || !!this.storedPassword();
  }

  async setPassword(password: string, label?: string): Promise<string> {
    if (this.hasPassword()) throw authError(409, '工作台密码已经设置，请登录。');
    if (!validPassword(password)) throw authError(400, '密码需为 12 至 256 个字符，且不能全为空白。');
    const { salt, verifier } = await hashPassword(password);
    return this.transaction(() => {
      const stored = this.db
        .prepare('INSERT OR IGNORE INTO owner_password (id, salt, verifier) VALUES (1, ?, ?)')
        .run(salt, verifier);
      if (!stored.changes) throw authError(409, '工作台密码已经设置，请登录。');
      return this.openSession(verifier, label);
    });
  }

  private async verifiedScope(password: string): Promise<string | undefined> {
    const stored = this.storedPassword();
    const scope = this.scope(stored);
    if (this.configuredPassword && scope === this.configuredPassword)
      return equalSecret(scope, this.digest('password', password)) ? scope : undefined;
    if (stored) {
      const candidate = ((await derivePassword(password, stored.salt, 64)) as Buffer).toString('hex');
      return equalSecret(scope, candidate) ? scope : undefined;
    }
    return this.tokenAsPassword && this.isPrimary(password) ? scope : undefined;
  }

  async signIn(password: string, label?: string): Promise<string> {
    const scope = await this.verifiedScope(password);
    return this.transaction(() => {
      if (!scope || scope !== this.scope()) throw authError(401, '工作台密码不正确。');
      return this.openSession(scope, label);
    });
  }

  async changePassword(
    session: string,
    currentPassword: string,
    newPassword: string,
    label?: string,
  ): Promise<string> {
    if (!validPassword(newPassword)) throw authError(400, '新密码需为 12 至 256 个字符，且不能全为空白。');
    const scope = await this.verifiedScope(currentPassword);
    if (!scope) throw authError(400, '当前工作台密码不正确。');
    if (currentPassword === newPassword) throw authError(400, '新密码与当前密码相同。');
    const { salt, verifier } = await hashPassword(newPassword);
    return this.transaction(() => {
      if (scope !== this.scope() || !this.activeSession(session))
        throw authError(401, '登录已失效，请重新登录。');
      this.db
        .prepare(
          `INSERT INTO owner_password (id, salt, verifier, deployment_marker) VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET salt=excluded.salt, verifier=excluded.verifier, deployment_marker=excluded.deployment_marker`,
        )
        .run(salt, verifier, this.configuredPassword ?? null);
      const replacement = randomBytes(32).toString('base64url');
      const now = this.now();
      this.db
        .prepare(
          `UPDATE browser_sessions SET digest=?, expires_at=?, last_seen_at=?, label=coalesce(label,?)
        WHERE digest=?`,
        )
        .run(
          this.sessionDigest(verifier, replacement),
          now + ownerSessionSeconds * 1000,
          now,
          label ?? null,
          this.sessionDigest(scope, session),
        );
      this.reconcileScope(verifier);
      return replacement;
    });
  }

  async limitAttempts<T>(peer: string, action: () => Promise<T>): Promise<T> {
    const now = this.now();
    let entry = this.attempts.get(peer);
    if (!entry || entry.until <= now) {
      for (const [address, record] of this.attempts) if (record.until <= now) this.attempts.delete(address);
      if (this.attempts.size >= 1024) throw authError(429, '登录请求过多，请稍后重试。');
      entry = { count: 0, until: now + 60_000 };
      this.attempts.set(peer, entry);
    }
    if (entry.count >= 8 || this.pending >= 4) throw authError(429, '登录请求过多，请稍后重试。');
    entry.count++;
    this.pending++;
    try {
      const result = await action();
      this.attempts.delete(peer);
      return result;
    } finally {
      this.pending--;
    }
  }

  activeSession(session: string, label?: string): boolean {
    if (!/^[A-Za-z0-9_-]{43}$/.test(session)) return false;
    const scope = this.scope();
    this.reconcileScope(scope);
    const digest = this.sessionDigest(scope, session);
    const now = this.now();
    const row = this.db
      .prepare('SELECT label,last_seen_at FROM browser_sessions WHERE digest=? AND expires_at>?')
      .get(digest, now);
    if (!row) return false;
    if (row.last_seen_at == null || Number(row.last_seen_at) <= now - 60_000 || (!row.label && label))
      this.db
        .prepare('UPDATE browser_sessions SET last_seen_at=?, label=coalesce(label,?) WHERE digest=?')
        .run(now, label ?? null, digest);
    return true;
  }

  devices(session: string) {
    const currentDigest = this.sessionDigest(this.scope(), session);
    const rows = this.db
      .prepare(
        `SELECT digest, device_id, label, created_at, last_seen_at FROM browser_sessions
      WHERE expires_at>? ORDER BY digest=? DESC, last_seen_at DESC, device_id`,
      )
      .all(this.now(), currentDigest) as BrowserRecord[];
    return rows.map((record) => ({
      id: record.device_id,
      label: record.label ?? '未识别的浏览器',
      current: record.digest === currentDigest,
      createdAt: record.created_at == null ? null : new Date(record.created_at).toISOString(),
      lastSeenAt: record.last_seen_at == null ? null : new Date(record.last_seen_at).toISOString(),
    }));
  }

  removeDevice(session: string, id: string): void {
    const row = this.db
      .prepare('SELECT digest FROM browser_sessions WHERE device_id=? AND expires_at>?')
      .get(id, this.now());
    if (!row) throw authError(404, '这台设备已经退出或不存在。');
    if (row.digest === this.sessionDigest(this.scope(), session))
      throw authError(409, '请使用工作台的退出登录按钮退出当前设备。');
    this.db.prepare('DELETE FROM browser_sessions WHERE device_id=?').run(id);
  }

  signOut(session: string): void {
    this.db
      .prepare('DELETE FROM browser_sessions WHERE digest = ?')
      .run(this.sessionDigest(this.scope(), session));
  }

  private storedPassword(): StoredPassword | undefined {
    return this.db
      .prepare('SELECT salt, verifier, deployment_marker FROM owner_password WHERE id = 1')
      .get() as StoredPassword | undefined;
  }

  private openSession(scope: string, label?: string): string {
    this.reconcileScope(scope);
    const session = randomBytes(32).toString('base64url');
    const now = this.now();
    this.db.prepare('DELETE FROM browser_sessions WHERE expires_at <= ?').run(now);
    this.db
      .prepare(
        'INSERT INTO browser_sessions (digest, expires_at, device_id, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(
        this.sessionDigest(scope, session),
        now + ownerSessionSeconds * 1000,
        randomBytes(16).toString('hex'),
        label ?? null,
        now,
        now,
      );
    return session;
  }

  private scope(stored = this.storedPassword()): string {
    if (this.configuredPassword && stored?.deployment_marker !== this.configuredPassword)
      return this.configuredPassword;
    return stored?.verifier ?? (this.tokenAsPassword ? 'configured-token' : 'unconfigured');
  }

  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.activeScope = undefined;
      throw error;
    }
  }

  private sessionDigest(scope: string, session: string): string {
    return this.digest('credential-scope', scope) + '.' + this.digest(scope, session);
  }

  private reconcileScope(scope: string): void {
    if (this.activeScope === scope) return;
    const prefix = this.digest('credential-scope', scope) + '.';
    this.db
      .prepare('DELETE FROM browser_sessions WHERE substr(digest, 1, ?) <> ?')
      .run(prefix.length, prefix);
    this.activeScope = scope;
  }

  private digest(scope: string, value: string): string {
    return createHmac('sha256', this.key).update(scope).update('\0').update(value).digest('hex');
  }
}
