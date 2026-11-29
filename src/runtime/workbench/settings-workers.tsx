import { useState } from 'react';
import {
  nativeWorkerHarnesses,
  type NativeWorkerHarness,
  type WorkerPresetSnapshot,
} from '../../kernel/shared/worker-preset.js';
import { request } from './api.js';
import type { WorkerDispatchPreferences } from '../worker-dispatch-preferences.js';
import type { WorkerNode } from './models.js';
import { Command, Field, Group, Row, SettingsForm, formList, present, pathId } from './settings-ui.js';

function harnessName(name: string) {
  return (
    ({ pi: 'Pi', dsh: 'DSH', codex: 'Codex', claude: 'Claude Code' } as Record<string, string>)[name] ?? name
  );
}

function profiles(node: WorkerNode, harness: string) {
  const defined = node.agentProfiles ?? (harness === 'pi' ? [{ id: 'default', revision: '1' }] : []);
  return defined.filter((profile) => ('harness' in profile ? (profile.harness ?? 'pi') : 'pi') === harness);
}

function usableNodes(nodes: WorkerNode[], harness: string) {
  return nodes
    .filter((node) => {
      if (
        !node.roles.includes('harness') ||
        !node.harnesses.includes(harness) ||
        !profiles(node, harness).length
      )
        return false;
      if (node.harnessCapabilities ? !node.harnessCapabilities[harness] : harness !== 'pi') return false;
      const catalog = node.workerCatalog?.find((entry) => entry.harness === harness);
      return !catalog || (catalog.enabled && (catalog.status === 'ready' || catalog.status === 'installed'));
    })
    .sort((left, right) => Number(!!right.online) - Number(!!left.online));
}

type PresetFields = {
  name: string;
  description: string;
  harness: NativeWorkerHarness | '';
  agentProfileId: string;
  nodeId: string;
  model: string;
  effort: string;
  codexSandbox: string;
  codexApprovalPolicy: string;
  style: string;
  defaultForOwner: boolean;
};

function presetFields(preset?: WorkerPresetSnapshot): PresetFields {
  return {
    name: preset?.name ?? '',
    description: preset?.description ?? '',
    harness: preset?.harness ?? '',
    agentProfileId: preset?.agentProfileId ?? '',
    nodeId: preset?.nodeId ?? '',
    model: preset?.model ?? '',
    effort: preset?.effort ?? '',
    codexSandbox: preset?.codexSandbox ?? '',
    codexApprovalPolicy: preset?.codexApprovalPolicy ?? '',
    style: preset?.style ?? '',
    defaultForOwner: preset?.defaultForOwner ?? false,
  };
}

function PresetSelect({
  label,
  name,
  empty,
  value,
  options,
  onChange,
  disabled,
  required,
}: {
  label: string;
  name: string;
  empty: string;
  value: string;
  onChange: (value: string) => void;
  options: Array<{ id: string; label?: string; disabled?: boolean }>;
  disabled?: boolean;
  required?: boolean;
}) {
  return (
    <Field label={label}>
      <select
        name={name}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
        required={required}
      >
        <option value="">{empty}</option>
        {options.map((item) => (
          <option key={item.id} value={item.id} disabled={item.disabled}>
            {item.label ?? item.id}
          </option>
        ))}
        {value && !options.some(({ id }) => id === value) && (
          <option value={value} disabled>
            {value}（当前不可用）
          </option>
        )}
      </select>
    </Field>
  );
}

