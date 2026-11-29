import type { EvidenceRef } from '../shared/ports.js';
import type { WorkerPresetSnapshot } from '../shared/worker-preset.js';
export { nativeWorkerHarnesses, type NativeWorkerHarness, type WorkerPresetSnapshot } from '../shared/worker-preset.js';
import type { InputDeliveryFact, InputDeliveryIntent } from '../shared/input-delivery.js';

/** Portable execution contracts. No native SDK objects or credentials cross this boundary. */
export interface RecordRepository<T extends { id: string }> {
  get(id: string): T | undefined;
  list(): T[];
  save(value: T): void;
}
export interface ExecutionUnitOfWork {
  run<T>(operation: () => T): T;
}
export interface ExecutionClock {
  now(): string;
}
export interface ExecutionIds {
  next(): string;
}

export interface HarnessCapabilities {
  persistentSession: boolean;
  liveInput: boolean;
  structuredIssues: boolean;
  memoryRequest: boolean;
  learningProposal: boolean;
  cooperativeStop: boolean;
  detachable: boolean;
  inputConsumption?: boolean;
  backgroundWork?: boolean;
  subagents?: boolean;
  inputHandback?: boolean;
  inputQuestionResolution?: boolean;
  inputSteer?: boolean;
  inputFollowup?: boolean;
  passiveContext?: boolean;
  referenceWake?: boolean;
}
/** Public deployment metadata only. An omitted harness means a legacy Pi descriptor. */
export interface HarnessProfileDescriptor {
  harness?: string;
  id: string;
  revision: string;
  /** Opaque identity of an operator-configured shared working directory on this node. */
  workspaceKey?: string;
}
export interface SessionLocator {
  kind: 'native' | 'external';
  harness: string;
  nodeId: string;
  opaqueRef: string;
  contextGeneration: number;
}
export const MAX_ARTIFACT_BYTES = 32 * 1024 * 1024;
export const MAX_REPORT_ARTIFACTS = 500;
export function isTextArtifact(mediaType: string): boolean {
  const mime = mediaType.split(';')[0]!.trim().toLowerCase();
  return mime.startsWith('text/') || /^(?:application\/(?:json|xml|javascript|yaml)|[\w.+-]+\/[\w.+-]+\+(?:json|xml))$/.test(mime);
}
export interface ArtifactDownload {
  id: string;
  name: string;
  mediaType: string;
  contentHash: string;
  content: Uint8Array;
}
export interface ArtifactUpload {
  assignmentId: string;
  epoch: number;
  name: string;
  mediaType: string;
  contentHash: string;
}
export interface ExecutionArtifact {
  id: string;
  taskId: string;
  assignmentId: string;
  name: string;
  mediaType: string;
  text?: string;
  locator?: string;
  contentHash?: string;
  bytes?: number;
}
export interface ContextFragment {
  id: string;
  text: string;
  version: number;
  sourceRef: string;
  deliveryId?: string;
}
/** Business input references remain portable; native message/read identities stay adapter-owned. */
export interface ExecutionInput {
  /** Enqueue durably; the next assignment in this Session owns consumption. */
  nextAssignment?: boolean;
  /** An earlier send on this Session may already be in its native history. */
  previousDelivery?: { assignmentId: string; delivery?: InputDeliveryFact };
  id: string;
  text: string;
  workerInstruction?: string;
  role?: 'work' | 'reference';
  deliveryIntent?: InputDeliveryIntent;
  routeRevision?: number;
  informationId?: string;
  parentInformationId?: string;
  /** Host-recorded partial transfer. Original text stays intact; this remainder is no longer assigned here. */
  returnedRemainder?: { text: string; reason: string };
}
export interface WorkerInputAction {
  inputId: string;
  routeRevision: number;
}
export interface WorkerInputHandback extends WorkerInputAction {
  reason: string;
  remainderText?: string;
}
/** Filled from the actual execution binding, never from model-provided arguments. */
export interface WorkerInputActionContext extends WorkerInputAction {
  taskId: string;
  assignmentId: string;
  epoch: number;
}
export interface RecoveryPackage {
  criteria: string[];
  confirmedProgress: string[];
  inputs: ExecutionInput[];
  artifacts: ExecutionArtifact[];
  unresolvedIssues: Array<{ id: string; kind: string; question: string }>;
  collaborations: Array<{ id: string; state: string; summary?: string }>;
  memory: ContextFragment[];
  authorization: ExecutionAuthorization;
  work?: WorkerWorkRecord[];
}
export interface ExecutionAuthorization {
  readResources: string[];
  writeResources: string[];
  httpOrigins: string[];
  allowMemory: boolean;
  allowLearning: boolean;
  allowDelegation: boolean;
  externalPeers: string[];
  nativeAgent?: { harness?: string; profileId: string; revision?: string; trust: 'trusted-native' };
}
export interface WorkerPlacement {
  nodeId: string;
  toolNodeId?: string;
  harness: string;
}
export interface AssignmentWorkspaceSelection {
  id: string;
  nodeId: string;
  rootPath?: string;
  /** A verified checkout of the same logical workspace on the current writer device. */
  replica?: boolean;
  sync?: { revision: number; epoch: number };
  kind: 'registered' | 'task' | 'profile';
  access: 'read' | 'write';
  reason: string;
}
export interface ConfirmedWorkspace {
  id: string;
  nodeId: string;
  rootPath: string;
  confirmedAt: string;
}
/** A successful, identified native file operation in this Assignment's confirmed directory. */
export interface WorkspaceFileObservation {
  toolCallId: string;
  path: string;
  at: string;
  version?: string;
}
export interface AssignmentExecutionSpec {
  workspace?: AssignmentWorkspaceSelection;
  workerPreset?: WorkerPresetSnapshot;
  /** Authorization snapshot for provenance; revocation is enforced by explicit lifecycle/context fences. */
  authorizationRevision?: number;
  taskId: string;
  workerId: string;
  assignmentId: string;
  epoch: number;
  placement: WorkerPlacement;
  modelProfileId: string;
  /** A local deployment profile reference. Configuration and credentials stay on that node. */
  agentProfileId?: string;
  agentProfileRevision?: string;
  title?: string;
  criteria: string[];
  inputs: ExecutionInput[];
  memory: ContextFragment[];
  authorization: ExecutionAuthorization;
  recovery?: RecoveryPackage;
  session?: SessionLocator;
  /** Whether the reused native Session has received long-term memory. Older dispatches may omit this. */
  sessionHasMemory?: boolean;
  /** Unfinished responsibilities already read in this Session. Their receipts keep the original owner. */
  retainedReads?: InputConsumptionReceipt[];
  /** Completed native work whose result still needs to reach the parent Session. */
  pendingWorkResults?: WorkerWorkRecord[];
  /** New native context generation when a known-missing/invalid Session is rebuilt. */
  sessionGeneration?: number;
}

