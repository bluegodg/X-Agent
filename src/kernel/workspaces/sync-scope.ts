import { portableWorkspacePath, WorkspaceError } from './index.js';

export const WORKSPACE_SYNC_CHUNK_BYTES = 8 * 1024 * 1024;
export interface WorkspaceSyncLink {
  target: string;
  kind: 'file' | 'directory';
}
export interface WorkspaceSyncManifest {
  files: Record<string, string>;
  directories: string[];
  chunks?: Record<string, string[]>;
  links?: Record<string, WorkspaceSyncLink>;
  executables?: string[];
}

// Only the exact temporary name allocated for an atomic VFS write is reserved.
export function isWorkspaceSyncExcluded(path: string) {
  return path
    .split('/')
    .some((name) => /^\.x-agent-vfs-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(name));
}
const validHash = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
function invalid(): never {
  throw new WorkspaceError('INVALID', '工作区同步清单无效');
}
function dictionary(value: unknown) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function canonicalWorkspaceManifest(manifest: WorkspaceSyncManifest): WorkspaceSyncManifest {
  if (
    !manifest ||
    !dictionary(manifest.files) ||
    !Array.isArray(manifest.directories) ||
    (manifest.chunks !== undefined && !dictionary(manifest.chunks)) ||
    (manifest.links !== undefined && !dictionary(manifest.links)) ||
    (manifest.executables !== undefined && !Array.isArray(manifest.executables))
  )
    invalid();
  const normalized = new Set<string>();
  const directories = new Set(manifest.directories);
  const paths = [
    ...manifest.directories,
    ...Object.keys(manifest.files),
    ...Object.keys(manifest.links ?? {}),
  ];
  for (const path of paths) {
    if (typeof path !== 'string' || portableWorkspacePath(path) === '.' || isWorkspaceSyncExcluded(path))
      invalid();
    const key = path.normalize('NFC').toLowerCase();
    if (normalized.has(key))
      throw new WorkspaceError('CONFLICT', '工作区清单包含重名或类型冲突的路径：' + path);
    normalized.add(key);
    const slash = path.lastIndexOf('/');
    if (slash >= 0 && !directories.has(path.slice(0, slash)))
      throw new WorkspaceError('INVALID', '工作区清单缺少父目录：' + path);
  }
  const files = Object.fromEntries(Object.entries(manifest.files).sort(([a], [b]) => (a < b ? -1 : 1)));
  const hashes = new Set(Object.values(files));
  for (const hash of hashes) if (!validHash(hash)) invalid();
  const executables = [...(manifest.executables ?? [])].sort();
  if (
    new Set(executables).size !== executables.length ||
    executables.some((path) => typeof path !== 'string' || !Object.hasOwn(files, path))
  )
    invalid();
  const chunks = Object.keys(manifest.chunks ?? {})
    .sort()
    .map((hash) => {
      const pieces = manifest.chunks![hash];
      if (!hashes.has(hash) || !Array.isArray(pieces) || !pieces.length || !pieces.every(validHash))
        invalid();
      return [hash, pieces] as const;
    });
  const links = Object.keys(manifest.links ?? {})
    .sort()
    .map((path) => {
      const entry = manifest.links![path];
      if (
        !entry ||
        typeof entry.target !== 'string' ||
        !entry.target ||
        !['directory', 'file'].includes(entry.kind) ||
        isWorkspaceSyncExcluded(entry.target)
      )
        invalid();
      portableWorkspacePath(entry.target);
      // Refer directly to a real tree entry. Relative chains are flattened by the originating device.
      if (
        entry.kind === 'directory'
          ? entry.target !== '.' && !directories.has(entry.target)
          : !Object.hasOwn(files, entry.target)
      )
        invalid();
      return [path, { target: entry.target, kind: entry.kind }] as const;
    });
  return {
    files,
    directories: [...directories].sort(),
    ...(chunks.length && { chunks: Object.fromEntries(chunks) }),
    ...(links.length && { links: Object.fromEntries(links) }),
    ...(executables.length && { executables }),
  };
}

type PathChanges = { add?: string[]; remove?: string[] };
export interface WorkspaceManifestDelta {
  files?: Record<string, string | null>;
  chunks?: Record<string, string[] | null>;
  links?: Record<string, WorkspaceSyncLink | null>;
  directories?: PathChanges;
  executables?: PathChanges;
}

function changedValues<T>(base: Record<string, T> = {}, next: Record<string, T> = {}) {
  const changes: Record<string, T | null> = Object.create(null);
  for (const key of Object.keys(base)) if (!Object.hasOwn(next, key)) changes[key] = null;
  for (const [key, value] of Object.entries(next))
    if (!Object.hasOwn(base, key) || JSON.stringify(value) !== JSON.stringify(base[key]))
      changes[key] = value;
  return Object.keys(changes).length ? changes : undefined;
}
function changedPaths(base: string[] = [], next: string[] = []): PathChanges | undefined {
  const old = new Set(base),
    current = new Set(next);
  const add = next.filter((path) => !old.has(path)),
    remove = base.filter((path) => !current.has(path));
  return add.length || remove.length
    ? { ...(add.length && { add }), ...(remove.length && { remove }) }
    : undefined;
}
export function workspaceManifestDelta(
  base: WorkspaceSyncManifest,
  next: WorkspaceSyncManifest,
): WorkspaceManifestDelta {
  return {
    files: changedValues(base.files, next.files),
    chunks: changedValues(base.chunks, next.chunks),
    links: changedValues(base.links, next.links),
    directories: changedPaths(base.directories, next.directories),
    executables: changedPaths(base.executables, next.executables),
  };
}
function applyValues<T>(base: Record<string, T> | undefined, changes: Record<string, T | null> | undefined) {
  if (changes === undefined) return base ?? {};
  if (!dictionary(changes)) invalid();
  const result = new Map(Object.entries(base ?? {}));
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) {
      if (!result.delete(key)) invalid();
    } else result.set(key, value);
  }
  return Object.fromEntries(result);
}
function applyPaths(base: string[] | undefined, changes: PathChanges | undefined) {
  if (changes === undefined) return base ?? [];
  if (!dictionary(changes) || Object.keys(changes).some((key) => key !== 'add' && key !== 'remove'))
    invalid();
  const result = new Set(base);
  const seen = new Set<string>();
  for (const key of ['remove', 'add'] as const) {
    const paths = changes[key];
    if (paths === undefined) continue;
    if (!Array.isArray(paths)) invalid();
    for (const path of paths) {
      if (
        typeof path !== 'string' ||
        seen.has(path) ||
        (key === 'remove' ? !result.has(path) : result.has(path))
      )
        invalid();
      seen.add(path);
      if (key === 'remove') result.delete(path);
      else result.add(path);
    }
  }
  return [...result];
}
export function applyWorkspaceManifestDelta(
  base: WorkspaceSyncManifest,
  changes: WorkspaceManifestDelta,
): WorkspaceSyncManifest {
  if (
    !dictionary(changes) ||
    Object.keys(changes).some(
      (key) => !['files', 'chunks', 'links', 'directories', 'executables'].includes(key),
    )
  )
    invalid();
  return canonicalWorkspaceManifest({
    files: applyValues(base.files, changes.files),
    chunks: applyValues(base.chunks, changes.chunks),
    links: applyValues(base.links, changes.links),
    directories: applyPaths(base.directories, changes.directories),
    executables: applyPaths(base.executables, changes.executables),
  });
}
