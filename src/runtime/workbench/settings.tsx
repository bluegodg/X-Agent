import { useEffect, useRef, useState } from 'react';
import type { Peer, Channel } from '../../communication/index.js';
import type { DisclosurePlan, MemoryItem } from '../../kernel/memory/types.js';
import type { PolicyAction, PolicyRule } from '../../kernel/policy/index.js';
import type { RuntimeApi } from '../api-contract.js';
import type { ImContactAccount } from '../adapters/communication/direct-im.js';
import { request } from './api.js';
import type { SettingsSection, Snapshot } from './models.js';
import {
  Command,
  Field,
  Group,
  Row,
  SettingsForm,
  dateLabel,
  errorMessage,
  formText,
  pathId,
  present,
} from './settings-ui.js';
import { DispatchPreferences, ExecutionDevices, WorkerPresets } from './settings-workers.js';
import { ProjectWorkspaces } from './settings-workspaces.js';
import { TaskAccessSettings } from './settings-access.js';
import { ModelSettings } from './settings-models.js';
import { AgendaPanel } from './agenda.js';

interface Device {
  id: string;
  label: string;
  current: boolean;
  createdAt?: string | null;
  lastSeenAt?: string | null;
}

const titles: Record<SettingsSection, string> = {
  account: '账户与安全',
  models: '中控模型',
  workers: 'Worker 预设',
  devices: '执行设备',
  workspaces: '项目工作区',
  contacts: '联系人与策略',
  automation: '主动观察',
  memory: '长期记忆',
};

const ownerImPath = '/v1/owner/im-accounts';
const platformNames = {feishu: '飞书', qqbot: 'QQ 官方机器人', onebot: 'QQ 个人号（OneBot）'};
function accountPath(account: ImContactAccount) {
  return [account.provider, account.accountId, account.contactId].map(pathId).join('/');
}
function platformLabel(account: ImContactAccount) {
  return platformNames[account.provider] + ' · ' + account.contactId;
}

function PlatformOwnerAccounts() {
  const [accounts, setAccounts] = useState<ReturnType<RuntimeApi['imOwnerAccounts']['ownerAccounts']>>();
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState('');
  const [failure, setFailure] = useState('');
  const refresh = () => setRevision(previous => previous + 1);
  useEffect(() => {
    const controller = new AbortController();
    setFailure('');
    void request<NonNullable<typeof accounts>>(ownerImPath, {signal: controller.signal})
      .then(value => { if (!controller.signal.aborted) setAccounts(value); })
      .catch(error => { if (!controller.signal.aborted) setFailure(errorMessage(error)); });
    return () => controller.abort();
  }, [revision]);
  const bound = new Set(accounts?.bindings.map(accountPath));
  const available = accounts?.contacts.filter(contact => !bound.has(accountPath(contact))) ?? [];
  const contact = available.find(value => accountPath(value) === selected);
  return <Group title="主人的平台账号" actions={<button type="button" className="button" onClick={refresh}
    aria-label="刷新平台账号和私聊联系人">刷新</button>}>
    <p className="muted">绑定后，你用该账号私聊对应助手时，管家会认出主人。群里发言仍按群聊处理。</p>
    {failure && <p className="error" role="alert">{failure}</p>}
    {!accounts && !failure && <p className="muted" role="status">正在读取平台账号…</p>}
    {accounts && <>
      <div id="owner-im-bindings">
        {accounts.bindings.map(account => <Row key={accountPath(account)} title={platformLabel(account)}
          detail={'助手账号 ' + account.accountId} actions={<Command label={'解除绑定 · ' +
            platformLabel(account) + ' · 助手 ' + account.accountId} run={async () => {
              await request(ownerImPath + '/' + accountPath(account), {method:'DELETE'});
              refresh();
            }}>解除绑定</Command>}/>)}
        {!accounts.bindings.length && <p className="muted">尚未绑定主人账号。</p>}
      </div>
      <details className="settings-editor">
        <summary>绑定我的账号</summary>
        {available.length ? <div className="form-stack">
          <Field label="从助手收到的私聊中选择自己的账号">
            <select id="owner-im-contact" value={contact ? selected : ''} onChange={event => setSelected(event.target.value)}>
              <option value="">请选择你自己的私聊账号</option>
              {available.map(candidate => <option key={accountPath(candidate)} value={accountPath(candidate)}>
                {platformNames[candidate.provider] + ' · ' + candidate.lastText + ' · ' +
                  dateLabel(candidate.lastReceivedAt) + ' · ' + candidate.contactId + ' → ' + candidate.accountId}
              </option>)}
            </select>
          </Field>
          {contact && <p className="muted">{platformLabel(contact)}　助手账号 {contact.accountId}</p>}
          <Command disabled={!contact} success="已绑定为主人账号。" run={async () => {
            if (!contact) return;
            const {provider, accountId, contactId} = contact;
            await request(ownerImPath, {body:{provider, accountId, contactId}});
            setSelected('');
            refresh();
          }}>设为主人账号</Command>
        </div> : <p className="muted">暂无可绑定账号。可用你的账号私聊助手后刷新。</p>}
      </details>
    </>}
  </Group>;
}

