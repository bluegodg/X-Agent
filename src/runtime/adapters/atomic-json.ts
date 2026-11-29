import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Preserve the old committed journal while Windows readers briefly deny replacement. */
export async function writeAtomicFile(target: string, content: string | Uint8Array, replace = rename): Promise<void> {
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, content, { flag: 'wx', mode: 0o600, flush: true });
    for (let attempt = 0; ; attempt++) {
      try {
        await replace(temporary, target);
        return;
      } catch (error) {
        if (
          !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '') ||
          attempt >= 12
        )
          throw error;
        await new Promise((done) => setTimeout(done, Math.min(10 * (attempt + 1), 100)));
      }
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
export { writeAtomicFile as writeJsonAtomic };
