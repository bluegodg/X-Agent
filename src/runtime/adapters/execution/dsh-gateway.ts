import { DshHarness, type DshHarnessConfig } from '../../../adapters/harness/dsh.js';
import type { DshAgentProfile } from '../../../adapters/harness/dsh-types.js';
import type { WorkerBridge, ExecutionArtifact } from '../../../kernel/execution/contracts.js';
import { NativeWorkerGateway } from './native-worker-gateway.js';
import type { NativeGatewayModel } from './native-worker-port.js';
import { DshWorkController } from './dsh-work-controller.js';

export interface DshGatewayOptions {
  defaultModel?: import('./native-worker-gateway.js').NativeGatewayOptions['defaultModel'];
  resolveWorkspaceRoot?: import('./native-worker-gateway.js').NativeGatewayOptions['resolveWorkspaceRoot'];
  onActivity?: import('../../../kernel/execution/contracts.js').WorkerActivitySink;
  nodeId: string;
  dataDir: string;
  resources: Record<string, string>;
  artifactRoot: string;
  modelProfiles: Record<string, NativeGatewayModel>;
  agentProfiles: Record<string, DshAgentProfile>;
  bridge: WorkerBridge;
  onArtifact?: (artifact: ExecutionArtifact, content?: Uint8Array) => Promise<ExecutionArtifact>;
  harnessFactory?: (config: DshHarnessConfig) => Pick<DshHarness, 'start'>;
}
/** A full native DSH runtime with X-Agent's shared management bridge. */
export class DshWorkerGateway extends NativeWorkerGateway {
  constructor(options: DshGatewayOptions) {
    const profiles = Object.fromEntries(
      Object.entries(options.agentProfiles).map(([id, profile]) => [
        id,
        {
          ...profile,
          toolPolicies: [
            ...(profile.toolPolicies ?? []),
            { pattern: 'pwsh', effect: 'process' as const },
            { pattern: 'job_list', effect: 'read' as const },
            { pattern: 'job_output', effect: 'read' as const },
            { pattern: 'job_kill', effect: 'process' as const },
            { pattern: 'subagent*', effect: 'process' as const },
            { pattern: 'read_image', effect: 'read' as const },
          ],
        },
      ]),
    );
    super({
      ...options,
      harness: 'dsh',
      agentProfiles: profiles,
      work: new DshWorkController(options),
      runtimeFactory: (profile, model) => {
        const config: DshHarnessConfig = {
          ...model,
          dataDir: options.dataDir,
          profile: profile as DshAgentProfile,
        };
        return options.harnessFactory ? options.harnessFactory(config) : new DshHarness(config);
      },
    });
  }
}
