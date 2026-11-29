import { codexCapabilities, claudeCapabilities } from '../../../adapters/harness/cli-capabilities.js';
import { NativeWorkerGateway } from './native-worker-gateway.js';
import { PiWorkerGateway } from './pi-gateway.js';
import { DshWorkerGateway } from './dsh-gateway.js';
import type { DshAgentProfile } from '../../../adapters/harness/dsh-types.js';
import { HarnessRouterGateway } from './harness-router.js';
import type { NativeGatewayModel } from './native-worker-port.js';
import type { PiAgentProfile } from '../../../adapters/harness/pi-resources.js';
import type { WorkerBridge, ExecutionArtifact } from '../../../kernel/execution/contracts.js';

export interface NativeGatewaysOptions {
  resolveWorkspaceRoot?: import('./native-worker-gateway.js').NativeGatewayOptions['resolveWorkspaceRoot'];
  onActivity?: import('../../../kernel/execution/contracts.js').WorkerActivitySink;
  nodeId: string;
  dataDir: string;
  resources: Record<string, string>;
  artifactRoot: string;
  modelProfiles: Record<string, NativeGatewayModel>;
  workerModel?: (harness: 'pi' | 'dsh', assignmentId: string) => NativeGatewayModel | undefined | Promise<NativeGatewayModel | undefined>;
  agentProfiles?: Record<string, PiAgentProfile>;
  codex?: { binary?: string; codexHome?: string };
  claude?: { binary?: string };
  dshProfiles?: Record<string, DshAgentProfile>;
  bridge: WorkerBridge;
  onArtifact?: (artifact: ExecutionArtifact, content?: Uint8Array) => Promise<ExecutionArtifact>;
}

/** Shared infrastructure assembly for Host and remote execution nodes. */
export function createNativeGateways(options: NativeGatewaysOptions): HarnessRouterGateway {
  const pi = new PiWorkerGateway({ ...options, defaultModel: id => options.workerModel?.('pi', id) });
  const cli = (harness: 'codex' | 'claude') =>
    new NativeWorkerGateway({
      ...options,
      harness,
      agentProfiles: { default: { id: 'default', revision: '1' } },
      requiresTrustedNative: true,
      capabilityOverrides: harness === 'codex' ? codexCapabilities : claudeCapabilities,
      runtimeFactory: () => ({
        start: async (input) => {
          if (harness === 'codex') {
            const { CodexAppHarness } = await import('../../../adapters/harness/codex-app.js');
            return new CodexAppHarness({ dataDir: options.dataDir, ...options.codex }).start(input);
          }
          const { ClaudeCodeHarness } = await import('../../../adapters/harness/claude.js');
          return new ClaudeCodeHarness({ dataDir: options.dataDir, ...options.claude }).start(input);
        },
      }),
    });
  return new HarnessRouterGateway({
    ...(options.codex && { codex: cli('codex') }),
    ...(options.claude && { claude: cli('claude') }),
    pi,
    ...(options.dshProfiles
      ? {
          dsh: new DshWorkerGateway({
            ...options,
            defaultModel: id => options.workerModel?.('dsh', id),
            agentProfiles: options.dshProfiles,
          }),
        }
      : {}),
  });
}
