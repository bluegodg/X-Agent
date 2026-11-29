import { createHmac, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { runtimeConfig } from '../../src/runtime/config.js';
import { runRuntimeCli } from '../../src/runtime/cli.js';
import { OwnerLogin } from '../../src/runtime/owner-access.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type { RuntimeApi } from '../../src/runtime/api-contract.js';

const temporary: string[] = [];
function isolatedConfig() {
  const dataDir = mkdtempSync(join(tmpdir(), 'x-agent-owner-'));
  temporary.push(dataDir);
  return { X_AGENT_NEXT_DATA_DIR: dataDir, X_AGENT_NEXT_PORT: '49737' };
}
afterEach(() => {
  for (const directory of temporary.splice(0)) rmSync(directory, { recursive: true, force: true });
});

it('provisions one private Host credential across binds and keeps it off unrelated CLI destinations', async () => {
  const env = isolatedConfig();
  const key = runtimeConfig({ ...env, X_AGENT_HOST: '0.0.0.0' }).token;
  expect(key).toMatch(/^[0-9a-f]{64}$/);
  expect(runtimeConfig(env).token).toBe(key);
  expect(
    runtimeConfig({
      ...env,
      X_AGENT_HOST: '0.0.0.0',
      X_AGENT_TOKEN: 'replace-with-a-unique-long-owner-token',
    }).token,
  ).toBe(key);
  expect(runtimeConfig({ ...env, X_AGENT_TOKEN: 'explicit-owner-secret-password' }).token).toBe(
    'explicit-owner-secret-password',
  );
  if (process.platform !== 'win32') {
    expect(statSync(join(env.X_AGENT_NEXT_DATA_DIR, 'owner-access', 'local-owner.key')).mode & 0o777).toBe(
      0o600,
    );
  }
  const http = vi.fn(async () => new Response('[]'));
  for (const destination of [
    'https://example.test',
    'http://example.test:49737',
    'http://127.0.0.1:49411',
    'http://127.0.0.2:49737',
  ]) {
    await expect(
      runRuntimeCli(['tasks'], { env: { ...env, X_AGENT_URL: destination }, http }),
    ).rejects.toThrow('X_AGENT_TOKEN');
  }
  expect(http).not.toHaveBeenCalled();
  await runRuntimeCli(['tasks'], { env, http, write() {} });
  expect(http).toHaveBeenCalledWith(
    new URL('http://127.0.0.1:49737/v1/tasks'),
    expect.objectContaining({
      headers: { authorization: 'Bearer ' + key },
      redirect: 'error',
    }),
  );
});

it.each([
  ['0.0.0.0', '127.0.0.1'],
  ['::', '[::1]'],
])('uses the local CLI credential for a %s listener', async (host, local) => {
  const env = { ...isolatedConfig(), X_AGENT_HOST: host };
  const key = runtimeConfig(env).token;
  const server = createRuntimeHttp({ snapshot: () => ({ tasks: [] }) } as unknown as RuntimeApi, key);
  try {
    expect((await server.inject({ url: '/v1/snapshot' })).statusCode).toBe(401);
    const http = vi.fn(async (target: URL | RequestInfo, init?: RequestInit) => {
      const url = new URL(String(target));
      expect(url.origin).toBe('http://' + local + ':49737');
      const result = await server.inject({
        method: 'GET',
        url: url.pathname,
        headers: { authorization: new Headers(init?.headers).get('authorization')! },
      });
      return new Response(result.payload, { status: result.statusCode });
    });
    const write = vi.fn();
    await runRuntimeCli(['status'], { env, http, write });
    expect(http).toHaveBeenCalledTimes(1);
    expect(JSON.parse(write.mock.calls[0][0])).toEqual({ tasks: [] });
  } finally {
    await server.close();
  }
});

it('stores one password across concurrent setup requests and revokes browser sessions on logout, expiry or password change', async () => {
  const { X_AGENT_NEXT_DATA_DIR: dataDir } = isolatedConfig();
  let time = Date.now();
  const options = { dataDir, now: () => time, tokenAsPassword: false };
  const key = 'test-primary-owner-key';
  const first = new OwnerLogin(key, options);
  const second = new OwnerLogin(key, options);
  const passwords = ['my local workbench password', 'another local workbench password'];
  let session: string;
  let winner: string;
  try {
    const results = await Promise.allSettled([
      first.setPassword(passwords[0]),
      second.setPassword(passwords[1]),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const index = results.findIndex((result) => result.status === 'fulfilled');
    session = (results[index] as PromiseFulfilledResult<string>).value;
    winner = passwords[index];
    expect((results[1 - index] as PromiseRejectedResult).reason.statusCode).toBe(409);
    expect(first.activeSession(session)).toBe(true);
    await expect(first.signIn(passwords[1 - index])).rejects.toMatchObject({ statusCode: 401 });
  } finally {
    first.close();
    second.close();
  }
  const resumed = new OwnerLogin(key, options);
  try {
    expect(resumed.activeSession(session!)).toBe(true);
    resumed.signOut(session!);
    expect(resumed.activeSession(session!)).toBe(false);
    session = await resumed.signIn(winner!);
    time += 30 * 24 * 60 * 60_000;
    expect(resumed.activeSession(session)).toBe(false);
    session = await resumed.signIn(winner!);
    const recovery = new OwnerLogin(key, { ...options, password: 'new deployment password' });
    try {
      expect(recovery.activeSession(session)).toBe(false);
      await expect(recovery.signIn(winner!)).rejects.toMatchObject({ statusCode: 401 });
      expect(recovery.activeSession(await recovery.signIn('new deployment password'))).toBe(true);
    } finally {
      recovery.close();
    }
    expect(resumed.activeSession(session)).toBe(false);
  } finally {
    resumed.close();
  }
});

it('revokes earlier cookies when a different deployment password actually goes live, even if the saved password is later restored', async () => {
  const { X_AGENT_NEXT_DATA_DIR: dataDir } = isolatedConfig();
  const key = 'private-transport-test-key';
  const api = { snapshot: () => ({ tasks: [] }) } as unknown as RuntimeApi;
  const app = (password?: string) =>
    createRuntimeHttp(api, key, new OwnerLogin(key, { dataDir, tokenAsPassword: false, password }));
  const installed = app();
  const origin = await installed.listen({ host: '127.0.0.1', port: 0 });
  const address = { host: '127.0.0.1', port: Number(new URL(origin).port) };
  const retiredPassword = 'original browser password';
  const submit = (path: string, password: string) =>
    fetch(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin, connection: 'close' },
      body: JSON.stringify({ password }),
    });
  const protectedRead = (cookie: string) =>
    fetch(origin + '/v1/snapshot', { headers: { cookie, connection: 'close' } });
  let oldCookie: string;
  try {
    const setup = await submit('/v1/owner/setup', retiredPassword);
    expect(setup.status).toBe(200);
    oldCookie = setup.headers.get('set-cookie')!.split(';')[0];
    const conflict = app('new deployment password');
    try {
      await expect(conflict.listen(address)).rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect((await protectedRead(oldCookie)).status).toBe(200);
    } finally {
      await conflict.close();
    }
  } finally {
    await installed.close();
  }
  const recovery = app('new deployment password');
  try {
    // No browser requests during this boot: the real change of password must still retire prior access.
    await recovery.listen(address);
  } finally {
    await recovery.close();
  }
  const normal = app();
  try {
    await normal.listen(address);
    expect((await protectedRead(oldCookie!)).status).toBe(401);
    expect((await submit('/v1/owner/login', retiredPassword)).status).toBe(200);
  } finally {
    await normal.close();
  }
});

it('lists signed-in browsers, revokes one and changes the password through the signed-in browser only', async () => {
  const key = 'legacy-api-token-for-owner';
  let time = Date.now();
  const account = new OwnerLogin(key, { now: () => time });
  const app = createRuntimeHttp({ snapshot: () => ({ tasks: [] }) } as unknown as RuntimeApi, key, account);
  const origin = 'http://localhost';
  const agents = {
    windows: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130.0 Safari/537.36 Edg/130.0',
    phone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4) Version/17.4 Mobile Safari/604.1',
    laptop: 'Mozilla/5.0 (X11; Linux x86_64) Firefox/136.0',
  };
  const loginBrowser = async (agent: string, password: string) => {
    const reply = await app.inject({
      method: 'POST',
      url: '/v1/owner/login',
      payload: { password },
      headers: { origin, 'user-agent': agent },
    });
    expect(reply.statusCode).toBe(200);
    return String(reply.headers['set-cookie']).split(';')[0];
  };
  const read = (cookie: string) => app.inject({ url: '/v1/snapshot', headers: { cookie } });
  const listed = (cookie: string) => app.inject({ url: '/v1/owner/devices', headers: { cookie } });
  const remove = (cookie: string, id: string) =>
    app.inject({ method: 'DELETE', url: '/v1/owner/devices/' + id, headers: { cookie, origin } });
  const nextPassword = 'changed workbench password';
  const change = (cookie: string, currentPassword: string, newPassword = nextPassword) =>
    app.inject({
      method: 'POST',
      url: '/v1/owner/password',
      payload: { currentPassword, newPassword },
      headers: { cookie, origin, 'user-agent': agents.windows },
    });
  try {
    expect(
      (await app.inject({ url: '/v1/owner/devices', headers: { authorization: 'Bearer ' + key } }))
        .statusCode,
    ).toBe(401);
    const windows = await loginBrowser(agents.windows, key);
    const phone = await loginBrowser(agents.phone, key);
    const laptop = await loginBrowser(agents.laptop, key);
    const before = (await listed(windows)).json().devices;
    expect(before.map((entry: { label: string }) => entry.label).sort()).toEqual([
      'Edge · Windows',
      'Firefox · Linux',
      'Safari · iPhone',
    ]);
    expect(before[0]).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{32}$/),
      label: 'Edge · Windows',
      current: true,
      createdAt: new Date(time).toISOString(),
      lastSeenAt: new Date(time).toISOString(),
    });
    expect((await remove(windows, before[0].id)).statusCode).toBe(409);
    const phoneId = before.find((entry: { label: string }) => entry.label === 'Safari · iPhone').id;
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: '/v1/owner/devices/' + phoneId,
          headers: { cookie: windows, origin: 'https://other.example' },
        })
      ).statusCode,
    ).toBe(403);
    expect((await remove(windows, phoneId)).statusCode).toBe(200);
    expect((await read(phone)).statusCode).toBe(401);
    expect((await read(laptop)).statusCode).toBe(200);
    time += 30_000;
    expect((await listed(windows)).json().devices[0].lastSeenAt).toBe(before[0].lastSeenAt);
    time += 31_000;
    expect((await listed(windows)).json().devices[0].lastSeenAt).toBe(new Date(time).toISOString());
    expect((await change(windows, 'wrong password')).statusCode).toBe(400);
    expect((await change(windows, key, 'short')).statusCode).toBe(400);
    expect((await read(laptop)).statusCode).toBe(200);
    const changed = await change(windows, key);
    expect(changed.statusCode).toBe(200);
    const current = String(changed.headers['set-cookie']).split(';')[0];
    expect(current).not.toBe(windows);
    expect((await read(windows)).statusCode).toBe(401);
    expect((await read(laptop)).statusCode).toBe(401);
    expect((await listed(current)).json().devices).toHaveLength(1);
    expect((await listed(current)).json().devices[0]).toMatchObject({
      id: before[0].id,
      createdAt: before[0].createdAt,
      current: true,
    });
    expect(
      (await app.inject({ method: 'POST', url: '/v1/owner/login', payload: { password: key } })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ url: '/v1/snapshot', headers: { authorization: 'Bearer ' + key } })).statusCode,
    ).toBe(200);
    await loginBrowser(agents.phone, nextPassword);
  } finally {
    await app.close();
  }
});

