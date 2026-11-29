import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { clientCore } from '../../src/runtime/web/client-core.js';
import { clientAccount } from '../../src/runtime/web/client-account.js';
import { clientWork } from '../../src/runtime/web/client-work.js';
import { clientPages } from '../../src/runtime/web/client-pages.js';
import { clientSettings } from '../../src/runtime/web/client-settings.js';

class Node {
  textContent = '';
  className = '';
  dataset: Record<string, string> = {};
  children: Node[] = [];
  hidden = false;
  value = '';
  scrollTop = 0;
  style: Record<string, string> = {};
  listeners = new Map<string, (...args: any[]) => unknown>();
  classList = { add: () => {}, remove: () => {}, toggle: () => {} };
  constructor(readonly tag: string) {}
  append(...children: Node[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Node[]) {
    this.children = children;
  }
  setAttribute() {}
  addEventListener(name: string, handler: (...args: any[]) => unknown) {
    this.listeners.set(name, handler);
  }
  focus() {}
  close() {}
  querySelector() {
    return new Node('subtitle');
  }
}
const text = (node: Node): string => [node.textContent, ...node.children.map(text)].join('\n');
function transcriptHeader() {
  return { status: new Node('status'), mark: new Node('span'), facts: new Node('span'),
    permissions: new Node('span'), tools: new Map(), logs: new Map() };
}
it('displays Codex permissions from this assignment’s native event', () => {
  const { context } = fixture();
  const group = { ...transcriptHeader(), harness: 'codex' };
  context.renderTranscriptMeta(group);
  expect(group.permissions.textContent).toBe('尚无原生权限记录');
  context.appendTranscriptActivity(group, { type: 'status', codexPermissions: {
    sandbox: 'danger-full-access', approvalPolicy: 'on-request',
  } });
  context.renderTranscriptMeta(group);
  expect(group.permissions.textContent).toBe('会话实际权限 · 沙箱 danger-full-access · 审批 on-request');
  const other = { ...transcriptHeader(), harness: 'pi' };
  context.renderTranscriptMeta(other);
  expect(other.permissions.hidden).toBe(true);
});
it.each([
  ['failed', 'error', '执行失败'],
  ['interrupted', 'stopped', '已中断'],
  ['unknown outcome', 'ended', '回合已结束'],
])('shows a settled native outcome %s without implying success', (settledState, tone, label) => {
  const { context } = fixture();
  const header = transcriptHeader();
  const { status, mark } = header;
  context.renderTranscriptMeta({ ...header, settledState, settledAt: '2026-11-24T09:40:11Z' });
  expect([status.dataset.state, status.textContent]).toEqual([tone, label]);
  expect(mark.dataset.state).toBe(tone);
});
it('shows a pending question only on its current assignment and leaves its process open', () => {
  const { context } = fixture();
  const task = { status: 'waiting_input', currentAssignmentId: 'current' };
  expect(context.transcriptTaskWait(task, 'previous')).toBe('');
  const detail = Object.assign(new Node('details'), { open: true });
  const processFacts = new Node('span');
  const group = {
    ...transcriptHeader(),
    logs: new Map([[detail, { detail, facts: processFacts, items: { contains: () => false }, failed: new Set() }]]),
    settledAt: '2026-11-24T09:40:11Z', settledState: 'completed', hasFinal: true,
    waitingFor: context.transcriptTaskWait(task, 'current'),
  };
  context.renderTranscriptMeta(group);
  expect([group.status.textContent, group.facts.textContent, detail.open]).toEqual(['回合已结束', '等待补充', true]);
  expect(processFacts.textContent).toBe('等待补充');
  group.waitingFor = '';
  context.renderTranscriptMeta(group);
  expect(detail.open).toBe(false);
});
it('copies the native answer source and reports when the clipboard declines', async () => {
  const { context } = fixture();
  context.glyph = () => new Node('svg');
  const writeText = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('denied'));
  context.navigator = { clipboard: { writeText } };
  const source = '## 本轮结果\n\n**已完成**';
  const message = { heading: new Node('div') };
  context.enableTranscriptCopy(message, source);
  const button = message.heading.children[0];
  await button.listeners.get('click')!();
  expect(writeText).toHaveBeenCalledWith(source);
  expect(text(button)).toContain('已复制');
  context.enableTranscriptCopy(message, source + '。');
  await button.listeners.get('click')!();
  expect(writeText).toHaveBeenLastCalledWith(source + '。');
  expect(text(button)).toContain('复制失败');
  expect(message.heading.children).toHaveLength(1);
});
function fixture(storage = new Map<string, string>()) {
  const fields: Record<string, any> = Object.fromEntries(
    [
      'login',
      'login-form',
      'login-notice',
      'owner-password',
      'password-confirm',
      'password-confirm-label',
      'login-heading',
      'login-description',
      'login-retry',
      'login-action',
      'remote-setup',
      'logout',
      'workspace',
      'task-detail',
      'empty-state',
      'composer-routing-label',
      'composer-task-label',
      'message-form',
      'composer-context',
      'message-text',
      'worker-harness',
      'worker-profile',
      'worker-node',
      'connection',
      'action-dialog',
      'account-dialog',
      'account-notice',
      'account-devices',
      'account-device-status',
    ].map((id) => ['#' + id, new Node(id)]),
  );
  const formFields = new Map<string, Node>();
  fields['#message-form'].elements = {
    namedItem: (name: string) => {
      if (!formFields.has(name)) formFields.set(name, new Node('field'));
      return formFields.get(name)!;
    },
  };
  const context: Record<string, any> = {
    document: {
      body: new Node('body'),
      createElement: (tag: string) => new Node(tag),
      createTextNode: (value: string) => Object.assign(new Node('text'), { textContent: value }),
      querySelector: (selector: string) => fields[selector],
    },
    crypto: { randomUUID },
    setTimeout,
    clearTimeout,
    console,
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  };
  runInNewContext(clientCore + clientWork + clientPages + clientAccount + clientSettings, context);
  runInNewContext('ownerSession={}', context);
  const setState = (value: unknown) => runInNewContext('state=' + JSON.stringify(value), context);
  setState({ identity: { agentId: 'x1', ownerId: 'owner' }, tasks: [], information: [], operations: [] });
  return {
    fields,
    context,
    setState,
    storage,
    execute: (code: string) => runInNewContext(code, context),
  };
}

