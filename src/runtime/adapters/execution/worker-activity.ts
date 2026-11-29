import type { WorkerEvent } from '../../../adapters/harness/types.js';
import type { WorkerActivity } from '../../../kernel/execution/contracts.js';

const toolPreviewLimit = 8192;
const textLimit = 200_000;

function bounded(text: string, limit: number) {
  const suffix = '\n…（已截断）';
  return text.length > limit ? text.slice(0, limit - suffix.length) + suffix : text;
}

function publicText(text: string, limit: number, secret?: string) {
  let safe = secret ? text.replaceAll(secret, '[redacted]') : text;
  safe = safe
    .replace(
      /-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/g,
      '[redacted private key]',
    )
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9=+/._~-]+/gi, '$1 [redacted]')
    .replace(
      /(\b(?:[\w.-]{0,80}(?:api[_-]?key|password|secret|token)|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&}]+)/gi,
      '$1[redacted]',
    )
    .replace(/\b(sk-(?:[a-zA-Z0-9_-]{14,})|gh[pousr]_[a-zA-Z0-9]{20,})\b/g, '[redacted]');
  return bounded(safe, limit);
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

// Tool payloads can also carry environment, credentials, raw model blocks and private
// memory deliveries. Only extract the presentation fields native tools expose to users.
function toolPreview(event: WorkerEvent): string | undefined {
  const name = (event.toolName ?? '').toLowerCase();
  const report = name === 'mcp__x_agent__report' || name === 'report';
  if (event.type === 'tool_start') {
    const input = record(event.input);
    if (report)
      return [input.state, input.text, input.question]
        .filter((value) => typeof value === 'string')
        .join('\n');
    if (name.startsWith('mcp__') || name.startsWith('mcp:')) return;
    if (typeof event.input === 'string') return event.input;
    return ['command', 'cmd', 'path', 'file_path', 'pattern', 'query', 'description']
      .flatMap((key) => (typeof input[key] === 'string' ? [input[key]] : []))
      .join('\n');
  }
  if (report) {
    if (event.isError) return;
    const output = event.output;
    const body = record(output);
    const content = Array.isArray(output) ? output : body.content;
    const first = Array.isArray(content) ? content[0] : undefined;
    const encoded =
      typeof output === 'string' ? output : record(first).type === 'text' ? record(first).text : undefined;
    if (body.recorded === true) return '{"recorded":true}';
    if (typeof encoded === 'string' && encoded.length <= toolPreviewLimit) {
      try {
        if (record(JSON.parse(encoded)).recorded === true) return '{"recorded":true}';
      } catch {
        /* A tool failure or an unrecognized MCP response exposes only its status. */
      }
    }
    return;
  }
  if (name.startsWith('mcp__') || name.startsWith('mcp:')) return;
  const output = event.output;
  if (typeof output === 'string') return output;
  const object = record(output);
  const content = Array.isArray(output) ? output : object.content;
  if (Array.isArray(content)) {
    return content
      .flatMap((block) => {
        const part = record(block);
        return part.type === 'text' && typeof part.text === 'string' ? [part.text] : [];
      })
      .join('\n');
  }
  return ['stdout', 'stderr', 'output', 'message']
    .flatMap((key) => (typeof object[key] === 'string' ? [object[key]] : []))
    .join('\n');
}

export function workerActivity(event: WorkerEvent, sequence: number, secret?: string): WorkerActivity {
  const tool = event.type === 'tool_start' || event.type === 'tool_end';
  const text = tool ? toolPreview(event) : event.text;
  return {
    sequence,
    at: new Date().toISOString(),
    type: event.type,
    ...(text && { text: publicText(text, tool ? toolPreviewLimit : textLimit, secret) }),
    ...(event.toolName && { toolName: event.toolName.slice(0, 128) }),
    ...(event.toolCallId && { toolCallId: event.toolCallId.slice(0, 500) }),
    ...(event.nativeMessageId && { nativeMessageId: event.nativeMessageId.slice(0, 500) }),
    ...(event.phase && { phase: event.phase }),
    ...(event.isError !== undefined && { isError: event.isError }),
    ...(event.codexPermissions && { codexPermissions: event.codexPermissions }),
  };
}
