import { createHash } from 'node:crypto';
import {
  MemoryCoreHttpError,
  TencentMemoryCoreAdapter,
  type TencentMemoryCoreConfig,
} from '../../../memory/tencent.js';
import { MemoryWriteNotApplied, type MemoryCorePort } from '../../../kernel/memory/ports.js';

// Connection setup failed before request bytes were sent. Socket resets and request timeouts are ambiguous.
function failedToConnect(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every(failedToConnect);
  const code = (error as NodeJS.ErrnoException).code;
  return (
    [
      'ECONNREFUSED',
      'ENOTFOUND',
      'EAI_AGAIN',
      'ENETUNREACH',
      'EHOSTUNREACH',
      'UND_ERR_CONNECT_TIMEOUT',
    ].includes(code ?? '') || failedToConnect(error.cause)
  );
}

/** MA only: SDK/private HTTP stays outside the kernel; logical identity remains stable. */
export class TencentGenerationAdapter implements MemoryCorePort {
  private adapters = new Map<string, TencentMemoryCoreAdapter>();
  constructor(private readonly config: TencentMemoryCoreConfig) {}
  private forGeneration(id: string): TencentMemoryCoreAdapter {
    let adapter = this.adapters.get(id);
    if (!adapter) {
      const suffix = createHash('sha256').update(id).digest('hex').slice(0, 24);
      adapter = new TencentMemoryCoreAdapter({
        ...this.config,
        logicalAgentId: `${this.config.logicalAgentId}--generation-${suffix}`,
      });
      this.adapters.set(id, adapter);
    }
    return adapter;
  }
  async health() {
    const health = await this.forGeneration('health-only').health();
    return { available: health.available, keywordIndex: health.ftsAvailable === true };
  }
  async add(generationId: string, sessionId: string, content: string) {
    try {
      return await this.forGeneration(generationId).add(sessionId, content);
    } catch (error) {
      const refused =
        error instanceof MemoryCoreHttpError &&
        [401, 403, 404, 405, 413, 415, 422, 429].includes(error.status);
      if (refused || failedToConnect(error))
        throw new MemoryWriteNotApplied('Core did not accept the write', { cause: error });
      throw error;
    }
  }
  query(generationId: string, sessionId: string) {
    return this.forGeneration(generationId).query(sessionId);
  }
  search(generationId: string, query: string) {
    return this.forGeneration(generationId).search(query);
  }
  deleteSession(generationId: string, sessionId: string) {
    return this.forGeneration(generationId).deleteSession(sessionId);
  }
}
