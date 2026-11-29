import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RuntimeApi } from '../../src/runtime/api-contract.js';
import { OwnerLogin } from '../../src/runtime/owner-access.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { runRuntimeCli } from '../../src/runtime/cli.js';

const ownerToken = 'owner-secret-token-1234';
const peerToken = 'peer-secret-token-5678';
const nodeToken = 'node-secret-token-9999';
const auth = { authorization: `Bearer ${ownerToken}` };
const servers: ReturnType<typeof createRuntimeHttp>[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});
function setup() {
  const spies = {
    imOwnerAccounts: {
      ownerAccounts: vi.fn(() => ({ bindings: [], contacts: [] })),
      bindOwnerAccount: vi.fn((value: unknown) => value),
      unbindOwnerAccount: vi.fn(() => ({ ok: true })),
      taskContacts: vi.fn(() => [{ provider: 'feishu', accountId: 'cli_test', contactId: 'ou_test', trusted: false }]),
      setTrustedContact: vi.fn(() => ({ ok: true })),
    },
    taskIntakeSettings: vi.fn(() => ({ contact: 'allow', noncontact: 'deny' })),
    setTaskIntakeSettings: vi.fn((value: unknown) => value),
    health: vi.fn(() => ({ status: 'ok' })),
    snapshot: vi.fn(() => ({ tasks: [{ id: 't1', status: 'running' }], memory: { facts: [] }, nodes: [] })),
    receive: vi.fn(async (value: unknown) => value),
    task: vi.fn((id: string) => ({ id })),
    reference: vi.fn((taskId: string, input: unknown) => ({ taskId, input })),
    routing: vi.fn((informationId?: string) => ({ informationId })),
    retryInformation: vi.fn((informationId: string) => ({ informationId })),
    decide: vi.fn(async () => ({})),
    createTask: vi.fn((input: unknown) => input),
    updateRequirements: vi.fn((id: string, input: unknown) => ({ id, input })),
    observe: vi.fn((input: unknown) => input),
    stop: vi.fn(async () => ({})),
    resume: vi.fn(async () => ({})),
    accept: vi.fn(async () => ({})),
    migrate: vi.fn(async () => ({})),
    reconcileNativeEffect: vi.fn(async () => ({ stage: 'confirmed' })),
    delegate: vi.fn(async () => ({})),
    followup: vi.fn(() => ({})),
    learn: vi.fn(async () => ({})),
    recall: vi.fn(async () => []),
    forget: vi.fn(async () => ({})),
    resolveLearning: vi.fn(async () => ({})),
    approveDisclosure: vi.fn(async () => ({})),
    rebuildMemory: vi.fn(async () => ({})),
    registerPeer: vi.fn(() => ({})),
    channel: vi.fn(() => ({})),
    incoming: vi.fn(async (id: string) => ({ peerId: id })),
    authenticatePeer: vi.fn((token: string) => (token === peerToken ? 'peer-A' : undefined)),
    registerNode: vi.fn(() => ({})),
    authenticateNode: vi.fn((id: string, token: string) => id === 'node-A' && token === nodeToken),
    nodeHeartbeat: vi.fn(() => ({})),
    nodePoll: vi.fn(() => []),
    nodeEvents: vi.fn(() => ({})),
    nodeBridge: vi.fn(async () => ({})),
    setPolicy: vi.fn(() => ({})),
    downloadArtifact: vi.fn(async () => ({
      name: 'summary.md',
      mediaType: 'text/markdown',
      content: Buffer.from('# Evidence'),
    })),
  };
  const api = { owner: { id: 'owner', kind: 'owner', verified: true }, ...spies } as unknown as RuntimeApi;
  const server = createRuntimeHttp(api, ownerToken);
  servers.push(server);
  return { server, spies };
}
const peerMessage = {
  id: 'm1',
  senderPeerId: 'peer-A',
  recipientPeerId: 'x1',
  text: 'Please help',
  threadId: 'thread',
  location: { kind: 'direct', id: 'private' },
  targetPeerIds: ['x1'],
  audiencePeerIds: ['peer-A', 'x1'],
  createdAt: '2026-11-11T01:00:00Z',
};

