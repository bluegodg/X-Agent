import { request } from 'node:http';

/**
 * 将节点控制和 OneBot 私聊的 WebSocket 连接转发给 Host，由 Host 核验各自的凭据。
 * 文件流和其他 HTTP 路由沿用该代理已有的 request 处理。
 */
export function proxyNodeControlUpgrade(server, port) {
  server.on('upgrade', (incoming, client, head) => {
    const path = incoming.url ?? '';
    const allowed = path === '/v1/im/onebot/ws' || /^\/v1\/nodes\/[^/?#]+\/control$/.test(path);
    if (incoming.method !== 'GET' || !allowed
        || incoming.headers.upgrade?.toLowerCase() !== 'websocket') {
      client.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    const upstream = request({
      host: '127.0.0.1', port, path, method: 'GET',
      headers: {
        ...incoming.headers,
        connection: 'Upgrade',
        'x-forwarded-proto': 'https',
        'x-forwarded-for': incoming.socket.remoteAddress ?? '',
        'x-forwarded-host': incoming.headers.host ?? '',
      },
    });
    client.on('error', () => upstream.destroy());
    client.once('close', () => upstream.destroy());
    upstream.once('error', () => client.destroy());
    upstream.once('response', (response) => {
      response.resume();
      client.end(`HTTP/1.1 ${response.statusCode ?? 502} Upgrade rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    });
    upstream.once('upgrade', (response, target, initial) => {
      if (client.destroyed) {
        target.destroy();
        return;
      }
      const lines = ['HTTP/1.1 101 Switching Protocols'];
      for (let index = 0; index < response.rawHeaders.length; index += 2)
        lines.push(response.rawHeaders[index] + ': ' + response.rawHeaders[index + 1]);
      client.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) target.write(head);
      if (initial.length) client.write(initial);
      client.setTimeout(0);
      target.setTimeout(0);
      client.once('close', () => target.destroy());
      target.once('close', () => client.destroy());
      target.on('error', () => client.destroy());
      target.pipe(client);
      client.pipe(target);
    });
    upstream.end();
  });
}