export type WorkerIssueKind = 'needs_input' | 'needs_decision' | 'scope_change';
export interface WorkerIssue {
  id: string;
  kind: WorkerIssueKind;
  question: string;
  recipientId?: string;
  requestedScope?: string[];
  sourceRefs: string[];
  /** Adapter-owned provenance; native interactions and permission decisions never inherit material-ready handling. */
  origin?: 'worker_material' | 'native_ui';
  /** A material question may be reported while authorized work continues. */
  blocking?: boolean;
  /** Last work input the Worker had read when it raised a material question. */
  afterInputId?: string;
}
export interface ExecutionUsage {
  input: number;
  output: number;
  totalTokens: number;
  modelResponses?: number;
  estimatedCost?: number;
}
/** Captured by trusted tool adapters, never accepted from a model's report text. */
export interface ExecutionSource {
  id: string;
  resource: string;
  text: string;
  contentHash: string;
  nodeId: string;
}
export interface ExecutionReport {
  /** Stable adapter-owned identity of one sealed substantive reply, bound to its owning Assignment. */
  replyId?: string;
  /** The native Worker explicitly declared this result ready through its report tool. */
  readyReported?: true;
  /** A confirmed progress-only report must not be promoted into completed business work on idle. */
  progressOnly?: boolean;
  /** Last native reply observed in this Assignment, for internal inspection only; not a deliverable. */
  unsubmittedText?: string;
  /** Gateway-confirmed input coverage under its own contract; never a forged native read receipt. */
  handledInputIds?: string[];
  assignmentId: string;
  epoch: number;
  outcome: 'result' | 'paused' | 'failed' | 'stopped' | 'interrupted';
  text: string;
  artifacts: ExecutionArtifact[];
  sources?: ExecutionSource[];
  /** Host-authenticated COM/F message references; remote Harness text cannot supply this field. */
  communicationEvidenceRefs?: EvidenceRef[];
  issue?: WorkerIssue;
  session?: SessionLocator;
  usage?: ExecutionUsage;
  error?: string;
  nativeEffects?: NativeEffect[];
  inputs?: InputConsumptionReceipt[];
  work?: WorkerWorkRecord[];
}
/** Adapter-captured native facts. Covered requires a real read followed by a model turn. */
export interface InputConsumptionReceipt {
  id: string;
  inputId: string;
  taskId: string;
  assignmentId: string;
  epoch: number;
  stage: 'queued' | 'read' | 'covered';
  nativeMessageId?: string;
  nativeEntryId?: string;
  coveredByEntryId?: string;
  session?: SessionLocator;
  at: string;
  evidence?: 'native_history' | 'turn_end';
  delivery?: InputDeliveryFact;
}
/** Only explicitly managed jobs/subagents enter this registry; arbitrary detached code is not implied. */
export interface WorkerWorkRecord {
  id: string;
  taskId: string;
  assignmentId: string;
  epoch: number;
  workerId?: string;
  session?: SessionLocator;
  kind: 'job' | 'subagent';
  state: 'active' | 'stopping' | 'completed' | 'failed' | 'stopped' | 'unknown';
  attachment?: 'attached' | 'handed_off';
  ownerId?: string;
  parentId?: string;
  ref?: string;
  label?: string;
  deliveryId?: string;
  updatedAt: string;
  settledAt?: string;
  result?: { text?: string; error?: string };
  resultWake?: {
    stage: 'pending' | 'queued' | 'read' | 'withdrawn';
    generation?: number;
    inputId?: string;
    nativeMessageId?: string;
  };
}
export interface WorkerWorkControl {
  requestId?: string;
  workId: string;
  action: 'stop' | 'input' | 'handoff' | 'reattach' | 'reconcile';
  input?: { id: string; text: string };
  disposition?: 'completed' | 'not_executed';
  summary?: string;
}
export interface NativeEffect {
  toolCallId: string;
  toolName: string;
  state: 'started' | 'result' | 'unknown';
  effect: 'read' | 'local' | 'process' | 'external' | 'opaque';
  startedAt: string;
  finishedAt?: string;
}
export interface NativeToolInvocation {
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
  parentToolCallId?: string;
  effect?: NativeEffect['effect'];
  recipientIds?: string[];
}
export interface NativeToolOutcome {
  isError?: boolean;
  error?: string;
  content?: unknown;
}
export interface NativeInteraction {
  id: string;
  kind: 'confirm' | 'input' | 'select' | 'editor';
  permission?: { tool: string; input: Record<string, unknown> };
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}
export interface WorkerEvent {
  id: string;
  assignmentId: string;
  epoch: number;
  at: string;
  type:
    'started' | 'progress' | 'input_received' | 'native_dialog' | WorkerIssueKind | 'reply' | 'result' | 'stopped' | 'error';
  text?: string;
  issue?: WorkerIssue;
  report?: ExecutionReport;
  inputId?: string;
  nativeDialog?: { requestId: string; state: 'returned' | 'closed' };
  runtimeNotice?: { code: 'NATIVE_REPORT_PENDING'; state: 'retrying' | 'resolved' };
}
export const retainInputForNextAssignment = 'Retain input for a new Assignment';

