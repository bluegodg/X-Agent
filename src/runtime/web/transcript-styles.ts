export const transcriptStyles = String.raw`
@font-face {
  font-family: 'X-Agent Inter';
  src: url('/assets/inter-latin-wght-normal.woff2') format('woff2');
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
}
.markdown-table { max-width: 100%; overflow-x: auto; }
.markdown-table table { width: 100%; border-collapse: collapse; text-align: left; }
.markdown-table :is(td, th) { padding: .45em .7em; border-bottom: 1px solid var(--line); }
.markdown-table [data-align='right'] { text-align: right; }
.markdown-table [data-align='center'] { text-align: center; }
.task-executor { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
.task-executor > span { overflow: hidden; text-overflow: ellipsis; }
.task-executor svg { width: 16px; height: 16px; color: var(--provider, currentColor); }

/* The native transcript shares the workspace palette. Only the reading column owns its typography. */
#worker-transcript {
  --trace-canvas: var(--background);
  --trace-hover: var(--surface-hover);
  --trace-border: var(--line);
  --trace-ink: var(--ink);
  --trace-soft: var(--secondary);
  --trace-muted: var(--muted);
  --trace-font: 'X-Agent Inter', -apple-system, 'Segoe UI Variable Text', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei UI', 'Microsoft YaHei', sans-serif;
  --trace-mono: 'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace;
  background: var(--trace-canvas);
  font-family: var(--trace-font);
  padding: clamp(18px, 2.5vw, 40px) clamp(20px, 4vw, 68px) 40px;
}
#worker-transcript:not([hidden]) + #task-detail { display: none; }
#transcript-entries, .transcript-notice { max-width: var(--reading-width); margin-inline: auto; }
.transcript-assignment { min-width: 0; color: var(--trace-ink); }
.transcript-assignment + .transcript-assignment { border-top: 1px solid var(--trace-border); margin-top: 34px; padding-top: 28px; }
.transcript-assignment-head, .transcript-assignment-identity, .transcript-assignment-meta { display: flex; align-items: center; }
.transcript-assignment-head { justify-content: space-between; flex-wrap: wrap; gap: 7px 16px; margin: 0 0 20px; }
.transcript-assignment-identity { min-width: 0; gap: 10px; }
.transcript-assignment-title { margin: 0; font-size: 14px; color: var(--trace-ink); font-weight: 600; letter-spacing: -.015em; overflow-wrap: anywhere; }
.transcript-assignment-meta { font-size: 11px; gap: 9px; flex-wrap: wrap; color: var(--trace-muted); font-variant-numeric: tabular-nums; }
.transcript-agent-mark {
  --provider: #657368;
  display: inline-grid; place-items: center; flex: none;
  width: 31px; height: 31px; border-radius: 9px;
  color: var(--provider); background: color-mix(in srgb, var(--provider) 9%, var(--trace-canvas));
  border: 1px solid color-mix(in srgb, var(--provider) 22%, var(--trace-canvas));
}
.work-page:has(#worker-transcript:not([hidden])) {
  & [data-harness='pi'] { --provider: #794ca5; }
  & [data-harness='dsh'] { --provider: #3367ac; }
  & [data-harness='codex'] { --provider: #27664f; }
  & [data-harness='claude'] { --provider: #ad542c; }
}
.transcript-agent-mark svg { width: 20px; height: 20px; }
.transcript-round-state, .transcript-tool-state { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.transcript-round-state::before, .transcript-tool-state::before {
  content: ''; box-sizing: border-box; display: inline-block; flex: none;
  width: 12px; height: 12px; border: 1.4px solid currentColor; border-radius: 50%;
}
.transcript-round-state[data-state='done'], .transcript-tool[data-state='done'] .transcript-tool-state { color: #386a4e; }
.transcript-round-state[data-state='done']::before, .transcript-tool[data-state='done'] .transcript-tool-state::before {
  content: '✓'; text-align: center; font: 650 8px/10px var(--trace-font);
}
.transcript-round-state[data-state='active'], .transcript-tool[data-state='active'] .transcript-tool-state { color: #246b55; }
.transcript-round-state[data-state='active']::before, .transcript-tool[data-state='active'] .transcript-tool-state::before { border-color: #b8d3c5; border-top-color: #276b4c; }
.transcript-round-state[data-state='error'], .transcript-tool[data-state='error'] .transcript-tool-state { color: #a13b29; }
.transcript-round-state[data-state='error']::before, .transcript-tool[data-state='error'] .transcript-tool-state::before {
  content: '!'; text-align: center; font: 700 9px/10px var(--trace-font); border-radius: 3px;
}
.transcript-round-state[data-state='waiting'] { color: #865913; }
.transcript-round-state[data-state='waiting']::before { width: 8px; height: 9px; border: 0; border-inline: 2px solid currentColor; border-radius: 0; }
.transcript-round-state[data-state='stopped']::before { width: 9px; height: 9px; border-radius: 2px; }
.transcript-activity { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; min-width: 0; }
.transcript-message { min-width: 0; }
.transcript-heading { display: flex; gap: 9px; align-items: baseline; margin: 0 0 5px; color: var(--trace-muted); font-size: 11px; }
.transcript-heading strong { font-weight: 535; }
.transcript-message time, .transcript-tool time, .transcript-event time { white-space: nowrap; color: var(--trace-muted); font-size: 10.5px; font-variant-numeric: tabular-nums; }
.transcript-body { color: var(--trace-ink); font-size: 16px; line-height: 1.83; white-space: pre-wrap; overflow-wrap: anywhere; }
.worker-input { justify-self: end; width: fit-content; max-width: 82%; }
.worker-input .transcript-heading { justify-content: flex-end; padding-inline: 3px; }
.worker-input .transcript-body { padding: 12px 18px; border-radius: 17px 17px 5px 17px; background: var(--accent-soft); color: var(--trace-ink); font-size: 15px; }
.transcript-message[data-phase='commentary'] .transcript-body { color: var(--trace-soft); font-size: 14px; }
.transcript-message[data-phase='final_answer'] .transcript-heading strong { color: #376951; }
.transcript-body .markdown { font-size: inherit; line-height: inherit; white-space: normal; color: inherit; }
.transcript-body .markdown > :first-child { margin-top: 0; }
.transcript-body .markdown > :last-child { margin-bottom: 0; }
.transcript-body .markdown :is(h1, h2, h3) { line-height: 1.45; color: var(--trace-ink); font-weight: 640; }
.transcript-body .markdown strong { color: var(--trace-ink); font-weight: 615; }
.transcript-body .markdown li::marker { color: #66796a; }
.transcript-body .markdown code, .transcript-tool-preview, .transcript-tool-native, .transcript-tool-body pre { font-family: var(--trace-mono); }
.transcript-body .markdown code { color: var(--accent); background: var(--accent-soft); font-size: .84em; border-radius: 4px; padding: 2px 5px; }
.transcript-body .markdown pre { position: relative; border: 1px solid var(--trace-border); background: var(--surface); border-radius: 9px; line-height: 1.6; }
.transcript-body .markdown pre code { padding: 0; background: none; color: #2e3931; }
.transcript-body .markdown pre[data-language]::before { content: attr(data-language); display: block; margin-bottom: 8px; color: var(--trace-muted); font: 11px/1.4 var(--trace-mono); }
.transcript-body .markdown-table { margin: 14px 0; font-size: .93em; }
.transcript-body .markdown-table th { font-weight: 600; }
.transcript-body .markdown-table :is(th, td) { padding-inline: 1em; }
.transcript-body .markdown-table :is(th, td):first-child { padding-left: 0; }
.transcript-copy { display: inline-flex; align-items: center; justify-content: center; gap: 5px; min-width: 30px; min-height: 28px; padding: 3px 6px; margin-left: auto; color: var(--trace-muted); border-radius: 5px; font-size: 11px; }
.transcript-copy svg { width: 14px; height: 14px; }
@media (hover:hover) { .transcript-copy { opacity: 0; } .transcript-message:hover .transcript-copy, .transcript-copy:focus-visible, .transcript-copy:active { opacity: 1; } }
.transcript-work-log, .transcript-work-items, .transcript-tool, .transcript-tool-group { min-width: 0; }
#worker-transcript summary { list-style: none; cursor: pointer; }
#worker-transcript summary::-webkit-details-marker { display: none; }
.transcript-work-summary { display: flex; align-items: center; gap: 8px; min-height: 36px; width: 100%; font-size: 13px; color: var(--trace-soft); }
.transcript-work-summary::after { content: ''; height: 1px; background: var(--trace-border); flex: 1; margin-inline-start: 5px; }
.transcript-work-summary:hover { color: var(--trace-ink); }
.transcript-work-facts { color: var(--trace-muted); font-size: 11px; }
.transcript-work-facts:empty { display: none; }
.transcript-work-log[data-attention='error'] .transcript-work-label { color: #a13b29; }
.transcript-work-log[data-attention='waiting'] .transcript-work-label { color: #865913; }
.transcript-work-summary > svg, .transcript-tool-group > summary > svg, .transcript-tool summary > svg { width: 13px; height: 13px; color: var(--trace-muted); }
.transcript-work-log[open] > summary > svg, .transcript-tool-group[open] > summary > svg, .transcript-tool[open] > summary > svg { transform: rotate(90deg); }
.transcript-work-items { margin: 4px 0 8px 3px; padding-left: 16px; border-left: 1px solid var(--trace-border); display: grid; gap: 9px; }
.transcript-tool-items { display: grid; gap: 2px; }
.transcript-tool-group > summary, .transcript-tool summary { display: flex; align-items: center; gap: 8px; min-height: 36px; padding: 4px 7px; border-radius: 5px; }
.transcript-tool-group > summary:hover, .transcript-tool summary:hover { background: var(--trace-hover); }
.transcript-tool-group > summary strong, .transcript-tool summary strong { font-size: 12px; font-weight: 560; color: var(--trace-soft); }
.transcript-tool-counts { margin-left: auto; color: var(--trace-muted); font-size: 11px; }
.transcript-tool-counts.has-errors, .transcript-event.activity-error { color: #a13b29; }
.transcript-tool-preview { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 11px; color: var(--trace-muted); }
.transcript-tool-state { font-size: 11px; color: var(--trace-muted); }
.transcript-tool-native { display: block; color: var(--trace-muted); padding: 0 10px 4px 28px; font-size: 11px; overflow-wrap: anywhere; }
.transcript-tool-body { padding: 5px 8px 6px 20px; color: var(--trace-muted); font-size: 11px; }
.transcript-tool-body pre { color: var(--trace-soft); border: 1px solid var(--trace-border); background: var(--surface); border-radius: 6px; padding: 8px 11px; margin: 4px 0; max-height: 17rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-size: 12px; line-height: 1.65; }
.transcript-event { display: flex; gap: 8px; align-items: baseline; margin: 0; font-size: 11px; color: var(--trace-muted); overflow-wrap: anywhere; }
.transcript-notice { color: var(--trace-muted); font-size: 13px; }
.transcript-notice:empty { display: none; }
@keyframes transcript-spin { to { transform: rotate(360deg); } }
@keyframes transcript-beacon { 50% { box-shadow: 0 0 0 3px color-mix(in srgb, var(--provider) 13%, transparent); } }
@keyframes transcript-unfold { from { opacity: .4; transform: translateY(-3px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: no-preference) and (forced-colors: none) {
  .transcript-agent-mark[data-state='active'] { animation: transcript-beacon 2.2s ease-in-out infinite; }
  .transcript-round-state[data-state='active']::before, .transcript-tool[data-state='active'] .transcript-tool-state::before { animation: transcript-spin 1.1s linear infinite; }
  #worker-transcript summary > svg, .transcript-copy { transition: transform .18s ease-out, opacity .18s ease-out; }
  .transcript-work-log[open] > .transcript-work-items { animation: transcript-unfold .18s ease-out; }
}
@media (max-width:680px) {
  #worker-transcript { padding: 17px 16px 25px; }
  .transcript-assignment-head { margin-bottom: 13px; gap: 6px 10px; }
  .transcript-assignment-meta { gap: 5px 7px; font-size: 10.5px; }
  .transcript-assignment-identity { gap: 7px; }
  .transcript-agent-mark { width: 27px; height: 27px; }
  .transcript-activity { gap: 12px; }
  .worker-input { max-width: 91%; }
  .worker-input .transcript-body { font-size: 14px; padding: 10px 13px; }
  .transcript-body { font-size: 15px; }
  .transcript-tool summary time { display: none; }
  .transcript-work-summary, .transcript-tool summary, .transcript-tool-group > summary { min-height: 44px; }
  .transcript-work-items { padding-left: 10px; }
  .transcript-copy { min-height: 36px; }
}
`;
