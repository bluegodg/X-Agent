import type { NativeToolPolicy } from './types.js';

/** Deployment-local DSH launch settings. Never serialized as task authority. */
export interface DshAgentProfile {
  id?: string;
  revision?: string;
  workspaceDir?: string;
  dshHome?: string;
  profile?: string;
  patchPaths?: string[];
  skillPaths?: string[];
  pluginPaths?: string[];
  toolPolicies?: NativeToolPolicy[];
  initializeTimeoutMs?: number;
  permissionPreset?: string;
}