it.each(['setup', 'login', 'setup_required'])('renders the owner access mode %s sent by the host', async mode => {
  const f = fixture(new Map([['x-agent-token', 'old-access-token']]));
  f.context.fetch = vi.fn(async () => Response.json({ mode, authenticated: false }));
  await f.context.enterWorkbench();
  expect(f.storage.has('x-agent-token')).toBe(false);
  expect(f.fields['#login-form'].hidden).toBe(mode === 'setup_required');
  expect(f.fields['#remote-setup'].hidden).toBe(mode !== 'setup_required');
  expect(f.fields['#password-confirm'].required).toBe(mode === 'setup');
  expect(f.fields['#owner-password'].autocomplete).toBe(mode === 'setup' ? 'new-password' : 'current-password');
});

it.each(['setup', 'login'])('sends the %s password once and leaves browser authentication to the cookie', async mode => {
  const f = fixture();
  f.context.renderLogin(mode);
  f.fields['#owner-password'].value = 'my isolated web password';
  f.context.fetch = vi.fn(async () => Response.json({ ok: true }));
  f.context.refresh = vi.fn();
  if (mode === 'setup') {
    f.fields['#password-confirm'].value = 'mistyped';
    await f.context.submitOwnerPassword();
    expect(f.context.fetch).not.toHaveBeenCalled();
    expect(f.fields['#login-notice'].textContent).toContain('两次输入');
    f.fields['#password-confirm'].value = f.fields['#owner-password'].value;
  }
  await f.context.submitOwnerPassword();
  expect(f.context.fetch).toHaveBeenCalledWith('/v1/owner/' + mode, expect.objectContaining({
    method: 'POST', credentials: 'same-origin', body: JSON.stringify({ password: 'my isolated web password' }),
  }));
  expect(f.fields['#owner-password'].value).toBe('');
  expect(f.fields['#password-confirm'].value).toBe('');
  expect(f.storage.size).toBe(0);
  expect(f.context.refresh).toHaveBeenCalledOnce();
});

