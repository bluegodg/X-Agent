export const clientPages = String.raw`
function renderChrome() {
  renderHarnessSelection();
  const tasks = list(state.tasks);
  const active = tasks.filter((t) => !['completed', 'cancelled', 'failed', 'transferred'].includes(t.status)).length;
  $('#work-count').textContent = tasks.length;
  $('#stats').replaceChildren(
    element('span', active + ' 项进行中'),
    element('span', tasks.filter((t) => t.status === 'completed').length + ' 项已完成'),
  );
  $('#owner-name').textContent = '主人';
  $('#owner-name').title = state.identity?.ownerId || '';
  $('#connection').textContent = '已连接';
  $('#connection').title = '最近同步：' + new Date().toLocaleTimeString();
  renderHeader();
  taskList();
  renderInbox();
  renderCoordinator();
}
function requestCoordinatorReview(taskId) {
  return action(
    () => api('/v1/coordinator/review', taskId ? { taskId } : {}),
    '已请中控查看近况',
  );
}
function renderCoordinator() {
  const coordinator = state.coordinator || {};
  const sessions = list(coordinator.sessions);
  const main = sessions.find((session) => session.scopeKey === 'owner-main');
  const events = list(coordinator.events);
  const pending = events.filter((event) => event.state === 'pending').length;
  const running = events.filter((event) => event.state === 'running').length;
  const status = coordinator.enabled === false ? '中控未启用' : !main ? '主会话等待首次协调' :
    ({ thinking: '正在协调', idle: '等待事件', failed: '上次协调未完成' }[main.state] || '等待同步');
  const metadata = [status, ...(main ? ['第 ' + main.generation + ' 代'] : []),
    pending + ' 项待协调', ...(running ? [running + ' 项正在处理'] : [])].join(' · ');
  const strip = $('#coordinator-status');
  if (strip) {
    strip.replaceChildren(element('span', '中控', 'coordinator-label'), element('span', metadata, 'meta'));
    button(strip, '查看协调记录', () => setView('records'), { className: 'text-button' });
  }
  const root = $('#coordinator-details');
  if (!root) return;
  const heading = element('div', undefined, 'panel-heading');
  heading.append(element('h3', '中控主会话'));
  const actions = element('div', undefined, 'actions');
  const review = button(actions, '请中控查看近况', () => requestCoordinatorReview(), { action: 'coordinator-review' });
  review.disabled = coordinator.enabled === false;
  if (currentTask) {
    const taskReview = button(actions, '查看当前任务', () => requestCoordinatorReview(currentTask), { action: 'coordinator-task-review' });
    taskReview.disabled = coordinator.enabled === false;
  }
  heading.append(actions);
  root.replaceChildren(heading, element('p', metadata, 'section-description'));
  root.append(element('p', list(coordinator.turns).length + ' 个已记录回合' +
    (sessions.length > 1 ? ' · ' + (sessions.length - (main ? 1 : 0)) + ' 个隔离协作会话' : ''), 'meta'));
  const recent = events.filter((event) => event.summary || event.error)
    .sort((a, b) => String(b.completedAt || b.createdAt || '').localeCompare(String(a.completedAt || a.createdAt || '')))
    .slice(0, 4);
  root.append(element('h4', '近期协调', 'coordinator-section-title'));
  if (!recent.length) root.append(element('p', '收到重要变化后，中控的判断摘要会显示在这里。', 'meta'));
  for (const event of recent) {
    const task = list(state.tasks).find((entry) => entry.id === event.taskId);
    const card = item(task?.goal || '整体近况', event.summary || '本次协调未完成，等待重试或进一步处理。',
      display(event.state) + ' · ' + time(event.completedAt || event.createdAt));
    root.append(card);
  }
  root.append(element('h4', '动作结果', 'coordinator-section-title'));
  const names = { notice_owner: '通知主人', add_input: '补充工作输入', schedule_followup: '安排跟进', request_decision: '提出待决定事项' };
  const outcomes = list(coordinator.actions).slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).slice(0, 6);
  if (!outcomes.length) root.append(element('p', '当前没有新增协调动作。', 'meta'));
  for (const outcome of outcomes) {
    const task = list(state.tasks).find((entry) => entry.id === outcome.taskId);
    root.append(item((names[outcome.kind] || '协调动作') + ' · ' + (outcome.status === 'applied' ? '已应用' : outcome.status === 'rejected' ? '未应用' : display(outcome.status)),
      outcome.reason, [task?.goal, time(outcome.createdAt)].filter(Boolean).join(' · ')));
  }
}
function renderMemory() {
  const memory = state.memory || {};
  const facts = Array.isArray(memory) ? memory : list(memory.facts);
  renderList(
    '#memories',
    facts,
    (fact) => {
      const card = item(
        fact.key || fact.id,
        fact.text || fact.value,
        '版本 ' + (fact.version || fact.currentVersion || 1),
      );
      card.append(badge(fact.status || (fact.active ? 'active' : 'inactive')));
      const actions = element('div', undefined, 'actions');
      button(
        actions,
        '忘记',
        async () => {
          if (
            await confirmAction(
              '忘记这条记忆？',
              '助手将停止使用该条记忆，并按交付记录处理受影响的上下文。',
              '确认忘记',
            )
          )
            await action(
              () => api('/v1/memory/' + encodeURIComponent(fact.key || fact.id), undefined, 'DELETE'),
              '已停止使用这条记忆',
            );
        },
        { className: 'text-button danger-button' },
      );
      details(card, '来源与记录', fact);
      card.append(actions);
      return card;
    },
    '暂无长期记忆。',
  );
  renderList(
    '#learning',
    list(memory.candidates || state.learningCandidates).filter((c) =>
      ['pending', 'awaiting_confirmation'].includes(c.state || c.status),
    ),
    (candidate) => {
      const card = item(candidate.key || '学习建议', candidate.text);
      const actions = element('div', undefined, 'actions');
      for (const [title, approved] of [
        ['保留', true],
        ['不保留', false],
      ])
        button(
          actions,
          title,
          () =>
            action(() =>
              api('/v1/memory/candidates/' + encodeURIComponent(candidate.id) + '/resolve', { approved }),
            ),
          { className: approved ? 'primary-button' : 'secondary-button' },
        );
      card.append(actions);
      details(card, '来源', candidate);
      return card;
    },
    '暂无待确认建议。',
  );
  const records = [
    ...list(memory.deliveries || state.memoryDeliveries).map((value) => ({
      ...value,
      recordType: '记忆使用',
      recordKind: 'memory',
    })),
    ...list(state.disclosures || memory.disclosures).map((value) => ({
      ...value,
      recordType: '对外发送',
      recordKind: 'disclosure',
    })),
  ]
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
    .slice(0, 40);
  renderList(
    '#memory-records',
    records,
    (record) => {
      const card = item(record.recordType, record.text || record.purpose, time(record.createdAt));
      card.append(badge(record.status || record.state));
      if (record.recordKind === 'disclosure' && record.state === 'needs_decision') {
        const actions = element('div', undefined, 'actions');
        button(
          actions,
          '确认发送',
          () =>
            action(
              () => api('/v1/disclosures/' + encodeURIComponent(record.id) + '/approve', {}),
              '发送决定已保存',
            ),
          { className: 'primary-button' },
        );
        button(
          actions,
          '复核替换正文',
          async () => {
            const values = await askDialog(
              '复核替换正文',
              [
                {
                  type: 'info',
                  text: '请按当前事实审核新正文。新消息将私聊发给原收件人，旧版本与递送历史继续保留。此处填写的是你确认的新文字，不会自动重新使用旧记忆。',
                },
                { name: 'text', label: '新正文', type: 'textarea', required: true, rows: 6 },
              ],
              '替换并私聊发送',
            );
            if (values)
              await action(
                () =>
                  api('/v1/disclosures/' + encodeURIComponent(record.id) + '/replace', {
                    text: values.text,
                    direct: true,
                  }),
                '新正文已保存',
              );
          },
          { className: 'secondary-button' },
        );
        card.append(actions);
      }
      details(card, '用途、接收者与版本', record);
      return card;
    },
    '暂无使用或发送记录。',
  );
}
function renderContacts() {
  renderWorkerPresets();
  renderWorkspaceSettings();
  renderList(
    '#peers',
    list(state.peers),
    (peer) => {
      const card = element('article', undefined, 'item contact-item');
      const avatar = element('span', peer.kind === 'agent' ? 'A' : '人', 'avatar');
      const copy = element('div');
      copy.append(
        element('h3', peer.displayName || peer.id),
        element('p', peer.endpoint || '尚未设置通信地址'),
        element('span', peer.kind === 'agent' ? 'Agent' : '人', 'meta'),
      );
      card.append(avatar, copy);
      return card;
    },
    '暂无联系人。',
  );
  renderList(
    '#channels',
    list(state.channels),
    (channel) => {
      const peer = list(state.peers).find((p) => p.id === channel.peerId);
      const card = item(peer?.displayName || channel.peerId, undefined, display(channel.state));
      button(
        card,
        channel.state === 'closed' ? '连接' : '关闭连接',
        () =>
          action(() =>
            api('/v1/channels/' + encodeURIComponent(channel.peerId), { close: channel.state !== 'closed' }),
          ),
        { className: 'text-button' },
      );
      return card;
    },
    '暂无通信连接。',
  );
  renderList(
    '#nodes',
    list(state.nodes),
    (node) => {
      const card = item(
        node.id,
        undefined,
        (node.roles || [])
          .map((role) => ({ tools: '工具执行', harness: 'Agent 执行' })[role] || role)
          .join(' · '),
      );
      const status = element('span', node.online ? '在线' : '离线', 'badge');
      status.dataset.status = node.online ? 'completed' : 'inactive';
      card.append(status);
      card.append(element('p', 'Harness：' + list(node.harnesses).join(' / '), 'meta'));
      if (list(node.agentProfiles).length) card.append(element('p', '配置：' + list(node.agentProfiles)
        .map(profile => (profile.harness || 'pi') + ' / ' + profile.id + ' @' + profile.revision).join('；'), 'meta'));
      addNodeCatalog(card, node);
      details(card, '能力与资源', node);
      return card;
    },
    '暂无执行设备。',
  );
  renderList(
    '#watches',
    list(state.watches),
    (watch) => {
      const card = item(
        watch.instruction,
        watch.kind === 'calendar' ? watch.scheduleDescription : watch.resource,
        (watch.enabled ? '观察中' : '已停用') + (watch.kind === 'calendar'
          ? (watch.enabled ? ' · 下次 ' + time(watch.nextAt) : '') : ' · 每 ' + Math.round(watch.intervalMs / 1000) + ' 秒'),
      );
      button(
        card,
        watch.enabled ? '暂停观察' : '启用观察',
        () =>
          action(() =>
            api('/v1/observations/' + encodeURIComponent(watch.id) + '/enabled', {
              enabled: !watch.enabled,
            }),
          ),
        { className: 'text-button' },
      );
      return card;
    },
    '暂无观察规则。',
  );
  const actionNames = {
    request_task: '请求任务',
    supply_input: '补充输入',
    read_context: '读取资料',
    disclose: '对外披露',
    retain: '长期保留',
  };
  renderList(
    '#policies',
    list(state.policies),
    (policy) => {
      const card = item(policy.principalId, actionNames[policy.action] || policy.action);
      card.append(badge(policy.effect));
      details(card, '策略范围', policy);
      return card;
    },
    '使用默认授权。',
  );
}
function renderRecords() {
  const names = {
    'execution.start': '安排执行',
    'execution.input': '投递输入',
    'execution.stop': '请求停止',
    'task.finalize': '更新任务结果与交付',
    'memory.result_evidence': '记录结果交付事实',
    'communication.prepare': '准备外发材料',
    'communication.deliver': '交付消息',
    'notification.publish': '发送通知',
    'information.decide': '判断信息归属',
    'information.ask': '请求澄清',
    assigned: '安排信息归属',
    handback: 'Worker 交回信息',
    reference: '记录参考关联',
  };
  const rows = [
    ...list(state.events).map((e) => ({ ...e, recordGroup: '执行事实' })),
    ...list(state.operations).map((e) => ({ ...e, recordGroup: '内部操作' })),
    ...list(state.deliveries).map((e) => ({ ...e, recordGroup: '记忆交付' })),
    ...list(state.notifications).map((e) => ({ ...e, recordGroup: '通知' })),
    ...list(state.information).map((e) => ({ ...e, recordGroup: '收到的信息' })),
    ...list(state.routingEvents).map((e) => ({ ...e, recordGroup: '信息归属与转交' })),
    ...list(state.workspaceReplies).map((e) => ({ ...e, recordGroup: '工作区答复' })),
  ]
    .sort((a, b) => String(b.createdAt || b.at || '').localeCompare(String(a.createdAt || a.at || '')))
    .slice(0, 100);
  renderList(
    '#records',
    rows,
    (value) => {
      const row = element('article', undefined, 'record-row');
      const marker = element('span', undefined, 'record-marker');
      marker.append(
        glyph(
          value.recordGroup === '通知' ? 'inbox' : value.recordGroup === '记忆交付' ? 'memory' : 'records',
        ),
      );
      const content = element('div', undefined, 'record-copy');
      const title = names[value.kind] || value.recordGroup;
      content.append(
        element('strong', title),
        element(
          'span',
          display(value.state || value.status) + ' · ' + time(value.createdAt || value.at),
          'meta',
        ),
      );
      if (value.recordGroup === '工作区答复') content.append(workspaceReplyBody(value));
      else if (value.text) content.append(element('p', value.text));
      if (value.decisionReason) content.append(element('p', value.decisionReason, 'meta'));
      if (value.reason) content.append(element('p', value.reason, 'meta'));
      details(content, '详细记录', value);
      row.append(marker, content);
      return row;
    },
    '任务与助手的运行记录会显示在这里。',
  );
}
function render() {
  if (typeof renderFeedback === 'function') renderFeedback();
  renderChrome();
  renderMemory();
  renderContacts();
  renderRecords();
}
async function refresh() {
  const session = ownerSession;
  if (!session || refreshing === session) return;
  refreshing = session;
  try {
    const next = await api('/v1/snapshot');
    if (ownerSession !== session) return;
    state = next;
    ensureConversation();
    $('#login').hidden = true;
    const openingWorkspace = $('#workspace').hidden;
    $('#workspace').hidden = false;
    render();
    if (openingWorkspace && selectedView === 'settings')
      syncAccountPage(selectedSettingsSection === 'account');
    if (!currentTask && selectedView === 'work') {
      const info = awaitingInformation();
      if (info?.taskId) await showTask(info.taskId, false);
      else renderPendingInformation();
    }
    if (currentTask) {
      const id = currentTask;
      const request = detailRequest;
      const detail = await api('/v1/tasks/' + encodeURIComponent(id));
      if (request === detailRequest && id === currentTask) {
        currentTaskDetail = detail;
        bindTaskComposer(detail);
        renderTask(detail);
        renderInspector(detail);
        renderHeader();
      }
    }
  } catch (error) {
    if ($('#workspace').hidden) {
      $('#login-notice').textContent = error.message || '暂时无法读取工作台。';
      $('#login-retry').hidden = false;
    } else if (ownerSession === session) {
      notify(error.message || '连接暂时不可用', true);
      $('#connection').textContent = '连接中断';
    }
  } finally {
    if (refreshing === session) refreshing = false;
  }
}
`;
