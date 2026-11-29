export type TaskStatus =
  | 'queued'
  | 'running'
  | 'waiting_input'
  | 'waiting_device'
  | 'waiting_external'
  | 'needs_review'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'recoverable';
export interface Task {
  id: string;
  threadId: string;
  ownerId: string;
  requesterId: string;
  workerId: string;
  goal: string;
  status: TaskStatus;
  harness: string;
  createdAt: string;
  updatedAt: string;
  assignmentId?: string;
  runId?: string;
  sessionRef?: string;
  deviceId?: string;
  result?: string;
  error?: string;
  acceptedAt?: string;
  pendingStop?: boolean;
  external?: { peerId: string; collaborationId: string };
  publicReply?: boolean;
  allowExternalDelegation?: boolean;
  origin?: { peerId: string; collaborationId: string; channelId?: string; location?: unknown };
}
export interface TaskInput {
  id: string;
  taskId: string;
  text: string;
  sourceId: string;
  at: string;
  deliveredRunId?: string;
  delivery?: string;
}
export interface Run {
  id: string;
  taskId: string;
  assignmentId: string;
  status: string;
  sessionRef?: string;
  startedAt: string;
  endedAt?: string;
  report?: unknown;
}
export interface DomainEvent {
  id: string;
  at: string;
  type: string;
  taskId?: string;
  runId?: string;
  data: unknown;
}
export interface OutboxOperation {
  id: string;
  type: string;
  taskId?: string;
  payload: unknown;
  status: 'pending' | 'done' | 'uncertain' | 'failed';
  createdAt: string;
  error?: string;
}
export interface Artifact {
  id: string;
  taskId: string;
  runId: string;
  path: string;
  bytes: number;
  at: string;
}
export interface Collaboration {
  id: string;
  taskId: string;
  peerId: string;
  goal: string;
  required: boolean;
  status: 'sent' | 'accepted' | 'rejected' | 'completed' | 'cancel_requested';
  result?: string;
  createdAt: string;
  updatedAt: string;
}
export interface WatchRule {
  id: string;
  path: string;
  instruction: string;
  enabled: boolean;
  known: Record<string, string>;
}
