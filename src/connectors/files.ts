import { lstat, mkdir, open, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { DeviceAction } from '../endpoint/index.js';

function inside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  );
}

/** Resolves symlinks and missing write parents before applying local capability roots. */
export async function resolveBoundedPath(
  requested: string,
  roots: string[],
  writing = false,
): Promise<string> {
  if (!requested || !Array.isArray(roots) || roots.length === 0 || requested.includes('\0'))
    throw new Error('No authorized file path');
  const canonicalRoots = await Promise.all(roots.map((root) => realpath(path.resolve(root))));
  const candidate = path.isAbsolute(requested)
    ? path.resolve(requested)
    : path.resolve(canonicalRoots[0]!, requested);
  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch (error) {
    if (!writing || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const suffix: string[] = [];
    let parent = candidate;
    while (true) {
      try {
        const existing = await realpath(parent);
        resolved = path.join(existing, ...suffix.reverse());
        break;
      } catch (parentError) {
        if ((parentError as NodeJS.ErrnoException).code !== 'ENOENT') throw parentError;
        const next = path.dirname(parent);
        if (next === parent) throw new Error('No existing parent for file');
        suffix.push(path.basename(parent));
        parent = next;
      }
    }
  }
  if (!canonicalRoots.some((root) => inside(resolved, root)))
    throw new Error('File path is outside authorized roots');
  return resolved;
}

export interface FileExecutionPolicy {
  readRoots: string[];
  writeRoots: string[];
  maximumBytes?: number;
  maximumTransferBytes?: number;
  now?: () => number;
}

export async function executeFileAction(
  action: Pick<DeviceAction, 'kind' | 'args' | 'grant'>,
  policy: FileExecutionPolicy,
): Promise<unknown> {
  if (action.grant?.expiresAt !== undefined && action.grant.expiresAt <= (policy.now ?? Date.now)())
    throw new Error('Action authorization expired');
  const requested = action.args.path;
  if (typeof requested !== 'string') throw new Error('File action requires path');
  const writing = action.kind === 'write_file';
  const authorized = await resolveBoundedPath(
    requested,
    writing ? policy.writeRoots : policy.readRoots,
    writing,
  );
  const grantRoots = writing ? action.grant?.writeRoots : action.grant?.readRoots;
  if (grantRoots) await resolveBoundedPath(authorized, grantRoots, writing);
  const maximum = policy.maximumBytes ?? 1_000_000;
  if (action.kind === 'read_file') {
    if (action.args.representation === 'bytes') {
      const file = await open(authorized, 'r');
      try {
        const info = await file.stat();
        const version = [info.dev, info.ino, info.size, info.ctimeMs, info.mtimeMs].join('/');
        const offset = action.args.offset;
        if (!info.isFile() || info.size > (policy.maximumTransferBytes ?? maximum) ||
            typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > info.size ||
            (action.args.version !== undefined && action.args.version !== version))
          throw new Error('Invalid or changed file transfer');
        const chunk = Buffer.alloc(Math.min(info.size - offset, 128 * 1024));
        const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
        const after = await file.stat();
        if (bytesRead !== chunk.length || after.ctimeMs !== info.ctimeMs || after.mtimeMs !== info.mtimeMs)
          throw new Error('File changed during transfer');
        return { size: info.size, version, offset, data: chunk.toString('base64') };
      } finally {
        await file.close();
      }
    }
    const details = await stat(authorized);
    if (details.isFile() && details.size > maximum && action.args.representation === 'text')
      throw new Error('This resource exceeds the inline text limit. Use as="file" with a native workspace');
    if (!details.isFile() || details.size > maximum)
      throw new Error('Requested file exceeds limits or is not a regular file');
    const bytes = await readFile(authorized);
    let content: string;
    if (action.args.representation === 'text') {
      try {
        if (bytes.includes(0)) throw new Error();
        content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        throw new Error('This resource is binary. Read it as a workspace file using as="file"');
      }
    } else content = bytes.toString('utf8');
    if (Buffer.byteLength(content) > maximum) throw new Error('Requested file changed beyond read limit');
    return { path: authorized, content };
  }
  if (action.kind === 'write_file') {
    if (typeof action.args.content !== 'string' || Buffer.byteLength(action.args.content) > maximum)
      throw new Error('Invalid or oversized file content');
    await mkdir(path.dirname(authorized), { recursive: true });
    // Recheck after parent creation; write the resolved path rather than an unchecked symlink.
    const checked = await resolveBoundedPath(authorized, policy.writeRoots, true);
    if (grantRoots) await resolveBoundedPath(checked, grantRoots, true);
    const temporary = path.join(path.dirname(checked), `.x-agent-${randomUUID()}.tmp`);
    await writeFile(temporary, action.args.content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(temporary, checked);
    return { path: checked, bytes: Buffer.byteLength(action.args.content) };
  }
  if (action.kind === 'list_files') {
    const entries = await readdir(authorized, { withFileTypes: true });
    if (entries.length > 2_000) throw new Error('Directory exceeds listing limit');
    return {
      path: authorized,
      entries: entries
        .filter((entry) => !entry.name.startsWith('.x-agent-'))
        .map((entry) => ({
          name: entry.name,
          path: path.join(authorized, entry.name),
          kind: entry.isSymbolicLink() ? 'symlink' : entry.isDirectory() ? 'directory' : 'file',
        })),
    };
  }
  throw new Error('Unsupported file action');
}

/** Enumerates only regular files; symlink traversal is deliberately excluded. */
export async function listBoundedFiles(
  root: string,
  options: { maximumFiles?: number; extensions?: string[] } = {},
): Promise<string[]> {
  const canonical = await realpath(root);
  const maximum = options.maximumFiles ?? 500;
  const results: string[] = [];
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const target = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await visit(target);
      else if (
        entry.isFile() &&
        (!options.extensions || options.extensions.includes(path.extname(target).toLowerCase()))
      ) {
        // The file must remain inside the configured root after canonicalization.
        await resolveBoundedPath(target, [canonical]);
        results.push(target);
        if (results.length > maximum) throw new Error('Observed directory exceeds file limit');
      }
    }
  }
  if (!(await lstat(canonical)).isDirectory()) throw new Error('Observation root is not a directory');
  await visit(canonical);
  return results.sort();
}