function Account() {
  const [devices, setDevices] = useState<Device[]>([]);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState('');
  const pending = useRef<AbortController | undefined>(undefined);

  async function refresh() {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setFailure('');
    try {
      const result = await request<{ devices: Device[] }>('/v1/owner/devices', { signal: controller.signal });
      if (!controller.signal.aborted) setDevices(result.devices);
    } catch (error) {
      if (!controller.signal.aborted) setFailure(errorMessage(error));
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    void refresh();
    return () => pending.current?.abort();
  }, []);

  const names = new Map<string, number>();
  for (const device of devices) names.set(device.label, (names.get(device.label) ?? 0) + 1);
  return (
    <>
      <PlatformOwnerAccounts />
      <Group
        title="登录设备"
        actions={
          <button className="button" type="button" onClick={() => void refresh()} disabled={loading}>
            刷新
          </button>
        }
      >
        {failure && (
          <p className="error" role="alert">
            {failure}
          </p>
        )}
        {loading && !devices.length && (
          <p className="muted" role="status">
            正在读取登录设备…
          </p>
        )}
        {!loading && !failure && !devices.length && <p className="muted">暂无登录设备</p>}
        <div id="account-devices">
          {devices.map((device) => {
            const name =
              (names.get(device.label) ?? 0) > 1
                ? device.label + ' · 登录编号 ' + device.id.slice(0, 8)
                : device.label;
            return (
              <Row
                key={device.id}
                title={name}
                detail={'登录 ' + dateLabel(device.createdAt) + ' · 最近活动 ' + dateLabel(device.lastSeenAt)}
                actions={
                  device.current ? (
                    <span className="badge">当前设备</span>
                  ) : (
                    <Command
                      label={'退出设备 · ' + name}
                      run={async () => {
                        await request('/v1/owner/devices/' + pathId(device.id), { method: 'DELETE' });
                        await refresh();
                      }}
                    >
                      退出设备
                    </Command>
                  )
                }
              />
            );
          })}
        </div>
      </Group>
      <Group title="修改密码">
        <p className="muted" id="account-password-hint">
          新密码至少 12 个字符。改密后，其他设备需重新登录。
        </p>
        <SettingsForm
          id="account-password-form"
          label="保存新密码"
          success="密码已更新。"
          describedBy="account-password-hint"
          statusId="account-notice"
          submit={async (values) => {
            const currentPassword = formText(values, 'currentPassword');
            const newPassword = formText(values, 'newPassword');
            if (newPassword !== formText(values, 'confirmation')) throw Error('两次输入的新密码不同。');
            await request('/v1/owner/password', { body: { currentPassword, newPassword } });
            await refresh();
          }}
        >
          <Field label="当前密码">
            <input
              name="currentPassword"
              type="password"
              required
              maxLength={256}
              autoComplete="current-password"
            />
          </Field>
          <div className="field-grid">
            <Field label="新密码">
              <input
                name="newPassword"
                type="password"
                required
                minLength={12}
                maxLength={256}
                autoComplete="new-password"
              />
            </Field>
            <Field label="确认新密码">
              <input
                name="confirmation"
                type="password"
                required
                minLength={12}
                maxLength={256}
                autoComplete="new-password"
              />
            </Field>
          </div>
        </SettingsForm>
      </Group>
    </>
  );
}

const policyActions: Record<PolicyAction, string> = {
  request_task: '请求任务',
  supply_input: '补充输入',
  read_context: '读取资料',
  disclose: '对外披露',
  retain: '长期保留',
};
const policyEffects = { ask: '请示', allow: '允许', deny: '拒绝' };

