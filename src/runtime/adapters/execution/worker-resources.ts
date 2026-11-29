import { basename } from 'node:path';
import { executeFileAction } from '../../../connectors/files.js';
import { MAX_ARTIFACT_BYTES } from '../../../kernel/execution/contracts.js';

export function fileResourceRoot(name: string) {
  return 'files:' + (name === 'input' ? 'inbox' : name) + '/';
}

export function parseWorkerResource(value: unknown) {
  if (typeof value !== 'string' || value.length > 4096) throw new Error('A resource reference is required');
  if (/^artifact:[^/\\:\s\x00-\x1f]{1,500}$/u.test(value))
    return { kind: 'artifact' as const, id: value.slice('artifact:'.length) };
  const match = /^files:([\w.-]+)(?:\/(.*))?$/u.exec(value);
  if (!match) throw new Error('Use a files:inbox/ or artifact:<id> reference');
  const name = match[1] === 'inbox' ? 'input' : match[1]!;
  const tail = match[2] ?? '';
  const directory = !tail || tail.endsWith('/');
  const parts = tail ? tail.replace(/\/$/u, '').split('/') : [];
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/u.test(part)))
    throw new Error('Resource must name a path inside its authorized directory');
  return { kind: 'files' as const, name, path: parts.join('/') || '.', directory };
}

type FileCommand = { name: 'list_files' | 'read_file'; args: Record<string, unknown> };
interface FileAccess {
  localRoot?: string;
  remote?: (command: FileCommand) => Promise<unknown>;
  exposeDirectory: boolean;
  active: () => Promise<unknown>;
  stage: (resource: string, name: string, bytes: Uint8Array) => Promise<string>;
  recordText: (text: string) => Promise<unknown>;
}

export async function readWorkerFile(
  source: ReturnType<typeof parseWorkerResource> & { kind: 'files' },
  asFile: boolean,
  access: FileAccess,
) {
  const invoke = (name: FileCommand['name'], extra: Record<string, unknown> = {}) => {
    const args = { resource: source.name, path: source.path, ...extra };
    if (access.remote) return access.remote({ name, args });
    if (!access.localRoot) throw new Error('Resource has no accessible location on this node');
    return executeFileAction({ kind: name, args }, {
      readRoots: [access.localRoot], writeRoots: [], maximumTransferBytes: MAX_ARTIFACT_BYTES,
    });
  };
  const root = fileResourceRoot(source.name);
  const resource = root + (source.path === '.' ? '' : source.path + (source.directory ? '/' : ''));
  if (source.directory) {
    if (asFile) throw new Error('Use a file reference to obtain a workspace file');
    const listing = (await invoke('list_files')) as {
      path: string;
      entries: { name: string; kind: string }[];
    };
    const entries = listing.entries
      .filter((entry) => ['directory', 'file'].includes(entry.kind))
      .map(({ name, kind }) => ({
        name,
        kind,
        resource: resource + name + (kind === 'directory' ? '/' : ''),
      }));
    await access.active();
    return { resource, entries, ...(access.exposeDirectory ? { directory: listing.path } : {}) };
  }
  if (!asFile) {
    const { content } = (await invoke('read_file', { representation: 'text' })) as { content: string };
    if (typeof content !== 'string') throw new Error('File read returned no text');
    await access.active();
    await access.recordText(content);
    return { resource, text: content };
  }
  const chunks: Buffer[] = [];
  let offset = 0;
  let version: string | undefined;
  for (;;) {
    const chunk = (await invoke('read_file', { representation: 'bytes', offset, version })) as {
      offset: number;
      size: number;
      data: string;
      version: string;
    };
    if (
      !Number.isSafeInteger(chunk.size) ||
      chunk.size < offset ||
      chunk.size > MAX_ARTIFACT_BYTES ||
      chunk.offset !== offset ||
      !chunk.version ||
      (version && version !== chunk.version)
    )
      throw new Error('Invalid or changed file transfer');
    const bytes = Buffer.from(chunk.data, 'base64');
    if (offset + bytes.length > chunk.size || (!bytes.length && offset < chunk.size))
      throw new Error('Incomplete file transfer');
    chunks.push(bytes);
    offset += bytes.length;
    await access.active();
    if (offset === chunk.size) break;
    version = chunk.version;
  }
  const path = await access.stage(resource, basename(source.path), Buffer.concat(chunks, offset));
  await access.active();
  return { resource, path };
}
