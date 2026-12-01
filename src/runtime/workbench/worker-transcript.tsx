import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, CircleAlert, Clock3, FilePenLine, FileText, Monitor, Search, ShieldCheck, Terminal, Wrench } from 'lucide-react';
import type { WorkerActivity } from '../../kernel/execution/contracts.js';
import type { TranscriptItem } from '../storage/worker-transcript.js';
import { AgentLogo } from './agent-logo.js';
import { request } from './api.js';
import { Markdown } from './chat.js';
import { harnessNames } from './models.js';

interface TranscriptAssignment {
  id: string;
  epoch: number;
  harness?: string;
  execution?: {
    state?: string;
    placement?: { harness?: string; nodeId?: string };
    activity?: readonly WorkerActivity[];
  };
}

interface HistoricalTranscript {
  assignments?: readonly TranscriptAssignment[];
  inputs?: readonly { id: string; text?: string }[];
  inputReceipts?: readonly { inputId: string; assignmentId: string; at: string; stage: string }[];
}

interface WorkerTranscriptProps {
  taskId: string;
  detail?: HistoricalTranscript;
}

interface ActivityPage {
  items: TranscriptItem[];
  nextCursor: number;
  hasMore: boolean;
}

type OutputRow = {
  kind: 'output';
  id: number;
  at: string;
  text: string;
  nativeMessageId?: string;
  phase?: WorkerActivity['phase'];
  completed: boolean;
};
type ToolRow = {
  kind: 'tool';
  id: number;
  at: string;
  toolName?: string;
  started?: string;
  ended?: string;
  failed?: boolean;
};
type TranscriptRow = OutputRow | ToolRow | { kind: 'input' | 'status' | 'error'; id: number; at: string; text: string };
type ActivityRow = Exclude<TranscriptRow, ToolRow> | { kind: 'tools'; id: number; calls: ToolRow[] };
type TranscriptGroup = {
  id: string;
  harness?: string;
  assignment?: TranscriptAssignment;
  activity: WorkerActivity[];
  historical?: boolean;
};

const stateNames: Readonly<Record<string, string>> = {
  starting: '启动中', running: '进行中', paused: '已暂停', completed: '回合结束', stopped: '已停止',
  interrupted: '已中断', cancelled: '已取消', canceled: '已取消', aborted: '已中断',
  failed: '执行失败', error: '执行出错', unknown: '等待确认',
};

function groupedEvents(items: readonly TranscriptItem[], detail?: HistoricalTranscript): TranscriptGroup[] {
  const groups = new Map<string, TranscriptGroup>();
  const assignments = new Map(detail?.assignments?.map(assignment => [assignment.id, assignment]));
  for (const item of items) {
    const assignment = assignments.get(item.assignmentId);
    const group = groups.get(item.assignmentId) ?? {
      id: item.assignmentId,
      harness: item.harness || assignment?.execution?.placement?.harness || assignment?.harness,
      assignment,
      activity: [],
    };
    group.activity.push(item);
    groups.set(item.assignmentId, group);
  }
  for (const assignment of assignments.values()) {
    if (groups.has(assignment.id)) continue;
    const events = [...(assignment.execution?.activity ?? [])];
    const read = new Set<string>();
    let sequence = events.reduce((latest, event) => Math.max(latest, event.sequence), 0);
    for (const receipt of detail?.inputReceipts ?? []) {
      if (receipt.assignmentId !== assignment.id || !['read', 'covered'].includes(receipt.stage) || read.has(receipt.inputId)) continue;
      const input = detail?.inputs?.find(value => value.id === receipt.inputId);
      if (!input?.text) continue;
      read.add(receipt.inputId);
      events.push({ type: 'input', at: receipt.at, sequence: ++sequence, text: input.text });
    }
    if (!events.length) continue;
    events.sort((left, right) => left.at.localeCompare(right.at));
    groups.set(assignment.id, {
      id: assignment.id, harness: assignment.execution?.placement?.harness ?? assignment.harness,
      assignment, activity: events, historical: true,
    });
  }
  return [...groups.values()].sort(
    (left, right) => (left.assignment?.epoch ?? Number.MAX_SAFE_INTEGER) - (right.assignment?.epoch ?? Number.MAX_SAFE_INTEGER),
  );
}

