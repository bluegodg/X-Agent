import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { clientCore } from '../../src/runtime/web/client-core.js';
import { clientPages } from '../../src/runtime/web/client-pages.js';
import { dashboardHtml } from '../../src/runtime/web/html.js';

class Node {
  textContent = '';
  className = '';
  dataset: Record<string, string> = {};
  children: Node[] = [];
  disabled = false;
  listeners = new Map<string, () => unknown>();
  constructor(readonly tag: string) {}
  append(...children: Node[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Node[]) {
    this.children = children;
  }
  setAttribute() {}
  addEventListener(name: string, handler: () => unknown) {
    this.listeners.set(name, handler);
  }
}
const text = (node: Node): string => [node.textContent, ...node.children.map(text)].join('\n');
const descendants = (node: Node): Node[] => [node, ...node.children.flatMap(descendants)];
function fixture(state: unknown) {
  const nodes = new Map<string, Node>();
  const node = (selector: string) => {
    if (!nodes.has(selector)) nodes.set(selector, new Node(selector));
    return nodes.get(selector)!;
  };
  const fetch = vi.fn(async () => ({ ok: true, json: async () => ({ state: 'pending' }) }));
  const context: Record<string, any> = {
    document: { body: new Node('body'), createElement: (tag: string) => new Node(tag), querySelector: node },
    fetch,
    setTimeout,
    clearTimeout,
  };
  runInNewContext(clientCore + clientPages, context);
  runInNewContext('state=' + JSON.stringify(state), context);
  context.refresh = vi.fn(async () => {});
  context.notify = vi.fn();
  context.setBusyControls = vi.fn();
  return { context, node, fetch, execute: (code: string) => runInNewContext(code, context) };
}

describe('coordinator workbench visibility', () => {
  it('adds an inline status and detailed record panel without replacing existing work controls', () => {
    expect(dashboardHtml).toContain('id="coordinator-status"');
    expect(dashboardHtml).toContain('id="coordinator-details"');
    expect(dashboardHtml).toContain('id="message-form"');
    expect(dashboardHtml).toContain('id="task-detail"');
  });

  it('shows main generation, pending events, summaries and actual action outcomes without exposing native paths', () => {
    const hostile = '<img src=x onerror=globalThis.pwned=true>';
    const f = fixture({
      tasks: [{ id: 'task-a', goal: 'Finish the report' }],
      coordinator: {
        enabled: true,
        sessions: [
          {
            scopeKey: 'owner-main',
            state: 'thinking',
            generation: 9,
            nativeRef: 'C:/private/coordinator.jsonl',
          },
          { scopeKey: 'peer-private', state: 'idle', generation: 1, nativeRef: 'C:/private/peer.jsonl' },
        ],
        turns: [{ id: 'turn', text: 'RAW_INTERNAL_MODEL_OUTPUT', nativeRef: 'C:/private/turn.jsonl' }],
        events: [
          { state: 'pending' },
          { state: 'pending' },
          { state: 'running' },
          { state: 'completed', taskId: 'task-a', summary: hostile, completedAt: '2026-11-13T12:00:00Z' },
          {
            state: 'failed',
            error: 'Native file C:/private/missing.jsonl',
            createdAt: '2026-11-13T11:00:00Z',
          },
        ],
        actions: [
          {
            kind: 'add_input',
            taskId: 'task-a',
            status: 'applied',
            reason: 'Continue with the received evidence',
          },
          {
            kind: 'schedule_followup',
            taskId: 'task-a',
            status: 'rejected',
            reason: 'Existing authorization does not permit this follow-up',
          },
        ],
      },
    });
    f.context.renderCoordinator();
    expect(text(f.node('#coordinator-status'))).toContain('正在协调 · 第 9 代 · 2 项待协调 · 1 项正在处理');
    const rendered = text(f.node('#coordinator-details'));
    expect(rendered).toContain('1 个已记录回合 · 1 个隔离协作会话');
    expect(rendered).toContain('Finish the report');
    expect(rendered).toContain(hostile);
    expect(rendered).toContain('补充工作输入 · 已应用');
    expect(rendered).toContain('安排跟进 · 未应用');
    expect(rendered).toContain('Existing authorization does not permit this follow-up');
    expect(rendered).not.toContain('C:/private');
    expect(rendered).not.toContain('RAW_INTERNAL_MODEL_OUTPUT');
    expect(f.context.pwned).toBeUndefined();
  });

  it('requests an owner-authorized global or current-task review with the exact public API payload', async () => {
    const f = fixture({ coordinator: { enabled: true, sessions: [], events: [], actions: [], turns: [] } });
    f.execute('currentTask="selected-task"');
    f.context.renderCoordinator();
    const controls = descendants(f.node('#coordinator-details'));
    const global = controls.find((node) => node.dataset.action === 'coordinator-review')!;
    const current = controls.find((node) => node.dataset.action === 'coordinator-task-review')!;
    await global.listeners.get('click')!();
    await current.listeners.get('click')!();
    expect(f.fetch).toHaveBeenCalledTimes(2);
    expect(f.fetch.mock.calls[0]).toEqual([
      '/v1/coordinator/review',
      {
        method: 'POST',
        mode: 'same-origin',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      },
    ]);
    expect(f.fetch.mock.calls[1]).toEqual([
      '/v1/coordinator/review',
      {
        method: 'POST',
        mode: 'same-origin',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: '{"taskId":"selected-task"}',
      },
    ]);
  });

  it('renders empty and disabled coordination states without inventing a live session', () => {
    const f = fixture({ coordinator: { enabled: false, sessions: [], events: [], turns: [], actions: [] } });
    f.context.renderCoordinator();
    expect(text(f.node('#coordinator-status'))).toContain('中控未启用');
    expect(text(f.node('#coordinator-details'))).toContain('0 个已记录回合');
    expect(text(f.node('#coordinator-details'))).toContain('当前没有新增协调动作');
    expect(
      descendants(f.node('#coordinator-details')).find((node) => node.dataset.action === 'coordinator-review')
        ?.disabled,
    ).toBe(true);
  });
});
