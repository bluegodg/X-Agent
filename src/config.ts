import { resolve } from 'node:path';
import { z } from 'zod';

const schema = z.object({
  agentId: z.string().min(1).default('x1'),
  ownerId: z.string().min(1).default('owner'),
  token: z.string().min(16),
  host: z.string().default('127.0.0.1'),
  port: z.coerce.number().int().min(0).max(65535).default(4310),
  dataDir: z.string(),
  readRoot: z.string(),
  writeRoot: z.string(),
  provider: z.string().default('deepseek'),
  model: z.string().default('deepseek-flash'),
  concurrency: z.coerce.number().int().min(1).max(16).default(2),
  memoryUrl: z.string().url().optional(),
  memoryToken: z.string().optional(),
  memoryServiceId: z.string().optional(),
  codexEnabled: z.boolean().optional(),
  codexIsolationVerified: z.boolean().optional(),
  codexBinary: z.string().optional(),
});
export type Config = z.infer<typeof schema>;
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return schema.parse({
    agentId: env.X_AGENT_ID,
    ownerId: env.X_AGENT_OWNER_ID,
    token: env.X_AGENT_TOKEN,
    host: env.X_AGENT_HOST,
    port: env.X_AGENT_PORT,
    dataDir: resolve(env.X_AGENT_DATA_DIR ?? '.x-agent'),
    readRoot: resolve(env.X_AGENT_READ_ROOT ?? 'workspace/inbox'),
    writeRoot: resolve(env.X_AGENT_WRITE_ROOT ?? 'workspace/output'),
    provider: env.X_AGENT_PROVIDER,
    model: env.X_AGENT_MODEL,
    concurrency: env.X_AGENT_CONCURRENCY,
    memoryUrl: env.X_AGENT_MEMORY_URL,
    memoryToken: env.X_AGENT_MEMORY_TOKEN,
    memoryServiceId: env.X_AGENT_MEMORY_SERVICE_ID,
    codexEnabled: env.X_AGENT_ENABLE_CODEX === '1',
    codexIsolationVerified: env.X_AGENT_CODEX_ISOLATION_VERIFIED === '1',
    codexBinary: env.X_AGENT_CODEX_BINARY,
  });
}
