import { PiHarness, type PiHarnessConfig } from '../../../adapters/harness/pi.js';
import type { PiAgentProfile } from '../../../adapters/harness/pi-resources.js';
import type { WorkerBridge, ExecutionArtifact } from '../../../kernel/execution/contracts.js';
import { NativeWorkerGateway } from './native-worker-gateway.js';
import { PiWorkController } from './pi-work-controller.js';

export interface PiGatewayOptions {
  defaultModel?: import('./native-worker-gateway.js').NativeGatewayOptions['defaultModel'];
  resolveWorkspaceRoot?: import('./native-worker-gateway.js').NativeGatewayOptions['resolveWorkspaceRoot'];
  onActivity?: import('../../../kernel/execution/contracts.js').WorkerActivitySink;
  nodeId: string;
  dataDir: string;
  resources: Record<string, string>;
  artifactRoot: string;
  modelProfiles: Record<string, Omit<PiHarnessConfig, 'dataDir'>>;
  agentProfiles?: Record<string, PiAgentProfile>;
  bridge: WorkerBridge;
  onArtifact?: (artifact: ExecutionArtifact, content?: Uint8Array) => Promise<ExecutionArtifact>;
  harnessFactory?: (config: PiHarnessConfig) => Pick<PiHarness, 'start'>;
}
/** Pi-specific composition; business tools, receipts and reports share the native gateway driver. */
export class PiWorkerGateway extends NativeWorkerGateway {
  constructor(options: PiGatewayOptions) {
    const work = new PiWorkController(options);
    super({
      ...options,
      harness: 'pi',
      work,
      runtimeFactory: (profile, model) => {
        const config = (selectedModel: typeof model): PiHarnessConfig => ({
          ...selectedModel,
          dataDir: options.dataDir,
          mode: 'agent',
          profile: profile as PiAgentProfile,
        });
        const parent = options.harnessFactory?.(config(model)) ?? new PiHarness(config(model));
        return {
          start: (input) => {
            const start = work.bindParentSession(input, profile.managedWork, (modelProfileId) => {
              const selectedModel = modelProfileId && modelProfileId !== 'default' ? options.modelProfiles[modelProfileId] : model;
              if (!selectedModel) throw new Error(`Unknown Pi subagent model profile: ${modelProfileId}`);
              return new PiHarness(config(selectedModel));
            });
            return parent.start(start);
          },
        };
      },
    });
  }
}
