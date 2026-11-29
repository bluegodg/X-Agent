import { transcriptStyles } from './transcript-styles.js';

/** X-Agent's task workspace. The conversation and native transcript share one reading column. */
export const dashboardCss = String.raw`
:root {
  color-scheme: light;
  --background: #fffdff;
  --sidebar: #f8f4fa;
  --surface: #f5f0f7;
  --surface-hover: rgb(94 63 119 / 7%);
  --surface-selected: #ede3f4;
  --ink: #292236;
  --secondary: #554b61;
  --muted: #70647d;
  --line: #e8e0ed;
  --line-strong: #d9cee2;
  --accent: #744497;
  --accent-soft: #f4edf8;
  --mark: linear-gradient(145deg, #7958b1, #a65f91);
  --shell-gap: clamp(18px, 2.45vw, 42px);
  --danger: #c33e3e;
  --success: #287c52;
  --warning: #a56a20;
  --sidebar-width: 238px;
  --reading-width: 760px;
  --header-height: 64px;
  --ease: cubic-bezier(.4, 0, .2, 1);
  --font: 'X-Agent Inter', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', system-ui, sans-serif;
  font-family: var(--font);
  font-size: 14px;
  font-synthesis: none;
  text-rendering: optimizeLegibility;
  -webkit-font-smoothing: antialiased;
}
.feedback-banner { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 11px 24px; background: #fffbeb; border-bottom: 1px solid #f1dca6; flex-shrink: 0; }
.feedback-banner strong { font-size: 12px; font-weight: 600; }
.feedback-banner p { margin: 4px 0 0; font-size: 11px; color: #705a29; overflow-wrap: anywhere; }
.feedback-banner[data-severity="error"] { background: #fff1f1; border-color: #f6cece; }
.feedback-banner[data-severity="info"] { background: #eff8f4; border-color: #c9e4d6; }
.feedback-toggle { color: #61666b; font-size: 11px; display: inline-flex; align-items: center; gap: 5px; cursor: pointer; padding: 5px 8px; border-radius: 6px; white-space: nowrap; }
.feedback-dialog { width: min(760px, calc(100vw - 28px)); max-height: 84vh; padding: 0; }
.feedback-dialog .modal-header { padding: 18px 22px 10px; }
.feedback-explanation { margin: 0; padding: 0 22px 14px; color: var(--secondary); font-size: 12px; }
.feedback-list { max-height: 56vh; overflow-y: auto; padding: 0 22px; }
.feedback-card { border: 1px solid var(--line); border-left: 3px solid #d3a94e; border-radius: 9px; padding: 14px; margin-bottom: 12px; }
.feedback-card[data-severity="error"] { border-left-color: #c35b5b; }
.feedback-card[data-severity="info"] { border-left-color: #5b9c7d; }
.feedback-card p { margin: 7px 0; font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; }
.feedback-heading { display: flex; justify-content: space-between; gap: 12px; align-items: flex-start; }
.feedback-heading strong { font-size: 13px; line-height: 1.5; }
.feedback-state { white-space: nowrap; font-size: 10px; color: var(--secondary); }
.feedback-attention { color: #8b5b17; }
@media (max-width: 700px) { .feedback-banner { padding: 10px 14px; gap: 8px; } .feedback-banner .secondary-button { flex-shrink: 0; padding: 6px 8px; } .feedback-toggle { font-size: 10px; } .feedback-list { padding: 0 14px; } }
* { box-sizing: border-box; }
.work-controls { display: flex; gap: 7px; flex-wrap: wrap; margin-top: 10px; }
.work-reference, .managed-work-list .meta { overflow-wrap: anywhere; }
.managed-work-list .item { border: 1px solid var(--line); border-radius: 10px; padding: 12px; margin: 9px 0; }
html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; }
body { background: #efecf2; color: var(--ink); line-height: 1.6; }
button, input, textarea, select { font: inherit; }
button, summary, a { -webkit-tap-highlight-color: transparent; }
button { cursor: pointer; color: inherit; background: transparent; border: 0; }
button:disabled { cursor: wait; opacity: .45; }
button, input, textarea, select, summary { outline: none; }
button:focus-visible, a:focus-visible, input:focus-visible, textarea:focus-visible, select:focus-visible, summary:focus-visible {
  outline: 2px solid var(--accent); outline-offset: 3px;
}
button { transition: background .15s var(--ease), color .15s var(--ease), border-color .15s var(--ease); }
button:hover { background: var(--surface-hover); }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
svg { display: inline-block; flex: none; width: 18px; height: 18px; vertical-align: middle; stroke-width: 1.65; }
h1, h2, h3, h4, p { margin: 0; }
h1 { font-size: 26px; line-height: 1.35; font-weight: 500; letter-spacing: -.7px; }
h2 { font-size: 20px; line-height: 1.4; font-weight: 600; letter-spacing: -.3px; }
h3 { font-size: 14px; line-height: 1.5; font-weight: 600; }
p { color: var(--secondary); }
[hidden] { display: none !important; }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
* { scrollbar-width: thin; scrollbar-color: #d9ccdf transparent; }
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-thumb { border-radius: 9px; background: #d7d9dd; }
::-webkit-scrollbar-thumb:hover { background: #b9bdc3; }

.app-shell { display: grid; place-items: center; width: 100%; height: 100%; min-height: 0; }
.workbench {
  display: grid;
  grid-template-columns: var(--sidebar-width) minmax(0, 1fr);
  width: min(calc(100% - 2 * var(--shell-gap)), 1560px);
  height: calc(100dvh - 2 * var(--shell-gap));
  padding: 7px;
  gap: 5px;
  overflow: hidden;
  border: 1px solid rgb(255 255 255 / 80%);
  border-radius: 28px;
  background: #f7f4f9;
  box-shadow: 0 22px 65px rgb(46 25 61 / 10%), 0 2px 9px rgb(46 25 61 / 5%);
}
.sidebar { display: flex; flex-direction: column; min-height: 0; padding: 0 10px; overflow: hidden; }
.sidebar-brand { min-height: var(--header-height); display: flex; align-items: center; padding: 0 8px; gap: 10px; font-size: 19px; font-weight: 680; letter-spacing: -.6px; }
.brand-identity, .brand { display: flex; align-items: center; gap: 9px; color: var(--ink); min-width: 0; }
.brand-name { font-size: 20px; font-weight: 500; letter-spacing: -.65px; }
.brand-mark { width: 39px; height: 39px; display: inline-flex; align-items: center; justify-content: center; flex: none; border: 1.4px solid var(--ink); border-radius: 11px; color: var(--ink); font-family: 'Segoe UI', Helvetica, Arial, sans-serif; font-size: 27px; font-weight: 300; line-height: 1; letter-spacing: -1px; }
.brand-mark-small { width: 27px; height: 27px; font-size: 20px; border-radius: 8px; border-width: 1px; }
.brand-caption { margin-left: auto; color: #9ba1aa; font-size: 10px; font-weight: 400; letter-spacing: 0; }
.brand-mark svg { width: 29px; height: 29px; stroke-width: 1.6; }
.brand-version { font-size: 10px; color: var(--muted); border: 1px solid var(--line); padding: 0 5px; line-height: 16px; border-radius: 5px; letter-spacing: .2px; }
.sidebar-new { margin: 0 3px 10px; }
.sidebar-new button, button.sidebar-new { display: flex; align-items: center; gap: 9px; width: 100%; min-height: 40px; padding: 8px 12px; border: 1px solid rgb(255 255 255 / 90%); border-radius: 11px; background: rgb(255 255 255 / 74%); color: var(--ink); font-weight: 620; text-align: left; box-shadow: 0 1px 3px rgb(77 47 90 / 6%); }
.sidebar-new button:hover, button.sidebar-new:hover { background: #fff; border-color: var(--line-strong); color: var(--accent); }
.sidebar-new button svg { color: var(--accent); width: 17px; height: 17px; }
.sidebar-new kbd { margin-left: auto; font: 10px/1.5 var(--font); color: var(--muted); }
.sidebar-nav { display: grid; gap: 3px; padding: 4px 0 12px; }
.sidebar-nav button { display: flex; align-items: center; gap: 11px; min-height: 37px; width: 100%; border-radius: 9px; padding: 7px 11px; text-align: left; color: var(--secondary); font-size: 13px; }
.sidebar-nav button.selected { color: #633a84; background: var(--surface-selected); font-weight: 620; }
.sidebar-nav button svg { color: currentColor; width: 17px; height: 17px; }
.nav-label { flex: 1; min-width: 0; }
.nav-count { min-width: 19px; padding: 0 5px; border-radius: 5px; line-height: 20px; font-size: 11px; color: var(--muted); text-align: center; }
.sidebar-section { display: flex; flex-direction: column; min-height: 0; flex: none; padding: 4px 0 5px; border-top: 1px solid var(--line); }
.sidebar-section-heading, .sidebar-section-title { display: flex; align-items: center; justify-content: space-between; min-height: 35px; padding: 0 11px; color: var(--muted); font-size: 12px; gap: 8px; }
.sidebar-section-heading h2, .sidebar-section-title h2 { font-size: 12px; font-weight: 500; color: var(--muted); }
.sidebar-section select { appearance: none; border: 0; background: transparent; color: var(--muted); font-size: 11px; padding: 4px 6px; max-width: 95px; min-height: 0; }
.task-search, .sidebar-search { position: relative; margin: 2px 3px 7px; }
.task-search svg, .sidebar-search svg { position: absolute; left: 10px; top: 10px; width: 15px; height: 15px; color: #979da6; pointer-events: none; }
#task-search { width: 100%; min-height: 34px; background: transparent; border: 1px solid var(--line); border-radius: 8px; font-size: 12px; padding: 6px 10px 6px 31px; }
#task-search::placeholder { color: #979da6; }
.task-list { overflow: auto; flex: 1; min-height: 0; padding: 2px; }
.task-row { display: flex; align-items: flex-start; gap: 9px; width: 100%; min-height: 47px; padding: 6px 10px; text-align: left; border-radius: 9px; margin: 1px 0; }
.task-row.selected, .task-row[aria-current='true'] { background: var(--surface-selected); }
.task-row .status-dot { margin-top: 6px; }
.task-row-copy { min-width: 0; flex: 1; }
.task-title { display: block; font-size: 13px; font-weight: 460; white-space: nowrap; text-overflow: ellipsis; overflow: hidden; line-height: 20px; color: var(--ink); }
.task-row.selected .task-title { color: var(--ink); font-weight: 500; }
.task-meta { display: flex; align-items: center; gap: 6px; font-size: 11px; line-height: 17px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.status-dot { display: inline-block; width: 6px; height: 6px; flex: none; border-radius: 50%; background: #b5bac2; }
.status-dot[data-status='running'], .status-dot.running { background: #4176e6; box-shadow: 0 0 0 3px #edf3fe; }
.status-dot[data-status='completed'], .status-dot.completed { background: #65a480; }
.status-dot[data-status='waiting_decision'], .status-dot[data-status='waiting_input'] { background: #d49c50; }
.status-dot[data-status='failed'] { background: #d66e6e; }
.sidebar-footer { display: flex; align-items: center; gap: 9px; flex: none; border-top: .5px solid var(--line); padding: 13px 7px 16px; }
.sidebar-user, .owner-row { display: flex; align-items: center; gap: 9px; padding: 7px 5px; min-width: 0; }
.owner-copy, .sidebar-user-copy { flex: 1; min-width: 0; }
.identity-copy { display: flex; flex: 1; flex-direction: column; min-width: 0; }
.identity-copy strong { font-size: 11px; font-weight: 500; }
.account-entry { display: flex; flex: 1; align-items: center; gap: 9px; min-width: 0; padding: 5px; border-radius: 8px; text-align: left; }
.account-entry .avatar svg { width: 16px; height: 16px; }
.owner-name { font-weight: 500; font-size: 12px; }
.owner-subtitle, .owner-id { display: block; font-size: 10px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.avatar { display: inline-flex; justify-content: center; align-items: center; width: 30px; height: 30px; border-radius: 50%; background: var(--surface-selected); color: var(--accent); flex: none; font-size: 12px; font-weight: 500; }
.connection-state, #connection { color: var(--muted); font-size: 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sidebar-stats, #stats { display: flex; align-items: center; gap: 11px; padding: 3px 7px 9px; color: var(--muted); font-size: 10px; }
#stats .stat { display: flex; align-items: center; gap: 4px; }
#stats b { font-size: 10px; font-weight: 500; color: #61666b; }

.main-shell {
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  border-radius: 21px;
  background: var(--background);
  box-shadow: 0 0 0 1px var(--line), 0 3px 10px rgb(62 42 75 / 4%);
}
.topbar { height: var(--header-height); min-height: var(--header-height); display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 0 27px; border-bottom: 1px solid #f0ecf2; }
.topbar-leading { display: flex; align-items: center; gap: 11px; flex: 1; min-width: 0; }
.topbar-leading h1, .topbar-title { font-size: 17px; font-weight: 630; letter-spacing: -.35px; line-height: 1.32; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.page-title { display: grid; gap: 3px; min-width: 0; }
.breadcrumb, .breadcrumb-label { color: var(--muted); font-size: 13px; flex: none; }
.page-title .breadcrumb { font-size: 11px; line-height: 1.3; color: var(--muted); }
.breadcrumb-divider { color: #c3c7cd; font-size: 14px; }
.topbar-actions { display: flex; align-items: center; gap: 7px; flex: none; }
.topbar-actions .badge { font-size: 10px; line-height: 16px; padding: 0 5px; }
.main-content { position: relative; flex: 1; min-height: 0; min-width: 0; overflow: hidden; }
.work-page { display: flex; flex-direction: column; position: relative; width: 100%; height: 100%; min-height: 0; min-width: 0; }
.coordinator-strip { flex: none; display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 3px 6px; padding: 10px 9px 12px; border-top: 1px solid var(--line); }
.coordinator-label { font-size: 12px; font-weight: 600; }
.coordinator-strip .meta { grid-column: 1 / -1; grid-row: 2; font-size: 11px; color: var(--muted); }
.coordinator-strip .text-button { grid-column: 2; grid-row: 1; color: var(--secondary); font-size: 11px; }
.coordinator-details { margin-bottom: 24px; }
.coordinator-details .panel-heading { flex-wrap: wrap; margin-bottom: 10px; }
.coordinator-section-title { margin: 16px 0 8px; color: var(--secondary); font-size: 12px; font-weight: 500; }
.coordinator-details .item { padding: 8px 0; overflow-wrap: anywhere; }
.coordinator-details .item + .item { border-top: .5px solid var(--line); }
@media (max-width: 680px) { .coordinator-strip { padding: 6px 16px; } .coordinator-details .actions { flex-wrap: wrap; } }
.work-stage { position: relative; display: flex; flex: 1; min-height: 0; min-width: 0; overflow: hidden; }
#empty-state { width: 100%; display: flex; flex-direction: column; align-items: center; padding: 32px 40px; overflow: auto; }
.hero-content { width: min(100%, 688px); margin-block: auto; padding-bottom: min(9vh, 88px); }
.hero-title { font-size: clamp(31px, 4vw, 53px); font-weight: 670; line-height: 1.25; letter-spacing: -.055em; color: var(--accent); }
@supports (background-clip: text) {
  .hero-title { width: fit-content; background: linear-gradient(105deg, #57387d, #82549e 58%, #9d4d79); background-clip: text; color: transparent; }
}
.suggestion-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 13px; margin-top: 28px; }
.suggestion-grid button {
  --card-wash: #f1e8f8;
  --card-ink: #714792;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: flex-start;
  gap: 15px;
  min-width: 0;
  min-height: 112px;
  padding: 15px;
  border: 1px solid var(--line);
  border-radius: 16px;
  background: linear-gradient(140deg, var(--card-wash), #fff 88%);
  color: var(--ink);
  text-align: left;
  transition: border-color .18s var(--ease), box-shadow .18s var(--ease), transform .18s var(--ease);
}
.suggestion-grid button:nth-child(2) { --card-wash: #eae9f8; --card-ink: #5e5993; }
.suggestion-grid button:nth-child(3) { --card-wash: #f7eaf0; --card-ink: #925574; }
.suggestion-grid button:hover { border-color: var(--line-strong); box-shadow: 0 6px 16px rgb(76 51 86 / 9%); transform: translateY(-2px); }
.suggestion-grid button:active { transform: translateY(0); }
.suggestion-icon { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 10px; background: rgb(255 255 255 / 77%); color: var(--card-ink); }
.suggestion-icon svg { width: 17px; height: 17px; }
.suggestion-label { font-size: 14px; font-weight: 600; }
.composer-form { width: calc(100% - 72px); max-width: var(--reading-width); margin: 0 auto 24px; flex: none; }
.work-page:has(#empty-state:not([hidden])) .composer-form { max-width: 688px; }
#worker-selection { border: 0; background: transparent; margin: 0 0 7px; border-radius: 0; }
#worker-selection > summary { width: fit-content; padding: 4px 8px; border: 1px solid var(--line); border-radius: 8px; color: var(--muted); font-size: 11px; }
#worker-selection > summary:hover { color: var(--accent); background: var(--accent-soft); }
#worker-selection > .form-stack { padding: 12px 14px; margin-top: 6px; max-height: 35dvh; overflow: auto; border: 1px solid var(--line); border-radius: 12px; background: var(--background); }
.composer-context { display: flex; align-items: center; gap: 6px; min-height: 27px; padding: 0 9px 8px; color: var(--secondary); font-size: 11px; overflow: hidden; }
.composer-context svg { width: 13px; height: 13px; }
.composer-context > span { display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
.composer-context span span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.composer-context button { flex: none; white-space: nowrap; color: var(--muted); margin-left: auto; }
.composer-box { border: 1px solid var(--line-strong); border-radius: 21px; background: #fff; box-shadow: 0 5px 24px rgb(73 47 85 / 7%); padding: 13px 13px 9px; transition: border-color .15s var(--ease), box-shadow .15s var(--ease); }
.composer-box:focus-within { border-color: #aa82c0; box-shadow: 0 0 0 3px var(--accent-soft); }
.composer-box textarea { display: block; width: 100%; min-height: 48px; max-height: 180px; resize: none; padding: 0 3px 5px; border: 0; background: transparent; font-size: 15px; line-height: 24px; border-radius: 0; box-shadow: none; outline: none; }
.composer-box textarea:focus-visible { outline: none; }
.composer-box textarea::placeholder { color: #857a8f; }
.composer-toolbar { display: flex; justify-content: space-between; align-items: center; min-height: 34px; gap: 8px; }
.composer-tools { display: flex; align-items: center; gap: 6px; }
.composer-send { display: flex; align-items: center; gap: 13px; }
.keyboard-hint { display: none; }
.composer-routing { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; color: var(--muted); padding: 4px 7px; border-radius: 8px; background: var(--surface); }
.composer-routing .icon { width: 14px; height: 14px; }
.composer-mode { display: inline-flex; align-items: center; gap: 6px; padding: 4px 9px; font-size: 11px; color: #737983; border: 1px solid #e8ebef; border-radius: 16px; }
.composer-mode svg { width: 13px; height: 13px; }
.composer-hint { color: #a0a5ad; font-size: 10px; text-align: center; margin-top: 8px; line-height: 18px; }
.send-button { width: 36px; height: 36px; display: inline-flex; align-items: center; justify-content: center; border-radius: 50%; padding: 0; background: #664184; color: #fff; }
.send-button svg { width: 18px; height: 18px; }
.send-button:hover { background: #503267; }
.send-button:disabled { opacity: .2; }

.task-detail { width: 100%; min-width: 0; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 30px 46px 35px; }
.task-perspectives { display: flex; align-items: center; justify-content: space-between; flex: none; gap: 12px; padding: 10px max(30px, calc((100% - var(--reading-width)) / 2)); border-bottom: 1px solid var(--line); background: var(--background); }
.perspective-tabs { display: inline-flex; gap: 3px; padding: 3px; background: var(--surface); border-radius: 11px; flex: none; }
.task-perspectives button { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; padding: 4px 12px; border-radius: 6px; font-size: 13px; color: var(--secondary); }
.task-perspectives button .icon { width: 15px; height: 15px; }
.task-perspectives button[aria-pressed='true'] { color: var(--accent); background: #fff; font-weight: 650; box-shadow: 0 1px 4px rgb(54 32 65 / 12%); }
.task-executor { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; color: var(--secondary); }
.timeline { width: 100%; max-width: var(--reading-width); margin: 0 auto; }
.timeline-entry { display: flex; align-items: flex-start; gap: 13px; margin: 0 0 28px; min-width: 0; }
.entry-marker { flex: none; width: 27px; height: 27px; display: flex; justify-content: center; align-items: center; font-size: 11px; color: #7a838f; border: 1px solid #eaedf1; border-radius: 50%; background: var(--sidebar); }
.entry-marker svg { width: 17px; height: 17px; color: var(--ink); }
.entry-content { min-width: 0; flex: 1; }
.entry-heading, .message-heading { display: flex; align-items: center; gap: 8px; margin: 3px 0 9px; font-size: 12px; font-weight: 500; }
.entry-heading time, .message-heading time { color: #a0a5ad; font-size: 10px; font-weight: 400; }
.entry-heading .meta, .message-heading .meta { margin-left: 2px; color: #9da4ae; font-weight: 400; font-size: 10px; }
.user-message { max-width: 100%; width: fit-content; white-space: pre-wrap; overflow-wrap: anywhere; padding: 12px 17px; background: var(--accent-soft); color: var(--ink); border-radius: 17px 17px 5px 17px; font-size: 15px; line-height: 1.75; }
.user-entry { flex-direction: row-reverse; }
.user-entry .entry-content { flex: 0 1 auto; max-width: 82%; display: flex; flex-direction: column; align-items: flex-end; }
.user-entry .entry-marker { display: none; }
.assistant-entry .entry-marker, .sidebar-brand .brand-mark, .login-panel > .brand-mark { color: #fff; background: var(--mark); border-color: transparent; border-radius: 9px; }
.sidebar-brand .brand-caption { color: var(--secondary); }
.user-entry .entry-heading { margin-right: 3px; }
.entry-heading strong { color: var(--ink); }
.entry-heading .meta { color: var(--muted); font-size: 11px; }
.timeline-entry .assistant-message.markdown { color: var(--ink); font-size: 15px; }
.delivery-note { max-width: 100%; color: var(--secondary); font-size: 12px; }
.delivery-note summary, .task-evidence > summary { display: flex; align-items: center; gap: 5px; width: fit-content; cursor: pointer; list-style: none; }
.delivery-note summary { margin: 5px 0 0 auto; padding: 2px 0; color: var(--muted); font-size: 11px; }
.delivery-note summary::-webkit-details-marker, .task-evidence > summary::-webkit-details-marker { display: none; }
.delivery-note summary svg, .task-evidence > summary svg { width: 12px; height: 12px; flex: none; }
.delivery-note[open] > summary svg, .task-evidence[open] > summary svg { transform: rotate(90deg); }
.delivery-note p { overflow-wrap: anywhere; }
.task-evidence > summary { color: var(--secondary); font-size: 12px; padding: 5px 0; }
.task-evidence > h3 { font-size: 12px; margin: 1em 0 0; }
.user-message p:last-child, .assistant-message p:last-child { margin-bottom: 0; }
.user-message > :first-child { margin-top: 0; }
.assistant-message { font-size: 14px; line-height: 1.85; color: #2c2c2e; overflow-wrap: anywhere; }
.markdown { font-size: 14px; line-height: 1.85; overflow-wrap: anywhere; }
.markdown p { color: inherit; margin: 0 0 12px; white-space: pre-wrap; }
.markdown h1 { font-size: 22px; margin: 20px 0 12px; font-weight: 600; }
.markdown h2 { font-size: 18px; margin: 20px 0 12px; }
.markdown h3 { font-size: 15px; margin: 16px 0 9px; }
.markdown ul, .markdown ol { margin: 8px 0 15px; padding-left: 22px; }
.markdown li { padding-left: 2px; margin-bottom: 4px; }
.markdown code { background: #f1f3f5; border-radius: 4px; padding: 2px 5px; font-size: 12px; }
.markdown pre { background: #f6f7f9; border: 1px solid #eaedf1; border-radius: 12px; padding: 15px 17px; margin: 13px 0; overflow: auto; white-space: pre; }
.markdown pre code { padding: 0; background: none; }
.message-footer { display: flex; align-items: center; gap: 8px; margin-top: 10px; color: var(--muted); font-size: 10px; }
.execution-card { display: flex; align-items: center; gap: 8px; min-height: 40px; border: 1px solid #e8ebef; border-radius: 10px; padding: 10px 13px; margin: 10px 0; font-size: 12px; background: #fff; }
.execution-card .status-dot { margin: 0; }
.execution-title { min-width: 0; color: #657080; font-size: 12px; line-height: 20px; }
.execution-card .meta { margin-left: auto; padding-left: 8px; flex: none; color: #9ba3ae; font-size: 10px; }
.execution-card summary { cursor: pointer; color: #69717c; font-size: 12px; }
.execution-card summary::-webkit-details-marker { color: #a4a9b2; }
.execution-card p { margin-top: 8px; font-size: 12px; }
.artifact-card { display: flex; align-items: center; gap: 11px; padding: 12px 14px; border: 1px solid #e4e8ee; border-radius: 12px; background: #fff; margin: 10px 0; max-width: 470px; text-align: left; }
.artifact-card > svg { width: 25px; height: 25px; color: var(--accent); }
.artifact-card .artifact-copy { min-width: 0; flex: 1; }
.artifact-card strong { display: block; font-size: 12px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.artifact-card small { color: #9299a3; font-size: 10px; }
.task-actions { display: flex; flex-wrap: wrap; gap: 6px; margin: 13px 0 20px; }
.task-summary { margin-bottom: 22px; }
.task-summary .meta { margin-top: 7px; }
.pending-callout { display: flex; align-items: center; gap: 8px; margin: 6px 0 22px 40px; padding: 9px 12px; border: 1px solid #e8edf5; border-radius: 9px; background: #f7f9fc; color: #6a7d9a; font-size: 12px; }
.pending-callout > svg { width: 16px; height: 16px; color: #8394ad; }
.pending-callout > span { flex: 1; min-width: 0; }
.pending-callout .text-button { color: #617faa; white-space: nowrap; font-size: 11px; padding: 3px 5px; min-height: 27px; }
.task-evidence { margin-top: 27px; margin-left: 40px; padding-top: 12px; border-top: 1px solid #f0f2f5; }
.task-evidence .detail-disclosure { margin-top: 2px; border: 0; border-radius: 0; background: transparent; }
.task-evidence .detail-disclosure > summary { padding: 8px 0; font-size: 11px; color: #919aa6; }
.task-evidence .detail-disclosure[open] > summary { border-bottom: 0; }
.task-evidence .detail-disclosure pre { border-radius: 8px; font-size: 10px; margin: 3px 0 9px; }

.task-inspector, .inbox-panel { position: absolute; top: var(--header-height); bottom: 0; right: 0; width: 304px; z-index: 20; background: #fff; border-left: .5px solid var(--line); overflow-y: auto; overscroll-behavior: contain; padding: 0 18px 22px; }
.inbox-panel { width: 320px; z-index: 30; box-shadow: -8px 0 22px rgb(15 17 21 / 3%); }
.inspector-header, .inbox-header { position: sticky; top: 0; display: flex; align-items: center; justify-content: space-between; min-height: 60px; background: #fff; border-bottom: 1px solid #eff1f4; margin-bottom: 20px; z-index: 1; gap: 8px; }
.inspector-header h2, .inbox-header h2 { font-size: 13px; font-weight: 500; }
.drawer-header { position: sticky; top: 0; display: flex; align-items: center; justify-content: space-between; gap: 8px; background: #fff; min-height: 77px; border-bottom: 1px solid #edf0f3; z-index: 1; margin: 0 -18px; padding: 14px 18px; }
.drawer-header h2 { font-size: 13px; font-weight: 500; }
.drawer-header p { color: #969da7; font-size: 10px; margin-top: 2px; }
.drawer-body { padding-top: 5px; }
.task-properties { display: grid; grid-template-columns: 78px minmax(0, 1fr); gap: 10px 12px; margin: 19px 0 22px; font-size: 11px; line-height: 20px; }
.task-properties dt { margin: 0; color: #939ba6; font-weight: 400; }
.task-properties dd { margin: 0; min-width: 0; text-align: right; color: #68717f; overflow-wrap: anywhere; }
.task-inspector .drawer-body > h3 { font-size: 12px; line-height: 22px; font-weight: 500; margin-top: 19px; margin-bottom: 9px; }
.inspector-section { margin-bottom: 24px; }
.inspector-section h3, .inbox-panel h3 { color: #5c636e; font-size: 11px; font-weight: 500; margin: 17px 0 10px; }
.inspector-field { display: flex; justify-content: space-between; gap: 15px; padding: 7px 0; font-size: 11px; }
.inspector-field > :first-child { color: var(--muted); }
.inspector-field > :last-child { text-align: right; overflow-wrap: anywhere; }
.inspector-field .badge { font-size: 10px; }
.inbox-panel .item { padding: 13px 0; border: 0; border-bottom: 1px solid #edf0f3; background: transparent; border-radius: 0; }
.inbox-panel .item h3 { margin-top: 0; color: var(--ink); font-size: 12px; font-weight: 500; }
.inbox-panel .item p { font-size: 12px; line-height: 21px; }
.inbox-panel textarea { min-height: 65px; font-size: 12px; margin-top: 10px; background: #fafbfc; }
.inbox-panel .actions { gap: 5px; }
.inbox-panel button:not(.icon-button) { font-size: 11px; padding: 5px 8px; }

.page-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 35px 42px 24px; flex: none; }
.page-header h2 { font-size: 24px; font-weight: 500; letter-spacing: -.6px; }
.page-header p { color: var(--muted); font-size: 12px; margin-top: 8px; }
.page-body { padding: 0 42px 35px; min-height: 0; overflow: auto; overscroll-behavior: contain; }
section[data-page]:not([data-page='work']) { display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; }
.panel { padding: 22px 24px; border-radius: 16px; background: #f6f7f8; border: 1px solid transparent; margin-bottom: 22px; }
.panel.white-panel { background: #fff; border-color: #e7ebef; }
.panel.wide-panel, .span-full { grid-column: 1 / -1; }
.panel-heading { display: flex; align-items: center; justify-content: space-between; gap: 15px; margin-bottom: 17px; }
.panel-heading h2 { font-size: 14px; font-weight: 500; }
.panel-heading svg { width: 17px; height: 17px; color: #7f8792; }
.section-description { color: var(--muted); font-size: 12px; line-height: 21px; margin: -8px 0 18px; }
.panel > h3 + .section-description { margin: 7px 0 15px; }
.panel > h3 + .row { margin-top: 14px; }
.section-divider { height: 1px; background: #e2e6eb; margin: 22px 0; }
.subsection-title { font-size: 12px; margin: 22px 0 12px; color: var(--secondary); }
.stack { display: grid; gap: 10px; }
.item { padding: 15px 16px; border: 1px solid #e6e9ee; border-radius: 11px; background: #fff; min-width: 0; overflow-wrap: anywhere; }
.item-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
.item h3 { font-size: 12px; font-weight: 500; line-height: 20px; }
.item p { font-size: 12px; line-height: 21px; margin-top: 6px; white-space: pre-wrap; }
.item .meta { margin-top: 7px; }
.meta { color: #8d949e; font-size: 10px; line-height: 19px; overflow-wrap: anywhere; }
.empty { color: #a0a6af; font-size: 12px; padding: 16px 0; line-height: 22px; }
.task-list .empty { padding: 14px 10px; font-size: 11px; }
.badge { display: inline-flex; align-items: center; justify-content: center; min-height: 20px; padding: 1px 7px; border-radius: 5px; font-size: 10px; line-height: 17px; color: #787f89; background: #f0f2f5; white-space: nowrap; }
.count-pill { display: inline-flex; align-items: center; justify-content: center; min-width: 19px; height: 19px; border-radius: 6px; background: #eef0f4; color: #8b929d; font-size: 10px; font-weight: 400; padding: 0 5px; }
.badge[data-status='completed'], .badge[data-status='verified'], .badge[data-status='active'], .badge[data-status='allow'] { color: #408160; background: #edf5f0; }
.badge[data-status='running'], .badge[data-status='queued'], .badge[data-status='open'] { color: #5274b3; background: #edf3fe; }
.badge[data-status='waiting_decision'], .badge[data-status='waiting_input'], .badge[data-status='needs_decision'], .badge[data-status='pending'], .badge[data-status='ask'] { color: #a27939; background: #fbf4e8; }
.badge[data-status='failed'], .badge[data-status='rejected'], .badge[data-status='deny'] { color: #b45c5c; background: #fbefef; }
.actions { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 12px; }
.actions button { padding: 5px 9px; border: 1px solid #e1e5eb; background: #fff; border-radius: 7px; font-size: 11px; line-height: 19px; }
.actions button:hover { background: #f3f5f8; }
.actions .primary-button { background: var(--ink); color: white; border-color: var(--ink); }
.actions .primary-button:hover { background: #43454a; }
.actions .danger-button { color: var(--danger); border-color: #efdddd; }
.row { display: flex; align-items: flex-end; flex-wrap: wrap; gap: 11px; }
.row > label { flex: 1; min-width: 130px; margin-bottom: 0; }
.row > input { flex: 1; min-width: 120px; }
.row > button { flex: none; }
.field-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 12px; }
.form-stack { display: grid; gap: 13px; }
.form-stack > label { margin-bottom: 0; }
.field-help { display: block; color: #9ca3ae; font-size: 10px; line-height: 18px; margin-top: 5px; }
label { display: block; font-size: 11px; line-height: 20px; color: #707783; margin-bottom: 12px; }
label > input, label > textarea, label > select { display: block; margin-top: 5px; }
input, textarea, select { width: 100%; min-width: 0; max-width: 100%; border: 1px solid #dce1e7; border-radius: 8px; background: #fff; color: var(--ink); min-height: 36px; padding: 8px 10px; font-size: 12px; line-height: 19px; transition: border-color .15s var(--ease); }
input:hover, textarea:hover, select:hover { border-color: #c9cfd8; }
input::placeholder, textarea::placeholder { color: #a2a8b2; }
textarea { resize: vertical; min-height: 85px; }
input[type='checkbox'] { min-height: 0; width: 14px; height: 14px; accent-color: var(--ink); }
.checkbox-label { display: flex; gap: 8px; align-items: center; color: var(--secondary); margin: 8px 0; }
.icon-button { display: inline-flex; align-items: center; justify-content: center; padding: 0; height: 32px; width: 32px; border-radius: 7px; color: #777e89; flex: none; }
.icon-button svg { width: 18px; height: 18px; }
.icon-button:hover { color: var(--ink); background: var(--surface-hover); }
.primary-button, .secondary-button, .danger-button, .text-button { display: inline-flex; justify-content: center; align-items: center; gap: 7px; font-size: 12px; border-radius: 8px; padding: 8px 13px; min-height: 34px; line-height: 18px; }
.primary-button { color: #fff; background: var(--ink); border: 1px solid var(--ink); }
.primary-button:hover { color: #fff; background: #43454a; border-color: #43454a; }
.secondary-button { border: 1px solid #dde2e8; background: #fff; color: #636b77; }
.secondary-button:hover { border-color: #cbd1da; background: #f7f8fa; }
.danger-button { border: 1px solid #edd9d9; color: var(--danger); }
.danger-button:hover { background: #fcf1f1; }
.text-button { color: #747c88; padding: 6px 8px; }
.text-button:hover { color: var(--ink); }
.button-label { white-space: nowrap; }
.detail-disclosure { border: 1px solid #e8ebef; border-radius: 9px; margin-top: 12px; background: #fff; overflow: hidden; }
.detail-disclosure > summary { padding: 9px 11px; cursor: pointer; color: #818995; font-size: 10px; }
.detail-disclosure[open] > summary { border-bottom: 1px solid #edf0f3; }
.detail-disclosure pre { border: 0; margin: 0; border-radius: 0; }
.detail-disclosure > form { padding: 14px 13px; }
.detail-disclosure summary svg { height: 13px; width: 13px; margin-right: 5px; }
details > summary { font-size: 11px; color: #818995; cursor: pointer; padding: 6px 0; }
details > form { padding-top: 13px; }
pre, code, kbd { font-family: 'SF Mono', 'Cascadia Code', Consolas, 'Liberation Mono', Menlo, 'PingFang SC', 'Microsoft YaHei'; }
pre, .code-block { white-space: pre-wrap; overflow-wrap: anywhere; background: #f7f8fa; color: #5a6371; padding: 12px 13px; border-radius: 8px; font-size: 10px; line-height: 19px; max-height: 340px; overflow: auto; }
.record-row { display: grid; grid-template-columns: 28px minmax(0, 1fr) auto; gap: 12px; padding: 16px 0; border-bottom: 1px solid #edf0f3; align-items: start; }
.record-row:last-child { border-bottom: 0; }
.record-row p { font-size: 12px; margin-top: 5px; }
.record-row time { color: var(--muted); font-size: 10px; white-space: nowrap; }
.record-icon { color: #929aa6; padding-top: 2px; }
.record-heading { display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 500; }
.toast { position: fixed; z-index: 90; bottom: calc(var(--shell-gap) + 20px); left: calc(50% + var(--sidebar-width) / 2); transform: translateX(-50%); max-width: min(560px, calc(100vw - 40px)); padding: 11px 17px; color: white; background: var(--ink); border: 1px solid rgb(255 255 255 / 8%); border-radius: 10px; font-size: 12px; box-shadow: 0 5px 22px rgb(15 17 21 / 15%); overflow-wrap: anywhere; }
.toast:empty { display: none; }
.toast.error, .toast[data-kind='error'] { background: #843b3b; }
.login-screen { height: 100dvh; width: 100%; display: flex; align-items: safe center; justify-content: center; overflow: auto; padding: 24px; }
.login-panel { width: 100%; max-width: 420px; padding: 40px 38px 33px; border: 1px solid #fff; border-radius: 24px; background: var(--background); box-shadow: 0 15px 52px rgb(56 31 68 / 10%); }
.login-brand { display: flex; align-items: center; justify-content: center; gap: 10px; margin-bottom: 30px; font-size: 21px; font-weight: 500; letter-spacing: -.6px; }
.login-brand svg { width: 31px; height: 31px; }
.login-panel h1, .login-panel h2 { text-align: center; font-size: 19px; font-weight: 500; }
.login-panel > .brand-mark { display: flex; margin: 0 auto 25px; width: 43px; height: 43px; font-size: 31px; }
.login-panel p { text-align: center; font-size: 13px; line-height: 21px; margin: 10px 0 16px; color: #536070; }
.login-panel code { overflow-wrap: anywhere; background: var(--sidebar); border-radius: 4px; padding: 2px 5px; }
.login-panel #login-description { margin-bottom: 24px; }
.login-panel #login-retry { width: 100%; }
.login-panel #password-confirm-label { margin-top: 6px; }
.login-screen > .login-footer { position: absolute; bottom: 26px; color: #a2a8b1; font-size: 10px; }
#login-notice:not(:empty) { margin-top: 13px; color: var(--danger); font-size: 13px; text-align: center; }
.login-panel form > button { width: 100%; margin-top: 8px; min-height: 39px; }
.login-panel .form-stack { gap: 8px; }
.login-panel input { min-height: 41px; }
.login-footnote { margin-top: 25px; font-size: 10px; line-height: 18px; color: #a1a7af; text-align: center; }
dialog.modal { border: 1px solid #e3e7ed; border-radius: 19px; background: #fff; color: var(--ink); padding: 0; width: min(480px, calc(100vw - 32px)); max-height: calc(100dvh - 48px); overflow: auto; box-shadow: 0 18px 70px rgb(15 17 21 / 14%); }
dialog.modal::backdrop { background: rgb(15 17 21 / 24%); backdrop-filter: blur(2px); }
.modal-header { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 19px 23px; border-bottom: 1px solid #edf0f3; }
.modal-header h2 { font-size: 15px; font-weight: 500; }
.modal-body { padding: 23px; }
.modal-description { font-size: 12px; color: #8b929c; margin-bottom: 18px; }
.modal-actions { display: flex; justify-content: flex-end; align-items: center; gap: 8px; padding: 15px 23px 20px; }
.settings-layout {
  display: grid;
  grid-template-columns: 190px minmax(0, 1fr);
  flex: 1;
  min-height: 0;
  width: min(100%, 1140px);
  margin-inline: auto;
}
.settings-nav { min-width: 0; min-height: 0; padding: 34px 16px 24px 22px; overflow-y: auto; border-right: 1px solid var(--line); }
.settings-nav-group + .settings-nav-group { margin-top: 13px; padding-top: 13px; border-top: 1px solid var(--line); }
.settings-nav button {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  min-height: 39px;
  margin-bottom: 3px;
  padding: 7px 10px;
  border-radius: 8px;
  text-align: left;
  white-space: nowrap;
  color: var(--secondary);
  transition: background .15s var(--ease), color .15s var(--ease);
}
.settings-nav button svg { width: 17px; height: 17px; }
.settings-nav button:hover { background: var(--surface-hover); color: var(--ink); }
.settings-nav button[aria-current="page"] { background: var(--surface-selected); color: var(--accent); font-weight: 600; }
.settings-content { min-width: 0; min-height: 0; overflow: auto; overscroll-behavior: contain; padding: 34px 44px 48px; }
.settings-content > section { max-width: 750px; margin-inline: auto; }
.settings-heading { padding-bottom: 25px; border-bottom: 1px solid var(--line); }
.settings-heading h2 { font-size: 26px; line-height: 1.28; font-weight: 650; letter-spacing: -.42px; }
.settings-heading h2:focus { outline: none; }
.settings-help { margin-top: 7px; color: var(--muted); font-size: 13px; line-height: 1.6; }
.settings-group { padding: 24px 0; border-bottom: 1px solid var(--line); }
.settings-group:last-child { border-bottom: 0; }
.settings-group h3 { font-size: 15px; line-height: 1.5; font-weight: 600; }
.settings-group-heading { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.settings-group .row { margin-top: 13px; }
.settings-list { display: block; }
.settings-list > .item { padding: 16px 0; border: 0; border-bottom: 1px solid var(--line); border-radius: 0; background: transparent; }
.settings-group .settings-list > .item:last-child { border-bottom: 0; }
.settings-list > .item h3 { font-size: 14px; }
.settings-list .meta { color: var(--muted); font-size: 12px; }
.settings-list .empty { color: var(--muted); }
.settings-editor { margin-top: 14px; }
.settings-editor > summary {
  display: flex;
  align-items: center;
  gap: 9px;
  width: fit-content;
  min-height: 37px;
  padding: 6px 12px;
  border: 1px solid var(--line);
  border-radius: 8px;
  list-style: none;
  cursor: pointer;
  font-size: 13px;
  color: var(--accent);
}
.settings-editor > summary::-webkit-details-marker { display: none; }
.settings-editor > summary:hover { background: var(--accent-soft); }
.settings-editor > summary .icon { width: 15px; height: 15px; }
.settings-editor > summary .settings-chevron { margin-left: 4px; transition: transform .15s var(--ease); }
.settings-editor[open] > summary .settings-chevron { transform: rotate(90deg); }
.settings-editor > .settings-form {
  margin-top: 15px;
  padding: 21px 22px;
  border: 1px solid var(--line);
  border-radius: 12px;
  background: var(--background);
}
.settings-form { display: grid; gap: 16px; }
.settings-form fieldset { display: grid; gap: 12px; min-inline-size: 0; margin: 0; padding: 0 0 17px; border: 0; border-bottom: 1px solid var(--line); }
.settings-form .field-grid { gap: 14px; }
.settings-form label { margin: 0; color: var(--secondary); font-size: 13px; }
.settings-content input:not([type='checkbox']), .settings-content textarea, .settings-content select {
  min-height: 40px;
  padding-inline: 11px;
  border-color: var(--line-strong);
  font-size: 13px;
}
.settings-form .settings-help:empty { display: none; }
.settings-form-rows { margin-top: 12px; gap: 0; }
.settings-form-rows > label {
  display: grid;
  grid-template-columns: minmax(125px, 1fr) minmax(180px, 310px);
  align-items: center;
  gap: 16px;
  padding: 10px 0;
  border-bottom: 1px solid var(--line);
}
.settings-form-rows > label > input { margin-top: 0; }
.settings-form-footer { display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap; gap: 9px; }
.settings-form-rows .settings-form-footer { padding-top: 15px; }
.settings-form-footer > [role='status'] { flex: 1; text-align: left; }
.settings-content .primary-button, .settings-content .secondary-button { min-height: 36px; font-size: 13px; }
#account-devices { list-style: none; padding: 0; margin: 0; }
.account-device { display: flex; align-items: center; gap: 11px; min-height: 61px; padding: 11px 0; border-bottom: 1px solid var(--line); }
.account-device:last-child { border-bottom: 0; }
.account-device > svg { color: var(--muted); }
.account-device-copy { flex: 1; min-width: 0; font-size: 13px; overflow-wrap: anywhere; }
.account-device-copy small { display: block; margin-top: 3px; font-size: 12px; color: var(--muted); }
.account-device button, .account-current { flex: none; }
.account-current { padding: 3px 7px; border-radius: 6px; font-size: 11px; color: var(--accent); background: var(--accent-soft); }
#account-device-status:not(:empty), #account-notice:not(:empty) { margin-top: 8px; font-size: 12px; }
.settings-content [data-error=true] { color: var(--danger); }

@media (max-width: 960px) {
  .settings-layout { grid-template-columns: 160px minmax(0, 1fr); }
  .settings-nav { padding-inline: 12px; }
  .settings-content { padding-inline: 26px; }
}
@media (max-width: 720px) {
  .settings-layout { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
  .settings-nav { display: flex; gap: 5px; padding: 8px 14px; overflow: auto hidden; border-right: 0; border-bottom: 1px solid var(--line); scrollbar-width: thin; }
  .settings-nav-group { display: flex; flex: none; gap: 5px; }
  .settings-nav-group + .settings-nav-group { margin-top: 0; padding-top: 0; padding-left: 5px; border-top: 0; border-left: 1px solid var(--line); }
  .settings-nav button { width: auto; margin-bottom: 0; }
  .settings-content { padding: 25px 16px 38px; }
  .settings-heading { padding-bottom: 18px; }
  .settings-heading h2 { font-size: 23px; }
  .settings-editor > .settings-form { padding: 16px; }
  .settings-form .field-grid, .settings-form-rows > label { grid-template-columns: minmax(0, 1fr); gap: 6px; }
  .settings-form .field-grid { gap: 12px; }
  .settings-content input:not([type='checkbox']), .settings-content textarea, .settings-content select { font-size: 16px; }
}
#sidebar-scrim { display: none; }
#menu-toggle { display: none; }

@media (min-width: 1280px) {
  .main-shell:has(.task-inspector:not([hidden])) .work-page { padding-right: 304px; }
  .main-shell:has(.inbox-panel:not([hidden])) .work-page { padding-right: 320px; }
}
@media (max-width: 1150px) {
  :root { --sidebar-width: 218px; }
  .topbar { padding: 0 23px; }
  .page-header { padding: 28px 28px 22px; }
  .page-body { padding: 0 28px 28px; }
  .panel { padding: 20px; }
  .task-detail { padding: 27px 28px; }
  .composer-form { width: calc(100% - 50px); }
}
@media (max-width: 900px) {
  .panel.wide-panel, .span-full { grid-column: auto; }
  .suggestion-grid { gap: 9px; }
  .suggestion-grid button { min-height: 96px; padding: 11px; }
  .topbar-actions .button-label { display: none; }
}
@media (max-width: 720px) {
  :root { --header-height: 58px; --sidebar-width: 280px; --shell-gap: 0px; }
  .workbench { grid-template-columns: minmax(0, 1fr); padding: 0; border: 0; border-radius: 0; gap: 0; }
  .main-shell { border-radius: 0; box-shadow: none; }
  .sidebar { position: fixed; inset: 0 auto 0 0; z-index: 70; width: min(var(--sidebar-width), calc(100vw - 55px)); transform: translateX(-100%); visibility: hidden; background: var(--sidebar); transition: transform .2s var(--ease), visibility .2s; }
  body.sidebar-open .sidebar { transform: translateX(0); visibility: visible; box-shadow: 8px 0 35px rgb(0 0 0 / 10%); }
  #sidebar-scrim { position: fixed; inset: 0; width: 100%; height: 100%; z-index: 60; border-radius: 0; background: rgb(15 17 21 / 25%); }
  body.sidebar-open #sidebar-scrim:not([hidden]) { display: block; }
  #menu-toggle { display: inline-flex; }
  .topbar { padding: 0 14px; gap: 8px; }
  .topbar-leading { gap: 7px; }
  .topbar-leading h1, .topbar-title { font-size: 16px; }
  .task-perspectives { padding: 7px 14px; gap: 6px; }
  .task-perspectives button { padding: 5px 9px; min-height: 32px; }
  .page-title .breadcrumb, .breadcrumb-label, .breadcrumb-divider, .topbar-actions .action-label { display: none; }
  .topbar-actions { gap: 2px; }
  .topbar-actions .secondary-button, .topbar-actions .icon-button { min-width: 32px; min-height: 36px; border-color: transparent; padding: 5px; gap: 2px; }
  .topbar-actions .badge { min-width: 14px; padding: 0 3px; }
  .icon-button { width: 30px; height: 30px; }
  #empty-state { padding: 23px 24px; }
  .hero-content { max-width: 460px; padding-bottom: min(5vh, 40px); }
  .hero-title { font-size: clamp(28px, 9vw, 41px); }
  .suggestion-grid { grid-template-columns: minmax(0, 1fr); gap: 8px; margin-top: 20px; }
  .suggestion-grid button { flex-direction: row; justify-content: flex-start; align-items: center; min-height: 48px; gap: 11px; padding: 7px 10px; border-radius: 12px; }
  .suggestion-icon { width: 29px; height: 29px; }
  .composer-form { width: calc(100% - 28px); margin-bottom: max(13px, env(safe-area-inset-bottom)); }
  .composer-box { padding: 12px 12px 8px; border-radius: 20px; }
  .composer-box textarea { min-height: 48px; font-size: 16px; }
  .composer-hint { font-size: 9px; padding: 0 5px; }
  .composer-context { font-size: 10px; padding: 0 5px 6px; }
  .composer-mode { font-size: 10px; }
  .task-detail { padding: 23px 17px 20px; }
  .timeline-entry { gap: 9px; margin-bottom: 24px; }
  .entry-marker { width: 23px; height: 23px; margin-top: 2px; }
  .entry-marker svg { width: 15px; height: 15px; }
  .user-message { font-size: 14px; line-height: 23px; padding: 10px 12px; border-radius: 13px 13px 4px 13px; }
  .assistant-message, .markdown { font-size: 13px; }
  .task-actions { gap: 5px; }
  .task-actions button { padding: 5px 7px; font-size: 10px; }
  .task-evidence { margin-left: 32px; }
  .pending-callout { margin-left: 32px; gap: 6px; font-size: 11px; padding: 8px 9px; }
  .pending-callout .text-button { font-size: 10px; padding-inline: 2px; }
  .task-inspector, .inbox-panel { top: var(--header-height); width: min(340px, 100%); box-shadow: -8px 0 35px rgb(15 17 21 / 12%); }
  .page-header { padding: 26px 20px 21px; }
  .page-header h1, .page-header h2 { font-size: 23px; }
  .page-header p { line-height: 21px; }
  .page-body { padding: 0 16px 25px; }
  .panel { padding: 19px 18px; border-radius: 13px; }
  .field-grid { grid-template-columns: minmax(0, 1fr); gap: 0; }
  .row { gap: 9px; }
  .row > label { min-width: 100%; }
  .row > input { min-width: 0; }
  .record-row { grid-template-columns: 23px minmax(0, 1fr); gap: 9px; }
  .record-row > time { grid-column: 2; margin-top: -8px; }
  .toast { left: 50%; bottom: 16px; max-width: calc(100vw - 30px); font-size: 11px; }
  .login-panel { padding: 33px 26px 27px; border-radius: 20px; }
  .modal-header, .modal-body { padding: 18px 20px; }
  .modal-actions { padding: 12px 20px 18px; }
}
@media (max-height: 650px) {
  #empty-state { padding-block: 15px; }
  .hero-content { padding-bottom: 0; }
  .suggestion-grid { margin-top: 18px; }
}
@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after { animation-duration: .01ms !important; transition-duration: .01ms !important; scroll-behavior: auto !important; }
}
` + transcriptStyles;
