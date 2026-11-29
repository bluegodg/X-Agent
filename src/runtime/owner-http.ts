import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { isLoopbackAddress, OwnerLogin, ownerSessionSeconds } from './owner-access.js';

function failure(message: string, statusCode: number): Error {
  return Object.assign(new Error(message), { statusCode });
}

function browserOrigin(request: FastifyRequest): URL {
  const host = request.headers.host;
  if (!host || /[\s/@\\?#,]/.test(host)) throw failure('工作台地址无效。', 400);
  const https = request.protocol === 'https' || request.headers['x-forwarded-proto'] === 'https';
  try {
    return new URL((https ? 'https://' : 'http://') + host);
  } catch {
    throw failure('工作台地址无效。', 400);
  }
}

function checkBrowserOrigin(request: FastifyRequest): void {
  const site = request.headers['sec-fetch-site'];
  const origin = request.headers.origin;
  if (
    site === 'cross-site' ||
    site === 'same-site' ||
    (origin !== undefined && origin !== browserOrigin(request).origin)
  )
    throw failure('请从工作台自己的网页发起操作。', 403);
  if (
    !origin &&
    site !== 'same-origin' &&
    !['GET', 'HEAD'].includes(request.method) &&
    request.headers['content-type']?.split(';')[0] !== 'application/json'
  )
    throw failure('请从工作台自己的网页发起操作。', 403);
}

function localSetupAllowed(server: FastifyInstance, request: FastifyRequest): boolean {
  const listener = server.server.address();
  if (listener && (typeof listener === 'string' || !isLoopbackAddress(listener.address))) return false;
  const peer = request.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '';
  const hostname = browserOrigin(request).hostname;
  return (
    isLoopbackAddress(peer) &&
    (isLoopbackAddress(hostname) || hostname === 'localhost') &&
    !Object.keys(request.headers).some(
      (key) =>
        key.startsWith('x-forwarded-') || ['forwarded', 'via', 'x-real-ip', 'cf-connecting-ip'].includes(key),
    )
  );
}

function cookieName(origin: URL): string {
  return 'x_agent_owner_' + (origin.port || (origin.protocol === 'https:' ? '443' : '80'));
}

function browserSession(request: FastifyRequest): string {
  if (!request.headers.cookie) return '';
  const prefix = cookieName(browserOrigin(request)) + '=';
  return (
    request.headers.cookie
      .split(';')
      .map((pair) => pair.trim())
      .find((pair) => pair.startsWith(prefix))
      ?.slice(prefix.length) ?? ''
  );
}

function browserLabel(request: FastifyRequest): string {
  const agent = request.headers['user-agent'] ?? '';
  const browsers = [
    [/Edg(?:e|A|iOS)?\//, 'Edge'],
    [/Firefox\/|FxiOS\//, 'Firefox'],
    [/OPR\//, 'Opera'],
    [/Chrome\/|CriOS\//, 'Chrome'],
    [/Safari\//, 'Safari'],
  ] as const;
  const platforms = [
    [/iPad/, 'iPad'],
    [/iPhone/, 'iPhone'],
    [/Android/, 'Android'],
    [/Windows/, 'Windows'],
    [/CrOS/, 'ChromeOS'],
    [/Macintosh|Mac OS X/, 'macOS'],
    [/Linux/, 'Linux'],
  ] as const;
  const browser = browsers.find(([pattern]) => pattern.test(agent))?.[1] ?? '浏览器';
  const platform = platforms.find(([pattern]) => pattern.test(agent))?.[1];
  return platform ? browser + ' · ' + platform : browser;
}

function sessionCookie(request: FastifyRequest, value: string): string {
  const origin = browserOrigin(request);
  return (
    cookieName(origin) +
    '=' +
    value +
    '; Path=/v1/; HttpOnly; SameSite=Strict; Max-Age=' +
    (value ? ownerSessionSeconds : 0) +
    (origin.protocol === 'https:' ? '; Secure' : '')
  );
}

export function registerOwnerAccess(
  server: FastifyInstance,
  login: OwnerLogin,
  bearer: (request: FastifyRequest) => string | undefined,
) {
  server.addHook('onListen', async () => login.activate());
  server.addHook('onClose', async () => login.close());
  server.get('/v1/owner/status', async (request) => ({
    mode: login.hasPassword() ? 'login' : localSetupAllowed(server, request) ? 'setup' : 'setup_required',
    authenticated: login.activeSession(browserSession(request), browserLabel(request)),
  }));

  const credentials = z.object({ password: z.string().min(1).max(256) }).strict();
  server.post('/v1/owner/setup', { bodyLimit: 4096 }, async (request, reply) => {
    checkBrowserOrigin(request);
    if (!localSetupAllowed(server, request)) throw failure('请在部署时设置工作台密码，再通过网页登录。', 403);
    const { password } = credentials.parse(request.body);
    const session = await login.limitAttempts(request.ip, () =>
      login.setPassword(password, browserLabel(request)),
    );
    return reply.header('set-cookie', sessionCookie(request, session)).send({ ok: true });
  });
  server.post('/v1/owner/login', { bodyLimit: 4096 }, async (request, reply) => {
    checkBrowserOrigin(request);
    const { password } = credentials.parse(request.body);
    const session = await login.limitAttempts(request.ip, () =>
      login.signIn(password, browserLabel(request)),
    );
    return reply.header('set-cookie', sessionCookie(request, session)).send({ ok: true });
  });
  server.post('/v1/owner/logout', async (request, reply) => {
    checkBrowserOrigin(request);
    login.signOut(browserSession(request));
    return reply.header('set-cookie', sessionCookie(request, '')).send({ ok: true });
  });

  function requireBrowser(request: FastifyRequest): string {
    checkBrowserOrigin(request);
    const session = browserSession(request);
    if (request.headers.authorization !== undefined || !login.activeSession(session, browserLabel(request)))
      throw failure('请先登录工作台。', 401);
    return session;
  }
  server.get('/v1/owner/devices', async (request) => ({
    devices: login.devices(requireBrowser(request)),
  }));
  server.delete('/v1/owner/devices/:id', async (request) => {
    const session = requireBrowser(request);
    const { id } = z.object({ id: z.string().regex(/^[a-f0-9]{32}$/) }).parse(request.params);
    login.removeDevice(session, id);
    return { ok: true };
  });
  server.post('/v1/owner/password', { bodyLimit: 4096 }, async (request, reply) => {
    const session = requireBrowser(request);
    const { currentPassword, newPassword } = z
      .object({
        currentPassword: z.string().min(1).max(256),
        newPassword: z.string().min(1).max(256),
      })
      .strict()
      .parse(request.body);
    const replacement = await login.limitAttempts(request.ip, () =>
      login.changePassword(session, currentPassword, newPassword, browserLabel(request)),
    );
    return reply.header('set-cookie', sessionCookie(request, replacement)).send({ ok: true });
  });

  return async (request: FastifyRequest): Promise<void> => {
    const provided = bearer(request);
    if (provided && login.isPrimary(provided)) return;
    if (request.headers.authorization === undefined && request.headers.cookie) {
      checkBrowserOrigin(request);
      if (login.activeSession(browserSession(request), browserLabel(request))) return;
    }
    throw failure('Owner authentication required', 401);
  };
}
