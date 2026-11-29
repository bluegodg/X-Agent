import { describe, expect, it, vi } from 'vitest';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import type { RuntimeApi } from '../../src/runtime/api-contract.js';
import {
  WorkerDiscovery,
  WorkerPresetService,
  workerPresetFitsNode,
  workerCatalogEntrySchema,
  type WorkerCatalogEntry,
} from '../../src/runtime/worker-catalog.js';
import type { WorkerPresetSnapshot } from '../../src/kernel/shared/worker-preset.js';

const capabilities = {
  harness: 'codex',
  enabled: true,
  status: 'ready',
  checkedAt: new Date().toISOString(),
  modelsStatus: 'available',
  models: [{ id: 'model-one', efforts: ['low', 'high'] }],
} satisfies WorkerCatalogEntry;
const node = {
  id: 'office',
  roles: ['harness'],
  harnesses: ['codex'],
  agentProfiles: [{ harness: 'codex', id: 'default' }],
  workerCatalog: [capabilities],
};
const requested = {
  name: '起草',
  harness: 'codex' as const,
  agentProfileId: 'default',
  model: 'model-one',
  effort: 'high',
  style: '先说结论',
};
function presets() {
  const store = new Map<string, WorkerPresetSnapshot>();
  return new WorkerPresetService(
    {
      get: (id) => store.get(id),
      save: (preset) => {
        store.set(preset.id, preset);
      },
      list: () => [...store.values()],
      delete: (id) => {
        store.delete(id);
      },
    },
    { run: (work) => work() },
  );
}
describe('node Worker discovery and owner presets', () => {
  it('stores explicit Codex overrides independently and leaves unset fields to the Worker defaults', () => {
    const service = presets();
    const original = service.save({ ...requested, nodeId: 'office' }, [node]);
    expect(original).not.toHaveProperty('codexSandbox');
    expect(original).not.toHaveProperty('codexApprovalPolicy');
    const sandboxOnly = service.save({
      ...requested, id: original.id, expectedRevision: original.revision, codexSandbox: 'read-only',
    }, [node]);
    expect(service.resolve(original.id, [node]).codexSandbox).toBe('read-only');
    expect(sandboxOnly).not.toHaveProperty('codexApprovalPolicy');
    const both = service.save({
      ...requested, id: original.id, expectedRevision: sandboxOnly.revision,
      nodeId: 'office', defaultForOwner: true, codexSandbox: 'workspace-write', codexApprovalPolicy: 'on-request',
    }, [node]);
    const portable = service.defaultForOwner({ node: { ...node, id: 'home' } });
    expect(portable).toMatchObject({ codexSandbox: 'workspace-write', codexApprovalPolicy: 'on-request' });
    expect(portable).not.toHaveProperty('nodeId');
    const approvalOnly = service.save({
      ...requested, id: original.id, expectedRevision: both.revision, codexApprovalPolicy: 'never',
    }, [node]);
    expect(approvalOnly.codexApprovalPolicy).toBe('never');
    expect(approvalOnly).not.toHaveProperty('codexSandbox');
    const inherited = service.save({ ...requested, id: original.id, expectedRevision: approvalOnly.revision }, [node]);
    expect(inherited).not.toHaveProperty('codexSandbox');
    expect(inherited).not.toHaveProperty('codexApprovalPolicy');
    expect(both.codexSandbox).toBe('workspace-write');
  });
  it('requires the workspace device to support the default model, effort and authorized profile version', () => {
    const saved = presets();
    const configured = saved.save({ ...requested, nodeId: 'office', defaultForOwner: true }, [node]);
    const workspaceNode = { ...node, id: 'home', agentProfiles: [{ harness: 'codex', id: 'default', revision: '3' }] };
    const portable = saved.defaultForOwner({ node: workspaceNode, profileRevision: '3' });
    expect(portable).toMatchObject(requested);
    expect(portable?.nodeId).toBeUndefined();
    expect(saved.get(configured.id).nodeId).toBe('office');
    expect(() => saved.defaultForOwner({ node: workspaceNode, profileRevision: '2' })).toThrow('工作区所在设备');
    expect(() => saved.defaultForOwner({ node: { ...workspaceNode, workerCatalog: [] }, profileRevision: '3' })).toThrow('工作区所在设备');
  });
  it('coalesces concurrent discovery, retains successful catalogs as stale after transient errors, strips local details', async () => {
    let failing = false;
    const probe = vi.fn(async (harness: string) => {
      if (harness === 'codex' && failing) throw new Error('private NODE_TOKEN=private provider response');
      if (harness !== 'codex') throw Object.assign(new Error('private/local/path'), { code: 'ENOENT' });
      return { status: 'ready' as const, models: capabilities.models };
    });
    const discovery = new WorkerDiscovery({ enabled: ['codex'] }, probe);
    const initial = discovery.refresh();
    expect(discovery.snapshot()).toEqual([]);
    expect(discovery.refresh()).toBe(initial);
    const rows = await initial;
    expect(probe).toHaveBeenCalledTimes(4);
    expect(rows.every((row) => workerCatalogEntrySchema.safeParse(row).success)).toBe(true);
    expect(rows.find((row) => row.harness === 'claude')).toMatchObject({ status: 'missing', enabled: false });
    expect(discovery.snapshot().find((row) => row.harness === 'codex')?.models[0].efforts).toEqual([
      'low',
      'high',
    ]);
    rows[0].models.push({ id: 'cannot mutate cache' });
    failing = true;
    const checked = await discovery.refresh();
    expect(checked.find((row) => row.harness === 'codex')).toMatchObject({
      status: 'unavailable',
      modelsStatus: 'stale',
      models: capabilities.models,
    });
    expect(JSON.stringify(checked)).not.toMatch(/NODE_TOKEN|private\/local|cannot mutate/);
  });
  it('revalidates options together on one node and rejects stale, disabled and unknown capabilities', () => {
    const service = presets();
    const saved = service.save({ ...requested, nodeId: 'office' }, [node]);
    expect(saved).toMatchObject({ ...requested, revision: 1 });
    const home = {
      ...node,
      id: 'home',
      workerCatalog: [{ ...capabilities, models: [{ id: 'model-one', efforts: ['low'] }] }],
    };
    expect(workerPresetFitsNode(saved, home)).toBe(false);
    expect(workerPresetFitsNode({ ...saved, nodeId: 'home' }, home)).toBe(false);
    expect(service.resolve(saved.id, [node])).toEqual(saved);
    expect(() => service.resolve(saved.id, [home])).toThrow('执行节点');
    expect(() => service.save({ ...requested, model: 'unknown' }, [node])).toThrow('执行节点');
    expect(() => service.save({ ...requested, effort: 'max' }, [node, home])).toThrow('执行节点');
    expect(() => service.save({ ...requested, model: undefined }, [node])).toThrow();
    expect(
      workerPresetFitsNode(saved, { ...node, workerCatalog: [{ ...capabilities, modelsStatus: 'stale' }] }),
    ).toBe(false);
    expect(
      workerPresetFitsNode({ ...saved, model: undefined, effort: undefined }, { ...node, workerCatalog: [] }),
    ).toBe(true);
    expect(
      workerPresetFitsNode(
        { ...saved, model: undefined, effort: undefined },
        { ...node, workerCatalog: [{ ...capabilities, enabled: false }] },
      ),
    ).toBe(false);
  });
  it('preserves historical preset snapshots, checks revision on edit, and replaces the owner default atomically', () => {
    const service = presets();
    const first = service.save({ ...requested, defaultForOwner: true }, [node]);
    const snapshot = structuredClone(first);
    const second = service.save({ ...requested, name: '精简写作', defaultForOwner: true }, [node]);
    expect(service.defaultForOwner()?.id).toBe(second.id);
    expect(service.get(first.id)).toMatchObject({ revision: 2, defaultForOwner: false });
    expect(snapshot).toMatchObject({ revision: 1, defaultForOwner: true });
    expect(() => service.save({ ...requested, id: first.id, expectedRevision: 1 }, [node])).toThrow('版本');
    expect(
      service.save({ ...requested, id: first.id, expectedRevision: 2, style: '多用实例' }, [node]),
    ).toMatchObject({ revision: 3, style: '多用实例' });
  });
  it('accepts owner edits and node catalog evidence on separate authenticated HTTP routes', async () => {
    const secret = 'isolated-owner-credential';
    const peerSecret = 'isolated-node-credential';
    const saved = presets();
    const refresh = vi.fn(async () => ({ pending: true }));
    const heartbeat = vi.fn(async () => ({}));
    const createTask = vi.fn((input) => input);
    const server = createRuntimeHttp(
      {
        owner: { id: 'owner', kind: 'owner', verified: true },
        authenticateNode: (id: string, token: string) => id === 'office' && token === peerSecret,
        nodeHeartbeat: heartbeat,
        saveWorkerPreset: (input: typeof requested) => saved.save(input, [node]),
        refreshWorkerCatalog: refresh,
        view: (name: 'nodes' | 'workerPresets') => ({ nodes: [node], workerPresets: saved.list() })[name],
        createTask,
      } as unknown as RuntimeApi,
      secret,
    );
    const post = (url: string, payload: Record<string, unknown>, token = secret) =>
      server.inject({ method: 'POST', url, payload, headers: { authorization: 'Bearer ' + token } });
    try {
      const ownerView = await server.inject({
        method: 'GET',
        url: '/v1/nodes',
        headers: { authorization: 'Bearer ' + secret },
      });
      expect(ownerView.statusCode).toBe(200);
      expect(ownerView.json()[0].workerCatalog).toEqual([capabilities]);
      expect((await server.inject({ method: 'GET', url: '/v1/nodes' })).statusCode).toBe(401);
      expect(
        (await server.inject({ method: 'POST', url: '/v1/worker-presets', payload: requested })).statusCode,
      ).toBe(401);
      expect((await post('/v1/worker-presets', requested, peerSecret)).statusCode).toBe(401);
      expect(saved.list()).toEqual([]);
      expect(
        (await post('/v1/worker-presets', { ...requested, authorization: { allowExternal: true } }))
          .statusCode,
      ).toBe(400);
      expect((await post('/v1/worker-presets', { ...requested, harness: 'pi', codexSandbox: 'read-only' })).statusCode)
        .toBe(400);
      expect((await post('/v1/worker-presets', { ...requested, harness: 'dsh', codexApprovalPolicy: 'never' })).statusCode)
        .toBe(400);
      const edited = await post('/v1/worker-presets', {
        ...requested, codexSandbox: 'danger-full-access', codexApprovalPolicy: 'untrusted',
      });
      expect(edited.statusCode).toBe(200);
      expect(edited.json()).toMatchObject({ codexSandbox: 'danger-full-access', codexApprovalPolicy: 'untrusted' });
      const task = { text: '按我的风格写', presetId: edited.json().id };
      expect((await post('/v1/tasks', { ...task, nodeId: 'home' })).statusCode).toBe(400);
      expect((await post('/v1/tasks', task)).statusCode).toBe(200);
      expect(createTask).toHaveBeenCalledWith(expect.objectContaining(task));
      expect((await post('/v1/nodes/office/worker-catalog/refresh', {})).statusCode).toBe(200);
      expect(refresh).toHaveBeenCalledWith('office');
      const facts = { bootId: 'boot', workerCatalog: [capabilities], catalogRefreshId: 'refresh-1' };
      expect((await post('/v1/nodes/office/heartbeat', facts, peerSecret)).statusCode).toBe(200);
      expect(heartbeat).toHaveBeenCalledWith('office', facts);
      expect(
        (
          await post(
            '/v1/nodes/office/heartbeat',
            { ...facts, workerCatalog: [{ ...capabilities, apiKey: 'private' }] },
            peerSecret,
          )
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await post(
            '/v1/nodes/office/heartbeat',
            { ...facts, workerCatalog: [capabilities, capabilities] },
            peerSecret,
          )
        ).statusCode,
      ).toBe(400);
    } finally {
      await server.close();
    }
  });
});
