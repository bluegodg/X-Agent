import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runExecutionNode } from './runner.js';
import { loadPiAgentProfiles, loadDshAgentProfiles } from '../profiles.js';
import { materializePiProfiles } from '../upgrade.js';
import { parseWorkspaceGrants } from '../workspace-node-files.js';

export async function executionNodeMain(): Promise<void> {
  const nodeId = process.env.X_AGENT_NODE_ID ?? 'work-pc';
  const token = process.env.X_AGENT_NODE_TOKEN;
  if (!token) throw new Error('Set X_AGENT_NODE_TOKEN');
  const role = (process.env.X_AGENT_NODE_ROLE ?? 'both') as 'tools' | 'harness' | 'both';
  if (!['tools', 'harness', 'both'].includes(role))
    throw new Error('Node role must be tools, harness or both');
  const controller = new AbortController();
  const dataDir = resolve(process.env.X_AGENT_NODE_DATA_DIR ?? `.x-agent-next/node-${nodeId}`);
  const profileFile =
    process.env.X_AGENT_NODE_PI_PROFILES_FILE ??
    process.env.X_AGENT_PI_PROFILES_FILE ??
    (existsSync(join(dataDir, 'pi-profiles.json')) ? join(dataDir, 'pi-profiles.json') : undefined);
  let agentProfiles = await loadPiAgentProfiles({
    dataDir,
    file: profileFile,
    defaultId: process.env.X_AGENT_NODE_PI_PROFILE ?? process.env.X_AGENT_PI_PROFILE ?? 'default',
    agentDir: process.env.X_AGENT_NODE_PI_AGENT_DIR ?? process.env.X_AGENT_PI_AGENT_DIR,
    workspaceDir: process.env.X_AGENT_NODE_PI_WORKSPACE_DIR ?? process.env.X_AGENT_PI_WORKSPACE_DIR,
  });
  if (!existsSync(join(dataDir, 'profiles-materialized.json'))) {
    agentProfiles = await materializePiProfiles({
      dataDir,
      file: profileFile,
      profiles: agentProfiles,
      previousInstallation: existsSync(join(dataDir, 'node-journal.sqlite')),
    });
    await writeFile(join(dataDir, 'profiles-materialized.json'), JSON.stringify({ version: 1 }) + '\n');
  }
  const dshFlag = process.env.X_AGENT_NODE_DSH_ENABLED ?? process.env.X_AGENT_DSH_ENABLED;
  if (dshFlag !== undefined && dshFlag !== 'true' && dshFlag !== 'false')
    throw new Error('DSH_ENABLED must be true or false');
  const dshEnabled =
    dshFlag === undefined
      ? !!(process.env.X_AGENT_NODE_DSH_PROFILES_FILE ?? process.env.X_AGENT_DSH_PROFILES_FILE)
      : dshFlag === 'true';
  const dshProfiles = dshEnabled
    ? await loadDshAgentProfiles({
        dataDir,
        file: process.env.X_AGENT_NODE_DSH_PROFILES_FILE ?? process.env.X_AGENT_DSH_PROFILES_FILE,
        defaultId: process.env.X_AGENT_NODE_DSH_PROFILE ?? process.env.X_AGENT_DSH_PROFILE ?? 'default',
        home: process.env.X_AGENT_NODE_DSH_HOME ?? process.env.X_AGENT_DSH_HOME,
        workspaceDir: process.env.X_AGENT_NODE_DSH_WORKSPACE_DIR ?? process.env.X_AGENT_DSH_WORKSPACE_DIR,
        nativeProfile:
          process.env.X_AGENT_NODE_DSH_NATIVE_PROFILE ?? process.env.X_AGENT_DSH_NATIVE_PROFILE ?? 'sdk',
      })
    : undefined;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => controller.abort());
  await runExecutionNode({
    hostUrl: process.env.X_AGENT_HOST_URL ?? 'http://127.0.0.1:4312',
    nodeId,
    token,
    workspaceRoots: parseWorkspaceGrants(process.env.X_AGENT_NODE_WORKSPACE_ROOTS),
    workspaceSyncIntervalMs: Math.max(250, Number(process.env.X_AGENT_WORKSPACE_SYNC_INTERVAL_MS) || 5000),
    dataDir,
    agentProfiles,
    dshProfiles,
    discoverWorkers: true,
    harnesses: ['pi', ...(dshEnabled ? ['dsh' as const] : []),
      ...((process.env.X_AGENT_NODE_CODEX_ENABLED ?? process.env.X_AGENT_CODEX_ENABLED) !== 'false' ? ['codex' as const] : []),
      ...((process.env.X_AGENT_NODE_CLAUDE_ENABLED ?? process.env.X_AGENT_CLAUDE_ENABLED) !== 'false' ? ['claude' as const] : [])],
    codexBinary: process.env.X_AGENT_NODE_CODEX_BINARY ?? process.env.X_AGENT_CODEX_BINARY,
    claudeBinary: process.env.X_AGENT_NODE_CLAUDE_BINARY ?? process.env.X_AGENT_CLAUDE_BINARY,
    resources: {
      input: resolve(process.env.X_AGENT_NODE_READ_ROOT ?? 'workspace/inbox'),
      artifacts: resolve(process.env.X_AGENT_NODE_WRITE_ROOT ?? 'workspace/output'),
    },
    artifactRoot: resolve(process.env.X_AGENT_NODE_WRITE_ROOT ?? 'workspace/output'),
    modelProfiles: { default: {} },
    roles: role === 'both' ? ['tools', 'harness'] : [role],
    signal: controller.signal,
    onConnectionError: () =>
      console.error('Execution node connection unavailable; durable commands and receipts retained'),
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await executionNodeMain();
