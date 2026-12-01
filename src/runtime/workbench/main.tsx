import { Activity, Bell, ChevronDown, CircleAlert, ClipboardList, FileText, History, Inbox, Menu, MessageSquare, PanelLeftClose, PanelLeftOpen, PanelRight, RotateCw, Search, Settings2, SquarePen, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { Task } from '../../kernel/tasks/types.js';
import { errorText, localId, request, sessionExpiredEvent } from './api.js';
import { Chat } from './chat.js';
import { AgendaInbox } from './agenda.js';
import { conversationMessages, type PendingMessage } from './conversation.js';
import { harnessNames, ownerAttention, taskStatus, taskTitle, shortTime, type SettingsSection, type Snapshot, type TaskDetail } from './models.js';
import { Settings } from './settings.js';
import { Attention, Notices, TaskDetails } from './task-tools.js';
import { WorkerTranscript } from './worker-transcript.js';
import { WorkbenchMark } from './agent-logo.js';
import { UnreadCompletion, useMarkCompletionRead } from './task-read.js';

const categories: [SettingsSection, string][] = [
  ['account', '账户与安全'], ['models', '中控模型'], ['workers', 'Worker 预设'], ['devices', '执行设备'],
  ['workspaces', '项目工作区'], ['contacts', '联系人与策略'], ['automation', '主动观察'], ['memory', '长期记忆'],
];

interface OwnerStatus { mode: 'setup' | 'login' | 'setup_required'; authenticated: boolean }
type View = { page: 'work'; taskId?: string; threadId?: string } | { page: 'settings'; section: SettingsSection } | { page: 'records' };
type Drawer = 'inbox' | 'feedback' | 'task';

function readView(): View {
  const params = new URLSearchParams(location.search);
  const view = params.get('view');
  if (view === 'settings' || view === 'contacts' || view === 'memory') {
    const requested = view === 'settings' ? params.get('section') : view;
    return { page: 'settings', section: categories.find(([section]) => section === requested)?.[0] ?? 'account' };
  }
  if (view === 'records') return { page: 'records' };
  const taskId = params.get('task') || undefined;
  return { page: 'work', taskId, threadId: params.get('thread') || undefined };
}

function pathForView(view: View): string {
  const params = new URLSearchParams();
  if (view.page !== 'work') params.set('view', view.page);
  if (view.page === 'work' && view.taskId) params.set('task', view.taskId);
  if (view.page === 'work' && !view.taskId && view.threadId) params.set('thread', view.threadId);
  if (view.page === 'settings') params.set('section', view.section);
  return params.size ? '/?' + params : '/';
}

function ReplyBadge() {
  return <span className="task-needs-reply">需要回复</span>;
}

function Login({ status, error, onRetry, onSignIn }: {
  status: OwnerStatus | undefined;
  error: string;
  onRetry: () => void;
  onSignIn: (password: string) => Promise<void>;
}) {
  const [failure, setFailure] = useState('');
  const [saving, setSaving] = useState(false);
  const setup = status?.mode === 'setup';
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const password = String(fields.get('password') ?? '');
    if (setup && fields.get('confirmation') !== password) {
      setFailure('两次输入的密码不同。');
      return;
    }
    setSaving(true);
    setFailure('');
    try { await onSignIn(password); }
    catch (caught) { setFailure(errorText(caught)); }
    finally { setSaving(false); }
  }
  return <main className="login-page">
    <section className="login-card">
      <WorkbenchMark alt="X-Agent" />
      <h1>{setup ? '设置工作台密码' : '登录 X-Agent'}</h1>
      {status?.mode === 'setup_required' ? <p className="muted">请在部署环境中设置 <code>X_AGENT_OWNER_PASSWORD</code>，再刷新此页。</p> :
        status ? <form id="login-form" className="form-stack" onSubmit={submit}>
          <label className="field">工作台密码<input id="owner-password" name="password" type="password" autoComplete={setup ? 'new-password' : 'current-password'} minLength={setup ? 12 : undefined} maxLength={256} required autoFocus /></label>
          {setup && <label className="field">确认密码<input id="password-confirm" name="confirmation" type="password" autoComplete="new-password" minLength={12} maxLength={256} required /></label>}
          {setup && <p className="muted">至少 12 个字符。</p>}
          {(failure || error) && <p className="error" role="alert">{failure || error}</p>}
          <button className="button primary" type="submit" disabled={saving}>{setup ? '设置密码并进入' : '登录'}</button>
        </form> : <p className="muted" role="status">{error || '正在连接工作台…'}</p>}
      {(!status && error || status?.mode === 'setup_required') &&
        <button className="button" type="button" onClick={onRetry}>刷新</button>}
    </section>
  </main>;
}

