import { z } from 'zod';
import type { ExecutionNode } from '../kernel/execution/contracts.js';
import type { OwnerAgentManagement } from '../kernel/decision/index.js';
import type { Repository, UnitOfWork } from '../kernel/shared/ports.js';
import { nativeWorkerHarnesses, type WorkerPresetSnapshot } from '../kernel/shared/worker-preset.js';
import type { HostModelSettings, ModelSelection, WorkerModelTarget } from './model-settings.js';
import {
  workerPresetFields,
  workerPresetInputSchema,
  type WorkerPresetInput,
  type WorkerCatalogEntry,
} from './worker-catalog.js';
import type { WorkerDispatchPreferences } from './worker-dispatch-preferences.js';

const id = z.string().trim().min(1).max(500);
const harness = z.enum(nativeWorkerHarnesses);
export const inspectAgentsSchema = z.strictObject({
  resource: z
    .enum(['devices', 'catalog', 'presets', 'dispatch_preferences', 'router_model', 'device_model'])
    .describe(
      'devices 概览；catalog 返回设备已探测的 Agent、版本、时间和模型名；router_model 和 device_model 查看模型设置',
    ),
  nodeId: id.optional(),
  harness: harness.optional().describe('只查看某一类 Agent 时填写，如 pi'),
  presetId: id.optional(),
  provider: id.optional().describe('在 router_model 或 device_model 中列出某个提供方的可选模型'),
});
const fields = workerPresetFields.shape;
const presetPatch = workerPresetFields.omit({ id: true, expectedRevision: true }).partial().extend({
  nodeId: fields.nodeId.nullable(),
  model: fields.model.nullable(),
  effort: fields.effort.nullable(),
  style: fields.style.nullable(),
  description: fields.description.nullable(),
  codexSandbox: fields.codexSandbox.nullable(),
  codexApprovalPolicy: fields.codexApprovalPolicy.nullable(),
});
const preferencePatch = z.strictObject({
  nodeId: id.nullable().optional(),
  ordinaryHarness: harness.optional(),
  complexHarness: harness.optional(),
});
export const manageAgentsSchema = z.strictObject({
  action: z.enum([
    'refresh_catalog',
    'create_preset',
    'update_preset',
    'set_dispatch_preferences',
    'set_router_model',
    'set_device_model',
  ]),
  nodeId: id.optional().describe('刷新目录或设置设备模型时填写执行机编号'),
  harness: z.enum(['pi', 'dsh']).optional().describe('设置设备模型时填写'),
  provider: id.optional(),
  model: id.optional(),
  useNative: z.literal(true).optional().describe('设备恢复沿用 Agent 自身配置时填写，省略 provider 和 model'),
  presetId: id.optional().describe('编辑已有预设的编号'),
  preset: presetPatch.optional().describe('预设的新值。编辑时只传修改项，清除可选项传 null'),
  preferences: preferencePatch.optional().describe('新任务派工偏好的修改项；nodeId 为 null 表示自动选设备'),
});

const action = { action: true } as const;
const changeSchemas = {
  refresh_catalog: manageAgentsSchema.pick({ ...action, nodeId: true }).required(),
  create_preset: manageAgentsSchema.pick({ ...action, preset: true }).required(),
  update_preset: manageAgentsSchema.pick({ ...action, presetId: true, preset: true }).required(),
  set_dispatch_preferences: manageAgentsSchema.pick({ ...action, preferences: true }).required(),
  set_router_model: manageAgentsSchema.pick({ ...action, provider: true, model: true }).required(),
  set_device_model: manageAgentsSchema
    .pick({ ...action, nodeId: true, harness: true, provider: true, model: true, useNative: true })
    .required({ nodeId: true, harness: true }),
};

type Change =
  | { action: 'refresh_catalog'; nodeId: string }
  | { action: 'save_preset'; input: WorkerPresetInput; fields: string[] }
  | { action: 'set_dispatch_preferences'; patch: z.infer<typeof preferencePatch> }
  | {
      action: 'set_model';
      selection: ModelSelection | null;
      previous?: ModelSelection;
      target?: WorkerModelTarget;
    };
