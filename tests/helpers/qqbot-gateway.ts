import { createPrivateKey } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { WebSocketServer, type WebSocket } from 'ws';

// 只用于回环网关的测试证书，由下方固定的公开测试种子签发。
const certificate = `-----BEGIN CERTIFICATE-----
MIIBMjCB5aADAgECAgEBMAUGAytlcDAjMSEwHwYDVQQDDBhYLUFnZW50IFFRIGxv
b3BiYWNrIHRlc3QwIBcNMjAwMTAxMDAwMDAwWhgPMjA1MDAxMDEwMDAwMDBaMCMx
ITAfBgNVBAMMGFgtQWdlbnQgUVEgbG9vcGJhY2sgdGVzdDAqMAUGAytlcAMhABl/
ayPhbIUyxqvIOPrNXqeJvgx2spIDNAOb+os9No1hozwwOjAPBgNVHREECDAGhwR/
AAABMBIGA1UdEwEB/wQIMAYBAf8CAQAwEwYDVR0lBAwwCgYIKwYBBQUHAwEwBQYD
K2VwA0EA/wnG9sR4kbahWR6dXga/9QP/lk82klSgRLVIiAOTHAe8Z14A/ONQaLkd
WVjax/vKrwAn5hLefOi8JtePmcCUDA==
-----END CERTIFICATE-----`;

export async function qqTestGateway() {
  const key = createPrivateKey({ format: 'der', type: 'pkcs8',
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, 42)]) });
  const server = createServer({ cert: certificate, key: key.export({ format: 'pem', type: 'pkcs8' }) });
  const sockets = new WebSocketServer({ server });
  const handshakes: Array<{ op: number; d: { token: string; intents?: number; seq?: number; session_id?: string } }> = [];
  let peer: WebSocket;
  let sequence = 0;
  sockets.on('connection', socket => {
    peer = socket;
    socket.on('message', data => {
      const frame = JSON.parse(data.toString());
      if (frame.op === 1) { socket.send(JSON.stringify({ op: 11 })); return; }
      handshakes.push(frame);
      if (frame.op === 2) socket.send(JSON.stringify({ op: 0, s: ++sequence, t: 'READY', d: { session_id: 'qq-test-session' } }));
      if (frame.op === 6) socket.send(JSON.stringify({ op: 0, t: 'RESUMED', d: {} }));
    });
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 2_000 } }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const previousTrust = getCACertificates();
  setDefaultCACertificates([...previousTrust, certificate]);
  return {
    url: 'wss://127.0.0.1:' + (server.address() as AddressInfo).port, handshakes,
    send(frame: Record<string, unknown>) { peer.send(JSON.stringify({ s: ++sequence, ...frame })); },
    async flush() {
      const pong = once(peer, 'pong', { signal: AbortSignal.timeout(4_000) });
      peer.ping();
      await pong;
    },
    disconnect() { peer.close(4009, 'test reconnect'); },
    async close() {
      setDefaultCACertificates(previousTrust);
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
