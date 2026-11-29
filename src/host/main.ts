import { loadConfig } from '../config.js';
import { createHost } from './server.js';
import { assertLegacySandbox, acquireActivation } from '../runtime/activation.js';

assertLegacySandbox(process.env);
const config = loadConfig();
const release=await acquireActivation(process.env.X_AGENT_ACTIVATION_DIR??'.x-agent-activation',config.agentId);
const host = await createHost(config);
host.server.addHook('onClose',release);
await host.server.listen({ host: config.host, port: config.port });
console.log(`X-Agent ${config.agentId} listening at ${host.server.listeningOrigin}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void host.server.close());
