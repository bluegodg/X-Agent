/** Domain ports. Implementations belong outside the kernel. */
export interface Entity {
  id: string;
  revision?: number;
}
export interface Repository<T extends Entity> {
  get(id: string): T | undefined;
  list(): T[];
  save(value: T): void;
  delete(id: string): void;
}
export interface UnitOfWork {
  run<T>(work: () => T): T;
}
export interface Clock {
  now(): string;
}
export interface IdGenerator {
  next(): string;
}
export interface Identity {
  agentId: string;
  ownerId: string;
}
export interface Principal {
  id: string;
  kind: 'owner' | 'human' | 'agent' | 'node';
  verified: boolean;
}
export interface SourceRef {
  id: string;
  actorId: string;
  occurredAt: string;
  kind: string;
}
export interface EvidenceRef {
  id: string;
  kind: 'source' | 'artifact' | 'memory' | 'report';
  version?: number;
  sourceId?: string;
}
export interface ArtifactRef {
  id: string;
  taskId: string;
  assignmentId: string;
  name: string;
  contentHash: string;
  mediaType: string;
  bytes: number;
  location: string;
}
export interface AuthorizationScope {
  id: string;
  revision: number;
  actorId: string;
  readScopes: string[];
  writeScopes: string[];
  allowedPeers: string[];
  allowedAudience: string[];
  allowMemory: boolean;
  allowExternal: boolean;
  allowRetention: boolean;
  allowedNodes: string[];
  /** Owner-configured native Agent execution; this is not an OS filesystem sandbox. */
  nativeAgent?: { harness?: string; profileId: string; revision?: string; trust: 'trusted-native' };
}
export type { InputDeliveryIntent, InputDeliveryFact } from './input-delivery.js';
