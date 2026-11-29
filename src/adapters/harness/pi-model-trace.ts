import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { ModelTraceEvent } from './types.js';

// The request is provider-shaped. Keep public context and generation options, never transport credentials.
const publicFields = [
  'model',
  'messages',
  'input',
  'instructions',
  'system',
  'contents',
  'systemInstruction',
  'tools',
  'tool_choice',
  'toolConfig',
  'stream',
  'temperature',
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens',
  'response_format',
];
const privateFields = new Set([
  'reasoning',
  'reasoning_content',
  'reasoning_details',
  'thinking',
  'thinkingSignature',
  'thoughtSignature',
  'encrypted_content',
  'authorization',
  'api_key',
  'apiKey',
  'x-api-key',
  'headers',
]);

function publicValue(value: unknown): unknown {
  if (Array.isArray(value))
    return value
      .filter(
        (item) =>
          !item ||
          typeof item !== 'object' ||
          !(item.thought === true || ['thinking', 'redacted_thinking', 'reasoning'].includes(item.type)),
      )
      .map(publicValue);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !privateFields.has(key))
      .map(([key, child]) => [key, publicValue(child)]),
  );
}

export function publicModelPayload(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const body = value as Record<string, unknown>;
  return Object.fromEntries(
    publicFields.filter((key) => key in body).map((key) => [key, publicValue(body[key])]),
  );
}

export async function modelFetchPayload(input: RequestInfo | URL, init?: RequestInit): Promise<unknown> {
  try {
    const body = init?.body;
    let json: string;
    if (typeof body === 'string') json = body;
    else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) json = new TextDecoder().decode(body);
    else if (body instanceof Blob) json = await body.text();
    else if (body == null && input instanceof Request) json = await input.clone().text();
    else return null;
    return publicModelPayload(JSON.parse(json));
  } catch {
    // Opaque bodies still have an attempt and response; observation never consumes the outgoing body.
    return null;
  }
}

export function publicModelContent(
  message: AssistantMessage,
): Extract<ModelTraceEvent, { type: 'completion' }>['content'] {
  const content: Extract<ModelTraceEvent, { type: 'completion' }>['content'] = [];
  for (const part of message.content) {
    if (part.type === 'text') content.push({ type: 'text', text: part.text });
    if (part.type === 'toolCall')
      content.push({
        type: 'toolCall',
        id: part.id,
        name: part.name,
        arguments: publicValue(part.arguments),
      });
  }
  return content;
}
