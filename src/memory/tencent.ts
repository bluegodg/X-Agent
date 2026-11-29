export interface TencentMemoryCoreConfig {
  baseUrl: string;
  ownerId: string;
  logicalAgentId: string;
  teamId?: string;
  serviceId?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface CoreConversation {
  id: string;
  content: string;
  session_id?: string;
}

export class MemoryCoreHttpError extends Error {
  constructor(readonly status: number) {
    super(`MemoryCore HTTP ${status}`);
  }
}

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('MemoryCore returned an invalid object');
  return value as Record<string, unknown>;
}

function conversations(value: unknown): CoreConversation[] {
  const data = record(value);
  if (!Array.isArray(data.messages)) throw new Error('MemoryCore response is missing messages');
  return data.messages.map((item: unknown) => {
    const message = record(item);
    if (typeof message.id !== 'string' || typeof message.content !== 'string')
      throw new Error('MemoryCore returned an invalid L0 message');
    const result: CoreConversation = { id: message.id, content: message.content };
    if (typeof message.session_id === 'string') result.session_id = message.session_id;
    return result;
  });
}

/** Only this adapter holds the private Core endpoint and its service credential. */
export class TencentMemoryCoreAdapter {
  private readonly config: TencentMemoryCoreConfig;
  private readonly baseUrl: string;
  private readonly http: typeof fetch;

  constructor(config: TencentMemoryCoreConfig) {
    const url = new URL(config.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Error('MemoryCore URL must be HTTP(S), without embedded credentials');
    if (!config.ownerId || !config.logicalAgentId)
      throw new Error('MemoryCore requires a fixed owner and logical Agent');
    this.config = config;
    this.baseUrl = config.baseUrl.replace(/\/$/, '');
    this.http = config.fetch ?? fetch;
  }

  private headers(sessionId?: string): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-tdai-service-id': this.config.serviceId ?? 'x-agent',
      'x-tdai-user-id': this.config.ownerId,
      'x-tdai-agent-id': this.config.logicalAgentId,
      'x-tdai-team-id': this.config.teamId ?? `private-${this.config.ownerId}`,
      'x-tdai-session-id': sessionId ?? 'x-agent-recall',
    };
    if (this.config.apiKey) headers.authorization = `Bearer ${this.config.apiKey}`;
    return headers;
  }

  private async post(path: string, body: Record<string, unknown>, sessionId?: string): Promise<unknown> {
    const response = await this.http(`${this.baseUrl}${path}`, {
      method: 'POST',
      // Keep the transport outcome tied to the one endpoint that received the write.
      ...(path === '/v3/conversation/add' && { redirect: 'manual' as const }),
      headers: this.headers(sessionId),
      body: JSON.stringify({
        ...body,
        user_id: this.config.ownerId,
        agent_id: this.config.logicalAgentId,
        team_id: this.config.teamId ?? `private-${this.config.ownerId}`,
      }),
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 8_000),
    });
    if (!response.ok) throw new MemoryCoreHttpError(response.status);
    const envelope = record(await response.json());
    if (envelope.code !== 0 && envelope.code !== 200)
      throw new Error(`MemoryCore API failure (${String(envelope.code)})`);
    return envelope.data;
  }

  async health(): Promise<{ available: boolean; ftsAvailable: boolean | null }> {
    const response = await this.http(`${this.baseUrl}/health`, {
      headers: this.headers(),
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 8_000),
    });
    if (!response.ok) return { available: false, ftsAvailable: null };
    const data = record(await response.json());
    const stores =
      data.stores && typeof data.stores === 'object' ? (data.stores as Record<string, unknown>) : undefined;
    return {
      available: true,
      ftsAvailable: typeof stores?.ftsAvailable === 'boolean' ? stores.ftsAvailable : null,
    };
  }

  async add(sessionId: string, content: string): Promise<string[]> {
    if (content.length > 8_192) throw new Error('Memory projection exceeds Core message limit');
    const data = record(
      await this.post(
        '/v3/conversation/add',
        { session_id: sessionId, messages: [{ role: 'user', content }] },
        sessionId,
      ),
    );
    if (!Array.isArray(data.accepted_ids) || data.accepted_ids.some((id: unknown) => typeof id !== 'string'))
      throw new Error('MemoryCore response is missing accepted IDs');
    return data.accepted_ids as string[];
  }

  async query(sessionId: string): Promise<CoreConversation[]> {
    return conversations(
      await this.post('/v3/conversation/query', { session_id: sessionId, limit: 100, offset: 0 }, sessionId),
    );
  }

  async search(query: string): Promise<CoreConversation[]> {
    if (!query.trim()) return [];
    return conversations(
      await this.post('/v3/conversation/search', { query: query.slice(0, 2_048), limit: 20 }),
    );
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.post('/v3/conversation/delete', { session_ids: [sessionId] }, sessionId);
  }
}