describe('HTTP transport boundary', () => {
  it('exposes task intake defaults and trusted contact changes only to the owner', async () => {
    const { server, spies } = setup();
    const defaultsUrl = '/v1/owner/task-intake';
    const contactsUrl = '/v1/owner/trusted-contacts';
    const contactUrl = contactsUrl + '/feishu/cli_test/ou_test';
    const settings = { contact: 'ask', noncontact: 'deny' };
    for (const headers of [{}, { authorization: 'Bearer ' + peerToken }, { authorization: 'Bearer ' + nodeToken }]) {
      expect((await server.inject({ url: defaultsUrl, headers })).statusCode).toBe(401);
      expect((await server.inject({ method: 'PUT', url: defaultsUrl, headers, payload: settings })).statusCode).toBe(401);
      expect((await server.inject({ url: contactsUrl, headers })).statusCode).toBe(401);
      expect((await server.inject({ method: 'PUT', url: contactUrl, headers, payload: { trusted: true } })).statusCode).toBe(401);
    }
    expect(spies.setTaskIntakeSettings).not.toHaveBeenCalled();
    expect(spies.imOwnerAccounts.setTrustedContact).not.toHaveBeenCalled();
    expect((await server.inject({ url: defaultsUrl, headers: auth })).json()).toEqual({ contact: 'allow', noncontact: 'deny' });
    expect((await server.inject({ method: 'PUT', url: defaultsUrl, headers: auth, payload: { ...settings, owner: 'deny' } })).statusCode).toBe(400);
    expect((await server.inject({ method: 'PUT', url: defaultsUrl, headers: auth, payload: settings })).json()).toEqual(settings);
    expect((await server.inject({ url: contactsUrl, headers: auth })).json()).toEqual([
      { provider: 'feishu', accountId: 'cli_test', contactId: 'ou_test', trusted: false },
    ]);
    expect((await server.inject({ method: 'PUT', url: contactsUrl+'/onebot/123/456', headers: auth, payload: {trusted:true} })).statusCode).toBe(400);
    expect((await server.inject({ method: 'PUT', url: contactUrl, headers: auth, payload: { trusted: 'false' } })).statusCode).toBe(400);
    expect((await server.inject({ method: 'PUT', url: contactUrl, headers: auth, payload: { trusted: false } })).statusCode).toBe(200);
    expect(spies.imOwnerAccounts.setTrustedContact).toHaveBeenCalledWith({ provider: 'feishu', accountId: 'cli_test', contactId: 'ou_test' }, false);
  });
  it('requires owner authentication for listing, binding and revoking platform accounts', async () => {
    const { server, spies } = setup();
    const url = '/v1/owner/im-accounts';
    const account = { provider: 'feishu', accountId: 'cli_test', contactId: 'ou_test' };
    for (const headers of [{}, { authorization: 'Bearer ' + peerToken }, { authorization: 'Bearer ' + nodeToken }]) {
      expect((await server.inject({ url, headers })).statusCode).toBe(401);
      expect((await server.inject({ method: 'POST', url, headers, payload: account })).statusCode).toBe(401);
      expect((await server.inject({ method: 'DELETE', url: url + '/feishu/cli_test/ou_test', headers })).statusCode).toBe(401);
    }
    expect(spies.imOwnerAccounts.bindOwnerAccount).not.toHaveBeenCalled();
    expect(spies.imOwnerAccounts.unbindOwnerAccount).not.toHaveBeenCalled();
    expect((await server.inject({ method: 'POST', url, headers: auth, payload: { ...account, contactId: 'display name' } })).statusCode).toBe(400);
    expect((await server.inject({ method: 'POST', url, headers: auth, payload: account })).json()).toEqual(account);
    expect((await server.inject({ url, headers: auth })).json()).toEqual({ bindings: [], contacts: [] });
    expect((await server.inject({ method: 'DELETE', url: url + '/feishu/cli_test/ou_test', headers: auth })).json()).toEqual({ ok: true });
    expect(spies.imOwnerAccounts.unbindOwnerAccount).toHaveBeenCalledWith(account);
  });
  it('logs in on the page, isolates API credentials and blocks foreign-origin browser operations', async () => {
    const { server, spies } = setup();
    const headers = {
      host: 'workbench.example',
      origin: 'https://workbench.example',
      'x-forwarded-proto': 'https',
    };
    expect((await server.inject({ url: '/v1/owner/status' })).json()).toEqual({
      mode: 'login',
      authenticated: false,
    });
    const exchange = (password: string, extra = {}) =>
      server.inject({
        method: 'POST',
        url: '/v1/owner/login',
        payload: { password },
        headers: { ...headers, ...extra },
      });
    for (const password of [nodeToken, peerToken]) expect((await exchange(password)).statusCode).toBe(401);
    expect((await exchange(ownerToken, { origin: 'https://workbench.example:444' })).statusCode).toBe(403);
    const accepted = await exchange(ownerToken);
    expect(accepted.json()).toEqual({ ok: true });
    expect(accepted.headers['cache-control']).toBe('no-store');
    const setCookie = String(accepted.headers['set-cookie']);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    expect(setCookie).toContain('; Secure');
    expect(setCookie).not.toContain(ownerToken);
    const signedIn = { ...headers, cookie: setCookie.split(';')[0] };
    expect((await server.inject({ url: '/v1/owner/status', headers: signedIn })).json().authenticated).toBe(
      true,
    );
    expect((await server.inject({ url: '/v1/snapshot', headers: signedIn })).statusCode).toBe(200);
    const command = {
      method: 'POST' as const,
      url: '/v1/tasks/t1/context',
      payload: { text: 'a note', sourceId: 'r', threadId: 't' },
    };
    for (const extra of [
      { origin: 'https://workbench.example:444' },
      { 'sec-fetch-site': 'same-site' },
      { 'sec-fetch-site': 'cross-site' },
    ]) {
      expect((await server.inject({ ...command, headers: { ...signedIn, ...extra } })).statusCode).toBe(403);
      expect(
        (await server.inject({ method: 'POST', url: '/v1/owner/logout', headers: { ...signedIn, ...extra } }))
          .statusCode,
      ).toBe(403);
    }
    expect(spies.reference).not.toHaveBeenCalled();
    expect((await server.inject({ ...command, headers: signedIn })).statusCode).toBe(200);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/peer/messages',
          headers: signedIn,
          payload: peerMessage,
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/nodes/node-A/heartbeat',
          headers: signedIn,
          payload: {},
        })
      ).statusCode,
    ).toBe(401);
    const logout = await server.inject({ method: 'POST', url: '/v1/owner/logout', headers: signedIn });
    expect(logout.statusCode).toBe(200);
    expect(logout.headers['set-cookie']).toContain('Max-Age=0');
    expect((await server.inject({ url: '/v1/snapshot', headers: signedIn })).statusCode).toBe(401);
    expect((await server.inject({ url: '/v1/snapshot', headers: auth })).statusCode).toBe(200);
    expect(
      (await server.inject({ method: 'POST', url: '/v1/owner/login-link', headers: auth })).statusCode,
    ).toBe(404);
  });
  it('limits guesses and restricts owner setup to a direct local browser', async () => {
    const login = new OwnerLogin(ownerToken, { tokenAsPassword: false });
    const app = createRuntimeHttp({} as RuntimeApi, ownerToken, login);
    servers.push(app);
    const local = { host: '127.0.0.1:4312', origin: 'http://127.0.0.1:4312' };
    for (const { peer, extra } of [
      { peer: '203.0.113.7', extra: {} },
      { peer: '127.0.0.1', extra: { 'x-forwarded-for': '127.0.0.1' } },
      { peer: '127.0.0.1', extra: { host: 'workbench.example', origin: 'http://workbench.example' } },
    ]) {
      const headers = { ...local, ...extra };
      expect((await app.inject({ url: '/v1/owner/status', headers, remoteAddress: peer })).json().mode).toBe(
        'setup_required',
      );
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/v1/owner/setup',
            headers,
            remoteAddress: peer,
            payload: { password: 'attacker guess phrase' },
          })
        ).statusCode,
      ).toBe(403);
    }
    expect((await app.inject({ url: '/v1/owner/status', headers: local })).json().mode).toBe('setup');
    const setup = (password: string) =>
      app.inject({ method: 'POST', url: '/v1/owner/setup', headers: local, payload: { password } });
    expect((await setup('short')).statusCode).toBe(400);
    expect((await setup('             ')).statusCode).toBe(400);
    expect((await setup('real workbench password')).statusCode).toBe(200);
    expect((await setup('second password')).statusCode).toBe(409);
    expect((await app.inject({ url: '/v1/owner/status', headers: local })).json().mode).toBe('login');
    for (let i = 0; i < 8; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/owner/login',
        headers: local,
        payload: { password: 'wrong' },
      });
      expect(res.statusCode).toBe(i === 7 ? 429 : 401);
    }
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/v1/owner/login',
          headers: local,
          payload: { password: 'real workbench password' },
        })
      ).statusCode,
    ).toBe(429);
  });
  it('keeps reference context and routing retry behind owner authentication without accepting forged actors', async () => {
    const { server, spies } = setup();
    const body = {
      text: 'Reference only, no new work',
      sourceId: 'reference-source',
      threadId: 'source-thread',
    };
    expect(
      (await server.inject({ method: 'POST', url: '/v1/tasks/t1/context', payload: body })).statusCode,
    ).toBe(401);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/tasks/t1/context',
          headers: auth,
          payload: { ...body, principal: { id: 'owner' } },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/tasks/t1/context',
          headers: auth,
          payload: { ...body, informationId: 'existing' },
        })
      ).statusCode,
    ).toBe(400);
    const response = await server.inject({
      method: 'POST',
      url: '/v1/tasks/t1/context',
      headers: auth,
      payload: body,
    });
    expect(response.statusCode).toBe(200);
    expect(spies.reference).toHaveBeenCalledExactlyOnceWith('t1', body);
    expect(
      (await server.inject({ method: 'GET', url: '/v1/routing?informationId=source', headers: auth }))
        .statusCode,
    ).toBe(200);
    expect(spies.routing).toHaveBeenCalledWith('source');
    expect(
      (await server.inject({ method: 'POST', url: '/v1/information/source/retry', headers: auth }))
        .statusCode,
    ).toBe(200);
    expect(spies.retryInformation).toHaveBeenCalledWith('source');
  });
  it.each([
    [
      'handback',
      { inputId: 'actual-input', routeRevision: 2, reason: 'This request belongs to another work item' },
    ],
  ])(
    'accepts only authenticated, versioned %s node facts and forbids a self-declared owner',
    async (kind, input) => {
      const { server, spies } = setup();
      const payload = {
        requestId: 'rpc',
        assignmentId: 'actual-assignment',
        epoch: 2,
        kind,
        input,
      };
      const headers = { authorization: `Bearer ${nodeToken}` };
      expect(
        (await server.inject({ method: 'POST', url: '/v1/nodes/node-A/bridge', headers: auth, payload }))
          .statusCode,
      ).toBe(401);
      expect(
        (
          await server.inject({
            method: 'POST',
            url: '/v1/nodes/node-A/bridge',
            headers,
            payload: { ...payload, input: { ...input, ownerId: 'owner' } },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await server.inject({
            method: 'POST',
            url: '/v1/nodes/node-A/bridge',
            headers,
            payload: { ...payload, input: { ...input, routeRevision: 0 } },
          })
        ).statusCode,
      ).toBe(400);
      const { assignmentId, ...rest } = payload;
      for (const retired of [
        { ...rest, runId: assignmentId },
        { ...payload, runId: assignmentId },
      ]) {
        expect(
          (await server.inject({ method: 'POST', url: '/v1/nodes/node-A/bridge', headers, payload: retired }))
            .statusCode,
        ).toBe(400);
      }
      expect(spies.nodeBridge).not.toHaveBeenCalled();
      expect(
        (await server.inject({ method: 'POST', url: '/v1/nodes/node-A/bridge', headers, payload }))
          .statusCode,
      ).toBe(200);
      expect(spies.nodeBridge).toHaveBeenCalledExactlyOnceWith('node-A', payload);
    },
  );
  it('rejects the retired question-closing bridge without forwarding a node command', async () => {
    const { server, spies } = setup();
    const response = await server.inject({
      method: 'POST',
      url: '/v1/nodes/node-A/bridge',
      headers: { authorization: `Bearer ${nodeToken}` },
      payload: {
        requestId: 'old-rpc',
        assignmentId: 'actual-assignment',
        epoch: 2,
        kind: 'input_question',
        input: { inputId: 'actual-input', routeRevision: 2, questionId: 'actual-question' },
      },
    });
    expect(response.statusCode).toBe(400);
    expect(spies.nodeBridge).not.toHaveBeenCalled();
  });
  it('transports native coordination with node identity and leaves action reconciliation to the owner', async () => {
    const { server, spies } = setup();
    const nodeHeaders = { authorization: `Bearer ${nodeToken}` };
    const base = { requestId: 'q1', assignmentId: 'a1', epoch: 1 };
    for (const [kind, input] of [
      [
        'native_before',
        { call: { toolCallId: 'c1', toolName: 'read', input: { path: 'notes.md' }, effect: 'read' } },
      ],
      [
        'native_after',
        {
          call: { toolCallId: 'c1', toolName: 'read', input: { path: 'notes.md' }, effect: 'read' },
          result: { isError: false },
        },
      ],
      ['native_ui', { request: { id: 'ui1', kind: 'select', title: 'Choose', options: ['A', 'B'] } }],
    ] as const) {
      const payload = { ...base, kind, input };
      const result = await server.inject({
        method: 'POST',
        url: '/v1/nodes/node-A/bridge',
        headers: nodeHeaders,
        payload,
      });
      expect(result.statusCode).toBe(200);
      expect(spies.nodeBridge).toHaveBeenLastCalledWith('node-A', payload);
    }
    spies.nodeBridge.mockRejectedValueOnce(
      Object.assign(new Error('Ask Router'), {
        code: 'NATIVE_INTERACTION_REQUIRED',
        decisionId: 'decision-1',
        question: 'Choose A or B',
        disposition: 'pending',
        interactionKind: 'ui',
        taskId: 't1',
        assignmentId: 'r1',
      }),
    );
    const pending = await server.inject({
      method: 'POST',
      url: '/v1/nodes/node-A/bridge',
      headers: nodeHeaders,
      payload: {
        ...base,
        kind: 'native_ui',
        input: { request: { id: 'ui1', kind: 'select', title: 'Choose', options: ['A', 'B'] } },
      },
    });
    expect(pending.statusCode).toBe(409);
    expect(pending.json()).toMatchObject({
      code: 'NATIVE_INTERACTION_REQUIRED',
      decisionId: 'decision-1',
      interactionKind: 'ui',
    });
    const route = '/v1/tasks/t1/assignments/r1/native-effects/c1/reconcile';
    expect(
      (
        await server.inject({
          method: 'POST',
          url: route,
          headers: nodeHeaders,
          payload: { disposition: 'completed' },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: route,
          headers: auth,
          payload: { disposition: 'completed', summary: 'Device result checked' },
        })
      ).statusCode,
    ).toBe(200);
    expect(spies.reconcileNativeEffect).toHaveBeenCalledWith('t1', 'r1', 'c1', {
      disposition: 'completed',
      summary: 'Device result checked',
    });
    const retired = await server.inject({
      method: 'POST',
      url: '/v1/tasks/t1/runs/r1/native-effects/c1/reconcile',
      headers: auth,
      payload: { disposition: 'completed', summary: 'Checked' },
    });
    expect(retired.statusCode).toBe(404);
    expect(spies.reconcileNativeEffect).toHaveBeenCalledTimes(1);
  });
  it('advertises only named native profiles in node registration and heartbeat', async () => {
    const { server, spies } = setup();
    const advertised = [{ id: 'research', revision: '3' }];
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/nodes',
          headers: auth,
          payload: {
            id: 'node-A',
            token: nodeToken,
            roles: ['harness'],
            resources: [],
            harnesses: ['pi'],
            agentProfiles: advertised,
          },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/nodes/node-A/heartbeat',
          headers: { authorization: `Bearer ${nodeToken}` },
          payload: { bootId: 'b1', agentProfiles: advertised },
        })
      ).statusCode,
    ).toBe(200);
    expect(spies.nodeHeartbeat).toHaveBeenCalledWith('node-A', { bootId: 'b1', agentProfiles: advertised });
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/nodes/node-A/heartbeat',
          headers: { authorization: `Bearer ${nodeToken}` },
          payload: { bootId: 'b1', agentProfiles: [{ id: 'research', revision: '3', agentDir: 'private' }] },
        })
      ).statusCode,
    ).toBe(400);
  });
  it('exposes a credential-free landing page and health; protects business state', async () => {
    const { server } = setup();
    expect((await server.inject('/health')).statusCode).toBe(200);
    const landing = await server.inject('/');
    expect(landing.statusCode).toBe(200);
    expect(landing.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(landing.body).not.toContain(ownerToken);
    expect((await server.inject('/v1/snapshot')).statusCode).toBe(401);
    expect((await server.inject({ url: '/v1/snapshot', headers: auth })).json()).toMatchObject({
      tasks: [{ id: 't1' }],
    });
  });
  it('does not grant owner access to a Peer or node credential', async () => {
    const { server } = setup();
    for (const token of [peerToken, nodeToken, ''])
      expect(
        (await server.inject({ url: '/v1/tasks', headers: { authorization: 'Bearer ' + token } })).statusCode,
      ).toBe(401);
  });
  it('rejects claimed owner identity in body and uses the authenticated application owner', async () => {
    const { server, spies } = setup();
    const forged = await server.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: auth,
      payload: { text: 'hello', principal: { id: 'someone' } },
    });
    expect(forged.statusCode).toBe(400);
    expect(spies.receive).not.toHaveBeenCalled();
    const valid = await server.inject({
      method: 'POST',
      url: '/v1/messages',
      headers: auth,
      payload: { text: 'hello', taskId: 't1' },
    });
    expect(valid.statusCode).toBe(200);
    expect(spies.receive).toHaveBeenCalledWith(
      expect.objectContaining({ text: 'hello', taskId: 't1', sourceId: expect.any(String) }),
    );
  });
  it('validates explicit task creation and observation configuration', async () => {
    const { server, spies } = setup();
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/tasks',
          headers: auth,
          payload: { text: 'Draft a summary', harness: 'unknown-agent' },
        })
      ).statusCode,
    ).toBe(400);
    const task = {
      text: 'Draft a summary',
      sourceId: 's1',
      harness: 'pi',
      criteria: [{ id: 'c1', description: 'Actual finance summary', kind: 'artifact', required: true }],
      nodeId: 'node-A',
    };
    expect(
      (await server.inject({ method: 'POST', url: '/v1/tasks', headers: auth, payload: task })).statusCode,
    ).toBe(200);
    expect(spies.createTask).toHaveBeenCalledWith(task);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/observations',
          headers: auth,
          payload: { kind: 'timer', resource: 'weekly', intervalMs: 0, instruction: 'Check upcoming work' },
        })
      ).statusCode,
    ).toBe(400);
    expect(spies.observe).not.toHaveBeenCalled();
  });
  it('binds the sender to the Peer credential instead of accepting the asserted sender', async () => {
    const { server, spies } = setup();
    const request = {
      method: 'POST' as const,
      url: '/v1/communication/inbox',
      headers: { authorization: 'Bearer ' + peerToken },
    };
    expect(
      (await server.inject({ ...request, payload: { ...peerMessage, senderPeerId: 'owner' } })).statusCode,
    ).toBe(403);
    expect(spies.incoming).not.toHaveBeenCalled();
    expect((await server.inject({ ...request, payload: peerMessage })).statusCode).toBe(200);
    expect(spies.incoming).toHaveBeenCalledWith('peer-A', peerMessage);
    expect((await server.inject({ ...request, headers: auth, payload: peerMessage })).statusCode).toBe(401);
  });
  it('validates collaboration envelopes without making acceptance a transport fact', async () => {
    const { server, spies } = setup();
    const request = {
      method: 'POST' as const,
      url: '/v1/peer/messages',
      headers: { authorization: 'Bearer ' + peerToken },
    };
    expect(
      (
        await server.inject({
          ...request,
          payload: { ...peerMessage, collaboration: { type: 'result', id: 'c1' } },
        })
      ).statusCode,
    ).toBe(400);
    expect(spies.incoming).not.toHaveBeenCalled();
    const workRequest = { ...peerMessage, collaboration: { type: 'request', id: 'c1' } };
    expect((await server.inject({ ...request, payload: workRequest })).statusCode).toBe(200);
    expect(spies.incoming).toHaveBeenCalledWith('peer-A', workRequest);
    expect(
      (
        await server.inject({
          ...request,
          payload: { ...peerMessage, collaboration: { type: 'accepted', id: 'c1' } },
        })
      ).statusCode,
    ).toBe(200);
    expect(spies.incoming).toHaveBeenCalledWith(
      'peer-A',
      expect.objectContaining({ collaboration: { type: 'accepted', id: 'c1' } }),
    );
  });
  it('authenticates a node for the path identity and prevents owner/other-node impersonation', async () => {
    const { server, spies } = setup();
    const request = {
      method: 'POST' as const,
      payload: {},
      headers: { authorization: 'Bearer ' + nodeToken },
    };
    expect((await server.inject({ ...request, url: '/v1/nodes/node-B/poll' })).statusCode).toBe(401);
    expect(
      (await server.inject({ ...request, url: '/v1/nodes/node-A/poll', headers: auth })).statusCode,
    ).toBe(401);
    expect((await server.inject({ ...request, url: '/v1/nodes/node-A/poll' })).statusCode).toBe(200);
    expect(spies.nodePoll).toHaveBeenCalledExactlyOnceWith('node-A');
  });
  it('preserves nonblocking material question facts from an authenticated execution node', async () => {
    const { server, spies } = setup();
    const question = {
      id: 'q1',
      kind: 'needs_input',
      question: 'Which code?',
      sourceRefs: [],
      origin: 'worker_material',
      blocking: false,
    };
    const event = {
      id: 'e1',
      assignmentId: 'a1',
      epoch: 1,
      at: '2026-11-15T01:00:00Z',
      type: 'needs_input',
      issue: question,
    };
    const body = {
      observations: [{ assignmentId: 'r1', state: 'running', events: [event], observedAt: event.at }],
      receipts: [],
    };
    const result = await server.inject({
      method: 'POST',
      url: '/v1/nodes/node-A/events',
      headers: { authorization: 'Bearer ' + nodeToken },
      payload: body,
    });
    expect(result.statusCode).toBe(200);
    expect(spies.nodeEvents).toHaveBeenCalledExactlyOnceWith('node-A', body);
  });
  it('accepts timestamped native metrics on the authenticated node wire and rejects private MCP configuration', async () => {
    const { server, spies } = setup();
    const at = '2026-11-28T06:00:00Z';
    const values = { mcpServers: [{ name: 'x_agent', status: 'ready' }], context: { usedTokens: 0, windowTokens: 32000 } };
    const sessionStatus = { revision: 2, sampledAt: { context: at, mcpServers: at }, values };
    const observation = { assignmentId: 'a1', state: 'running', events: [], observedAt: at, sessionStatus };
    const body = { observations: [observation], receipts: [] };
    const request = { method: 'POST' as const, url: '/v1/nodes/node-A/events', headers: { authorization: 'Bearer ' + nodeToken } };
    expect(await server.inject({ ...request, payload: body })).toMatchObject({ statusCode: 200 });
    expect(spies.nodeEvents).toHaveBeenCalledExactlyOnceWith('node-A', body);
    Object.assign(values.mcpServers[0]!, { headers: { authorization: 'fixture-only' } });
    expect(await server.inject({ ...request, payload: body })).toMatchObject({ statusCode: 400 });
    expect(spies.nodeEvents).toHaveBeenCalledTimes(1);
  });
  it('preserves sealed reply identity and progress-only reports through both node wire entry points', async () => {
    const { server, spies } = setup();
    const reply = {
      replyId: 'native-session:answer-1',
      assignmentId: 'a1',
      epoch: 1,
      outcome: 'result',
      text: 'First complete native answer.',
      artifacts: [],
      handledInputIds: ['input-1'],
    };
    const observation = {
      assignmentId: 'r1',
      state: 'running',
      observedAt: '2026-11-16T01:00:00Z',
      events: [
        {
          id: 'e1',
          assignmentId: 'a1',
          epoch: 1,
          at: '2026-11-16T01:00:00Z',
          type: 'reply',
          report: reply,
        },
      ],
    };
    const progress = {
      assignmentId: 'r2',
      state: 'result',
      events: [],
      observedAt: observation.observedAt,
      report: {
        assignmentId: 'a2',
        epoch: 2,
        outcome: 'result',
        progressOnly: true,
        unsubmittedText: 'An internal draft; not an outward reply.',
        text: 'Work is still in progress.',
        artifacts: [],
      },
    };
    const body = { observations: [observation, progress], receipts: [] };
    const headers = { authorization: `Bearer ${nodeToken}` };
    expect(
      (await server.inject({ method: 'POST', url: '/v1/nodes/node-A/events', headers, payload: body }))
        .statusCode,
    ).toBe(200);
    expect(spies.nodeEvents).toHaveBeenCalledExactlyOnceWith('node-A', body);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/nodes/node-A/heartbeat',
          headers,
          payload: { ...body, bootId: 'boot-1' },
        })
      ).statusCode,
    ).toBe(200);
    expect(spies.nodeHeartbeat).toHaveBeenCalledExactlyOnceWith('node-A', { ...body, bootId: 'boot-1' });
  });
  it('keeps reply wire validation strict and refuses malformed or cross-execution answer claims', async () => {
    const { server, spies } = setup();
    const report = {
      replyId: 'answer-1',
      assignmentId: 'a1',
      epoch: 1,
      outcome: 'result',
      text: 'Answer.',
      artifacts: [],
    };
    const event = {
      id: 'e1',
      assignmentId: 'a1',
      epoch: 1,
      at: '2026-11-16T01:00:00Z',
      type: 'reply',
      report,
    };
    for (const invalid of [
      { ...event, report: undefined },
      { ...event, report: { ...report, replyId: '' } },
      { ...event, report: { ...report, replyId: 123 } },
      { ...event, report: { ...report, progressOnly: 'true' } },
      { ...event, report: { ...report, progressOnly: true } },
      { ...event, report: { ...report, assignmentId: 'some-other-run' } },
      { ...event, report: { ...report, outcome: 'paused' } },
      { ...event, report: { ...report, ownerId: 'forged-owner' } },
      { ...event, publishImmediately: true },
    ]) {
      expect(
        (
          await server.inject({
            method: 'POST',
            url: '/v1/nodes/node-A/events',
            headers: { authorization: `Bearer ${nodeToken}` },
            payload: {
              observations: [
                { assignmentId: 'r1', state: 'running', events: [invalid], observedAt: event.at },
              ],
            },
          })
        ).statusCode,
      ).toBe(400);
    }
    expect(spies.nodeEvents).not.toHaveBeenCalled();
  });
  it('rejects invalid material question origins and nonblocking approval claims at the node boundary', async () => {
    const { server, spies } = setup();
    for (const invalid of [
      { origin: 'model_claim', kind: 'needs_input', blocking: false },
      { origin: 'worker_material', kind: 'needs_decision', blocking: false },
      { origin: 'native_ui', kind: 'needs_input', blocking: false },
    ]) {
      const result = await server.inject({
        method: 'POST',
        url: '/v1/nodes/node-A/events',
        headers: { authorization: 'Bearer ' + nodeToken },
        payload: {
          observations: [
            {
              assignmentId: 'r1',
              state: 'paused',
              events: [],
              observedAt: '2026-11-15T01:00:00Z',
              report: {
                assignmentId: 'a1',
                epoch: 1,
                outcome: 'paused',
                text: 'Waiting',
                artifacts: [],
                issue: { id: 'q1', question: 'Which code?', sourceRefs: [], ...invalid },
              },
            },
          ],
          receipts: [],
        },
      });
      expect(result.statusCode).toBe(400);
    }
    expect(spies.nodeEvents).not.toHaveBeenCalled();
  });
  it('validates every node observation, event and receipt before passing the array', async () => {
    const { server, spies } = setup();
    const request = {
      method: 'POST' as const,
      url: '/v1/nodes/node-A/events',
      headers: { authorization: 'Bearer ' + nodeToken },
    };
    expect(
      (await server.inject({ ...request, payload: { observations: [{ assignmentId: 'r1' }], receipts: [] } }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          ...request,
          payload: {
            observations: [],
            receipts: [
              { commandId: 'c1', assignmentId: 'r1', stage: 'finished', scope: 'remote_assignment' },
            ],
          },
        })
      ).statusCode,
    ).toBe(400);
    expect(spies.nodeEvents).not.toHaveBeenCalled();
    const body = {
      observations: [
        { assignmentId: 'r1', state: 'running', events: [], observedAt: '2026-11-11T01:00:00Z' },
      ],
      receipts: [{ commandId: 'c1', assignmentId: 'r1', stage: 'delivered', scope: 'local_assignment' }],
    };
    expect((await server.inject({ ...request, payload: body })).statusCode).toBe(200);
    expect(spies.nodeEvents).toHaveBeenCalledWith('node-A', body);
  });
  it('validates typed bridge inputs and rejects payload credentials and fake scopes', async () => {
    const { server, spies } = setup();
    const request = {
      method: 'POST' as const,
      url: '/v1/nodes/node-A/bridge',
      headers: { authorization: 'Bearer ' + nodeToken },
    };
    const base = { requestId: 'q1', assignmentId: 'a1', epoch: 1, kind: 'memory' };
    expect(
      (
        await server.inject({
          ...request,
          payload: {
            ...base,
            input: { query: 'find', purpose: 'task', authorization: { allowMemory: true } },
          },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await server.inject({ ...request, payload: { ...base, input: { query: [], purpose: 'task' } } }))
        .statusCode,
    ).toBe(400);
    expect(spies.nodeBridge).not.toHaveBeenCalled();
    const body = { ...base, input: { query: 'find', purpose: 'prepare result' } };
    expect((await server.inject({ ...request, payload: body })).statusCode).toBe(200);
    expect(spies.nodeBridge).toHaveBeenCalledWith('node-A', body);
  });
  it('restricts owner scope changes to editable grants and validates follow-up dates', async () => {
    const { server, spies } = setup();
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/decisions/d1',
          headers: auth,
          payload: { approved: true, scope: { actorId: 'peer' } },
        })
      ).statusCode,
    ).toBe(400);
    expect(spies.decide).not.toHaveBeenCalled();
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/tasks/t1/followups',
          headers: auth,
          payload: { recipientId: 'peer', text: 'Follow up', dueAt: 'tomorrow' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/v1/decisions/d1',
          headers: auth,
          payload: { approved: true, response: 'okay', scope: { allowedPeers: ['peer'] } },
        })
      ).statusCode,
    ).toBe(200);
    expect(spies.decide).toHaveBeenCalledWith('d1', {
      approved: true,
      response: 'okay',
      scope: { allowedPeers: ['peer'] },
    });
  });
  it('only downloads authenticated artifacts as attachments', async () => {
    const { server, spies } = setup();
    expect((await server.inject('/v1/artifacts/art1')).statusCode).toBe(401);
    expect(spies.downloadArtifact).not.toHaveBeenCalled();
    const result = await server.inject({ url: '/v1/artifacts/art1', headers: auth });
    expect(result.statusCode).toBe(200);
    expect(result.headers['content-disposition']).toContain('attachment;');
    expect(result.body).toBe('# Evidence');
    expect(spies.downloadArtifact).toHaveBeenCalledWith('art1');
  });
  it('serves the current workbench as same-origin assets without inline code or owner credentials', async () => {
    const { server } = setup();
    const landing = await server.inject('/');
    expect(landing.body).toContain('<div id="root"></div>');
    expect(landing.body).toContain('<link rel="icon" type="image/png" href="/assets/x-agent-icon.png">');
    expect(landing.body.match(/<script[^>]*>[\s\S]*?<\/script>/g)).toEqual([
      '<script type="module" src="/app.js"></script>',
    ]);
    expect(landing.headers['content-security-policy']).toContain("script-src 'self'");
    const [script, css] = await Promise.all([server.inject('/app.js'), server.inject('/app.css')]);
    expect(script.statusCode).toBe(200);
    expect(script.headers['content-type']).toContain('application/javascript');
    expect(script.body).not.toContain(ownerToken);
    expect(css.statusCode).toBe(200);
    expect(css.body).toContain('.chat-composer');
    expect(css.body).not.toContain(ownerToken);
    for (const imagePath of ['/assets/x-agent-mascot.png', '/assets/x-agent-icon.png']) {
      const image = await server.inject(imagePath);
      expect(image.statusCode).toBe(200);
      expect(image.headers['content-type']).toBe('image/png');
      expect(image.rawPayload.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    }
    const workingMascot = await server.inject('/assets/x-agent-working.gif');
    expect(workingMascot.statusCode).toBe(200);
    expect(workingMascot.headers['content-type']).toBe('image/gif');
    expect(workingMascot.rawPayload.subarray(0, 6).toString('ascii')).toBe('GIF89a');
  });
});

