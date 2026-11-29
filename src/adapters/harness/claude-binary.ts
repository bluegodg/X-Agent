import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

/** Discovery and execution use the same executable, including an explicit SDK bundle choice. */
export async function resolveClaudeBinary(override?: string): Promise<{
  path: string;
  source: 'configured' | 'path' | 'sdk';
}> {
  async function executable(path: string) {
    try {
      await access(path, constants.X_OK);
      return (await stat(path)).isFile();
    } catch {
      return false;
    }
  }
  if (override && override !== 'sdk') {
    const path = resolve(override);
    if (await executable(path)) return { path, source: 'configured' };
    throw Object.assign(new Error('The configured Claude Code executable is unavailable'), {
      code: 'ENOENT',
    });
  }
  const filename = process.platform === 'win32' ? 'claude.exe' : 'claude';
  if (!override) {
    for (const directory of (process.env.PATH ?? '').split(delimiter)) {
      if (!isAbsolute(directory)) continue;
      const path = join(directory, filename);
      if (await executable(path)) return { path, source: 'path' };
    }
  }
  const runtime = createRequire(import.meta.url);
  const sdk = createRequire(runtime.resolve('@anthropic-ai/claude-agent-sdk'));
  const native = '@anthropic-ai/claude-agent-sdk-' + process.platform + '-' + process.arch;
  const suffixes =
    process.platform === 'linux' &&
    !(process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header?.glibcVersionRuntime
      ? ['-musl', '']
      : [''];
  for (const suffix of suffixes) {
    try {
      const path = join(dirname(sdk.resolve(native + suffix + '/package.json')), filename);
      if (await executable(path)) return { path, source: 'sdk' };
    } catch {
      /* The SDK may have been installed without its optional platform binary. */
    }
  }
  throw Object.assign(new Error('Claude Code executable is unavailable'), { code: 'ENOENT' });
}

/** Keep node/Host configuration and unrelated provider credentials out of the native process. */
export function claudeEnvironment() {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|TEMP|TMP|HOME|HOMEDRIVE|HOMEPATH|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES(?:\(X86\))?|LANG|TERM|SHELL|USER|USERNAME|XDG_CONFIG_HOME|ALL_PROXY|HTTPS?_PROXY|NO_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|CLAUDE_CONFIG_DIR|ANTHROPIC_.*|CLAUDE_CODE_.*|AWS_.*|GOOGLE_APPLICATION_CREDENTIALS|CLOUD_ML_REGION|VERTEX_REGION)$/.test(
          key.toUpperCase(),
        ) &&
        !/^CLAUDE_CODE_(?:SDK_URL|ENTRYPOINT|SESSION|REMOTE|ORGANIZATION_UUID|SUBPROCESS)/.test(
          key.toUpperCase(),
        ),
    ),
  );
}
