export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

type RequestOptions = {
  body?: unknown;
  method?: string;
  signal?: AbortSignal;
};

export const sessionExpiredEvent = 'x-agent-session-expired';
let sessionVersion = 0;
let passwordChange: Promise<void> | undefined;

export async function request<T>(path: string, { body, method, signal }: RequestOptions = {}): Promise<T> {
  const version = sessionVersion;
  const authenticating = path === '/v1/owner/login' || path === '/v1/owner/setup';
  const changingPassword = path === '/v1/owner/password';
  let finishPasswordChange: (() => void) | undefined;
  if (changingPassword) {
    if (passwordChange) throw new ApiError(409, '正在修改密码，请稍候。');
    passwordChange = new Promise(resolve => { finishPasswordChange = resolve; });
  }
  try {
    const response = await fetch(path, {
      method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      cache: 'no-store',
      signal,
    });
    const content = (await response.json().catch(() => undefined)) as { error?: string } | undefined;
    if (response.status === 401 && !changingPassword && !authenticating) await passwordChange;
    if (version !== sessionVersion) throw new DOMException('登录已更新', 'AbortError');
    if (!response.ok) {
      if (response.status === 401 && !authenticating) window.dispatchEvent(new Event(sessionExpiredEvent));
      throw new ApiError(response.status, content?.error ?? '请求失败，请重试。');
    }
    if (authenticating || changingPassword || path === '/v1/owner/logout') sessionVersion++;
    return content as T;
  } finally {
    if (changingPassword) {
      passwordChange = undefined;
      finishPasswordChange?.();
    }
  }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '操作失败，请重试。';
}

export function localId(): string {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}
