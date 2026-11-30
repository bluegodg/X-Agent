import { readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join, posix, relative, sep, win32 } from 'node:path';
import { scopedPath, scopedRead } from '../../core/files.js';
import type { AuthorizationScope } from '../../kernel/shared/ports.js';

export class ContextConnector {
  constructor(
    private readRoot: string,
    private allowedOrigins: string[],
    private policy?: (authorization: AuthorizationScope, resource: string) => boolean,
  ) {}
  async list(path: string, authorization: AuthorizationScope, limit = 200): Promise<string[]> {
    const directory = await this.authorizedPath(path, authorization);
    const directoryName = relative(await realpath(this.readRoot), directory).split(sep).join('/');
    const entries = await readdir(directory, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      const child = posix.join(this.relativeName(path), entry.name);
      if (!this.canRead(authorization, child) || !this.canRead(authorization, posix.join(directoryName, entry.name))) continue;
      if (entry.isSymbolicLink()) {
        try { await this.authorizedPath(child, authorization); } catch { continue; }
      }
      names.push(entry.name + (entry.isDirectory() ? '/' : ''));
      if (names.length === limit) break;
    }
    return names;
  }
  async read(path: string, authorization: AuthorizationScope): Promise<string> {
    const target = await this.authorizedPath(path, authorization);
    return scopedRead(this.readRoot, target);
  }
  async http(url: string, authorization: AuthorizationScope): Promise<string> {
    const target = new URL(url);
    if (this.policy && !this.policy(authorization, `http:${url}`))
      throw new Error('Current policy does not allow this context read');
    if (
      !this.allowedOrigins.includes(target.origin) ||
      !authorization.readScopes.includes(`http:${target.origin}`)
    )
      throw new Error('HTTP context is outside the authorized origins');
    const response = await fetch(target, {
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
      headers: { accept: 'text/plain, application/json, text/html' },
    });
    if (!response.ok) throw new Error(`Context HTTP ${response.status}`);
    const reader = response.body?.getReader();
    if (!reader) return '';
    let size = 0;
    const chunks: Uint8Array[] = [];
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.length;
      if (size > 1_000_000) {
        await reader.cancel();
        throw new Error('Context response exceeds 1MB');
      }
      chunks.push(result.value);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  private relativeName(path: string): string {
    const name = path.replaceAll('\\', '/');
    if (isAbsolute(name) || win32.parse(name).root || name.split('/').includes('..') || name.includes('\0'))
      throw new Error('File context is not authorized by the current grant and policy');
    return posix.normalize(name).replace(/\/$/, '') || '.';
  }
  private canRead(authorization: AuthorizationScope, path: string): boolean {
    const resource = path && path !== '.' ? `files:inbox/${path}` : 'files:inbox';
    return authorization.readScopes.some(scope => resource === scope || resource.startsWith(scope + '/')) &&
      (!this.policy || this.policy(authorization, resource));
  }
  private async authorizedPath(path: string, authorization: AuthorizationScope): Promise<string> {
    const name = this.relativeName(path);
    if (!this.canRead(authorization, name)) throw new Error('File context is not authorized by the current grant and policy');
    const root = await realpath(this.readRoot);
    let target = root;
    const parts = name === '.' ? [] : name.split('/');
    for (const [index, part] of parts.entries()) {
      target = await realpath(await scopedPath(root, join(target, part)));
      // Check the requested file using every resolved prefix, including a directory link.
      // A grant for a single file still need not allow listing its parent.
      const destination = relative(root, join(target, ...parts.slice(index + 1))).split(sep).join('/');
      if (!this.canRead(authorization, destination))
        throw new Error('File context is not authorized by the current grant and policy');
    }
    return target;
  }
}
