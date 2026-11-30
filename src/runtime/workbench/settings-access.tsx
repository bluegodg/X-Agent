import { useEffect, useState } from 'react';
import type { TaskIntakeSettings } from '../../kernel/policy/index.js';
import type { RuntimeApi } from '../api-contract.js';
import { request } from './api.js';
import { Command, Field, Group, Row, SettingsForm, dateLabel, errorMessage, pathId, present } from './settings-ui.js';

const intakePath = '/v1/owner/task-intake';
const contactsPath = '/v1/owner/trusted-contacts';
type ContactList = ReturnType<RuntimeApi['imOwnerAccounts']['taskContacts']>;

export function TaskAccessSettings() {
  const [settings, setSettings] = useState<TaskIntakeSettings>();
  const [contacts, setContacts] = useState<ContactList>();
  const [failure, setFailure] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(previous => previous + 1);
  useEffect(() => {
    const controller = new AbortController();
    setFailure('');
    void Promise.all([
      request<TaskIntakeSettings>(intakePath, { signal: controller.signal }),
      request<ContactList>(contactsPath, { signal: controller.signal }),
    ]).then(([nextSettings, nextContacts]) => {
      if (!controller.signal.aborted) {
        setSettings(nextSettings);
        setContacts(nextContacts);
      }
    }).catch(error => { if (!controller.signal.aborted) setFailure(errorMessage(error)); });
    return () => controller.abort();
  }, [revision]);

  return <>
    <Group title="谁可以交代工作" actions={<button type="button" className="button" onClick={refresh}>刷新</button>}>
      <Row title="已核验的主人" detail="主人交代的工作直接接单。已授权的操作免重复请示，群内答复仍按群聊受众交付。" />
      {failure && <p className="error" role="alert">{failure}</p>}
      {!settings && !failure && <p className="muted">正在读取策略…</p>}
      {settings && <SettingsForm id="task-intake-form" label="保存接单策略" success="接单策略已保存" reset={false}
        submit={async values => setSettings(await request<TaskIntakeSettings>(intakePath, { method: 'PUT', body: present(values) }))}>
        <div className="field-grid">
          {(['contact', 'noncontact'] as const).map(kind => (
            <Field key={kind} label={kind === 'contact' ? '联系人' : '非联系人'}>
              <select key={settings[kind]} name={kind} defaultValue={settings[kind]}>
                <option value="allow">允许交代工作</option>
                <option value="ask">接单前请示主人</option>
                <option value="deny">仅聊天</option>
              </select>
            </Field>
          ))}
        </div>
        <p className="muted">私聊和群聊使用相同策略。接单后，外部请求只可使用获准的资料和工作区，交付按实际接收者核对。</p>
      </SettingsForm>}
    </Group>
    <Group title="平台联系人">
      <p className="muted">QQ 官方机器人根据加好友和删好友事件识别私聊联系人。已有好友可向 QQ 核对；群成员在群内按联系人处理。飞书私聊联系人由主人登记。</p>
      {contacts?.map(account => {
        const path = [account.provider, account.accountId, account.contactId].map(pathId).join('/');
        const officialQq = account.provider === 'qqbot';
        const label = officialQq ? '核对 QQ 好友关系' : account.trusted ? '移出联系人' : '设为联系人';
        const relationship = officialQq && account.platformFriend === undefined ? '好友关系待核对' : account.trusted ? '联系人' : '非联系人';
        return <Row key={path} title={(account.provider === 'qqbot' ? 'QQ 官方机器人' : '飞书') + ' · ' + account.contactId}
          detail={['助手账号 ' + account.accountId, relationship,
            account.lastReceivedAt && '最近来信 ' + dateLabel(account.lastReceivedAt)].filter(Boolean).join(' · ')}
          actions={<Command label={label + ' · ' + account.contactId} run={async () => {
            if (officialQq) await request('/v1/owner/qqbot/friendship/' + pathId(account.accountId) + '/' + pathId(account.contactId) + '/refresh', { method: 'POST' });
            else await request(contactsPath + '/' + path, { method: 'PUT', body: { trusted: !account.trusted } });
            refresh();
          }}>{label}</Command>} />;
      })}
      {contacts?.length === 0 && <p className="muted">暂无可设置的私聊联系人。</p>}
    </Group>
  </>;
}
