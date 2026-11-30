import { Bell, CircleCheck, ExternalLink, MessageCircleQuestion, ShieldCheck } from 'lucide-react';
import { useState, type FormEvent, type ReactNode } from 'react';
import type { WorkerWorkRecord } from '../../kernel/execution/contracts.js';
import type { Clarification } from '../../kernel/information/types.js';
import type { DecisionRequest } from '../../kernel/tasks/types.js';
import { errorText, localId } from './api.js';
import { harnessNames, shortTime, taskStatus, type Snapshot, type TaskDetail } from './models.js';

type Mutate = (path: string, body?: unknown) => Promise<void>;
type OpenTask = (id: string) => void;

function useAction() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [failed, setFailed] = useState(false);
  async function run(operation: () => Promise<void>, confirmation?: string) {
    if (busy) return;
    setBusy(true);
    setMessage('');
    setFailed(false);
    try { await operation(); setMessage(confirmation ?? '已提交'); }
    catch (error) { setMessage(errorText(error)); setFailed(true); }
    finally { setBusy(false); }
  }
  const feedback = message && <p role={failed ? 'alert' : 'status'} className={failed ? 'error' : 'muted'}>{message}</p>;
  return { run, busy, feedback };
}

export function DecisionCard({ decision, act, onTask, showResponse = true }: {
  decision: DecisionRequest; act: Mutate; onTask?: OpenTask; showResponse?: boolean;
}) {
  const [response, setResponse] = useState('');
  const action = useAction();
  const question = decision.kind === 'needs_input';
  const Icon = question ? MessageCircleQuestion : ShieldCheck;
  const status = decision.status;
  const receipt = status === 'resolved' ? (question ? (decision.response ? '已回复' : '已处理') : '已同意')
    : status === 'rejected' ? '已拒绝' : '已取消';
  const submit = (approved: boolean) => action.run(() => act('/v1/decisions/' + encodeURIComponent(decision.id),
    { approved, ...(response.trim() ? { response: response.trim() } : {}) }));
  return <article className={onTask ? 'drawer-card' : 'task-attention-card'} data-decision-id={decision.id} aria-label={question ? '待回复问题' : '审批事项'}>
    <div className="attention-question"><Icon size={17} aria-hidden="true" /><strong>{decision.question}</strong></div>
    {onTask && <button className="button subtle" onClick={() => onTask(decision.taskId)}>查看任务 <ExternalLink size={13} /></button>}
    {decision.requestedScope && <details><summary>请求的权限</summary><pre>{JSON.stringify(decision.requestedScope, null, 2)}</pre></details>}
    {status === 'pending' ? <form className="form-stack" onSubmit={event => { event.preventDefault(); void submit(true); }}>
      <label className="field">{question ? '回答' : '说明（可选）'}
        <textarea required={question} rows={2} value={response} onChange={event => setResponse(event.target.value)} />
      </label>
      <div className="actions">
        {!question && <button type="button" className="button" disabled={action.busy} onClick={() => void submit(false)}>拒绝</button>}
        <button type="submit" className="button primary" disabled={action.busy}>{question ? '回答' : '同意'}</button>
      </div>
      {action.feedback}
    </form> : <AttentionReceipt state={status} text={receipt} response={showResponse ? decision.response : undefined} />}
  </article>;
}

function AttentionReceipt({ text, state, response }: { text: string; state: string; response?: string }) {
  return <div className="attention-receipt" data-state={state} role="status">
    <span>{state === 'resolved' && <CircleCheck size={14} aria-hidden="true" />}{text}</span>
    {response && <p>{response}</p>}
  </div>;
}

