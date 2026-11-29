import { icon } from './icons.js';

const categories = [
  [
    ['account', '账户与安全', 'shield'],
    ['memory', '长期记忆', 'memory'],
  ],
  [
    ['workers', 'Worker 预设', 'spark'],
    ['devices', '执行设备', 'device'],
    ['workspaces', '项目工作区', 'folder'],
    ['contacts', '联系人与策略', 'contacts'],
    ['automation', '主动观察', 'clock'],
  ],
];

function settingsPanel(id: string, title: string, body: string): string {
  return `<section id="settings-section-${id}" data-settings-panel="${id}" aria-labelledby="settings-${id}-title"${id === 'account' ? '' : ' hidden'}>
    <header class="settings-heading"><h2 id="settings-${id}-title" tabindex="-1">${title}</h2></header>
    ${body}
  </section>`;
}

function settingsGroup(title: string, body: string): string {
  return `<section class="settings-group">
    <h3>${title}</h3>
    ${body}
  </section>`;
}

function settingsEditor(title: string, formId: string, body: string, detailsId?: string): string {
  return `<details${detailsId ? ` id="${detailsId}"` : ''} class="settings-editor">
    <summary>${icon('plus')}<span>${title}</span>${icon('chevron', 'settings-chevron')}</summary>
    <form id="${formId}" class="settings-form">${body}</form>
  </details>`;
}

const account = settingsPanel('account', '账户与安全', `
  <section class="settings-group" aria-labelledby="account-devices-title">
    <div class="settings-group-heading">
      <h3 id="account-devices-title">登录设备</h3>
      <button id="account-refresh" type="button" class="icon-button" aria-label="刷新登录设备" title="刷新登录设备">${icon('refresh')}</button>
    </div>
    <p id="account-device-status" role="status"></p>
    <ul id="account-devices"></ul>
  </section>
  <section class="settings-group" aria-labelledby="account-password-title">
    <h3 id="account-password-title">修改密码</h3>
    <p id="account-password-hint" class="settings-help">新密码至少 12 个字符。改密后，其他设备需重新登录。</p>
    <form id="account-password-form" class="settings-form settings-form-rows" aria-describedby="account-password-hint">
      <label>当前密码<input name="currentPassword" type="password" required autocomplete="current-password"></label>
      <label>新密码<input name="newPassword" type="password" required minlength="12" maxlength="256" autocomplete="new-password"></label>
      <label>确认新密码<input name="confirmation" type="password" required minlength="12" maxlength="256" autocomplete="new-password"></label>
      <div class="settings-form-footer"><p id="account-notice" role="status"></p><button type="submit" class="primary-button">保存新密码</button></div>
    </form>
  </section>
`);

const workers = settingsPanel('workers', 'Worker 预设', `
  <div id="worker-presets" class="settings-list stack"></div>
  ${settingsEditor('新建或编辑预设', 'preset-form', `
    <fieldset>
      <legend class="sr-only">预设信息</legend>
      <div class="field-grid">
        <label>名称<input name="name" required maxlength="120"></label>
        <label>用途<input name="description" maxlength="1000"></label>
      </div>
    </fieldset>
    <fieldset>
      <legend class="sr-only">执行配置</legend>
      <div class="field-grid">
        <label>Agent<select name="harness" required></select></label>
        <label>运行配置<select name="profile" required></select></label>
      </div>
      <label>执行设备<select name="node"></select></label>
      <div class="field-grid">
        <label>模型<select name="model"></select></label>
        <label>思考力度<select name="effort"></select></label>
      </div>
      <div id="preset-codex-permissions" class="field-grid" hidden>
        <label>Codex 沙箱<select name="codexSandbox"><option value="">默认 · 完全访问</option><option value="read-only">只读</option><option value="workspace-write">工作区可写</option><option value="danger-full-access">完全访问</option></select></label>
        <label>Codex 审批策略<select name="codexApprovalPolicy"><option value="">默认 · 按需请求审批</option><option value="untrusted">不受信任的命令需审批</option><option value="on-request">由 Codex 按需请求审批</option><option value="never">从不请求审批</option></select></label>
      </div>
      <p id="preset-catalog-status" class="settings-help" role="status"></p>
    </fieldset>
    <fieldset>
      <legend class="sr-only">工作偏好</legend>
      <label>附加风格指令<textarea name="style" rows="3" maxlength="6000" placeholder="例如：先给结论，引用材料时附上出处"></textarea></label>
      <label class="checkbox-label"><input name="useDefault" type="checkbox">设为我的默认预设</label>
    </fieldset>
    <div class="settings-form-footer"><button class="secondary-button" type="button" id="preset-reset">另建预设</button><button class="primary-button" type="submit">保存预设</button></div>
  `, 'preset-editor')}
`);

const devices = settingsPanel('devices', '执行设备', `
  <div id="nodes" class="settings-list stack"></div>
  ${settingsEditor('注册设备', 'node-form', `
    <div class="field-grid">
      <label>设备编号<input name="id" required></label>
      <label>设备令牌<input name="token" required type="password" minlength="16" autocomplete="new-password"></label>
      <label>提供能力<select name="roles"><option value="tools,harness">工具与 Agent</option><option value="tools">仅工具</option><option value="harness">仅 Agent</option></select></label>
      <label>可用 Agent<input name="harnesses" value="pi"></label>
    </div>
    <label>可用资源（逗号分隔）<input name="resources" placeholder="input,artifacts"></label>
    <div class="settings-form-footer"><button class="primary-button" type="submit">注册设备</button></div>
  `)}
`);