it('opens the workspace on refresh when the browser already has a session and signs out at the server', async () => {
  const f = fixture();
  f.context.fetch = vi.fn(async () => Response.json({ mode: 'login', authenticated: true }));
  f.context.refresh = vi.fn();
  await f.context.enterWorkbench();
  expect(f.context.refresh).toHaveBeenCalledOnce();
  await f.context.logoutOwner();
  expect(f.context.fetch).toHaveBeenCalledWith('/v1/owner/logout', expect.objectContaining({
    credentials: 'same-origin', method: 'POST',
  }));
  expect(f.execute('ownerSession')).toBeUndefined();
  expect(f.fields['#workspace'].hidden).toBe(true);
  expect(f.fields['#login-form'].hidden).toBe(false);
});

it('displays a wrong password message without entering the workspace', async () => {
  const f = fixture();
  f.execute('ownerSession=undefined');
  f.context.renderLogin('login');
  f.context.fetch = vi.fn(async () => new Response(null, { status: 401 }));
  f.context.refresh = vi.fn();
  await f.context.submitOwnerPassword();
  expect(f.context.refresh).not.toHaveBeenCalled();
  expect(f.fields['#login-notice'].textContent).toContain('密码不正确');
  expect(f.execute('ownerSession')).toBeUndefined();
});

it('discards an older request after re-login without expiring the new browser session', async () => {
  const f = fixture();
  let expire!: (response: Response) => void;
  f.context.fetch = vi.fn(() => new Promise<Response>(resolve => { expire = resolve; }));
  const oldRead = f.context.api('/v1/snapshot');
  f.execute('ownerSession={}');
  expire(new Response(null, { status: 401 }));
  await expect(oldRead).rejects.toThrow('主人身份已改变');
  expect(f.execute('ownerSession')).toBeDefined();
  f.context.fetch = vi.fn(async () => new Response(null, { status: 401 }));
  await expect(f.context.api('/v1/snapshot')).rejects.toThrow('登录已过期');
  expect(f.execute('ownerSession')).toBeUndefined();
});

function accountForm() {
  const fields = {
    currentPassword: { value: 'previous workbench password' },
    newPassword: { value: 'updated workbench password' },
    confirmation: { value: 'updated workbench password', focus: vi.fn() },
  };
  const form = { elements: fields, reset: vi.fn(), querySelector: () => ({ disabled: false }) };
  return { fields, form, event: { preventDefault: vi.fn(), currentTarget: form } };
}

it('preserves the rotated browser login when a previous snapshot returns unauthorized during a password change', async () => {
  const f = fixture();
  const { form, fields, event } = accountForm();
  f.execute('accountView={deviceRequest:0}');
  let finishChange!: (response: Response) => void;
  f.context.fetch = vi.fn(async (url: string) => {
    if (url.endsWith('/password')) return new Promise<Response>(resolve => { finishChange = resolve; });
    if (url.endsWith('/snapshot')) return new Response(null, {status:401});
    return Response.json({devices:[]});
  });
  const original = f.execute('ownerSession');
  const change = f.context.changeOwnerPassword(event);
  const oldSnapshot = expect(f.context.api('/v1/snapshot')).rejects.toThrow('主人身份已改变');
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(f.execute('ownerSession')).toBe(original);
  finishChange(Response.json({ok:true}));
  await Promise.all([change, oldSnapshot]);
  expect(f.context.fetch).toHaveBeenCalledWith('/v1/owner/password', expect.objectContaining({
    method:'POST', body:JSON.stringify({currentPassword:fields.currentPassword.value,newPassword:fields.newPassword.value}),
  }));
  expect(f.fields['#account-notice'].textContent).toBe('密码已更新。');
  expect(f.execute('ownerSession')).toBeDefined();
  expect(f.execute('ownerSession')).not.toBe(original);
  expect(form.reset).toHaveBeenCalled();
});

