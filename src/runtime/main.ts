import { loadEnvFile } from 'node:process';
import { pathToFileURL } from 'node:url';
import { runtimeConfig } from './config.js';
import { createRuntime } from './composition.js';
import { createRuntimeHttp } from './http.js';
import { isLoopbackAddress, OwnerLogin } from './owner-access.js';

export async function main() {
  try {
    loadEnvFile('.env');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const config = runtimeConfig();
  const login = new OwnerLogin(config.token, {
    dataDir: config.dataDir,
    password: process.env.X_AGENT_OWNER_PASSWORD || undefined,
    tokenAsPassword: process.env.X_AGENT_TOKEN === config.token,
  });
  delete process.env.X_AGENT_OWNER_PASSWORD;
  delete process.env.X_AGENT_FEISHU_APP_SECRET;
  delete process.env.X_AGENT_QQ_BOT_APP_SECRET;
  delete process.env.X_AGENT_ONEBOT_TOKEN;
  const runtime = await createRuntime(config).catch((error) => {
    login.close();
    throw error;
  });
  const app = createRuntimeHttp(runtime.api, config.token, login, runtime.directIm.onebot, runtime.directIm.qqbot);
  let timer: NodeJS.Timeout | undefined;
  app.addHook('onClose', async () => {
    if (timer) clearInterval(timer);
    await runtime.api.close();
  });
  try {
    await app.listen({ host: config.host, port: config.port });
    await runtime.directIm.start();
    if (config.hostWorkerEnabled)
      void runtime.api.refreshWorkerCatalog(config.nodeId).catch(error => app.log.warn({err:error}, 'Worker discovery failed'));
    timer = setInterval(() => {
      void runtime.api.tick().catch((error) => app.log.error({ err: error }, 'Runtime tick failed'));
    }, 500);
    console.log(`X-Agent kernel ${config.agentId} listening at ${app.listeningOrigin}`);
    const address = app.server.address();
    if (address && typeof address !== 'string' && isLoopbackAddress(address.address))
      console.log('打开工作台首页，在网页上设置密码或登录：' + new URL('/', app.listeningOrigin).href);
    else console.log('请在浏览器中打开部署的工作台地址，在网页上登录。');
    const close = () => {
      void app.close();
    };
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  } catch (error) {
    await app.close();
    throw error;
  }
  return app;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Runtime failed');
    process.exitCode = 1;
  });
