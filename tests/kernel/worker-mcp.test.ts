import { request as httpRequest } from 'node:http';
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  Client,
  PROTOCOL_VERSION_META_KEY,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import { describe, expect, it, vi } from 'vitest';
import { openWorkerMcp } from '../../src/adapters/harness/worker-mcp.js';
import type { WorkerTool } from '../../src/adapters/harness/types.js';

const report: WorkerTool = {
  name: 'report',
  description: 'Submit work',
  schema: {
    type: 'object',
    properties: { state: { type: 'string' } },
    required: ['state'],
    additionalProperties: false,
  },
  execute: async () => ({ recorded: true }),
};

describe('Assignment-scoped Worker MCP', () => {
  it('serves both protocol generations at the same Assignment address and enforces its grants', async () => {
    const memory = vi.fn(async () => ['approved fact']);
    const endpoint = await openWorkerMcp([report], { requestMemory: memory });
    const other = await openWorkerMcp([]);
    const clients: Client[] = [];
    try {
      for (const mode of ['auto', 'legacy'] as const) {
        const client = new Client({ name: 'contract-test', version: '1' }, { versionNegotiation: { mode } });
        clients.push(client);
        const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
          requestInit: { headers: endpoint.headers },
        });
        await client.connect(transport);
        expect(client.getProtocolEra()).toBe(mode === 'legacy' ? 'legacy' : 'modern');
        if (mode === 'auto') {
          expect(client.getNegotiatedProtocolVersion()).toBe('2026-07-28');
          expect(transport.sessionId).toBeUndefined();
        } else {
          expect(transport.sessionId).toBeTruthy();
        }
        expect((await client.listTools()).tools.map((item) => item.name)).toEqual([
          'report',
          'request_memory',
        ]);
        expect(
          (await client.callTool({ name: 'report', arguments: { state: 'ready', taskId: 'another' } }))
            .isError,
        ).toBe(true);
        expect((await client.callTool({ name: 'ungranted', arguments: {} })).isError).toBe(true);
        const accepted = await client.callTool({ name: 'report', arguments: { state: 'ready' } });
        expect(accepted.content).toEqual([{ type: 'text', text: '{"recorded":true}' }]);
        expect(accepted.structuredContent).toEqual({
          'x-agent/replyId': expect.stringMatching(/^mcp:/),
        });
        await client.callTool({
          name: 'request_memory',
          arguments: { query: 'preference', purpose: 'draft' },
        });
      }
      expect(memory).toHaveBeenCalledWith('preference', 'draft');
      expect(memory).toHaveBeenCalledTimes(2);
      expect((await fetch(other.url, { headers: endpoint.headers })).status).toBe(401);
      expect(
        (await fetch(endpoint.url, { headers: { ...endpoint.headers, Origin: 'https://example.com' } }))
          .status,
      ).toBe(403);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await Promise.all([endpoint.close(), other.close()]);
    }
    await expect(fetch(endpoint.url, { headers: endpoint.headers })).rejects.toThrow();
  });

  it('preserves a legacy ready receipt on retransmission and distinguishes a new client session', async () => {
    const execute = vi.fn(report.execute);
    const endpoint = await openWorkerMcp([{ ...report, execute }]);
    const clients: Client[] = [];
    const connect = async () => {
      const client = new Client(
        { name: 'contract-test', version: '1' },
        { versionNegotiation: { mode: 'legacy' } },
      );
      clients.push(client);
      const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
        requestInit: { headers: endpoint.headers },
      });
      await client.connect(transport);
      return transport.sessionId!;
    };
    const submit = async (session: string, state: string, id = 77) => {
      const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          ...endpoint.headers,
          'Mcp-Session-Id': session,
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: { name: 'report', arguments: { state } },
        }),
      });
      return (await response.json()) as {
        result?: { structuredContent: Record<string, unknown>; isError?: boolean };
        error?: unknown;
      };
    };
    try {
      const session = await connect();
      const first = await submit(session, 'ready');
      expect(first.result?.structuredContent['x-agent/replyId']).toBeTruthy();
      expect(await submit(session, 'ready')).toEqual(first);
      expect((await submit(session, 'progress')).error).toBeTruthy();
      expect(execute).toHaveBeenCalledTimes(1);
      const next = await submit(await connect(), 'ready');
      expect(next.result?.structuredContent['x-agent/replyId']).not.toBe(
        first.result?.structuredContent['x-agent/replyId'],
      );
      expect(execute).toHaveBeenCalledTimes(2);
      const ordinary = await submit(session, 'progress', 78);
      expect(ordinary.result?.isError).toBeFalsy();
      expect((await submit(session, 'progress', 78)).result?.isError).toBe(true);
      expect(execute).toHaveBeenCalledTimes(3);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await endpoint.close();
    }
  });

  it('serves a modern request without prior discovery and separates independent clients using the same JSON-RPC id', async () => {
    const execute = vi.fn(report.execute);
    const endpoint = await openWorkerMcp([{ ...report, execute }]);
    const clients: Client[] = [];
    const sentIds: (string | number)[] = [];
    const callFromNewClient = async () => {
      const client = new Client(
        { name: 'contract-test', version: '1' },
        { versionNegotiation: { mode: { pin: '2026-07-28' } } },
      );
      clients.push(client);
      const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
        requestInit: { headers: endpoint.headers },
        fetch: (url, init) => {
          if (typeof init?.body === 'string') {
            const message = JSON.parse(init.body);
            if (message.method === 'tools/call') sentIds.push(message.id);
          }
          return fetch(url, init);
        },
      });
      await client.connect(transport);
      const result = await client.callTool({ name: 'report', arguments: { state: 'ready' } });
      const receipt = result.structuredContent;
      if (!receipt || typeof receipt !== 'object' || !('x-agent/replyId' in receipt))
        throw new Error('Missing Worker ready receipt');
      return receipt['x-agent/replyId'];
    };
    try {
      const listed = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          ...endpoint.headers,
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
          'MCP-Protocol-Version': '2026-07-28',
          'Mcp-Method': 'tools/list',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/list',
          params: {
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
              [CLIENT_INFO_META_KEY]: { name: 'contract-test', version: '1' },
              [CLIENT_CAPABILITIES_META_KEY]: {},
            },
          },
        }),
      });
      expect(listed.status).toBe(200);
      expect(listed.headers.get('mcp-session-id')).toBeNull();
      expect(await listed.json()).toMatchObject({ result: { tools: [{ name: 'report' }] } });
      const first = await callFromNewClient();
      const second = await callFromNewClient();
      expect(sentIds).toHaveLength(2);
      expect(sentIds[1]).toBe(sentIds[0]);
      expect(first).toEqual(expect.stringMatching(/^mcp:/));
      expect(second).toEqual(expect.stringMatching(/^mcp:/));
      expect(second).not.toBe(first);
      expect(execute).toHaveBeenCalledTimes(2);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await endpoint.close();
    }
  });

  it('rejects unauthorized, oversized and unsupported-version calls before executing report', async () => {
    const execute = vi.fn(report.execute);
    const endpoint = await openWorkerMcp([{ ...report, execute }]);
    const headers = {
      ...endpoint.headers,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'Mcp-Method': 'tools/call',
      'Mcp-Name': 'report',
      'MCP-Protocol-Version': '2026-07-28',
    };
    const body = (version: string) =>
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: version,
            [CLIENT_CAPABILITIES_META_KEY]: {},
            [CLIENT_INFO_META_KEY]: { name: 'contract-test', version: '1' },
          },
          name: 'report',
          arguments: { state: 'ready' },
        },
      });
    const valid = body('2026-07-28');
    const post = (overrides: Record<string, string>, parts = [valid]) =>
      new Promise<number | undefined>((resolve, reject) => {
        const request = httpRequest(
          endpoint.url,
          { method: 'POST', agent: false, headers: { ...headers, Connection: 'keep-alive', ...overrides } },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        request.once('error', (error) =>
          reject(new Error(`POST with ${Object.keys(overrides).join(', ')}: ${error.message}`)),
        );
        for (const part of parts) request.write(part);
        request.end();
      });
    try {
      expect(await post({ Host: 'example.com' })).toBe(403);
      expect(await post({ Authorization: 'Bearer another-assignment' })).toBe(401);
      const oversized = [valid, ' '.repeat(7_000_000 - valid.length)];
      // A declared oversized upload can be rejected from its headers. A chunked upload
      // has no declared size, so the server must count the bytes it actually receives.
      expect(await post({ 'Content-Length': '4000001' }, [])).toBe(413);
      const fixedLength = await fetch(endpoint.url, { method: 'POST', headers, body: oversized.join('') });
      expect(fixedLength.status).toBe(413);
      expect(await post({ 'Transfer-Encoding': 'chunked' }, oversized)).toBe(413);

      const version = '2099-01-01';
      const rejected = await fetch(endpoint.url, {
        method: 'POST',
        headers: { ...headers, 'MCP-Protocol-Version': version },
        body: body(version),
      });
      expect(rejected.status).toBe(400);
      expect(await rejected.json()).toMatchObject({
        error: {
          code: -32022,
          data: { requested: version, supported: expect.arrayContaining(['2026-07-28']) },
        },
      });
      expect(execute).not.toHaveBeenCalled();
      expect(await post({})).toBe(200);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await endpoint.close();
    }
  });
});