export function ClarificationCard({ item, act, inline = false, response }: {
  item: Clarification; act: Mutate; inline?: boolean; response?: string;
}) {
  const action = useAction();
  return <article className={inline ? 'task-attention-card' : 'drawer-card'} data-clarification-id={item.id} aria-label="澄清问题">
    <div className="attention-question"><MessageCircleQuestion size={17} aria-hidden="true" /><strong>{item.question}</strong></div>
    {item.state === 'pending' ? <form className="form-stack" onSubmit={event => {
      event.preventDefault();
      const text = String(new FormData(event.currentTarget).get('text') ?? '').trim();
      if (text) void action.run(() => act('/v1/clarifications/' + encodeURIComponent(item.id) + '/reply', { text, sourceId: localId() }));
    }}>
      <label className="field">补充说明<textarea name="text" rows={2} required /></label>
      <div className="actions"><button className="button primary" type="submit" disabled={action.busy}>发送</button></div>
      {action.feedback}
    </form> : <AttentionReceipt state={item.state} text="已回复" response={response} />}
  </article>;
}

export function Attention({ decisions, clarifications, act, onTask, otherItems = 0 }: {
  decisions: DecisionRequest[]; clarifications: Clarification[]; act: Mutate; onTask: OpenTask; otherItems?:number;
}) {
  return <>
    {!decisions.length && !clarifications.length && !otherItems && <p className="muted">暂无待办事项。</p>}
    {decisions.map(item => <DecisionCard key={item.id} decision={item} act={act} onTask={onTask} />)}
    {clarifications.map(item => <ClarificationCard key={item.id} item={item} act={act} />)}
  </>;
}

export function Notices({ snapshot, act, onTask }: { snapshot: Snapshot; act: Mutate; onTask: OpenTask }) {
  const items = snapshot.feedback?.notices ?? [];
  const action = useAction();
  return <>
    {!items.length && <p className="muted">暂无运行提示。</p>}
    {items.slice().reverse().map(item => <article className="drawer-card" key={item.id} data-severity={item.severity}>
      <div className="list-row"><Bell size={16} /><strong>{item.message}</strong><time>{shortTime(item.createdAt)}</time></div>
      {item.impact && <p>{item.impact}</p>}
      {item.next && <p className="muted">{item.next}</p>}
      <div className="actions">
        {item.taskId && <button className="button subtle" onClick={() => onTask(item.taskId!)}>查看任务</button>}
        {!item.readAt && <button className="button" disabled={action.busy} onClick={() => void action.run(() => act('/v1/feedback/' + encodeURIComponent(item.id) + '/read'))}>标为已读</button>}
      </div>
    </article>)}
    {action.feedback}
  </>;
}

function FieldForm({ title, children, save, button = '保存' }: {
  title: string;
  children: ReactNode;
  save: (values: FormData) => Promise<void>;
  button?: string;
}) {
  const action = useAction();
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void action.run(() => save(values));
  }
  return <details className="inline-editor">
    <summary>{title}</summary>
    <form className="form-stack" onSubmit={submit}>
      {children}
      <button type="submit" className="button" disabled={action.busy}>{button}</button>
      {action.feedback}
    </form>
  </details>;
}

const value = (values: FormData, field: string) => String(values.get(field) ?? '').trim();

function ManagedWork({ path, work, act }: { path: string; work: WorkerWorkRecord; act: Mutate }) {
  const endpoint = path + '/assignments/' + encodeURIComponent(work.assignmentId) +
    '/work/' + encodeURIComponent(work.id) + '/control';
  const action = useAction();
  const canStop = work.state === 'active' || work.state === 'stopping';
  return <div className="drawer-card" data-work-id={work.id}>
    <strong>{work.label || (work.kind === 'subagent' ? '子 Agent' : '后台作业')}</strong>
    <p className="muted">{({ active: '进行中', stopping: '正在停止', completed: '已完成', failed: '失败',
      stopped: '已停止', unknown: '待核对' })[work.state]}</p>
    {work.result && <details><summary>结果</summary><pre>{work.result.error || work.result.text}</pre></details>}
    <div className="actions">
      {canStop && <button className="button" disabled={action.busy} onClick={() => {
        if (window.confirm('请求停止这项后台工作？')) void action.run(() => act(endpoint, { action: 'stop' }));
      }}>停止工作</button>}
      {work.attachment === 'handed_off' && <button className="button" disabled={action.busy}
        onClick={() => void action.run(() => act(endpoint, { action: 'reattach' }))}>重新纳入</button>}
    </div>
    {work.kind === 'subagent' && work.state === 'active' && <FieldForm title="补充输入" button="发送" save={values =>
      act(endpoint, { action: 'input', input: { id: localId(), text: value(values, 'text') } })}>
      <label className="field">发送给子 Agent<textarea name="text" required /></label>
    </FieldForm>}
    {work.state === 'active' && work.attachment !== 'handed_off' && <FieldForm title="移交工作" save={values =>
      act(endpoint, { action: 'handoff', summary: value(values, 'summary') })}>
      <label className="field">移交安排与原因<textarea name="summary" required /></label>
    </FieldForm>}
    {work.state === 'unknown' && <FieldForm title="核对结果" save={values =>
      act(endpoint, { action: 'reconcile', disposition: value(values, 'disposition'), summary: value(values, 'summary') })}>
      <ReconcileFields />
    </FieldForm>}
    {action.feedback}
  </div>;
}

