import { icon } from './icons.js';
import { settingsHtml } from './settings-html.js';

const navItem = (view: string, name: string, glyph: string) =>
  `<button type="button" data-view="${view}"${view === 'work' ? ' class="selected" aria-current="page"' : ''}>${icon(glyph)}<span class="nav-label">${name}</span>${view === 'work' ? '<span class="nav-count" id="work-count">0</span>' : ''}</button>`;

export const dashboardHtml = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><title>X-Agent · 工作台</title><link rel="stylesheet" href="/app.css"></head>
<body>
<div class="app-shell">
  <section id="login" class="login-screen" aria-labelledby="login-heading">
    <div class="login-panel">
      <div class="brand-mark" aria-hidden="true">X</div>
      <h1 id="login-heading">X-Agent 工作台</h1>
      <p id="login-description">正在连接工作台…</p>
      <form id="login-form" class="form-stack" hidden>
        <label for="owner-password">工作台密码</label>
        <input id="owner-password" type="password" name="password" required autocomplete="current-password">
        <label id="password-confirm-label" for="password-confirm" hidden>确认密码</label>
        <input id="password-confirm" name="confirmation" type="password" autocomplete="new-password" hidden disabled>
        <button class="primary-button" type="submit"><span id="login-action">登录</span> ${icon('chevron')}</button>
      </form>
      <div id="remote-setup" hidden><p>请部署者在服务的环境变量中设置 <code>X_AGENT_OWNER_PASSWORD</code>，重新启动服务后刷新此页。</p></div>
      <button id="login-retry" class="secondary-button" type="button" hidden>刷新登录状态</button>
      <div id="login-notice" role="status"></div>
    </div>
  </section>

  <div id="workspace" class="workbench" hidden>
    <aside class="sidebar" aria-label="主导航">
      <div class="sidebar-brand"><span class="brand-mark brand-mark-small" aria-hidden="true">X</span><span>X-Agent</span></div>
      <div class="sidebar-new"><button id="new-task" type="button" class="new-task-button" aria-keyshortcuts="Control+K Meta+K">${icon('plus')}<span>新任务</span></button></div>
      <label class="task-search">${icon('search')}<input id="task-search" type="search" placeholder="搜索任务" aria-label="搜索任务"></label>
      <nav class="sidebar-nav" aria-label="工作区">${navItem('work', '工作台', 'work')}${navItem('settings', '设置', 'settings')}${navItem('records', '运行记录', 'records')}</nav>
      <div class="sidebar-section">
        <div class="sidebar-section-heading"><h2 id="recent-tasks-heading">最近任务</h2><select id="task-filter" aria-label="任务状态筛选"><option value="all">全部</option><option value="active">进行中</option><option value="waiting">待处理</option><option value="completed">已完成</option></select></div>
      </div>
      <div id="tasks" class="task-list" role="region" aria-labelledby="recent-tasks-heading"></div>
      <div id="stats" class="sidebar-stats"></div>
      <section id="coordinator-status" class="coordinator-strip" aria-label="中控协调状态"></section>
      <div class="sidebar-footer"><button id="owner-account" class="account-entry" type="button" aria-label="账户与登录设备" title="账户与登录设备"><span class="avatar" aria-hidden="true">${icon('shield')}</span><span class="identity-copy"><strong id="owner-name">主人</strong><span id="connection">尚未连接</span></span></button><button id="logout" class="icon-button" type="button" aria-label="退出登录" title="退出登录">${icon('logout')}</button></div>
    </aside>
    <button id="sidebar-scrim" class="sidebar-scrim" type="button" aria-label="关闭导航"></button>

    <main class="main-shell">
      <header class="topbar">
        <div class="topbar-leading"><button id="menu-toggle" type="button" class="icon-button mobile-menu" aria-label="打开导航">${icon('menu')}</button><div class="page-title"><span class="breadcrumb" id="work-breadcrumb" hidden>工作台 / 任务</span><h1 id="page-title">工作台</h1></div></div>
        <div class="topbar-actions"><span id="task-status" class="badge" hidden></span><button id="refresh" class="icon-button" type="button" title="刷新" aria-label="刷新">${icon('refresh')}</button><button id="inspector-toggle" type="button" class="icon-button" title="任务详情" aria-label="任务详情" aria-expanded="false" hidden>${icon('panel')}</button><button id="feedback-toggle" type="button" class="feedback-toggle secondary-button" title="运行提示" aria-label="运行提示" aria-haspopup="dialog">${icon('bell')}<span class="action-label">提示</span><span id="feedback-count" class="count-pill">0</span></button><button id="inbox-toggle" type="button" class="inbox-toggle secondary-button" title="待办事项" aria-label="待办事项" aria-expanded="false">${icon('inbox')}<span class="action-label">待办</span><span id="inbox-count" class="count-pill">0</span></button></div>
      </header>
      <section id="feedback-banner" class="feedback-banner" aria-label="运行提示" role="status" hidden><div><strong id="feedback-summary"></strong><p id="feedback-impact"></p></div><button id="feedback-banner-open" type="button" class="secondary-button">查看提示</button></section>
      <div class="main-content">
        <section data-page="work" class="work-page">
          <div id="task-perspectives" class="task-perspectives" role="group" aria-label="任务对话视角" hidden>
            <div class="perspective-tabs">
              <button id="task-normal-view" type="button" aria-pressed="true" aria-controls="task-detail">${icon('conversation')}正常视角</button>
              <button id="task-worker-view" type="button" aria-pressed="false" aria-controls="worker-transcript">${icon('activity')}中控视角</button>
            </div>
            <span class="task-executor" id="task-executor" hidden></span>
          </div>
          <div class="work-stage">
            <div id="empty-state" class="empty-state">
              <div class="hero-content">
                <h2 class="hero-title">今天想做什么？</h2>
                <div class="suggestion-grid">
                  <button type="button" data-suggestion="帮我整理已有资料，提炼重点并写一份总结。"><span class="suggestion-icon">${icon('file')}</span><span class="suggestion-label">整理资料</span></button>
                  <button type="button" data-suggestion="帮我梳理接下来需要推进的工作，列出安排和需要补充的信息。"><span class="suggestion-icon">${icon('work')}</span><span class="suggestion-label">安排下一步</span></button>
                  <button type="button" data-view-target="automation"><span class="suggestion-icon">${icon('clock')}</span><span class="suggestion-label">设置主动观察</span></button>
                </div>
              </div>
            </div>
            <section id="worker-transcript" class="task-detail" aria-label="Worker 原生会话" hidden><div id="transcript-entries" class="timeline"></div><p id="transcript-notice" role="status" class="transcript-notice"></p></section>
            <section id="task-detail" class="task-detail" aria-label="任务内容" hidden></section>
          </div>
          <form id="message-form" class="composer-form">
            <div id="composer-context" class="composer-context" hidden><span>${icon('link')}<span id="composer-task-label">补充至当前任务</span></span><button type="button" id="clear-task-context" class="text-button">切换新任务</button></div>
            <details id="worker-selection" class="detail-disclosure"><summary>指定 Agent、设备与工作区</summary><div class="form-stack"><label>Worker 预设<select id="worker-preset"><option value="">不指定预设</option></select></label><div class="field-grid"><label>Worker Harness<select id="worker-harness" name="harness"><option value="">由中控理解并安排</option></select></label><label>运行配置<select id="worker-profile" name="agentProfileId" disabled><option value="">使用默认配置</option></select></label></div><label>执行设备<select id="worker-node" name="nodeId" disabled><option value="">自动选择可用设备</option></select></label><label>项目工作区<select id="worker-workspace" name="workspaceId"><option value="">由中控选择工作区</option></select></label><p id="worker-availability" class="meta" role="status"></p></div></details>
            <div class="composer-box"><label class="sr-only" for="message-text">交代工作或补充要求</label><textarea id="message-text" name="text" rows="2" required placeholder="给 X-Agent 发消息…"></textarea><input name="taskId" type="hidden"><div class="composer-toolbar"><span class="composer-routing">${icon('spark')}<span id="composer-routing-label">由中控理解并安排</span></span><div class="composer-send"><span class="keyboard-hint">Enter 发送</span><button type="submit" class="send-button" aria-label="发送">${icon('arrow')}</button></div></div></div>
          </form>
        </section>

        ${settingsHtml}

        <section data-page="records" class="settings-page" hidden><div class="page-header"><div><h2>运行记录</h2><p>查看执行、决定和交付的实际状态。</p></div></div><div class="page-body"><section id="coordinator-details" class="panel coordinator-details" aria-label="持久中控会话与协调记录"></section><div id="records" class="records-list"></div></div></section>
      </div>
      <aside id="task-inspector" class="task-inspector" aria-label="任务详情" hidden></aside>
      <aside id="inbox-panel" class="inbox-panel" aria-label="待办事项" hidden><div class="drawer-header"><div><h2>待你处理</h2><p>需要你的信息或决定</p></div><button id="inbox-close" type="button" class="icon-button" aria-label="关闭待办">${icon('close')}</button></div><div class="drawer-body"><h3>待决定事项</h3><div id="decisions" class="stack"></div><h3>需要补充说明</h3><div id="clarifications" class="stack"></div><h3>后续跟进</h3><div id="followups" class="stack"></div></div></aside>
    </main>
  </div>
  <div id="notice" class="toast" role="status" aria-live="polite" hidden></div>
