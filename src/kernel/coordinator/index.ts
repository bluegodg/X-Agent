import type {
  CoordinatorOptions,
  CoordinatorSession,
  CoordinatorTurn,
  CoordinatorTool,
  CoordinatorModelOperation,
  CoordinatorEvent,
} from './types.js';
export * from './types.js';

/** CoordinatorService owns its Session lifecycle and inbox. Task and dispatch facts belong to their respective services. */
export class CoordinatorService {
  private readonly lanes = new Map<string, Promise<unknown>>();
  private closed = false;
  constructor(private readonly options: CoordinatorOptions) {
    options.uow.run(() => {
      for (const turn of options.turns.list().filter((entry) => entry.state === 'running'))
        options.turns.save({
          ...turn,
          state: 'failed',
          error: 'Host restarted before cognitive completion; business effects remain independently recorded',
          completedAt: options.clock.now(),
        });
      for (const event of options.events.list().filter((entry) => entry.state === 'running'))
        options.events.save({
          ...event,
          state: 'pending',
          error: 'Host restarted; re-evaluate current business facts',
        });
      for (const session of options.sessions.list().filter((entry) => entry.state === 'thinking'))
        options.sessions.save({ ...session, state: 'idle', activeTurnId: undefined });
    });
  }
  get enabled(): boolean {
    return !!this.options.driver;
  }
  busy(scopeKey: string): boolean {
    return this.lanes.has(scopeKey);
  }
  snapshot() {
    const o = this.options;
    return {
      enabled: this.enabled,
      sessions: o.sessions.list(),
      turns: o.turns.list(),
      events: o.events.list(),
      actions: o.actions.list(),
    };
  }
  session(scopeKey: string, fingerprint: string): CoordinatorSession {
    const o = this.options;
    return o.uow.run(() => {
      let session = o.sessions.list().find((entry) => entry.scopeKey === scopeKey);
      if (!session) {
        session = {
          id: o.ids.next(),
          scopeKey,
          fingerprint,
          generation: 1,
          state: 'idle',
          history: [],
          createdAt: o.clock.now(),
          updatedAt: o.clock.now(),
        };
        o.sessions.save(session);
      } else if (session.fingerprint !== fingerprint)
        session = this.rotate(session, fingerprint, 'Authorization or memory context changed');
      return session;
    });
  }
  private rotate(session: CoordinatorSession, fingerprint: string, reason: string): CoordinatorSession {
    const o = this.options;
    const next: CoordinatorSession = {
      ...session,
      fingerprint,
      generation: session.generation + 1,
      nativeRef: undefined,
      state: 'idle',
      activeTurnId: undefined,
      updatedAt: o.clock.now(),
      history: [
        ...session.history,
        { generation: session.generation, nativeRef: session.nativeRef, reason, retiredAt: o.clock.now() },
      ],
    };
    o.sessions.save(next);
    return next;
  }
  async run(input: {
    scopeKey: string;
    fingerprint: string;
    key: string;
    kind: CoordinatorTurn['kind'];
    operation?: CoordinatorModelOperation;
    systemPrompt: string;
    prompt: unknown;
    tools: CoordinatorTool[];
    /** Only a valid decision can be replayed to the application as a completed turn. */
    validateOutput?(text: string): void;
    /** For turns with an explicit action tool, persist its structured decision for replay. */
    toolDecision?(): string | undefined;
    currentFingerprint(): string;
    /** The originating request may be withdrawn while it waits for this shared session. */
    isRequestCurrent?(): boolean;
    access?: CoordinatorTurn['access'];
  }): Promise<{ text: string; sessionId: string; turnId: string; nativeRef: string; generation: number }> {
    if (this.closed || !this.options.driver) throw new Error('Coordinator model is unavailable');
    const previous = this.lanes.get(input.scopeKey) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(() => this.execute(input));
    this.lanes.set(input.scopeKey, work);
    try {
      return await work;
    } finally {
      if (this.lanes.get(input.scopeKey) === work) this.lanes.delete(input.scopeKey);
    }
  }
  private async execute(input: Parameters<CoordinatorService['run']>[0]) {
    const o = this.options;
    if (this.closed) throw new Error('Coordinator closed');
    const checkRequest = () => {
      if (input.isRequestCurrent?.() === false) throw new Error('Coordinator request is no longer current');
    };
    checkRequest();
    if (input.currentFingerprint() !== input.fingerprint)
      throw new Error('Coordinator context changed before admission');
    const session = this.session(input.scopeKey, input.fingerprint);
    // A public reply uses only the material selected for its recipient. Keep its native
    // transcript on the review turn, separate from the Router's private reasoning history.
    const isolatedReply = input.kind === 'reply_review';
    const existing = o.turns
      .list()
      .find(
        (turn) =>
          turn.sessionId === session.id && turn.generation === session.generation && turn.key === input.key,
      );
    if (existing?.state === 'completed' && existing.text !== undefined && existing.nativeRef)
      return {
        text: existing.text,
        sessionId: session.id,
        turnId: existing.id,
        nativeRef: existing.nativeRef,
        generation: session.generation,
      };
    const turn: CoordinatorTurn = {
      id: existing?.id ?? o.ids.next(),
      key: input.key,
      sessionId: session.id,
      generation: session.generation,
      kind: input.kind,
      access: input.access,
      state: 'running',
      nativeRef: isolatedReply ? undefined : session.nativeRef,
      createdAt: existing?.createdAt ?? o.clock.now(),
    };
    const assertCurrent = async () => {
      checkRequest();
      const current = o.sessions.get(session.id);
      if (
        this.closed ||
        !current ||
        current.generation !== session.generation ||
        input.currentFingerprint() !== input.fingerprint
      )
        throw new Error('Coordinator context became stale');
    };
    o.uow.run(() => {
      o.turns.save(turn);
      o.sessions.save({ ...session, state: 'thinking', activeTurnId: turn.id, updatedAt: o.clock.now() });
    });
    try {
      const updates = turn.nativeRef ? await o.prepareContext?.(session, turn) : undefined;
      await assertCurrent();
      const prompt = updates?.length
        ? {
            ...(input.prompt && typeof input.prompt === 'object' && !Array.isArray(input.prompt)
              ? input.prompt
              : { request: input.prompt }),
            memoryContextUpdates: updates,
          }
        : input.prompt;
      const result = await o.driver!.run({
        sessionId: isolatedReply
          ? `coordinator-reply-${turn.id}`
          : `coordinator-${session.id}-g${session.generation}`,
        turnId: turn.id,
        operation: input.operation ?? input.kind,
        sessionRef: turn.nativeRef,
        systemPrompt: input.systemPrompt,
        prompt,
        beforeModelRequest: assertCurrent,
        tools: input.tools.map((tool) => ({
          ...tool,
          execute: async (value, signal) => {
            await assertCurrent();
            const result = await tool.execute(value, signal);
            await assertCurrent();
            return result;
          },
        })),
        onSession: async (ref) => {
          await assertCurrent();
          o.uow.run(() => {
            if (!isolatedReply)
              o.sessions.save({ ...o.sessions.get(session.id)!, nativeRef: ref, updatedAt: o.clock.now() });
            o.turns.save({ ...turn, nativeRef: ref });
          });
        },
      });
      await assertCurrent();
      const text = input.toolDecision?.() ?? result.text;
      input.validateOutput?.(text);
      o.uow.run(() => {
        o.turns.save({
          ...turn,
          state: 'completed',
          nativeRef: result.sessionRef,
          text,
          completedAt: o.clock.now(),
        });
        o.sessions.save({
          ...o.sessions.get(session.id)!,
          state: 'idle',
          activeTurnId: undefined,
          lastTurnId: turn.id,
          nativeRef: isolatedReply ? session.nativeRef : result.sessionRef,
          updatedAt: o.clock.now(),
        });
      });
      return {
        text,
        sessionId: session.id,
        turnId: turn.id,
        nativeRef: result.sessionRef,
        generation: session.generation,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      o.uow.run(() => {
        o.turns.save({
          ...o.turns.get(turn.id)!,
          state: 'failed',
          error: message,
          completedAt: o.clock.now(),
        });
        const current = o.sessions.get(session.id)!;
        if (current.generation === session.generation) {
          if (
            (!isolatedReply &&
              ((error as { code?: string })?.code === 'SESSION_UNAVAILABLE' ||
                message.includes('SESSION_UNAVAILABLE'))) ||
            input.currentFingerprint() !== input.fingerprint
          )
            this.rotate(current, input.currentFingerprint(), message);
          else
            o.sessions.save({
              ...current,
              state: 'failed',
              activeTurnId: undefined,
              updatedAt: o.clock.now(),
            });
        }
      });
      throw error;
    }
  }
  enqueue(
    input: Pick<
      CoordinatorEvent,
      'eventKey' | 'kind' | 'goalId' | 'agendaTriggers' | 'taskId' | 'reportId' | 'feedbackId'
    > & { dueAt?: string },
  ) {
    const o = this.options;
    return o.uow.run(() => {
      const previous = o.events.list().find((event) => event.eventKey === input.eventKey);
      if (previous) return previous;
      const event = {
        id: o.ids.next(),
        ...input,
        sequence: Math.max(0, ...o.events.list().map((item) => item.sequence)) + 1,
        state: 'pending' as const,
        attempts: 0,
        dueAt: input.dueAt ?? o.clock.now(),
        createdAt: o.clock.now(),
      };
      o.events.save(event);
      return event;
    });
  }
  next() {
    return this.pending()[0];
  }
  pending() {
    return this.options.events
      .list()
      .filter((event) => event.state === 'pending' && event.dueAt <= this.options.clock.now())
      .sort(
        (first, second) =>
          Number(first.kind === 'agenda_window') - Number(second.kind === 'agenda_window') ||
          first.sequence - second.sequence,
      );
  }
  nextBatch(limit = 16): CoordinatorEvent[] {
    const due = this.pending();
    const first = due[0];
    if (!first) return [];
    return (
      first.taskId
        ? due.filter(
            (event) =>
              event.taskId === first.taskId &&
              (event.kind === 'agenda_fact') === (first.kind === 'agenda_fact'),
          )
        : [first]
    ).slice(0, limit);
  }
  startEvent(id: string) {
    const event = this.options.events.get(id);
    if (!event || event.state !== 'pending') throw new Error('Coordinator event is not pending');
    const next = { ...event, state: 'running' as const, attempts: event.attempts + 1 };
    this.options.events.save(next);
    return next;
  }
  completeEvent(id: string, turnId?: string, summary?: string) {
    const event = this.options.events.get(id)!;
    this.options.events.save({
      ...event,
      state: 'completed',
      turnId,
      summary,
      completedAt: this.options.clock.now(),
      error: undefined,
    });
  }
  failEvent(id: string, error: unknown) {
    const event = this.options.events.get(id)!;
    this.options.events.save({
      ...event,
      state: event.attempts >= 3 ? 'failed' : 'pending',
      error: error instanceof Error ? error.message : String(error),
      dueAt: new Date(
        Date.parse(this.options.clock.now()) + Math.min(30000, 500 * 2 ** event.attempts),
      ).toISOString(),
    });
  }
  action(key: string) {
    return this.options.actions.list().find((entry) => entry.actionKey === key);
  }
  recordAction(action: Parameters<CoordinatorOptions['actions']['save']>[0]) {
    this.options.actions.save(action);
  }
  async close() {
    this.closed = true;
    await this.options.driver?.close();
    await Promise.allSettled([...this.lanes.values()]);
  }
}
