import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  createCodemodeExtension,
  createExtensionRuntime,
  createToolSearchExtension,
  DefaultResourceLoader,
  getAgentDir,
  SettingsManager,
  type ExtensionFactory,
  type InlineExtension,
  type ResourceLoader,
} from '@earendil-works/pi-coding-agent';
import { piMcpExtension } from './pi-mcp-compat.js';
import type { WorkerMcpEndpoint } from './worker-mcp.js';

export type PiSettingsOverrides = Parameters<SettingsManager['applyOverrides']>[0];

/** Managed default profiles can use the device's Pi account without relocating Session files. */
export function piModelFiles(agentDir: string, dataDir?: string) {
  const deviceDir = dataDir && resolve(agentDir) === resolve(dataDir, 'pi-agent') ? getAgentDir() : agentDir;
  const file = (name: string) => existsSync(join(agentDir, name)) ? join(agentDir, name) : join(deviceDir, name);
  return { deviceDir, authPath: file('auth.json'), modelsPath: file('models.json') };
}

export interface PiToolPolicy {
  pattern: string;
  effect: 'read' | 'local' | 'process' | 'external' | 'opaque';
  recipientIds?: string[];
  recipientArgument?: string;
}

/** Local Pi configuration. It is not part of portable Task/Assignment messages. */
export interface PiAgentProfile {
  id?: string;
  revision?: string;
  workspaceDir?: string;
  agentDir?: string;
  skillPaths?: string[];
  extensionPaths?: string[];
  promptPaths?: string[];
  projectTrusted?: boolean;
  settings?: PiSettingsOverrides;
  mcp?: boolean;
  /** Local capability configuration; native jobs/subagents remain adapter-managed. */
  managedWork?: { jobs?: boolean; subagents?: boolean };
  toolPolicies?: PiToolPolicy[];
}

export interface PiResourceManifest {
  cwd: string;
  agentDir: string;
  skills: Array<{ name: string; filePath: string; baseDir: string }>;
  contextFiles: string[];
  extensions: string[];
  prompts: string[];
  diagnostics: Array<{ type: string; message: string; path?: string }>;
}

export function isolatedResources(systemPrompt: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

/** The standard Pi resource loader and settings, with only X-Agent lifecycle constraints appended. */
export async function createPiAgentResources(options: {
  dataDir: string;
  cwd: string;
  profile?: PiAgentProfile;
  appendSystemPrompt?: string;
  managementExtension?: ExtensionFactory;
  managedWorkExtension?: ExtensionFactory;
  workerMcp?: WorkerMcpEndpoint;
}): Promise<{ loader: DefaultResourceLoader; settings: SettingsManager; manifest: PiResourceManifest }> {
  const profile = options.profile ?? {};
  const agentDir = resolve(profile.agentDir ?? join(options.dataDir, 'pi-agent'));
  await mkdir(agentDir, { recursive: true });
  const settings = SettingsManager.create(options.cwd, agentDir, {
    projectTrusted: profile.projectTrusted ?? true,
  });
  const applyRuntimeOverrides = () => {
    if (profile.settings) settings.applyOverrides(profile.settings);
    // Every actual request passes the Host freshness boundary, including SDK retries.
    settings.applyOverrides({ transport: 'sse', cacheWarming: 'off' });
  };
  const reloadSettings = settings.reload.bind(settings);
  settings.reload = async () => {
    await reloadSettings();
    applyRuntimeOverrides();
  };
  applyRuntimeOverrides();
  const extensionFactories: InlineExtension[] = [
    { name: 'codemode', builtin: true, replaceable: true, factory: createCodemodeExtension() },
    { name: 'tool_search', builtin: true, replaceable: true, factory: createToolSearchExtension() },
    ...(options.managedWorkExtension
      ? [{ name: 'pi-managed-work', factory: options.managedWorkExtension }]
      : []),
    ...(profile.mcp === false && !options.workerMcp
      ? []
      : [
          {
            name: 'mcp',
            builtin: profile.mcp !== false,
            hidden: true,
            replaceable: !options.workerMcp,
            factory: await piMcpExtension(agentDir, profile.mcp !== false, options.workerMcp),
          },
        ]),
    ...(options.managementExtension
      ? [{ name: 'x-agent-management', hidden: true, factory: options.managementExtension }]
      : []),
  ];
  const loader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir,
    settingsManager: settings,
    additionalSkillPaths: profile.skillPaths,
    additionalExtensionPaths: profile.extensionPaths,
    additionalPromptTemplatePaths: profile.promptPaths,
    extensionFactories,
    appendSystemPromptOverride: (base) =>
      options.appendSystemPrompt ? [...base, options.appendSystemPrompt] : base,
  });
  await loader.reload();
  const extensions = loader.getExtensions();
  if (
    options.workerMcp &&
    !extensions.extensions.some(
      (extension) => extension.path === 'builtin:mcp' || extension.path === '<inline:mcp>',
    )
  ) {
    throw new Error(
      'Pi cannot connect X-Agent Worker tools: enable builtin:mcp, or set profile.mcp=false to load only the Worker MCP server.',
    );
  }
  const skills = loader.getSkills();
  const prompts = loader.getPrompts();
  const manifest: PiResourceManifest = {
    cwd: options.cwd,
    agentDir,
    skills: skills.skills.map(({ name, filePath, baseDir }) => ({ name, filePath, baseDir })),
    contextFiles: loader.getAgentsFiles().agentsFiles.map((entry) => entry.path),
    extensions: extensions.extensions.map((entry) => entry.path),
    prompts: prompts.prompts.map((entry) => entry.name),
    diagnostics: [
      ...skills.diagnostics,
      ...prompts.diagnostics,
      ...extensions.errors.map((entry) => ({ type: 'error', message: entry.error, path: entry.path })),
    ],
  };
  return { loader, settings, manifest };
}