interface ManagementRequest {
  id: string;
  changes: Change[];
  replies: string[];
}
type CatalogNode = ExecutionNode & {
  online: boolean;
  workerCatalog: WorkerCatalogEntry[];
  refreshPending?: string;
};
type RefreshResult =
  { nodeId: string; workerCatalog: WorkerCatalogEntry[] } | { pending: true; requestId: string };
interface ManagementPorts {
  nodes(): CatalogNode[];
  presets(): WorkerPresetSnapshot[];
  preferences(): WorkerDispatchPreferences;
  models: Pick<HostModelSettings, 'selection' | 'view' | 'save'>;
  savePreset(input: WorkerPresetInput): WorkerPresetSnapshot;
  savePreferences(input: unknown): WorkerDispatchPreferences;
  refresh(nodeId: string): RefreshResult | Promise<RefreshResult>;
}

/** Both interfaces save complete presets. In chat omitted fields retain their previous values. */
function patchFields(current: object, patch: object) {
  return Object.fromEntries(Object.entries({ ...current, ...patch }).filter(([, value]) => value !== null));
}
function publicError(message: string) {
  return Object.assign(new Error(message), { statusCode: 400 });
}
function sameModel(left?: ModelSelection | null, right?: ModelSelection | null) {
  return left?.provider === right?.provider && left?.model === right?.model;
}
const presetLabels: Record<string, string> = {
  name: '名称',
  description: '说明',
  harness: 'Agent',
  agentProfileId: '运行配置',
  nodeId: '设备',
  model: '模型',
  effort: '思考力度',
  style: '风格',
  codexSandbox: 'Codex 沙箱',
  codexApprovalPolicy: 'Codex 审批策略',
  defaultForOwner: '主人默认预设',
};

export class RouterAgentManagement {
  constructor(
    private ports: ManagementPorts,
    private records: Repository<ManagementRequest>,
    private uow: UnitOfWork,
  ) {}

  forTurn(): OwnerAgentManagement {
    const revisions = new Map<string, number>();
    return {
      inspect: async (raw) => {
        const { resource, nodeId, harness, presetId, provider } = inspectAgentsSchema.parse(raw);
        if (resource === 'dispatch_preferences') return this.ports.preferences();
        if (resource === 'presets') {
          const presets = this.ports
            .presets()
            .filter(
              (preset) =>
                (!presetId || preset.id === presetId) &&
                (!harness || preset.harness === harness) &&
                (!nodeId || !preset.nodeId || preset.nodeId === nodeId),
            );
          for (const preset of presets) revisions.set(preset.id, preset.revision);
          return presets;
        }
        if (resource === 'router_model' || resource === 'device_model') {
          if (resource === 'device_model' && (!nodeId || (harness !== 'pi' && harness !== 'dsh')))
            throw publicError(
              '请指定执行设备和 Pi 或 DSH。Codex 和 Claude Code 的任务模型可从 Worker 预设查看。',
            );
          const node = resource === 'device_model' ? this.node(nodeId!) : undefined;
          const view = await this.ports.models.view();
          const current =
            resource === 'router_model'
              ? view.router
              : view.workers.find((w) => w.nodeId === nodeId && w.harness === harness);
          return {
            current: current ?? { source: 'device_native', nodeId, harness },
            ...(node && { enabled: node.harnesses.includes(harness!) }),
            providers: view.providers
              .filter((p) => !provider || p.id === provider)
              .map((p) => ({
                id: p.id,
                ...(resource === 'router_model' && { nativeCredentialConfigured: p.routerNativeAuth }),
                ...(provider && { models: p.models }),
              })),
          };
        }
        const nodes = nodeId
          ? [this.node(nodeId)]
          : this.ports.nodes().filter((node) => !node.id.startsWith('peer:'));
        return nodes.map((node) => ({
          nodeId: node.id,
          online: node.online,
          lastSeenAt: node.lastSeenAt,
          roles: node.roles,
          refreshPending: !!node.refreshPending,
          runtimeProfiles: node.agentProfiles?.map(({ id, harness, revision }) => ({
            id,
            harness: harness ?? 'pi',
            revision,
          })),
          agents: node.workerCatalog
            .filter((agent) => !harness || harness === agent.harness)
            .map(({ models, ...entry }) => ({
              ...entry,
              modelCount: models.length,
              ...(resource === 'catalog' && { models }),
            })),
        }));
      },
      prepareChange: (raw) => {
        const kind = manageAgentsSchema.shape.action.parse(raw.action);
        switch (kind) {
          case 'refresh_catalog': {
            const { nodeId } = changeSchemas[kind].parse(raw);
            this.node(nodeId);
            return { action: kind, nodeId };
          }
          case 'create_preset': {
            const { preset } = changeSchemas[kind].parse(raw);
            return {
              action: 'save_preset',
              input: workerPresetInputSchema.parse(patchFields({}, preset)),
              fields: Object.keys(preset),
            };
          }
          case 'update_preset': {
            const { presetId, preset } = changeSchemas[kind].parse(raw);
            const current = this.ports.presets().find((item) => item.id === presetId);
            if (!current) throw publicError('找不到这个预设，请先查看已有预设。');
            if (!Object.keys(preset).length) throw publicError('请提供要修改的预设字段。');
            const { revision, ...fields } = current;
            return {
              action: 'save_preset',
              fields: Object.keys(preset),
              input: workerPresetInputSchema.parse({
                ...patchFields(fields, preset),
                expectedRevision: revisions.get(presetId) ?? revision,
              }),
            };
          }
          case 'set_dispatch_preferences': {
            const { preferences } = changeSchemas[kind].parse(raw);
            if (!Object.keys(preferences).length) throw publicError('请提供要修改的派工偏好。');
            return { action: kind, patch: preferences };
          }
          case 'set_router_model': {
            const { provider, model } = changeSchemas[kind].parse(raw);
            return this.modelChange({ provider, model });
          }
          case 'set_device_model': {
            const { nodeId, harness, provider, model, useNative } = changeSchemas[kind].parse(raw);
            this.node(nodeId);
            if (useNative && !provider && !model) return this.modelChange(null, { nodeId, harness });
            if (!useNative && provider && model)
              return this.modelChange({ provider, model }, { nodeId, harness });
            throw publicError('请提供提供方和模型，或选择沿用设备原生配置。');
          }
        }
      },
    };
  }