it('keeps the settings form available on mismatched confirmation or an incorrect current password', async () => {
  const f = fixture();
  const { form, fields, event } = accountForm();
  f.execute('accountView={deviceRequest:0}');
  const original = f.execute('ownerSession');
  f.context.fetch = vi.fn(async () => Response.json({error:'当前密码不正确。'}, {status:400}));
  fields.confirmation.value = 'typing error';
  await f.context.changeOwnerPassword(event);
  expect(f.context.fetch).not.toHaveBeenCalled();
  expect(fields.confirmation.focus).toHaveBeenCalled();
  fields.confirmation.value = fields.newPassword.value;
  await f.context.changeOwnerPassword(event);
  expect(f.fields['#account-notice'].textContent).toBe('当前密码不正确。');
  expect(f.execute('ownerSession')).toBe(original);
  expect(form.reset).not.toHaveBeenCalled();
});

it('renders the current browser without a revoke control and sends only the selected other session ID', async () => {
  const f = fixture();
  f.execute('accountView={deviceRequest:0};glyph=name=>element("span",name)');
  const current = {id:'here',label:'Windows · Edge',current:true,createdAt:null,lastSeenAt:null};
  const other = {id:'other-id',label:'Android · Chrome',current:false,createdAt:'2026-01-01T00:00:00Z',lastSeenAt:null};
  f.context.fetch = vi.fn(async (url: string) => Response.json(url.endsWith('/devices') ? {devices:[current]} : {ok:true}));
  f.context.renderLoginDevices([current, other], f.execute('accountView'));
  const [here, there] = f.fields['#account-devices'].children as Node[];
  expect(text(here)).toContain('当前设备');
  expect(text(here)).toContain('未记录');
  expect(here.children.some(child => child.tag === 'button')).toBe(false);
  await there.children.find(child => child.tag === 'button')!.listeners.get('click')!();
  expect(f.context.fetch).toHaveBeenCalledWith('/v1/owner/devices/other-id', expect.objectContaining({method:'DELETE'}));
  expect(f.fields['#account-devices'].children).toHaveLength(1);
});

it('distinguishes same-name browsers by short public login IDs while leaving a unique browser name alone', () => {
  const f = fixture();
  f.execute('accountView={deviceRequest:0};glyph=name=>element("span",name)');
  const device = {label:'Windows · Edge',current:false,createdAt:null,lastSeenAt:null};
  f.context.renderLoginDevices([
    {...device, id:'a814cdea-9dd0',current:true},
    {...device, id:'c536214f-602d'},
    {...device, label:'iPhone · Safari',id:'86421357-04ca'},
  ], f.execute('accountView'));
  const [here, other, unique] = f.fields['#account-devices'].children.map(text);
  expect(here).toContain('登录编号 a814cdea');
  expect(other).toContain('登录编号 c536214f');
  expect(other).not.toContain('c536214f-602d');
  expect(unique).not.toContain('登录编号');
});

