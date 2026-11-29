import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  getPackageDir,
  VERSION,
  type LoadedMcpConfig,
  createMcpExtension,
  type ExtensionFactory,
  type McpExtensionOptions,
} from '@earendil-works/pi-coding-agent';
import type { WorkerMcpEndpoint } from './worker-mcp.js';

/** Install the assignment server in this Session only. A project cannot redirect its credentials. */
export async function piMcpExtension(
  agentDir: string,
  profileServers: boolean,
  worker?: WorkerMcpEndpoint,
): Promise<ExtensionFactory> {
  const options = await localMcpOptions(agentDir);
  if (!worker) return createMcpExtension(options);
  const isProfileServer = (server: { name: string }) =>
    profileServers && server.name.replaceAll('-', '_') !== 'x_agent';
  const client = createMcpExtension({
    ...options,
    loadConfig(ctx) {
      const configured = profileServers ? options.loadConfig!(ctx) : { servers: [], errors: [] };
      return {
        ...configured,
        servers: [
          ...configured.servers.filter(isProfileServer),
          {
            name: 'x_agent',
            config: { url: worker.url, headers: worker.headers, exposure: 'direct' },
            source: 'X-Agent Worker',
            scope: 'extension',
          },
        ],
      };
    },
  });
  return (pi) => client({ ...pi, getMcpServers: () => pi.getMcpServers().filter(isProfileServer) });
}

/**
 * Pi 1.5.2's public MCP factory accepts configuration/credential overrides, but its defaults
 * use process-global getAgentDir(), not the SDK session's agentDir. Reuse the pinned SDK's own
 * parser, project-trust rules and locked credential store without mutating process environment.
 * Keep this compatibility boundary separate so upgrading Pi requires an explicit verification.
 */
export async function localMcpOptions(agentDir: string): Promise<McpExtensionOptions> {
  if (VERSION !== '1.5.2')
    throw new Error(`Pi MCP profile compatibility requires verification for SDK ${VERSION}`);
  const internal = (path: string) => pathToFileURL(join(getPackageDir(), 'dist', path)).href;
  const [config, oauth, auth] = (await Promise.all([
    import(internal('extensions/mcp/config.js')),
    import(internal('extensions/mcp/oauth.js')),
    import(internal('core/auth-storage.js')),
  ])) as [
    {
      loadMcpConfig(options: { agentDir: string; cwd: string; projectTrusted: boolean }): LoadedMcpConfig;
    },
    {
      McpOAuthCredentialStore: new (
        backend: unknown,
        lockDir: string,
      ) => NonNullable<McpExtensionOptions['credentials']>;
    },
    { FileAuthStorageBackend: new (path: string) => unknown },
  ];
  return {
    loadConfig: (ctx) =>
      config.loadMcpConfig({ agentDir, cwd: ctx.cwd, projectTrusted: ctx.isProjectTrusted() }),
    credentials: new oauth.McpOAuthCredentialStore(
      new auth.FileAuthStorageBackend(join(agentDir, 'mcp-auth.json')),
      agentDir,
    ),
    logPath: join(agentDir, 'mcp.log'),
  };
}
