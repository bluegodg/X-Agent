import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type { RuntimeApi } from '../../src/runtime/api-contract.js';
import { runRuntimeCli } from '../../src/runtime/cli.js';
import { clientCore } from '../../src/runtime/web/client-core.js';
import { clientWork } from '../../src/runtime/web/client-work.js';

const token = 'harness-entry-owner-token';
const servers: ReturnType<typeof createRuntimeHttp>[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});
const caps = {
  persistentSession: true,
  liveInput: true,
  structuredIssues: true,
  memoryRequest: true,
  learningProposal: false,
  cooperativeStop: true,
  detachable: true,
  backgroundWork: true,
  subagents: true,
};
function httpFixture() {
  const calls = {
    createTask: vi.fn((input) => input),
    decide: vi.fn(async (_id, input) => input),
    registerNode: vi.fn((input) => input),
    nodeHeartbeat: vi.fn((_id, input) => input),
    authenticateNode: (id: string, value: string) => id === 'edge' && value === 'harness-entry-node-token',
  };
  const api = { owner: { id: 'owner', kind: 'owner', verified: true }, ...calls } as unknown as RuntimeApi;
  const server = createRuntimeHttp(api, token);
  servers.push(server);
  return { server, calls };
}
it('transports explicit DSH and its named configuration to the application without accepting runtime config or unimplemented Harnesses', async () => {
  const { server, calls } = httpFixture();
  const payload = {
    sourceId: 'explicit-dsh',
    text: 'Write a report',
    harness: 'dsh',
    agentProfileId: 'research',
    nodeId: 'edge',
  };
  expect(
    (
      await server.inject({
        method: 'POST',
        url: '/v1/tasks',
        headers: { authorization: `Bearer ${token}` },
        payload,
      })
    ).statusCode,
  ).toBe(200);
  expect(calls.createTask).toHaveBeenCalledWith(payload);
  for (const invalid of [
    { ...payload, harness: 'unknown-agent' },
    { ...payload, apiKey: 'must-stay-local' },
    { ...payload, nativeConfig: {} },
  ])
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/tasks',
          headers: { authorization: `Bearer ${token}` },
          payload: invalid,
        })
      ).statusCode,
    ).toBe(400);
  expect(calls.createTask).toHaveBeenCalledTimes(1);
  const grant = {
    approved: true,
    scope: { nativeAgent: { harness: 'dsh', profileId: 'research', revision: '2', trust: 'trusted-native' } },
  };
  expect(
    (
      await server.inject({
        method: 'POST',
        url: '/v1/decisions/approval',
        headers: { authorization: `Bearer ${token}` },
        payload: grant,
      })
    ).statusCode,
  ).toBe(200);
  expect(calls.decide).toHaveBeenCalledWith('approval', grant);
});

it('validates public per-Harness metadata while preserving false and rejecting private paths or string capabilities', async () => {
  const { server, calls } = httpFixture();
  const metadata = {
    agentProfiles: [
      { harness: 'pi', id: 'default', revision: '1' },
      { harness: 'dsh', id: 'default', revision: '2' },
    ],
    harnessCapabilities: { dsh: caps },
  };
  const payload = {
    id: 'edge',
    token: 'harness-entry-node-token',
    roles: ['harness'],
    resources: ['artifacts'],
    harnesses: ['pi', 'dsh'],
    ...metadata,
  };
  expect(
    (
      await server.inject({
        method: 'POST',
        url: '/v1/nodes',
        headers: { authorization: `Bearer ${token}` },
        payload,
      })
    ).statusCode,
  ).toBe(200);
  expect(calls.registerNode).toHaveBeenCalledWith(payload);
  const headers = { authorization: 'Bearer harness-entry-node-token' };
  expect(
    (
      await server.inject({
        method: 'POST',
        url: '/v1/nodes/edge/heartbeat',
        headers,
        payload: { bootId: 'b', ...metadata },
      })
    ).statusCode,
  ).toBe(200);
  expect(calls.nodeHeartbeat).toHaveBeenCalledWith('edge', { bootId: 'b', ...metadata });
  for (const invalid of [
    { ...metadata, harnessCapabilities: { dsh: { ...caps, backgroundWork: 'true' } } },
    { ...metadata, agentProfiles: [{ harness: 'dsh', id: 'default', revision: '2', dshHome: 'private' }] },
    { ...metadata, harnessCapabilities: { dsh: { ...caps, apiKey: true } } },
  ])
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/nodes/edge/heartbeat',
          headers,
          payload: { bootId: 'b', ...invalid },
        })
      ).statusCode,
    ).toBe(400);
});