it('uses one settings route for the sidebar, legacy links and the browser history', () => {
  const {context, fields, execute} = fixture();
  const work = Object.assign(new Node('section'), {dataset:{page:'work'}});
  const settings = Object.assign(new Node('section'), {dataset:{page:'settings'}});
  const account = Object.assign(new Node('section'), {dataset:{settingsPanel:'account'}});
  const memory = Object.assign(new Node('section'), {dataset:{settingsPanel:'memory'}});
  const content = Object.assign(new Node('main'), {scrollTop:100});
  const shortcut = new Node('button');
  const back = new Map<string, () => void>();
  Object.assign(fields, {'#settings-content':content, '#owner-account':shortcut});
  const location = {href:'https://workbench.test/?theme=light&view=memory'};
  const pushState = vi.fn((_data, _unused, href: string) => { location.href = href; });
  Object.assign(context, {
    URL, window:{location, history:{pushState}, addEventListener:(name: string, listener: () => void) => back.set(name, listener)},
    renderHeader:vi.fn(), setDrawer:vi.fn(), syncAccountPage:vi.fn(),
  });
  context.document.querySelectorAll = (selector: string) => ({
    '[data-page]':[work, settings],
    '[data-settings-panel]':[account, memory],
  }[selector] ?? []);
  context.wireSettingsNavigation();
  expect([work.hidden, settings.hidden, account.hidden, memory.hidden, content.scrollTop]).toEqual([true,false,true,false,0]);
  expect(pushState).not.toHaveBeenCalled();
  shortcut.listeners.get('click')!();
  expect(location.href).toBe('https://workbench.test/?theme=light&view=settings&section=account');
  expect(context.syncAccountPage).toHaveBeenLastCalledWith(true);
  location.href = 'https://workbench.test/?theme=light';
  back.get('popstate')!();
  expect([work.hidden, settings.hidden, execute('selectedView')]).toEqual([false,true,'work']);
  expect(context.syncAccountPage).toHaveBeenLastCalledWith(false);
  expect(pushState).toHaveBeenCalledOnce();
});

it('clears account data on leaving settings and ignores a device response from the old page', async () => {
  const f = fixture();
  const reset = vi.fn();
  f.fields['#account-password-form'] = {reset};
  let finish!: (response: Response) => void;
  f.context.fetch = vi.fn(() => new Promise<Response>(resolve => { finish = resolve; }));
  f.context.syncAccountPage(true);
  expect(f.fields['#account-device-status'].textContent).toContain('正在读取');
  f.context.syncAccountPage(false);
  finish(Response.json({devices:[{id:'stale', label:'old device'}]}));
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(reset).toHaveBeenCalledOnce();
  expect(f.fields['#account-devices'].children).toHaveLength(0);
  expect(f.fields['#account-device-status'].textContent).toBe('');
});

it('keeps rapid ordinary messages in one persistent Thread, while an explicit new conversation gets another', () => {
  const f = fixture();
  const first = f.context.newTaskSubmission('你好', 'one');
  const second = f.context.newTaskSubmission('在吗', 'two');
  expect(first.path).toBe('/v1/messages');
  expect(second.body.threadId).toBe(first.body.threadId);
  f.execute('pendingSourceIds=["one","two"];pendingSourceId="two";rememberConversation()');
  const restored = fixture(f.storage);
  expect(restored.context.ensureConversation()).toBe(first.body.threadId);
  expect(Array.from(restored.execute('pendingSourceIds'))).toEqual(['one', 'two']);
  restored.context.renderHarnessSelection = () => {};
  restored.context.setDrawer = () => {};
  restored.context.setView = () => {};
  restored.context.taskList = () => {};
  restored.context.newTask(true);
  expect(restored.context.newTaskSubmission('另一件事', 'three').body.threadId).not.toBe(first.body.threadId);
  expect(Array.from(restored.execute('pendingSourceIds'))).toEqual([]);
  const otherOwner = fixture(f.storage);
  otherOwner.setState({ identity: { agentId: 'x1', ownerId: 'another-owner' }, tasks: [] });
  expect(otherOwner.context.ensureConversation()).not.toBe(first.body.threadId);
});

