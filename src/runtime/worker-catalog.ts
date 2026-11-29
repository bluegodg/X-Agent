import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { claudeEnvironment, resolveClaudeBinary } from '../adapters/harness/claude-binary.js';
import {
  codexApprovalPolicies,
  codexSandboxModes,
  nativeWorkerHarnesses,
  type NativeWorkerHarness,
  type WorkerPresetSnapshot,
} from '../kernel/shared/worker-preset.js';
import type { Repository, UnitOfWork } from '../kernel/shared/ports.js';
import { WorkspaceError } from '../kernel/workspaces/index.js';

export const workerHarnesses = nativeWorkerHarnesses;
export type WorkerHarnessName = NativeWorkerHarness;
const short = z.string().trim().min(1).max(500);
const modelEntry = z
  .object({
    id: short,
    label: short.optional(),
    efforts: z.array(short).max(16).optional(),
  })
  .strict();
export const workerCatalogEntrySchema = z
  .object({
    harness: z.enum(nativeWorkerHarnesses),
    enabled: z.boolean(),
    status: z.enum(['missing', 'installed', 'ready', 'unavailable']),
    source: z.enum(['configured', 'path', 'sdk']).optional(),
    version: z.string().min(1).max(100).optional(),
    checkedAt: z.string().datetime({ offset: true }),
    modelsAt: z.string().datetime({ offset: true }).optional(),
    models: z.array(modelEntry).max(1000),
    modelsStatus: z.enum(['available', 'unknown', 'stale']),
    diagnostic: z.string().max(500).optional(),
  })
  .strict();
export type WorkerCatalogEntry = z.infer<typeof workerCatalogEntrySchema>;
export interface DiscoveryOptions {
  enabled: readonly NativeWorkerHarness[];
  codexBinary?: string;
  codexHome?: string;
  claudeBinary?: string;
  configuredModel?: string;
  provider?: string;
  piAgentDir?: string;
  dataDir?: string;
}
type ProbeDetails = Pick<WorkerCatalogEntry, 'status' | 'models'> &
  Partial<Pick<WorkerCatalogEntry, 'source' | 'version' | 'diagnostic'>>;

