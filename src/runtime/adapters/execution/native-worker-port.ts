import type {
  HarnessAdapter,
  NativeInputReceipt,
  WorkerStart,
  WorkerHandle,
  WorkerTool,
} from '../../../adapters/harness/types.js';
import type {
  AssignmentExecutionSpec,
  SessionLocator,
  WorkerBridge,
  WorkerWorkControl,
  WorkerWorkRecord,
} from '../../../kernel/execution/contracts.js';

export interface NativeGatewayProfile {
  id?: string;
  revision?: string;
  workspaceDir?: string;
  managedWork?: { jobs?: boolean; subagents?: boolean };
  toolPolicies?: Array<{
    pattern: string;
    effect: 'read' | 'local' | 'process' | 'external' | 'opaque';
    recipientIds?: string[];
    recipientArgument?: string;
  }>;
}
export interface NativeGatewayModel {
  provider?: string;
  model?: string;
  apiKey?: string;
  baseURL?: string;
  maxTokens?: number;
}
export interface NativeWorkContext {
  spec: AssignmentExecutionSpec;
  cwd: string;
  handle(): WorkerHandle | undefined;
  isLive(): boolean;
  session(): SessionLocator | undefined;
  authorize(): Promise<void>;
  unknown(question: string): void;
  changed(): Promise<void>;
}
/** Adapter-local subwork port; implementations observe their own Harness, never business Task storage. */
export interface NativeWorkController {
  /** Optional callbacks for a Harness that owns and reports its own native children. */
  nativeWorkHooks?(
    spec: AssignmentExecutionSpec,
    onInteraction: (error: unknown) => void,
  ): Pick<WorkerStart, 'onWork' | 'prepareSubagent' | 'requestMemoryForRecipient'>;
  register(context: NativeWorkContext): void;
  tools(spec: AssignmentExecutionSpec, parentId?: string, limits?: NativeGatewayProfile['managedWork']): WorkerTool[];
  observations(assignmentId: string): Promise<WorkerWorkRecord[]>;
  /** The receiving Assignment can differ from the receipt's original accepting Assignment in a retained Session. */
  noteInput(receipt: NativeInputReceipt, receivingAssignmentId?: string): Promise<void>;
  whenIdle(spec: AssignmentExecutionSpec, signal: AbortSignal, parentId?: string): Promise<boolean>;
  awaitingResult(spec: AssignmentExecutionSpec, parentId?: string): Promise<boolean>;
  unsettled(assignmentId: string): Promise<boolean>;
  stopAssignment(assignmentId: string): Promise<boolean>;
  control(spec: AssignmentExecutionSpec, control: WorkerWorkControl): Promise<WorkerWorkRecord>;
  close(): Promise<void>;
}
export interface NativeGatewayFactory {
  (profile: NativeGatewayProfile, model: NativeGatewayModel): Pick<HarnessAdapter, 'start'>;
}
export interface NativeWorkOptions {
  nodeId: string;
  dataDir: string;
  bridge: WorkerBridge;
}
