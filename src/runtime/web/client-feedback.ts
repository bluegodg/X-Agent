export const clientFeedback = String.raw`
let feedbackSignature = '', feedbackToastId;
function resetFeedback() {
  feedbackSignature = ''; feedbackToastId = undefined;
  if ($('#feedback-dialog').open) $('#feedback-dialog').close();
  $('#feedback-list').replaceChildren(); $('#feedback-banner').hidden = true;
}
function feedbackNotices() { return list(state.feedback?.notices).slice().reverse(); }
function feedbackDelivery(notice) {
  const latest = new Map();
  for (const receipt of list(notice.deliveries)) latest.set(receipt.recipientId, receipt);
  const receipts = [...latest.values()];
  if (receipts.some(receipt => receipt.state === 'blocked' && receipt.code !== 'SUPERSEDED')) return '工作台可见 · 对外发送受阻';
  if (receipts.some(receipt => receipt.state === 'queued')) return '工作台可见 · 对外消息待送达';
  if (receipts.some(receipt => receipt.state === 'delivered')) return '工作台可见 · 对外消息已有收信回执';
  return '工作台可见';
}
async function readFeedback(id) {
  await action(() => api('/v1/feedback/' + encodeURIComponent(id) + '/read', {}), '已标记为已读，任务状态未改变');
}
function renderFeedback() {
  const notices = feedbackNotices(), incidents = list(state.feedback?.incidents);
  const unread = notices.filter(notice => !notice.readAt);
  const active = incidents.filter(incident => incident.state !== 'resolved' && incident.state !== 'info');
  const count = $('#feedback-count');
  if (count) { count.textContent = unread.length; count.hidden = !unread.length; }
  const banner = $('#feedback-banner');
  if (!banner) return;
  banner.hidden = !active.length && !unread.length;
  const latest = notices.find(notice => active.some(incident => incident.latestNoticeId === notice.id)) || unread[0];
  if (latest) {
    banner.dataset.severity = latest.severity;
    $('#feedback-summary').textContent = (active.length ? active.length + ' 项运行情况需要关注 · ' : '') + latest.message;
    $('#feedback-impact').textContent = latest.impact;
  }
  if (unread[0] && unread[0].id !== feedbackToastId) {
    feedbackToastId = unread[0].id;
    notify(unread[0].message, unread[0].severity === 'error');
  }
  const signature = JSON.stringify(notices);
  const root = $('#feedback-list');
  if (!root || signature === feedbackSignature) return;
  feedbackSignature = signature;
  const scroll = root.scrollTop;
  root.replaceChildren();
  if (!notices.length) root.append(element('p', '当前没有需要报告的运行提示。', 'meta'));
  const states = { waiting: '等待处理', retrying: '正在重试', failed: '未能完成', degraded: '功能降级', resolved: '已恢复', info: '说明' };
  const sources = { information: '消息安排', coordinator: '中控协调', operations: '后台处理', COM: '通信', Memory: '长期记忆', execution: '执行', tasks: '工作状态', observation: '主动观察', runtime: '运行服务', peer_feedback: '协作方提示' };
  for (const notice of notices.slice(0, 100)) {
    const card = element('article', undefined, 'feedback-card');
    card.dataset.severity = notice.severity;
    const heading = element('div', undefined, 'feedback-heading');
    heading.append(element('strong', notice.message), element('span', states[notice.state] || '运行提示', 'feedback-state'));
    card.append(heading, element('p', '影响：' + notice.impact), element('p', '接下来：' + notice.next));
    if (notice.requiresAction) card.append(element('p', '需要你关注或处理；阅读提示不会批准、恢复或停止任务。', 'feedback-attention'));
    card.append(element('p', (sources[notice.source] || '运行提示') + ' · ' + time(notice.createdAt) + ' · ' + feedbackDelivery(notice), 'meta'));
    const actions = element('div', undefined, 'actions');
    if (notice.taskId && list(state.tasks).some(task => task.id === notice.taskId)) button(actions, '查看相关工作', () => {
      $('#feedback-dialog').close(); setView('work'); void showTask(notice.taskId);
    }, { className: 'text-button' });
    if (!notice.readAt) button(actions, '标为已读', () => readFeedback(notice.id), { className: 'text-button' });
    else actions.append(element('span', '已读', 'meta'));
    card.append(actions); root.append(card);
  }
  root.scrollTop = scroll;
}
function openFeedback() { renderFeedback(); $('#feedback-dialog').showModal(); }
$('#feedback-toggle').addEventListener('click', openFeedback);
$('#feedback-banner-open').addEventListener('click', openFeedback);
$('#feedback-close').addEventListener('click', () => $('#feedback-dialog').close());
$('#feedback-read-all').addEventListener('click', () => action(async () => {
  for (const notice of feedbackNotices().filter(notice => !notice.readAt))
    await api('/v1/feedback/' + encodeURIComponent(notice.id) + '/read', {});
}, '提示已读，工作和授权状态未改变'));
`;