it('preserves a web password across restarts with the same deployment password, allowing recovery with a different deployment password', async () => {
  const { X_AGENT_NEXT_DATA_DIR: dataDir } = isolatedConfig();
  const key = 'deployment-test-owner-key';
  const original = 'deployment password number one',
    replacement = 'new password from web',
    recovery = 'temporary recovery password';
  const account = (password?: string) => new OwnerLogin(key, { dataDir, password });
  const first = account(original);
  let retained: string;
  try {
    const session = await first.signIn(original);
    retained = await first.changePassword(session, original, replacement);
  } finally {
    first.close();
  }
  const afterRestart = account(original);
  try {
    expect(afterRestart.activeSession(retained)).toBe(true);
    await expect(afterRestart.signIn(original)).rejects.toMatchObject({ statusCode: 401 });
    await expect(afterRestart.signIn(replacement)).resolves.toEqual(expect.any(String));
  } finally {
    afterRestart.close();
  }
  const override = account(recovery);
  try {
    override.activate();
    expect(override.activeSession(retained)).toBe(false);
    await expect(override.signIn(replacement)).rejects.toMatchObject({ statusCode: 401 });
    await expect(override.signIn(recovery)).resolves.toEqual(expect.any(String));
  } finally {
    override.close();
  }
  const removed = account();
  try {
    await expect(removed.signIn(replacement)).resolves.toEqual(expect.any(String));
    await expect(removed.signIn(recovery)).rejects.toMatchObject({ statusCode: 401 });
  } finally {
    removed.close();
  }
});