it('keeps the external Thread reference after normalization and invalidates stale submissions on view, credential or identity changes', () => {
  const f = fixture();
  const externalRef = f.context.ensureConversation();
  const current = f.context.submissionContext();
  f.setState({
    identity: { agentId: 'x1', ownerId: 'owner' },
    tasks: [{ id: 'task', threadId: 'canonical-server-thread' }],
    information: [
      { id: 'info', taskId: 'task', threadId: 'canonical-server-thread', originalThreadRef: externalRef },
    ],
  });
  f.execute('currentTask="task"');
  expect(f.context.ensureConversation()).toBe(externalRef);
  expect(f.context.newTaskSubmission('追加对话', 'followup', 'task').body.threadId).toBe(externalRef);
  expect(current()).toBe(true);
  f.execute('conversationEpoch++');
  expect(current()).toBe(false);
  const beforeLogout = f.context.submissionContext();
  f.execute('ownerSession=undefined');
  expect(beforeLogout()).toBe(false);
  f.execute('ownerSession={}');
  f.execute('conversationEpoch++');
  expect(beforeLogout()).toBe(false);
  const beforeIdentityChange = f.context.submissionContext();
  f.setState({ identity: { agentId: 'another-agent', ownerId: 'other' }, tasks: [] });
  f.context.ensureConversation();
  expect(beforeIdentityChange()).toBe(false);
  expect(f.execute('currentTask')).toBeUndefined();
  expect(f.execute('currentTaskDetail')).toBeUndefined();
});

it('clears the composer binding and old transcript on logout before another identity without a saved Task logs in', () => {
  const f = fixture();
  f.context.ensureConversation();
  f.setState({
    identity: { agentId: 'x1', ownerId: 'owner' },
    tasks: [{ id: 'old-task', threadId: 'old-thread' }],
  });
  f.execute(
    'currentTask="old-task";currentTaskDetail={task:{id:"old-task"}};pendingSourceIds=["old-source"]',
  );
  f.fields['#message-form'].elements.namedItem('taskId').value = 'old-task';
  f.fields['#task-detail'].append(Object.assign(new Node('p'), { textContent: 'Old private transcript' }));
  f.fields['#task-detail'].hidden = false;
  f.fields['#composer-context'].hidden = false;
  f.context.showLogin();
  expect(f.fields['#message-form'].elements.namedItem('taskId').value).toBe('');
  expect(f.fields['#task-detail'].children).toHaveLength(0);
  expect(f.fields['#task-detail'].hidden).toBe(true);
  expect(f.fields['#composer-context'].hidden).toBe(true);
  expect(f.fields['#empty-state'].hidden).toBe(false);
  f.setState({ identity: { agentId: 'another-agent', ownerId: 'another-owner' }, tasks: [] });
  f.context.ensureConversation();
  expect(f.execute('currentTask')).toBeUndefined();
  expect(f.execute('currentTaskDetail')).toBeUndefined();
  expect(f.fields['#message-form'].elements.namedItem('taskId').value).toBe('');
  expect(f.context.newTaskSubmission('新身份消息', 'new-source').body.taskId).toBeUndefined();
  expect(text(f.fields['#task-detail'])).not.toContain('Old private transcript');
});

it('shows both saved messages before asynchronous attribution and then opens their real Task', async () => {
  const f = fixture();
  const threadId = f.context.ensureConversation();
  f.execute('pendingSourceIds=["one","two"];pendingSourceId="two"');
  const information = ['你好', '<img src=x onerror=globalThis.pwned=true>'].map((value, index) => ({
    id: 'info-' + index,
    sourceId: index ? 'two' : 'one',
    text: value,
    threadId,
    actorId: 'owner',
    status: 'received',
    createdAt: `2026-11-12T00:00:0${index}.000Z`,
  }));
  let snapshot: any = {
    identity: { agentId: 'x1', ownerId: 'owner' },
    tasks: [],
    information,
    operations: [],
  };
  f.context.api = async () => snapshot;
  f.context.render = () => {};
  f.context.notify = () => {};
  await f.context.refresh();
  expect(f.fields['#task-detail'].hidden).toBe(false);
  expect(f.fields['#empty-state'].hidden).toBe(true);
  const content = text(f.fields['#task-detail']);
  expect(content).toContain('你好');
  expect(content).toContain(information[1].text);
  expect(content).toContain('中控正在关联任务并安排 Worker');
  expect(f.context.pwned).toBeUndefined();
  const opened = vi.fn(async (id: string) => {
    f.execute('currentTask=' + JSON.stringify(id));
  });
  f.context.showTask = opened;
  f.context.bindTaskComposer = () => {};
  snapshot = {
    ...snapshot,
    information: information.map((info) => ({ ...info, taskId: 'task-one', status: 'bound' })),
  };
  f.context.renderTask = () => {};
  f.context.renderInspector = () => {};
  f.context.renderHeader = () => {};
  await f.context.refresh();
  expect(opened).toHaveBeenCalledWith('task-one', false);
});

