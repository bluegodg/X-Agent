import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import type { NodeCommand } from '../adapters/execution/node-broker.js';
import type { WorkspaceNodeRequest } from '../workspace-node.js';

interface Acknowledgement {
  type: 'ack';
  id: string;
  refreshCatalog?: string;
}
type HostMessage = Acknowledgement
  | { type: 'command'; command: NodeCommand }
  | { type: 'fileCommand'; commandId: string }
  | { type: 'workspace'; request: WorkspaceNodeRequest };

interface NodeControlOptions {
  hostUrl: string;
  nodeId: string;
  token: string;
  signal: AbortSignal;
  onConnectionError?: () => void;
  connected: (exchange: Exchange, signal: AbortSignal) => Promise<void>;
  command: (command: NodeCommand) => Promise<void>;
  fileCommand: (commandId: string) => Promise<void>;
  workspace: (request: WorkspaceNodeRequest) => Promise<void>;
}
type Exchange = (type: 'heartbeat' | 'events', body: unknown, workspace?: boolean) => Promise<Acknowledgement>;

/** Each connection has its own acknowledgements. Command execution outlives a network disconnect. */
export async function runNodeControl(options: NodeControlOptions): Promise<void> {
  const url = new URL(options.hostUrl.replace(/\/$/, '') + '/v1/nodes/' + encodeURIComponent(options.nodeId) + '/control');
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  let backoff = 250;
  const received = new Set<Promise<void>>();
  while (!options.signal.aborted) {
    const socket = new WebSocket(url, {
      headers: { authorization: 'Bearer ' + options.token },
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
    });
    const lifetime = new AbortController();
    const pending = new Map<string, {
      accept: (reply: Acknowledgement) => void;
      reject: (error: Error) => void;
    }>();
    const disconnect = () => socket.terminate();
    function handle(work: Promise<void>) {
      received.add(work);
      void work.catch(disconnect).finally(() => received.delete(work));
    }
    const closed = new Promise<void>((resolve) => socket.once('close', () => {
      lifetime.abort();
      for (const item of pending.values()) item.reject(new Error('Node control connection closed'));
      pending.clear();
      resolve();
    }));
    const exchange: Exchange = async (type, body, workspace) => {
      if (socket.readyState !== WebSocket.OPEN) throw Error('Node control unavailable');
      const id = randomUUID();
      const timeout = setTimeout(disconnect, 15_000);
      try {
        return await new Promise<Acknowledgement>((accept, reject) => {
          pending.set(id, { accept, reject });
          socket.send(JSON.stringify({ type, id, body, workspace }), (error) => { if (error) disconnect(); });
        });
      } finally {
        clearTimeout(timeout);
        pending.delete(id);
      }
    };
    let session: Promise<void> | undefined;
    socket.on('error', disconnect);
    socket.on('message', (frame, binary) => {
      try {
        if (binary) throw Error('Unexpected binary node control message');
        const message = JSON.parse(frame.toString()) as HostMessage;
        if (message.type === 'ack') {
          const request = pending.get(message.id);
          if (request) {
            backoff = 250;
            request.accept(message);
          }
        } else if (message.type === 'command') handle(options.command(message.command));
        else if (message.type === 'fileCommand') handle(options.fileCommand(message.commandId));
        else if (message.type === 'workspace') handle(options.workspace(message.request));
        else disconnect();
      } catch {
        disconnect();
      }
    });
    socket.once('open', () => { session = options.connected(exchange, lifetime.signal).catch(disconnect); });
    options.signal.addEventListener('abort', disconnect, { once: true });
    if (options.signal.aborted) disconnect();
    await closed;
    await session;
    options.signal.removeEventListener('abort', disconnect);
    if (options.signal.aborted) break;
    options.onConnectionError?.();
    await delay(backoff * (0.5 + Math.random()), undefined, { signal: options.signal }).catch(() => {});
    backoff = Math.min(backoff * 2, 10_000);
  }
  // Reconnect immediately after network loss. Only process shutdown drains already received frames,
  // including commands whose file payload is still arriving over HTTPS.
  await Promise.allSettled(received);
}