describe('CLI HTTP client', () => {
  it('sends a task request with token from configuration without printing the token', async () => {
    const write = vi.fn();
    const http = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: 't1' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    await runRuntimeCli(['message', 'Please summarize', 't1'], {
      env: { X_AGENT_TOKEN: ownerToken, X_AGENT_URL: 'http://127.0.0.1:4312' },
      http: http as unknown as typeof fetch,
      write,
    });
    expect(http).toHaveBeenCalledOnce();
    const [url, request] = http.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.pathname).toBe('/v1/messages');
    expect(request.headers).toMatchObject({ authorization: 'Bearer ' + ownerToken });
    expect(JSON.parse(String(request.body))).toEqual({
      text: 'Please summarize',
      taskId: 't1',
      followup: true,
    });
    expect(write.mock.calls.flat().join()).not.toContain(ownerToken);
  });
  it('does not issue a request when token or a required argument is missing', async () => {
    const http = vi.fn();
    const env = { X_AGENT_NEXT_DATA_DIR: join(tmpdir(), randomUUID()) };
    await expect(runRuntimeCli(['tasks'], { env, http })).rejects.toThrow('X_AGENT_TOKEN');
    await expect(
      runRuntimeCli(['decision', 'd1', 'maybe'], { env: { X_AGENT_TOKEN: ownerToken }, http }),
    ).rejects.toThrow('approve');
    expect(http).not.toHaveBeenCalled();
  });
});
