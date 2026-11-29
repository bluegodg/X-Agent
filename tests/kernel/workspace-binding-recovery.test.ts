import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Assignment } from '../../src/kernel/tasks/index.js';
import type { AssignmentExecution } from '../../src/kernel/execution/contracts.js';
import type { Workspace } from '../../src/kernel/workspaces/index.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-binding-recovery-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const projects = join(root, 'projects');
  await mkdir(projects);
  const config = runtimeConfig({
    X_AGENT_ID: 'binding-recovery',
    X_AGENT_NEXT_DATA_DIR: join(root, 'state'),
    X_AGENT_ACTIVATION_DIR: join(root, 'activation'),
    X_AGENT_READ_ROOT: join(root, 'inbox'),
    X_AGENT_TOKEN: 'binding-recovery-isolated-token',
    X_AGENT_WORKSPACE_ROOTS: JSON.stringify([{ path: projects, access: 'write' }]),
    X_AGENT_WORKSPACE_SYNC_INTERVAL_MS: '100',
  });
  let host = await createRuntime(config);
  cleanup.push(() => host.api.close());
  const db = new KernelDatabase(join(config.dataDir, 'kernel.sqlite'));
  cleanup.push(() => db.close());
  const catalog = db.repository<Workspace>('workspaces');
  async function seedConfirmedAssignment(id: string) {
    const directory = join(projects, id);
    await mkdir(directory);
    await writeFile(join(directory, 'opening.md'), id);
    const at = new Date().toISOString();
    const binding = { id, taskId: 'task-' + id, workerId: 'worker-' + id, epoch: 1 };
    const placement = { nodeId: config.nodeId, harness: 'pi' };
    db.repository<Assignment>('assignments').save({
      ...binding,
      state: 'closed',
      ...placement,
      closedAt: at,
      createdAt: at,
    });
    const workspace = { id, nodeId: config.nodeId, rootPath: directory, confirmedAt: at };
    db.assignmentExecutions<AssignmentExecution>().save({
      ...binding,
      workspace,
      placement,
      state: 'stopped',
      seenEventIds: [],
      startedAt: at,
      updatedAt: at,
      spec: {
        ...binding,
        placement,
        assignmentId: id,
        modelProfileId: 'default',
        criteria: [],
        inputs: [],
        memory: [],
        workspace: { ...workspace, kind: 'task', access: 'write', reason: 'Assigned work directory' },
        authorization: {
          readResources: [],
          writeResources: [],
          httpOrigins: [],
          allowDelegation: false,
          externalPeers: [],
          allowMemory: false,
          allowLearning: false,
        },
      },
    });
    return directory;
  }
  return {
    get host() {
      return host;
    },
    config,
    catalog,
    seedConfirmedAssignment,
    restart: async () => {
      await host.api.close();
      host = await createRuntime(config);
    },
  };
}

it('reading an unregistered workspace does not repair its catalog entry or enable synchronization', async () => {
  const scenario = await fixture();
  await scenario.seedConfirmedAssignment('orphaned');
  const http = createRuntimeHttp(scenario.host.api, scenario.config.token);
  cleanup.push(() => http.close());
  const headers = { authorization: 'Bearer ' + scenario.config.token };
  for (const route of ['entries', 'stat?path=opening.md', 'content?path=opening.md']) {
    const reply = await http.inject({ url: '/v1/workspaces/orphaned/' + route, headers });
    expect(reply.statusCode).toBe(404);
  }
  expect(scenario.catalog.get('orphaned')).toBeUndefined();
  expect(scenario.host.api.workspaceSync.view('orphaned').enabled).toBe(false);
});

it('restores and synchronizes a healthy workspace while another historical binding conflicts, then retries the corrected binding', async () => {
  const scenario = await fixture();
  const conflictingDirectory = await scenario.seedConfirmedAssignment('conflicting');
  const healthyDirectory = await scenario.seedConfirmedAssignment('healthy');
  const conflicting: Workspace = {
    id: 'conflicting',
    name: '任务工作区 task-conflicting',
    rootPath: join(conflictingDirectory, 'old'),
    nodeId: scenario.config.nodeId,
    kind: 'task',
    access: 'write',
    createdAt: new Date().toISOString(),
  };
  scenario.catalog.save(conflicting);
  await scenario.restart();
  const { workspaceSync } = scenario.host.api;
  const incident = () => scenario.host.services.feedback.incident('runtime:workspace-binding:conflicting');
  await vi.waitFor(
    () => {
      expect(incident()?.state).toBe('retrying');
      expect(scenario.catalog.get('healthy')?.rootPath).toBe(healthyDirectory);
      expect(workspaceSync.view('healthy').revision).toBeGreaterThan(0);
    },
    { timeout: 5000 },
  );
  const bytesAtHead = (id: string) =>
    Buffer.concat([
      ...workspaceSync.fileAt(id, workspaceSync.view(id).revision, 'opening.md').bytes,
    ]).toString();
  expect(bytesAtHead('healthy')).toBe('healthy');
  scenario.catalog.save({ ...conflicting, rootPath: conflictingDirectory });
  await vi.waitFor(
    () => {
      expect(incident()?.state).toBe('resolved');
      expect(workspaceSync.view('conflicting').revision).toBeGreaterThan(0);
    },
    { timeout: 5000 },
  );
  expect(bytesAtHead('conflicting')).toBe('conflicting');
}, 15000);
