import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { basename, extname, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { resolveBoundedPath } from '../../../connectors/files.js';
import type { NativeToolCall, NativeToolResult } from '../../../adapters/harness/types.js';
import { MAX_ARTIFACT_BYTES } from '../../../kernel/execution/contracts.js';
import { writeAtomicFile } from '../atomic-json.js';

export type NativeToolEffect = 'read' | 'local' | 'process' | 'external' | 'opaque';
export interface NativeToolPolicy {
  pattern: string;
  effect: NativeToolEffect;
  recipientIds?: string[];
  recipientArgument?: string;
}
export interface ManagedNativeToolCall extends NativeToolCall {
  effect: NativeToolEffect;
  recipientIds?: string[];
}
export interface NativeToolIntent extends ManagedNativeToolCall {
  state: 'started' | 'result' | 'unknown';
  startedAt: string;
  finishedAt?: string;
  isError?: boolean;
  /** Bounded actual output retained independently of management transport availability. */
  resultText?: string;
  manualResolution?: 'completed' | 'not_executed';
}
export interface NativeToolObservation {
  toolCallId: string;
  toolName: string;
  effect: NativeToolEffect;
  state: NativeToolIntent['state'];
  startedAt: string;
  finishedAt?: string;
}

/** These tools already cross an X-Agent-owned business/authorization boundary. */
export const workerMcpToolNames = new Set([
  'get_resource',
  'publish',
  'input_handback',
  'request_decision',
  'request_memory',
  'propose_learning',
  'delegate',
  'report',
]);

function patternMatches(pattern: string, name: string): boolean {
  if (!pattern || pattern.length > 200) throw new Error('Native tool policy pattern is invalid');
  const escaped = pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${escaped.join('.*')}$`).test(name);
}
function argumentAt(input: Record<string, unknown>, path: string): unknown {
  let value: unknown = input;
  for (const key of path.split('.')) {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/** Declaration lookup only. It does not infer shell effects or recipients from command strings. */
export function classifyNativeTool(
  call: NativeToolCall,
  policies: NativeToolPolicy[] = [],
): ManagedNativeToolCall {
  const policy = policies.find((item) => patternMatches(item.pattern, call.toolName));
  const defaults: Record<string, NativeToolEffect> = {
    read: 'read',
    grep: 'read',
    find: 'read',
    ls: 'read',
    tool_search: 'read',
    write: 'local',
    edit: 'local',
    bash: 'process',
    powershell: 'process',
    codemode: 'process',
  };
  const dynamic = policy?.recipientArgument ? argumentAt(call.input, policy.recipientArgument) : undefined;
  const actualRecipients = Array.isArray(dynamic) ? dynamic : typeof dynamic === 'string' ? [dynamic] : [];
  const recipientIds = [
    ...new Set(
      [...(policy?.recipientIds ?? []), ...actualRecipients]
        .filter((value): value is string => typeof value === 'string' && !!value.trim())
        .map((value) => value.trim()),
    ),
  ];
  if (recipientIds.some((id) => id.length > 500) || recipientIds.length > 100)
    throw new Error('Native tool recipient declaration exceeds bounds');
  return {
    toolName: call.toolName,
    toolCallId: call.toolCallId,
    input: call.input,
    ...(call.parentToolCallId ? { parentToolCallId: call.parentToolCallId } : {}),
    effect: policy?.effect ?? defaults[call.toolName] ?? 'opaque',
    ...(recipientIds.length ? { recipientIds } : {}),
  };
}

/** The bridge records the actual result/excerpt, not a second read of a possibly changed input file. */
export function nativeResultText(result: NativeToolResult, maximum = 64_000): string | undefined {
  const text = result.content
    .flatMap((part) => {
      if (typeof part === 'string') return [part];
      if (
        part &&
        typeof part === 'object' &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string'
      )
        return [(part as { text: string }).text];
      return [];
    })
    .join('\n');
  if (!text.trim()) return undefined;
  return text.length <= maximum
    ? text
    : text.slice(0, maximum) + '\n[Native result excerpt. Complete output remains in the native Session.]';
}

export function nativeObservations(intents: NativeToolIntent[] = []): NativeToolObservation[] {
  return intents.map(({ toolCallId, toolName, effect, state, startedAt, finishedAt }) => ({
    toolCallId,
    toolName,
    effect,
    state,
    startedAt,
    ...(finishedAt ? { finishedAt } : {}),
  }));
}
export function hasUnknownNativeEffects(intents: NativeToolIntent[] = []): boolean {
  return intents.some((intent) => intent.effect !== 'read' && intent.state !== 'result');
}

export type PublishedNativeFile = {
  path: string;
  name: string;
  bytes: number;
} & (
  | { kind: 'text'; text: string; contentHash: string }
  | { kind: 'bytes'; content: Uint8Array; mediaType: string; contentHash: string }
  | { kind: 'native-reference'; reason: string; contentHash?: string }
);

const fileMediaTypes: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
};

/** Prepare one version of a task resource in the execution environment that owns the workspace. */
export async function stageWorkerResource(
  cwd: string, resource: string, name: string, content: Uint8Array,
): Promise<string> {
  if (content.byteLength > MAX_ARTIFACT_BYTES) throw new Error('Worker resource exceeds the materialization limit');
  const folder = join(cwd, '.x-agent-resources');
  await resolveBoundedPath(folder, [cwd], true);
  await mkdir(folder, { recursive: true });
  if ((await lstat(folder)).isSymbolicLink()) throw new Error('Resource staging directory must not be a link');
  const canonical = await resolveBoundedPath(folder, [cwd]);
  const version = createHash('sha256').update(resource).update('\0').update(content).digest('hex');
  const leaf = basename(name.replaceAll('\\', '/')).replace(/[<>:"|?*\x00-\x1f]/g, '_').slice(-125).replace(/[. ]+$/, '') || 'resource';
  const file = join(canonical, version + '-' + leaf);
  await writeAtomicFile(file, content);
  return '.x-agent-resources/' + basename(file);
}

function nativePath(path: string, cwd: string): string {
  const normal = path.replace(/^@/, '').replaceAll('\u202f', ' ');
  if (normal === '~') return homedir();
  if (normal.startsWith('~/') || normal.startsWith('~\\')) return resolve(homedir(), normal.slice(2));
  return resolve(cwd, normal);
}

/** Publishing is limited to the chosen workspace. This does not sandbox trusted native code. */
export async function readNativeArtifact(
  cwd: string,
  path: string,
  name?: string,
): Promise<PublishedNativeFile> {
  if (!path || path.length > 16_000) throw new Error('Native artifact path is invalid');
  const canonical = await resolveBoundedPath(nativePath(path, cwd), [cwd]);
  const handle = await open(canonical, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  let body: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Native artifact is not a regular file');
    if (info.size > MAX_ARTIFACT_BYTES)
      return {
        kind: 'native-reference', path: canonical, name: name || basename(canonical), bytes: info.size,
        reason: 'Native file exceeds the task artifact transfer limit and remains on the execution node.',
      };
    body = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < body.length) {
      const { bytesRead } = await handle.read(body, offset, body.length - offset, offset);
      if (bytesRead === 0) throw new Error('Native artifact changed while it was being published');
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== info.size || after.mtimeMs !== info.mtimeMs)
      throw new Error('Native artifact changed while it was being published');
  } finally {
    await handle.close();
  }
  const base = {
    path: canonical,
    name: name || relative(cwd, canonical).replaceAll('\\', '/'),
    bytes: body.length,
    contentHash: createHash('sha256').update(body).digest('hex'),
  };
  const mediaType = fileMediaTypes[extname(base.name).toLowerCase()] ?? fileMediaTypes[extname(canonical).toLowerCase()];
  if (!mediaType && body.length <= 1_000_000 && !body.includes(0)) {
    try {
      // Keeping a UTF-8 BOM preserves the original bytes across the existing text bridge.
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
      return { ...base, kind: 'text', text };
    } catch { /* Other encodings travel as bytes. */ }
  }
  return { ...base, kind: 'bytes', mediaType: mediaType ?? 'application/octet-stream', content: body };
}
