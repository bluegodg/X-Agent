import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { runRuntimeCli } from '../../src/runtime/cli.js';
import { clientCore } from '../../src/runtime/web/client-core.js';
import { clientWork } from '../../src/runtime/web/client-work.js';

const token = 'isolated-work-entry-owner-token';
describe('managed work thin owner entries', () => {
  it.each([
    ['work-stop', [], { action: 'stop' }],
    ['work-input', ['补充实际来源'], { action: 'input', input: { text: '补充实际来源' } }],
    ['work-handoff', ['主人已接管检查'], { action: 'handoff', summary: '主人已接管检查' }],
    ['work-reattach', [], { action: 'reattach' }],
    [
      'work-reconcile',
      ['not_executed', '检查进程和目录后确认未执行'],
      { action: 'reconcile', disposition: 'not_executed', summary: '检查进程和目录后确认未执行' },
    ],
  ])('routes %s to the original assignment with owner authentication', async (command, extra, expected) => {
    const calls: Array<{ url: URL; init?: RequestInit }> = [];
    const write = vi.fn();
    await runRuntimeCli([command as string, 'task/a', 'assignment/b', 'child/c', ...(extra as string[])], {
      env: { X_AGENT_TOKEN: token },
      write,
      http: (async (url, init) => {
        calls.push({ url: new URL(String(url)), init });
        return Response.json({ stage: 'accepted', scope: 'remote_assignment' });
      }) as typeof fetch,
    });
    expect(calls[0].url.pathname).toBe(
      '/v1/tasks/task%2Fa/assignments/assignment%2Fb/work/child%2Fc/control',
    );
    expect(calls[0].init?.headers).toMatchObject({ authorization: 'Bearer ' + token });
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject(expected);
    if (command === 'work-input')
      expect(JSON.parse(String(calls[0].init?.body)).input.id).toMatch(/^[a-f0-9-]{36}$/);
    expect(write.mock.calls.flat().join()).not.toContain(token);
  });
  it('does not send a reconciliation without a concrete checked outcome and explanation', async () => {
    const http = vi.fn();
    await expect(
      runRuntimeCli(['work-reconcile', 'task', 'run', 'job', 'maybe', 'guess'], {
        env: { X_AGENT_TOKEN: token },
        http,
      }),
    ).rejects.toThrow('核对');
    await expect(
      runRuntimeCli(['work-reconcile', 'task', 'run', 'job', 'completed'], {
        env: { X_AGENT_TOKEN: token },
        http,
      }),
    ).rejects.toThrow('缺少参数');
    expect(http).not.toHaveBeenCalled();
  });
  it.each(['work', 'input-receipts'])(
    'reads %s from the authenticated task view without inventing state',
    async (command) => {
      const write = vi.fn();
      const view = {
        work: [
          { id: 'old-child', state: 'unknown', assignmentId: 'old-run', resultWake: { stage: 'pending' } },
        ],
        inputReceipts: [{ inputId: 'received', stage: 'read' }],
      };
      await runRuntimeCli([command, 'task'], {
        env: { X_AGENT_TOKEN: token },
        write,
        http: (async () => Response.json(view)) as typeof fetch,
      });
      expect(JSON.parse(write.mock.calls[0][0])).toEqual(command === 'work' ? view.work : view.inputReceipts);
    },
  );
  it('renders untrusted work text as DOM text and sends controls to its original assignment', async () => {
    class Node {
      tag: string;
      textContent = '';
      className = '';
      dataset: Record<string, string> = {};
      children: Node[] = [];
      listeners = new Map<string, () => Promise<void>>();
      constructor(tag: string) {
        this.tag = tag;
      }
      append(...children: Node[]) {
        this.children.push(...children);
      }
      addEventListener(name: string, handler: () => Promise<void>) {
        this.listeners.set(name, handler);
      }
    }
    const context: Record<string, any> = {
      document: { createElement: (tag: string) => new Node(tag) },
      crypto: { randomUUID },
      setTimeout,
      clearTimeout,
      console,
    };
    runInNewContext(clientCore + clientWork, context);
    const calls: Array<{ path: string; body: any }> = [];
    context.confirmAction = async () => true;
    context.askDialog = async () => ({ summary: '检查旧节点后确认结果', text: '给子Agent补充的信息' });
    context.action = async (fn: () => Promise<void>) => fn();
    context.notify = () => {};
    context.api = async (path: string, body: any) => {
      calls.push({ path, body });
      return { stage: 'accepted' };
    };
    const root = new Node('div');
    const hostile = '<img src=x onerror=globalThis.pwned=true>';
    context.renderManagedWork(
      root,
      {
        task: { id: 'task' },
        work: [
          {
            id: 'old-child',
            assignmentId: 'original-assignment',
            epoch: 1,
            kind: 'subagent',
            state: 'active',
            label: hostile,
            attachment: 'attached',
            resultWake: { stage: 'queued' },
          },
        ],
        inputReceipts: [
          { inputId: hostile, assignmentId: 'original-assignment', stage: 'queued' },
          { inputId: 'next', assignmentId: 'original-assignment', stage: 'read' },
          { inputId: 'last', assignmentId: 'original-assignment', stage: 'covered' },
        ],
      },
      { id: 'task' },
    );
    const all = (node: Node): Node[] => [node, ...node.children.flatMap(all)];
    const nodes = all(root),
      text = nodes.map((node) => node.textContent).join('\n');
    expect(text).toContain(hostile);
    expect(nodes.some((node) => node.tag === 'img')).toBe(false);
    expect(context.pwned).toBeUndefined();
    expect(text).toContain('已排队');
    expect(text).toContain('已进入原生会话');
    expect(text).toContain('后续模型回合已覆盖');
    expect(text).toContain('所属派工 original-assignment');
    await nodes.find((node) => node.dataset.action === 'work-stop')!.listeners.get('click')!();
    await nodes.find((node) => node.dataset.action === 'work-input')!.listeners.get('click')!();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      path: '/v1/tasks/task/assignments/original-assignment/work/old-child/control',
      body: { action: 'stop' },
    });
    expect(calls[1].body).toMatchObject({ action: 'input', input: { text: '给子Agent补充的信息' } });
  });
});