</div>
<dialog id="workspace-browser" class="modal" aria-labelledby="workspace-browser-title"><div class="modal-header"><h2 id="workspace-browser-title">工作区目录</h2><button id="workspace-browser-close" type="button" class="icon-button" aria-label="关闭工作区目录">${icon('close')}</button></div><div class="modal-body"><p id="workspace-browser-path" class="meta"></p><div id="workspace-browser-actions" class="row"></div><div id="workspace-browser-entries" class="stack" aria-live="polite"></div></div></dialog>
<dialog id="action-dialog" class="modal" aria-labelledby="dialog-title"><form id="dialog-form" method="dialog"><div class="modal-header"><h2 id="dialog-title"></h2><button type="button" id="dialog-close" class="icon-button" aria-label="关闭">${icon('close')}</button></div><div id="dialog-fields" class="modal-body"></div><div class="modal-actions"><button type="button" id="dialog-cancel" class="secondary-button">取消</button><button type="submit" id="dialog-submit" class="primary-button">确认</button></div></form></dialog>
<dialog id="feedback-dialog" class="modal feedback-dialog" aria-labelledby="feedback-title"><div class="modal-header"><h2 id="feedback-title">运行提示</h2><button type="button" id="feedback-close" class="icon-button" aria-label="关闭运行提示">${icon('close')}</button></div><p class="feedback-explanation">受阻、重试、降级与恢复都会留在这里。已读只表示你看过提示，不改变工作或授权。</p><div id="feedback-list" class="feedback-list"></div><div class="modal-actions"><button id="feedback-read-all" type="button" class="secondary-button">全部标为已读</button></div></dialog>
<script src="/app.js" defer></script></body></html>`;
