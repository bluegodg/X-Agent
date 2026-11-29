import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

export interface DshProviderRequest {
  sequence: number;
  path: string;
  body: Record<string, any>;
}

export type DshModelReply = string | { name: string; arguments: Record<string, unknown> };

/**
 * Only the remote model is controlled. Tests using this endpoint still have to
 * create the real DSH runtime, Session, tools, persistence and execution process.
 */
export async function createDshProviderFixture(
  respond: (request: DshProviderRequest, response: ServerResponse, incoming: IncomingMessage) => void | Promise<void>,
) {
  const requests: DshProviderRequest[] = [];
  const failures: string[] = [];
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    try {
      let text = '';
      for await (const chunk of request) {
        text += String(chunk);
        if (Buffer.byteLength(text) > 4_000_000) throw new Error('Fixture request exceeds its bound');
      }
      const entry = {
        sequence: requests.length + 1,
        path: request.url ?? '/',
        body: text ? (JSON.parse(text) as Record<string, any>) : {},
      };
      requests.push(entry);
      await respond(entry, response, request);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: failures.at(-1), type: 'fixture_error' } }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No local DSH provider address');
  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    requests,
    failures,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

/** Wire-format completion for the actual DSH OpenAI-compatible provider. */
export function answerDshModel(
  request: DshProviderRequest,
  response: ServerResponse,
  reply: DshModelReply,
): void {
  if (/\/messages(?:\?|$)/.test(request.path)) {
    answerDshMessages(request, response, reply);
    return;
  }
  const call = typeof reply !== 'string';
  const id = `dsh-fixture-${request.sequence}`;
  const toolCall = call
    ? {
        id: `dsh-native-call-${request.sequence}`,
        type: 'function',
        function: { name: reply.name, arguments: JSON.stringify(reply.arguments) },
      }
    : undefined;
  const usage = { prompt_tokens: 16, completion_tokens: 12, total_tokens: 28 };
  const model = String(request.body.model ?? 'dsh-fixture-model');
  if (request.body.stream === false) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id,
        object: 'chat.completion',
        created: 1,
        model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: call ? null : reply,
              ...(toolCall ? { tool_calls: [toolCall] } : {}),
            },
            finish_reason: call ? 'tool_calls' : 'stop',
          },
        ],
        usage,
      }),
    );
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  response.write(
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            ...(call ? { tool_calls: [{ index: 0, ...toolCall }] } : { content: reply }),
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  response.end(
    `data: ${JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }],
      usage,
    })}\n\ndata: [DONE]\n\n`,
  );
}

/** The official DSH DeepSeek provider uses the Messages protocol. */
export function answerDshMessages(
  request: DshProviderRequest,
  response: ServerResponse,
  reply: DshModelReply,
): void {
  const call = typeof reply !== 'string';
  const id = `dsh-messages-fixture-${request.sequence}`;
  const model = String(request.body.model ?? 'deepseek-v4-flash');
  const content = call
    ? [{ type: 'tool_use', id: `dsh-tool-${request.sequence}`, name: reply.name, input: reply.arguments }]
    : [{ type: 'text', text: reply }];
  if (request.body.stream === false) {
    response.writeHead(200, { 'content-type': 'application/json', 'request-id': id });
    response.end(
      JSON.stringify({
        id,
        type: 'message',
        role: 'assistant',
        model,
        content,
        stop_reason: call ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 16, output_tokens: 12 },
      }),
    );
    return;
  }
  response.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    'request-id': id,
  });
  const emit = (type: string, data: Record<string, unknown>) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  emit('message_start', {
    message: {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 16, output_tokens: 0 },
    },
  });
  if (call) {
    emit('content_block_start', {
      index: 0,
      content_block: { type: 'tool_use', id: `dsh-tool-${request.sequence}`, name: reply.name, input: {} },
    });
    emit('content_block_delta', {
      index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.arguments) },
    });
  } else {
    emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply } });
  }
  emit('content_block_stop', { index: 0 });
  emit('message_delta', {
    delta: { stop_reason: call ? 'tool_use' : 'end_turn', stop_sequence: null },
    usage: { output_tokens: 12 },
  });
  emit('message_stop', {});
  response.end();
}

export function dshMessageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content))
    return content
      .map((value) => dshMessageText(value))
      .filter(Boolean)
      .join('\n');
  if (content && typeof content === 'object') {
    const value = content as Record<string, unknown>;
    return typeof value.text === 'string' ? value.text : JSON.stringify(value);
  }
  return '';
}

export async function waitForDshEvidence<T>(
  read: () => T | undefined | Promise<T | undefined>,
  label: string,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Timed out waiting for actual DSH evidence: ${label}`);
}
