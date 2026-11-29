import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { PolicyService, type PolicyRule } from '../../src/kernel/policy/index.js';
import type { AuthorizationScope } from '../../src/kernel/shared/ports.js';
import { ContextConnector } from '../../src/runtime/adapters/context.js';
import { KernelDatabase } from '../../src/runtime/storage/database.js';

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'xagent-context-policy-'));
  const database = new KernelDatabase(':memory:');
  onTestFinished(async () => {
    database.close();
    await rm(directory, { recursive: true, force: true });
  });
  const policy = new PolicyService({
    identity: { ownerId: 'owner', agentId: 'assistant' }, clock: { now: () => new Date().toISOString() },
    rules: database.repository<PolicyRule>('policies'),
  });
  const reader = new ContextConnector(directory, [], (scope, resource) => policy.canRead(scope, resource));
  const grant: AuthorizationScope = {
    id: 'contact-grant', revision: 1, actorId: 'contact', readScopes: ['files:inbox'], writeScopes: [],
    allowedNodes: [], allowedPeers: [], allowedAudience: [], allowMemory: false, allowExternal: false, allowRetention: false,
  };
  policy.setRule({ id: 'private-directory', action: 'read_context', principalId: grant.actorId,
    resourcePrefix: 'files:inbox/private', effect: 'deny' }, { kind: 'owner', id: 'owner', verified: true });
  await mkdir(join(directory, 'private'));
  await mkdir(join(directory, 'published'));
  await writeFile(join(directory, 'private', 'report.txt'), 'restricted example');
  await writeFile(join(directory, 'published', 'report.txt'), 'published example');
  return { directory, reader, grant };
}

it('lists and reads only the paths granted to this external caller, including normalized paths', async () => {
  const { reader, grant } = await fixture();
  expect(await reader.list('.', grant)).toEqual(['published/']);
  expect(await reader.list('published/', grant)).toEqual(['report.txt']);
  expect(await reader.read('./published/./report.txt', grant)).toBe('published example');
  await expect(reader.list('./private/', grant)).rejects.toThrow(/not authorized/);
  await expect(reader.read('private\\report.txt', grant)).rejects.toThrow(/not authorized/);
  await expect(reader.read('published/../private/report.txt', grant)).rejects.toThrow(/not authorized/);
  const subtreeGrant = { ...grant, readScopes: ['files:inbox/published'] };
  await expect(reader.list('.', subtreeGrant)).rejects.toThrow(/not authorized/);
  expect(await reader.read('published/report.txt', subtreeGrant)).toBe('published example');
  const fileGrant = { ...grant, readScopes: ['files:inbox/published/report.txt'] };
  await expect(reader.list('published', fileGrant)).rejects.toThrow(/not authorized/);
  expect(await reader.read('published/report.txt', fileGrant)).toBe('published example');
});

it('returns the same refusal for present and absent resources before revealing any metadata without a grant', async () => {
  const { reader, grant } = await fixture();
  const noFiles = { ...grant, readScopes: [] };
  await expect(reader.list('.', noFiles)).rejects.toThrow(/not authorized/);
  const denied = /not authorized/;
  for (const path of ['published', 'absent']) {
    await expect(reader.list(path, noFiles)).rejects.toThrow(denied);
    await expect(reader.read(path + '/report.txt', noFiles)).rejects.toThrow(denied);
  }
});

it('hides a directory link whose real destination is denied by the current scope', async () => {
  const { directory, reader, grant } = await fixture();
  await symlink(join(directory, 'private'), join(directory, 'published', 'old-report'),
    process.platform === 'win32' ? 'junction' : 'dir');
  expect(await reader.list('published', grant)).toEqual(['report.txt']);
  await expect(reader.list('published/old-report', grant)).rejects.toThrow(/not authorized/);
  await expect(reader.read('published/old-report/report.txt', grant)).rejects.toThrow(/not authorized/);
  await expect(reader.read('published/old-report/missing.txt', grant)).rejects.toThrow(/not authorized/);
});