type WorkerChoice = { presetId: string; harness: string; agentProfileId: string; nodeId: string; workspaceId: string };
const newChoice: WorkerChoice = { presetId: '', harness: '', agentProfileId: '', nodeId: '', workspaceId: '' };

function WorkerOptions({ snapshot, choice, select }: {
  snapshot: Snapshot; choice: WorkerChoice; select: (choice: WorkerChoice) => void;
}) {
  const devices = snapshot.nodes.filter(node => node.roles.includes('harness') && node.harnesses.includes(choice.harness));
  const profiles = [...new Set(devices.flatMap(node => (node.agentProfiles ?? [])
    .filter(profile => (profile.harness ?? 'pi') === choice.harness).map(profile => profile.id)))];
  const candidates = devices.filter(node => !choice.agentProfileId || node.agentProfiles?.some(profile => profile.id === choice.agentProfileId && (profile.harness ?? 'pi') === choice.harness));
  const selectedNode = choice.nodeId || snapshot.workerPresets.find(preset => preset.id === choice.presetId)?.nodeId;
  const workspaces = snapshot.workspaces.filter(workspace => workspace.access === 'write' && (!selectedNode || workspace.nodeId === selectedNode));
  return <details id="worker-selection" className="worker-options">
    <summary><Settings2 size={16} /> 执行选项 <ChevronDown size={14} /></summary>
    <div className="field-grid">
      <label className="field">Worker 预设<select id="worker-preset" value={choice.presetId} onChange={event => select({ ...newChoice, presetId: event.target.value })}>
        <option value="">不指定</option>{snapshot.workerPresets.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>
      {!choice.presetId && <>
        <label className="field">Agent<select id="worker-harness" value={choice.harness} onChange={event => select({ ...choice, harness: event.target.value, nodeId: '', agentProfileId: '' })}>
          <option value="">自动分配</option>{['pi', 'dsh', 'codex', 'claude'].map(harness => (
            <option key={harness} value={harness} disabled={!snapshot.nodes.some(node => node.roles.includes('harness') && node.harnesses.includes(harness))}>{harnessNames[harness]}</option>))}
        </select></label>
        {choice.harness && <>
          <label className="field">运行配置<select id="worker-profile" value={choice.agentProfileId} onChange={event => select({ ...choice, agentProfileId: event.target.value, nodeId: '', workspaceId: '' })}>
            <option value="">使用默认配置</option>{profiles.map(profile => <option key={profile}>{profile}</option>)}
          </select></label>
          <label className="field">执行设备<select id="worker-node" value={choice.nodeId} onChange={event => select({ ...choice, nodeId: event.target.value, workspaceId: '' })}>
            <option value="">自动选择</option>{candidates.map(node => <option key={node.id} value={node.id}>{node.id}{node.online === false ? ' · 离线' : ''}</option>)}
          </select></label>
        </>}
      </>}
      {workspaces.length > 0 && <label className="field">项目工作区<select id="worker-workspace" value={choice.workspaceId} onChange={event => select({ ...choice, workspaceId: event.target.value })}>
        <option value="">自动选择</option>{workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
      </select></label>}
    </div>
  </details>;
}

function Workbench({ onSignOut }: { onSignOut: () => Promise<void> }) {
  const [view, setView] = useState(readView);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [needsModel, setNeedsModel] = useState(false);
  const [modelRevision, setModelRevision] = useState(0);
  useEffect(() => {
    const abort = new AbortController();
    void request<{needsSetup:boolean}>('/v1/owner/models/status', {signal: abort.signal})
      .then(result => { if (!abort.signal.aborted) setNeedsModel(result.needsSetup); }).catch(() => {});
    return () => abort.abort();
  }, [modelRevision]);
  const [detail, setDetail] = useState<TaskDetail>();
  const [thread, setThread] = useState(localId);
  const [pending, setPending] = useState<PendingMessage[]>([]);
  const [query, setQuery] = useState('');
  const [choice, select] = useState<WorkerChoice>(newChoice);
  const [sidebar, showSidebar] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [drawer, setDrawer] = useState<Drawer>();
  const [workerView, setWorkerView] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const snapshotRead = useRef(0);
  const taskRead = useRef(0);
  const taskId = view.page === 'work' ? view.taskId : undefined;
  const latest = useRef({ view, thread });
  latest.current = { view, thread };
  const currentDetail = detail?.task.id === taskId ? detail : undefined;
  // The open conversation polls separately from the task list. Its title, row
  // and reply avatar should all describe the same task state as its messages.
  const currentTask = currentDetail?.task ?? snapshot?.tasks.find(task => task.id === taskId);
  const threadId = currentTask?.threadId ?? (view.page === 'work' ? view.threadId : undefined) ?? thread;
  const attention = useMemo(() => ownerAttention(snapshot), [snapshot]);
  useMarkCompletionRead(snapshot?.identity, workerView ? undefined : currentDetail?.task);

  const reload = useCallback(async () => {
    const index = ++snapshotRead.current;
    const next = await request<Snapshot>('/v1/snapshot');
    if (index === snapshotRead.current) setSnapshot(next);
  }, []);
  const loadTask = useCallback(async (id: string, signal?: AbortSignal) => {
    const index = ++taskRead.current;
    const next = await request<TaskDetail>('/v1/tasks/' + encodeURIComponent(id), { signal });
    if (!signal?.aborted && index === taskRead.current &&
      latest.current.view.page === 'work' && latest.current.view.taskId === id) setDetail(next);
  }, []);

  function openView(next: View) {
    const path = pathForView(next);
    if (path !== location.pathname + location.search) history.pushState(null, '', path);
    latest.current = { ...latest.current, view: next };
    setView(next);
    setWorkerView(false);
    setDrawer(undefined);
    showSidebar(false);
  }

  function newTask() {
    const nextThread = localId();
    latest.current = { ...latest.current, thread: nextThread };
    setThread(nextThread);
    select(newChoice);
    openView({ page: 'work' });
  }

  useEffect(() => {
    let alive = true;
    let timer: number;
    const poll = async () => {
      try {
        await reload();
        if (alive) setError('');
      } catch (caught) {
        if (alive && !(caught instanceof DOMException && caught.name === 'AbortError')) setError(errorText(caught));
      } finally {
        if (alive) timer = window.setTimeout(poll, 1600);
      }
    };
    void poll();
    return () => { alive = false; window.clearTimeout(timer); snapshotRead.current++; };
  }, [reload]);

  useEffect(() => {
    if (!taskId) return;
    const controller = new AbortController();
    let timer: number;
    const poll = async () => {
      try { await loadTask(taskId, controller.signal); }
      catch (caught) { if (!controller.signal.aborted && !(caught instanceof DOMException && caught.name === 'AbortError')) setError(errorText(caught)); }
      finally { if (!controller.signal.aborted) timer = window.setTimeout(poll, 1300); }
    };
    void poll();
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [taskId, loadTask]);

  useEffect(() => {
    const restore = () => { setView(readView()); setWorkerView(false); setDrawer(undefined); showSidebar(false); };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  }, []);

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        newTask();
      } else if (event.key === 'Escape') { setDrawer(undefined); showSidebar(false); }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, []);

  useEffect(() => {
    if (view.page !== 'work' || view.taskId || !snapshot || attention.threadIds.has(threadId)) return;
    const matching = snapshot.information.filter(info => (info.threadId === threadId || info.originalThreadRef === threadId) &&
      info.actorId === snapshot.identity.ownerId).at(-1);
    if (matching?.taskId) openView({ page: 'work', taskId: matching.taskId });
  }, [view, snapshot, threadId, attention]);

  useEffect(() => {
    if (!snapshot) return;
    const recorded = new Set(snapshot.information.map(info => info.sourceId));
    setPending(previous => previous.some(message => recorded.has(message.sourceId))
      ? previous.filter(message => !recorded.has(message.sourceId)) : previous);
  }, [snapshot]);

  const act = useCallback(async (path: string, body: unknown = {}) => {
    await request(path, { body });
    await reload();
    if (taskId) await loadTask(taskId);
  }, [loadTask, reload, taskId]);

  const messages = useMemo(() => snapshot ? conversationMessages(snapshot, threadId, currentDetail, pending, act) : [],
    [snapshot, threadId, currentDetail, pending, act]);

  async function send(text: string) {
    if (!snapshot || sending) return;
    const sourceId = localId();
    const input = { sourceId, threadId, text, createdAt: new Date().toISOString() };
    setPending(previous => [...previous, input]);
    setSending(true);
    let receipt: { id?: string; information?: { taskId?: string } };
    const configuration = Object.fromEntries(Object.entries(choice).filter(([, value]) => value));
    const pinned = !taskId && Object.keys(configuration).length > 0;
    try {
      receipt = await request(pinned ? '/v1/tasks' : '/v1/messages', { body: {
        sourceId, text, threadId,
        ...(taskId ? { taskId, followup: true } : pinned ? configuration : {}),
      } });
    } catch (caught) {
      setPending(previous => previous.filter(message => message.sourceId !== sourceId));
      throw caught;
    } finally { setSending(false); }
    const assigned = pinned ? receipt?.id : receipt?.information?.taskId;
    const destination = latest.current.view;
    if (!taskId && destination.page === 'work' && !destination.taskId &&
        (destination.threadId ?? latest.current.thread) === threadId) {
      if (assigned) openView({ page: 'work', taskId: assigned });
      else if (!destination.threadId) openView({ page: 'work', threadId });
    }
    void reload().catch(() => {});
  }

  const listedTasks = (snapshot?.tasks ?? []).map(task => task.id === currentTask?.id ? currentTask : task);
  const hasRunningTask = listedTasks.some(task => task.status === 'running');
  const tasks = listedTasks.sort((first, second) => second.updatedAt.localeCompare(first.updatedAt))
    .filter(task => (taskTitle(task) + ' ' + task.goal).toLowerCase().includes(query.trim().toLowerCase()));
  const taskThreads = new Set(snapshot?.tasks.map(task => task.threadId));
  const distinctThreads = new Map<string, string>();
  for (const info of snapshot?.information ?? []) {
    if (info.actorId === snapshot?.identity.ownerId && !info.taskId && (info.status === 'answered' || !taskThreads.has(info.threadId) || attention.threadIds.has(info.threadId)) && !distinctThreads.has(info.threadId))
      distinctThreads.set(info.threadId, info.text.split('\n')[0]);
  }
  const looseThreads = [...distinctThreads].reverse().filter(([, value]) => value.toLowerCase().includes(query.trim().toLowerCase()));
  const unseen = snapshot?.feedback?.notices.filter(item => !item.readAt).length ?? 0;
  const requests = attention.decisions.length + attention.clarifications.length + (snapshot?.agendaInbox?.length ?? 0);
  const awaitingRouting = pending.some(message => message.threadId === threadId) || snapshot?.information.some(info =>
    info.status === 'received' && (info.threadId === threadId || info.originalThreadRef === threadId));
  const title = view.page === 'records' ? '运行记录' : view.page === 'settings' ? '设置' : (currentTask ? taskTitle(currentTask) : '新任务');
  function taskRow(task: Task) {
    const needsReply = attention.taskIds.has(task.id);
    return <button type="button" key={task.id} data-task-id={task.id} className="task-row" aria-current={task.id === taskId ? 'page' : undefined}
      title={needsReply ? '需要回复' : taskStatus[task.status]} onClick={() => openView({ page: 'work', taskId: task.id })}>
      <ClipboardList size={16} aria-hidden="true" />
      <span className="task-row-content">
        <span className="task-row-title">{taskTitle(task)}</span>
        <time dateTime={task.updatedAt}>{shortTime(task.updatedAt)}</time>
      </span>
      {needsReply ? <ReplyBadge /> :
        task.status === 'running' ? <i className="task-running" role="img" aria-label="运行中" /> :
        task.status === 'completed' && snapshot ? <UnreadCompletion task={task} identity={snapshot.identity} /> :
        task.status === 'failed' ? <CircleAlert className="task-failed" size={14} role="img" aria-label="失败" /> : null}
    </button>;
  }

  return <div className={'workbench' + (sidebarCollapsed ? ' sidebar-collapsed' : '')}>
    {sidebar && <button className="sidebar-scrim" aria-label="关闭导航" onClick={() => showSidebar(false)} />}
    <aside className={'sidebar' + (sidebar ? ' mobile-open' : '')} aria-label="主导航">
      <div className="sidebar-brand">
        <WorkbenchMark compact working={hasRunningTask} alt={hasRunningTask ? '有任务正在运行' : ''} /><strong>X-Agent</strong>
        <button className="icon-button desktop-toggle" aria-label="折叠侧栏" title="折叠侧栏" onClick={() => setSidebarCollapsed(true)}><PanelLeftClose size={17} /></button>
        <button className="icon-button mobile-toggle" aria-label="关闭导航" onClick={() => showSidebar(false)}><X size={19} /></button>
      </div>
      <button id="new-task" className="new-task" aria-keyshortcuts="Control+K Meta+K" onClick={newTask}><SquarePen size={17} />新任务</button>
      <label className="task-search"><Search size={17} /><input id="task-search" aria-label="搜索任务" placeholder="搜索任务" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <div className="sidebar-history" id="tasks"><h2>最近工作</h2>{tasks.map(taskRow)}
        {looseThreads.map(([id, label]) => <button type="button" key={id} className="task-row"
          aria-current={view.page === 'work' && view.threadId === id ? 'page' : undefined}
          onClick={() => openView({ page: 'work', threadId: id })}><ClipboardList size={16} aria-hidden="true" /><span className="task-row-title">{label}</span>
          {attention.threadIds.has(id) && <ReplyBadge />}</button>)}
        {snapshot && !tasks.length && !looseThreads.length && <p className="muted">{query ? '没有匹配的工作' : '暂无工作'}</p>}
      </div>
      <nav className="sidebar-bottom" aria-label="管理">
        <button aria-current={view.page === 'records' ? 'page' : undefined} onClick={() => openView({ page: 'records' })}><History size={17} />运行记录</button>
        <button aria-current={view.page === 'settings' ? 'page' : undefined} onClick={() => openView({ page: 'settings', section: 'account' })}><Settings2 size={17} />设置</button>
      </nav>
    </aside>
    <main className="workspace-main">
      <header className="topbar">
        <button className="icon-button mobile-toggle" aria-label="打开导航" onClick={() => showSidebar(true)}><Menu size={20} /></button>
        {sidebarCollapsed && <button className="icon-button desktop-toggle" aria-label="展开侧栏" onClick={() => setSidebarCollapsed(false)}><PanelLeftOpen size={20} /></button>}
        <h1 title={title}>{title}</h1>
        {currentTask && <span className="task-status" data-status={currentTask.status}>{taskStatus[currentTask.status]}</span>}
        <div className="topbar-actions">
          {currentTask && <button className="icon-button" aria-label="任务详情" title="任务详情" onClick={() => setDrawer(drawer === 'task' ? undefined : 'task')}><PanelRight size={19} /></button>}
          <button className="icon-button counter-icon" aria-label="运行提示" title="运行提示" onClick={() => setDrawer('feedback')}><Bell size={18}/>{unseen > 0 && <b>{unseen}</b>}</button>
          <button className="icon-button counter-icon" aria-label="待办事项" title="待办事项" onClick={() => setDrawer('inbox')}><Inbox size={19}/>{requests > 0 && <b>{requests}</b>}</button>
        </div>
      </header>
      {error && <div className="connection-notice" role="alert"><CircleAlert size={16} />{error}<button className="icon-button" aria-label="重新加载" onClick={() => void reload().catch(caught => setError(errorText(caught)))}><RotateCw size={15} /></button></div>}
      {!snapshot ? <div className="center-state" role="status">正在加载工作台…</div> :
        view.page === 'settings' ? <div className="settings-layout">
          <nav className="settings-navigation" aria-label="设置分类">{categories.map(([section, text]) => (
            <button key={section} aria-current={view.section === section ? 'page' : undefined} onClick={() => openView({ page: 'settings', section })}>{text}</button>
          ))}</nav>
          <div className="settings-content" key={view.section}>
            <Settings section={view.section} snapshot={snapshot} reload={reload} onModelSaved={() => setModelRevision(n => n + 1)} />
            {view.section === 'account' && <div className="settings-account-actions"><button id="logout" className="button" onClick={() => void onSignOut().catch(caught => setError(errorText(caught)))}>退出登录</button></div>}
          </div>
        </div> : view.page === 'records' ? <Records snapshot={snapshot} act={act} /> : <>
          {!currentTask && needsModel && <div className="connection-notice model-setup" role="status">
            先为中控连接一个模型，即可开始接单。<button className="button" onClick={() => openView({page:'settings',section:'models'})}>设置中控模型</button>
          </div>}
          {currentTask && <div className="view-toolbar">
            <div className="view-tabs" role="group" aria-label="任务视角切换">
              <button id="task-normal-view" aria-pressed={!workerView} onClick={() => setWorkerView(false)}><ClipboardList size={15} aria-hidden="true"/>Task 视角</button>
              <button id="task-worker-view" aria-pressed={workerView} onClick={() => setWorkerView(true)}><Activity size={15} aria-hidden="true"/>中控视角</button>
            </div>
          </div>}
          <div className="chat-slot">
            <Chat
              key={threadId}
              threadId={threadId}
              messages={messages}
              task={currentTask}
              hasRunningTask={hasRunningTask}
              busy={sending}
              onSend={send}
              onShowObservations={() => openView({ page: 'settings', section: 'automation' })}
              composerControls={!currentTask ? <WorkerOptions snapshot={snapshot} choice={choice} select={select}/> : undefined}
              awaitingRouting={messages.length > 0 && !currentTask && awaitingRouting}
              workerContent={workerView && taskId ? <WorkerTranscript key={taskId} taskId={taskId} detail={currentDetail} /> : undefined}
            />
          </div>
        </>}
      {drawer && snapshot && <div className="drawer-layer">
        <button className="drawer-scrim" onClick={() => setDrawer(undefined)} aria-label="关闭侧栏"/>
        <section className="drawer" aria-label={drawer === 'task' ? '任务详情' : drawer === 'feedback' ? '运行提示' : '待办事项'}>
          <header><h2>{drawer === 'task' ? '任务详情' : drawer === 'feedback' ? '运行提示' : '待办事项'}</h2>
            <button className="icon-button" aria-label="关闭" onClick={() => setDrawer(undefined)}><X size={19} /></button></header>
          <div className="drawer-content">
            {drawer === 'task' && currentDetail && <TaskDetails detail={currentDetail} snapshot={snapshot} act={act} />}
            {drawer === 'feedback' && <Notices snapshot={snapshot} act={act} onTask={id => openView({ page: 'work', taskId: id })}/>}
            {drawer === 'inbox' && <Attention decisions={attention.decisions} clarifications={attention.clarifications} otherItems={snapshot.agendaInbox?.length} act={act} onTask={id => openView({ page: 'work', taskId: id })}/>}
            {drawer === 'inbox' && <AgendaInbox items={snapshot.agendaInbox ?? []} reload={reload}/>}
          </div>
        </section>
      </div>}
    </main>
  </div>;
}

function Records({ snapshot, act }: { snapshot: Snapshot; act: (path: string, body?: unknown) => Promise<void> }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const coordinator = snapshot.coordinator;
  const main = coordinator?.sessions.find(session => session.scopeKey === 'owner-main');
  const reviews = [...(coordinator?.events ?? [])].filter(event => event.summary || event.error).reverse().slice(0, 8);
  const actions = [...(coordinator?.actions ?? [])].reverse().slice(0, 8);
  const actionLabels = { notice_owner: '通知主人', add_input: '补充输入', schedule_followup: '安排跟进', request_decision: '请求决定' };
  const eventLabels = {
    execution_start_queued: '等待派工', execution_started: '已启动', execution_event: '原生会话事件', execution_report: 'Worker 汇报',
    execution_uncertain: '执行状态待核对', execution_stop: '执行停止', execution_migrated: '执行位置变更', execution_input: '输入投递', execution_work: '后台工作',
  };
  const title = (id: string | undefined) => {
    const task = snapshot.tasks.find(task => task.id === id);
    return task ? taskTitle(task) : undefined;
  };
  return <div className="records-page">
    <section>
      <header className="section-heading"><h2>中控协调</h2>
        <button className="button" disabled={busy || !coordinator?.enabled} onClick={async () => {
          setError(''); setBusy(true);
          try { await act('/v1/coordinator/review'); }
          catch (caught) { setError(errorText(caught)); }
          finally { setBusy(false); }
        }}>发起协调</button>
      </header>
      {error && <p className="error" role="alert">{error}</p>}
      <p className="muted">{!coordinator?.enabled ? '中控未启用' : main ? { thinking: '正在协调', idle: '等待事件', failed: '上次协调未完成' }[main.state] : '等待首次协调'}</p>
      {reviews.map(event => <details className="record" key={event.id}>
        <summary><MessageSquare size={16} /><span>{title(event.taskId) ?? '全局协调'}</span><time>{shortTime(event.completedAt ?? event.createdAt)}</time></summary>
        <p>{event.summary || '本次协调未完成'}</p>
      </details>)}
      {actions.map(action => <details className="record" key={action.id}>
        <summary><FileText size={16} /><span>{actionLabels[action.kind]} · {action.status === 'applied' ? '已应用' : '未应用'}</span><time>{shortTime(action.createdAt)}</time></summary>
        <p>{action.reason}</p>
      </details>)}
    </section>
    <section><h2>活动</h2>
      {!snapshot.events.length && <p className="muted">暂无活动</p>}
      {snapshot.events.slice().reverse().slice(0, 150).map(({ id, fact, state }) => <details className="record" key={id}>
        <summary><FileText size={16} /><span>{eventLabels[fact.type]}</span><time>{shortTime(fact.at)}</time></summary>
        <p>{[title(fact.taskId), state === 'processed' ? '已记录' : '待处理'].filter(Boolean).join(' · ')}</p>
      </details>)}
    </section>
  </div>;
}

function App() {
  const [status, setStatus] = useState<OwnerStatus>();
  const [failure, setFailure] = useState('');
  const check = useCallback(async () => {
    try {
      setStatus(await request<OwnerStatus>('/v1/owner/status'));
      setFailure('');
    } catch (caught) { setFailure(errorText(caught)); }
  }, []);
  useEffect(() => {
    void check();
    const expire = () => {
      setStatus({ mode: 'login', authenticated: false });
      setFailure('请重新登录。');
    };
    window.addEventListener(sessionExpiredEvent, expire);
    return () => window.removeEventListener(sessionExpiredEvent, expire);
  }, [check]);
  if (status?.authenticated) return <Workbench onSignOut={async () => {
    await request('/v1/owner/logout', { body: {} });
    setStatus({ mode: 'login', authenticated: false });
  }}/>;
  return <Login status={status} error={failure} onRetry={() => void check()} onSignIn={async password => {
    await request('/v1/owner/' + (status?.mode === 'setup' ? 'setup' : 'login'), { body: { password } });
    setFailure('');
    setStatus({ mode: 'login', authenticated: true });
  }}/>;
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<App />);
