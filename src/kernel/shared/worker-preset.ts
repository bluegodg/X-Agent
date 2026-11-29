export const nativeWorkerHarnesses = ['pi', 'dsh', 'codex', 'claude'] as const;
export type NativeWorkerHarness = (typeof nativeWorkerHarnesses)[number];

export const codexSandboxModes = ['read-only', 'workspace-write', 'danger-full-access'] as const;
export type CodexSandboxMode = (typeof codexSandboxModes)[number];
export const codexApprovalPolicies = ['untrusted', 'on-request', 'never'] as const;
export type CodexApprovalPolicy = (typeof codexApprovalPolicies)[number];

/** Owner-selected behavior copied into a task. Deployment grants are kept separately. */
export interface WorkerPresetSnapshot {
  id: string;
  revision: number;
  name: string;
  description?: string;
  harness: NativeWorkerHarness;
  agentProfileId: string;
  nodeId?: string;
  model?: string;
  effort?: string;
  codexSandbox?: CodexSandboxMode;
  codexApprovalPolicy?: CodexApprovalPolicy;
  style?: string;
  defaultForOwner?: boolean;
}
