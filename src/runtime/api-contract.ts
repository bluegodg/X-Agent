import type { Principal } from '../kernel/shared/ports.js';
import type { InputDeliveryIntent } from '../kernel/shared/input-delivery.js';
import type { ResultDelivery } from '../kernel/tasks/types.js';
import type { NativeWorkerHarness } from '../kernel/shared/worker-preset.js';
import type { WorkerPresetInput } from './worker-catalog.js';
import type { WorkerDispatchPreferences } from './worker-dispatch-preferences.js';
import type { DirectImRoutes } from './adapters/communication/direct-im.js';
import type { TaskIntakeSettings } from '../kernel/policy/index.js';
import type { HostModelSettings } from './model-settings.js';
import type { ArtifactDownload, ArtifactUpload, ExecutionArtifact } from '../kernel/execution/contracts.js';

export type RuntimeReadView =
  | 'tasks' | 'assignments' | 'decisions' | 'followups' | 'policies' | 'nodes' | 'workerPresets'
  | 'workerDispatchPreferences' | 'peers' | 'channels' | 'deliveries' | 'disclosures' | 'clarifications' | 'events' | 'memory';

/** Public application boundary. HTTP and CLI only authenticate, validate and call this API. */
export interface RuntimeApi {
  readonly hostModels: Pick<HostModelSettings, 'view' | 'needsSetup' | 'save' | 'worker'>;
  readonly imOwnerAccounts: Pick<DirectImRoutes, 'ownerAccounts' | 'bindOwnerAccount' | 'unbindOwnerAccount' | 'taskContacts' | 'setTrustedContact' | 'refreshQqFriendship'>;
  taskIntakeSettings(): TaskIntakeSettings;
  setTaskIntakeSettings(settings: TaskIntakeSettings): TaskIntakeSettings;
  readonly workspaces: import('./flows/workspaces.js').WorkspaceFlow;
  readonly workspaceNodes: import('./workspace-node.js').WorkspaceNodeBroker;
  readonly workspaceSync: import('./flows/workspace-sync.js').WorkspaceSyncFlow;
  feedback(): unknown;
  acknowledgeFeedback(id: string): unknown;
  coordinator(): unknown;
  review(taskId?: string): unknown;
  readonly owner: Principal;
  health(): unknown;
  snapshot(): unknown;
  view(name: RuntimeReadView): unknown;
  saveWorkerPreset(input: WorkerPresetInput): unknown;
  saveWorkerDispatchPreferences(input: unknown): WorkerDispatchPreferences;
  refreshWorkerCatalog(nodeId: string): Promise<unknown>;
  receive(input: {
    sourceId: string;
    text: string;
    threadId?: string;
    taskId?: string;
    replyTo?: string;
    followup?: boolean;
    clarificationRef?: string;
    location?: { kind: 'direct' | 'group'; id: string; audienceIds: string[]; targetIds: string[] };
  }): Promise<unknown>;
  task(id: string): unknown;
  taskTranscript(id: string, after: number): unknown;
  reference(
    taskId: string,
    input: {
      informationId?: string;
      sourceId?: string;
      text?: string;
      threadId?: string;
      reason?: string;
      subscribe?: boolean;
      deliveryIntent?: InputDeliveryIntent;
    },
  ): unknown;
  routing(informationId?: string): unknown;
  retryInformation(informationId: string): unknown;
  clarifications(): unknown;
  replyClarification(id: string, input: { text: string; sourceId?: string }): Promise<unknown>;
  updateRequirements(
    id: string,
    input: {
      goal?: string;
      criteria?: {
        id: string;
        description: string;
        kind: 'content' | 'artifact' | 'evidence';
        required: boolean;
      }[];
      response?: string;
    },
  ): unknown;
  createTask(input: {
    workspaceId?: string;
    complexity?: 'ordinary' | 'complex';
    text: string;
    sourceId: string;
    threadId?: string;
    resultDelivery?: ResultDelivery;
    criteria?: {
      id: string;
      description: string;
      kind: 'content' | 'artifact' | 'evidence';
      required: boolean;
    }[];
    harness?: NativeWorkerHarness | 'external';
    presetId?: string;
    agentProfileId?: string;
    nodeId?: string;
  }): unknown;
  decide(
    id: string,
    input: { approved: boolean; response?: string; scope?: Record<string, unknown> },
  ): Promise<unknown>;
  stop(id: string): Promise<unknown>;
  resume(id: string): Promise<unknown>;
  accept(id: string): Promise<unknown>;
  updateMemoryAuthorization(id: string, allowMemory: boolean): unknown;
  migrate(id: string, input: { nodeId: string; toolNodeId?: string }): Promise<unknown>;
  reconcileNativeEffect(
    id: string,
    assignmentId: string,
    toolCallId: string,
    input: { disposition: 'completed' | 'not_executed'; summary?: string },
  ): Promise<unknown>;
  controlWork(
    id: string,
    assignmentId: string,
    control: import('../kernel/execution/contracts.js').WorkerWorkControl,
  ): Promise<unknown>;
  delegate(
    id: string,
    input: {
      peerId: string;
      goal: string;
      required?: boolean;
      audienceIds?: string[];
      replacesDependencyId?: string;
    },
  ): Promise<unknown>;
  followup(
    id: string,
    input: { recipientId: string; text: string; dueAt?: string; decisionId?: string },
  ): unknown;
  learn(input: {
    key: string;
    text: string;
    subjectId?: string;
    allowedRecipients?: string[];
  }): Promise<unknown>;
  forget(key: string): Promise<unknown>;
  recall(query: string): Promise<unknown>;
  resolveLearning(id: string, approved: boolean): Promise<unknown>;
  approveDisclosure(id: string): Promise<unknown>;
  replaceDisclosure(
    id: string,
    input: { text: string; memoryRefs?: Array<{ id: string; version: number }>; direct?: boolean },
  ): Promise<unknown>;
  rebuildMemory(): Promise<unknown>;
  registerPeer(input: {
    id: string;
    kind: 'human' | 'agent';
    displayName?: string;
    endpoint?: string;
    token?: string;
    outgoingToken?: string;
    groups?: { id: string; audienceIds: string[] }[];
  }): unknown;
  channel(peerId: string, close?: boolean): unknown;
  incoming(peerId: string, body: unknown): Promise<unknown>;
  authenticatePeer(token: string): string | undefined;
  registerNode(input: {
    id: string;
    token: string;
    roles: ('tools' | 'harness')[];
    resources: string[];
    harnesses: string[];
    agentProfiles?: import('../kernel/execution/contracts.js').HarnessProfileDescriptor[];
    harnessCapabilities?: Record<string, import('../kernel/execution/contracts.js').HarnessCapabilities>;
  }): unknown;
  authenticateNode(id: string, token: string): boolean;
  nodeHeartbeat(id: string, input: unknown): unknown;
  nodePoll(id: string): unknown;
  watchNodeCommands(id: string, notify: (settledCommandId?: string) => void): () => void;
  takeNodeCommands(id: string, sent: ReadonlySet<string>): import('./adapters/execution/node-broker.js').NodeCommand[];
  nodeFileCommand(nodeId: string, commandId: string): import('./adapters/execution/node-broker.js').NodeCommand;
  nodeEvents(id: string, input: unknown): unknown;
  nodeTranscript(id: string, input: import('../kernel/execution/contracts.js').WorkerActivityUpload[]): void;
  nodeBridge(id: string, input: unknown): Promise<unknown>;
  uploadNodeArtifact(nodeId: string, input: ArtifactUpload, content: Uint8Array): Promise<ExecutionArtifact>;
  downloadNodeArtifact(nodeId: string, assignmentId: string, epoch: number, artifactId: string): Promise<ArtifactDownload>;
  setPolicy(input: {
    id?: string;
    principalId: string;
    action: string;
    effect: 'allow' | 'ask' | 'deny';
    resourcePrefix?: string;
    recipientId?: string;
    audienceIds?: string[];
    expiresAt?: string;
  }): unknown;
  observe(input: {
    id?: string;
    kind: 'files' | 'http' | 'timer';
    resource: string;
    intervalMs: number;
    instruction: string;
    enabled?: boolean;
  }): unknown;
  setObservationEnabled(id: string, enabled: boolean): unknown;
  artifact(id: string): Promise<{ name: string; mediaType: string; text: string }>;
  downloadArtifact(id: string): Promise<ArtifactDownload>;
  tick(): Promise<void>;
  close(): Promise<void>;
}
