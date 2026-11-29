import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { clientCore } from '../../src/runtime/web/client-core.js';
import { clientWork } from '../../src/runtime/web/client-work.js';
import { clientPages } from '../../src/runtime/web/client-pages.js';

class Node {
  textContent = '';
  className = '';
  dataset: Record<string, string> = {};
  children: Node[] = [];
  hidden = false;
  open = false;
  scrollTop = 0;
  classList = { add() {}, remove() {}, toggle() {} };
  constructor(readonly tag: string) {}
  append(...children: Node[]) {
    this.children.push(...children);
  }
  replaceChildren(...children: Node[]) {
    this.children = children;
  }
  findDetails(): Node[] {
    return this.children.flatMap(child => [
      ...(child.tag === 'details' ? [child] : []),
      ...child.findDetails(),
    ]);
  }
  querySelectorAll(selector: string): Node[] {
    if (selector !== 'details[data-section][open]') throw new Error('Unexpected selector ' + selector);
    return this.findDetails().filter(node => node.dataset.section && node.open);
  }
  setAttribute() {}
  addEventListener() {}
}
const text = (node: Node): string => [node.textContent, ...node.children.map(text)].join('\n');
function fixture(state: unknown) {
  const nodes = new Map<string, Node>();
  const node = (selector: string) => {
    if (!nodes.has(selector)) nodes.set(selector, new Node(selector));
    return nodes.get(selector)!;
  };
  const context: Record<string, any> = {
    document: {
      createElement: (tag: string) => new Node(tag),
      createElementNS: (_namespace: string, tag: string) => new Node(tag),
      querySelector: node,
    },
    setTimeout,
    clearTimeout,
  };
  runInNewContext(clientCore + clientWork + clientPages, context);
  runInNewContext('state=' + JSON.stringify(state), context);
  context.markdown = (value: string) => Object.assign(new Node('p'), { textContent: value });
  return { context, node, execute: (code: string) => runInNewContext(code, context) };
}

