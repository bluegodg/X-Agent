import { nativeWorkerHarnesses } from '../../kernel/shared/worker-preset.js';
import { clientTranscript } from './client-transcript.js';
import { clientWorkspaces } from './client-workspaces.js';

export const clientWork = clientTranscript + clientWorkspaces +
  'const supportedWorkerHarnesses = ' +
  JSON.stringify(nativeWorkerHarnesses) +
  ';\n' +
  String.raw`
function workerHarnessLabel(harness) {
  return ({ pi: 'Pi', dsh: 'DSH', codex: 'Codex', claude: 'Claude Code' })[harness] || harness;
}
function taskCaption(task) {
  if (task.title?.trim()) return task.title.trim();
  const goal = String(task.goal || '').trim();
  const topic = /^([^：:。！？；\n]{2,24})(?:：\s*|: +)\S/u.exec(goal);
  return topic?.[1].trim() || goal || '任务';
}
function conversationStorageKey() {
  return 'x-agent-conversation:' + (state.identity?.agentId || 'local') + ':' + (state.identity?.ownerId || 'owner');
}
function taskThreadReference(task) {
  const origin = list(state.information).find(info => info.taskId === task.id);
  return origin?.originalThreadRef || origin?.sourceId || task.threadId;
}
function ownerInformation(sourceId) {
  return list(state.information).find(info => info.sourceId === sourceId && info.actorId === state.identity?.ownerId);
}
function submissionContext() {
  const threadId = ensureConversation(), epoch = conversationEpoch, identity = conversationStorageKey();
  const session = ownerSession;
  return () => conversationEpoch === epoch && currentThreadId === threadId &&
    conversationStorageKey() === identity && ownerSession === session;
}
function rememberConversation() {
  try {
    if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(conversationStorageKey(), JSON.stringify({
      threadId: currentThreadId, taskId: currentTask, pendingSourceIds,
    }));
  } catch { /* Browser storage is optional; the server still owns durable messages. */ }
}
function ensureConversation() {
  const key = conversationStorageKey();
  if (conversationIdentity !== key) {
    if (conversationIdentity !== undefined) {
      conversationEpoch++;
      detailRequest++;
      currentTask = undefined;
      currentTaskDetail = undefined;
      detailSignature = '';
      const form = $('#message-form');
      if (form?.elements) form.elements.namedItem('taskId').value = '';
      const detail = $('#task-detail');
      if (detail) { detail.hidden = true; detail.replaceChildren(); }
      const empty = $('#empty-state');
      if (empty) empty.hidden = false;
    }
    conversationIdentity = key;
    currentThreadId = undefined;
    pendingSourceId = undefined;
    pendingSourceIds = [];
    pendingInformation = undefined;
    try {
      const saved = typeof sessionStorage === 'undefined' ? undefined : JSON.parse(sessionStorage.getItem(key) || 'null');
      if (saved && typeof saved.threadId === 'string' && saved.threadId.length <= 500) currentThreadId = saved.threadId;
      if (Array.isArray(saved?.pendingSourceIds)) pendingSourceIds = saved.pendingSourceIds
        .filter(id => typeof id === 'string' && id.length <= 500).slice(-100);
      else if (saved && typeof saved.pendingSourceId === 'string' && saved.pendingSourceId.length <= 500) pendingSourceIds = [saved.pendingSourceId];
      pendingSourceId = pendingSourceIds.at(-1);
      if (!currentTask && saved && list(state.tasks).some(task => task.id === saved.taskId)) currentTask = saved.taskId;
    } catch { /* Invalid local view state cannot change persisted task or message state. */ }
  }
  const task = list(state.tasks).find(value => value.id === currentTask);
  if (task?.threadId) currentThreadId = taskThreadReference(task);
  if (!currentThreadId) currentThreadId = crypto.randomUUID();
  rememberConversation();
  return currentThreadId;
}
function awaitingInformation() {
  if (!pendingSourceId) return;
  return ownerInformation(pendingSourceId) || pendingInformation;
}
function informationFeedback(info) {
  if (!info) return '消息正在提交。';
  const operation = info.id && list(state.operations).find(op => op.kind === 'information.decide' && op.payload?.informationId === info.id);
  if (operation?.state === 'failed') return '这条消息尚未安排执行：' + (operation.lastError || '中控处理失败，请查看运行记录。');
  if (operation?.state === 'uncertain') return '消息已保存，中控正在核对上次处理结果。';
  if (operation?.lastError && operation.state === 'pending') return '消息已保存，处理暂时遇到问题，正在重试：' + operation.lastError;
  const latestRoute = list(state.routingEvents).filter(event => event.informationId === info.id).reverse()
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))[0];
  if (latestRoute?.kind === 'handback') return 'Worker 已交回这条信息，中控会继续安排：' + (latestRoute.reason || '需要交给其他工作处理');
  if (info.status === 'reply_queued') return '答复已加入原会话的发件队列。';
  if (info.status === 'ignored' || info.status === 'deferred' || info.status === 'clarify')
    return '该消息的处理记录：' + (info.decisionReason || display(info.status));
  if (info.taskId) return '该消息已安排给 Worker。';
  return '消息已保存，中控正在关联任务并安排 Worker。';
}
function renderPendingInformation() {
  if (currentTask) return;
  const info = awaitingInformation();
  if (!info) return;
  const threadMessages = list(state.information).filter(value => value.threadId === info.threadId && value.actorId === state.identity?.ownerId);
  const threadReplies = list(state.workspaceReplies).filter(reply => [info, ...threadMessages].some(message => message.id === reply.id));
  const signature = JSON.stringify([info, threadMessages, threadReplies, state.routing, state.routingEvents, list(state.operations).filter(op => threadMessages.some(message => message.id === op.payload?.informationId))]);
  if (signature === detailSignature) return;
  detailSignature = signature;
  const root = $('#task-detail');
  root.replaceChildren();
  const timeline = element('div', undefined, 'timeline');
  const messages = [...threadMessages];
  if (!messages.some(value => value.sourceId === info.sourceId)) messages.push(info);
  for (const message of messages) {
    timelineEntry(timeline, '你', markdown(message.text), 'user', time(message.createdAt));
    if (message.status === 'ignored') continue;
    if (message.status === 'answered' && message.replyText) {
      timelineEntry(timeline, 'X-Agent · 中控', markdown(message.replyText), 'assistant', time(message.answeredAt));
      continue;
    }
    const workspaceReply = threadReplies.find(reply => reply.id === message.id);
    if (workspaceReply) {
      timelineEntry(timeline, 'X-Agent · 工作区', workspaceReplyBody(workspaceReply), 'assistant', time(workspaceReply.at));
      continue;
    }
    if (message.taskId) {
      const body = timelineEntry(timeline, 'X-Agent · 已关联任务', element('p', informationFeedback(message), 'task-progress'));
      button(body, '查看执行与回复', () => showTask(message.taskId), { className: 'text-button' });
      renderRoutingHistory(body, [message.id]);
    } else {
      const body = timelineEntry(timeline, 'X-Agent · 安排执行', element('p', informationFeedback(message), 'task-progress'));
      renderRoutingHistory(body, [message.id]);
    }
  }
  root.append(timeline);
  $('#empty-state').hidden = true;
  root.hidden = false;
  $('#composer-routing-label').textContent = '由中控理解并安排';
}
function taskTimeline(data) {
  const task = data.task || data;
  const rows = list(data.inputs).map((input, index) => ({ kind: 'input', input, at: input.createdAt || task.createdAt, order: index }));
  for (const reply of list(state.workspaceReplies).filter(reply => reply.taskId === task.id)) {
    const info = list(state.information).find(item => item.id === reply.id);
    if (info && !rows.some(row => row.input?.informationId === info.id))
      rows.push({kind:'workspace_request',text:info.text,at:info.createdAt,order:rows.length});
    rows.push({kind:'workspace_reply',reply,at:reply.at,order:rows.length});
  }
  const delivered = list(data.deliveredResults || data.acceptedResults);
  const seenDeliveries = new Set();
  for (const delivery of delivered) {
    if (!delivery.text || delivery.deliveryState !== 'acknowledged') continue;
    const assignmentId = delivery.assignmentId;
    const key = assignmentId + ':' + (delivery.replyId || 'legacy');
    if (seenDeliveries.has(key)) continue;
    seenDeliveries.add(key);
    rows.push({ kind: 'result', assignmentId, replyId: delivery.replyId, text: delivery.text,
      artifacts: list(delivery.artifacts), evidenceRefs: list(delivery.evidenceRefs),
      at: delivery.completedAt || delivery.acceptedAt || task.updatedAt,
      order: rows.length });
  }
  return rows.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')) || a.order - b.order);
}
function workerProfileDescriptors(node, harness) {
  const profiles = Array.isArray(node.agentProfiles)
    ? node.agentProfiles : harness === 'pi' ? [{ id: 'default', revision: '1' }] : [];
  return profiles.filter(profile => (profile.harness || 'pi') === harness);
}
function selectableWorkerNodes(harness, profileId, nodeId) {
  return list(state.nodes).filter(node => list(node.roles).includes('harness') &&
    list(node.harnesses).includes(harness) && (node.harnessCapabilities ? !!node.harnessCapabilities[harness] : harness === 'pi') && (!nodeId || node.id === nodeId) &&
    workerProfileDescriptors(node, harness).length > 0 &&
    (!profileId || workerProfileDescriptors(node, harness).some(profile => profile.id === profileId)))
    .sort((a, b) => Number(!!b.online) - Number(!!a.online));
}
function updateWorkerOptions(select, options, emptyText) {
  const previous = select.value;
  const entries = [{ value: '', label: emptyText }, ...options];
  if (previous && !entries.some(entry => entry.value === previous))
    entries.push({ value: previous, label: previous + '（当前不可用）', disabled: true });
  const signature = JSON.stringify(entries);
  if (select.dataset.options !== signature) {
    select.replaceChildren(...entries.map(entry => {
      const option = element('option', entry.label);
      option.value = entry.value;
      option.disabled = !!entry.disabled;
      return option;
    }));
    select.dataset.options = signature;
    select.value = previous;
  }
}
function renderHarnessSelection() {
  const root = $('#worker-selection');
  if (!root) return;
  root.hidden = !!currentTask;
  const harnessField = $('#worker-harness'), profileField = $('#worker-profile'), nodeField = $('#worker-node');
  const presetField = $('#worker-preset');
  if (presetField) updateWorkerOptions(presetField, list(state.workerPresets).map(preset => ({ value: preset.id,
    label: preset.name + ' · ' + workerHarnessLabel(preset.harness) + ' · v' + preset.revision })), '不指定预设');
  const preset = list(state.workerPresets).find(item => item.id === presetField?.value);
  updateWorkerOptions(harnessField, supportedWorkerHarnesses.map(harness => ({ value: harness,
    label: workerHarnessLabel(harness) + (selectableWorkerNodes(harness).length ? '' : '（尚未配置执行端）'),
    disabled: !selectableWorkerNodes(harness).length })), '由中控理解并安排');
  const harness = harnessField.value;
  const nodes = selectableWorkerNodes(harness);
  const profiles = new Map();
  for (const node of nodes) for (const profile of workerProfileDescriptors(node, harness)) {
    const versions = profiles.get(profile.id) || new Set();
    versions.add(profile.revision);
    profiles.set(profile.id, versions);
  }
  updateWorkerOptions(profileField, [...profiles].map(([id, versions]) => ({ value: id,
    label: id + ' · 版本 ' + [...versions].join(' / ') })), '使用该 Harness 的默认配置');
  updateWorkerOptions(nodeField, selectableWorkerNodes(harness, profileField.value).map(node => ({ value: node.id,
    label: node.id + (node.online ? ' · 在线' : ' · 离线，等待上线') })), '自动选择可用设备');
  populateWorkspaceSelector(preset?.nodeId || nodeField.value);
  harnessField.disabled = !!preset;
  profileField.disabled = !harness || !!preset;
  nodeField.disabled = !harness || !!preset;
  if (preset) {
    $('#worker-availability').textContent = [workerHarnessLabel(preset.harness), preset.agentProfileId,
      preset.model || '原生默认模型', preset.effort, preset.nodeId || '自动选择兼容设备'].filter(Boolean).join(' · ');
    return;
  }
  const ownerPreset = list(state.workerPresets).find(item => item.defaultForOwner);
  $('#worker-availability').textContent = harness
    ? nodes.length ? nodes.filter(node => node.online).length + ' 个在线 / ' + nodes.length + ' 个已配置执行端。可为离线设备排队，任务等待它上线后执行。' : '尚未配置 ' + harness + ' 执行端；不会回退为其他 Harness。'
    : '未指定时由中控理解请求；当前默认 ' + (ownerPreset
      ? ownerPreset.name + ' · ' + workerHarnessLabel(ownerPreset.harness) + ' · v' + ownerPreset.revision
      : (state.defaultHarness || 'pi') + (state.defaultAgentProfileId ? ' / ' + state.defaultAgentProfileId : '')) + '。';
}
function newTaskSubmission(text, sourceId, taskId) {
  const threadId = ensureConversation();
  if (taskId) return { path: '/v1/messages', body: { sourceId, text, threadId, taskId, followup: true } };
  const presetId = $('#worker-preset')?.value;
  const workspaceId = $('#worker-workspace')?.value || undefined;
  const workspace = workspaceId && list(state.workspaces).find(entry => entry.id === workspaceId && entry.access === 'write');
  if (workspaceId && !workspace) throw Error('所选工作区已不可用。');
  const selectedWorkspace = workspaceId ? { workspaceId } : {};
  if (presetId) {
    if (!list(state.workerPresets).some(preset => preset.id === presetId)) throw Error('所选预设已不可用，请重新选择。');
    return { path: '/v1/tasks', body: { sourceId, text, threadId, presetId, ...selectedWorkspace } };
  }
  const harness = $('#worker-harness')?.value || '';
  if (!harness) return { path: workspaceId ? '/v1/tasks' : '/v1/messages', body: { sourceId, text, threadId, ...selectedWorkspace } };
  const profileId = $('#worker-profile')?.value || '', nodeId = $('#worker-node')?.value || '';
  if (!supportedWorkerHarnesses.includes(harness) || !selectableWorkerNodes(harness, profileId, nodeId).length)
    throw Error('所选 Harness、运行配置或执行设备当前不可用，请重新选择。');
  if (workspace && nodeId && workspace.nodeId !== nodeId) throw Error('工作区和执行设备不匹配。');
  return { path: '/v1/tasks', body: { sourceId, text, threadId, harness, ...selectedWorkspace,
    ...(profileId ? { agentProfileId: profileId } : {}), ...(nodeId ? { nodeId } : {}) } };
}
function setView(view, section, remember = true) {
  const previousView = selectedView, previousSection = selectedSettingsSection;
  ({view, section} = workbenchRoute(view, section ?? selectedSettingsSection));
  if (view === 'settings') selectedSettingsSection = section;
  selectedView = view;
  for (const tab of $$('nav button[data-view]')) {
    tab.classList.toggle('selected', tab.dataset.view === view);
    if (tab.dataset.view === view) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  for (const page of $$('[data-page]')) page.hidden = page.dataset.page !== view;
  document.body.classList.remove('sidebar-open');
  if (view !== 'work') {
    setDrawer('inspector', false);
    setDrawer('inbox', false);
  }
  if (view === 'settings' || previousView === 'settings')
    showSettingsSection(view === 'settings', previousView !== view || previousSection !== section);
  if (remember) rememberWorkbenchView(view, section);
  renderHeader();
}
function renderHeader() {
  syncTaskPerspective();
  const task = currentTaskDetail?.task || list(state.tasks).find((t) => t.id === currentTask);
  const titles = {
    work: task ? taskCaption(task) : '工作台',
    settings: '设置',
    records: '运行记录',
  };
  $('#page-title').textContent = titles[selectedView];
  const inTask = selectedView === 'work' && Boolean(task);
  $('#page-title').title = inTask ? task.goal : titles[selectedView];
  $('#work-breadcrumb').hidden = !inTask;
  const executor = $('#task-executor');
  const placement = inTask ? list(currentTaskDetail?.assignments).at(-1)?.execution?.placement : undefined;
  executor.hidden = !placement?.harness;
  if (!executor.hidden) {
    const label = [workerHarnessLabel(placement.harness), placement.nodeId === 'host' ? 'Host' : placement.nodeId].filter(Boolean).join(' · ');
    if (executor.textContent !== label || executor.dataset.harness !== placement.harness) {
      executor.dataset.harness = placement.harness;
      executor.replaceChildren(glyph(supportedWorkerHarnesses.includes(placement.harness) ? 'agent-' + placement.harness : 'device'), element('span', label));
    }
    executor.title = '最近一次实际执行的 Agent 和节点';
  }
  $('#inspector-toggle').hidden = selectedView !== 'work' || !task;
  $('#task-status').hidden = selectedView !== 'work' || !task;
  if (task) {
    $('#task-status').textContent = display(task.status);
    $('#task-status').dataset.status = task.status;
  }
}
function setDrawer(which, open) {
  const id = which === 'inbox' ? '#inbox-panel' : '#task-inspector';
  const other = which === 'inbox' ? '#task-inspector' : '#inbox-panel';
  const control = which === 'inbox' ? '#inbox-toggle' : '#inspector-toggle';
  $(id).hidden = !open;
  $(control).setAttribute('aria-expanded', String(open));
  if (open) {
    $(other).hidden = true;
    $(which === 'inbox' ? '#inspector-toggle' : '#inbox-toggle').setAttribute('aria-expanded', 'false');
  }
  $('.main-shell').classList.toggle('has-drawer', !$('#inbox-panel').hidden || !$('#task-inspector').hidden);
}
function taskList() {
  const filter = $('#task-filter').value;
  const query = $('#task-search').value.trim().toLowerCase();
  const signature = JSON.stringify([state.tasks, currentTask, filter, query]);
  if (signature === listSignature) return;
  listSignature = signature;
  let tasks = list(state.tasks);
  if (filter === 'completed') tasks = tasks.filter((t) => t.status === 'completed');
  if (filter === 'waiting')
    tasks = tasks.filter((t) => String(t.status).startsWith('waiting') || t.status === 'needs_review');
  if (filter === 'active')
    tasks = tasks.filter((t) => !['completed', 'cancelled', 'failed', 'transferred'].includes(t.status));
  if (query) tasks = tasks.filter((t) => [t.title, t.goal, t.id].join(' ').toLowerCase().includes(query));
  tasks = tasks
    .slice()
    .sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
  renderList(
    '#tasks',
    tasks,
    (task) => {
      const row = element('button', undefined, 'task-row' + (task.id === currentTask ? ' selected' : ''));
      row.type = 'button';
      row.dataset.taskId = task.id;
      row.title = task.goal;
      row.setAttribute('aria-pressed', String(task.id === currentTask));
      const dot = element('span', undefined, 'status-dot');
      dot.dataset.status = task.status;
      const copy = element('span', undefined, 'task-row-copy');
      copy.append(
        element('span', taskCaption(task), 'task-title'),
        element(
          'span',
          display(task.status) + ' · ' + relativeTime(task.updatedAt || task.createdAt),
          'task-meta',
        ),
      );
      row.append(dot, copy);
      row.addEventListener('click', () => showTask(task.id));
      return row;
    },
    query ? '没有匹配的任务' : '还没有任务',
  );
}
function newTask(clearDraft = false) {
  conversationEpoch++;
  ensureConversation();
  detailRequest++;
  currentTask = undefined;
  currentTaskDetail = undefined;
  detailSignature = '';
  currentThreadId = crypto.randomUUID();
  pendingSourceId = undefined;
  pendingSourceIds = [];
  pendingInformation = undefined;
  rememberConversation();
  $('#task-detail').hidden = true;
  $('#task-detail').replaceChildren();
  $('#empty-state').hidden = false;
  $('#message-form').elements.namedItem('taskId').value = '';
  $('#composer-context').hidden = true;
  $('#composer-routing-label').textContent = '由中控理解并安排';
  if (clearDraft) for (const selector of ['#worker-preset', '#worker-harness', '#worker-profile', '#worker-node', '#worker-workspace']) {
    const field = $(selector); if (field) field.value = '';
  }
  renderHarnessSelection();
  if (clearDraft) $('#message-text').value = '';
  setDrawer('inspector', false);
  setView('work');
  taskList();
  $('#message-text').focus();
}
async function showTask(id, scroll = true) {
  if (scroll) conversationEpoch++;
  const request = ++detailRequest;
  try {
    const changed = currentTask !== id;
    currentTask = id;
    if (changed) {
      currentTaskDetail = undefined;
      detailSignature = '';
      $('#task-detail').replaceChildren();
    }
    setView('work');
    taskList();
    const data = await api('/v1/tasks/' + encodeURIComponent(id));
    if (request !== detailRequest || currentTask !== id) return;
    currentTaskDetail = data;
    bindTaskComposer(data);
    renderTask(data);
    renderInspector(data);
    renderHeader();
    if (scroll) $('#task-detail').scrollTop = 0;
  } catch (error) {
    notify(error.message, true);
  }
}
function bindTaskComposer(data) {
  const task = data.task || data;
  currentThreadId = taskThreadReference(task) || currentThreadId;
  pendingSourceIds = pendingSourceIds.filter(source => {
    const info = ownerInformation(source);
    return !info?.taskId && (!info || info.threadId === task.threadId);
  });
  pendingSourceId = pendingSourceIds.at(-1);
  if (!pendingSourceId) pendingInformation = undefined;
  rememberConversation();
  $('#empty-state').hidden = true;
  $('#task-detail').hidden = false;
  $('#message-form').elements.namedItem('taskId').value = task.id;
  $('#composer-context').hidden = false;
  $('#composer-task-label').textContent = '补充至：' + taskCaption(task);
  $('#composer-task-label').title = task.goal;
  $('#composer-routing-label').textContent = '追加到当前任务';
  renderHarnessSelection();
}
function timelineEntry(root, title, content, kind = 'assistant', meta) {
  content.classList.add(kind === 'user' ? 'user-message' : 'assistant-message');
  const row = element('article', undefined, 'timeline-entry ' + kind + '-entry');
  const marker = element('span', kind === 'user' ? '你' : 'X', 'entry-marker');
  const body = element('div', undefined, 'entry-content');
  const head = element('div', undefined, 'entry-heading');
  head.append(element('strong', title));
  if (meta) head.append(element('span', meta, 'meta'));
  body.append(head, content);
  row.append(marker, body);
  root.append(row);
  return body;
}
function artifactCard(artifact) {
  const card = element('div', undefined, 'artifact-card');
  card.append(glyph('file'));
  const copy = element('div', undefined, 'artifact-copy');
  copy.append(
    element('strong', artifact.name || '任务产物'),
    element(
      'span',
      artifact.bytes ? Math.max(1, Math.round(artifact.bytes / 1024)) + ' KB · 可下载' : '任务产物',
      'meta',
    ),
  );
  card.append(copy);
  const download = button(card, '下载', () => downloadArtifact(artifact), {
    icon: 'download',
    className: 'icon-button',
  });
  download.replaceChildren(glyph('download'));
  download.title = '下载 ' + (artifact.name || '产物');
  download.setAttribute('aria-label', download.title);
  return card;
}
function renderRoutingHistory(root, informationIds, taskId, data = {}) {
  const ids = new Set(informationIds);
  for (const info of list(state.information))
    if (ids.has(info.id) && info.parentInformationId) ids.add(info.parentInformationId);
  const events = list(data.routingEvents || state.routingEvents).filter(event =>
    ids.has(event.informationId) || ids.has(event.details?.sourceInformationId) ||
    (taskId && event.taskId === taskId));
  const routes = list(data.routing || state.routing).filter(route =>
    ids.has(route.informationId) || (taskId && route.taskId === taskId));
  if (!events.length && !routes.length) return;
  const history = element('details', undefined, 'disclosure');
  history.append(element('summary', '信息归属与转交记录'));
  const body = element('div', undefined, 'drawer-body');
  const names = { assigned: '已安排执行', handback: '已交回中控', reference: '仅供参考' };
  if (events.length) for (const event of events.slice().sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')))) {
    const task = list(state.tasks).find(value => value.id === event.taskId);
    const row = item(names[event.kind] || '归属更新', event.reason, time(event.at));
    if (task) button(row, '查看：' + task.goal, () => showTask(task.id), { className: 'text-button' });
    if (event.details?.remainderText) row.append(element('p', '后续处理：' + event.details.remainderText, 'meta'));
    const reads = list(event.details?.taskHistoryReads);
    if (reads.length) details(row, '中控参考过的任务', reads.map(read => ({
      操作: read.operation === 'query' ? '查找已有任务' : '读取任务历史',
      查询: read.query,
      任务: list(read.taskIds).map(id => list(state.tasks).find(task => task.id === id)?.goal || '历史任务'),
      范围: ({ overview: '概览', inputs: '输入', reports: '报告', decisions: '待决定事项', routing: '归属记录', activity: 'Worker 活动' })[read.section],
      时间: time(read.at),
    })));
    body.append(row);
  }
  else for (const route of routes) {
    const routeStatus = route.state === 'returned' ? '已交回中控' : route.state === 'handled' ? '已处理' : '执行中';
    body.append(item(route.role === 'reference' ? '仅供参考' : routeStatus,
      route.handback?.reason || route.reason, time(route.endedAt || route.createdAt)));
  }
  history.append(body);
  root.append(history);
}
function transferredWork(data) {
  const task = data.task || data;
  const routes = [...new Map([...list(state.routing), ...list(data.routing)].map(route => [route.id, route])).values()];
  const sources = new Set(routes.filter(route => route.taskId === task.id && route.role === 'work' && route.state === 'returned')
    .map(route => route.informationId));
  for (const input of list(data.inputs))
    if (input.disposition === 'returned' || input.handback) sources.add(input.informationId);
  // A partial handback creates a child information item; preserve its original conversation lineage.
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const info of list(state.information))
      if ((sources.has(info.parentInformationId) || info.parentTaskId === task.id) && !sources.has(info.id)) {
        sources.add(info.id); expanded = true;
      }
  }
  const current = new Map();
  for (const route of routes.filter(route => sources.has(route.informationId) && route.role === 'work' &&
    ['active', 'handled'].includes(route.state))) {
    const prior = current.get(route.informationId);
    if (!prior || Number(route.revision || 1) >= Number(prior.revision || 1)) current.set(route.informationId, route);
  }
  return [...new Set([...current.values()].filter(route => route.taskId !== task.id).map(route => route.taskId))]
    .flatMap(id => {
      const target = list(state.tasks).find(value => value.id === id);
      if (!target) return [];
      const replies = list(state.notifications).filter(notice => notice.taskId === id && !notice.decisionId &&
        notice.recipientId === state.identity?.ownerId && sources.has(notice.sourceInformationId) && notice.text);
      return [{ task: target, replies }];
    });
}
function renderTransferredWork(root, data) {
  for (const target of transferredWork(data)) {
    const card = item('已转交至：' + target.task.goal, '当前承接任务 · ' + display(target.task.status));
    button(card, '查看承接任务与回复', () => showTask(target.task.id), { className: 'text-button' });
    timelineEntry(root, 'X-Agent · 后续安排', card, 'assistant');
    for (const reply of target.replies.slice().sort((a, b) => String(a.at || '').localeCompare(String(b.at || ''))))
      timelineEntry(root, 'X-Agent · 承接任务回复', markdown(reply.text), 'assistant', time(reply.at));
  }
}
function renderTask(data) {
  const signature = JSON.stringify([data, state.workspaceReplies, state.routingEvents, state.routing, state.tasks, state.notifications]);
  if (signature === detailSignature) return;
  detailSignature = signature;
  const root = $('#task-detail');
  const previousTop = root.scrollTop;
  const openSections = new Set(Array.from(root.querySelectorAll('details[data-section][open]'), section => section.dataset.section));
  root.replaceChildren();
  const task = data.task || data;
  const timeline = element('div', undefined, 'timeline');
  function disclosure(key, title, className) {
    const section = element('details', undefined, className);
    section.dataset.section = key;
    section.open = openSections.has(key);
    const summary = element('summary');
    summary.append(glyph('chevron'), element('span', title));
    section.append(summary);
    return section;
  }
  const inputs = list(data.inputs);
  if (!inputs.length) timelineEntry(timeline, '收到的信息', markdown(task.goal), 'user', time(task.createdAt));
  for (const entry of taskTimeline(data)) {
    if (entry.kind === 'input') {
      const input = entry.input;
      const info = list(state.information).find(value => value.id === input.informationId);
      const own = input.actorId === state.identity?.ownerId && info?.kind !== 'observation';
      const label = info?.kind === 'observation' ? '主动观察' : own ? '你' :
        list(state.peers).find(peer => peer.id === input.actorId)?.displayName || input.actorId || '收到的信息';
      const body = timelineEntry(timeline, label, markdown(input.text), own ? 'user' : 'assistant', time(entry.at));
      if (input.role === 'reference') body.append(badge('reference'));
      if (input.deliveryIntent) {
        const intent = input.deliveryIntent;
        const delivery = disclosure('delivery-' + input.id, '输入投递记录', 'delivery-note');
        delivery.append(element('p', '中控投递：' + (task.preferredHarness === 'external' && intent.selection === 'default'
          ? '外协补充消息，原生时机由对方决定'
          : ({ steer: '及时引导', followup: '当前工作结束后处理', passive: '静默参考' })[intent.timing]) +
          ' · 空闲时' + (intent.wake ? '允许唤醒' : '不唤醒') + (intent.reason ? ' · ' + intent.reason : ''), 'meta'));
        const actual = list(input.consumptionHistory).filter(value => value.delivery).at(-1)?.delivery || list(input.deliveryHistory).filter(value => value.applied).at(-1)?.applied;
        if (actual) delivery.append(element('p', '实际投递：' + ({ steer: 'steer', followup: 'followup', passive: '静默上下文', start: '启动上下文' })[actual.appliedTiming] +
          ' · 接收时 ' + (actual.busy ? '运行中' : '空闲'), 'meta'));
        const read = list(input.consumptionHistory).find(value => value.stage === 'covered') || list(input.consumptionHistory).find(value => value.stage === 'read');
        if (read) delivery.append(element('p', read.stage === 'covered' ? '原生事实：已读，并经过模型回合' : '原生事实：已读', 'meta'));
        body.append(delivery);
      }
      if (input.disposition === 'returned' || input.handback) {
        body.append(badge('returned'));
        if (input.handback?.reason) body.append(element('p', input.handback.reason, 'task-progress'));
        if (input.handback?.partial) body.append(element('p', '已保留部分进展，后续请求由中控继续安排。', 'meta'));
        if (input.handback?.remainderText) body.append(element('p', '待继续处理：' + input.handback.remainderText, 'meta'));
      } else if (input.disposition === 'handled') body.append(badge('handled'));
    } else if (entry.kind === 'workspace_request') {
      timelineEntry(timeline, '你', markdown(entry.text), 'user', time(entry.at));
    } else if (entry.kind === 'workspace_reply') {
      timelineEntry(timeline, 'X-Agent · 工作区', workspaceReplyBody(entry.reply), 'assistant', time(entry.at));
    } else {
      const body = timelineEntry(timeline, 'X-Agent',
        markdown(entry.text), 'assistant', time(entry.at));
      body.dataset.assignmentId = entry.assignmentId;
      for (const artifact of entry.artifacts) body.append(artifactCard(artifact));
    }
  }
  renderTransferredWork(timeline, data);
  for (const info of list(state.information).filter(value => value.threadId === task.threadId &&
    value.actorId === state.identity?.ownerId && !value.taskId && pendingSourceIds.includes(value.sourceId))) {
    timelineEntry(timeline, '你 · 消息已保存', markdown(info.text), 'user', time(info.createdAt));
    timelineEntry(timeline, 'X-Agent · 安排执行', element('p', informationFeedback(info), 'task-progress'));
  }
  const evidence = disclosure('task-evidence', '任务记录', 'task-evidence');
  if (list(data.assignments).length) {
    const group = element('div', undefined, 'run-group');
    for (const assignment of data.assignments) {
      const execution = assignment.execution;
      const row = element('div', undefined, 'execution-card');
      const dot = element('span', undefined, 'status-dot');
      dot.dataset.status = assignment.state === 'closed' ? 'completed' : execution?.state || assignment.state;
      row.append(dot);
      const harness = execution?.placement?.harness || assignment.harness;
      const name = harness === 'external' ? '外部协作' : workerHarnessLabel(harness) || 'Worker';
      const phase = ({ active: '当前派工', closed: '派工已结束', superseded: '已重新派工' })[assignment.state] || display(assignment.state);
      const progress = execution ? 'Worker ' + display(execution.state) : assignment.state === 'active' ? '等待启动' : '未启动';
      row.append(element('span', '第 ' + assignment.epoch + ' 次 · ' + phase + ' · ' + name + ' · ' + progress, 'execution-title'));
      const nodeId = execution?.placement?.nodeId || assignment.nodeId;
      if (nodeId) row.append(element('span', nodeId, 'meta'));
      const profileId = execution?.spec?.agentProfileId || assignment.agentProfileId;
      if (profileId) row.append(element('span', '配置 ' + profileId +
        (execution?.spec?.agentProfileRevision ? ' @' + execution.spec.agentProfileRevision : ''), 'meta'));
      const preset = execution?.spec?.workerPreset || task.workerPreset;
      if (preset) {
        row.append(element('span', '预设 ' + preset.name + ' v' + preset.revision, 'meta'));
        details(row, '本次请求的设置', {
          '模型': preset.model || '原生默认', '思考力度': preset.effort || '原生默认',
          ...(preset.style ? { '附加风格': preset.style } : {}),
        });
      }
      group.append(row);
    }
    evidence.append(element('h3', '派工进展'), group);
  }
  if (task.status !== 'completed') {
    const summary = {
      queued: '任务已受理，等待安排执行。',
      running: '正在推进这项工作。',
      idle: '本轮已结束，任务仍开放。没有待答问题，也没有新的结果交付。',
      waiting_input: '正在等待后续输入。',
      waiting_decision: '有事项需要你决定。',
      waiting_external: '正在等待必要的协作结果。',
      waiting_device: '等待获准设备上线。',
      recoverable: '已保存进展，等待恢复执行。',
      needs_review: '正在核对结果的执行归属与交付条件。',
      cancel_requested: '停止请求已登记，正在核对执行状态。',
      cancelled: '此任务已停止。',
      failed: '执行遇到问题，可查看详情后决定如何处理。',
      transferred: '后续请求已交回中控重新安排，此处保留原任务的处理与转交记录。',
    };
    timelineEntry(
      timeline,
      'X-Agent',
      element('p', summary[task.status] || display(task.status), 'task-progress'),
      'assistant',
    );
  }
  const pending = list(data.decisions).filter((d) => d.status === 'pending');
  if (pending.length) {
    const prompt = element('div', undefined, 'pending-callout');
    prompt.append(glyph('inbox'), element('span', pending.length + ' 项内容需要你确认'));
    button(prompt, '查看待办', () => setDrawer('inbox', true), { className: 'text-button' });
    timeline.append(prompt);
  }
  renderRoutingHistory(evidence, inputs.map(input => input.informationId), task.id, data);
  details(evidence, '明确的工作要求', task.criteria);
  details(evidence, '结果交付记录', data.deliveredResults || data.acceptedResults || []);
  if (list(data.assessments || data.acceptances).length)
    details(evidence, '历史验收记录', data.assessments || data.acceptances);
  details(evidence, '派工记录', data.assignments || []);
  const managed = taskWork(data);
  if (managed.length) {
    const progress = element('div', undefined, 'run-group');
    for (const work of managed) {
      const row = element('div', undefined, 'execution-card');
      row.append(element('span', (work.kind === 'subagent' ? '子 Agent' : '后台作业') + ' · ' + workState(work), 'execution-title'));
      row.append(element('span', work.label || shortId(work.id), 'meta'));
      row.title = work.id + ' · 所属派工 ' + work.assignmentId;
      progress.append(row);
    }
    timelineEntry(timeline, '作业与子 Agent', progress, 'assistant');
  }
  if (taskInputReceipts(data).length) details(evidence, '输入送达与会话消费', taskInputReceipts(data));
  timeline.append(evidence);
  root.append(timeline);
  root.scrollTop = previousTop;
}
async function taskAction(actionName) {
  const task = currentTaskDetail?.task;
  if (!task) return;
  const path = '/v1/tasks/' + encodeURIComponent(task.id);
  if (actionName === 'stop') {
    if (await confirmAction('停止这项任务？', '中控会登记停止请求，并核对执行体的实际停止状态。', '请求停止'))
      await action(() => api(path + '/stop', {}), '已请求停止');
    return;
  }
  if (actionName === 'resume' || actionName === 'accept') {
    if (
      actionName === 'accept' &&
      !(await confirmAction(
        '确认任务结果',
        '请确认是否交付这份结果。此操作会保存你的明确确认。',
        '确认结果',
      ))
    )
      return;
    await action(
      () => api(path + '/' + actionName, {}),
      actionName === 'resume' ? '已请求继续' : '已提交结果确认',
    );
    return;
  }
  let fields,
    title,
    submitLabel = '保存';
  if (actionName === 'requirements') {
    title = '修改任务要求';
    fields = [
      { name: 'goal', label: '任务目标（保存在中控）', type: 'textarea', value: task.goal, required: true },
      {
        name: 'extra',
        label: '追加完成要求（可选）',
        type: 'textarea',
        placeholder: '例如：保留来源、使用中文、包含关键数字…',
      },
    ];
  }
  if (actionName === 'migrate') {
    title = '切换执行设备';
    fields = [
      {
        name: 'nodeId',
        label: '目标设备',
        type: 'select',
        required: true,
        options: list(state.nodes)
          .filter((n) => !n.id.startsWith('peer:'))
          .map((n) => [n.id, n.id + (n.online ? ' · 在线' : ' · 离线')]),
      },
      { type: 'info', text: '中控会先核对旧运行及在途动作，保持同一项任务继续执行。' },
    ];
    submitLabel = '安排迁移';
  }
  if (actionName === 'delegate') {
    title = '请求外部协作';
    fields = [
      {
        name: 'peerId',
        label: '协作者',
        type: 'select',
        required: true,
        options: list(state.peers).map((p) => [p.id, p.displayName || p.id]),
      },
      { name: 'goal', label: '需要对方完成什么？', type: 'textarea', required: true },
      { name: 'required', label: '这项协作是完成当前任务的必要条件', type: 'checkbox', value: true },
    ];
    submitLabel = '发起协作';
  }
  if (actionName === 'followup') {
    title = '安排后续跟进';
    const questions = list(currentTaskDetail.decisions).filter(question => question.status === 'pending');
    fields = [
      { name: 'recipientId', label: '接收者编号', required: true },
      { name: 'text', label: '跟进内容', type: 'textarea', required: true },
      {
        name: 'dueAt',
        label: '提醒时间（可选）',
        type: 'datetime-local',
        description: '留空只记录建议，不自动反复催办。',
      },
    ];
    if (questions.length) {
      fields.push({
        name: 'decisionId',
        label: '发送条件',
        type: 'select',
        options: [
          ['', '独立提醒'],
          ...questions.map(question => [question.id, '仍待 ' + question.recipientId + ' 回答：' + question.question]),
        ],
      });
    }
    submitLabel = '保存跟进';
  }
  if (!fields) return;
  const values = await askDialog(title, fields, submitLabel);
  if (!values) return;
  if (actionName === 'requirements') {
    const criteria = values.extra.trim()
      ? [
          ...list(task.criteria),
          { id: crypto.randomUUID(), description: values.extra.trim(), kind: 'content', required: true },
        ]
      : undefined;
    await action(() => api(path + '/requirements', { goal: values.goal, ...(criteria ? { criteria } : {}) }));
  } else if (actionName === 'migrate')
    await action(() => api(path + '/migrate', { nodeId: values.nodeId }), '已安排迁移');
  else if (actionName === 'delegate')
    await action(
      () => api(path + '/delegate', { peerId: values.peerId, goal: values.goal, required: values.required }),
      '已发起协作',
    );
  else if (actionName === 'followup')
    await action(() =>
      api(path + '/followups', {
        recipientId: values.recipientId,
        text: values.text,
        ...(values.dueAt ? { dueAt: new Date(values.dueAt).toISOString() } : {}),
        ...(values.decisionId ? { decisionId: values.decisionId } : {}),
      }),
    );
}
function taskWork(data) {
  const records = list(data.work).length ? list(data.work) : list(data.assignments).flatMap(assignment => list(assignment.execution?.work));
  return Array.from(new Map(records.map(record => [record.assignmentId + ':' + record.id, record])).values());
}
function taskInputReceipts(data) {
  return list(data.inputReceipts).length ? list(data.inputReceipts) : list(data.assignments).flatMap(assignment => list(assignment.execution?.inputs));
}
function workState(work) {
  return ({ active: '执行中', stopping: '正在停止', completed: '执行已结束', failed: '执行失败', stopped: '已停止', unknown: '结果待核对' })[work.state] || String(work.state || '—');
}
function wakeState(stage) {
  return ({ pending: '结果待投递', queued: '结果已排队，等待会话读取', read: '结果已进入父会话', withdrawn: '无需继续投递' })[stage] || '暂无结果投递';
}
async function managedWorkAction(task, work, actionName, disposition) {
  let body = { action: actionName };
  if (actionName === 'stop') {
    if (!(await confirmAction('停止这项工作？', '向原执行运行请求停止，并等待执行节点确认；仅发出请求不代表已经停止。', '请求停止'))) return;
  } else if (actionName === 'input') {
    const value = await askDialog('给子 Agent 补充信息', [{ name: 'text', label: '补充内容', type: 'textarea', required: true }], '发送补充');
    if (!value) return;
    body.input = { id: crypto.randomUUID(), text: value.text };
  } else if (actionName === 'handoff') {
    const value = await askDialog('明确移交后台工作', [
      { type: 'info', text: '移交后父 Worker 可先继续，工作仍会被记录；这不会停止执行，也不会把未知结果改成已完成。' },
      { name: 'summary', label: '移交安排与原因', type: 'textarea', required: true },
    ], '确认移交');
    if (!value) return; body.summary = value.summary;
  } else if (actionName === 'reattach') {
    if (!(await confirmAction('重新纳入父 Worker 的工作？', '恢复跟踪此项工作的执行及结果投递。', '重新纳入'))) return;
  } else if (actionName === 'reconcile') {
    const value = await askDialog('核对工作实际结果', [
      { type: 'info', text: (work.kind === 'subagent' ? '子 Agent' : '后台作业') + ' · ' + work.id + ' · 所属派工 ' + work.assignmentId },
      { name: 'summary', label: '你实际检查的结果与依据', type: 'textarea', required: true },
    ], disposition === 'completed' ? '登记已完成' : '登记确认未执行');
    if (!value) return; body = { ...body, disposition, summary: value.summary };
  }
  await action(async () => {
    const receipt = await api('/v1/tasks/' + encodeURIComponent(task.id) + '/assignments/' + encodeURIComponent(work.assignmentId) + '/work/' + encodeURIComponent(work.id) + '/control', body);
    notify(receipt.stage === 'confirmed' ? '执行节点已确认，状态已保存' : '请求已登记，等待原执行节点确认');
  }, '');
}
function renderManagedWork(root, data, task) {
  const works = taskWork(data);
  if (works.length) {
    root.append(element('h3', '作业与子 Agent'));
    const group = element('div', undefined, 'managed-work-list');
    for (const work of works) {
      const row = item(work.label || (work.kind === 'subagent' ? '子 Agent' : '后台作业'), workState(work), '所属派工 ' + work.assignmentId + ' · 第 ' + work.epoch + ' 次');
      row.dataset.workId = work.id;
      row.append(element('p', (work.attachment === 'handed_off' ? '已明确移交' : '父 Worker 跟踪中') + ' · ' + wakeState(work.resultWake?.stage), 'meta'));
      row.append(element('div', '工作编号 ' + work.id, 'meta work-reference'));
      if (work.parentId) row.append(element('div', '父工作 ' + work.parentId, 'meta work-reference'));
      if (work.ref) row.append(element('div', '原生引用 ' + work.ref, 'meta work-reference'));
      if (work.result?.text || work.result?.error) details(row, '实际结果与错误', work.result);
      const controls = element('div', undefined, 'actions work-controls');
      const add = (name, label, disposition) => button(controls, label, () => managedWorkAction(task, work, name, disposition), { className: 'secondary-button', action: 'work-' + name });
      if (['active', 'stopping'].includes(work.state)) add('stop', '停止工作');
      if (work.kind === 'subagent' && work.state === 'active') add('input', '补充信息');
      if (work.attachment === 'handed_off') add('reattach', '重新纳入');
      else if (work.state === 'active') add('handoff', '明确移交');
      if (work.state === 'unknown') { add('reconcile', '核实已完成', 'completed'); add('reconcile', '核实未执行', 'not_executed'); }
      row.append(controls); group.append(row);
    }
    root.append(group);
  }
  const receipts = taskInputReceipts(data);
  if (receipts.length) {
    root.append(element('h3', '输入送达与会话消费'));
    root.append(element('p', '已排队、进入会话和后续回合覆盖是不同的执行事实。', 'meta'));
    for (const receipt of receipts) {
      const stage = ({ queued: '已排队', read: '已进入原生会话', covered: '后续模型回合已覆盖' })[receipt.stage] || receipt.stage;
      const row = item(stage, receipt.inputId, '所属派工 ' + receipt.assignmentId + ' · ' + time(receipt.at));
      row.dataset.inputId = receipt.inputId;
      if (receipt.nativeMessageId) row.append(element('div', '原生消息 ' + receipt.nativeMessageId, 'meta work-reference'));
      root.append(row);
    }
  }
}
function renderInspector(data) {
  const root = $('#task-inspector');
  root.replaceChildren();
  const task = data.task || data;
  const header = element('div', undefined, 'drawer-header');
  header.append(element('h2', '任务详情'));
  button(header, '关闭', () => setDrawer('inspector', false), { icon: 'close', className: 'icon-button' });
  root.append(header);
  const body = element('div', undefined, 'drawer-body');
  body.append(element('h3', task.goal), badge(task.status));
  const properties = element('dl', undefined, 'task-properties');
  for (const [label, value] of [
    ['任务编号', shortId(task.id)],
    ['Worker Harness', task.preferredHarness || '待安排'],
    ['运行配置', task.agentProfileId || task.authorization?.nativeAgent?.profileId || '默认'],
    ['执行设备', task.preferredNodeId || '自动安排'],
    ['创建时间', time(task.createdAt)],
    ['最近更新', time(task.updatedAt)],
  ]) {
    properties.append(element('dt', label), element('dd', value));
  }
  body.append(properties);
  appendWorkspaceBindings(body, data);
  if (list(data.assignments).length) details(body, '执行分派', data.assignments);
  const actions = element('div', undefined, 'task-actions');
  for (const [name, title, iconName] of [
    ['resume', '继续任务', 'play'],
    ['stop', '停止任务', 'stop'],
    ['accept', '确认结果', 'check'],
    ['requirements', '修改要求', 'file'],
    ['migrate', '切换设备', 'device'],
    ['delegate', '请求外部协作', 'contacts'],
    ['followup', '安排跟进', 'clock'],
  ])
    button(actions, title, () => taskAction(name), {
      action: name,
      icon: iconName,
      className: name === 'stop' ? 'secondary-button danger-button' : 'secondary-button',
    });
  body.append(actions);
  if (list(data.artifacts).length) {
    body.append(element('h3', '任务产物'));
    for (const artifact of data.artifacts) body.append(artifactCard(artifact));
  }
  if (list(data.dependencies).length) {
    body.append(element('h3', '外部协作'));
    for (const dependency of data.dependencies) {
      const row = item(dependency.goal, dependency.result, display(dependency.state));
      row.append(badge(dependency.state));
      body.append(row);
    }
  }
  const uncertain = list(data.assignments).flatMap(assignment => list(assignment.execution?.nativeEffects)
    .filter(effect => effect.effect !== 'read' && (effect.state === 'unknown' ||
      (effect.state === 'started' && !['starting', 'running'].includes(assignment.execution.state))))
    .map(effect => ({ assignment, effect })));
  if (uncertain.length) {
    body.append(element('h3', '需要核对的原生动作'));
    for (const { assignment, effect } of uncertain) {
      const row = item(effect.toolName, '请先核实执行设备上的实际结果。核对只登记事实，不会自动完成或继续任务。', effect.toolCallId);
      for (const [label, disposition] of [['已执行完成', 'completed'], ['确认未执行', 'not_executed']])
        button(row, label, async () => {
          const answer = await askDialog('核对原生动作', [
            { type: 'info', text: effect.toolName + ' · ' + effect.toolCallId },
            { name: 'summary', label: '实际核对的结果与依据', type: 'textarea', required: true },
          ], label);
          if (!answer) return;
          await action(async () => {
            const receipt = await api('/v1/tasks/' + encodeURIComponent(task.id) + '/assignments/' +
              encodeURIComponent(assignment.id) + '/native-effects/' + encodeURIComponent(effect.toolCallId) + '/reconcile',
              { disposition, summary: answer.summary });
            notify(receipt.stage === 'confirmed' ? '执行节点已确认并保存核对结果' : '核对请求已登记，等待原执行节点确认');
          }, '');
        }, { className: 'secondary-button' });
      body.append(row);
    }
  }
  renderManagedWork(body, data, task);
  renderRoutingHistory(body, list(data.inputs).map(input => input.informationId), task.id, data);
  details(body, '明确的工作要求', task.criteria);
  details(body, '结果交付记录', data.deliveredResults || data.acceptedResults || []);
  if (list(data.assessments).length) details(body, '历史验收记录', data.assessments);
  details(body, '更多任务记录', data);
  root.append(body);
}
function renderInbox() {
  const pending = list(state.decisions).filter((d) => d.status === 'pending');
  const clarifications = list(state.clarifications).filter((c) => c.state === 'pending');
  const followups = list(state.followups).filter((f) => f.state !== 'resolved');
  const count = pending.length + clarifications.length;
  $('#inbox-count').textContent = count;
  $('#inbox-count').hidden = !count;
  $('#inbox-toggle').classList.toggle('has-pending', count > 0);
  const signature = JSON.stringify([pending, clarifications, followups]);
  if (signature === inboxSignature) return;
  inboxSignature = signature;
  renderList(
    '#decisions',
    pending,
    (decision) => {
      const card = item(display(decision.kind), decision.question, relativeTime(decision.createdAt));
      card.dataset.decisionId = decision.id;
      const field = element('textarea');
      field.rows = 2;
      field.placeholder = '补充信息或说明你的决定…';
      field.setAttribute('aria-label', '答复');
      field.value = responseDrafts.get(decision.id) || '';
      field.addEventListener('input', () => responseDrafts.set(decision.id, field.value));
      card.append(field);
      const actions = element('div', undefined, 'actions');
      for (const [label, approved] of [
        ['同意 / 继续', true],
        ['拒绝', false],
      ]) {
        const control = button(
          actions,
          label,
          async () => {
            if (
              await action(
                () =>
                  api('/v1/decisions/' + encodeURIComponent(decision.id), {
                    approved,
                    ...(field.value.trim() ? { response: field.value.trim() } : {}),
                  }),
                '决定已保存',
              )
            )
              responseDrafts.delete(decision.id);
          },
          { className: approved ? 'primary-button' : 'secondary-button' },
        );
        control.dataset.approved = String(approved);
      }
      button(actions, '查看任务', () => showTask(decision.taskId), { className: 'text-button' });
      card.append(actions);
      return card;
    },
    '当前没有需要你决定的事项。',
  );
  renderList(
    '#clarifications',
    clarifications,
    (record) => {
      const card = item('补充说明', record.question, relativeTime(record.createdAt));
      if (record.requesterId === state.identity?.ownerId)
        button(
          card,
          '补充说明',
          async () => {
            const value = await askDialog(
              '补充说明',
              [
                { type: 'info', text: record.question },
                { name: 'text', label: '你的补充', type: 'textarea', required: true },
              ],
              '发送补充',
            );
            if (value)
              await action(
                () =>
                  api('/v1/clarifications/' + encodeURIComponent(record.id) + '/reply', { text: value.text }),
                '补充已发送',
              );
          },
          { className: 'secondary-button' },
        );
      else card.append(element('p', '等待 ' + record.requesterId + ' 补充', 'meta'));
      return card;
    },
    '暂无需要补充的说明。',
  );
  renderList(
    '#followups',
    followups,
    (followup) =>
      item(
        followup.text,
        followup.reason,
        display(followup.state) + ' · ' + (time(followup.dueAt) || '未设自动提醒'),
      ),
    '暂无待跟进事项。',
  );
}
`;
