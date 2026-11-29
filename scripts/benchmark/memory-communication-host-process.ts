import { readFile } from 'node:fs/promises';
import { createRuntime } from '../../src/runtime/composition.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
const env = JSON.parse(await readFile(process.argv[2]!, 'utf8')) as NodeJS.ProcessEnv;
const runtime = await createRuntime(runtimeConfig(env));
const app = createRuntimeHttp(runtime.api, env.X_AGENT_TOKEN!);
await app.listen({ host: '127.0.0.1', port: Number(env.X_AGENT_NEXT_PORT) });
const timer = setInterval(() => void runtime.api.tick().catch((error) => console.error(String(error))), 250);
let closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  clearInterval(timer);
  await app.close();
  await runtime.api.close();
  process.exit(0);
};
process.on('message', (message: { type?: string }) => {
  if (message?.type === 'stop-benchmark-host') void close();
});
process.on('SIGTERM', () => {
  void close();
});
process.on('SIGINT', () => {
  void close();
});
console.log(JSON.stringify({ ready: true, pid: process.pid, url: app.listeningOrigin }));