  private modelChange(selection: ModelSelection | null, target?: WorkerModelTarget): Change {
    const prior = this.ports.models.selection(target);
    return {
      action: 'set_model',
      selection,
      target,
      ...(prior && { previous: { provider: prior.provider, model: prior.model } }),
    };
  }

  private node(id: string) {
    const node = this.ports.nodes().find((node) => node.id === id && !node.id.startsWith('peer:'));
    if (!node) throw publicError('没有登记这台执行设备。');
    return node;
  }

  private key(informationId: string, revision: number) {
    return `agent-management:${informationId}:${revision}`;
  }
  has(informationId: string, revision: number) {
    return !!this.records.get(this.key(informationId, revision));
  }
  stage(informationId: string, revision: number, prepared: Record<string, unknown>[]) {
    const id = this.key(informationId, revision);
    if (this.records.get(id)) return;
    // Only normalized commands returned by prepareChange enter this port.
    const unique = new Map(prepared.map((change) => [JSON.stringify(change), change]));
    const changes: Change[] = [];
    for (const change of unique.values() as MapIterator<Change>) {
      const earlier =
        change.action === 'save_preset' && change.input.id
          ? changes.find(
              (prior) =>
                prior.action === 'save_preset' &&
                prior.input.id === change.input.id &&
                prior.input.expectedRevision === change.input.expectedRevision,
            )
          : undefined;
      if (change.action === 'save_preset' && earlier?.action === 'save_preset') {
        // savePreset validates the combined result and can return a conflict to the original chat.
        for (const field of change.fields as (keyof WorkerPresetInput)[]) {
          if (field in change.input) Object.assign(earlier.input, { [field]: change.input[field] });
          else delete earlier.input[field];
        }
        earlier.fields = [...new Set([...earlier.fields, ...change.fields])];
      } else changes.push(change);
    }
    this.records.save({ id, changes, replies: [] });
  }