it('provides a thin owner CLI for explicitly selecting DSH, profile and execution node', async () => {
  const http = vi.fn(async (_url, _init) => Response.json({ id: 'task' }));
  const write = vi.fn();
  await runRuntimeCli(['task-create', 'Prepare a report', 'dsh', 'research', 'edge'], {
    env: { X_AGENT_TOKEN: token },
    http: http as typeof fetch,
    write,
  });
  expect(new URL(String(http.mock.calls[0][0])).pathname).toBe('/v1/tasks');
  expect(JSON.parse(String(http.mock.calls[0][1]?.body))).toMatchObject({
    text: 'Prepare a report',
    harness: 'dsh',
    agentProfileId: 'research',
    nodeId: 'edge',
  });
  expect(http.mock.calls[0][1]?.headers).toMatchObject({ authorization: `Bearer ${token}` });
  await expect(
    runRuntimeCli(['task-create', 'Goal', 'unknown-agent'], {
      env: { X_AGENT_TOKEN: token },
      http: http as typeof fetch,
    }),
  ).rejects.toThrow('pi、dsh、codex、claude');
  expect(http).toHaveBeenCalledTimes(1);
});

function uiFixture(nodes: unknown[]) {
  class Node {
    value = '';
    textContent = '';
    hidden = false;
    disabled = false;
    dataset: Record<string, string> = {};
    children: Node[] = [];
    constructor(readonly tag: string) {}
    append(...nodes: Node[]) {
      this.children.push(...nodes);
    }
    replaceChildren(...nodes: Node[]) {
      this.children = nodes;
    }
  }
  const fields = Object.fromEntries(
    ['worker-selection', 'worker-harness', 'worker-profile', 'worker-node', 'worker-availability'].map(
      (id) => ['#' + id, new Node(id)],
    ),
  );
  const context: Record<string, any> = {
    document: { createElement: (tag: string) => new Node(tag), querySelector: (id: string) => fields[id] },
    setTimeout,
    clearTimeout,
    crypto: { randomUUID },
    console,
  };
  runInNewContext(clientCore + clientWork, context);
  runInNewContext(
    'state = ' + JSON.stringify({ defaultHarness: 'pi', defaultAgentProfileId: 'default', nodes }),
    context,
  );
  return {
    fields,
    context,
    setState: (value: unknown) => runInNewContext('state = ' + JSON.stringify(value), context),
  };
}
it('disables undeployed DSH, keeps the normal Router entry, and never silently falls back when an explicit target is unavailable', () => {
  const f = uiFixture([{ id: 'host', online: true, roles: ['harness'], harnesses: ['pi'] }]);
  const threadId = f.context.ensureConversation();
  f.context.renderHarnessSelection();
  const dshOption = f.fields['#worker-harness'].children.find((option) => option.value === 'dsh');
  expect(dshOption?.disabled).toBe(true);
  expect(dshOption?.textContent).toContain('尚未配置执行端');
  expect(f.context.newTaskSubmission('Goal', 'source')).toEqual({
    path: '/v1/messages',
    body: { sourceId: 'source', text: 'Goal', threadId },
  });
  f.fields['#worker-harness'].value = 'dsh';
  expect(() => f.context.newTaskSubmission('Goal', 'source')).toThrow('当前不可用');
});

