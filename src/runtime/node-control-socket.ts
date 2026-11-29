import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import type { RuntimeApi } from './api-contract.js';

export type NodeControlApi = Pick<RuntimeApi,
  'authenticateNode' | 'nodeHeartbeat' | 'nodeEvents' | 'watchNodeCommands' | 'takeNodeCommands' | 'workspaceNodes'>;

type NodeFrame =
  | { type: 'heartbeat'; id: string; body: { bootId: string }; workspace: boolean }
  | { type: 'events'; id: string; body: unknown };

/** A connection carries committed commands. The brokers retain ownership of delivery and recovery. */
export type OtherSocketUpgrade = (request: IncomingMessage, stream: Duplex, head: Buffer) => boolean;

export function attachNodeControlSocket(server: Server, api: NodeControlApi, parse: (input: unknown) => NodeFrame, otherUpgrade?: OtherSocketUpgrade) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 5_000_000, perMessageDeflate: false });
  const current = new Map<string, WebSocket>();

  function connect(nodeId: string, credential: string, socket: WebSocket) {
    const previous = current.get(nodeId);
    current.set(nodeId, socket);
    previous?.terminate();
    const active = () => current.get(nodeId) === socket && socket.readyState === WebSocket.OPEN;
    const sent = new Set<string>();
    let moreCommands = false;
    let bootId: string | undefined;
    let unwatch: (() => void) | undefined;
    let disconnectWorkspace: (() => void) | undefined;
    const idle = setTimeout(() => socket.terminate(), 20_000).unref();
    const send = (frame: unknown) => {
      if (!active()) return;
      if (!api.authenticateNode(nodeId, credential)) { socket.close(1008, 'Node credential expired'); return; }
      socket.send(JSON.stringify(frame), error => { if (error) socket.terminate(); });
    };
    function pushCommands() {
      if (!active()) return;
      try {
        const commands = api.takeNodeCommands(nodeId, sent);
        moreCommands = commands.length > 0;
        for (const command of commands) {
          sent.add(command.id);
          send(command.kind === 'tool' ? { type: 'fileCommand', commandId: command.id } : { type: 'command', command });
        }
      } catch {
        socket.close(1011, 'Node command delivery failed');
      }
    }
    let handling = Promise.resolve();
    socket.on('message', (data, binary) => {
      handling = handling.then(async () => {
        if (!active()) return;
        // Node registration can rotate credentials while a daemon stays connected.
        if (!api.authenticateNode(nodeId, credential)) { socket.close(1008, 'Node credential expired'); return; }
        let frame: NodeFrame;
        try {
          if (binary) throw new Error();
          frame = parse(JSON.parse(data.toString()));
          if (frame.type === 'events' ? !bootId : bootId && bootId !== frame.body.bootId) throw new Error();
        } catch {
          socket.close(1008, 'Invalid node control frame');
          return;
        }
        const result = frame.type === 'heartbeat'
          ? await api.nodeHeartbeat(nodeId, frame.body)
          : await api.nodeEvents(nodeId, frame.body);
        if (!active()) return;
        const refreshCatalog = result && typeof result === 'object' && 'refreshCatalog' in result ? result.refreshCatalog : undefined;
        send({ type: 'ack', id: frame.id, refreshCatalog });
        const firstHeartbeat = !unwatch;
        if (frame.type === 'heartbeat') {
          idle.refresh();
          bootId = frame.body.bootId;
          unwatch ??= api.watchNodeCommands(nodeId, settledCommandId => {
            if (settledCommandId) sent.delete(settledCommandId);
            if (!settledCommandId || moreCommands) pushCommands();
          });
          if (frame.workspace) {
            disconnectWorkspace ??= api.workspaceNodes.connect(nodeId, request => send({ type: 'workspace', request }));
          } else if (disconnectWorkspace) {
            disconnectWorkspace();
            disconnectWorkspace = undefined;
          }
        }
        if (firstHeartbeat || moreCommands) pushCommands();
      }).catch(() => socket.close(1011, 'Node control update failed'));
    });
    socket.on('error', () => socket.terminate());
    socket.once('close', () => {
      clearTimeout(idle);
      unwatch?.();
      disconnectWorkspace?.();
      if (current.get(nodeId) === socket) current.delete(nodeId);
    });
  }
  function upgrade(request: IncomingMessage, stream: Duplex, head: Buffer) {
    const match = /^\/v1\/nodes\/([^/?]+)\/control$/.exec(request.url ?? '');
    if (!match) {
      if (!otherUpgrade?.(request, stream, head)) stream.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    let nodeId: string;
    try { nodeId = decodeURIComponent(match[1]); } catch { stream.destroy(); return; }
    const credential = /^Bearer ([^\s]+)$/.exec(request.headers.authorization ?? '')?.[1];
    if (!credential || !api.authenticateNode(nodeId, credential)) {
      stream.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, stream, head, socket => connect(nodeId, credential, socket));
  }
  server.on('upgrade', upgrade);
  return () => {
    server.off('upgrade', upgrade);
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
  };
}
