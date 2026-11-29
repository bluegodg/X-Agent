import type { InputDeliveryFact, InputDeliveryIntent } from '../../kernel/shared/input-delivery.js';
import type { WorkerSessionStatus } from '../../kernel/execution/session-status.js';
export type { WorkerSessionStatus } from '../../kernel/execution/session-status.js';
import type {
  ContextFragment,
  ExecutionAuthorization,
  ExecutionInput,
  RecoveryPackage,
  WorkerActivity,
  WorkerPresetSnapshot,
} from '../../kernel/execution/contracts.js';

/** Host-owned management semantics. Native Harness state remains behind adapters. */
export interface WorkerTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  execute(
    input: Record<string, unknown>,
    signal?: AbortSignal,
    context?: { toolCallId: string },
  ): Promise<unknown>;
}

export interface NativeToolPolicy {
  pattern: string;
  effect: 'read' | 'local' | 'process' | 'external' | 'opaque';
  recipientIds?: string[];
  recipientArgument?: string;
}

export interface WorkerEvent {
  type: 'started' | 'text' | 'tool_start' | 'tool_end' | 'input' | 'settled' | 'error' | 'status' | 'reply';
  /** Native assistant or input identity, when the Harness exposes it. */
  nativeMessageId?: string;
  toolCallId?: string;
  /** File paths explicitly confirmed written by this native event. Shell text is never used to infer paths. */
  writtenFiles?: string[];
  phase?: 'commentary' | 'final_answer';
  isError?: boolean;
  nativeType?: string;
  codexPermissions?: WorkerActivity['codexPermissions'];
  text?: string;
  toolName?: string;
  input?: unknown;
  output?: unknown;
  delivery?: 'queued' | 'accepted' | 'handled';
}

export interface WorkerReport {
  status: 'completed' | 'failed' | 'stopped';
  text: string;
  sessionRef: string;
  error?: string;
  usage?: {
    input: number;
    output: number;
    totalTokens: number;
    cost: number;
    cacheRead?: number;
    cacheWrite?: number;
    modelResponses?: number;
  };
}

export type ModelTraceDetail = { attempt: number } & (
  | { type: 'request'; transport: 'http' | 'sdk'; payload: unknown }
  | { type: 'response'; status?: number; error?: string }
  | {
      type: 'completion';
      stopReason: string;
      content: (
        { type: 'text'; text: string } | { type: 'toolCall'; id: string; name: string; arguments: unknown }
      )[];
      usage?: unknown;
      responseId?: string;
      error?: string;
    }
);

export type ModelTraceEvent = ModelTraceDetail & {
  generationId: string;
  provider: string;
  model: string;
  api: string;
};

/** Metadata attached to the first native work message; input text and receipts retain their own identity. */
export interface WorkerStartContext {
  taskId: string;
  title: string;
  criteria?: string[];
  authorization: ExecutionAuthorization;
  memory?: ContextFragment[];
  localReadResources?: Record<string, string>;
  localMaterialPaths?: Record<string, string>;
  localRecoveryArtifacts?: Record<string, string>;
  priorTransfers?: Array<{ inputId: string; returnedRemainder: { text: string; reason: string } }>;
  recovery?: Partial<
    Pick<RecoveryPackage, 'confirmedProgress' | 'artifacts' | 'unresolvedIssues' | 'collaborations' | 'work'>
  >;
}

export interface WorkerStart {
  onSessionStatus?: (status: WorkerSessionStatus) => void | Promise<void>;
  /** Native settings requested for this assignment; authorization is managed separately. */
  settings?: Pick<WorkerPresetSnapshot, 'model' | 'effort' | 'codexSandbox' | 'codexApprovalPolicy'>;
  taskId: string;
  assignmentId: string;
  prompt: string;
  startContext?: WorkerStartContext;
  /** Business data: stable IDs are persisted in the native inbox and never interpreted as slash commands. */
  initialInputs?: WorkerInput[];
  onInputReceipt?: (receipt: NativeInputReceipt) => void | Promise<void>;
  onWork?: (record: NativeWorkReceipt) => void | Promise<void>;
  prepareSubagent?: (work: NativeWorkReceipt, prompt: string) => Promise<unknown[]>;
  /** true asks the driver to inspect new work; false permits settlement. Abort only cancels this wait. */
  whenIdle?: (signal: AbortSignal) => Promise<boolean>;
  cwd?: string;
  sessionRef?: string;
  /** Persist the native binding before any prompt/model request can run. Throwing prevents execution. */
  onSessionReady?: (sessionRef: string) => void | Promise<void>;
  systemPrompt?: string;
  tools?: WorkerTool[];
  /** Local Pi extension capabilities, bound to this native Session's work owner. */
  managedWorkTools?: WorkerTool[];
  onEvent?: (event: WorkerEvent) => void | Promise<void>;
  requestMemory?: (query: string, purpose: string) => Promise<unknown>;
  /** Native descendants use their registered work identity as the actual recipient. */
  requestMemoryForRecipient?: (query: string, purpose: string, workId: string) => Promise<unknown>;
  /** Lightweight freshness admission at the provider boundary, not an approval or audit workflow. */
  beforeModelRequest?: () => Promise<void>;
  /** Optional private operational log of public provider inputs, attempts and generation results. */
  onModelTrace?: (event: ModelTraceEvent) => void;
  /** Adapter-owned callbacks run in the native pipeline, including extension/MCP and nested calls. */
  beforeToolCall?: (call: NativeToolCall) => Promise<void>;
  afterToolCall?: (call: NativeToolResult) => Promise<void>;
  onResources?: (resources: {
    cwd: string;
    agentDir: string;
    skills: Array<{ name: string; filePath: string; baseDir: string }>;
    contextFiles: string[];
    extensions: string[];
    prompts: string[];
    diagnostics: Array<{ type: string; message: string; path?: string }>;
  }) => void | Promise<void>;
  requestUi?: (request: NativeUiRequest, signal?: AbortSignal) => Promise<boolean | string | undefined>;
}