function describeActivity(activity: readonly WorkerActivity[]) {
  const rows: TranscriptRow[] = [];
  const outputs = new Map<string, OutputRow>();
  const calls = new Map<string, ToolRow>();
  let tail: OutputRow | undefined;
  let startedAt: string | undefined;
  let settled: WorkerActivity | undefined;
  let permissions: WorkerActivity['codexPermissions'];
  for (const event of activity) {
    const { type, sequence, at, text = '', nativeMessageId, toolCallId } = event;
    if (type === 'text' || type === 'reply') {
      if (!text) continue;
      const known = nativeMessageId ? outputs.get(nativeMessageId) : undefined;
      const canMergeTail = tail && !tail.completed &&
        (!nativeMessageId || !tail.nativeMessageId || nativeMessageId === tail.nativeMessageId) &&
        (type === 'text' || text.startsWith(tail.text));
      const existing = known ?? (canMergeTail ? tail : undefined);
      const row: OutputRow = existing ?? { kind: 'output', id: sequence, at, text: '', completed: false };
      if (!existing) rows.push(row);
      else if (type === 'reply' && event.phase === 'final_answer' && rows.at(-1) !== row) {
        // The final reply supersedes its live draft, at the point it was actually recorded.
        rows.splice(rows.indexOf(row), 1);
        rows.push(row);
      }
      row.text = type === 'reply' ? text : row.text + text;
      row.completed = type === 'reply';
      row.phase = event.phase ?? row.phase;
      if (nativeMessageId) {
        row.nativeMessageId = nativeMessageId;
        outputs.set(nativeMessageId, row);
      }
      tail = row.completed ? undefined : row;
      continue;
    }
    tail = undefined;
    if (type === 'tool_start' || type === 'tool_end') {
      const existing = toolCallId ? calls.get(toolCallId) : undefined;
      const tool: ToolRow = existing ?? { kind: 'tool', id: sequence, at, toolName: event.toolName };
      if (!existing) rows.push(tool);
      if (toolCallId) calls.set(toolCallId, tool);
      tool.toolName ??= event.toolName;
      if (type === 'tool_start') tool.started = text;
      else {
        tool.ended = text;
        tool.failed = !!event.isError;
      }
    } else if (type === 'started') startedAt ??= at;
    else if (type === 'settled') settled = event;
    else if (event.codexPermissions) permissions = event.codexPermissions;
    else if (text && (type === 'input' || type === 'status' || type === 'error')) rows.push({ kind: type, id: sequence, at, text });
  }
  const activityRows: ActivityRow[] = [];
  for (const row of rows) {
    const previous = activityRows.at(-1);
    if (row.kind !== 'tool') activityRows.push(row);
    else if (previous?.kind === 'tools') previous.calls.push(row);
    else activityRows.push({ kind: 'tools', id: row.id, calls: [row] });
  }
  return { rows: activityRows, startedAt, settled, permissions };
}

function timestamp(value: string) {
  const date = new Date(value);
  return Number.isNaN(+date) ? '' : date.toLocaleTimeString('zh-CN', { hour12: false });
}

function toolAction(name?: string) {
  switch (name?.toLowerCase()) {
    case 'read': case 'read_file': return '读取文件';
    case 'write': case 'write_file': case 'edit': case 'apply_patch': return '编辑文件';
    case 'bash': case 'shell': case 'exec_command': case 'native_command': return '运行命令';
    case 'grep': case 'glob': case 'web_search': return '搜索';
    default: return undefined;
  }
}

function toolSummary(calls: readonly ToolRow[]) {
  const counts = new Map<string | undefined, number>();
  for (const call of calls) {
    const action = toolAction(call.toolName);
    counts.set(action, (counts.get(action) ?? 0) + 1);
  }
  return [...counts].map(([action, count]) => action ? `${action} ${count} 次` : `${count} 次工具调用`).join(' · ');
}

