import { mkdtemp, mkdir, readFile, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { writeJsonAtomic } from '../../src/runtime/adapters/atomic-json.js';
import { PiInputInbox } from '../../src/adapters/harness/pi-inputs.js';
import { SessionManager } from '@earendil-works/pi-coding-agent';

it('retries transient reader locks without deleting the previously committed journal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-journal-lock-'));
  const target = join(root, 'journal.json');
  await writeJsonAtomic(target, 'old');
  let attempts = 0;
  await writeJsonAtomic(target, 'new', async (from, to) => {
    if (++attempts <= 3) {
      expect(await readFile(to, 'utf8')).toBe('old');
      throw Object.assign(new Error('Reader holds the file'), { code: 'EPERM' });
    }
    return rename(from, to);
  });
  expect(attempts).toBe(4);
  expect(await readFile(target, 'utf8')).toBe('new');
  await expect(
    writeJsonAtomic(target, 'discard', async () => {
      throw Object.assign(new Error('Disk failure'), { code: 'EIO' });
    }),
  ).rejects.toThrow('Disk failure');
  expect(await readFile(target, 'utf8')).toBe('new');
  expect(await readdir(root)).toEqual(['journal.json']);
});

it('opens a durable native input inbox beyond the Windows legacy path limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'x-agent-long-input-'));
  const directory = join(root, 'long-native-session-directory'.repeat(3), 'nested-session'.repeat(5));
  await mkdir(directory, { recursive: true });
  const manager = SessionManager.create(directory, directory);
  const sessionRef = manager.getSessionFile()!;
  expect(sessionRef.length).toBeGreaterThan(260);
  const inbox = new PiInputInbox({ taskId: 'long-task', assignmentId: 'long-run', sessionRef, manager });
  expect(inbox.enqueue({ id: 'long-input', text: 'Durable data on a long native Session path' }).stage).toBe(
    'queued',
  );
  await inbox.close();
});