export interface ControlReceipt {
  commandId: string;
  stage: 'accepted' | 'delivered' | 'confirmed' | 'unsupported';
  scope: 'local_tracking' | 'local_assignment' | 'remote_assignment';
  assignmentId: string;
  state?: string;
  error?: string;
  detail?: string;
  delivery?: InputDeliveryFact;
}
/** A command processor can finish handling a stop without stopping its native Worker. */
export function confirmedWorkerStop(receipt: ControlReceipt | undefined): boolean {
  return receipt?.stage === 'confirmed' && receipt.scope !== 'local_tracking' && !receipt.error &&
    !['starting', 'running', 'unknown'].includes(receipt.state ?? '');
}
export interface WorkerActivity {
  sequence: number;
  at: string;
  type: 'started' | 'input' | 'text' | 'reply' | 'tool_start' | 'tool_end' | 'settled' | 'status' | 'error';
  text?: string;
  toolName?: string;
  nativeMessageId?: string;
  toolCallId?: string;
  phase?: 'commentary' | 'final_answer';
  isError?: boolean;
  /** Settings reported by the native Codex thread on start or resume. */
  codexPermissions?: { sandbox?: string; approvalPolicy?: string; approvalsReviewer?: string };
}
export interface WorkerObservation {
  sessionStatus?: import('./session-status.js').WorkerSessionSnapshot;
  workspace?: ConfirmedWorkspace;
  workspaceFiles?: WorkspaceFileObservation[];
  activity?: WorkerActivity[];
  assignmentId: string;
  state: 'starting' | 'running' | 'paused' | 'result' | 'failed' | 'stopped' | 'interrupted' | 'unknown';
  session?: SessionLocator;
  events: WorkerEvent[];
  report?: ExecutionReport;
  observedAt: string;
  nativeEffects?: NativeEffect[];
  inputs?: InputConsumptionReceipt[];
  work?: WorkerWorkRecord[];
}
export type WorkerActivitySink = (spec: Pick<AssignmentExecutionSpec, 'taskId' | 'assignmentId' | 'placement'>, activity: WorkerActivity) => void;
export interface WorkerActivityUpload {
  assignmentId: string;
  activity: WorkerActivity;
}
export interface WorkerGateway {
  capabilities(placement: WorkerPlacement): HarnessCapabilities;
  start(spec: AssignmentExecutionSpec): Promise<ControlReceipt & { session?: SessionLocator }>;
  observe(assignmentId: string, placement: WorkerPlacement): Promise<WorkerObservation>;
  deliverInput(
    assignmentId: string,
    placement: WorkerPlacement,
    input: ExecutionInput,
  ): Promise<ControlReceipt>;
  requestStop(assignmentId: string, placement: WorkerPlacement): Promise<ControlReceipt>;
  detach(assignmentId: string, placement: WorkerPlacement): Promise<ControlReceipt>;
  pendingEffects?(assignmentId: string, placement: WorkerPlacement): Promise<boolean>;
  reconcileNativeTool?(
    assignmentId: string,
    placement: WorkerPlacement,
    toolCallId: string,
    disposition: 'completed' | 'not_executed',
  ): Promise<ControlReceipt>;
  controlWork?(
    assignmentId: string,
    placement: WorkerPlacement,
    control: WorkerWorkControl,
  ): Promise<ControlReceipt & { work?: WorkerWorkRecord }>;
}
export interface AssignmentExecution {
  sessionStatus?: import('./session-status.js').WorkerSessionSnapshot;
  workspace?: ConfirmedWorkspace;
  workspaceFiles?: WorkspaceFileObservation[];
  activity?: WorkerActivity[];
  /** Primary key of the owning Assignment. */
  id: string;
  taskId: string;
  workerId: string;
  epoch: number;
  placement: WorkerPlacement;
  state: WorkerObservation['state'];
  spec: AssignmentExecutionSpec;
  session?: SessionLocator;
  report?: ExecutionReport;
  seenEventIds: string[];
  /** Input that reopened this settled Session. Earlier terminal observations cannot settle it again. */
  continuationInputId?: string;
  memoryRefs?: Array<{ id: string; version: number }>;
  startedAt: string;
  updatedAt: string;
  stopReceipt?: ControlReceipt;
  supersededBy?: string;
  contextInvalidated?: boolean;
  migrationTarget?: { nodeId: string; toolNodeId?: string };
  nativeEffects?: NativeEffect[];
  inputs?: InputConsumptionReceipt[];
  work?: WorkerWorkRecord[];
  /** A settled parent loop may still own running work or unread work results. */
  loopState?: WorkerObservation['state'];
  pendingReport?: ExecutionReport;
}
export interface SessionRegistration {
  id: string;
  taskId: string;
  workerId: string;
  assignmentId: string;
  locator: SessionLocator;
  memoryRefs: Array<{ id: string; version: number }>;
  state: 'active' | 'retired' | 'invalidated';
}
export interface ExecutionNode {
  id: string;
  roles: Array<'tools' | 'harness'>;
  agentProfiles?: HarnessProfileDescriptor[];
  /** What each installed adapter actually declares; absence is not support. */
  harnessCapabilities?: Record<string, HarnessCapabilities>;
  harnesses: string[];
  resources: string[];
  lastSeenAt: string;
  bootId: string;
  /** Peer availability is resolved by COM, independently of device heartbeats. */
  presence?: 'heartbeat' | 'independent';
}
export interface ExecutionFact {
  id: string;
  /** Work input that woke this execution for the terminal report, absent for the first launch. */
  continuationInputId?: string;
  type:
    | 'execution_start_queued'
    | 'execution_started'
    | 'execution_event'
    | 'execution_report'
    | 'execution_uncertain'
    | 'execution_stop'
    | 'execution_migrated'
    | 'execution_input'
    | 'execution_work';
  taskId: string;
  assignmentId: string;
  epoch: number;
  at: string;
  event?: WorkerEvent;
  report?: ExecutionReport;
  detail?: string;
  input?: InputConsumptionReceipt;
  work?: WorkerWorkRecord;
}

