import { resolve } from 'node:path';
import { z } from 'zod';
import { nativeWorkerHarnesses } from '../kernel/shared/worker-preset.js';
import { hostOwnerKey } from './owner-access.js';

const schema = z.object({
  agentId: z.string().min(1),
  ownerId: z.string().min(1),
  token: z.string().min(16),
  host: z.string(),
  port: z.coerce.number().int().min(0).max(65535),
  dataDir: z.string(),
  readRoot: z.string(),
  workspaceRoots: z.string().optional(),
  workspaceSyncIntervalMs:z.coerce.number().int().min(100).optional(),
  artifactRoot: z.string(),
  activationRoot: z.string(),
  provider: z.string(),
  model: z.string(),
  concurrency: z.coerce.number().int().positive().optional(),
  memoryUrl: z.string().url().optional(),
  memoryToken: z.string().optional(),
  memoryServiceId: z.string().optional(),
  httpOrigins: z.array(z.string().url()),
  nodeId: z.string(),
  hostWorkerEnabled: z.boolean().optional(),
  feishu: z.object({ appId: z.string().min(1).max(128), appSecret: z.string().min(1) }).optional(),
  qqbot: z.object({ appId: z.string().regex(/^[1-9]\d{0,19}$/), appSecret: z.string().min(1).regex(/^\S+$/),
    transport: z.enum(['webhook', 'websocket']).default('webhook') }).optional(),
  onebot: z.object({ selfId: z.string().regex(/^[1-9]\d{0,19}$/), token: z.string().min(16).regex(/^\S+$/) }).optional(),
  piProfilesFile: z.string().optional(),
  piProfileId: z.string().default('default'),
  piAgentDir: z.string().optional(),
  piWorkspaceDir: z.string().optional(),
  defaultHarness: z.enum(nativeWorkerHarnesses).optional(),
  codexBinary: z.string().min(1).optional(),
  claudeBinary: z.string().min(1).optional(),
  codexEnabled: z.boolean().optional(),
  claudeEnabled: z.boolean().optional(),
  dshEnabled: z.boolean().optional(),
  dshProfilesFile: z.string().optional(),
  dshProfileId: z.string().optional(),
  dshHome: z.string().optional(),
  dshWorkspaceDir: z.string().optional(),
  dshNativeProfile: z.string().optional(),
});
export type RuntimeConfig = z.infer<typeof schema>;
export function runtimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const hostWorkerEnabled = z.enum(['true', 'false']).default('true').parse(env.X_AGENT_HOST_WORKER_ENABLED) === 'true';
  if (env.X_AGENT_DSH_ENABLED !== undefined && !['true', 'false'].includes(env.X_AGENT_DSH_ENABLED))
    throw new Error('X_AGENT_DSH_ENABLED must be true or false');
  if (hostWorkerEnabled && env.X_AGENT_WORKER_HARNESS === 'dsh' && env.X_AGENT_DSH_ENABLED === 'false')
    throw new Error('The default DSH Worker Harness must be enabled');
  for (const [harness, value] of [['codex', env.X_AGENT_CODEX_ENABLED], ['claude', env.X_AGENT_CLAUDE_ENABLED]]) {
    if (value !== undefined && value !== 'true' && value !== 'false')
      throw new Error('Worker enable setting for ' + harness + ' must be true or false');
    if (hostWorkerEnabled && env.X_AGENT_WORKER_HARNESS === harness && value === 'false')
      throw new Error('Default Worker Harness is disabled: ' + harness);
  }
  const dataDir = resolve(env.X_AGENT_NEXT_DATA_DIR ?? '.x-agent-next');
  if (dataDir === resolve(env.X_AGENT_DATA_DIR ?? '.x-agent'))
    throw new Error('New kernel must use its own fresh data directory');
  const host = !env.X_AGENT_HOST || env.X_AGENT_HOST === 'localhost' ? '127.0.0.1' : env.X_AGENT_HOST;
  const ownerKey = hostOwnerKey(env.X_AGENT_TOKEN, dataDir);
  const qqTransport = z.enum(['official', 'onebot']).default('official').parse(env.X_AGENT_QQ_TRANSPORT);
  if (qqTransport === 'onebot' && env.X_AGENT_ONEBOT_TOKEN && env.X_AGENT_ONEBOT_TOKEN === ownerKey)
    throw new Error('OneBot needs a separate connection credential');
  return schema.parse({
    agentId: env.X_AGENT_ID ?? 'x1',
    ownerId: env.X_AGENT_OWNER_ID ?? 'owner',
    token: ownerKey,
    feishu: env.X_AGENT_FEISHU_APP_ID || env.X_AGENT_FEISHU_APP_SECRET
      ? { appId: env.X_AGENT_FEISHU_APP_ID, appSecret: env.X_AGENT_FEISHU_APP_SECRET } : undefined,
    qqbot: qqTransport === 'official' && (env.X_AGENT_QQ_BOT_APP_ID || env.X_AGENT_QQ_BOT_APP_SECRET)
      ? { appId: env.X_AGENT_QQ_BOT_APP_ID, appSecret: env.X_AGENT_QQ_BOT_APP_SECRET, transport: env.X_AGENT_QQ_BOT_TRANSPORT } : undefined,
    onebot: qqTransport === 'onebot'
      ? { selfId: env.X_AGENT_ONEBOT_SELF_ID, token: env.X_AGENT_ONEBOT_TOKEN } : undefined,
    host,
    port: env.X_AGENT_NEXT_PORT ?? 4312,
    dataDir,
    readRoot: resolve(env.X_AGENT_READ_ROOT ?? 'workspace/inbox'),
    workspaceRoots: env.X_AGENT_WORKSPACE_ROOTS,
    workspaceSyncIntervalMs:env.X_AGENT_WORKSPACE_SYNC_INTERVAL_MS,
    artifactRoot: resolve(env.X_AGENT_NEXT_ARTIFACT_ROOT ?? `${dataDir}/artifacts`),
    activationRoot: resolve(env.X_AGENT_ACTIVATION_DIR ?? '.x-agent-activation'),
    provider: env.X_AGENT_PROVIDER ?? 'deepseek',
    model: env.X_AGENT_MODEL ?? 'deepseek-flash',
    concurrency: env.X_AGENT_CONCURRENCY?.trim() || undefined,
    memoryUrl: env.X_AGENT_MEMORY_URL || undefined,
    memoryToken: env.X_AGENT_MEMORY_TOKEN,
    memoryServiceId: env.X_AGENT_MEMORY_SERVICE_ID,
    httpOrigins: env.X_AGENT_HTTP_ORIGINS?.split(',').filter(Boolean) ?? [],
    nodeId: env.X_AGENT_HOST_NODE_ID ?? 'host',
    hostWorkerEnabled,
    piProfilesFile: env.X_AGENT_PI_PROFILES_FILE ? resolve(env.X_AGENT_PI_PROFILES_FILE) : undefined,
    piProfileId: env.X_AGENT_PI_PROFILE ?? 'default',
    piAgentDir: env.X_AGENT_PI_AGENT_DIR ? resolve(env.X_AGENT_PI_AGENT_DIR) : undefined,
    piWorkspaceDir: env.X_AGENT_PI_WORKSPACE_DIR ? resolve(env.X_AGENT_PI_WORKSPACE_DIR) : undefined,
    defaultHarness: env.X_AGENT_WORKER_HARNESS ?? 'pi',
    codexBinary: env.X_AGENT_CODEX_BINARY || undefined,
    claudeBinary: env.X_AGENT_CLAUDE_BINARY || undefined,
    codexEnabled: env.X_AGENT_CODEX_ENABLED !== 'false',
    claudeEnabled: env.X_AGENT_CLAUDE_ENABLED !== 'false',
    dshEnabled:
      env.X_AGENT_DSH_ENABLED === undefined
        ? !!env.X_AGENT_DSH_PROFILES_FILE || env.X_AGENT_WORKER_HARNESS === 'dsh'
        : env.X_AGENT_DSH_ENABLED === 'true',
    dshProfilesFile: env.X_AGENT_DSH_PROFILES_FILE ? resolve(env.X_AGENT_DSH_PROFILES_FILE) : undefined,
    dshProfileId: env.X_AGENT_DSH_PROFILE ?? 'default',
    dshHome:
      env.X_AGENT_DSH_HOME || env.X_AGENT_DSH_CONFIG_DIR
        ? resolve(env.X_AGENT_DSH_HOME ?? env.X_AGENT_DSH_CONFIG_DIR!)
        : undefined,
    dshWorkspaceDir: env.X_AGENT_DSH_WORKSPACE_DIR ? resolve(env.X_AGENT_DSH_WORKSPACE_DIR) : undefined,
    dshNativeProfile: env.X_AGENT_DSH_NATIVE_PROFILE ?? 'sdk',
  });
}