it('keeps pre-upgrade cookies with distinct opaque device identifiers and honest missing dates', () => {
  const { X_AGENT_NEXT_DATA_DIR: dataDir } = isolatedConfig();
  const key = 'legacy-primary-owner-key',
    time = Date.now(),
    session = randomBytes(32).toString('base64url');
  const hash = (scope: string, value: string) =>
    createHmac('sha256', key).update(scope).update('\0').update(value).digest('hex');
  const digest = hash('credential-scope', 'configured-token') + '.' + hash('configured-token', session);
  mkdirSync(join(dataDir, 'owner-access'));
  const old = new DatabaseSync(join(dataDir, 'owner-access', 'browser.sqlite'));
  old.exec(
    'CREATE TABLE owner_password (id INTEGER PRIMARY KEY, salt TEXT NOT NULL, verifier TEXT NOT NULL); CREATE TABLE browser_sessions (digest TEXT PRIMARY KEY, expires_at INTEGER NOT NULL)',
  );
  old.prepare('INSERT INTO browser_sessions VALUES(?,?)').run(digest, time + 86_400_000);
  old.close();
  const account = new OwnerLogin(key, { dataDir, now: () => time });
  try {
    const device = account.devices(session)[0];
    expect(device).toEqual({
      id: expect.stringMatching(/^[a-f0-9]{32}$/),
      label: '未识别的浏览器',
      current: true,
      createdAt: null,
      lastSeenAt: null,
    });
    expect(account.activeSession(session, 'Edge · Windows')).toBe(true);
    expect(account.devices(session)[0]).toEqual({
      ...device,
      label: 'Edge · Windows',
      lastSeenAt: new Date(time).toISOString(),
    });
    expect(account.activeSession(device.id)).toBe(false);
  } finally {
    account.close();
  }
});

it('cannot rotate a password from a revoked session and only one concurrent change can commit', async () => {
  const key = 'test-concurrent-password';
  const account = new OwnerLogin(key);
  try {
    const first = await account.signIn(key),
      second = await account.signIn(key);
    const pending = account.changePassword(first, key, 'disallowed revoked password');
    account.signOut(first);
    await expect(pending).rejects.toMatchObject({ statusCode: 401 });
    const results = await Promise.allSettled([
      account.changePassword(second, key, 'winning or losing password 1'),
      account.changePassword(second, key, 'winning or losing password 2'),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const accepted = results.find((result) => result.status === 'fulfilled');
    expect(account.activeSession((accepted as PromiseFulfilledResult<string>).value)).toBe(true);
    expect(account.activeSession(second)).toBe(false);
  } finally {
    account.close();
  }
});
