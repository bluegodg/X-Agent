import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { listBoundedFiles } from './files.js';
import type { DurableStore } from '../communication/index.js';

export interface DirectoryObservation {
  id: string;
  kind: 'file_changed';
  path: string;
  sourceRef: string;
  contentHash: string;
  observedAt: string;
}
export interface DirectoryObserverOptions {
  id: string;
  root: string;
  store: DurableStore;
  onObservation: (event: DirectoryObservation) => Promise<void>;
  extensions?: string[];
  maximumBytes?: number;
}

/** Pollable observation connector. It presents facts; Router decides whether work exists. */
export class DirectoryObserver {
  private scanning = false;
  constructor(private readonly options: DirectoryObserverOptions) {}

  async scan(): Promise<number> {
    if (this.scanning) return 0;
    this.scanning = true;
    let count = 0;
    try {
      const files = await listBoundedFiles(this.options.root, {
        extensions: this.options.extensions ?? ['.md', '.txt', '.csv', '.json'],
      });
      for (const file of files) {
        if ((await stat(file)).size > (this.options.maximumBytes ?? 1_000_000)) continue;
        const content = await readFile(file);
        const hash = createHash('sha256').update(content).digest('hex');
        const key = `${this.options.id}:${file}`;
        const previous = this.options.store.get<{ hash: string; revision: number }>(
          'connector.directory',
          key,
        );
        if (previous?.hash === hash) continue;
        const revision = (previous?.revision ?? 0) + 1;
        const event: DirectoryObservation = {
          id: createHash('sha256').update(`${key}:${revision}:${hash}`).digest('hex'),
          kind: 'file_changed',
          path: file,
          sourceRef: `file:${file}#sha256=${hash}`,
          contentHash: hash,
          observedAt: new Date().toISOString(),
        };
        // Handler uses event.id for durable deduplication. Only checkpoint accepted observations.
        await this.options.onObservation(event);
        this.options.store.put('connector.directory', key, { hash, revision });
        count++;
      }
    } finally {
      this.scanning = false;
    }
    return count;
  }
}
