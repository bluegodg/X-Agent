import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ModelTraceEvent } from '../../adapters/harness/types.js';
import type { CoordinatorModelOperation } from '../../kernel/coordinator/types.js';

/** Private provider traffic for the coordinator. Keep large prompts out of the business database. */
export class CoordinatorModelLog {
  private readonly directory: string;
  private pending: Promise<void> = Promise.resolve();
  private directoryReady = false;
  private reportedFailure = false;

  constructor(dataDir: string) {
    this.directory = join(dataDir, 'coordinator-native', 'model-calls');
  }

  forTurn(operation: CoordinatorModelOperation, sessionId: string, turnId: string) {
    return (event: ModelTraceEvent): void => {
      const timestamp = new Date().toISOString();
      const line = JSON.stringify({ timestamp, operation, sessionId, turnId, ...event }) + '\n';
      this.pending = this.pending
        .then(async () => {
          if (!this.directoryReady) {
            await mkdir(this.directory, { recursive: true, mode: 0o700 });
            this.directoryReady = true;
          }
          const file = join(this.directory, timestamp.slice(0, 10) + '.jsonl');
          await appendFile(file, line, { mode: 0o600 });
          this.reportedFailure = false;
        })
        .catch((error: NodeJS.ErrnoException) => {
          this.directoryReady = false;
          if (!this.reportedFailure)
            process.stderr.write(`Coordinator model log write failed (${error.code ?? 'unknown'}).\n`);
          this.reportedFailure = true;
        });
    };
  }

  flush(): Promise<void> {
    return this.pending;
  }
}
