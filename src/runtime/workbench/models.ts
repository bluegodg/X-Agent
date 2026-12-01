import type { Channel, Peer } from '../../communication/index.js';
import type { CoordinatorService } from '../../kernel/coordinator/index.js';
import type {
  AssignmentExecution,
  ExecutionNode,
  InputConsumptionReceipt,
  WorkerWorkRecord,
} from '../../kernel/execution/contracts.js';
import type { FeedbackNotice } from '../../kernel/feedback/types.js';
import type { Clarification, Information, InformationRouting } from '../../kernel/information/types.js';
import type {
  DisclosurePlan,
  LearningCandidate,
  MemoryDelivery,
  MemoryFact,
  MemoryState,
} from '../../kernel/memory/types.js';
import type { PolicyRule } from '../../kernel/policy/index.js';
import type { ArtifactRef, Identity } from '../../kernel/shared/ports.js';
import type { WorkerPresetSnapshot } from '../../kernel/shared/worker-preset.js';
import type {
  Assignment,
  DecisionRequest,
  Followup,
  Task,
  TaskDependency,
  TaskInput,
  TaskStatus,
} from '../../kernel/tasks/types.js';
import type { ObservationFlow } from '../flows/observations.js';
import type { ExecutionInboxRecord } from '../flows/execution.js';
import type { WorkspaceReply } from '../flows/workspace-chat.js';
import type { WorkspaceSyncFlow } from '../flows/workspace-sync.js';
import type { WorkspaceFlow } from '../flows/workspaces.js';
import type { WorkerCatalogEntry } from '../worker-catalog.js';
import type { WorkerDispatchPreferences } from '../worker-dispatch-preferences.js';

export type SettingsSection =
  'account' | 'models' | 'memory' | 'workers' | 'devices' | 'workspaces' | 'contacts' | 'automation';
export type WorkerNode = ExecutionNode & { online?: boolean; workerCatalog?: WorkerCatalogEntry[] };
export type ProjectWorkspace = ReturnType<WorkspaceFlow['list']>[number] & {
  sync?: ReturnType<WorkspaceSyncFlow['view']>;
};

export interface Snapshot {
  identity: Identity;
  tasks: Task[];
  decisions: DecisionRequest[];
  clarifications: Clarification[];
  nodes: WorkerNode[];
  workerPresets: WorkerPresetSnapshot[];
  workerDispatchPreferences: WorkerDispatchPreferences;
  workspaces: ProjectWorkspace[];
  information: Information[];
  workspaceReplies: WorkspaceReply[];
  feedback: { notices: FeedbackNotice[] };
  routing: InformationRouting[];
  coordinator?: ReturnType<CoordinatorService['snapshot']>;
  agenda?: ReturnType<import('../flows/work-agenda.js').WorkAgendaFlow['view']>;
  agendaInbox?: ReturnType<import('../flows/work-agenda.js').WorkAgendaFlow['inbox']>;
  operations?: unknown[];
  events: ExecutionInboxRecord[];
  peers: Peer[];
  channels: Channel[];
  policies: PolicyRule[];
  watches: ReturnType<ObservationFlow['list']>;
  memory: {
    facts: MemoryFact[];
    candidates: LearningCandidate[];
    deliveries: MemoryDelivery[];
    disclosures: DisclosurePlan[];
    state?: MemoryState;
  };
  disclosures: DisclosurePlan[];
}

export interface DeliveredReply {
  assignmentId: string;
  replyId?: string;
  text: string;
  artifacts: ArtifactRef[];
  acceptedAt: string;
  completedAt?: string;
  deliveryState: string;
  ownerVisible?: boolean;
}

export function ownerAttention(snapshot?: Snapshot) {
  const ownerId = snapshot?.identity.ownerId;
  const decisions = snapshot?.decisions.filter(item => item.status === 'pending' && item.recipientId === ownerId) ?? [];
  const clarifications = snapshot?.clarifications.filter(item => item.state === 'pending' && item.requesterId === ownerId) ?? [];
  const taskIds = new Set(decisions.map(item => item.taskId));
  const threadIds = new Set<string>();
  const questionSources = new Set(clarifications.map(item => item.informationId));
  for (const info of snapshot?.information ?? []) {
    if (!questionSources.has(info.id)) continue;
    if (info.taskId) taskIds.add(info.taskId);
    else threadIds.add(info.threadId);
  }
  return { decisions, clarifications, taskIds, threadIds };
}

export interface TaskDetail {
  task: Task;
  inputs: TaskInput[];
  decisions: DecisionRequest[];
  deliveredResults?: DeliveredReply[];
  acceptedResults?: DeliveredReply[];
  assignments: Array<Assignment & { execution?: AssignmentExecution }>;
  dependencies: TaskDependency[];
  followups: Followup[];
  routing: InformationRouting[];
  workspaceReplies: WorkspaceReply[];
  workspaceBindings?: ReturnType<WorkspaceFlow['bindings']>;
  inputReceipts?: InputConsumptionReceipt[];
  work?: WorkerWorkRecord[];
  nativePermissionReviews?: unknown[];
  artifacts?: ArtifactRef[];
}

export const taskStatus: Record<TaskStatus, string> = {
  queued: '待派工',
  running: '进行中',
  idle: '空闲',
  waiting_input: '等你回复',
  waiting_decision: '待确认',
  waiting_external: '等待外部',
  waiting_device: '等待设备',
  needs_review: '待核对',
  completed: '已完成',
  transferred: '已转交',
  failed: '失败',
  cancel_requested: '正在停止',
  cancelled: '已停止',
  recoverable: '可恢复',
};

export const harnessNames: Record<string, string> = {
  pi: 'Pi',
  dsh: 'DSH',
  codex: 'Codex',
  claude: 'Claude Code',
  external: '外部协作',
};

export function taskTitle(task: Task): string {
  return task.title?.trim() || task.goal.split('\n')[0].trim() || '未命名任务';
}

const workbenchTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

export function shortTime(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : workbenchTime.format(date);
}