async function packageVersion(name: string) {
  let directory = dirname(fileURLToPath(import.meta.resolve(name)));
  for (;;) {
    try {
      const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'));
      if (manifest.name === name) return String(manifest.version);
    } catch {
      /* The module entry can be nested below the package root. */
    }
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

async function probeClaude(options: DiscoveryOptions, enabled: boolean): Promise<ProbeDetails> {
  const binary = await resolveClaudeBinary(options.claudeBinary);
  if (!enabled) return { status: 'installed', source: binary.source, models: [] };
  const { query } = await import('@anthropic-ai/claude-agent-sdk');
  const cwd = await mkdtemp(join(tmpdir(), 'x-agent-claude-discovery-'));
  const env = claudeEnvironment();
  const abortController = new AbortController();
  const timer = setTimeout(() => abortController.abort(), 12_000);
  // Keep stdin open for control requests without starting a model turn.
  let release!: () => void;
  const closeInput = new Promise<void>((resolve) => {
    release = resolve;
  });
  async function* idleInput(): AsyncGenerator<never> {
    await closeInput;
  }
  let handle: ReturnType<typeof query> | undefined;
  try {
    // Device-owned model settings only. Assigned workspaces are opened by the driver on dispatch.
    handle = query({
      prompt: idleInput(),
      options: {
        pathToClaudeCodeExecutable: binary.path,
        cwd,
        env,
        abortController,
        persistSession: false,
        tools: [],
        settingSources: ['user'],
        settings: { disableAllHooks: true },
        mcpServers: {},
        strictMcpConfig: true,
      },
    });
    const init = await handle.initializationResult();
    const models = await handle.supportedModels();
    const version =
      init.claude_code_version ||
      (await promisify(execFile)(binary.path, ['--version'], {
        cwd,
        env,
        timeout: 5000,
        windowsHide: true,
        maxBuffer: 8000,
      })
        .then((result) => result.stdout.trim().split(/\r?\n/, 1)[0])
        .catch(() => undefined));
    return {
      status: 'ready',
      source: binary.source,
      version,
      models: models.map((model) => ({
        id: model.value,
        label: model.displayName,
        ...(model.supportsEffort !== false && model.supportedEffortLevels
          ? { efforts: model.supportedEffortLevels }
          : {}),
      })),
    };
  } finally {
    clearTimeout(timer);
    release();
    handle?.close();
    await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}
async function probeHarness(harness: NativeWorkerHarness, options: DiscoveryOptions): Promise<ProbeDetails> {
  const enabled = options.enabled.includes(harness);
  if (harness === 'claude') return probeClaude(options, enabled);
  if (harness === 'codex') {
    const sdk = await import('../adapters/harness/codex-app.js');
    const source = options.codexBinary ? 'configured' : 'path';
    if (!enabled) {
      await sdk.resolveCodexAppBinary(options.codexBinary);
      return { status: 'installed', source, models: [] };
    }
    const result = await sdk.discoverCodexAppServer({
      binary: options.codexBinary,
      codexHome: options.codexHome,
    });
    return {
      status: 'ready',
      source,
      version: result.version,
      models: result.models.map(({ id, label, efforts }) => ({ id, label, efforts })),
    };
  }
  if (harness === 'dsh') {
    const { HarnessClient } = await import('@deepseek-ai/dsh-sdk-client');
    // The constructor resolves and checks the native SDK launch without starting a Session.
    new HarnessClient();
    const { dshManagementPlugin } = await import('../adapters/harness/dsh-plugin.js');
    if (!dshManagementPlugin.length) throw new Error('DSH management plugin missing');
    const model = options.configuredModel ?? 'deepseek-v4-flash';
    const id = model === 'deepseek-flash' ? 'deepseek-v4-flash' : model;
    return {
      status: 'installed',
      source: 'sdk',
      version: await packageVersion('@deepseek-ai/dsh-sdk-client'),
      models: enabled && id ? [{ id }] : [],
      diagnostic: '已检查 SDK、原生启动入口与管理插件；会话握手在派工时进行。',
    };
  }
  const pi = await import('@earendil-works/pi-coding-agent');
  if (typeof pi.createAgentSession !== 'function') throw new Error('Pi SDK entry missing');
  const version = await packageVersion('@earendil-works/pi-coding-agent');
  if (!enabled) return { status: 'installed', source: 'sdk', version, models: [] };
  const [{ piModelFiles }, { getSupportedThinkingLevels }] = await Promise.all([
    import('../adapters/harness/pi-resources.js'),
    import('@earendil-works/pi-ai/models'),
  ]);
  const agentDir = options.piAgentDir ?? pi.getAgentDir();
  const { deviceDir, authPath, modelsPath } = piModelFiles(agentDir, options.dataDir);
  const settings = pi.SettingsManager.create(process.cwd(), agentDir);
  const defaults = deviceDir !== agentDir && !settings.getDefaultProvider() && !settings.getDefaultModel()
    ? pi.SettingsManager.create(process.cwd(), deviceDir) : settings;
  const provider = options.provider ?? defaults.getDefaultProvider();
  const catalog = await pi.ModelRuntime.create({ authPath, modelsPath, allowModelNetwork: false });
  const visible = provider ? catalog.getModels(provider) : catalog.getAvailableSnapshot();
  const seen = new Set<string>();
  const models: WorkerCatalogEntry['models'] = [];
  for (const model of visible) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    models.push({ id: model.id, label: model.name, efforts: getSupportedThinkingLevels(model) });
  }
  const configured = options.configuredModel ?? defaults.getDefaultModel();
  if (configured && !seen.has(configured)) models.push({ id: configured });
  return {
    status: 'installed',
    source: 'sdk',
    version,
    models,
    diagnostic: '模型目录来自这台设备的 Pi 配置和凭据。',
  };
}

export class WorkerDiscovery {
  private entries: WorkerCatalogEntry[] = [];
  private pending?: Promise<WorkerCatalogEntry[]>;
  constructor(
    private readonly options: DiscoveryOptions,
    private readonly probe = probeHarness,
  ) {}
  snapshot(): WorkerCatalogEntry[] {
    return structuredClone(this.entries);
  }
  refresh(): Promise<WorkerCatalogEntry[]> {
    this.pending ??= this.check().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async check(): Promise<WorkerCatalogEntry[]> {
    this.entries = await Promise.all(
      workerHarnesses.map(async (harness): Promise<WorkerCatalogEntry> => {
        const checkedAt = new Date().toISOString();
        const base = { harness, enabled: this.options.enabled.includes(harness), checkedAt };
        const prior = this.entries.find((entry) => entry.harness === harness);
        try {
          const details = await this.probe(harness, this.options);
          const models = details.models.filter((model) => model.id && model.id.length <= 500).slice(0, 1000);
          if (!models.length && prior?.models.length && base.enabled)
            return { ...prior, ...base, ...details, models: prior.models, modelsStatus: 'stale' };
          return {
            ...base,
            ...details,
            models,
            modelsStatus: models.length ? 'available' : 'unknown',
            ...(models.length ? { modelsAt: checkedAt } : {}),
          };
        } catch (error) {
          const missing = ['ENOENT', 'MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND'].includes(
            (error as NodeJS.ErrnoException).code ?? '',
          );
          const stale = !missing && prior?.models.length;
          // A failed CLI can include local filesystem paths, credentials, or provider payloads in its error.
          return {
            ...base,
            status: missing ? 'missing' : 'unavailable',
            models: stale ? prior.models : [],
            modelsStatus: stale ? 'stale' : 'unknown',
            ...(stale ? { modelsAt: prior.modelsAt, version: prior.version, source: prior.source } : {}),
            diagnostic: missing
              ? '未找到执行程序，或其运行依赖未安装。'
              : '探测未完成，请检查节点配置与 CLI 版本后刷新。',
          };
        }
      }),
    );
    return this.snapshot();
  }
}

export const workerPresetFields = z
  .object({
    id: short.optional(),
    expectedRevision: z.number().int().positive().optional(),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(1000).optional(),
    harness: z.enum(nativeWorkerHarnesses),
    agentProfileId: short,
    nodeId: short.optional(),
    model: short.optional(),
    effort: z.string().trim().min(1).max(40).optional(),
    codexSandbox: z.enum(codexSandboxModes).optional(),
    codexApprovalPolicy: z.enum(codexApprovalPolicies).optional(),
    style: z.string().trim().max(6000).optional(),
    defaultForOwner: z.boolean().optional(),
  })
  .strict();
export const workerPresetInputSchema = workerPresetFields
  .refine((preset) => preset.harness === 'codex' || (!preset.codexSandbox && !preset.codexApprovalPolicy), {
    path: ['harness'],
    message: '只有 Codex 预设可以指定 Codex 沙箱或审批策略。',
  })
  .refine((preset) => !preset.effort || !!preset.model, {
    path: ['model'],
    message: 'Select the model whose effort is to be configured',
  });
export type WorkerPresetInput = z.infer<typeof workerPresetInputSchema>;
interface CatalogNode {
  id: string;
  roles?: readonly string[];
  harnesses: readonly string[];
  agentProfiles?: ReadonlyArray<{ harness?: string; id: string; revision?: string }>;
  workerCatalog?: readonly WorkerCatalogEntry[];
}
export function workerPresetFitsNode(
  preset: Pick<WorkerPresetSnapshot, 'harness' | 'nodeId' | 'agentProfileId' | 'model' | 'effort'>,
  node: CatalogNode,
  profileRevision?: string,
): boolean {
  if ((preset.nodeId && preset.nodeId !== node.id) || (node.roles && !node.roles.includes('harness')))
    return false;
  if (
    !node.harnesses.includes(preset.harness) ||
    !node.agentProfiles?.some(
      (profile) =>
        (profile.harness ?? 'pi') === preset.harness &&
        profile.id === preset.agentProfileId &&
        (!profileRevision || profile.revision === profileRevision),
    )
  )
    return false;
  const catalog = node.workerCatalog?.find((entry) => entry.harness === preset.harness);
  if (catalog && (!catalog.enabled || catalog.status === 'missing' || catalog.status === 'unavailable'))
    return false;
  if (!preset.model) return !preset.effort;
  const model =
    catalog?.modelsStatus === 'available' && catalog.models.find((entry) => entry.id === preset.model);
  return !!model && (!preset.effort || !!model.efforts?.includes(preset.effort));
}
export class WorkerPresetService {
  constructor(
    private readonly repository: Repository<WorkerPresetSnapshot>,
    private readonly transaction: UnitOfWork,
  ) {}
  list(): WorkerPresetSnapshot[] {
    return this.repository.list();
  }
  defaultForOwner(workspace?: { node?: CatalogNode; profileRevision?: string }): WorkerPresetSnapshot | undefined {
    const preset = this.list().find((item) => item.defaultForOwner);
    if (!preset || !workspace) return preset;
    // The workspace determines placement. Keep the saved default intact and validate its execution settings there.
    const { nodeId: _defaultNode, ...portable } = preset;
    const node = workspace.node;
    if (!node || !workerPresetFitsNode(portable, node, workspace.profileRevision))
      throw new WorkspaceError('CONFLICT', '工作区所在设备无法使用主人默认的 Worker 配置，请为此工作区明确选择兼容的预设。');
    return portable;
  }
  get(id: string): WorkerPresetSnapshot {
    const preset = this.repository.get(id);
    if (!preset) throw Object.assign(new Error('找不到所选 Worker 预设'), { statusCode: 404 });
    return preset;
  }
  resolve(id: string, nodes: readonly CatalogNode[]): WorkerPresetSnapshot {
    const preset = this.get(id);
    this.match(preset, nodes);
    return preset;
  }
  private match(preset: WorkerPresetInput, nodes: readonly CatalogNode[]) {
    if (!nodes.some((node) => workerPresetFitsNode(preset, node))) {
      throw Object.assign(
        new Error('没有已公布该运行配置、模型与思考力度组合的执行节点；请刷新设备目录或调整预设。'),
        { statusCode: 409 },
      );
    }
  }
  save(raw: WorkerPresetInput, nodes: readonly CatalogNode[]): WorkerPresetSnapshot {
    const { id = randomUUID(), expectedRevision, ...fields } = workerPresetInputSchema.parse(raw);
    return this.transaction.run(() => {
      const existing = this.repository.get(id);
      if (existing?.revision !== expectedRevision)
        throw Object.assign(new Error('预设版本已变更，请重新载入。'), { statusCode: 409 });
      this.match(fields, nodes);
      if (fields.defaultForOwner) {
        for (const old of this.list().filter((preset) => preset.id !== id && preset.defaultForOwner))
          this.repository.save({ ...old, defaultForOwner: false, revision: old.revision + 1 });
      }
      const preset = { id, ...fields, revision: (existing?.revision ?? 0) + 1 };
      this.repository.save(preset);
      return preset;
    });
  }
}