function Contacts({
  peers,
  channels,
  policies,
  reload,
}: {
  peers: Peer[];
  channels: Channel[];
  policies: PolicyRule[];
  reload: () => Promise<void>;
}) {
  return (
    <>
      <TaskAccessSettings />
      <Group title="通信对端">
        <div id="peers">
          {peers.map((peer) => (
            <Row key={peer.id} title={peer.displayName ?? peer.id} detail={peer.endpoint} />
          ))}
          {!peers.length && <p className="muted">暂无通信对端</p>}
        </div>
        <details className="settings-editor">
          <summary>添加通信对端</summary>
          <SettingsForm
            id="peer-form"
            label="添加通信对端"
            success="通信对端已添加"
            submit={async (values) => {
              await request('/v1/peers', { body: present(values) });
              await reload();
            }}
          >
            <div className="field-grid">
              <Field label="身份编号">
                <input name="id" required />
              </Field>
              <Field label="类型">
                <select name="kind">
                  <option value="agent">Agent</option>
                  <option value="human">人</option>
                </select>
              </Field>
            </div>
            <div className="field-grid">
              <Field label="名称">
                <input name="displayName" />
              </Field>
              <Field label="通信地址">
                <input name="endpoint" type="url" />
              </Field>
            </div>
            <div className="field-grid">
              <Field label="收信令牌">
                <input name="token" type="password" minLength={16} autoComplete="new-password" />
              </Field>
              <Field label="发信令牌">
                <input name="outgoingToken" type="password" minLength={16} autoComplete="new-password" />
              </Field>
            </div>
          </SettingsForm>
        </details>
      </Group>
      <Group title="通信连接">
        {!channels.length && <p className="muted">暂无通信连接</p>}
        {channels.map((channel) => (
          <Row
            key={channel.id}
            title={peers.find(({ id }) => id === channel.peerId)?.displayName ?? channel.peerId}
            detail={channel.state === 'closed' ? '已关闭' : '已连接'}
            actions={
              <Command
                run={async () => {
                  await request('/v1/channels/' + pathId(channel.peerId), {
                    body: { close: channel.state !== 'closed' },
                  });
                  await reload();
                }}
              >
                {channel.state === 'closed' ? '连接' : '关闭连接'}
              </Command>
            }
          />
        ))}
      </Group>
      <Group title="既定策略">
        <div id="policies">
          {!policies.length && <p className="muted">使用默认授权。</p>}
          {policies.map((policy) => (
            <Row
              key={policy.id}
              title={policy.principalId}
              detail={[
                policyActions[policy.action],
                policyEffects[policy.effect],
                policy.resourcePrefix,
                policy.recipientId,
              ]
                .filter(Boolean)
                .join(' · ')}
            />
          ))}
        </div>
        <details className="settings-editor">
          <summary>设置策略</summary>
          <SettingsForm
            id="policy-form"
            label="保存策略"
            success="策略已保存"
            submit={async (values) => {
              await request('/v1/policies', { body: present(values) });
              await reload();
            }}
          >
            <Field label="个体编号">
              <input name="principalId" required />
            </Field>
            <div className="field-grid">
              <Field label="范围">
                <select name="action">
                  {Object.entries(policyActions).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="处理">
                <select name="effect">
                  {Object.entries(policyEffects).map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          </SettingsForm>
        </details>
      </Group>
    </>
  );
}

function Observations({ watches, reload }: { watches: Snapshot['watches']; reload: () => Promise<void> }) {
  return (
    <>
      <div id="watches">
        {!watches.length && <p className="muted">暂无观察规则</p>}
        {watches.map((watch) => (
          <Row
            key={watch.id}
            title={watch.instruction}
            detail={watch.kind === 'calendar'
              ? watch.scheduleDescription + (watch.enabled ? ' · 下次 ' + dateLabel(watch.nextAt) : ' · 已暂停')
              : watch.resource + ' · 每 ' + Math.round(watch.intervalMs / 1000) + ' 秒'}
            actions={
              <Command
                run={async () => {
                  await request('/v1/observations/' + pathId(watch.id) + '/enabled', { body: { enabled: !watch.enabled } });
                  await reload();
                }}
              >
                {watch.enabled ? '暂停观察' : '启用观察'}
              </Command>
            }
          />
        ))}
      </div>
      <details className="settings-editor">
        <summary>添加观察规则</summary>
        <SettingsForm
          id="observe-form"
          label="开始观察"
          success="观察规则已保存"
          submit={async (values) => {
            await request('/v1/observations', {
              body: {
                kind: formText(values, 'kind'),
                resource: formText(values, 'resource'),
                intervalMs: Number(formText(values, 'seconds')) * 1000,
                instruction: formText(values, 'instruction'),
                enabled: true,
              },
            });
            await reload();
          }}
        >
          <div className="field-grid">
            <Field label="来源">
              <select name="kind">
                <option value="files">本地资料</option>
                <option value="http">网页</option>
                <option value="timer">定时</option>
              </select>
            </Field>
            <Field label="检查间隔（秒）">
              <input type="number" name="seconds" min={1} defaultValue={60} required />
            </Field>
          </div>
          <Field label="资源或主题">
            <input name="resource" required />
          </Field>
          <Field label="长期指令">
            <textarea name="instruction" rows={2} required />
          </Field>
        </SettingsForm>
      </details>
    </>
  );
}

function Disclosure({ record, reload }: { record: DisclosurePlan; reload: () => Promise<void> }) {
  const [replace, setReplace] = useState(false);
  const endpoint = '/v1/disclosures/' + pathId(record.id);
  return (
    <div>
      <Row title="对外发送" detail={record.purpose + ' · ' + dateLabel(record.createdAt)}>
        <p>{record.text}</p>
        <p className="muted">接收者 {record.recipientIds.join('、')}</p>
        {record.state === 'needs_decision' && (
          <div className="actions">
            <Command
              run={async () => {
                await request(endpoint + '/approve', { body: {} });
                await reload();
              }}
            >
              确认发送
            </Command>
            <button className="button" type="button" onClick={() => setReplace(true)}>
              替换正文
            </button>
          </div>
        )}
      </Row>
      {replace && record.state === 'needs_decision' && (
        <SettingsForm
          label="替换并私聊发送"
          cancel={() => setReplace(false)}
          submit={async (values) => {
            await request(endpoint + '/replace', { body: { text: formText(values, 'text'), direct: true } });
            await reload();
            setReplace(false);
          }}
        >
          <p className="muted">新正文将私聊发给原收件人。</p>
          <Field label="新正文">
            <textarea name="text" rows={4} required />
          </Field>
        </SettingsForm>
      )}
    </div>
  );
}

function Memory({
  memory,
  disclosures,
  reload,
}: {
  memory: Snapshot['memory'];
  disclosures: DisclosurePlan[];
  reload: () => Promise<void>;
}) {
  const [matches, setMatches] = useState<MemoryItem[]>();
  const candidates = memory?.candidates.filter((candidate) => candidate.state === 'pending') ?? [];
  const records = [
    ...(memory?.deliveries ?? []).map((value) => ({ kind: 'memory' as const, value })),
    ...disclosures.map((value) => ({ kind: 'disclosure' as const, value })),
  ]
    .sort((a, b) => b.value.createdAt.localeCompare(a.value.createdAt))
    .slice(0, 40);
  return (
    <>
      <Group
        title="查找记忆"
        actions={
          <Command
            run={async () => {
              await request('/v1/memory/rebuild', { body: {} });
              await reload();
            }}
            success="已提交重建请求"
          >
            重建检索
          </Command>
        }
      >
        <SettingsForm
          id="recall-form"
          label="查找"
          reset={false}
          submit={async (values) => {
            const result = await request<{ items: MemoryItem[] } | MemoryItem[]>('/v1/memory/recall', {
              body: { query: formText(values, 'query') },
            });
            setMatches(Array.isArray(result) ? result : result.items);
          }}
        >
          <Field label="搜索内容">
            <input name="query" type="search" required />
          </Field>
        </SettingsForm>
        <div id="recall-result">
          {matches?.map((match, index) => (
            <Row key={match.ref?.id ?? match.key + index} title={match.key} detail={match.text} />
          ))}
          {matches?.length === 0 && <p className="muted">没有找到匹配的记忆。</p>}
        </div>
      </Group>
      <Group title="偏好与背景">
        {!memory?.facts.length && <p className="muted">暂无记忆</p>}
        {memory?.facts.map((fact) => (
          <Row
            key={fact.id}
            title={fact.key}
            detail={fact.text}
            actions={
              <Command
                run={async () => {
                  if (!window.confirm('忘记这条记忆？助手将停止使用它。')) return;
                  await request('/v1/memory/' + pathId(fact.key), { method: 'DELETE' });
                  await reload();
                }}
              >
                忘记
              </Command>
            }
          >
            <details>
              <summary>来源与记录</summary>
              <p className="muted">{['版本 ' + fact.version, ...fact.sourceRefs].join(' · ')}</p>
            </details>
          </Row>
        ))}
        <details className="settings-editor">
          <summary>添加记忆</summary>
          <SettingsForm
            id="learn-form"
            label="保存记忆"
            success="记忆已保存"
            submit={async (values) => {
              await request('/v1/memory', { body: present(values) });
              await reload();
            }}
          >
            <div className="field-grid">
              <Field label="记忆名称">
                <input name="key" required placeholder="例如 preference.report-language" />
              </Field>
              <Field label="相关个体（可选）">
                <input name="subjectId" placeholder="留空表示关于你" />
              </Field>
            </div>
            <Field label="内容">
              <textarea name="text" rows={3} required />
            </Field>
          </SettingsForm>
        </details>
      </Group>
      <Group title="待确认学习">
        {!candidates.length && <p className="muted">暂无建议</p>}
        {candidates.map((candidate) => (
          <Row
            key={candidate.id}
            title={candidate.key}
            detail={candidate.text}
            actions={[true, false].map((approved) => (
              <Command
                key={String(approved)}
                run={async () => {
                  await request('/v1/memory/candidates/' + pathId(candidate.id) + '/resolve', {
                    body: { approved },
                  });
                  await reload();
                }}
              >
                {approved ? '保留' : '不保留'}
              </Command>
            ))}
          />
        ))}
      </Group>
      <Group title="使用与对外发送">
        {!records.length && <p className="muted">暂无记录</p>}
        {records.map((record) =>
          record.kind === 'disclosure' ? (
            <Disclosure key={record.value.id} record={record.value} reload={reload} />
          ) : (
            <Row
              key={record.value.id}
              title={record.value.purpose || '记忆使用'}
              detail={record.value.executionRecipientId + ' · ' + dateLabel(record.value.createdAt)}
            >
              <details>
                <summary>使用版本</summary>
                <p className="muted">
                  {record.value.refs.map(({ id, version }) => id + ' · v' + version).join('、') || '暂无配发'}
                </p>
              </details>
            </Row>
          ),
        )}
      </Group>
    </>
  );
}

export function Settings({
  section,
  snapshot: data,
  reload,
  onModelSaved,
}: {
  section: SettingsSection;
  snapshot: Snapshot;
  reload: () => Promise<void>;
  onModelSaved?: () => void;
}) {
  const nodes = data.nodes ?? [];
  return (
    <section
      className="settings-section"
      aria-labelledby="settings-panel-title"
      data-settings-panel={section}
    >
      <header className="section-heading">
        <h1 id="settings-panel-title">{titles[section]}</h1>
      </header>
      {section === 'account' && <Account />}
      {section === 'models' && <ModelSettings onSaved={onModelSaved}/>}
      {section === 'workers' && (
        <>
          <ModelSettings nodes={nodes} onSaved={() => void reload().catch(() => {})}/>
          {data.workerDispatchPreferences &&
            <DispatchPreferences preferences={data.workerDispatchPreferences} nodes={nodes} reload={reload} />}
          <WorkerPresets nodes={nodes} presets={data.workerPresets ?? []} reload={reload} />
        </>
      )}
      {section === 'devices' && <ExecutionDevices nodes={nodes} reload={reload} />}
      {section === 'workspaces' && (
        <ProjectWorkspaces nodes={nodes} workspaces={data.workspaces ?? []} reload={reload} />
      )}
      {section === 'contacts' && (
        <Contacts
          peers={data.peers ?? []}
          channels={data.channels ?? []}
          policies={data.policies ?? []}
          reload={reload}
        />
      )}
      {section === 'automation' && <>{data.agenda && <AgendaPanel initial={data.agenda} reload={reload}/>}<Observations watches={data.watches ?? []} reload={reload} /></>}
      {section === 'memory' && (
        <Memory
          memory={data.memory}
          disclosures={data.disclosures ?? data.memory?.disclosures ?? []}
          reload={reload}
        />
      )}
    </section>
  );
}
