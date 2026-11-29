import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { z } from 'zod';
import type { PiAgentProfile } from '../adapters/harness/pi-resources.js';
import type { HarnessProfileDescriptor } from '../kernel/execution/contracts.js';

const pathList = z.array(z.string().min(1)).optional();
const profileSchema = z
  .object({
    id: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    revision: z.string().min(1).max(120).optional(),
    workspaceDir: z.string().min(1).optional(),
    agentDir: z.string().min(1).optional(),
    skillPaths: pathList,
    extensionPaths: pathList,
    promptPaths: pathList,
    projectTrusted: z.boolean().optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
    mcp: z.boolean().optional(),
    managedWork: z
      .object({ jobs: z.boolean().optional(), subagents: z.boolean().optional() })
      .strict()
      .optional(),
    toolPolicies: z
      .array(
        z
          .object({
            pattern: z.string().min(1).max(200),
            effect: z.enum(['read', 'local', 'process', 'external', 'opaque']),
            recipientIds: z.array(z.string().min(1)).optional(),
            recipientArgument: z.string().min(1).optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

/** Deployment-local configuration only: never serialized in a AssignmentExecutionSpec or a node command. */
export async function loadPiAgentProfiles(options: {
  dataDir: string;
  file?: string;
  defaultId?: string;
  agentDir?: string;
  workspaceDir?: string;
  /** Deployment upgrade may explicitly preserve a previously implicit extension choice. */
  implicitManagedWork?: { jobs: boolean; subagents: boolean };
}): Promise<Record<string, PiAgentProfile>> {
  const id = options.defaultId ?? 'default';
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid Pi Agent profile ID');
  const base = options.file ? dirname(resolve(options.file)) : process.cwd();
  const configured = options.file
    ? z
        .object({ profiles: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), profileSchema) })
        .strict()
        .parse(JSON.parse(await readFile(options.file, 'utf8'))).profiles
    : { [id]: { managedWork: options.implicitManagedWork ?? { jobs: false, subagents: false } } };
  if (!configured[id]) throw new Error(`Default Pi Agent profile ${id} is not configured`);
  return Object.fromEntries(
    Object.entries(configured).map(([name, raw]) => {
      const config = profileSchema.parse(raw);
      if (config.id && config.id !== name) throw new Error('Pi Agent profile key and ID differ');
      const localPath = (value: string) => resolve(base, value);
      const profile = {
        ...config,
        managedWork: {
          jobs: config.managedWork?.jobs ?? false,
          subagents: config.managedWork?.subagents ?? false,
        },
        id: name,
        revision: config.revision ?? '1',
        agentDir: localPath(
          config.agentDir ??
            (name === id && options.agentDir
              ? options.agentDir
              : resolve(options.dataDir, name === id ? 'pi-agent' : `pi-agent-${name}`)),
        ),
        ...(config.workspaceDir || (name === id && options.workspaceDir)
          ? { workspaceDir: localPath(config.workspaceDir ?? options.workspaceDir!) }
          : {}),
        ...(config.skillPaths ? { skillPaths: config.skillPaths.map(localPath) } : {}),
        ...(config.extensionPaths ? { extensionPaths: config.extensionPaths.map(localPath) } : {}),
        ...(config.promptPaths ? { promptPaths: config.promptPaths.map(localPath) } : {}),
        projectTrusted: config.projectTrusted ?? true,
      } as PiAgentProfile;
      return [name, profile];
    }),
  );
}

export function piProfileDescriptors(profiles: Record<string, PiAgentProfile>) {
  return Object.entries(profiles).map(([id, profile]) => ({ id, revision: profile.revision ?? '1' }));
}

const dshProfileSchema = z
  .object({
    id: z
      .string()
      .regex(/^[A-Za-z0-9_-]+$/)
      .optional(),
    revision: z.string().min(1).max(120).optional(),
    workspaceDir: z.string().min(1).optional(),
    dshHome: z.string().min(1).optional(),
    permissionPreset: z.string().min(1).max(120).optional(),
    configDir: z.string().min(1).optional(),
    profile: z.string().min(1).max(200).optional(),
    patchPaths: pathList,
    skillPaths: pathList,
    pluginPaths: pathList,
    toolPolicies: profileSchema.shape.toolPolicies,
    initializeTimeoutMs: z.number().int().min(1).max(300_000).optional(),
  })
  .strict()
  .refine(
    (value) => !value.dshHome || !value.configDir || value.dshHome === value.configDir,
    'DSH dshHome and configDir must identify the same configuration directory',
  );
type DshProfileConfiguration = Omit<z.infer<typeof dshProfileSchema>, 'configDir'>;

/** Native DSH patches/plugins stay local; only their named descriptor may cross a node boundary. */
export async function loadDshAgentProfiles(options: {
  dataDir: string;
  file?: string;
  defaultId?: string;
  home?: string;
  workspaceDir?: string;
  nativeProfile?: string;
}): Promise<Record<string, DshProfileConfiguration & { id: string; revision: string; dshHome: string }>> {
  const id = options.defaultId ?? 'default';
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('Invalid DSH Agent profile ID');
  const base = options.file ? dirname(resolve(options.file)) : process.cwd();
  const configured = options.file
    ? z
        .object({ profiles: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/), dshProfileSchema) })
        .strict()
        .parse(JSON.parse(await readFile(options.file, 'utf8'))).profiles
    : { [id]: {} };
  const previousHome = resolve(options.dataDir, 'dsh-home');
  const deviceHome = resolve(process.env.DSH_HOME || resolve(homedir(), '.dsh'));
  // A native Session reference is bound to its original home. Existing installations keep that binding.
  const defaultHome = !options.file && !existsSync(previousHome) && existsSync(deviceHome) ? deviceHome : previousHome;
  if (!configured[id]) throw new Error(`Default DSH Agent profile ${id} is not configured`);
  return Object.fromEntries(
    Object.entries(configured).map(([name, raw]) => {
      const { configDir, ...config } = dshProfileSchema.parse(raw);
      if (config.id && config.id !== name) throw new Error('DSH Agent profile key and ID differ');
      const localPath = (value: string) => resolve(base, value);
      return [
        name,
        {
          ...config,
          id: name,
          revision: config.revision ?? '1',
          dshHome: localPath(
            config.dshHome ??
              configDir ??
              (name === id && options.home
                ? options.home
                : name === id ? defaultHome : resolve(options.dataDir, `dsh-home-${name}`)),
          ),
          profile: config.profile ?? options.nativeProfile ?? 'sdk',
          ...(config.workspaceDir || (name === id && options.workspaceDir)
            ? { workspaceDir: localPath(config.workspaceDir ?? options.workspaceDir!) }
            : {}),
          ...(config.patchPaths ? { patchPaths: config.patchPaths.map(localPath) } : {}),
          ...(config.skillPaths ? { skillPaths: config.skillPaths.map(localPath) } : {}),
          ...(config.pluginPaths ? { pluginPaths: config.pluginPaths.map(localPath) } : {}),
        },
      ];
    }),
  );
}

/** Advertise the identity of a fixed directory while keeping its path on the execution node. */
export function profileWorkspaceKey(directory: string): string {
  return canonicalProfileWorkspaceKey(resolve(directory));
}
/** The node has already resolved this absolute path on its own operating system. */
export function canonicalProfileWorkspaceKey(path: string): string {
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(path);
  return createHash('sha256').update(windows ? path.toLowerCase() : path).digest('hex');
}
export function profileWorkspaceId(nodeId: string, key: string): string {
  return 'profile-' + createHash('sha256').update(JSON.stringify([nodeId, key])).digest('hex');
}

/** The Harness namespace distinguishes identically named profiles on different runtimes. */
export function harnessProfileDescriptors(
  harness: string,
  profiles: Record<string, { revision?: string; workspaceDir?: string }>,
): HarnessProfileDescriptor[] {
  return Object.entries(profiles).map(([id, profile]) => ({
    harness,
    id,
    revision: profile.revision ?? '1',
    ...(profile.workspaceDir ? { workspaceKey: profileWorkspaceKey(profile.workspaceDir) } : {}),
  }));
}
export function dshProfileDescriptors(profiles: Record<string, { revision?: string }>) {
  return harnessProfileDescriptors('dsh', profiles);
}