export interface WorkerBridge {
  /** Authoritative admission against current context versions. No cached grant crosses requests. */
  beforeModelRequest?(spec: AssignmentExecutionSpec): Promise<void>;
  beforeNativeTool?(spec: AssignmentExecutionSpec, call: NativeToolInvocation): Promise<void>;
  afterNativeTool?(
    spec: AssignmentExecutionSpec,
    call: NativeToolInvocation,
    result: NativeToolOutcome,
  ): Promise<void>;
  requestNativeUi?(
    spec: AssignmentExecutionSpec,
    request: NativeInteraction,
  ): Promise<boolean | string | undefined>;
  recordWork?(spec: AssignmentExecutionSpec, work: WorkerWorkRecord): Promise<void>;
  handbackInput?(spec: AssignmentExecutionSpec, input: WorkerInputHandback): Promise<unknown>;
  readArtifact?(
    spec: AssignmentExecutionSpec,
    id: string,
  ): Promise<{ id: string; name: string; text: string }>;
  readArtifactBytes?(spec: AssignmentExecutionSpec, id: string): Promise<ArtifactDownload>;
  requestMemory(
    spec: AssignmentExecutionSpec,
    query: string,
    purpose: string,
    executionRecipientId?: string,
  ): Promise<ContextFragment[]>;
  proposeLearning(
    spec: AssignmentExecutionSpec,
    input: { text: string; sourceRefs: string[]; subjectId?: string },
  ): Promise<{ id: string; state: string }>;
  delegate(
    spec: AssignmentExecutionSpec,
    input: { peerId: string; goal: string; sourceRefs: string[]; required: boolean },
  ): Promise<{ id: string; state: string }>;
  executeTool?(
    spec: AssignmentExecutionSpec,
    input: { name: string; args: Record<string, unknown> },
  ): Promise<unknown>;
  checkActive?(spec: AssignmentExecutionSpec): Promise<boolean>;
}