  /** The existing information operation resumes here after a restart, without asking the model to repeat a write. */
  async finish(informationId: string, revision: number, current: () => boolean): Promise<string | undefined> {
    const id = this.key(informationId, revision);
    while (current()) {
      const request = this.records.get(id)!;
      const index = request.replies.length;
      const change = request.changes[index];
      if (!change) return request.replies.join('\n');
      const view =
        change.action === 'set_model' && !change.target ? await this.ports.models.view() : undefined;
      if (!current()) return;
      const record = (message: string) => {
        const latest = this.records.get(id)!;
        if (latest.replies.length === index)
          this.records.save({ ...latest, replies: [...latest.replies, message] });
      };
      let discovery: Promise<string> | undefined;
      this.uow.run(() => {
        if (this.records.get(id)!.replies.length !== index) return;
        try {
          if (change.action === 'refresh_catalog') {
            const refreshText = (result: RefreshResult) =>
              'pending' in result
                ? `已请求设备 ${change.nodeId} 刷新 Agent 目录，等待设备回报。`
                : `已刷新设备 ${result.nodeId} 的 Agent 目录，共探测 ${result.workerCatalog.length} 种 Agent。`;
            const result = this.ports.refresh(change.nodeId);
            if (result instanceof Promise) discovery = result.then(refreshText);
            else record(refreshText(result));
          } else if (change.action === 'save_preset') {
            const saved = this.ports.savePreset(change.input);
            const details = change.fields.map((key) => {
              const value = saved[key as keyof WorkerPresetSnapshot];
              return `${presetLabels[key]}：${value === undefined ? '已清除' : value === true ? '是' : value === false ? '否' : value}`;
            });
            record(
              `Worker 预设「${saved.name}」已保存（版本 ${saved.revision}）。${details.join('，')}。适用于之后采用该预设的新任务。`,
            );
          } else if (change.action === 'set_dispatch_preferences') {
            const prior = this.ports.preferences();
            const saved = this.ports.savePreferences(patchFields(prior, change.patch));
            record(
              `新任务派工偏好已保存。普通任务优先 ${saved.ordinaryHarness}，复杂任务优先 ${saved.complexHarness}，执行设备为${saved.nodeId ?? '自动选择'}。`,
            );
          } else {
            const { target, selection } = change;
            const prior = this.ports.models.selection(target);
            const label = target ? `设备 ${target.nodeId} 的 ${target.harness}` : 'Router';
            const page = target ? '设置 → Worker 预设 → 设备上的模型与密钥' : '设置 → 中控模型';
            if (prior?.savedKey && prior.provider !== selection?.provider)
              throw publicError(`这项变更会移除原有专用密钥，请到「${page}」完成切换。`);
            if (!sameModel(prior, change.previous) && !sameModel(prior, selection))
              throw publicError(`${label} 的模型设置已变更，请查看最新设置。`);
            if (
              !target &&
              !prior?.savedKey &&
              !view?.providers.find((p) => p.id === selection?.provider)?.routerNativeAuth
            )
              throw publicError(`请到「${page}」配置该提供方的凭据。`);
            if (!sameModel(prior, selection)) this.ports.models.save({ selection }, target);
            record(
              selection
                ? `${label} 的模型设置为 ${selection.provider} / ${selection.model}。${target ? (prior?.savedKey ? '供该设备后续启动使用，继续使用该设备已保存的专用密钥。' : '供该设备后续启动使用，凭据继续沿用该 Agent 的设置。') : '从下一次中控模型调用起生效。'}`
                : `${label} 将在后续启动时使用设备上该 Agent 的原生模型和凭据。`,
            );
          }
        } catch (error) {
          if (
            !(error instanceof z.ZodError) &&
            ![400, 404, 409].includes((error as { statusCode?: number }).statusCode ?? 0)
          )
            throw error;
          record('未能办理：' + (error instanceof z.ZodError ? '设置参数无效。' : (error as Error).message));
        }
      });
      // Only a local, read-only device probe is asynchronous. Remote requests and their receipt share a transaction.
      if (discovery) {
        const message = await discovery;
        if (current()) this.uow.run(() => record(message));
      }
    }
  }
}
