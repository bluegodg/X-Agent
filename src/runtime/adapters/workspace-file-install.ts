import { constants } from 'node:fs';
import { copyFile, link } from 'node:fs/promises';

/** Publish a verified temporary file without replacing a newly created destination. */
export async function installNewWorkspaceFile(temporary: string, destination: string): Promise<void> {
  try {
    await link(temporary, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Windows exFAT reports EISDIR when both paths are regular files.
    if (!['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM', 'EMLINK', 'EISDIR'].includes(code ?? '')) throw error;
    await copyFile(temporary, destination, constants.COPYFILE_EXCL);
  }
}