function ToolCall({ call, settled, hidden, onInspect }: {
  call: ToolRow; settled: boolean; hidden: boolean; onInspect: () => void;
}) {
  const state = call.failed ? 'failed' : call.ended != null ? 'returned' : settled ? 'unconfirmed' : 'running';
  const label = { returned: '已返回', failed: '失败', unconfirmed: '未收到结果', running: '运行中' }[state];
  const preview = (call.failed && call.ended ? call.ended : call.started)?.split('\n', 1)[0];
  const icons = { '读取文件': FileText, '编辑文件': FilePenLine, '搜索': Search, '运行命令': Terminal };
  const action = toolAction(call.toolName);
  const Icon = call.failed ? CircleAlert : action ? icons[action] : Wrench;
  return (
    <details className="worker-call" data-state={state} hidden={hidden} onToggle={event => {
      if (event.currentTarget.open) onInspect();
    }}>
      <summary>
        <ChevronRight size={14} aria-hidden="true" />
        <Icon size={15} aria-hidden="true" />
        <span className="worker-call-name">{call.toolName ?? '工具调用'}</span>
        {preview && <span className="worker-call-preview">{preview}</span>}
        <span className="worker-call-state">{label}</span>
      </summary>
      {call.started && <div className="worker-call-part"><span>调用参数</span><pre tabIndex={0}>{call.started}</pre></div>}
      {call.ended && <div className="worker-call-part"><span>返回结果</span><pre tabIndex={0}>{call.ended}</pre></div>}
    </details>
  );
}

function ToolCalls({ calls, settled, onInspect }: { calls: ToolRow[]; settled: boolean; onInspect: () => void }) {
  const [expanded, setExpanded] = useState(false);
  const listId = useId();
  const returned = calls.filter(call => call.ended != null && !call.failed);
  const grouped = returned.length > 1;
  return (
    <div className="worker-tools">
      {grouped && <button className="worker-tool-summary" type="button" aria-expanded={expanded} aria-controls={listId}
        onClick={() => { setExpanded(!expanded); if (!expanded) onInspect(); }}>
        <Terminal size={15} aria-hidden="true" /><span>{toolSummary(returned)}</span><ChevronRight size={14} aria-hidden="true" />
      </button>}
      <div className="worker-tool-calls" id={listId}>
        {calls.map(call => <ToolCall key={call.id} call={call} settled={settled}
          hidden={grouped && !expanded && call.ended != null && !call.failed}
          onInspect={() => {
            // Keep an inspected call visible when its result arrives and it joins the completed group.
            if (!call.failed) setExpanded(true);
            onInspect();
          }} />)}
      </div>
    </div>
  );
}

function AssignmentActivity({ group, onInspect }: { group: TranscriptGroup; onInspect: () => void }) {
  const { rows, startedAt, settled, permissions } = useMemo(() => describeActivity(group.activity), [group.activity]);
  const stateKey = settled?.text ?? group.assignment?.execution?.state;
  const state = settled ? stateNames[settled.text ?? ''] ?? '回合结束' : stateNames[stateKey ?? ''];
  const milliseconds = startedAt && settled ? Date.parse(settled.at) - Date.parse(startedAt) : undefined;
  const elapsed = milliseconds != null && milliseconds >= 0 ? Math.round(milliseconds / 1000) : undefined;
  const nodeId = group.assignment?.execution?.placement?.nodeId;
  const headingId = useId();
  return (
    <section className="worker-assignment" aria-labelledby={headingId}>
      <header className="worker-assignment-header">
        <div className="worker-agent-mark"><AgentLogo harness={group.harness} /></div>
        <h3 id={headingId}>
          {harnessNames[group.harness ?? ''] ?? group.harness ?? 'Worker'}
          {group.assignment && <span className="worker-assignment-id"> · Assignment {group.assignment.epoch}</span>}
        </h3>
        <div className="worker-assignment-meta">
          {nodeId && <span className="worker-assignment-node" title={`执行设备 ${nodeId}`}><Monitor size={13} aria-hidden="true" /><span>{nodeId}</span></span>}
          {state && <span className="worker-assignment-state" data-state={settled ? settled.text || 'completed' : stateKey}>{state}</span>}
          {elapsed != null && <span className="worker-assignment-elapsed"><Clock3 size={13} aria-hidden="true" />用时 {elapsed} 秒</span>}
        </div>
      </header>
      {permissions && <p className="worker-event worker-permissions"><ShieldCheck size={13} aria-hidden="true" /><span>{[permissions.sandbox && `沙箱 ${permissions.sandbox}`, permissions.approvalPolicy && `审批 ${permissions.approvalPolicy}`, permissions.approvalsReviewer && `审批方 ${permissions.approvalsReviewer}`].filter(Boolean).join(' · ')}</span></p>}
      {group.historical && <p className="worker-event">历史摘要</p>}
      <div className="worker-activity">
        {rows.map(row => {
          if (row.kind === 'tools') return <ToolCalls key={row.id} calls={row.calls} settled={!!settled} onInspect={onInspect} />;
          if (row.kind === 'input') return (
            <div key={row.id} className="worker-input"><p>{row.text}</p><time dateTime={row.at}>{timestamp(row.at)}</time></div>
          );
          if (row.kind === 'output') return (
            <div key={row.id} className="worker-output" data-phase={row.phase}>
              {row.phase === 'final_answer' && row.completed && <div className="worker-output-meta">最终回复</div>}
              <Markdown text={row.text} />
            </div>
          );
          return <p key={row.id} className={row.kind === 'error' ? 'worker-event worker-error' : 'worker-event'}>
            {row.kind === 'error' && <CircleAlert size={15} aria-hidden="true" />}
            <span>{row.text}</span><time dateTime={row.at}>{timestamp(row.at)}</time>
          </p>;
        })}
      </div>
    </section>
  );
}

