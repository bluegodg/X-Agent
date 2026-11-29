import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { linkSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export function writePrivateFile(path: string, content: string, mode: 'create' | 'replace'): boolean {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomBytes(12).toString('hex') + '.tmp';
  writeFileSync(temporary, '', { flag: 'wx', mode: 0o600 });
  try {
    // Windows ignores POSIX mode bits. Restrict the empty file before writing the credential.
    if (process.platform === 'win32') {
      const systemDir = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
      const account = execFileSync(join(systemDir, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
        encoding: 'utf8',
        windowsHide: true,
      });
      const sid = account.match(/\bS-1-(?:\d+-)+\d+\b/i)?.[0];
      if (!sid) throw new Error('无法确认 Windows 用户身份以保护本机管理凭据。');
      execFileSync(
        join(systemDir, 'icacls.exe'),
        [temporary, '/inheritance:r', '/grant:r', '*' + sid + ':F'],
        { windowsHide: true, stdio: 'ignore' },
      );
    }
    writeFileSync(temporary, content, { flush: true });
    if (mode === 'replace') {
      renameSync(temporary, path);
      return true;
    }
    try {
      linkSync(temporary, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return false;
    }
  } finally {
    rmSync(temporary, { force: true });
  }
}
