import { lstat, mkdir, readFile, realpath, readdir, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve, dirname, sep } from 'node:path';

function contains(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
/** Resolve every existing component; a symlink cannot extend the configured grant. */
export async function scopedPath(root: string, path: string, writing = false): Promise<string> {
  const base = await realpath(root);
  const target = resolve(base, path);
  if (!contains(base, target)) throw new Error('Path is outside authorized root');
  let ancestor = target;
  while (true) {
    try {
      const actual = await realpath(ancestor);
      if (!contains(base, actual)) throw new Error('Symlink leaves authorized root');
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !writing) throw error;
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
  return target;
}
export async function scopedRead(root: string, path: string): Promise<string> {
  const target = await scopedPath(root, path);
  const info = await lstat(target);
  if (!info.isFile() || info.size > 1_000_000) throw new Error('Read requires a file of at most 1MB');
  return readFile(target, 'utf8');
}
export async function scopedWrite(
  root: string,
  path: string,
  text: string,
): Promise<{ path: string; bytes: number }> {
  if (Buffer.byteLength(text) > 1_000_000) throw new Error('Artifact exceeds 1MB');
  const target = await scopedPath(root, path, true);
  await mkdir(dirname(target), { recursive: true });
  await scopedPath(root, path, true); // check newly created parents, before write
  await writeFile(target, text, { encoding: 'utf8', flag: 'wx' });
  return { path: target, bytes: Buffer.byteLength(text) };
}
export async function scopedList(root: string, path = '.'): Promise<string[]> {
  const target = await scopedPath(root, path);
  return (await readdir(target, { withFileTypes: true }))
    .slice(0, 200)
    .map((e) => e.name + (e.isDirectory() ? '/' : ''));
}
