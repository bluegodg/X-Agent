import { resolve } from 'node:path';
process.env.X_AGENT_LEGACY_SANDBOX = '1';
process.env.X_AGENT_DATA_DIR = resolve('.x-agent-legacy-sandbox');
process.env.X_AGENT_ID = `${process.env.X_AGENT_ID ?? 'x1'}-legacy-sandbox`;
process.env.X_AGENT_PORT = process.env.X_AGENT_LEGACY_PORT ?? '4319';
await import('../host/main.js');