it('renders genuine routing errors and historical dispositions instead of silently dropping messages', () => {
  const f = fixture();
  const info = { id: 'source', status: 'received' };
  f.setState({
    operations: [
      {
        kind: 'information.decide',
        payload: { informationId: 'source' },
        state: 'failed',
        lastError: 'Model service unavailable',
      },
    ],
  });
  expect(f.context.informationFeedback(info)).toContain('Model service unavailable');
  f.setState({ operations: [] });
  expect(
    f.context.informationFeedback({
      ...info,
      status: 'ignored',
      decisionReason: 'Historical non-task decision',
    }),
  ).toContain('Historical non-task decision');
});

it('joins pending sources by the owner identity so a peer reusing a source ID cannot select another Task', () => {
  const f = fixture();
  f.context.ensureConversation();
  f.execute('pendingSourceIds=["shared-id"];pendingSourceId="shared-id"');
  f.setState({
    identity: { agentId: 'x1', ownerId: 'owner' },
    information: [
      {
        id: 'peer-info',
        actorId: 'peer',
        sourceId: 'shared-id',
        text: 'Peer-only text',
        threadId: 'thread',
        taskId: 'peer-task',
      },
      {
        id: 'owner-info',
        actorId: 'owner',
        sourceId: 'shared-id',
        text: 'Owner original',
        threadId: 'thread',
        status: 'received',
      },
    ],
  });
  expect(f.context.ownerInformation('shared-id').id).toBe('owner-info');
  expect(f.context.awaitingInformation().taskId).toBeUndefined();
  f.context.renderPendingInformation();
  expect(text(f.fields['#task-detail'])).toContain('Owner original');
  expect(text(f.fields['#task-detail'])).not.toContain('Peer-only text');
});

it('keeps an earlier delivered Worker result ordered and hides later reports until delivery', () => {
  const f = fixture();
  const result = { assignmentId: 'first', text: '你好，已经收到你的消息。', artifacts: [] };
  const rows = f.context.taskTimeline({
    task: { status: 'running', result, createdAt: '2026-11-12T00:00:00Z' },
    inputs: [
      { id: 'one', text: '你好', createdAt: '2026-11-12T00:00:00Z' },
      { id: 'two', text: '我刚才说了什么', createdAt: '2026-11-12T00:00:02Z' },
    ],
    assignments: [
      {
        id: 'first',
        execution: {
          id: 'first',
          report: { outcome: 'result', ...result },
          updatedAt: '2026-11-12T00:00:05Z',
        },
      },
      { id: 'second', execution: { id: 'second', state: 'running', updatedAt: '2026-11-12T00:00:03Z' } },
    ],
    assessments: [{ assignmentId: 'first', outcome: 'pass', createdAt: '2026-11-12T00:00:01Z' }],
    deliveredResults: [
      {
        assignmentId: 'first',
        text: result.text,
        acceptedAt: '2026-11-12T00:00:01Z',
        deliveryState: 'acknowledged',
      },
    ],
  });
  expect(Array.from(rows, (row: any) => row.kind)).toEqual(['input', 'result', 'input']);
  expect(rows[1]).toMatchObject({ text: result.text, artifacts: [] });
  expect(rows.filter((row: any) => row.kind === 'result')).toHaveLength(1);
  const unaccepted = f.context.taskTimeline({
    task: { result: { assignmentId: 'new', text: 'Candidate answer' } },
    assignments: [
      {
        id: 'new',
        execution: {
          id: 'new',
          report: { outcome: 'result', readyReported: true, text: 'Candidate answer' },
        },
      },
    ],
    assessments: [{ assignmentId: 'new', outcome: 'pass' }],
    deliveredResults: [{ assignmentId: 'new', text: 'Candidate answer', deliveryState: 'queued' }],
  });
  expect(unaccepted).toHaveLength(0);
});

