import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KernelDatabase } from '../../src/runtime/storage/database.js';
import { acquireHostLease } from '../../src/host/lease.js';
import { backupKernelState, restoreKernelState } from '../../scripts/kernel-backup.js';
import { ArtifactStore } from '../../src/runtime/adapters/artifacts.js';
import { runtimeConfig } from '../../src/runtime/config.js';
import { createRuntime } from '../../src/runtime/composition.js';
import { createRuntimeHttp } from '../../src/runtime/http.js';
import { HostModelSettings } from '../../src/runtime/model-settings.js';
import type { ArtifactRef } from '../../src/kernel/shared/ports.js';

const dirs: string[] = [];
const databases: KernelDatabase[] = [];
afterEach(async () => {
  databases.splice(0).forEach((db) => db.close());
  for (const directory of dirs.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-next-backup-'));
  dirs.push(root);
  const dataDir = join(root, 'state');
  await mkdir(dataDir);
  const db = new KernelDatabase(join(dataDir, 'kernel.sqlite'));
  databases.push(db);
  db.repository('metadata').save({ id: 'identity', agentId: 'backup-test-agent', ownerId: 'owner' } as {
    id: string;
  });
  await mkdir(join(dataDir, 'execution-journal'));
  await writeFile(
    join(dataDir, 'execution-journal', 'run.json'),
    JSON.stringify({ state: 'running', session: 'native-reference' }),
  );
  return { root, dataDir, db, destination: join(root, 'backup'), activationDir: join(root, 'activation') };
}
describe('quiescent kernel snapshot and restore', () => {
  it('includes committed WAL pages and native journals, verifies hashes, and restores into a fresh state', async () => {
    const f = await fixture();
    await mkdir(join(f.dataDir, 'owner-access'));
    await writeFile(join(f.dataDir, 'owner-access', 'local-owner.key'), 'private-test-key');
    f.db.repository('metadata').save({ id: 'last-wal-record' });
    const manifest = await backupKernelState(f);
    expect(manifest.databases.map((d) => d.path)).toContain('state/kernel.sqlite');
    const copied = new DatabaseSync(join(f.destination, 'state', 'kernel.sqlite'), { readOnly: true });
    expect(copied.prepare("SELECT id FROM metadata WHERE id='last-wal-record'").get()?.id).toBe(
      'last-wal-record',
    );
    copied.close();
    expect(manifest.files.some((file) => file.path.endsWith('run.json'))).toBe(true);
    expect(manifest.files.some((file) => file.path.endsWith('host.lock'))).toBe(false);
    expect(manifest.files.some((file) => file.path.includes('owner-access'))).toBe(false);
    const target = join(f.root, 'restored');
    await restoreKernelState({ source: f.destination, dataDir: target, activationDir: f.activationDir });
    const restored = new DatabaseSync(join(target, 'kernel.sqlite'), { readOnly: true });
    expect(restored.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
    expect(restored.prepare("SELECT id FROM metadata WHERE id='last-wal-record'").get()).toBeTruthy();
    restored.close();
    expect(JSON.parse(await readFile(join(target, 'execution-journal', 'run.json'), 'utf8')).session).toBe(
      'native-reference',
    );
  });
  it('refuses a running Host and overlapping destinations, leaving its real state untouched', async () => {
    const f = await fixture();
    const release = await acquireHostLease(f.dataDir);
    try {
      await expect(backupKernelState(f)).rejects.toThrow(/Another Host/);
    } finally {
      await release();
    }
    await expect(backupKernelState({ ...f, destination: join(f.dataDir, 'backup') })).rejects.toThrow(
      /separate/,
    );
    expect(f.db.repository('metadata').get('identity')).toBeTruthy();
  });
  it.each(['/', '\\'])('restores Router and device model settings from a manifest with %s separators', async (separator) => {
    const options = await fixture();
    const defaults = { provider: 'deepseek', model: 'deepseek-flash' };
    const routerModel = { provider: 'anthropic', model: 'claude-haiku-4-5' };
    const target = { nodeId: 'sample-laptop', harness: 'pi' } as const;
    const settings = new HostModelSettings(defaults, options.dataDir);
    settings.save({ selection: routerModel, apiKey: 'synthetic-router-backup' });
    settings.save({ selection: defaults, apiKey: 'synthetic-device-backup' }, target);
    for (const name of [
      'local-owner.key',
      'browser.sqlite',
      'browser.sqlite-wal',
      'model-settings.json.old.tmp',
    ])
      await writeFile(join(options.dataDir, 'owner-access', name), 'synthetic-private-record');
    const manifest = await backupKernelState(options);
    expect(manifest.files.map((item) => item.path).filter((path) => path.includes('owner-access'))).toEqual([
      'state/owner-access/model-settings.json',
    ]);
    for (const file of [...manifest.files, ...manifest.databases]) file.path = file.path.replaceAll('/', separator);
    await writeFile(join(options.destination, 'manifest.json'), JSON.stringify(manifest));
    const dataDir = join(options.root, 'restored');
    const restoredManifest = await restoreKernelState({ ...options, source: options.destination, dataDir });
    expect(restoredManifest.files.map(file => file.path)).toContain('state/owner-access/model-settings.json');
    const restored = new HostModelSettings(defaults, dataDir);
    expect(restored.router()).toEqual({ ...routerModel, apiKey: 'synthetic-router-backup' });
    expect(restored.worker(target)).toEqual({ ...defaults, apiKey: 'synthetic-device-backup' });
    expect(restored.worker({ ...target, nodeId: 'other' })).toBeUndefined();
  });
  it('refuses ambiguous, duplicate and non-relative manifest names before opening a restore destination', async () => {
    const f = await fixture();
    const manifest = await backupKernelState(f);
    const restore = { source: f.destination, dataDir: join(f.root, 'unused'), activationDir: f.activationDir };
    const database = manifest.databases[0]!;
    const file = manifest.files[0]!;
    for (const path of [
      file.path, database.path.replaceAll('/', '\\'), 'manifest.json', '..\\record', '/state/record',
      'state\\..\\record', 'state//record', 'C:\\state\\record',
    ]) {
      await writeFile(join(f.destination, 'manifest.json'), JSON.stringify({
        ...manifest, files: [...manifest.files, { ...file, path }],
      }));
      await expect(restoreKernelState(restore)).rejects.toThrow(/duplicate|unsafe/i);
    }
    await expect(readFile(join(restore.dataDir, 'kernel.sqlite'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
  it('refuses a linked directory in a snapshot before restoring files', async () => {
    const f = await fixture();
    await backupKernelState(f);
    await symlink(f.dataDir, join(f.destination, 'state', 'linked'), 'junction');
    await expect(restoreKernelState({
      source: f.destination, dataDir: join(f.root, 'unused'), activationDir: f.activationDir,
    })).rejects.toThrow(/symbolic links/);
  });
  it('detects checksum corruption and refuses to overwrite an occupied restore destination', async () => {
    const f = await fixture();
    await backupKernelState(f);
    const target = join(f.root, 'occupied');
    await mkdir(target);
    await writeFile(join(target, 'keep.txt'), 'preserve');
    await expect(
      restoreKernelState({ source: f.destination, dataDir: target, activationDir: f.activationDir }),
    ).rejects.toThrow(/new or empty/);
    expect(await readFile(join(target, 'keep.txt'), 'utf8')).toBe('preserve');
    await writeFile(join(f.destination, 'state', 'execution-journal', 'run.json'), 'tampered');
    await expect(
      restoreKernelState({
        source: f.destination,
        dataDir: join(f.root, 'restore'),
        activationDir: f.activationDir,
      }),
    ).rejects.toThrow(/checksum/);
  });
  it('captures an external artifact root explicitly and requires one on restore', async () => {
    const f = await fixture();
    const artifactRoot = join(f.root, 'artifacts');
    await mkdir(artifactRoot);
    await writeFile(join(artifactRoot, 'proof.txt'), 'verified result');
    const records = f.db.repository<ArtifactRef>('artifacts');
    const store = new ArtifactStore(artifactRoot, records, { next: () => 'published' });
    const artifact = await store.put('task', 'assignment', 'proof.txt', 'original published bytes');
    expect(records.get(artifact.id)?.location).toBe('task/assignment/published');
    // Restore a pre-upgrade record as well, whose location was the original absolute path.
    records.save(artifact);
    const manifest = await backupKernelState({ ...f, artifactRoot });
    expect(manifest.externalArtifacts).toBe(true);
    await expect(
      restoreKernelState({
        source: f.destination,
        dataDir: join(f.root, 'restore1'),
        activationDir: f.activationDir,
      }),
    ).rejects.toThrow(/artifact root/);
    const restoredArtifacts = join(f.root, 'new-artifacts');
    await restoreKernelState({
      source: f.destination,
      dataDir: join(f.root, 'restore2'),
      activationDir: f.activationDir,
      artifactRoot: restoredArtifacts,
    });
    expect(await readFile(join(restoredArtifacts, 'proof.txt'), 'utf8')).toBe('verified result');
    await rm(artifactRoot, { recursive: true });
    const config = runtimeConfig({
      X_AGENT_ID: 'backup-test-agent',
      X_AGENT_OWNER_ID: 'owner',
      X_AGENT_TOKEN: 'isolated-artifact-owner',
      X_AGENT_NEXT_DATA_DIR: join(f.root, 'restore2'),
      X_AGENT_ACTIVATION_DIR: f.activationDir,
      X_AGENT_NEXT_ARTIFACT_ROOT: restoredArtifacts,
      X_AGENT_READ_ROOT: join(f.root, 'input'),
    });
    const host = await createRuntime(config);
    const api = createRuntimeHttp(host.api, config.token);
    try {
      const reply = await api.inject({
        method: 'GET',
        url: '/v1/artifacts/' + artifact.id,
        headers: { authorization: 'Bearer ' + config.token },
      });
      expect(reply.statusCode, reply.body).toBe(200);
      expect(reply.body).toBe('original published bytes');
    } finally {
      await api.close();
      await host.api.close();
    }
  });
  it('preserves project lock files, opaque database names and sidecars in both source and restored projects', async () => {
    const f = await fixture(),
      project = join('codex-workspaces', 'task', 'node-demo');
    const files = {
      'host.lock': JSON.stringify({ pid: process.pid, processInstance: 'other-app', nonce: 'other-app' }),
      'example.sqlite': 'example fixture, not a managed database',
      'reference.sqlite-wal': 'ordinary project material',
      'reference.sqlite-shm': 'ordinary project material sidecar',
    };
    await mkdir(join(f.dataDir, project), { recursive: true });
    for (const [name, content] of Object.entries(files))
      await writeFile(join(f.dataDir, project, name), content);
    const manifest = await backupKernelState(f);
    const target = join(f.root, 'restored');
    await restoreKernelState({ source: f.destination, dataDir: target, activationDir: f.activationDir });
    for (const [name, content] of Object.entries(files)) {
      expect(manifest.files.some((file) => file.path === 'state/codex-workspaces/task/node-demo/' + name)).toBe(true);
      for (const folder of [f.dataDir, target])
        expect(await readFile(join(folder, project, name), 'utf8')).toBe(content);
    }
  });
  it('snapshots the journals in registered default and explicitly configured node state directories', async () => {
    const f = await fixture();
    f.db.repository('nodes').save({ id: 'pc' });
    const nestedNodes = [join(f.dataDir, 'node-pc'), join(f.dataDir, 'devices', 'custom')];
    for (const nodeDir of nestedNodes) {
      await mkdir(nodeDir, { recursive: true });
      const journal = new DatabaseSync(join(nodeDir, 'node-journal.sqlite'));
      try {
        journal.exec('CREATE TABLE commands(id TEXT PRIMARY KEY)');
      } finally {
        journal.close();
      }
    }
    const options = { ...f, nodeDataDirs: [nestedNodes[1]] };
    const release = await acquireHostLease(nestedNodes[1]);
    try {
      await expect(backupKernelState(options)).rejects.toThrow(/Another Host/);
    } finally {
      await release();
    }
    const manifest = await backupKernelState(options);
    expect(manifest.databases.map((entry) => entry.path)).toEqual(
      expect.arrayContaining([
        'state/node-pc/node-journal.sqlite',
        'state/devices/custom/node-journal.sqlite',
      ]),
    );
  });
  it('refuses an active nested execution node and excludes unlisted snapshot files on restore', async () => {
    const f = await fixture();
    const nested = join(f.dataDir, 'node-pc');
    const release = await acquireHostLease(nested);
    try {
      await expect(backupKernelState(f)).rejects.toThrow(/Another Host/);
    } finally {
      await release();
    }
    await backupKernelState(f);
    await writeFile(
      join(f.destination, 'state', 'execution-journal', 'unlisted.json'),
      'unexpected native execution',
    );
    await expect(
      restoreKernelState({
        source: f.destination,
        dataDir: join(f.root, 'restore'),
        activationDir: f.activationDir,
      }),
    ).rejects.toThrow(/manifest/);
  });
});
