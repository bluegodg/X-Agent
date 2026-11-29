import { useCallback, useEffect, useState } from 'react';
import type { HostModelsView, ModelSettingsUpdate, WorkerModelTarget } from '../model-settings.js';
import { request, errorText } from './api.js';
import type { WorkerNode } from './models.js';
import { Field, Group, SettingsForm } from './settings-ui.js';

const preferredProviders = ['deepseek', 'openai', 'anthropic', 'google', 'openrouter'];
type SavedModel = HostModelsView['router'];

function ModelForm({
  data,
  saved,
  worker,
  save,
}: {
  data: HostModelsView;
  saved?: SavedModel;
  worker: boolean;
  save: (update: ModelSettingsUpdate) => Promise<void>;
}) {
  const [native, setNative] = useState(worker && !saved);
  const [provider, setProvider] = useState(saved?.provider ?? '');
  const [model, setModel] = useState(saved?.model ?? '');
  const [apiKey, setKey] = useState('');
  const [clearKey, setClear] = useState(false);
  const catalog = data.providers.find((p) => p.id === provider);
  const savedKey = saved?.provider === provider && saved.savedKey;
  const providers = [...data.providers].sort((a, b) => {
    const rank = (id: string) =>
      preferredProviders.includes(id) ? preferredProviders.indexOf(id) : preferredProviders.length;
    return rank(a.id) - rank(b.id) || a.name.localeCompare(b.name);
  });
  return (
    <SettingsForm
      id={worker ? 'worker-model-settings' : 'router-model-settings'}
      label={worker ? '保存 Worker 设置' : '保存中控设置'}
      reset={false}
      success="已保存"
      submit={async () => {
        await save(
          native
            ? { selection: null }
            : {
                selection: { provider, model },
                ...(apiKey && { apiKey }),
                ...(clearKey && { clearKey: true }),
              },
        );
        setKey('');
        setClear(false);
      }}
    >
      {worker && (
        <Field label="模型来源">
          <select
            aria-label="模型来源"
            value={native ? 'native' : 'custom'}
            onChange={(e) => {
              setNative(e.target.value === 'native');
              setKey('');
              setClear(false);
            }}
          >
            <option value="native">使用这个 Agent 自己的模型和凭据</option>
            <option value="custom">为这个 Agent 指定模型</option>
          </select>
        </Field>
      )}
      {!native && (
        <>
          <div className="field-grid">
            <Field label="模型提供方">
              <select
                aria-label="模型提供方"
                required
                value={provider}
                onChange={(e) => {
                  setProvider(e.target.value);
                  setModel('');
                  setKey('');
                  setClear(false);
                }}
              >
                <option value="">选择提供方</option>
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
                {provider && !catalog && <option value={provider}>{provider}（部署配置）</option>}
              </select>
            </Field>
            <Field label="模型">
              <select
                aria-label="模型"
                required
                disabled={!catalog}
                value={model}
                onChange={(e) => setModel(e.target.value)}
              >
                <option value="">选择模型</option>
                {catalog?.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {m.id}
                  </option>
                ))}
                {model && !catalog?.models.some((m) => m.id === model) && (
                  <option value={model}>{model}（部署配置）</option>
                )}
              </select>
            </Field>
          </div>
          <Field label="API Key">
            <input
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={apiKey}
              disabled={clearKey}
              required={!worker && !savedKey && !catalog?.routerNativeAuth}
              placeholder={
                savedKey
                  ? '已保存，留空沿用'
                  : worker
                    ? '留空使用此设备上该 Agent 的凭据'
                    : catalog?.routerNativeAuth
                      ? '已检测到中控凭据，可留空'
                      : '粘贴提供方签发的 API Key'
              }
              onChange={(e) => setKey(e.target.value.trim())}
              maxLength={8192}
            />
          </Field>
          {savedKey && (
            <label className="checkbox-field">
              <input
                type="checkbox"
                checked={clearKey}
                onChange={(e) => {
                  setClear(e.target.checked);
                  setKey('');
                }}
              />
              移除已保存的密钥
            </label>
          )}
        </>
      )}
    </SettingsForm>
  );
}

export function ModelSettings({ nodes, onSaved }: { nodes?: WorkerNode[]; onSaved?: () => void }) {
  const [data, setData] = useState<HostModelsView>();
  const [failure, setFailure] = useState('');
  const [device, setDevice] = useState('');
  const [agent, setAgent] = useState('');
  const load = useCallback(async (signal?: AbortSignal) => {
    setFailure('');
    const result = await request<HostModelsView>('/v1/owner/models', { signal });
    if (!signal?.aborted) setData(result);
  }, []);
  useEffect(() => {
    const abort = new AbortController();
    void load(abort.signal).catch((e) => {
      if (!abort.signal.aborted) setFailure(errorText(e));
    });
    return () => abort.abort();
  }, [load]);
  const devices = nodes?.filter(
    (n) => n.roles.includes('harness') && n.harnesses.some((h) => h === 'pi' || h === 'dsh'),
  );
  const deviceId = devices?.find((n) => n.id === device)?.id ?? devices?.[0]?.id;
  const agents =
    devices?.find((n) => n.id === deviceId)?.harnesses.filter((h) => h === 'pi' || h === 'dsh') ?? [];
  const harness = agents.find((h) => h === agent) ?? agents[0];
  const target: WorkerModelTarget | undefined =
    deviceId && harness ? { nodeId: deviceId, harness } : undefined;
  const saved = nodes
    ? data?.workers.find((w) => w.nodeId === deviceId && w.harness === harness)
    : data?.router;
  return (
    <Group title={nodes ? '设备上的模型与密钥' : 'Router 使用的模型'}>
      {nodes && !target ? (
        <p className="muted">启用 Pi 或 DSH 的执行设备上线后，可在这里配置它。</p>
      ) : (
        <>
          {nodes && (
            <div className="field-grid">
              <Field label="执行设备">
                <select
                  aria-label="执行设备"
                  value={deviceId}
                  onChange={(e) => {
                    setDevice(e.target.value);
                    setAgent('');
                  }}
                >
                  {devices?.map((n) => (
                    <option key={n.id} value={n.id}>
                      {n.id}
                      {n.online === false ? '（离线）' : ''}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="设备上的 Agent">
                <select
                  aria-label="设备上的 Agent"
                  value={harness}
                  onChange={(e) => setAgent(e.target.value)}
                >
                  {agents.map((h) => (
                    <option key={h} value={h}>
                      {h === 'pi' ? 'Pi' : 'DSH'}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          )}
          {failure && (
            <p className="error" role="alert">
              {failure}{' '}
              <button
                type="button"
                className="button"
                onClick={() => void load().catch((e) => setFailure(errorText(e)))}
              >
                重试
              </button>
            </p>
          )}
          {!data && !failure && <p role="status">正在读取模型目录…</p>}
          {data && (
            <ModelForm
              key={JSON.stringify([deviceId, harness])}
              data={data}
              saved={saved}
              worker={!!nodes}
              save={async (update) => {
                const url = target
                  ? '/v1/owner/devices/' + encodeURIComponent(target.nodeId) + '/models/' + target.harness
                  : '/v1/owner/models';
                await request(url, { method: 'PUT', body: update });
                await load();
                onSaved?.();
              }}
            />
          )}
        </>
      )}
    </Group>
  );
}
