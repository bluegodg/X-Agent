/** Only the selected task's owner view tails its native transcript. */
export const clientTranscript = String.raw`
let taskTranscript;
function syncTaskPerspective() {
  if (taskTranscript && (taskTranscript.taskId !== currentTask || selectedView !== 'work' ||
      taskTranscript.identity !== conversationStorageKey())) resetTaskPerspective();
  const controls = $('#task-perspectives');
  if (controls) controls.hidden = !currentTask || selectedView !== 'work';
}
function resetTaskPerspective() {
  if (taskTranscript) clearTimeout(taskTranscript.timer);
  taskTranscript = undefined;
  const panel = $('#worker-transcript');
  if (!panel) return;
  panel.hidden = true;
  $('#transcript-entries').replaceChildren();
  $('#transcript-notice').textContent = '';
  $('#task-normal-view').setAttribute('aria-pressed', 'true');
  $('#task-worker-view').setAttribute('aria-pressed', 'false');
}
function openTaskTranscript() {
  if (!currentTask || taskTranscript || selectedView !== 'work') return;
  const view = { taskId: currentTask, identity: conversationStorageKey(), cursor: 0, groups: new Map() };
  taskTranscript = view;
  $('#task-normal-view').setAttribute('aria-pressed', 'false');
  $('#task-worker-view').setAttribute('aria-pressed', 'true');
  $('#worker-transcript').hidden = false;
  $('#transcript-notice').textContent = '正在读取 Worker 会话…';
  void pullTaskTranscript(view);
}
function transcriptGroup(view, assignmentId, harness) {
  const assignment = currentTaskDetail?.task?.id === view.taskId
    ? list(currentTaskDetail.assignments).find(value => value.id === assignmentId) : undefined;
  let group = view.groups.get(assignmentId);
  if (!group) {
    const section = element('section', undefined, 'transcript-assignment');
    section.dataset.assignmentId = assignmentId;
    const header = element('header', undefined, 'transcript-assignment-head');
    const identity = element('div', undefined, 'transcript-assignment-identity');
    const mark = element('span', undefined, 'transcript-agent-mark');
    const head = element('h2', undefined, 'transcript-assignment-title');
    const meta = element('div', undefined, 'transcript-assignment-meta');
    const status = element('span', undefined, 'transcript-round-state');
    const facts = element('span', undefined, 'transcript-round-facts');
    const permissions = element('span', undefined, 'transcript-round-permissions');
    permissions.hidden = true;
    meta.append(status, facts, permissions);
    identity.append(mark, head);
    header.append(identity, meta);
    const content = element('div', undefined, 'transcript-activity');
    section.append(header, content);
    group = { section, head, mark, status, facts, permissions, content, messages: new Map(), tools: new Map(), logs: new Map(), failedTools: new Set(), epoch: assignment?.epoch };
    const later = [...view.groups.values()].filter(value => value.epoch > group.epoch)
      .sort((left, right) => left.epoch - right.epoch)[0];
    $('#transcript-entries').insertBefore(section, later?.section || null);
    view.groups.set(assignmentId, group);
  }
  group.harness = harness || group.harness || assignment?.execution?.placement?.harness;
  group.executionState = assignment?.execution?.state;
  if (assignment) group.waitingFor = transcriptTaskWait(currentTaskDetail.task, assignment.id);
  const key = ['codex', 'claude', 'pi', 'dsh'].includes(group.harness) ? group.harness : 'unknown';
  if (group.mark.dataset.harness !== key) {
    group.mark.dataset.harness = key;
    group.mark.replaceChildren(glyph(key === 'unknown' ? 'device' : 'agent-' + key));
  }
  const name = workerHarnessLabel(group.harness) || 'Worker';
  const title = name + (group.epoch ? ' · 第 ' + group.epoch + ' 次派工' : '');
  if (group.head.textContent !== title) group.head.textContent = title;
  return group;
}
function transcriptElapsed(from, to) {
  const milliseconds = Date.parse(to) - Date.parse(from);
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return '';
  const seconds = Math.floor(milliseconds / 1000);
  if (!seconds) return '不足 1 秒';
  if (seconds < 60) return seconds + ' 秒';
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return Math.floor(minutes / 60) + ' 小时 ' + minutes % 60 + ' 分';
  return minutes + ' 分 ' + seconds % 60 + ' 秒';
}
const transcriptTerminalStates = new Map([
  ['completed', ['回合已结束', 'done']], ['stopped', ['已停止', 'stopped']],
  ['interrupted', ['已中断', 'stopped']], ['aborted', ['已中断', 'stopped']],
  ['cancelled', ['已取消', 'stopped']], ['canceled', ['已取消', 'stopped']],
  ['failed', ['执行失败', 'error']], ['error', ['执行失败', 'error']],
]);
function transcriptTaskWait(task, assignmentId) {
  if (task.currentAssignmentId !== assignmentId) return '';
  return ({ waiting_input: '等待补充', waiting_decision: '等待决定', waiting_external: '等待协作结果' })[task.status] || '';
}
function renderTranscriptMeta(group) {
  const executionStates = {
    starting: ['进行中', 'active'], running: ['进行中', 'active'], paused: ['已暂停', 'waiting'],
    stopped: ['已停止', 'stopped'], interrupted: ['已中断', 'stopped'], failed: ['执行失败', 'error'],
  };
  let state = executionStates[group.executionState];
  if (group.settledAt) {
    state = transcriptTerminalStates.get(group.settledState) || transcriptTerminalStates.get(group.executionState) || ['回合已结束', 'ended'];
  } else if (!group.executionState && group.startedAt && !group.historical) {
    state = ['进行中', 'active'];
  }
  const markerState = state?.[1] || 'unknown';
  if (group.mark.dataset.state !== markerState) group.mark.dataset.state = markerState;
  if (group.status.hidden !== !state) group.status.hidden = !state;
  if (state) {
    if (group.status.dataset.state !== state[1]) group.status.dataset.state = state[1];
    if (group.status.textContent !== state[0]) group.status.textContent = state[0];
  }
  const facts = [];
  if (group.waitingFor) facts.push(group.waitingFor);
  if (!group.historical) {
    const elapsed = transcriptElapsed(group.startedAt, group.settledAt);
    if (elapsed) facts.push('用时 ' + elapsed);
    if (!group.unidentifiedTool && group.tools.size) {
      facts.push(group.tools.size + ' 次工具调用' + (group.failedTools.size ? '（' + group.failedTools.size + ' 次失败）' : ''));
    }
  }
  const text = facts.join(' · ');
  if (group.facts.hidden !== !text) group.facts.hidden = !text;
  if (group.facts.textContent !== text) group.facts.textContent = text;
  const timing = [group.startedAt && '回合开始 ' + transcriptTime(group.startedAt),
    group.settledAt && '回合结束 ' + transcriptTime(group.settledAt)].filter(Boolean).join(' · ');
  if (group.facts.title !== timing) group.facts.title = timing;
  group.permissions.hidden = group.harness !== 'codex';
  if (!group.permissions.hidden) {
    const actual = group.codexPermissions;
    const parts = [
      actual?.sandbox && '沙箱 ' + actual.sandbox,
      actual?.approvalPolicy && '审批 ' + actual.approvalPolicy,
      actual?.approvalsReviewer && '审批方 ' + actual.approvalsReviewer,
    ].filter(Boolean);
    const label = parts.length ? '会话实际权限 · ' + parts.join(' · ') : '尚无原生权限记录';
    if (group.permissions.textContent !== label) group.permissions.textContent = label;
  }
  for (const log of group.logs.values()) {
    const waiting = group.waitingFor || (state?.[1] === 'waiting' ? state[0] : '');
    const attention = log.error || log.failed.size || log.unidentifiedFailure ? 'error' : waiting ? 'waiting' : '';
    if (log.detail.dataset.attention !== attention) log.detail.dataset.attention = attention;
    const summary = [
      !group.historical && !log.unidentifiedTool && log.toolCount ? log.toolCount + ' 次工具调用' : '',
      log.unidentifiedFailure ? '工具调用失败' : log.failed.size ? log.failed.size + ' 次失败' : '',
      log.error ? '执行出错' : '',
      waiting,
    ].filter(Boolean).join(' · ');
    if (log.facts.textContent !== summary) log.facts.textContent = summary;
    if (!log.finished && !waiting && !group.historical && group.hasFinal && group.settledState === 'completed') {
      log.finished = true;
      if (!log.interacted && !log.error && !log.items.contains(document.activeElement))
        log.detail.open = false;
    }
  }
}
function transcriptTime(at) {
  const date = new Date(at);
  if (!Number.isFinite(+date)) return '';
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}
function transcriptMessage(group, label, event, kind) {
  const row = element('article', undefined, 'transcript-message ' + kind);
  const heading = element('div', undefined, 'transcript-heading');
  const name = element('strong', label);
  heading.append(name, element('time', transcriptTime(event.at)));
  const body = element('div', undefined, 'transcript-body');
  row.append(heading, body);
  group.content.append(row);
  return { row, heading, name, body, raw: '', id: event.nativeMessageId };
}
function enableTranscriptCopy(message, source) {
  message.source = source;
  if (message.copy) return;
  const button = element('button', undefined, 'transcript-copy');
  button.type = 'button';
  button.title = '复制回复原文';
  const label = element('span', '复制原文');
  label.setAttribute('aria-live', 'polite');
  button.append(glyph('copy'), label);
  button.addEventListener('click', async () => {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(message.source);
      else {
        const area = element('textarea', undefined, 'sr-only');
        area.value = message.source;
        document.body.append(area);
        try {
          area.select();
          if (!document.execCommand('copy')) throw new Error('clipboard');
        } finally {
          area.remove();
          button.focus({ preventScroll: true });
        }
      }
      label.textContent = '已复制';
    } catch {
      label.textContent = '复制失败';
    }
  });
  message.heading.append(button);
  message.copy = button;
}
function createTranscriptLog(group, before = null) {
  const detail = element('details', undefined, 'transcript-work-log');
  const summary = element('summary', undefined, 'transcript-work-summary');
  const facts = element('span', undefined, 'transcript-work-facts');
  summary.append(element('span', '工作过程', 'transcript-work-label'), facts, glyph('chevron'));
  const items = element('div', undefined, 'transcript-work-items');
  detail.append(summary, items);
  detail.open = true;
  const log = { detail, facts, items, toolCount: 0, failed: new Set() };
  detail.addEventListener('click', () => { log.interacted = true; });
  group.content.insertBefore(detail, before);
  group.logs.set(detail, log);
  return log;
}
function currentTranscriptLog(group) {
  return group.logs.get(group.content.lastElementChild) || createTranscriptLog(group);
}
function foldTranscriptCommentary(group, message) {
  // A stream can acquire its native phase after another input or tool has arrived.
  // Anchor it where its first text appeared, even when the final event comes later.
  if (message.row.parentElement !== group.content) return;
  const before = group.logs.get(message.row.previousElementSibling);
  const after = group.logs.get(message.row.nextElementSibling);
  if (before) before.items.append(message.row);
  else if (after) after.items.prepend(message.row);
  else createTranscriptLog(group, message.row).items.append(message.row);
}
function transcriptToolLabel(name) {
  return ({
    commandExecution: '执行命令', bash: '执行命令', Bash: '执行命令', shell: '执行命令',
    exec_command: '执行命令', native_command: '执行命令', fileChange: '修改文件',
    read: '读取文件', Read: '读取文件', write: '写入文件', Write: '写入文件', Edit: '编辑文件', edit: '编辑文件',
    webSearch: '搜索网页', WebSearch: '搜索网页', grep: '搜索内容', Grep: '搜索内容',
    mcp__x_agent__report: '提交工作报告', report: '提交工作报告',
    mcp__x_agent__get_resource: '获取资源', get_resource: '获取资源',
    mcp__x_agent__request_memory: '请求记忆', mcp__x_agent__request_decision: '请示中控',
  })[name] || name || '工具调用';
}
function transcriptToolPreview(name, text) {
  if (!text) return '';
  const firstLine = text.trim().split(/\r?\n/)[0] || '';
  if (name === 'commandExecution') {
    const cmd = firstLine.match(/(?:^|\s)-(?:Command|c)\s+(.+)/i);
    if (cmd) return cmd[1].replace(/^['"]/, '').slice(0, 140);
  }
  return firstLine.slice(0, 140);
}
function transcriptToolGroup(assignment, log) {
  if (assignment.toolGroup) return assignment.toolGroup;
  const detail = element('details', undefined, 'transcript-tool-group');
  const summary = element('summary');
  const title = element('strong');
  const status = element('span', undefined, 'transcript-tool-counts');
  const items = element('div', undefined, 'transcript-tool-items');
  summary.append(glyph('chevron'), title, status);
  summary.hidden = true;
  detail.open = true;
  detail.append(summary, items);
  log.items.append(detail);
  assignment.toolGroup = { detail, summary, title, status, items, count: 0, running: new Set(), failed: new Set() };
  return assignment.toolGroup;
}
function updateTranscriptToolGroup(cluster, event) {
  if (event.type === 'tool_start') cluster.running.add(event.toolCallId);
  else {
    cluster.running.delete(event.toolCallId);
    if (event.isError) cluster.failed.add(event.toolCallId);
  }
  if (cluster.count < 4) return;
  cluster.title.textContent = cluster.count + ' 次工具调用';
  cluster.status.textContent = cluster.running.size + ' 运行中 · ' + cluster.failed.size + ' 失败';
  cluster.status.classList.toggle('has-errors', cluster.failed.size > 0);
  if (cluster.summary.hidden) {
    cluster.summary.hidden = false;
    cluster.detail.classList.add('grouped');
    // Preserve disclosure state and keyboard focus when a short sequence grows.
    if (!cluster.items.querySelector('details[open], details:hover, :focus-within')) cluster.detail.open = false;
  }
}
function appendTranscriptTool(group, event) {
  let step = event.toolCallId && group.tools.get(event.toolCallId);
  if (!step) {
    const detail = element('details', undefined, 'transcript-tool');
    const summary = element('summary');
    const title = element('strong', transcriptToolLabel(event.toolName));
    const preview = element('code', undefined, 'transcript-tool-preview');
    const stateLabel = element('span', undefined, 'transcript-tool-state');
    summary.append(glyph('chevron'), title, preview, stateLabel, element('time', transcriptTime(event.at)));
    detail.append(summary);
    if (event.toolName && title.textContent !== event.toolName) {
      detail.append(element('code', event.toolName, 'transcript-tool-native'));
    }
    const log = currentTranscriptLog(group);
    const cluster = !group.historical && event.toolCallId ? transcriptToolGroup(group, log) : undefined;
    if (cluster) {
      cluster.items.append(detail);
      cluster.count++;
    } else {
      group.toolGroup = undefined;
      log.items.append(detail);
    }
    if (event.toolCallId) log.toolCount++;
    else log.unidentifiedTool = true;
    step = { detail, stateLabel, preview, cluster, log };
    if (event.toolCallId) group.tools.set(event.toolCallId, step);
    else group.unidentifiedTool = true;
  }
  const starting = event.type === 'tool_start';
  if (event.toolCallId && event.isError) {
    group.failedTools.add(event.toolCallId);
    step.log.failed.add(event.toolCallId);
  }
  if (!event.toolCallId && event.isError) step.log.unidentifiedFailure = true;
  step.detail.dataset.state = starting ? 'active' : event.isError ? 'error' : 'done';
  step.stateLabel.textContent = starting ? '已开始' : event.isError ? '失败' : '已返回';
  if (starting) step.preview.textContent = transcriptToolPreview(event.toolName, event.text);
  if (event.isError) step.detail.classList.add('activity-error');
  if (event.text) {
    const section = element('div', undefined, 'transcript-tool-body');
    section.append(element('span', starting ? '调用参数' : '返回结果'), element('pre', event.text));
    step.detail.append(section);
  }
  if (step.cluster) updateTranscriptToolGroup(step.cluster, event);
}
function appendTranscriptActivity(group, event) {
  if (event.type === 'status' && event.codexPermissions) {
    group.codexPermissions = event.codexPermissions;
    return;
  }
  const value = event.text || '';
  if (event.type !== 'tool_start' && event.type !== 'tool_end') group.toolGroup = undefined;
  if (event.type === 'text' || event.type === 'reply') {
    if (!value) return;
    const finalText = event.type === 'reply';
    let message = event.nativeMessageId && group.messages.get(event.nativeMessageId);
    const tail = group.streaming;
    if (!message && tail && (!event.nativeMessageId || !tail.id || event.nativeMessageId === tail.id) &&
        (!finalText || value.startsWith(tail.raw))) message = tail;
    if (!message) message = transcriptMessage(group, 'Worker 输出', event, 'worker');
    if (event.nativeMessageId) {
      message.id = event.nativeMessageId;
      group.messages.set(event.nativeMessageId, message);
    }
    if (finalText) {
      message.row.dataset.phase = event.phase || 'reply';
      message.name.textContent = event.phase === 'commentary' ? 'Worker 说明' :
        event.phase === 'final_answer' ? 'Worker 最终回复' : 'Worker 回复';
      message.body.replaceChildren(markdown(value));
      if (event.phase === 'commentary') foldTranscriptCommentary(group, message);
      if (event.phase === 'final_answer') {
        group.hasFinal = true;
        enableTranscriptCopy(message, value);
      }
      group.streaming = undefined;
    } else {
      message.row.dataset.phase = 'streaming';
      message.raw += value;
      message.body.append(document.createTextNode(value));
      group.streaming = message;
    }
    return;
  }
  group.streaming = undefined;
  if (event.type === 'input') {
    const message = transcriptMessage(group, '会话输入', event, 'worker-input');
    message.body.textContent = value;
  } else if (event.type === 'tool_start' || event.type === 'tool_end') {
    appendTranscriptTool(group, event);
  } else {
    const label = { started: '回合开始', settled: '回合结束', status: '运行状态', error: '执行错误' }[event.type];
    if (!label) return;
    if (event.type === 'started') {
      group.startedAt ??= event.at;
      return;
    }
    if (event.type === 'settled') {
      group.settledAt = event.at;
      group.settledState = value;
    }
    const nativeTerminal = event.type === 'settled' && transcriptTerminalStates.get(value);
    if (event.type === 'settled' && (!value || nativeTerminal?.[1] === 'done')) return;
    const error = event.type === 'error' || nativeTerminal?.[1] === 'error';
    const line = element('p', undefined, 'transcript-event' + (error ? ' activity-error' : ''));
    const detail = nativeTerminal ? (nativeTerminal[1] === 'done' ? '' : nativeTerminal[0]) : value;
    line.append(element('time', transcriptTime(event.at)), element('span', detail ? label + ' · ' + detail : label));
    const log = currentTranscriptLog(group);
    if (error) {
      log.error = true;
      if (!log.interacted) log.detail.open = true;
    }
    log.items.append(line);
  }
}
function renderHistoricalTranscript(view) {
  const data = currentTaskDetail;
  if (data?.task?.id !== view.taskId) return;
  for (const assignment of list(data.assignments)) {
    const known = view.groups.get(assignment.id);
    if (known) {
      known.executionState = assignment.execution?.state;
      known.waitingFor = transcriptTaskWait(data.task, assignment.id);
      if (!known.epoch && assignment.epoch) {
        known.epoch = assignment.epoch;
        transcriptGroup(view, assignment.id);
      }
      renderTranscriptMeta(known);
      continue;
    }
    const events = [...list(assignment.execution?.activity)];
    const read = new Set();
    for (const receipt of taskInputReceipts(data)) {
      if (receipt.assignmentId !== assignment.id || !['read', 'covered'].includes(receipt.stage) || read.has(receipt.inputId)) continue;
      const input = list(data.inputs).find(value => value.id === receipt.inputId);
      if (input?.text) {
        read.add(receipt.inputId);
        events.push({ type: 'input', at: receipt.at, text: input.text });
      }
    }
    if (!events.length) continue;
    const group = transcriptGroup(view, assignment.id, assignment.execution?.placement?.harness);
    group.historical = true;
    group.content.append(element('p', '历史摘要 · 仅显示当时留存的活动', 'meta'));
    events.sort((left, right) => String(left.at || '').localeCompare(String(right.at || '')));
    for (const event of events) appendTranscriptActivity(group, event);
    renderTranscriptMeta(group);
  }
}
async function pullTaskTranscript(view) {
  if (taskTranscript !== view) return;
  const panel = $('#worker-transcript');
  const notice = $('#transcript-notice');
  let delay = 850;
  try {
    if (document.hidden) return;
    let page;
    do {
      page = await api('/v1/tasks/' + encodeURIComponent(view.taskId) + '/transcript?after=' + view.cursor);
      if (taskTranscript !== view) return;
      const followTail = panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 64;
      const groupsBefore = view.groups.size;
      const updated = new Set();
      for (const event of list(page.items)) {
        if (event.cursor <= view.cursor) continue;
        const group = transcriptGroup(view, event.assignmentId, event.harness);
        if (group.historical) {
          group.content.replaceChildren();
          group.historical = false;
          group.tools.clear();
          group.failedTools.clear();
          group.toolGroup = undefined;
          group.messages.clear();
          group.logs.clear();
          group.hasFinal = false;
          group.streaming = undefined;
          group.startedAt = group.settledAt = group.settledState = undefined;
          group.unidentifiedTool = false;
        }
        appendTranscriptActivity(group, event);
        updated.add(group);
        view.cursor = event.cursor;
      }
      for (const group of updated) renderTranscriptMeta(group);
      if (!page.hasMore) renderHistoricalTranscript(view);
      notice.textContent = view.groups.size ? '' : '当前任务尚无可显示的 Worker 会话记录。';
      if (followTail && (updated.size || view.groups.size > groupsBefore)) panel.scrollTop = panel.scrollHeight;
    } while (page.hasMore && list(page.items).length && !document.hidden);
  } catch (error) {
    if (taskTranscript === view) notice.textContent = '读取 Worker 会话失败，稍后重试。' + error.message;
    delay = 3000;
  } finally {
    if (taskTranscript === view) view.timer = setTimeout(() => void pullTaskTranscript(view), delay);
  }
}
`;