it('renders each dispatched reply with its own artifact and source projection', () => {
  const f = fixture();
  // Each delivery records the artifact and evidence from its own dispatch.
  const chinese = {
    assignmentId: 'chinese-assignment',
    replyId: 'native-chinese',
    text: '中文会议通知。',
    artifacts: [{ id: 'artifact-chinese', name: 'notice-zh.md', assignmentId: 'chinese-assignment' }],
    evidenceRefs: [{ id: 'source-chinese', kind: 'source' }],
    completedAt: '2026-11-16T00:00:03Z',
    deliveryState: 'acknowledged',
  };
  const english = {
    assignmentId: 'english-assignment',
    replyId: 'native-english',
    text: 'English meeting notice.',
    artifacts: [{ id: 'artifact-english', name: 'notice-en.md', assignmentId: 'english-assignment' }],
    evidenceRefs: [{ id: 'source-english', kind: 'source' }],
    completedAt: '2026-11-16T00:00:04Z',
    deliveryState: 'acknowledged',
  };
  const rows = f.context.taskTimeline({
    task: { id: 'task', status: 'completed', result: english, completedAt: english.completedAt },
    inputs: [
      { id: 'm1', text: '写一版中文通知。', createdAt: '2026-11-16T00:00:00Z' },
      { id: 'm2', text: '再给我一版英文。', createdAt: '2026-11-16T00:00:02Z' },
    ],
    assignments: [chinese, english].map((reply) => ({
      id: reply.assignmentId,
      execution: {
        id: reply.assignmentId,
        state: 'result',
        report: { outcome: 'result', ...reply },
        updatedAt: reply.completedAt,
      },
    })),
    deliveredResults: [chinese, english],
    acceptedResults: [chinese, english],
  });
  const replies = Array.from(rows, (row: any) => row).filter((row: any) => row.kind === 'result');
  expect(replies).toHaveLength(2);
  expect(replies.map((row: any) => [row.replyId, row.text])).toEqual([
    ['native-chinese', chinese.text],
    ['native-english', english.text],
  ]);
  expect(Array.from(replies[0].artifacts, (artifact: any) => artifact.id)).toEqual(['artifact-chinese']);
  expect(Array.from(replies[1].artifacts, (artifact: any) => artifact.id)).toEqual(['artifact-english']);
  expect(Array.from(replies[0].evidenceRefs, (ref: any) => ref.id)).toEqual(['source-chinese']);
  expect(Array.from(replies[1].evidenceRefs, (ref: any) => ref.id)).toEqual(['source-english']);
  expect(Array.from(rows, (row: any) => row.kind)).toEqual(['input', 'input', 'result', 'result']);
});

it('keeps two delivered replies with identical text distinct across dispatches', () => {
  const f = fixture();
  const repeatedText = f.context.taskTimeline({
    task: { status: 'completed', result: { assignmentId: 'b', replyId: 'b', text: 'OK' } },
    assignments: ['a', 'b'].map((id) => ({
      id,
      execution: { id, report: { outcome: 'result', replyId: id, text: 'OK' } },
    })),
    deliveredResults: [
      { assignmentId: 'a', replyId: 'a', text: 'OK', deliveryState: 'acknowledged' },
      { assignmentId: 'b', replyId: 'b', text: 'OK', deliveryState: 'acknowledged' },
    ],
  });
  expect(Array.from(repeatedText, (row: any) => row.replyId)).toEqual(['a', 'b']);
});
