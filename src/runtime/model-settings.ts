import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { builtinProviders, getBuiltinModels, getBuiltinProviders } from '@earendil-works/pi-ai/providers/all';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import { z } from 'zod';
import { writePrivateFile } from './private-file.js';

export const workerModelTarget = z.strictObject({
  nodeId: z.string().min(1).max(240),
  harness: z.enum(['pi', 'dsh']),
});
export type WorkerModelTarget = z.infer<typeof workerModelTarget>;
const selection = z.strictObject({ provider: z.string().min(1).max(128), model: z.string().min(1).max(500) });
export type ModelSelection = z.infer<typeof selection>;
const key = z.string().trim().min(1).max(8192).regex(/^\S+$/);
const connection = selection.extend({ apiKey: key.optional() });
export const modelSettingsUpdate = z.strictObject({
  selection: selection.nullable(),
  apiKey: key.optional(),
  clearKey: z.literal(true).optional(),
});
export type ModelSettingsUpdate = z.infer<typeof modelSettingsUpdate>;
const storedSettings = z.strictObject({
  router: connection.optional(),
  workers: z.array(workerModelTarget.extend({ connection })),
});

// Regional/cloud-account providers keep their native setup. This form lists API-key providers.
const providers = new Map(
  builtinProviders()
    .filter(
      (p) =>
        p.auth?.apiKey?.login &&
        ![
          'amazon-bedrock',
          'azure',
          'google-vertex',
          'cloudflare-ai-gateway',
          'cloudflare-workers-ai',
          'github-copilot',
        ].includes(p.id),
    )
    .map((p) => [p.id, p.name]),
);
const models = getBuiltinProviders()
  .filter((id) => providers.has(id))
  .map((id) => ({
    id,
    name: providers.get(id)!,
    models: getBuiltinModels(id).map((model) => ({
      id: model.id,
      name: model.name,
      efforts: getSupportedThinkingLevels(model),
    })),
  }))
  .filter((p) => p.models.length);
const publicSelection = ({ provider, model, apiKey }: z.infer<typeof connection>) => ({
  provider,
  model,
  savedKey: !!apiKey,
});

/** Secrets belong to exactly one Router or one (device, Harness). Task records never carry them. */
export class HostModelSettings {
  private readonly file: string;
  private state: z.infer<typeof storedSettings>;
  private nativeAuth?: Promise<ModelRuntime>;

  constructor(
    private readonly defaults: ModelSelection,
    private readonly dataDir: string,
  ) {
    this.file = join(dataDir, 'owner-access', 'model-settings.json');
    try {
      this.state = storedSettings.parse(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('无法读取已保存的模型设置。');
      this.state = { workers: [] };
    }
  }

  router(): z.infer<typeof connection> {
    return { ...(this.state.router ?? this.defaults) };
  }
  worker({ nodeId, harness }: WorkerModelTarget) {
    const saved = this.state.workers.find((item) => item.nodeId === nodeId && item.harness === harness);
    return saved ? { ...saved.connection } : undefined;
  }
  selection(target?: WorkerModelTarget) {
    const connection = target ? this.worker(target) : this.router();
    return connection && publicSelection(connection);
  }
  workerCatalog(target: WorkerModelTarget) {
    const selected = this.worker(target);
    return (
      selected &&
      models
        .find((p) => p.id === selected.provider)
        ?.models.map((m) => ({
          id: m.id,
          label: m.name,
          ...(target.harness === 'pi' && { efforts: m.efforts }),
        }))
    );
  }
  private auth() {
    this.nativeAuth ??= ModelRuntime.create({
      authPath: join(this.dataDir, 'coordinator-native', 'pi-runtime', 'auth.json'),
      modelsPath: null,
      allowModelNetwork: false,
    }).catch((error) => {
      this.nativeAuth = undefined;
      throw error;
    });
    return this.nativeAuth;
  }
  async needsSetup() {
    const selected = this.router();
    return !selected.apiKey && !(await this.auth()).hasConfiguredAuth(selected.provider);
  }
  async view() {
    const native = await this.auth();
    return {
      router: publicSelection(this.router()),
      workers: this.state.workers.map(({ nodeId, harness, connection }) => ({
        nodeId,
        harness,
        ...publicSelection(connection),
      })),
      providers: models.map((p) => ({
        id: p.id,
        name: p.name,
        routerNativeAuth: native.hasConfiguredAuth(p.id),
        models: p.models.map(({ id, name }) => ({ id, name })),
      })),
    };
  }
  save(update: ModelSettingsUpdate, target?: WorkerModelTarget) {
    const next = structuredClone(this.state);
    const prior = target ? this.worker(target) : this.state.router;
    const selected = update.selection;
    if ((!selected && (!target || update.apiKey || update.clearKey)) || (update.apiKey && update.clearKey))
      throw Object.assign(new Error('请检查模型和密钥的选项。'), { statusCode: 400 });
    if (
      selected &&
      !models.find((p) => p.id === selected.provider)?.models.some((m) => m.id === selected.model)
    )
      throw Object.assign(new Error('请选择该提供方目录中的模型。'), { statusCode: 400 });
    const retained = !update.clearKey && prior?.provider === selected?.provider ? prior?.apiKey : undefined;
    const apiKey = update.apiKey ?? retained;
    const value = selected && { ...selected, ...(apiKey && { apiKey }) };
    if (target) {
      next.workers = next.workers.filter((w) => w.nodeId !== target.nodeId || w.harness !== target.harness);
      if (value) next.workers.push({ ...target, connection: value });
    } else if (value) next.router = value;
    writePrivateFile(this.file, JSON.stringify(next), 'replace');
    this.state = next;
  }
}
export type HostModelsView = Awaited<ReturnType<HostModelSettings['view']>>;
