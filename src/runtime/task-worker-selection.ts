import type { DecisionProposal } from '../kernel/decision/index.js';
import type { HarnessProfileDescriptor } from '../kernel/execution/contracts.js';
import type { AuthorizationScope, Principal } from '../kernel/shared/ports.js';
import type { NativeWorkerHarness, WorkerPresetSnapshot } from '../kernel/shared/worker-preset.js';
import type { CreateTaskInput } from '../kernel/tasks/types.js';
import type { WorkerDispatchPreferences } from './worker-dispatch-preferences.js';

export interface TaskWorkerRequest {
  complexity?: DecisionProposal['complexity'];
  harness?: NativeWorkerHarness | 'external';
  presetId?: string;
  agentProfileId?: string;
  nodeId?: string;
  workspaceNodeId?: string;
  requireKnownProfile?: boolean;
}

type TaskWorkerBinding = Pick<
  CreateTaskInput,
  'harness' | 'agentProfileId' | 'nodeId' | 'workerPreset' | 'authorization'
>;

/** Select once when creating the Task. Subsequent assignments reuse its saved binding. */
export class TaskWorkerSelection {
  constructor(
    private readonly options: {
      preferences(): WorkerDispatchPreferences;
      hasSavedPreferences(): boolean;
      profileId(harness: NativeWorkerHarness): string;
      profile(
        harness: NativeWorkerHarness,
        profileId: string,
        nodeId?: string,
      ): HarnessProfileDescriptor | undefined;
      ownerPreset(principal: Principal, nodeId?: string, revision?: string): WorkerPresetSnapshot | undefined;
      getPreset(id: string): WorkerPresetSnapshot;
      supportsPreset(preset: WorkerPresetSnapshot, nodeId?: string): boolean;
      isAgentPeer(id: string): boolean;
    },
  ) {}

  select(
    principal: Principal,
    authorization: AuthorizationScope,
    request: TaskWorkerRequest = {},
  ): TaskWorkerBinding {
    const options = this.options;
    if (request.workspaceNodeId && request.nodeId && request.workspaceNodeId !== request.nodeId)
      throw new Error('Selected workspace conflicts with the Worker location');
    const boundNode = request.workspaceNodeId ?? request.nodeId;
    if (request.harness === 'external') {
      const peerId = request.nodeId?.replace(/^peer:/, '');
      if (request.workspaceNodeId || request.presetId || !peerId || !options.isAgentPeer(peerId))
        throw new Error('External execution requires a registered Agent Peer');
      return {
        harness: 'external',
        nodeId: `peer:${peerId}`,
        authorization: {
          ...authorization,
          allowExternal: true,
          allowedPeers: [peerId],
          allowedAudience: [peerId],
          allowedNodes: [`peer:${peerId}`],
        },
      };
    }
    const preferences = options.preferences();
    const explicit = request.presetId ? options.getPreset(request.presetId) : undefined;
    if (
      explicit &&
      ((request.harness && explicit.harness !== request.harness) ||
        (request.agentProfileId && explicit.agentProfileId !== request.agentProfileId) ||
        (boundNode && explicit.nodeId && explicit.nodeId !== boundNode))
    )
      throw new Error('Worker preset conflicts with the selected Harness, node or deployment Profile');
    if (explicit && !options.supportsPreset(explicit, boundNode ?? explicit.nodeId ?? preferences.nodeId))
      throw Object.assign(new Error('所选执行位置没有支持该 Worker 预设的设备，请核对模型、思考力度和部署 Profile。'), { statusCode: 409 });

    const implicit =
      !explicit && !request.harness && !request.agentProfileId && !request.nodeId
        ? options.ownerPreset(principal)
        : undefined;
    const savedPreferences = options.hasSavedPreferences();
    const ordinary = implicit && !savedPreferences ? implicit.harness : preferences.ordinaryHarness;
    const complex = preferences.complexHarness;
    const preferred =
      explicit?.harness ?? request.harness ?? (request.complexity === 'complex' ? complex : ordinary);
    const alternative = request.complexity === 'complex' ? ordinary : complex;
    const fixedHarness =
      explicit ||
      request.harness ||
      request.agentProfileId ||
      (!savedPreferences && implicit && request.complexity !== 'complex');
    const bindingFor = (harness: NativeWorkerHarness): TaskWorkerBinding => {
      // A saved dispatch preference may point to another machine. A machine-specific
      // preset stays on its own machine. An explicitly selected workspace, however,
      // already supports applying a compatible portable copy of the owner's preset.
      const defaultPreset =
        implicit?.harness === harness &&
        (request.workspaceNodeId ||
          !preferences.nodeId ||
          !implicit.nodeId ||
          implicit.nodeId === preferences.nodeId)
          ? implicit
          : undefined;
      const nodeId = boundNode ?? explicit?.nodeId ?? preferences.nodeId ?? defaultPreset?.nodeId;
      let effectivePreset = explicit ?? defaultPreset;
      if (!explicit && defaultPreset && request.workspaceNodeId)
        effectivePreset = options.ownerPreset(
          principal,
          request.workspaceNodeId,
          authorization.nativeAgent?.revision,
        );
      else if (defaultPreset && preferences.nodeId && !options.supportsPreset(defaultPreset, nodeId))
        effectivePreset = undefined;
      const agentProfileId =
        effectivePreset?.agentProfileId ?? request.agentProfileId ?? options.profileId(harness);
      const descriptor = options.profile(harness, agentProfileId, nodeId);
      return {
        harness,
        agentProfileId,
        nodeId,
        ...(effectivePreset && { workerPreset: effectivePreset }),
        authorization: {
          ...authorization,
          nativeAgent: descriptor && {
            ...(harness !== 'pi' && { harness }),
            profileId: agentProfileId,
            revision: descriptor.revision,
            trust: 'trusted-native',
          },
        },
      };
    };
    const selected = bindingFor(preferred);
    if (selected.authorization.nativeAgent) return selected;
    if (!fixedHarness && preferred !== alternative) {
      const fallback = bindingFor(alternative);
      if (fallback.authorization.nativeAgent) return fallback;
    }
    if (request.requireKnownProfile)
      throw new Error(
        `Invalid Worker selection: no ${preferred} Worker Profile ${selected.agentProfileId} is available on the selected node`,
      );
    // Preserve the request for a later eligible Worker. No attested Profile means
    // there is no native grant to issue now; the usual native authorization applies.
    return selected;
  }
}
