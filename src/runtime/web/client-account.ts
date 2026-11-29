export const clientAccount = String.raw`
let accountView;
function accountStatus(id, message = '', error = false) {
  const node = $(id);
  node.textContent = message;
  node.dataset.error = String(error);
}
function renderLoginDevices(devices, view) {
  const labelCounts = new Map();
  for (const device of devices) labelCounts.set(device.label, (labelCounts.get(device.label) || 0) + 1);
  const rows = devices.map(device => {
    const name = labelCounts.get(device.label) > 1 ? device.label + ' · 登录编号 ' + device.id.slice(0, 8) : device.label;
    const row = element('li', undefined, 'account-device');
    row.dataset.sessionId = device.id;
    const copy = element('div', undefined, 'account-device-copy');
    copy.append(element('strong', name));
    copy.append(element('small', '登录时间 ' + (time(device.createdAt) || '未记录') +
      ' · 最近活动 ' + (time(device.lastSeenAt) || '未记录')));
    row.append(glyph('device'), copy);
    if (device.current) row.append(element('span', '当前设备', 'account-current'));
    else {
      const control = button(row, '退出设备', async () => {
        control.disabled = true;
        try {
          await api('/v1/owner/devices/' + encodeURIComponent(device.id), undefined, 'DELETE');
          if (accountView !== view) return;
          await loadLoginDevices(view, '已退出 ' + name + '。');
        } catch (error) {
          if (accountView === view) accountStatus('#account-device-status', error.message, true);
        } finally {
          control.disabled = false;
        }
      }, { className:'text-button' });
      control.setAttribute('aria-label', '退出设备 · ' + name);
    }
    return row;
  });
  $('#account-devices').replaceChildren(...rows);
}
async function loadLoginDevices(view, message = '') {
  if (accountView !== view || !view) return;
  const revision = ++view.deviceRequest;
  accountStatus('#account-device-status', '正在读取登录设备…');
  try {
    const {devices} = await api('/v1/owner/devices');
    if (accountView !== view || revision !== view.deviceRequest) return;
    renderLoginDevices(devices, view);
    accountStatus('#account-device-status', message);
  } catch (error) {
    if (accountView === view && revision === view.deviceRequest)
      accountStatus('#account-device-status', error.message, true);
  }
}
function syncAccountPage(active) {
  if (active && ownerSession) {
    if (accountView) return;
    accountView = { deviceRequest:0 };
    void loadLoginDevices(accountView);
  } else if (accountView) {
    accountView = undefined;
    $('#account-password-form').reset();
    $('#account-devices').replaceChildren();
    accountStatus('#account-notice');
    accountStatus('#account-device-status');
  }
}
async function changeOwnerPassword(event) {
  event.preventDefault();
  const form = event.currentTarget;
  const session = ownerSession, view = accountView;
  if (!session || !view || session.passwordUpdate) return;
  const {currentPassword, newPassword, confirmation} = form.elements;
  if (newPassword.value !== confirmation.value) {
    accountStatus('#account-notice', '两次输入的新密码不同，请重新确认。', true);
    confirmation.focus();
    return;
  }
  const submit = form.querySelector('button[type=submit]');
  submit.disabled = true;
  accountStatus('#account-notice');
  const change = ownerRequest('password', {currentPassword:currentPassword.value, newPassword:newPassword.value})
    .then(async response => {
      if (ownerSession !== session) return;
      if (response.ok) {
        ownerSession = {};
        if (accountView === view) {
          form.reset();
          accountStatus('#account-notice', '密码已更新。');
        }
        if (accountView) void loadLoginDevices(accountView);
      } else if (response.status === 401) {
        showLogin();
        renderLogin('login');
        $('#login-notice').textContent = '登录已过期，请重新输入工作台密码。';
      } else {
        const detail = await response.json().catch(() => ({}));
        if (accountView === view) accountStatus('#account-notice', detail.error || '修改密码失败，请重试。', true);
      }
    }).catch(() => {
      if (accountView === view) accountStatus('#account-notice', '无法连接工作台，请稍后重试。', true);
    });
  session.passwordUpdate = change;
  try { await change; }
  finally { delete session.passwordUpdate; submit.disabled = false; }
}
function wireOwnerAccount() {
  $('#account-refresh').addEventListener('click', () => void loadLoginDevices(accountView));
  $('#account-password-form').addEventListener('submit', changeOwnerPassword);
}
`;
