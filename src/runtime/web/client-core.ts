import { iconPaths } from './icons.js';

export const clientCore =
  `'use strict';\nconst iconPaths=${JSON.stringify(iconPaths)};\n` +
  String.raw`
const $ = (query, root = document) => root.querySelector(query);
const $$ = (query, root = document) => Array.from(root.querySelectorAll(query));
let state = {},
  currentTask,
  currentTaskDetail,
  selectedView = 'work',
  busy = false,
  refreshing = false;
let ownerSession, ownerLoginMode;
let conversationIdentity,
  currentThreadId,
  pendingSourceId,
  pendingInformation;
let pendingSourceIds = [];
let conversationEpoch = 0;
let detailRequest = 0,
  detailSignature = '',
  listSignature = '',
  inboxSignature = '',
  noticeTimer;
const responseDrafts = new Map();
const labels = {
  result: '结果已回报',
  starting: '正在启动',
  stopped: '已停止',
  interrupted: '已中断',
  unknown: '待核对',
  queued: '等待开始',
  running: '进行中',
  idle: '空闲',
  waiting_input: '等待补充',
  waiting_decision: '等待决定',
  waiting_external: '等待协作',
  waiting_device: '等待设备',
  needs_review: '等待交付核对',
  completed: '已完成',
  transferred: '已移交',
  returned: '已交回中控',
  handled: '已处理',
  reference: '仅供参考',
  failed: '执行失败',
  cancel_requested: '正在停止',
  cancelled: '已取消',
  recoverable: '可恢复',
  pending: '待处理',
  resolved: '已解决',
  rejected: '已拒绝',
  received: '已收到',
  bound: '已关联任务',
  ignored: '未安排执行',
  reply_queued: '已安排原会话回复',
  answered: '中控已答复',
  deferred: '已暂存',
  clarify: '等待澄清',
  delivered: '已送达',
  confirmed: '已确认',
  accepted: '已接单',
  requested: '已请求',
  verified: '已确认',
  suggested: '待安排',
  scheduled: '已安排',
  submitted: '已提交发送',
  sent: '已交付发送',
  open: '已连接',
  closed: '已关闭',
  needs_decision: '待确认',
  allow: '允许',
  ask: '请示',
  deny: '拒绝',
  active: '有效',
  inactive: '已停用',
  authorization: '授权请求',
  needs_input: '需要补充',
  scope_change: '范围调整',
  acceptance: '历史结果确认',
  disclosure: '发送确认',
  context_review: '上下文复核',
  memory_authorization: '记忆使用授权',
};
const display = (value) => labels[value] || value || '—';
const list = (value) => (Array.isArray(value) ? value : []);
const shortId = (value) => String(value || '').slice(0, 10);
const pretty = (value) => JSON.stringify(value, null, 2);
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}
function glyph(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.65',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    class: 'icon',
  }))
    svg.setAttribute(key, value);
  for (const d of iconPaths[name] || iconPaths.work) {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}
function time(value) {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(+date)
    ? String(value)
    : date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}
function relativeTime(value) {
  if (!value) return '';
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 60000));
  return minutes < 1
    ? '刚刚'
    : minutes < 60
      ? minutes + '分钟前'
      : minutes < 1440
        ? Math.floor(minutes / 60) + '小时前'
        : time(value);
}
function badge(status) {
  const node = element('span', display(status), 'badge');
  node.dataset.status = status || '';
  return node;
}
function button(root, title, handler, options = {}) {
  const control = element('button', undefined, options.className || 'secondary-button');
  control.type = 'button';
  if (options.icon) control.append(glyph(options.icon));
  if ((options.className || '').split(' ').includes('icon-button')) {
    control.title = title;
    control.setAttribute('aria-label', title);
  } else control.append(element('span', title));
  if (options.action) control.dataset.action = options.action;
  control.addEventListener('click', handler);
  root.append(control);
  return control;
}
function details(root, title, value) {
  const holder = element('details', undefined, 'detail-disclosure');
  holder.append(element('summary', title), element('pre', pretty(value), 'code-block'));
  root.append(holder);
  return holder;
}
function item(title, description, meta) {
  const root = element('article', undefined, 'item');
  root.append(element('h3', title));
  if (description) root.append(element('p', description));
  if (meta) root.append(element('div', meta, 'meta'));
  return root;
}
function renderList(selector, items, draw, empty = '暂无记录') {
  const root = $(selector);
  root.replaceChildren();
  if (!items.length) {
    root.append(element('div', empty, 'empty'));
    return;
  }
  for (const value of items) root.append(draw(value));
}
function notify(text, error = false) {
  clearTimeout(noticeTimer);
  const root = $('#notice');
  root.textContent = text;
  root.dataset.kind = error ? 'error' : 'success';
  root.hidden = false;
  $('#login-notice').textContent = $('#workspace').hidden && error ? text : '';
  noticeTimer = setTimeout(
    () => {
      root.hidden = true;
    },
    error ? 8000 : 4000,
  );
}
function showLogin() {
  ownerSession = undefined;
  if (typeof resetFeedback === 'function') resetFeedback();
  if (typeof resetTaskPerspective === 'function') resetTaskPerspective();
  conversationEpoch++;
  state = {};
  currentTask = undefined;
  currentTaskDetail = undefined;
  conversationIdentity = undefined;
  currentThreadId = undefined;
  pendingSourceId = undefined;
  pendingInformation = undefined;
  pendingSourceIds = [];
  $('#message-form').elements.namedItem('taskId').value = '';
  $('#task-detail').hidden = true;
  $('#task-detail').replaceChildren();
  $('#composer-context').hidden = true;
  $('#empty-state').hidden = false;
  $('#composer-routing-label').textContent = '由中控理解并安排';
  detailSignature = '';
  listSignature = '';
  inboxSignature = '';
  responseDrafts.clear();
  detailRequest++;
  $('#login').hidden = false;
  $('#login-notice').textContent = '';
  $('#workspace').hidden = true;
  $('#connection').textContent = '尚未连接';
  document.body.classList.remove('sidebar-open');
  if ($('#action-dialog').open) $('#action-dialog').close();
  if ($('#workspace-browser')?.open) $('#workspace-browser').close();
  if ($('#feedback-dialog')?.open) $('#feedback-dialog').close();
  if (typeof syncAccountPage === 'function') syncAccountPage(false);
}
function renderLogin(mode) {
  ownerLoginMode = mode;
  const setup = mode === 'setup';
  const password = $('#owner-password'), confirmation = $('#password-confirm');
  $('#login-heading').textContent = setup ? '设置工作台密码' : '登录 X-Agent 工作台';
  $('#login-description').textContent = setup ? '首次使用，请设置至少 12 个字符的密码。以后用它登录。'
    : mode === 'setup_required' ? '这台工作台还没有设置密码。' : '输入你的工作台密码。';
  $('#login-form').hidden = mode !== 'login' && !setup;
  $('#remote-setup').hidden = mode !== 'setup_required';
  $('#login-retry').hidden = mode !== 'setup_required';
  password.autocomplete = setup ? 'new-password' : 'current-password';
  password.minLength = setup ? 12 : 1;
  $('#password-confirm-label').hidden = confirmation.hidden = !setup;
  confirmation.disabled = !setup;
  confirmation.required = setup;
  $('#login-action').textContent = setup ? '设置密码并进入' : '登录';
}
function ownerRequest(action, data) {
  return fetch('/v1/owner/' + action, {
    mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    ...(data === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    }),
  });
}
async function enterWorkbench() {
  // 清理旧版本保存在本标签页的访问凭据。网页会话由浏览器 Cookie 管理。
  sessionStorage.removeItem('x-agent-token');
  $('#login-retry').disabled = true;
  try {
    const response = await ownerRequest('status');
    if (!response.ok) throw Error();
    const status = await response.json();
    if (status.authenticated) {
      ownerSession = {};
      await refresh();
    } else {
      showLogin();
      renderLogin(status.mode);
    }
  } catch {
    $('#login-description').textContent = '暂时无法连接工作台，请稍后重试。';
    $('#login-retry').hidden = false;
  } finally {
    $('#login-retry').disabled = false;
  }
}
async function submitOwnerPassword() {
  const password = $('#owner-password'), confirmation = $('#password-confirm');
  const setup = ownerLoginMode === 'setup';
  if (!setup && ownerLoginMode !== 'login') return;
  const notice = $('#login-notice');
  if (setup && password.value !== confirmation.value) {
    notice.textContent = '两次输入的密码不同，请重新确认。';
    confirmation.focus();
    return;
  }
  const submit = $('#login-form').querySelector('button[type=submit]');
  if (submit.disabled) return;
  submit.disabled = true;
  notice.textContent = '';
  try {
    const response = await ownerRequest(setup ? 'setup' : 'login', { password: password.value });
    if (!response.ok) {
      if (response.status === 409 || (setup && response.status === 403)) await enterWorkbench();
      const detail = await response.json().catch(() => ({}));
      notice.textContent = response.status === 401 ? '密码不正确，请重试。'
        : response.status === 429 ? '尝试次数过多，请稍后再试。'
        : response.status === 409 ? '工作台已设置密码，请登录。' : detail.error || '暂时无法登录，请重试。';
      return;
    }
    password.value = confirmation.value = '';
    ownerSession = {};
    renderLogin('login');
    await refresh();
  } catch {
    notice.textContent = '无法连接工作台，请稍后重试。';
  } finally {
    submit.disabled = false;
  }
}
async function logoutOwner() {
  const logout = $('#logout');
  logout.disabled = true;
  try {
    const response = await ownerRequest('logout', {});
    if (!response.ok && response.status !== 401) throw Error();
    showLogin();
    renderLogin('login');
  } catch {
    notify('退出失败，请确认连接后重试。', true);
  } finally {
    logout.disabled = false;
  }
}
async function api(path, body, method) {
  const session = ownerSession;
  const response = await fetch(path, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    mode: 'same-origin', credentials: 'same-origin',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let result;
  try {
    result = await response.json();
  } catch {
    result = { error: '无法读取响应' };
  }
  // 改密后应按新登录处理，旧 Cookie 在途请求的 401 不能把当前浏览器退出。
  if (response.status === 401 && session?.passwordUpdate) await session.passwordUpdate;
  if (ownerSession !== session) throw Error('主人身份已改变');
  if (!response.ok) {
    if (response.status === 401 && ownerSession) {
      showLogin();
      renderLogin('login');
      throw new Error('登录已过期，请重新输入工作台密码。');
    }
    throw new Error(result.error || '操作未完成');
  }
  return result;
}
function setBusyControls(value) {
  $('#workspace').setAttribute('aria-busy', String(value));
  for (const control of document.querySelectorAll('button[type=submit]')) {
    if (value && !control.disabled) {
      control.disabled = true;
      control.dataset.busyDisabled = 'true';
    } else if (!value && control.dataset.busyDisabled) {
      control.disabled = false;
      delete control.dataset.busyDisabled;
    }
  }
}
async function action(work, message = '已保存', isCurrent) {
  if (busy) {
    notify('正在保存上一项操作，请稍候');
    return false;
  }
  busy = true;
  setBusyControls(true);
  document.body.dataset.busy = 'true';
  try {
    await work();
    if (message && (!isCurrent || isCurrent())) notify(message);
    await refresh();
    return true;
  } catch (error) {
    if (!isCurrent || isCurrent()) notify(error.message || '操作未完成', true);
    return false;
  } finally {
    busy = false;
    setBusyControls(false);
    delete document.body.dataset.busy;
  }
}

let dialogResolve;
function askDialog(title, fields = [], submitLabel = '确认') {
  const dialog = $('#action-dialog');
  if (dialog.open) dialog.close();
  $('#dialog-title').textContent = title;
  $('#dialog-submit').textContent = submitLabel;
  $('#dialog-fields').replaceChildren();
  for (const field of fields) {
    if (field.type === 'info') {
      $('#dialog-fields').append(element('p', field.text, 'section-description'));
      continue;
    }
    const label = element('label', field.label);
    let input;
    if (field.type === 'select') {
      input = element('select');
      for (const option of field.options) {
        const pair = Array.isArray(option) ? option : [option, option];
        const node = element('option', pair[1]);
        node.value = pair[0];
        input.append(node);
      }
    } else if (field.type === 'textarea') {
      input = element('textarea');
      input.rows = field.rows || 3;
    } else {
      input = element('input');
      input.type = field.type || 'text';
    }
    input.name = field.name;
    if (field.type === 'checkbox') {
      input.checked = !!field.value;
      label.className = 'checkbox-label';
    } else input.value = field.value || '';
    input.required = !!field.required;
    if (field.placeholder) input.placeholder = field.placeholder;
    if (field.type === 'password') input.autocomplete = 'new-password';
    label.append(input);
    if (field.description) label.append(element('span', field.description, 'field-help'));
    $('#dialog-fields').append(label);
  }
  dialog.showModal();
  const focus = $('input,textarea,select', dialog);
  if (focus) focus.focus();
  return new Promise((resolve) => {
    dialogResolve = resolve;
  });
}
function finishDialog(value) {
  const resolve = dialogResolve;
  dialogResolve = undefined;
  $('#action-dialog').close();
  if (resolve) resolve(value);
}
async function confirmAction(title, text, submitLabel = '确认') {
  return !!(await askDialog(title, [{ type: 'info', text }], submitLabel));
}
function inlineText(root, text) {
  const matcher = /(\x60[^\x60\n]+\x60|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^ )]+\))/g;
  let at = 0;
  for (const match of text.matchAll(matcher)) {
    root.append(document.createTextNode(text.slice(at, match.index)));
    const part = match[0];
    if (part.charCodeAt(0) === 96) root.append(element('code', part.slice(1, -1)));
    else if (part.startsWith('**')) {
      const strong = element('strong');
      inlineText(strong, part.slice(2, -2));
      root.append(strong);
    }
    else {
      const split = part.lastIndexOf('](');
      const link = element('a', part.slice(1, split));
      link.href = part.slice(split + 2, -1);
      link.target = '_blank';
      link.rel = 'noreferrer noopener';
      root.append(link);
    }
    at = match.index + part.length;
  }
  root.append(document.createTextNode(text.slice(at)));
}
function markdownTableCells(line) {
  return line.trim().replace(/^\||(?<!\\)\|$/g, '')
    .split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
}
function markdown(text) {
  const root = element('div', undefined, 'markdown');
  const fence = String.fromCharCode(96).repeat(3);
  let code, paragraph, ul;
  const lines = String(text || '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.trimStart().startsWith(fence)) {
      paragraph = undefined;
      ul = undefined;
      if (code) {
        code = undefined;
      } else {
        const pre = element('pre', undefined, 'code-block');
        const language = line.trim().slice(3).trim();
        if (/^[\w.+#-]{1,32}$/.test(language)) pre.dataset.language = language;
        code = element('code', '');
        pre.append(code);
        root.append(pre);
      }
      continue;
    }
    if (code) {
      code.textContent += line + '\n';
      continue;
    }
    if (!line.trim()) {
      paragraph = undefined;
      ul = undefined;
      continue;
    }
    const separator = lines[index + 1] || '';
    if (line.includes('|') && /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(separator)) {
      const headers = markdownTableCells(line);
      const rules = markdownTableCells(separator);
      if (headers.length === rules.length) {
        const frame = element('div', undefined, 'markdown-table');
        const table = element('table'), head = element('thead'), body = element('tbody');
        function addRow(section, cells, header) {
          const row = element('tr');
          headers.forEach((_, column) => {
            const cell = element(header ? 'th' : 'td');
            if (header) cell.scope = 'col';
            if (rules[column].endsWith(':')) cell.dataset.align = rules[column].startsWith(':') ? 'center' : 'right';
            inlineText(cell, cells[column] || '');
            row.append(cell);
          });
          section.append(row);
        }
        addRow(head, headers, true);
        index++;
        while (lines[index + 1]?.includes('|') && !lines[index + 1].trimStart().startsWith(fence))
          addRow(body, markdownTableCells(lines[++index]), false);
        table.append(head, body);
        frame.append(table);
        root.append(frame);
        paragraph = ul = undefined;
        continue;
      }
    }
    const heading = line.match(/^(#{1,4})\s+(.+)/);
    if (heading) {
      const h = element('h' + Math.min(heading[1].length + 1, 5));
      inlineText(h, heading[2]);
      root.append(h);
      paragraph = undefined;
      ul = undefined;
      continue;
    }
    const bullet = line.match(/^\s*(?:[-*]|(\d+)[.)])\s+(.+)/);
    if (bullet) {
      const tag = bullet[1] ? 'ol' : 'ul';
      if (ul?.localName !== tag) {
        ul = element(tag);
        if (tag === 'ol' && Number(bullet[1]) > 1) ul.start = Number(bullet[1]);
        root.append(ul);
      }
      const li = element('li');
      inlineText(li, bullet[2]);
      ul.append(li);
      paragraph = undefined;
      continue;
    }
    ul = undefined;
    if (!paragraph) {
      paragraph = element('p');
      root.append(paragraph);
    } else paragraph.append(element('br'));
    inlineText(paragraph, line);
  }
  return root;
}
async function downloadArtifact(artifact) {
  try {
    const session = ownerSession;
    const response = await fetch('/v1/artifacts/' + encodeURIComponent(artifact.id), {
      mode: 'same-origin', credentials: 'same-origin',
    });
    if (!response.ok) throw new Error('产物暂时不可读');
    const blob = await response.blob();
    if (ownerSession !== session) return;
    const url = URL.createObjectURL(blob);
    const link = element('a');
    link.href = url;
    link.download = artifact.name || 'artifact.txt';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (error) {
    notify(error.message, true);
  }
}
`;