function PresetEditor({
  current,
  nodes,
  hide,
  reload,
}: {
  current?: WorkerPresetSnapshot;
  nodes: WorkerNode[];
  hide: () => void;
  reload: () => Promise<void>;
}) {
  const [fields, setFields] = useState(() => presetFields(current));
  const activeNodes = usableNodes(nodes, fields.harness);
  const profileIds = [
    ...new Set(activeNodes.flatMap((node) => profiles(node, fields.harness).map(({ id }) => id))),
  ];
  const matches = activeNodes.filter((node) =>
    profiles(node, fields.harness).some(({ id }) => id === fields.agentProfileId),
  );
  const modelListings = matches
    .filter((node) => !fields.nodeId || fields.nodeId === node.id)
    .flatMap((node) =>
      (node.workerCatalog ?? [])
        .filter((entry) => entry.harness === fields.harness && entry.modelsStatus === 'available')
        .flatMap((entry) => entry.models),
    );
  const models = [...new Map(modelListings.map((model) => [model.id, model])).values()];
  const efforts = [
    ...new Set(modelListings.filter(({ id }) => id === fields.model).flatMap((value) => value.efforts ?? [])),
  ];
  function update(next: Partial<PresetFields>) {
    setFields((prior) => ({ ...prior, ...next }));
  }
  async function save() {
    const fieldsToOmitWhenBlank = [
      'description',
      'nodeId',
      'model',
      'effort',
      'style',
      'codexSandbox',
      'codexApprovalPolicy',
    ] as const;
    const payload = {
      ...(current && { id: current.id, expectedRevision: current.revision }),
      name: fields.name,
      harness: fields.harness,
      agentProfileId: fields.agentProfileId,
      defaultForOwner: fields.defaultForOwner,
      ...Object.fromEntries(
        fieldsToOmitWhenBlank.flatMap((name) => (fields[name].trim() ? [[name, fields[name]]] : [])),
      ),
    };
    await request('/v1/worker-presets', { body: payload });
    await reload();
    hide();
  }
  return (
    <div className="settings-editor">
      <SettingsForm id="preset-form" label="保存预设" submit={save} cancel={hide} reset={false}>
        <div className="field-grid">
          <Field label="名称">
            <input
              name="name"
              autoFocus
              required
              maxLength={120}
              value={fields.name}
              onChange={(event) => update({ name: event.target.value })}
            />
          </Field>
          <Field label="用途">
            <input
              name="description"
              maxLength={1000}
              value={fields.description}
              onChange={(event) => update({ description: event.target.value })}
            />
          </Field>
        </div>
        <div className="field-grid">
          <PresetSelect
            label="Agent"
            name="harness"
            required
            empty="选择 Agent"
            value={fields.harness}
            options={nativeWorkerHarnesses.map((id) => ({
              id,
              label: harnessName(id),
              disabled: !usableNodes(nodes, id).length,
            }))}
            onChange={(harness) =>
              update({
                harness: harness as NativeWorkerHarness,
                agentProfileId: '',
                nodeId: '',
                model: '',
                effort: '',
                codexSandbox: '',
                codexApprovalPolicy: '',
              })
            }
          />
          <PresetSelect
            label="运行配置"
            name="profile"
            required
            empty="选择配置"
            value={fields.agentProfileId}
            options={profileIds.map((id) => ({ id }))}
            onChange={(agentProfileId) => update({ agentProfileId, nodeId: '', model: '', effort: '' })}
          />
        </div>
        <PresetSelect
          label="执行设备"
          name="node"
          empty="自动选择"
          value={fields.nodeId}
          options={matches.map(({ id, online }) => ({ id, label: online ? id : id + ' · 离线' }))}
          onChange={(nodeId) => update({ nodeId, model: '', effort: '' })}
        />
        <div className="field-grid">
          <PresetSelect
            label="模型"
            name="model"
            empty="原生默认模型"
            value={fields.model}
            options={models}
            onChange={(model) => update({ model, effort: '' })}
          />
          <PresetSelect
            label="思考力度"
            name="effort"
            empty="原生默认力度"
            value={fields.effort}
            options={efforts.map((id) => ({ id }))}
            onChange={(effort) => update({ effort })}
            disabled={!efforts.length}
          />
        </div>
        {fields.harness === 'codex' && (
          <div className="field-grid">
            <PresetSelect
              label="Codex 沙箱"
              name="codexSandbox"
              empty="默认 · 完全访问"
              value={fields.codexSandbox}
              onChange={(codexSandbox) => update({ codexSandbox })}
              options={[
                { id: 'read-only', label: '只读' },
                { id: 'workspace-write', label: '工作区可写' },
                { id: 'danger-full-access', label: '完全访问' },
              ]}
            />
            <PresetSelect
              label="Codex 审批策略"
              name="codexApprovalPolicy"
              empty="默认 · 按需请求"
              value={fields.codexApprovalPolicy}
              onChange={(codexApprovalPolicy) => update({ codexApprovalPolicy })}
              options={[
                { id: 'untrusted', label: '不受信任的命令需审批' },
                { id: 'on-request', label: '按需请求审批' },
                { id: 'never', label: '从不请求审批' },
              ]}
            />
          </div>
        )}
        {fields.agentProfileId && !modelListings.length && (
          <p className="muted">暂无可选模型。可以使用默认模型，或刷新执行设备的 Agent 目录。</p>
        )}
        <Field label="风格指令">
          <textarea
            name="style"
            rows={3}
            maxLength={6000}
            value={fields.style}
            onChange={(event) => update({ style: event.target.value })}
          />
        </Field>
        <label className="checkbox-field">
          <input
            name="useDefault"
            type="checkbox"
            checked={fields.defaultForOwner}
            onChange={(event) => update({ defaultForOwner: event.target.checked })}
          />
          设为我的默认预设
        </label>
        {current && <p className="muted">修改只影响新任务。</p>}
      </SettingsForm>
    </div>
  );
}

