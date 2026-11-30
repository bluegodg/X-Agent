import type { Clock, Entity, IdGenerator, Principal, Repository, UnitOfWork } from '../shared/ports.js';
import type { AgendaTrigger } from './agenda.js';

export interface CoordinatorTool {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  execute(input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
}
export type CoordinatorModelOperation = 'routing' | 'delivery' | 'review' | 'native_permission' | 'group_conversation' | 'reply_review';
export interface CoordinatorDriver {
  run(input: {
    sessionId: string;
    turnId: string;
    operation: CoordinatorModelOperation;
    sessionRef?: string;
    systemPrompt: string;
    prompt: unknown;
    tools: CoordinatorTool[];
    onSession(ref: string): void | Promise<void>;
    beforeModelRequest?(): Promise<void>;
  }): Promise<{ text: string; sessionRef: string; usage?: unknown }>;
  close(): Promise<void>;
}
export interface CoordinatorSession extends Entity {
  scopeKey: string;
  generation: number;
  fingerprint: string;
  nativeRef?: string;
  state: 'idle' | 'thinking' | 'failed';
  activeTurnId?: string;
  lastTurnId?: string;
  history: Array<{ generation: number; nativeRef?: string; reason: string; retiredAt: string }>;
  createdAt: string;
  updatedAt: string;
}
export interface CoordinatorTurn extends Entity {
  access?: { contextId: string; principal: Principal; audienceIds: string[] };
  key: string;
  sessionId: string;
  generation: number;
  kind: 'routing' | 'review' | 'group_conversation' | 'reply_review';
  state: 'queued' | 'running' | 'completed' | 'failed';
  nativeRef?: string;
  text?: string;
  error?: string;
  createdAt: string;
  completedAt?: string;
}
export interface CoordinatorEvent extends Entity {
  goalId?: string;
  agendaTriggers?: AgendaTrigger[];
  summary?: string;
  eventKey: string;
  sequence: number;
  kind: string;
  taskId?: string;
  reportId?: string;
  feedbackId?: string;
  state: 'pending' | 'running' | 'completed' | 'failed';
  attempts: number;
  dueAt: string;
  createdAt: string;
  completedAt?: string;
  turnId?: string;
  error?: string;
}
export type CoordinationAction =
  | { kind: 'notice_owner'; taskId: string; text: string; reason: string }
  | { kind: 'add_input'; taskId: string; text: string; reason: string }
  | {
      kind: 'schedule_followup';
      taskId: string;
      text: string;
      dueAt: string;
      decisionId?: string;
      reason: string;
    }
  | { kind: 'request_decision'; taskId: string; question: string; reason: string };
export interface CoordinationProposal {
  summary: string;
  actions: CoordinationAction[];
  agendaActions?: import('./agenda.js').AgendaChoice[];
  ideas?: import('./agenda.js').AgendaIdea[];
}
export interface CoordinatorActionRecord extends Entity {
  actionKey: string;
  eventId: string;
  kind: CoordinationAction['kind'];
  taskId: string;
  status: 'applied' | 'rejected';
  reason: string;
  result?: unknown;
  createdAt: string;
}
export interface CoordinatorOptions {
  /** Returned current memory is presented in this turn's actual prompt, not merely recorded as reused. */
  prepareContext?(session: CoordinatorSession, turn: CoordinatorTurn): Promise<readonly unknown[] | void>;
  sessions: Repository<CoordinatorSession>;
  turns: Repository<CoordinatorTurn>;
  events: Repository<CoordinatorEvent>;
  actions: Repository<CoordinatorActionRecord>;
  uow: UnitOfWork;
  clock: Clock;
  ids: IdGenerator;
  driver?: CoordinatorDriver;
}