const workspaces = settingsPanel('workspaces', '项目工作区', `
  <div id="registered-workspaces" class="settings-list stack"></div>
  ${settingsEditor('登记已有目录', 'register-workspace', `
    <div class="field-grid"><label>名称<input name="name" required maxlength="240" placeholder="例如：限流服务"></label><label>所在设备<select name="nodeId" required></select></label></div>
    <label>设备上的完整目录<input name="rootPath" required placeholder="例如：D:/Projects/service"></label>
    <label>访问权限<select name="access"><option value="read">只读</option><option value="write">读写，可用于派工</option></select></label>
    <div class="settings-form-footer"><button class="primary-button" type="submit">登记工作区</button></div>
  `)}
`);

const contacts = settingsPanel('contacts', '联系人与策略', `
  ${settingsGroup('联系人', `
    <div id="peers" class="settings-list stack"></div>
    ${settingsEditor('添加联系人', 'peer-form', `
      <div class="field-grid"><label>身份编号<input name="id" required></label><label>类型<select name="kind"><option value="agent">Agent</option><option value="human">人</option></select></label></div>
      <label>名称<input name="displayName"></label>
      <label>通信地址<input name="endpoint" type="url" placeholder="https://…"></label>
      <div class="field-grid"><label>收信令牌<input name="token" type="password" minlength="16" autocomplete="new-password"></label><label>发信令牌<input name="outgoingToken" type="password" minlength="16" autocomplete="new-password"></label></div>
      <div class="settings-form-footer"><button class="primary-button" type="submit">添加联系人</button></div>
    `)}
  `)}
  ${settingsGroup('通信连接', '<div id="channels" class="settings-list stack"></div>')}
  ${settingsGroup('既定策略', `
    <div id="policies" class="settings-list stack"></div>
    ${settingsEditor('设置策略', 'policy-form', `
      <label>个体编号<input name="principalId" required></label>
      <div class="field-grid"><label>范围<select name="action"><option value="request_task">请求任务</option><option value="disclose">对外披露</option><option value="read_context">读取资料</option><option value="retain">长期保留</option><option value="supply_input">补充输入</option></select></label><label>处理<select name="effect"><option value="ask">请示</option><option value="allow">允许</option><option value="deny">拒绝</option></select></label></div>
      <div class="settings-form-footer"><button class="primary-button" type="submit">保存策略</button></div>
    `)}
  `)}
`);

const automation = settingsPanel('automation', '主动观察', `
  <div id="watches" class="settings-list stack"></div>
  ${settingsEditor('添加观察规则', 'observe-form', `
    <div class="field-grid"><label>来源<select name="kind"><option value="files">本地资料</option><option value="http">网页</option><option value="timer">定时</option></select></label><label>检查间隔（秒）<input name="seconds" type="number" min="1" value="60" required></label></div>
    <label>资源或主题<input name="resource" required placeholder="文件路径、网址或定时主题"></label>
    <label>长期指令<textarea name="instruction" rows="2" required></textarea></label>
    <div class="settings-form-footer"><button class="primary-button" type="submit">开始观察</button></div>
  `)}
`);

const memory = settingsPanel('memory', '长期记忆', `
  <section class="settings-group">
    <div class="settings-group-heading"><h3>查找记忆</h3><button id="rebuild-memory" type="button" class="secondary-button">${icon('refresh')}重建检索</button></div>
    <form id="recall-form" class="row"><input name="query" aria-label="查找内容" placeholder="输入要查找的内容" required><button type="submit" class="secondary-button">查找</button></form>
    <div id="recall-result"></div>
  </section>
  <section class="settings-group">
    <h3>偏好与背景</h3>
    <div id="memories" class="settings-list stack"></div>
    ${settingsEditor('添加记忆', 'learn-form', `
      <div class="field-grid"><label>记忆名称<input name="key" required placeholder="例如 preference.report-language"></label><label>相关个体（可选）<input name="subjectId" placeholder="留空表示关于你"></label></div>
      <label>内容<textarea name="text" rows="3" required placeholder="你希望助手长期记住什么？"></textarea></label>
      <div class="settings-form-footer"><button type="submit" class="primary-button">保存记忆</button></div>
    `)}
  </section>
  ${settingsGroup('待确认学习', '<div id="learning" class="settings-list stack"></div>')}
  ${settingsGroup('使用与对外发送', '<div id="memory-records" class="settings-list stack"></div>')}
`);

export const settingsHtml = `<section data-page="settings" class="settings-page" aria-label="设置" hidden>
  <div class="settings-layout">
    <nav id="settings-nav" class="settings-nav" aria-label="设置分类">
      ${categories.map(links => `<div class="settings-nav-group">
        ${links.map(([id, title, glyph]) => `<button type="button" data-settings-section="${id}" aria-controls="settings-section-${id}"${id === 'account' ? ' class="selected" aria-current="page"' : ''}>${icon(glyph)}<span>${title}</span></button>`).join('')}
      </div>`).join('')}
    </nav>
    <div id="settings-content" class="settings-content">${account}${memory}${workers}${devices}${workspaces}${contacts}${automation}</div>
  </div>
</section>`;
