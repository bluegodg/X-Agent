import type {
  Clock,
  IdGenerator,
  Identity,
  Repository,
  UnitOfWork,
  AuthorizationScope,
} from '../shared/ports.js';
import type {
  DisclosurePlan,
  LearningCandidate,
  MemoryDelivery,
  MemoryFact,
  MemoryInvalidation,
  MemoryState,
  MemoryVersion,
  ProjectionGeneration,
  ProjectionOperation,
  RecallRequest,
} from './types.js';
import type { FeedbackSink } from '../shared/feedback.js';

export interface MemoryRepositories {
  facts: Repository<MemoryFact>;
  versions: Repository<MemoryVersion>;
  candidates: Repository<LearningCandidate>;
  deliveries: Repository<MemoryDelivery>;
  disclosures: Repository<DisclosurePlan>;
  generations: Repository<ProjectionGeneration>;
  projections: Repository<ProjectionOperation>;
  invalidations: Repository<MemoryInvalidation>;
  state: Repository<MemoryState>;
}
export interface CoreRecord {
  id: string;
  content: string;
}
/** add can be retried only when the adapter can prove the write was not applied. */
export class MemoryWriteNotApplied extends Error {}
/** The infrastructure adapter maps generation to a private, isolated Core namespace. */
export interface MemoryCorePort {
  health(): Promise<{ available: boolean; keywordIndex: boolean }>;
  add(generationId: string, sessionId: string, content: string): Promise<string[]>;
  query(generationId: string, sessionId: string): Promise<CoreRecord[]>;
  search(generationId: string, query: string): Promise<CoreRecord[]>;
  deleteSession(generationId: string, sessionId: string): Promise<void>;
}
export interface MemoryDependencies {
  repositories: MemoryRepositories;
  uow: UnitOfWork;
  identity: Identity;
  clock: Clock;
  ids: IdGenerator;
  hash(text: string): string;
  core?: MemoryCorePort;
  feedback?: FeedbackSink;
}
/** Supplied by the task/execution composition boundary, not by an external request body. */
export interface MemoryBindingPort {
  authorizeRecall(request: RecallRequest): AuthorizationScope;
  authorizeDisclosure(
    taskId: string,
    assignmentId: string | undefined,
    recipientIds: string[],
    purpose: string,
    ownerApprovedPlan?: boolean,
  ): AuthorizationScope & { policyAllowsDelivery?: boolean };
}
