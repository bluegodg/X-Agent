import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { localhostHostValidation, toNodeHandler } from '@modelcontextprotocol/node';
import {
  Server,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  isInitializeRequest,
  isJsonContentType,
  isLegacyRequest,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/server';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/server/validators/ajv';
import type { WorkerStart, WorkerTool } from './types.js';

const maxRequestBodySize = 4_000_000;

/** Install this URL and its headers only in the native Session that owns the capability. */
export interface WorkerMcpEndpoint {
  url: string;
  headers: Record<string, string>;
  close(): Promise<void>;
}

type WorkerMcpResult = CallToolResult & {
  structuredContent?: Record<string, string | boolean>;
};

function memoryTool(request: NonNullable<WorkerStart['requestMemory']>): WorkerTool {
  return {
    name: 'request_memory',
    description:
      'Recall a fact or preference from authorized long-term memory for a specific task purpose. Supply the query and why you need it. Use only the returned material for that purpose. An empty result, pending permission, or denial supplies no memory content.',
    schema: {
      type: 'object',
      properties: { query: { type: 'string', minLength: 1 }, purpose: { type: 'string', minLength: 1 } },
      required: ['query', 'purpose'],
      additionalProperties: false,
    },
    execute: async ({ query, purpose }) => {
      if (typeof query !== 'string' || !query.trim() || typeof purpose !== 'string' || !purpose.trim())
        throw new Error('request_memory requires a nonempty query and task purpose');
      return request(query, purpose);
    },
  };
}

export async function openWorkerMcp(
  tools: WorkerTool[],
  options: { requestMemory?: WorkerStart['requestMemory'] } = {},
): Promise<WorkerMcpEndpoint> {
  const schemaValidator = new AjvJsonSchemaValidator();
  const catalog = new Map<
    string,
    { tool: WorkerTool; validate: ReturnType<typeof schemaValidator.getValidator> }
  >();
  for (const tool of [...tools, ...(options.requestMemory ? [memoryTool(options.requestMemory)] : [])]) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(tool.name) || catalog.has(tool.name))
      throw new Error(`Invalid or duplicate tool name: ${tool.name}`);
    if (tool.schema.type !== 'object') throw new Error(`Tool ${tool.name} requires an object schema`);
    catalog.set(tool.name, { tool, validate: schemaValidator.getValidator(tool.schema) });
  }
  const token = 'Bearer ' + randomBytes(32).toString('hex');
  const connections = new Map<string, WebStandardStreamableHTTPServerTransport>();
  const lifetime = new AbortController();
  let origin: string;

  function createWorkerServer(sessionId?: string) {
    // Only a negotiated legacy session gives JSON-RPC IDs a shared namespace across HTTP requests.
    const calls = sessionId
      ? new Map<string | number, { request: string; result: Promise<WorkerMcpResult> }>()
      : undefined;
    const protocol = new Server(
      { name: 'x-agent-worker', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    protocol.setRequestHandler('tools/list', () => ({
      tools: [...catalog.values()].map(({ tool }) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.schema as Tool['inputSchema'],
      })),
    }));
    protocol.setRequestHandler('tools/call', (request, { mcpReq }) => {
      const { name, arguments: args = {} } = request.params;
      const signature = calls
        ? createHash('sha256')
            .update(JSON.stringify([name, args]))
            .digest('hex')
        : '';
      const previous = calls?.get(mcpReq.id);
      if (previous) {
        if (previous.request !== signature)
          throw new Error('MCP request ID reused for a different tool call');
        return previous.result;
      }
      const execute = async (): Promise<WorkerMcpResult> => {
        try {
          const entry = catalog.get(name);
          if (!entry) throw new Error(`Unknown Worker MCP tool: ${name}`);
          const validation = entry.validate(args);
          if (!validation.valid) throw new Error(validation.errorMessage);
          const signal = AbortSignal.any([lifetime.signal, mcpReq.signal]);
          signal.throwIfAborted();
          const toolCallId = sessionId
            ? `mcp:${sessionId}:${JSON.stringify(mcpReq.id)}`
            : `mcp:${randomUUID()}`;
          const value = await entry.tool.execute(args, signal, { toolCallId });
          const metadata: Record<string, string | boolean> = {};
          if (
            name === 'report' &&
            args.state === 'ready' &&
            (value as { recorded?: boolean } | null)?.recorded
          ) {
            metadata['x-agent/replyId'] = toolCallId;
          }
          return {
            content: [
              { type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value ?? null) },
            ],
            ...(Object.keys(metadata).length ? { structuredContent: metadata } : {}),
          };
        } catch (error) {
          return {
            isError: true,
            content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
          };
        }
      };
      if (!calls) return execute();
      const result = execute().then((outcome) => {
        // A ready receipt contains no deliverable. Memory, files and other private results
        // require a fresh authorized call even if a client resends an old request ID.
        if (!outcome.structuredContent?.['x-agent/replyId']) {
          calls.set(mcpReq.id, {
            request: signature,
            result: Promise.resolve({
              isError: true,
              content: [
                {
                  type: 'text',
                  text: 'This MCP call has already finished. Verify the original outcome before issuing a new call.',
                },
              ],
            }),
          });
        }
        return outcome;
      });
      calls.set(mcpReq.id, { request: signature, result });
      return result;
    });
    return protocol;
  }

  async function connectLegacy() {
    const sessionId = randomUUID();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => sessionId,
      enableJsonResponse: true,
    });
    const protocol = createWorkerServer(sessionId);
    await protocol.connect(transport);
    protocol.onclose = () => connections.delete(sessionId);
    connections.set(sessionId, transport);
    return transport;
  }

  const modern = createMcpHandler(() => createWorkerServer(), { legacy: 'reject' });
  const handle = toNodeHandler(
    {
      async fetch(request, { parsedBody } = {}) {
        if (lifetime.signal.aborted) return new Response(null, { status: 401 });
        if (!(await isLegacyRequest(request, parsedBody))) return modern.fetch(request, { parsedBody });

        const sessionId = request.headers.get('mcp-session-id');
        if (sessionId !== null) {
          const transport = connections.get(sessionId);
          return transport
            ? transport.handleRequest(request, { parsedBody })
            : new Response(null, { status: 404 });
        }
        if (!isInitializeRequest(parsedBody)) return new Response(null, { status: 400 });
        const transport = await connectLegacy();
        try {
          return await transport.handleRequest(request, { parsedBody });
        } finally {
          if (!transport.sessionId || lifetime.signal.aborted) await transport.close();
        }
      },
    },
    { maxRequestBodySize },
  );
  const validateHost = localhostHostValidation();
  async function serve(req: IncomingMessage, res: ServerResponse) {
    if (req.url !== '/mcp') return void res.writeHead(404).end();
    if (!validateHost(req, res)) return;
    if (req.headers.origin && req.headers.origin !== origin) return void res.writeHead(403).end();
    if (req.headers.authorization !== token || lifetime.signal.aborted) return void res.writeHead(401).end();
    if (Number(req.headers['content-length']) > maxRequestBodySize) return void res.writeHead(413).end();
    if (req.method !== 'POST') return handle(req, res);
    if (!isJsonContentType(req.headers['content-type'])) return void res.writeHead(415).end();

    // Keep the socket open for the 413 response even if a chunked upload is still in flight.
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > maxRequestBodySize) return void res.writeHead(413).end();
      chunks.push(chunk);
    }
    let body: unknown;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      return void res.writeHead(400).end();
    }
    return handle(req, res, body);
  }
  const listener = createServer((req, res) => {
    void serve(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  let closing: Promise<void> | undefined;
  return {
    url: origin + '/mcp',
    headers: { Authorization: token },
    close: () =>
      (closing ??= (async () => {
        lifetime.abort();
        const stopped = new Promise<void>((resolve) => listener.close(() => resolve()));
        await Promise.all([
          modern.close(),
          ...[...connections.values()].map((connection) => connection.close()),
        ]);
        listener.closeAllConnections();
        await stopped;
      })()),
  };
}
