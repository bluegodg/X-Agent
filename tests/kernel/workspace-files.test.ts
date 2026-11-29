import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LocalWorkspaceFiles } from '../../src/runtime/adapters/workspace-files.js';
import {
  MAX_WORKSPACE_FILE_BYTES,
  WorkspaceService,
  type Workspace,
  type WorkspaceFileEvidence,
} from '../../src/kernel/workspaces/index.js';
import type { Entity, Repository } from '../../src/kernel/shared/ports.js';

function repo<T extends Entity>(): Repository<T> {
  const records = new Map<string, T>();
  return {
    get: (id) => records.get(id),
    list: () => [...records.values()],
    save: (entry) => {
      records.set(entry.id, entry);
    },
    delete: (id) => {
      records.delete(id);
    },
  };
}

describe('standalone workspace access', () => {
  let root: string, allowed: string, outside: string;
  let provider: LocalWorkspaceFiles;
  let workspace: Pick<Workspace, 'rootPath' | 'access'>;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'xagent-workspaces-'));
    allowed = join(root, 'shared');
    outside = join(root, 'other');
    await Promise.all([mkdir(allowed), mkdir(outside)]);
    provider = new LocalWorkspaceFiles([allowed]);
    workspace = { rootPath: await provider.resolveRoot(join(allowed, 'project'), true), access: 'write' };
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('lists, reads and downloads unchanged binary bytes independently of any task or worker', async () => {
    await provider.execute(workspace, { kind: 'mkdir', path: '草稿' });
    const bytes = Buffer.from([0xff, 0x00, 0x80, 0x0a]);
    const path = '草稿/draft.bin';
    const saved = await provider.execute(workspace, { kind: 'write', path, data: bytes.toString('base64') });
    expect(saved).toMatchObject({ path, bytes: 4, type: 'file' });
    expect(saved.version).toMatch(/^[a-f0-9]{64}$/);
    expect(await provider.execute(workspace, { kind: 'list', path: '草稿' })).toMatchObject({
      entries: [{ kind: 'file', name: 'draft.bin', path }],
    });
    const reopened = new LocalWorkspaceFiles([allowed]);
    const stat = await reopened.execute(workspace, { kind: 'stat', path });
    expect(stat.version).toBe(saved.version);
    expect((await reopened.execute(workspace, { kind: 'read', path, version: stat.version })).data).toBe(
      bytes.toString('base64'),
    );
  });

  it('enforces create-only and refuses stale, concurrent or read-only writes', async () => {
    const path = 'draft.md';
    const original = Buffer.from('第一版').toString('base64');
    const made = await provider.execute(workspace, { kind: 'write', path, data: original });
    await expect(provider.execute(workspace, { kind: 'write', path, data: original })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    const edits = ['第二版', '另一个版本'];
    const updates = await Promise.allSettled(
      edits.map((content) =>
        new LocalWorkspaceFiles([allowed]).execute(workspace, {
          kind: 'write',
          path,
          version: made.version,
          data: Buffer.from(content).toString('base64'),
        }),
      ),
    );
    expect(
      updates.filter((update) => update.status === 'fulfilled'),
      updates.map((update) => (update.status === 'rejected' ? String(update.reason) : 'saved')).join(', '),
    ).toHaveLength(1);
    expect(updates.find((update) => update.status === 'rejected')).toMatchObject({
      reason: { code: 'CONFLICT' },
    });
    expect(edits).toContain(await readFile(join(workspace.rootPath, path), 'utf8'));
    await expect(
      provider.execute(workspace, { kind: 'read', path, version: made.version }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(
      provider.execute({ ...workspace, access: 'read' }, { kind: 'mkdir', path: 'other' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('rejects traversal, tampered registrations, escaping links and oversized files', async () => {
    await writeFile(join(outside, 'secret'), 'external');
    await symlink(outside, join(workspace.rootPath, 'escape'), 'junction');
    await expect(provider.resolveRoot(outside)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    for (const path of [
      '../other/secret',
      './secret',
      '/secret',
      'C:/secret',
      'draft:stream',
      'escape/secret',
    ]) {
      await expect(provider.execute(workspace, { kind: 'read', path })).rejects.toThrow();
    }
    await expect(
      provider.execute(workspace, { kind: 'write', path: 'escape/secret', data: '' }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await readFile(join(outside, 'secret'), 'utf8')).toBe('external');
    const large = join(workspace.rootPath, 'large.bin');
    await writeFile(large, '');
    await truncate(large, MAX_WORKSPACE_FILE_BYTES + 1);
    await expect(provider.execute(workspace, { kind: 'read', path: 'large.bin' })).rejects.toMatchObject({
      code: 'TOO_LARGE',
    });
    await expect(
      provider.execute(workspace, { kind: 'write', path: 'invalid.bin', data: '????' }),
    ).rejects.toMatchObject({ code: 'INVALID' });
  });
});

it('keeps file evidence per task in a shared workspace and refuses ambiguous selection', () => {
  const service = new WorkspaceService({
    workspaces: repo<Workspace>(),
    evidence: repo<WorkspaceFileEvidence>(),
    ids: { next: randomUUID },
    clock: { now: () => new Date().toISOString() },
  });
  const input = { nodeId: 'office', name: '项目', rootPath: '/office/project', access: 'write' as const };
  const office = service.register(input);
  expect(service.register(input).id).toBe(office.id);
  service.register({ ...input, nodeId: 'home' });
  expect(() => service.select({ name: '项目' })).toThrow(/Multiple/);
  expect(service.select({ name: '项目', nodeId: 'office' })?.id).toBe(office.id);
  expect(service.select({ previousWorkspaceId: office.id })?.id).toBe(office.id);
  expect(service.select({})).toBeUndefined();
  const record = {
    workspaceId: office.id,
    taskId: 'limits',
    assignmentId: 'first',
    kind: 'written' as const,
    path: 'drafts/比较方案.md',
  };
  const first = service.recordEvidence(record);
  expect(service.recordEvidence(record).id).toBe(first.id);
  service.recordEvidence({
    ...record,
    taskId: 'caching',
    assignmentId: 'second',
    path: 'drafts/缓存比较.md',
  });
  expect(service.evidenceFor('limits', office.id)).toEqual([first]);
  expect(service.evidenceFor('unrelated', office.id)).toEqual([]);
});