describe('information ownership and handback presentation', () => {
  it('uses the saved title, or an explicit topic in the request, and keeps input receipts folded across updates', () => {
    const f = fixture({ tasks: [], information: [], routingEvents: [] });
    const goal = '云帆朗读会：实测静默阅读时间，完成后告诉我。';
    expect(f.context.taskCaption({ title: '已命名的任务', goal })).toBe('已命名的任务');
    expect(f.context.taskCaption({ goal })).toBe('云帆朗读会');
    expect(f.context.taskCaption({ goal: '看看 https://example.com' })).toBe('看看 https://example.com');
    const data = { task: { id: 'meeting', goal, status: 'running' }, assignments: [],
      inputs: [{ id: 'first', text: goal, deliveryIntent: { timing: 'followup', wake: true } }] };
    f.context.renderTask(data);
    const root = f.node('#task-detail');
    const receipt = () => root.findDetails().find(node => node.dataset.section === 'delivery-first')!;
    expect(receipt().open).toBe(false);
    receipt().open = true;
    f.context.renderTask({ ...data, task: { ...data.task, status: 'completed' } });
    expect(receipt().open).toBe(true);
    expect(text(receipt())).toContain('中控投递');
  });
  it('shows transfer reasons, reference labels and actual context reads without making IDs the product title', () => {
    const hostile = '<img src=x onerror=globalThis.pwned=true>';
    const f = fixture({
      tasks: [{ id: 'opaque-task-id', goal: 'Prepare the finance report' }],
      information: [{ id: 'info' }],
      routingEvents: [
        {
          id: 'event',
          informationId: 'info',
          taskId: 'opaque-task-id',
          kind: 'handback',
          reason: hostile,
          at: '2026-11-13T08:00:00Z',
          details: {
            remainderText: 'Find the accountant',
            taskHistoryReads: [{ operation: 'query', query: 'finance', taskIds: ['opaque-task-id'] }],
          },
        },
        { id: 'reference-event', informationId: 'info', kind: 'reference', reason: 'Earlier context only' },
      ],
    });
    const root = new Node('div');
    f.context.renderRoutingHistory(root, ['info']);
    const rendered = text(root);
    expect(rendered).toContain('信息归属与转交记录');
    expect(rendered).toContain('已交回中控');
    expect(rendered).toContain('仅供参考');
    expect(rendered).toContain('Find the accountant');
    expect(rendered).toContain('Prepare the finance report');
    expect(rendered).not.toContain('opaque-task-id');
    expect(rendered).toContain(hostile);
    expect(f.context.pwned).toBeUndefined();
    expect(root.children[0]?.tag).toBe('details');
  });

  it('renders returned and reference inputs and marks a transferred task without a completed delivery', () => {
    const f = fixture({
      identity: { ownerId: 'owner' },
      information: [],
      tasks: [],
      routing: [],
      routingEvents: [],
    });
    f.context.renderTask({
      task: { id: 'task', goal: 'Original work', status: 'transferred', criteria: [] },
      inputs: [
        {
          id: 'input',
          actorId: 'owner',
          informationId: 'info',
          text: 'New request',
          role: 'reference',
          disposition: 'returned',
          handback: { reason: 'This belongs elsewhere', partial: true, remainderText: 'Remaining request' },
        },
      ],
      assignments: [],
    });
    const rendered = text(f.node('#task-detail'));
    expect(rendered).toContain('仅供参考');
    expect(rendered).toContain('已交回中控');
    expect(rendered).toContain('This belongs elsewhere');
    expect(rendered).toContain('Remaining request');
    expect(rendered).toContain('后续请求已交回中控重新安排');
    const badge = f.context.badge('transferred');
    expect(badge.textContent).toBe('已移交');
    expect(badge.dataset.status).toBe('transferred');
  });

  it('does not count transferred tasks as active work or completed delivery', () => {
    const f = fixture({ tasks: [{ status: 'completed' }, { status: 'transferred' }, { status: 'running' }] });
    for (const name of ['renderHarnessSelection', 'renderHeader', 'taskList', 'renderInbox'])
      f.context[name] = () => {};
    f.context.renderChrome();
    expect(text(f.node('#stats'))).toContain('1 项进行中');
    expect(text(f.node('#stats'))).toContain('1 项已完成');
    expect(f.context.informationFeedback({ id: 'info', taskId: 'task' })).toBe('该消息已安排给 Worker。');
  });

  it('keeps a transferred conversation open while showing its actual successor and source-bound reply', () => {
    const old = { id: 'old-task', goal: 'Original report', status: 'transferred', criteria: [] };
    const next = { id: 'next-task', goal: 'Finance follow-up', status: 'completed' };
    const f = fixture({
      identity: { ownerId: 'owner' },
      tasks: [old, next],
      information: [{ id: 'original-info', threadId: 'conversation' }],
      routing: [
        {
          id: 'old-route',
          informationId: 'original-info',
          taskId: old.id,
          role: 'work',
          state: 'returned',
          revision: 1,
        },
        {
          id: 'next-route',
          informationId: 'original-info',
          taskId: next.id,
          role: 'work',
          state: 'handled',
          revision: 2,
        },
      ],
      notifications: [
        {
          taskId: next.id,
          sourceInformationId: 'original-info',
          recipientId: 'owner',
          text: 'The finance follow-up is ready.',
        },
        {
          taskId: next.id,
          sourceInformationId: 'different-conversation',
          recipientId: 'owner',
          text: 'Do not show this unrelated reply.',
        },
      ],
    });
    f.execute('currentTask="old-task"');
    f.context.renderTask({
      task: old,
      inputs: [
        {
          id: 'input',
          informationId: 'original-info',
          actorId: 'owner',
          text: 'Please handle this',
          disposition: 'returned',
        },
      ],
      assignments: [],
    });
    const rendered = text(f.node('#task-detail'));
    expect(rendered).toContain('已转交至：Finance follow-up');
    expect(rendered).toContain('查看承接任务与回复');
    expect(rendered).toContain('The finance follow-up is ready.');
    expect(rendered).not.toContain('Do not show this unrelated reply.');
    expect(f.execute('currentTask')).toBe('old-task');
  });

  it('follows partial-handback child information without merging unrelated tasks sharing a Thread', () => {
    const old = { id: 'old', goal: 'Original work', status: 'completed', criteria: [] };
    const f = fixture({
      identity: { ownerId: 'owner' },
      tasks: [
        old,
        { id: 'next', goal: 'Remaining work', status: 'running' },
        { id: 'unrelated', goal: 'Different work in the same conversation', status: 'completed' },
      ],
      information: [
        { id: 'original', threadId: 'same-thread' },
        { id: 'remainder', parentInformationId: 'original', parentTaskId: 'old', threadId: 'same-thread' },
      ],
      routing: [
        {
          id: 'partial',
          informationId: 'original',
          taskId: 'old',
          role: 'work',
          state: 'handled',
          revision: 1,
        },
        {
          id: 'remaining',
          informationId: 'remainder',
          taskId: 'next',
          role: 'work',
          state: 'active',
          revision: 1,
        },
        {
          id: 'unrelated',
          informationId: 'other',
          taskId: 'unrelated',
          role: 'work',
          state: 'handled',
          revision: 1,
        },
      ],
    });
    const targets = f.context.transferredWork({
      task: old,
      inputs: [
        {
          informationId: 'original',
          disposition: 'handled',
          handback: { partial: true, reason: 'A separable remainder', remainderText: 'Remaining work' },
        },
      ],
    });
    expect(Array.from(targets, (target: any) => target.task.id)).toEqual(['next']);
  });
});
