import type { WorkerSessionStatus, WorkerStart } from './types.js';

/** A missing native observation or a failed observer must never affect the running Agent. */
export async function observeWorkerSession(
  emit: WorkerStart['onSessionStatus'],
  read: () => WorkerSessionStatus | undefined,
): Promise<void> {
  if (!emit) return;
  try {
    const status = read();
    if (status) await emit(status);
  } catch {
    // The previous successful observation retains its own timestamp.
  }
}