function ReconcileFields() {
  return <>
    <label className="field">核对结果<select name="disposition" required>
      <option value="">选择结果</option><option value="completed">确认已执行</option><option value="not_executed">确认未执行</option>
    </select></label>
    <label className="field">实际核对的结果与依据<textarea name="summary" required /></label>
  </>;
}

export function TaskDetails({ detail, snapshot, act }: { detail: TaskDetail; snapshot: Snapshot; act: Mutate }) {
  const task = detail.task;
  const path = '/v1/tasks/' + encodeURIComponent(task.id);
  const current = detail.assignments.at(-1);
  const action = useAction();
  const canStop = Boolean(task.currentAssignmentId) && !['completed', 'cancel_requested', 'cancelled', 'transferred'].includes(task.status);
  const canResume = ['idle', 'recoverable', 'cancelled', 'failed', 'waiting_device'].includes(task.status);
  return <>
    <h3>{task.title || task.goal}</h3>
    <dl className="task-properties">
      <dt>状态</dt><dd>{taskStatus[task.status]}</dd>
      <dt>Agent</dt><dd>{harnessNames[current?.execution?.placement?.harness ?? task.preferredHarness] || task.preferredHarness || '待安排'}</dd>
      <dt>执行设备</dt><dd>{current?.execution?.placement?.nodeId || task.preferredNodeId || '自动选择'}</dd>
      <dt>最近更新</dt><dd>{shortTime(task.updatedAt)}</dd>
    </dl>
    {task.error && <p className="error">{task.error}</p>}
    <div className="actions">
      {canStop && <button className="button" disabled={action.busy} onClick={() => {
        if (window.confirm('停止这项任务？')) void action.run(() => act(path + '/stop'), '已请求停止');
      }}>停止任务</button>}
      {canResume && <button className="button" disabled={action.busy} onClick={() => void action.run(() => act(path + '/resume'), '已请求继续')}>继续任务</button>}
      {task.status === 'needs_review' && task.result && <button className="button" disabled={action.busy} onClick={() => {
        if (window.confirm('确认任务结果并提交交付？')) void action.run(() => act(path + '/accept'));
      }}>确认结果</button>}
    </div>
    {action.feedback}
    <FieldForm title="修改任务要求" save={async values => {
      const extra = value(values, 'extra');
      await act(path + '/requirements', { goal: value(values, 'goal'),
        ...(extra ? { criteria: [...task.criteria, { id: localId(), description: extra, kind: 'content', required: true }] } : {}) });
    }}>
      <label className="field">任务目标<textarea name="goal" rows={3} required defaultValue={task.goal} /></label>
      <label className="field">追加完成要求<textarea name="extra" rows={2} /></label>
    </FieldForm>
    <FieldForm title="发送参考材料" button="发送" save={values => act(path + '/context', { text: value(values, 'text'), sourceId: localId() })}>
      <label className="field">参考材料<textarea name="text" rows={3} required /></label>
    </FieldForm>
    {snapshot.nodes.some(node => node.roles.includes('harness')) && <FieldForm title="切换执行设备" button="安排迁移" save={values => act(path + '/migrate', { nodeId: value(values, 'nodeId') })}>
      <label className="field">目标设备<select name="nodeId" required>
        <option value="">选择设备</option>
        {snapshot.nodes.filter(node => node.roles.includes('harness')).map(node => <option key={node.id} value={node.id}>{node.id}{node.online === false ? ' · 离线' : ''}</option>)}
      </select></label>
    </FieldForm>}
    {snapshot.peers.length > 0 && <FieldForm title="请求外部协作" button="发起协作" save={values =>
      act(path + '/delegate', { peerId: value(values, 'peerId'), goal: value(values, 'goal'), required: values.get('required') === 'on' })}>
      <label className="field">协作者<select name="peerId" required>
        <option value="">选择协作者</option>
        {snapshot.peers.map(peer => <option key={peer.id} value={peer.id}>{peer.displayName || peer.id}</option>)}
      </select></label>
      <label className="field">协作目标<textarea name="goal" rows={3} required /></label>
      <label className="checkbox-field"><input name="required" type="checkbox" defaultChecked />是完成任务的必要条件</label>
    </FieldForm>}
    <FieldForm title="安排后续跟进" save={values => {
      const dueAt = value(values, 'dueAt');
      const decisionId = value(values, 'decisionId');
      return act(path + '/followups', { recipientId: value(values, 'recipientId'), text: value(values, 'text'),
        ...(dueAt ? { dueAt: new Date(dueAt).toISOString() } : {}), ...(decisionId ? { decisionId } : {}) });
    }}>
      <label className="field">接收者编号<input name="recipientId" required /></label>
      <label className="field">跟进内容<textarea name="text" required /></label>
      <label className="field">提醒时间<input name="dueAt" type="datetime-local" /></label>
      {detail.decisions.some(item => item.status === 'pending') && <label className="field">仅在问题仍待答时发送
        <select name="decisionId"><option value="">独立提醒</option>{detail.decisions.filter(item => item.status === 'pending').map(item => <option key={item.id} value={item.id}>{item.question}</option>)}</select>
      </label>}
    </FieldForm>
    {task.authorization.allowMemory && <FieldForm title="记忆权限" button="撤回任务记忆权限" save={() => act(path + '/memory-authorization', { allowMemory: false })}>
      <p className="muted">撤回后，中控会刷新受影响的会话上下文。</p>
    </FieldForm>}
    {detail.artifacts?.map(artifact => <a className="chat-artifact" key={artifact.id}
      href={'/v1/artifacts/' + encodeURIComponent(artifact.id)} download={artifact.name}>{artifact.name}</a>)}
    {detail.work?.map(work => <ManagedWork key={work.id} path={path} work={work} act={act} />)}
    {detail.assignments.flatMap(assignment => (assignment.execution?.nativeEffects ?? [])
      .filter(effect => effect.effect !== 'read' && (effect.state === 'unknown' ||
        (effect.state === 'started' && !['starting', 'running'].includes(assignment.execution?.state ?? ''))))
      .map(effect => <FieldForm key={assignment.id + ':' + effect.toolCallId} title={'核对操作 · ' + effect.toolName}
        save={values => act(path + '/assignments/' + encodeURIComponent(assignment.id) + '/native-effects/' +
          encodeURIComponent(effect.toolCallId) + '/reconcile', {
          disposition: value(values, 'disposition'), summary: value(values, 'summary'),
        })}><ReconcileFields /></FieldForm>))}
    {[['派工', detail.assignments], ['输入回执', detail.inputReceipts], ['信息归属', detail.routing],
      ['协作状态', detail.dependencies], ['后续跟进', detail.followups], ['工作区', detail.workspaceBindings],
      ['原生权限审批', detail.nativePermissionReviews]].map(([label, data]) =>
      Array.isArray(data) && data.length > 0 && <details className="inline-editor" key={String(label)}>
        <summary>{String(label)}</summary><pre>{JSON.stringify(data, null, 2)}</pre>
      </details>)}
  </>;
}
