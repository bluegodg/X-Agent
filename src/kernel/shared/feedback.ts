/** Public explanations of actual runtime facts. Raw exceptions and secrets stay in internal traces. */
export interface FeedbackSignal {
  key: string;
  source: string;
  code: string;
  state: 'waiting' | 'retrying' | 'failed' | 'degraded' | 'resolved' | 'info';
  severity: 'info' | 'warning' | 'error';
  message: string;
  impact: string;
  next: string;
  requiresAction?: boolean;
  taskId?: string;
  informationId?: string;
  operationId?: string;
  assignmentId?: string;
  nodeId?: string;
  /** Trusted COM peer binding, never a recipient requested by an LLM or untrusted text. */
  peerId?: string;
  audience?: 'owner' | 'requester' | 'both';
}

/** Modules own the facts and publish synchronously within their business transaction when possible. */
export interface FeedbackSink {
  current?(key: string): FeedbackSignal['state'] | undefined;
  report(signal: FeedbackSignal): void;
  resolve(key: string, message?: string): void;
}
