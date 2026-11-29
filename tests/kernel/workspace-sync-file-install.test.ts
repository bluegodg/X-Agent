import { createHash } from 'node:crypto';
import type * as NativeFiles from 'node:fs/promises';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { installSyncFile } from '../../src/runtime/node/workspace-sync-files.js';

// The same tests can run on a real exFAT volume via X_AGENT_WORKSPACE_SYNC_TEST_ROOT.
const edge = vi.hoisted(() => ({ linkError: undefined as string | undefined }));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof NativeFiles>();
  return {
    ...fs,
    link: async (...args: Parameters<typeof fs.link>) => {
      if (edge.linkError) throw Object.assign(new Error('Hard links unavailable'), { code: edge.linkError });
      await fs.link(...args);
    },
  };
});
let root: string;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
beforeEach(async () => {
  const base = process.env.X_AGENT_WORKSPACE_SYNC_TEST_ROOT ?? tmpdir();
  await mkdir(base, { recursive: true });
  root = await mkdtemp(join(base, 'xagent-sync-install-'));
});
afterEach(async () => {
  edge.linkError = undefined;
  await rm(root, { recursive: true, force: true });
});

it('installs a verified multi-block file on the actual destination volume', async () => {
  const blocks = [Buffer.alloc(8192, 1), Buffer.alloc(8192, 2), Buffer.alloc(991, 3)];
  const bytes = Buffer.concat(blocks);
  const pieces = blocks.map(hash);
  await installSyncFile(
    root,
    'editor-note.bin',
    hash(bytes),
    pieces,
    undefined,
    async (piece) => blocks[pieces.indexOf(piece)]!,
  );
  expect(await readdir(root)).toEqual(['editor-note.bin']);
  expect(await readFile(join(root, 'editor-note.bin'))).toEqual(bytes);
});

it.each(['EISDIR', 'ENOTSUP'])(
  'leaves a concurrent file untouched when hard links fail with %s',
  async (code) => {
    edge.linkError = code;
    const name = 'editor-note.txt',
      expected = Buffer.from('verified cloud version');
    await expect(
      installSyncFile(root, name, hash(expected), undefined, undefined, async () => {
        await writeFile(join(root, name), 'concurrent local edit', { flag: 'wx' });
        return expected;
      }),
    ).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readFile(join(root, name), 'utf8')).toBe('concurrent local edit');
    expect(await readdir(root)).toEqual([name]);
  },
);

it('leaves a concurrent file untouched via the real filesystem publication path', async () => {
  const name = 'created-while-downloading.txt',
    bytes = Buffer.from('cloud');
  await expect(
    installSyncFile(root, name, hash(bytes), undefined, undefined, async () => {
      await writeFile(join(root, name), 'human', { flag: 'wx' });
      return bytes;
    }),
  ).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await readFile(join(root, name), 'utf8')).toBe('human');
  expect(await readdir(root)).toEqual([name]);
});

it('discards an interrupted or corrupt staged download before publishing any destination', async () => {
  const first = Buffer.from('first block'),
    tail = Buffer.from('second block');
  await expect(
    installSyncFile(
      root,
      'fresh.bin',
      hash(Buffer.concat([first, tail])),
      [hash(first), hash(tail)],
      undefined,
      async (piece) => (piece === hash(first) ? first : Buffer.from('bad bytes')),
    ),
  ).rejects.toThrow('校验失败');
  await expect(lstat(join(root, 'fresh.bin'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readdir(root)).toEqual([]);
});
