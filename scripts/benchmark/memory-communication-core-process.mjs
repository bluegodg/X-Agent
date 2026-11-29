import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const directory = process.argv[2];
const config = JSON.parse(await readFile(join(directory, 'isolation.json'), 'utf8'));
const { TdaiGateway } = await import(pathToFileURL(join(config.corePath, 'src/gateway/server.ts')).href);
const gateway = new TdaiGateway();
let closing = false;
async function close() {
  if (closing) return;
  closing = true;
  await gateway.stop();
  await writeFile(
    join(directory, 'core-stopped.json'),
    JSON.stringify({ pid: process.pid, at: new Date().toISOString(), graceful: true }),
  );
  process.exit(0);
}
process.on('message', (message) => {
  if (message?.type === 'stop-isolated-core') void close();
});
process.on('SIGTERM', () => {
  void close();
});
process.on('SIGINT', () => {
  void close();
});
await gateway.start();
process.send?.({ type: 'core-started', pid: process.pid });