export function WorkerTranscript({ taskId, detail }: WorkerTranscriptProps) {
  const [view, setView] = useState<{ taskId: string; items: TranscriptItem[]; error?: string }>({ taskId, items: [] });
  const [loaded, setLoaded] = useState('');
  const viewport = useRef<HTMLDivElement>(null);
  const followTail = useRef(true);
  useEffect(() => {
    const controller = new AbortController();
    let cursor = 0;
    let timer: number | undefined;
    followTail.current = true;
    setView({ taskId, items: [] });
    async function load() {
      let nextDelay = 900;
      try {
        if (document.hidden) return;
        const received: TranscriptItem[] = [];
        let nextCursor = cursor;
        while (!controller.signal.aborted) {
          const page = await request<ActivityPage>(`/v1/tasks/${encodeURIComponent(taskId)}/transcript?after=${nextCursor}`, { signal: controller.signal });
          if (page.nextCursor <= nextCursor) break;
          received.push(...page.items);
          nextCursor = page.nextCursor;
          if (!page.hasMore) break;
        }
        if (controller.signal.aborted) return;
        cursor = nextCursor;
        setLoaded(taskId);
        setView(previous => {
          if (previous.taskId !== taskId || (!received.length && !previous.error)) return previous;
          return { taskId, items: [...previous.items, ...received] };
        });
      } catch (cause) {
        if (controller.signal.aborted) return;
        setLoaded(taskId);
        nextDelay = 3000;
        setView(previous => previous.taskId === taskId ? {
          ...previous, error: cause instanceof Error ? cause.message : '读取会话失败。',
        } : previous);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(() => void load(), nextDelay);
      }
    }
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [taskId]);
  const groups = useMemo(() => groupedEvents(view.taskId === taskId ? view.items : [], detail), [view.items, view.taskId, taskId, detail]);
  useLayoutEffect(() => {
    const panel = viewport.current;
    if (panel && followTail.current) panel.scrollTop = panel.scrollHeight;
  }, [groups]);
  return (
    <div
      className="worker-transcript"
      id="worker-transcript"
      role="region"
      aria-label="Worker 原生会话"
      ref={viewport}
      onScroll={event => {
        const panel = event.currentTarget;
        followTail.current = panel.scrollHeight - panel.clientHeight - panel.scrollTop <= 48;
      }}
    >
      <div className="worker-transcript-content">
        {view.taskId === taskId && view.error && <p className="worker-error" role="status">读取会话失败，稍后重试。{view.error}</p>}
        {!groups.length && !view.error && <p className="worker-event" role="status">{loaded === taskId ? '暂无 Worker 会话记录' : '正在读取 Worker 会话…'}</p>}
        {groups.map(group => <AssignmentActivity key={group.id} group={group} onInspect={() => { followTail.current = false; }} />)}
      </div>
    </div>
  );
}
