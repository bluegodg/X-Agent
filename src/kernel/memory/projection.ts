import { MemoryWriteNotApplied, type MemoryDependencies } from './ports.js';
import { KnowledgeStore } from './knowledge.js';
import { projectionMarker } from './gateway.js';
import {
  asMemoryRef,
  type MemoryFact,
  type ProjectionGeneration,
  type ProjectionOperation,
} from './types.js';

/** MP is a durable projection state machine. Backend effects occur outside UnitOfWork. */
export class ProjectionMaintenance {
  private flushing = false;
  constructor(
    private readonly deps: MemoryDependencies,
    private readonly knowledge: KnowledgeStore,
  ) {}
  ensureActive(): ProjectionGeneration {
    const state = this.knowledge.state();
    if (state.activeGenerationId) {
      const current = this.deps.repositories.generations.get(state.activeGenerationId);
      if (current) return current;
    }
    return this.deps.uow.run(() => {
      const generation: ProjectionGeneration = {
        id: this.deps.ids.next(),
        revision: 1,
        state: 'active',
        sourceRevision: state.sourceRevision,
        snapshot: this.knowledge.currentFacts().map(asMemoryRef),
        createdAt: this.deps.clock.now(),
        activatedAt: this.deps.clock.now(),
      };
      this.deps.repositories.generations.save(generation);
      this.deps.repositories.state.save({
        ...state,
        revision: (state.revision ?? 0) + 1,
        activeGenerationId: generation.id,
      });
      return generation;
    });
  }
  factChanged(current: MemoryFact, previous?: MemoryFact): void {
    const generation = this.ensureActive();
    if (current.active) this.queue(generation.id, current);
    if (previous)
      for (const op of this.deps.repositories.projections
        .list()
        .filter(
          (p) => p.factId === previous.id && p.factVersion === previous.version && p.kind === 'upsert',
        )) {
        if (op.state === 'queued')
          this.deps.repositories.projections.save({
            ...op,
            revision: (op.revision ?? 0) + 1,
            state: 'obsolete',
          });
        else this.queueCleanup(op);
      }
  }
  requestRebuild(replaceUncertain = true): ProjectionGeneration {
    const state = this.knowledge.state();
    const existing = this.deps.repositories.generations
      .list()
      .find((g) => g.state === 'building' && g.sourceRevision === state.sourceRevision);
    if (existing) {
      if (!replaceUncertain) return existing;
      const unconfirmed = this.deps.repositories.projections
        .list()
        .some((op) => op.generationId === existing.id && op.state === 'uncertain' && op.error);
      if (!unconfirmed) return existing;
    }
    return this.deps.uow.run(() => {
      if (existing)
        this.deps.repositories.generations.save({
          ...existing,
          revision: (existing.revision ?? 0) + 1,
          state: 'stale',
        });
      const facts = this.knowledge.currentFacts();
      const generation: ProjectionGeneration = {
        id: this.deps.ids.next(),
        revision: 1,
        state: 'building',
        sourceRevision: state.sourceRevision,
        snapshot: facts.map(asMemoryRef),
        createdAt: this.deps.clock.now(),
      };
      this.deps.repositories.generations.save(generation);
      for (const fact of facts) this.queue(generation.id, fact);
      return generation;
    });
  }
  private queue(generationId: string, fact: MemoryFact): void {
    const id = `${generationId}:${fact.id}@${fact.version}:upsert`;
    if (this.deps.repositories.projections.get(id)) return;
    const content = JSON.stringify({
      x_agent_memory: {
        generationId,
        factId: fact.id,
        version: fact.version,
        sourceRefs: fact.sourceRefs,
        operationId: id,
      },
      key: fact.key,
      text: fact.text,
    });
    if (content.length > 8192) throw new Error('Encoded memory exceeds Core projection limit');
    this.deps.repositories.projections.save({
      id,
      revision: 1,
      generationId,
      kind: 'upsert',
      factId: fact.id,
      factVersion: fact.version,
      sessionId: `memory-${fact.id}-v${fact.version}`,
      content,
      state: 'queued',
      acceptedIds: [],
      attempts: 0,
      createdAt: this.deps.clock.now(),
      updatedAt: this.deps.clock.now(),
    });
  }
  private queueCleanup(original: ProjectionOperation): void {
    const id = `${original.id}:cleanup`;
    if (this.deps.repositories.projections.get(id)) return;
    this.deps.repositories.projections.save({
      ...original,
      id,
      revision: 1,
      kind: 'cleanup',
      state: 'queued',
      acceptedIds: [],
      attempts: 0,
      createdAt: this.deps.clock.now(),
      updatedAt: this.deps.clock.now(),
    });
  }
  async flush(): Promise<void> {
    if (this.flushing || !this.deps.core) return;
    this.flushing = true;
    try {
      const health = await this.deps.core.health().catch(() => ({ available: false, keywordIndex: false }));
      if (!health.available || !health.keywordIndex) {
        this.deps.feedback?.report({
          key: 'memory:core:health',
          source: 'Memory',
          code: 'MEMORY_CORE_UNAVAILABLE',
          state: 'degraded',
          severity: 'warning',
          audience: 'owner',
          message: '长期记忆后端暂不可用，已保留本地有效记忆和待同步记录。',
          impact: '现有任务可使用本地事实继续；增强检索和后端同步暂未完成。',
          next: '系统会自动检查并恢复同步；持续不可用时请检查记忆服务。',
        });
        return;
      }
      this.deps.feedback?.resolve('memory:core:health', '长期记忆后端已恢复，系统正在核对并继续同步。');
      this.ensureActive();
      const memoryState = this.knowledge.state();
      if (memoryState.rebuildRequested) this.requestRebuild(false);
      const building = this.deps.repositories.generations
        .list()
        .filter((generation) => generation.state === 'building');
      const validationReserve = building.length ? 1 : 0;
      const operations = this.deps.repositories.projections.list();
      // Resume after the previous bounded batch, including across a Host restart.
      const cursor = memoryState.projectionCursor;
      const start = operations.findIndex((op) => op.id === cursor) + 1;
      let budget = 8;
      let lastAttempted: string | undefined;
      for (let offset = 0; offset < operations.length && budget > validationReserve; offset++) {
        const original = operations[(start + offset) % operations.length];
        if (['confirmed', 'obsolete', 'cleaned'].includes(original.state)) continue;
        let op = this.deps.repositories.projections.get(original.id)!;
        if (['confirmed', 'obsolete', 'cleaned'].includes(op.state)) continue;
        lastAttempted = op.id;
        budget--;
        const generation = this.deps.repositories.generations.get(op.generationId);
        if (!generation) continue;
        const fact = this.knowledge.get(op.factId);
        if (
          op.kind === 'upsert' &&
          (!fact?.active ||
            fact.version !== op.factVersion ||
            ['retired', 'stale', 'failed'].includes(generation.state))
        ) {
          if (op.state !== 'queued') this.queueCleanup(op);
          this.deps.repositories.projections.save({
            ...op,
            state: 'obsolete',
            revision: (op.revision ?? 0) + 1,
          });
          this.deps.feedback?.resolve(`memory:projection:${op.id}`, '该版记忆投影已退役。');
          continue;
        }
        try {
          if (op.kind === 'cleanup') {
            await this.deps.core.deleteSession(op.generationId, op.sessionId);
            op = { ...op, state: 'cleaned', attempts: op.attempts + 1 };
          } else {
            if (op.state === 'queued') {
              op = {
                ...op,
                state: 'uncertain',
                attempts: op.attempts + 1,
                revision: (op.revision ?? 0) + 1,
                error: undefined,
              };
              this.deps.repositories.projections.save(op);
              const acceptedIds = await this.deps.core.add(op.generationId, op.sessionId, op.content);
              op = { ...op, state: 'accepted', acceptedIds, revision: (op.revision ?? 0) + 1 };
              this.deps.repositories.projections.save(op);
            }
            const messages = await this.deps.core.query(op.generationId, op.sessionId);
            if (
              messages.some(
                (m) => m.content === op.content && (!op.acceptedIds.length || op.acceptedIds.includes(m.id)),
              )
            )
              op = { ...op, state: 'confirmed' };
          }
          this.deps.repositories.projections.save({
            ...op,
            revision: (op.revision ?? 0) + 1,
            updatedAt: this.deps.clock.now(),
            error: op.state === 'uncertain' ? 'Core write not yet found during readback' : undefined,
          });
          if (['confirmed', 'cleaned', 'obsolete'].includes(op.state))
            this.deps.feedback?.resolve(`memory:projection:${op.id}`, '记忆同步操作已核对完成。');
          else
            this.deps.feedback?.report({
              key: `memory:projection:${op.id}`,
              source: 'Memory',
              code: 'MEMORY_PROJECTION_AWAITING_CONFIRMATION',
              state: 'waiting',
              severity: 'info',
              audience: 'owner',
              operationId: op.id,
              message:
                op.state === 'accepted'
                  ? '记忆后端已受理同步，但实际存储事实尚未核对完成。'
                  : '记忆写入是否送达仍未知，后端暂未查到这条记录。',
              impact: '本地有效事实可继续使用；这项后端同步尚不能宣称完成。',
              next:
                op.state === 'accepted'
                  ? '系统会继续读取后端核对，无需重复提交同一条记忆。'
                  : '系统会继续核对。若持续查不到，可在设置的「查找记忆」中点「重建检索」，从本地事实建立新投影。',
            });
        } catch (error) {
          const latest = this.deps.repositories.projections.get(op.id)!;
          const notApplied =
            error instanceof MemoryWriteNotApplied &&
            latest.kind === 'upsert' &&
            latest.state === 'uncertain';
          this.deps.repositories.projections.save({
            ...latest,
            revision: (latest.revision ?? 0) + 1,
            state: notApplied ? 'queued' : latest.state,
            error: notApplied
              ? 'Core write not applied; queued for retry'
              : 'Core effect unavailable or uncertain; reconciliation retained',
            updatedAt: this.deps.clock.now(),
          });
          this.deps.feedback?.report({
            key: `memory:projection:${op.id}`,
            source: 'Memory',
            code: 'MEMORY_PROJECTION_RETRY',
            state: 'retrying',
            severity: 'warning',
            audience: 'owner',
            operationId: op.id,
            message: notApplied
              ? '记忆写入未被后端接收，已重新排队。'
              : '一项记忆同步尚未确认完成，待处理记录已保存。',
            impact: '本地有效事实仍然保留；系统不会把未知写入当作成功或盲目重放。',
            next: notApplied
              ? '系统会在后续维护时再次提交。'
              : '系统将继续核对后端记录。若写入结果长期未知，可在设置的「查找记忆」中点「重建检索」。',
          });
        }
      }
      if (budget === validationReserve && lastAttempted && lastAttempted !== cursor) {
        const state = this.knowledge.state();
        this.deps.repositories.state.save({
          ...state,
          revision: (state.revision ?? 0) + 1,
          projectionCursor: lastAttempted,
        });
      }
      for (const generation of building) {
        if (budget <= 0) break;
        budget -= await this.validateAndActivate(generation, budget);
      }
    } finally {
      this.flushing = false;
    }
  }
  private async validateAndActivate(generation: ProjectionGeneration, budget: number): Promise<number> {
    if (!this.deps.core || this.deps.repositories.generations.get(generation.id)?.state !== 'building')
      return 0;
    if (this.knowledge.state().sourceRevision !== generation.sourceRevision) {
      this.deps.repositories.generations.save({
        ...generation,
        state: 'stale',
        revision: (generation.revision ?? 0) + 1,
      });
      return 0;
    }
    const ops = this.deps.repositories.projections
      .list()
      .filter((op) => op.generationId === generation.id && op.kind === 'upsert');
    if (ops.length !== generation.snapshot.length || ops.some((op) => op.state !== 'confirmed')) return 0;
    let checked = 0;
    try {
      for (let index = generation.validationCursor ?? 0; index < generation.snapshot.length; index++) {
        if (checked >= budget) return checked;
        const ref = generation.snapshot[index]!;
        const fact = this.knowledge.get(ref.id);
        if (!fact?.active || fact.version !== ref.version) return checked;
        const hits = await this.deps.core.search(generation.id, fact.key);
        checked++;
        if (
          hits.some((hit) => {
            const m = projectionMarker(hit.content);
            return !m || m.generationId !== generation.id;
          })
        )
          throw new Error('Core generation isolation is not established');
        if (
          !hits.some((hit) => {
            const m = projectionMarker(hit.content);
            return m?.factId === ref.id && m.version === ref.version;
          })
        )
          return checked;
        generation = { ...generation, validationCursor: index + 1 };
        this.deps.repositories.generations.save(generation);
      }
      this.deps.uow.run(() => {
        const state = this.knowledge.state();
        if (state.sourceRevision !== generation.sourceRevision) {
          this.deps.repositories.generations.save({
            ...generation,
            state: 'stale',
            revision: (generation.revision ?? 0) + 1,
          });
          return;
        }
        const previous = state.activeGenerationId
          ? this.deps.repositories.generations.get(state.activeGenerationId)
          : undefined;
        if (previous) {
          this.deps.repositories.generations.save({
            ...previous,
            state: 'retired',
            revision: (previous.revision ?? 0) + 1,
          });
          for (const op of this.deps.repositories.projections
            .list()
            .filter((p) => p.generationId === previous.id && p.kind === 'upsert' && p.state !== 'obsolete'))
            this.queueCleanup(op);
        }
        this.deps.repositories.generations.save({
          ...generation,
          state: 'active',
          revision: (generation.revision ?? 0) + 1,
          activatedAt: this.deps.clock.now(),
        });
        this.deps.repositories.state.save({
          ...state,
          revision: (state.revision ?? 0) + 1,
          activeGenerationId: generation.id,
          rebuildRequested: false,
        });
        for (const old of this.deps.repositories.generations.list())
          if (old.id === generation.id || old.state === 'failed')
            this.deps.feedback?.resolve(`memory:generation:${old.id}`, '新的记忆检索投影已核对并启用。');
      });
    } catch (error) {
      this.deps.repositories.generations.save({
        ...generation,
        state: 'failed',
        revision: (generation.revision ?? 0) + 1,
        error: String(error),
      });
      this.deps.feedback?.report({
        key: `memory:generation:${generation.id}`,
        source: 'Memory',
        code: 'MEMORY_REBUILD_FAILED',
        state: 'failed',
        severity: 'error',
        audience: 'owner',
        requiresAction: true,
        operationId: generation.id,
        message: '记忆检索投影重建未通过核对，系统没有切换到这个投影。',
        impact: '有效事实仍按原有边界保留；这次重建没有完成。',
        next: '请检查记忆服务后重新发起重建；新的投影核对通过后会恢复。',
      });
    }
    return checked;
  }
}