export function DispatchPreferences({
  preferences, nodes, reload,
}: {
  preferences: WorkerDispatchPreferences;
  nodes: WorkerNode[];
  reload: () => Promise<void>;
}) {
  const devices = nodes.filter(node => node.roles.includes('harness') && !node.id.startsWith('peer:'));
  return (
    <Group title="新任务派工偏好">
      <SettingsForm id="dispatch-preferences-form" label="保存派工偏好" reset={false} success="派工偏好已保存" submit={async values => {
        await request('/v1/worker-dispatch-preferences', { method: 'PUT', body: present(values) });
        await reload();
      }}>
        <Field label="执行设备">
          <select name="nodeId" defaultValue={preferences.nodeId ?? ''} key={preferences.nodeId ?? ''}>
            <option value="">自动选择</option>
            {devices.map(node => <option key={node.id} value={node.id}>{node.id}{node.online ? '' : '（离线）'}</option>)}
            {preferences.nodeId && !devices.some(node => node.id === preferences.nodeId) &&
              <option value={preferences.nodeId}>{preferences.nodeId}（不可用）</option>}
          </select>
        </Field>
        {([['ordinaryHarness', '普通任务优先使用'], ['complexHarness', '复杂任务优先使用']] as const).map(([name, label]) =>
          <Field key={name} label={label}>
            <select name={name} key={preferences[name]} defaultValue={preferences[name]}>
              {nativeWorkerHarnesses.map(harness => <option key={harness} value={harness}>{harnessName(harness)}</option>)}
            </select>
          </Field>
        )}
      </SettingsForm>
    </Group>
  );
}

export function WorkerPresets({
  presets,
  nodes,
  reload,
}: {
  presets: WorkerPresetSnapshot[];
  nodes: WorkerNode[];
  reload: () => Promise<void>;
}) {
  const [editing, setEditing] = useState<WorkerPresetSnapshot | 'new'>();
  return (
    <>
      {!presets.length && !editing && <p className="muted">暂无预设</p>}
      <div id="worker-presets">
        {presets.map((preset) => (
          <Row
            key={preset.id}
            title={preset.name}
            detail={[
              harnessName(preset.harness),
              preset.agentProfileId,
              preset.model,
              preset.nodeId,
              preset.defaultForOwner && '默认',
            ]
              .filter(Boolean)
              .join(' · ')}
            actions={
              <button className="button" type="button" onClick={() => setEditing(preset)}>
                编辑
              </button>
            }
          >
            {preset.description && <p>{preset.description}</p>}
          </Row>
        ))}
      </div>
      {editing ? (
        <PresetEditor
          key={editing === 'new' ? 'new' : editing.id}
          current={editing === 'new' ? undefined : editing}
          nodes={nodes}
          reload={reload}
          hide={() => setEditing(undefined)}
        />
      ) : (
        <button id="preset-editor" className="button" type="button" onClick={() => setEditing('new')}>
          新建预设
        </button>
      )}
    </>
  );
}

export function ExecutionDevices({ nodes, reload }: { nodes: WorkerNode[]; reload: () => Promise<void> }) {
  return (
    <>
      <div id="nodes">
        {nodes.map((node) => (
          <Row
            key={node.id}
            title={node.id}
            detail={node.online ? '在线' : '离线'}
            actions={
              node.roles.includes('harness') && (
                <Command
                  run={async () => {
                    await request('/v1/nodes/' + pathId(node.id) + '/worker-catalog/refresh', { body: {} });
                    await reload();
                  }}
                  success="已请求刷新"
                >
                  刷新 Agent 目录
                </Command>
              )
            }
          >
            {node.resources.length > 0 && <p className="muted">{node.resources.join(' · ')}</p>}
            {node.workerCatalog?.map((entry) => (
              <p key={entry.harness} className="muted">
                {harnessName(entry.harness)} ·{' '}
                {entry.enabled
                  ? { ready: '已就绪', installed: '已安装', missing: '未找到', unavailable: '不可用' }[
                      entry.status
                    ]
                  : '未启用'}
                {entry.version && ' · ' + entry.version}
                {entry.diagnostic && ' · ' + entry.diagnostic}
              </p>
            ))}
          </Row>
        ))}
        {!nodes.length && <p className="muted">暂无执行设备</p>}
      </div>
      <details className="settings-editor">
        <summary>注册设备</summary>
        <SettingsForm
          id="node-form"
          label="注册设备"
          submit={async (values) => {
            await request('/v1/nodes', {
              body: {
                id: String(values.get('id')),
                token: String(values.get('token')),
                roles: formList(values, 'roles'),
                resources: formList(values, 'resources'),
                harnesses: formList(values, 'harnesses'),
              },
            });
            await reload();
          }}
          success="设备已登记"
        >
          <div className="field-grid">
            <Field label="设备编号">
              <input name="id" required />
            </Field>
            <Field label="设备令牌">
              <input name="token" required type="password" minLength={16} autoComplete="new-password" />
            </Field>
          </div>
          <Field label="能力">
            <select name="roles">
              <option value="tools,harness">工具与 Agent</option>
              <option value="tools">工具</option>
              <option value="harness">Agent</option>
            </select>
          </Field>
          <div className="field-grid">
            <Field label="可用 Agent（逗号分隔）">
              <input name="harnesses" defaultValue="pi" />
            </Field>
            <Field label="可用资源（逗号分隔）">
              <input name="resources" placeholder="input,artifacts" />
            </Field>
          </div>
        </SettingsForm>
      </details>
    </>
  );
}