export interface WorkerInput {
  /** Enqueue durably; the next assignment in this Session owns consumption. */
  nextAssignment?: boolean;
  previousDelivery?: ExecutionInput['previousDelivery'];
  id: string;
  text: string;
  workerInstruction?: string;
  role?: 'work' | 'reference';
  deliveryIntent?: InputDeliveryIntent;
  routeRevision?: number;
  informationId?: string;
  parentInformationId?: string;
  /** Host-owned responsibility metadata, not a new instruction or a replacement for the source text. */
  returnedRemainder?: { text: string; reason: string };
}
export interface NativeInputReceipt {
  id: string;
  inputId: string;
  taskId: string;
  /** Original owner of this fact: the enqueueing dispatch for queued, the consuming dispatch for read or covered. */
  assignmentId: string;
  sessionRef: string;
  nativeMessageId: string;
  nativeEntryId?: string;
  coveredByEntryId?: string;
  stage: 'queued' | 'read' | 'covered';
  at: string;
  evidence?: 'native_history' | 'turn_end';
  /** Actual native queue/context treatment; this is not proof of business handling. */
  delivery?: InputDeliveryFact;
}

export interface NativeUiRequest {
  kind: 'confirm' | 'input' | 'select' | 'editor';
  /** The Harness supplied a concrete permission request. Other dialogs remain ordinary user input. */
  permission?: { tool: string; input: Record<string, unknown> };
  /** Identifies one native call (or one question in it), including transport retries. */
  id: string;
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
}

/** Harness-native lifecycle facts; the execution adapter adds Assignment and epoch. */
export interface NativeWorkReceipt {
  id: string;
  taskId: string;
  assignmentId: string;
  sessionRef: string;
  kind: 'job' | 'subagent';
  state: 'active' | 'stopping' | 'completed' | 'failed' | 'stopped' | 'unknown';
  parentId?: string;
  ref?: string;
  label?: string;
  deliveryId?: string;
  updatedAt: string;
  settledAt?: string;
  attachment?: 'attached' | 'handed_off';
  result?: { text?: string; error?: string };
  resultWake?: {
    stage: 'pending' | 'queued' | 'read' | 'withdrawn';
    inputId?: string;
    nativeMessageId?: string;
    generation?: number;
  };
}
export interface NativeWorkControl {
  workId: string;
  action: 'stop' | 'input' | 'handoff' | 'reattach' | 'reconcile';
  input?: WorkerInput;
  disposition?: 'completed' | 'not_executed';
  summary?: string;
}

export interface NativeToolCall {
  toolName: string;
  input: Record<string, unknown>;
  toolCallId: string;
  parentToolCallId?: string;
}
export interface NativeToolResult extends NativeToolCall {
  content: unknown[];
  structuredContent?: unknown;
  details?: unknown;
  isError: boolean;
}

export interface WorkerHandle {
  sessionRef: string;
  completion: Promise<WorkerReport>;
  /** Queued is a delivery fact, not evidence that the model used this input. */
  addInput(text: string): Promise<{ delivery: 'queued' | 'accepted' | 'handled' }>;
  deliverInput?(input: WorkerInput): Promise<NativeInputReceipt>;
  /** Includes durable facts whose callback failed; the receiver deduplicates by receipt ID. */
  inputReceipts?(): NativeInputReceipt[];
  workRecords?(): NativeWorkReceipt[];
  controlWork?(control: NativeWorkControl): Promise<NativeWorkReceipt>;
  /** Resolves after the native Harness is idle, not just after requesting abort. */
  stop(): Promise<void>;
  dispose(): void | Promise<void>;
}

export interface HarnessAdapter {
  readonly kind: string;
  readonly capabilities: Readonly<Record<string, boolean | string>>;
  start(input: WorkerStart): Promise<WorkerHandle>;
  workspaceForTask?(taskId: string): Promise<string>;
}
