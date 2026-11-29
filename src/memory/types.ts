export interface MemoryPersistence {
  list<T>(collection: string): T[];
  get<T>(collection: string, id: string): T | undefined;
  set(collection: string, id: string, value: unknown): void;
  transaction<T>(fn: () => T): T;
}

export interface MemoryFact {
  id: string;
  key: string;
  text: string;
  version: number;
  sourceRef: string;
  subjectId: string;
  evidenceProviderId: string;
  evidenceKind: 'owner-confirmed' | 'peer-self-report' | 'accepted-task';
  scopeId: string;
  allowedRecipients: string[];
  active: boolean;
  occurredAt: string;
  updatedAt: string;
}

export interface MemoryItem {
  id: string;
  key: string;
  text: string;
  version: number;
  sourceRef: string;
}

export interface MemoryRequest {
  requesterId: string;
  taskId?: string;
  runId?: string;
  recipientId: string;
  recipientKind?: 'internal' | 'external';
  purpose: string;
  query: string;
  limit?: number;
  authorization: { allowMemory: boolean; allowedRecipients: string[] };
}

export type MemoryDeliveryStatus =
  'prepared' | 'denied' | 'delivered' | 'unconfirmed' | 'injected' | 'reused' | 'failed';

export interface MemoryUsage {
  id: string;
  requesterId: string;
  taskId?: string;
  runId?: string;
  recipientId: string;
  recipientKind: 'internal' | 'external';
  purpose: string;
  query: string;
  authorized: boolean;
  status: MemoryDeliveryStatus;
  refs: Array<Pick<MemoryItem, 'id' | 'key' | 'version' | 'sourceRef'>>;
  degraded: boolean;
  createdAt: string;
  updatedAt: string;
  evidence: Array<{ status: MemoryDeliveryStatus; at: string }>;
}

export interface MemoryDelivery {
  deliveryId: string;
  items: MemoryItem[];
  status: 'prepared' | 'denied';
  degraded: boolean;
}

export interface MemoryProjection {
  id: string;
  factId: string;
  factVersion: number;
  sessionId: string;
  action: 'upsert' | 'cleanup';
  status: 'pending' | 'accepted' | 'uncertain' | 'l0_confirmed' | 'obsolete' | 'cleaned';
  content?: string;
  acceptedIds: string[];
  attempts: number;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
}

export interface MemoryInvalidation {
  id: string;
  factId: string;
  invalidatedVersion: number;
  affectedRunIds: string[];
  createdAt: string;
}