it('submits actual advertised DSH/profile/node selection and renders untrusted descriptor names as text', () => {
  const profileId = '<img src=x onerror=globalThis.pwned=true>';
  const node = {
    id: 'edge',
    online: true,
    roles: ['harness'],
    harnesses: ['dsh'],
    agentProfiles: [{ harness: 'dsh', id: profileId, revision: '2' }],
    harnessCapabilities: { dsh: caps },
  };
  const f = uiFixture([node]);
  const threadId = f.context.ensureConversation();
  f.fields['#worker-harness'].value = 'dsh';
  f.context.renderHarnessSelection();
  expect(f.fields['#worker-profile'].children.some((option) => option.textContent.includes(profileId))).toBe(
    true,
  );
  expect(f.fields['#worker-profile'].children.every((option) => option.tag === 'option')).toBe(true);
  expect(f.context.pwned).toBeUndefined();
  f.fields['#worker-profile'].value = profileId;
  f.fields['#worker-node'].value = 'edge';
  expect(f.context.newTaskSubmission('Goal', 'source')).toEqual({
    path: '/v1/tasks',
    body: {
      sourceId: 'source',
      text: 'Goal',
      threadId,
      harness: 'dsh',
      agentProfileId: profileId,
      nodeId: 'edge',
    },
  });
  // Existing task input never switches that task's Harness using the new-task picker.
  expect(f.context.newTaskSubmission('More data', 'next', 'task')).toEqual({
    path: '/v1/messages',
    body: { sourceId: 'next', text: 'More data', threadId, taskId: 'task', followup: true },
  });
  f.setState({ nodes: [{ ...node, online: false }] });
  f.context.renderHarnessSelection();
  expect(f.context.newTaskSubmission('Goal', 'source')).toMatchObject({
    path: '/v1/tasks',
    body: { harness: 'dsh', nodeId: 'edge' },
  });
  expect(f.fields['#worker-node'].children.find((option) => option.value === 'edge')?.textContent).toContain(
    '离线，等待上线',
  );
  f.setState({ nodes: [{ ...node, online: false, harnessCapabilities: {} }] });
  f.context.renderHarnessSelection();
  expect(() => f.context.newTaskSubmission('Goal', 'source')).toThrow('当前不可用');
  expect(f.fields['#worker-harness'].value).toBe('dsh');
});

it('offers configured offline execution for queued work, ranks online nodes first, and keeps Profile namespaces separate', () => {
  const dsh = {
    roles: ['harness'],
    harnesses: ['dsh'],
    agentProfiles: [{ harness: 'dsh', id: 'default', revision: '2' }],
    harnessCapabilities: { dsh: caps },
  };
  const f = uiFixture([
    { ...dsh, id: 'offline', online: false },
    { ...dsh, id: 'online', online: true },
    { ...dsh, id: 'legacy-profile', online: true, agentProfiles: [{ id: 'default', revision: '2' }] },
    {
      ...dsh,
      id: 'dsh-only-capabilities',
      online: true,
      harnesses: ['pi', 'dsh'],
      agentProfiles: [{ harness: 'pi', id: 'default', revision: '1' }],
    },
  ]);
  expect(Array.from(f.context.selectableWorkerNodes('dsh'), (node: any) => node.id)).toEqual([
    'online',
    'offline',
  ]);
  expect(Array.from(f.context.selectableWorkerNodes('pi'), (node: any) => node.id)).toEqual([]);
  f.fields['#worker-harness'].value = 'dsh';
  f.context.renderHarnessSelection();
  expect(f.fields['#worker-harness'].children.find((option) => option.value === 'dsh')?.disabled).toBe(false);
  f.fields['#worker-profile'].value = 'default';
  f.fields['#worker-node'].value = 'offline';
  expect(f.context.newTaskSubmission('Queue for my computer', 'queued')).toMatchObject({
    path: '/v1/tasks',
    body: { harness: 'dsh', agentProfileId: 'default', nodeId: 'offline' },
  });
  expect(f.fields['#worker-availability'].textContent).toContain('等待它上线');
});
