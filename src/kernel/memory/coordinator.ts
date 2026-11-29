import type { AuthorizationScope, Principal } from '../shared/ports.js';
import type { MemoryBindingPort, MemoryDependencies } from './ports.js';
import { MemoryGateway, factVisible } from './gateway.js';
import {
  asMemoryRef,
  type DeliveryStatus,
  type DisclosurePlan,
  type DisclosureProposal,
  type LearningProposal,
  type MemoryRef,
  type RecallRequest,
  type RecallResult,
} from './types.js';

const uniqueRefs = (refs: MemoryRef[]): MemoryRef[] => [
  ...new Map(refs.map((ref) => [`${ref.id}@${ref.version}`, ref])).values(),
];

function audienceAllowed(
  grant: AuthorizationScope & { policyAllowsDelivery?: boolean },
  audience: string[],
  ownerId: string,
): boolean {
  if (grant.policyAllowsDelivery === false) return false;
  return (
    audience.every((recipient) => recipient === ownerId) ||
    (grant.allowExternal &&
      audience.every(
        (recipient) => grant.allowedPeers.includes(recipient) || grant.allowedAudience.includes(recipient),
      ))
  );
}

/** Q is the only Worker-facing memory boundary; it owns delivery and disclosure records. */
export class TaskMemoryCoordinator {
  constructor(
    private readonly deps: MemoryDependencies,
    readonly gateway: MemoryGateway,
    private readonly bindings?: MemoryBindingPort,
  ) {}
  submitLearning(proposal: LearningProposal) {
    return this.gateway.submitCandidate(proposal);
  }
  deliveries() {
    return this.deps.repositories.deliveries.list();
  }
  disclosures() {
    return this.deps.repositories.disclosures.list();
  }
  disclosure(id: string) {
    return this.deps.repositories.disclosures.get(id);
  }
  candidates() {
    return this.deps.repositories.candidates.list();
  }
  invalidations() {
    return this.deps.repositories.invalidations.list();
  }
  bindRouterContext(deliveryIds: string[], taskId: string): void {
    if (!taskId.trim()) throw new Error('Router context requires an actual Task binding');
    this.deps.uow.run(() => {
      for (const id of new Set(deliveryIds)) {
        const delivery = this.deps.repositories.deliveries.get(id);
        if (!delivery || delivery.role !== 'router' || delivery.requesterId !== this.deps.identity.agentId)
          throw new Error('Only actual Router recall records can be bound as decision context');
        if (delivery.taskId && delivery.taskId !== taskId)
          throw new Error('Router recall is already bound to another Task');
        if (delivery.taskId === taskId) continue;
        this.deps.repositories.deliveries.save({
          ...delivery,
          taskId,
          revision: (delivery.revision ?? 0) + 1,
        });
      }
    });
  }
  retireRouterContext(taskId: string, principal: Principal, decisionId: string): void {
    if (
      !principal.verified ||
      principal.kind !== 'owner' ||
      principal.id !== this.deps.identity.ownerId ||
      !decisionId.trim()
    )
      throw new Error('Verified owner context review required');
    this.deps.uow.run(() => {
      for (const delivery of this.deliveries().filter(
        (item) => item.taskId === taskId && item.role === 'router' && !item.contextRetiredAt,
      ))
        this.deps.repositories.deliveries.save({
          ...delivery,
          revision: (delivery.revision ?? 0) + 1,
          contextRetiredAt: this.deps.clock.now(),
          contextRetiredBy: principal.id,
          contextRetirementDecisionId: decisionId,
        });
    });
  }
  /** Retire only actually invalidated Router bindings; the application schedules their refresh. */
  retireInvalidatedRouterContext(taskId: string, deliveryIds: string[]): string[] {
    if (!taskId.trim()) throw new Error('Router context requires an actual Task binding');
    return this.deps.uow.run(() => {
      const retired: string[] = [];
      for (const id of new Set(deliveryIds)) {
        const delivery = this.deps.repositories.deliveries.get(id);
        if (!delivery || delivery.role !== 'router' || delivery.taskId !== taskId)
          throw new Error('Invalidated Router context must belong to this Task');
        if (delivery.contextRetiredAt) continue;
        const invalid = delivery.refs.some((ref) => !this.gateway.knowledge.referenceUsable(ref));
        if (!invalid) throw new Error('Current Router memory cannot be retired as invalidated context');
        this.deps.repositories.deliveries.save({
          ...delivery,
          revision: (delivery.revision ?? 0) + 1,
          contextRetiredAt: this.deps.clock.now(),
          contextRetiredBy: this.deps.identity.agentId,
          contextRetirementReason:
            'Referenced memory changed or was withdrawn; refresh under existing Task authorization',
        });
        retired.push(id);
      }
      return retired;
    });
  }
  async prepareRecall(request: RecallRequest): Promise<RecallResult> {
    const authorization = this.bindings?.authorizeRecall(request) ?? request.authorization;
    const result = await this.gateway.recall({ ...request, authorization });
    let latest: AuthorizationScope;
    try {
      latest = this.bindings?.authorizeRecall({ ...request, authorization }) ?? authorization;
    } catch {
      latest = { ...authorization, allowMemory: false };
    }
    const audience = request.audience?.filter((id) => id !== this.deps.identity.agentId) ?? [];
    const external = audience.some((id) => id !== this.deps.identity.ownerId);
    const stillAllowed =
      latest.allowMemory &&
      (!external || latest.allowExternal) &&
      (!audience.length ||
        audience.every(
          (id) =>
            latest.allowedAudience.includes(id) ||
            latest.allowedPeers.includes(id) ||
            id === this.deps.identity.ownerId,
        ));
    const delivery = this.deps.repositories.deliveries.get(result.deliveryId)!;
    if (!stillAllowed) {
      this.deps.repositories.deliveries.save({
        ...delivery,
        revision: (delivery.revision ?? 0) + 1,
        status: 'denied',
        refs: [],
      });
      return { ...result, status: 'denied', items: [] };
    }
    if (latest.id !== delivery.authorizationId || latest.revision !== delivery.authorizationRevision)
      this.deps.repositories.deliveries.save({
        ...delivery,
        revision: (delivery.revision ?? 0) + 1,
        authorizationId: latest.id,
        authorizationRevision: latest.revision,
      });
    return result;
  }
  recordDelivery(
    id: string,
    status: Exclude<DeliveryStatus, 'prepared' | 'denied'>,
    evidenceRef?: string,
  ): void {
    const delivery = this.deps.repositories.deliveries.get(id);
    if (!delivery || delivery.status === 'denied') throw new Error('Unknown or denied memory delivery');
    this.deps.repositories.deliveries.save({
      ...delivery,
      revision: (delivery.revision ?? 0) + 1,
      status,
      evidence: [...delivery.evidence, { status, at: this.deps.clock.now(), evidenceRef }],
    });
  }
  async reuse(
    request: RecallRequest,
    deliveryId: string,
    currentVersions = false,
    alreadyPresent?: ReadonlyMap<string, number>,
  ): Promise<RecallResult> {
    const previous = this.deps.repositories.deliveries.get(deliveryId);
    if (!previous || previous.status === 'denied') throw new Error('Original delivery is unavailable');
    const grant = this.bindings?.authorizeRecall(request) ?? request.authorization;
    const internal = !request.audience?.length;
    const audience = request.audience?.length
      ? request.audience.filter((recipient) => recipient !== this.deps.identity.agentId)
      : [request.executionRecipientId];
    const items = previous.refs.flatMap((ref) => {
      const fact = this.gateway.knowledge.get(ref.id);
      return fact &&
        (currentVersions || fact.version === ref.version) &&
        alreadyPresent?.get(fact.id) !== fact.version &&
        factVisible(fact, audience, internal)
        ? [{ key: fact.key, text: fact.text, ref: asMemoryRef(fact) }]
        : [];
    });
    if (items.length !== previous.refs.length && !currentVersions) return this.prepareRecall(request);
    // No backend recall needed for an unchanged context; its original provenance remains explicit.
    const id = this.deps.ids.next();
    const external = !internal && audience.some((recipient) => recipient !== this.deps.identity.ownerId);
    const allowed =
      grant.allowMemory &&
      (!external || grant.allowExternal) &&
      (internal ||
        audience.every(
          (recipient) =>
            grant.allowedAudience.includes(recipient) ||
            grant.allowedPeers.includes(recipient) ||
            recipient === this.deps.identity.ownerId,
        ));
    this.deps.repositories.deliveries.save({
      ...previous,
      id,
      revision: 1,
      requesterId: request.requesterId,
      role: request.role,
      taskId: request.taskId,
      assignmentId: request.assignmentId,
      sessionId: request.sessionId,
      executionRecipientId: request.executionRecipientId,
      audience,
      purpose: request.purpose,
      query: request.query,
      authorizationId: grant.id,
      authorizationRevision: grant.revision,
      status: allowed ? 'prepared' : 'denied',
      refs: allowed ? items.map((i) => i.ref) : [],
      reusedFrom: deliveryId,
      createdAt: this.deps.clock.now(),
      evidence: [],
    });
    return {
      deliveryId: id,
      items: allowed ? items : [],
      status: allowed ? 'prepared' : 'denied',
      degraded: previous.degraded,
    };
  }
  prepareDisclosure(proposal: DisclosureProposal): DisclosurePlan {
    if (!proposal.recipientIds.length || !proposal.purpose.trim() || !proposal.text.trim())
      throw new Error('Disclosure requires actual audience, purpose and text');
    const recipients = [...new Set(proposal.recipientIds)];
    const grant =
      this.bindings?.authorizeDisclosure(
        proposal.taskId,
        proposal.assignmentId,
        recipients,
        proposal.purpose,
      ) ?? proposal.authorization;
    const deliveries = this.deps.repositories.deliveries.list();
    let lineage = deliveries.filter(
      (d) =>
        proposal.derivedFromDeliveryIds?.includes(d.id) ||
        (d.taskId === proposal.taskId && d.role === 'router' && !d.contextRetiredAt),
    );
    if (proposal.workerOrigin || proposal.assignmentId) {
      // Free-form Worker text may paraphrase any supplied memory: never rely on substring matching.
      lineage = [
        ...lineage,
        ...deliveries.filter(
          (d) =>
            d.taskId === proposal.taskId &&
            d.role !== 'router' &&
            (proposal.assignmentId
              ? d.assignmentId === proposal.assignmentId
              : proposal.sessionId
                ? d.sessionId === proposal.sessionId
                : true),
        ),
      ];
    }
    const refs = uniqueRefs([
      ...(proposal.memoryRefs ?? []),
      ...lineage.flatMap((d) => d.refs),
      ...proposal.sourceRefs
        .filter((ref) => ref.kind === 'memory')
        .map((ref) => ({ id: ref.id, version: ref.version ?? 0, sourceRefs: [] })),
    ]);
    const audience = recipients.filter((recipient) => recipient !== this.deps.identity.agentId);
    let reason: string | undefined;
    if (!audienceAllowed(grant, audience, this.deps.identity.ownerId))
      reason = 'Actual audience is outside the existing disclosure grant';
    for (const ref of refs) {
      const fact = this.gateway.knowledge.get(ref.id);
      if (!fact || !this.gateway.knowledge.referenceUsable(ref)) {
        reason = 'Memory reference is stale; prepare a fresh brief';
        break;
      }
      ref.sourceRefs = [
        ...(this.gateway.knowledge.versions(ref.id).find((version) => version.version === ref.version)
          ?.sourceRefs ?? fact.sourceRefs),
      ];
      if (!factVisible(fact, audience, false)) {
        reason = 'Memory is not shareable with every actual recipient';
        break;
      }
    }
    const plan: DisclosurePlan = {
      id: this.deps.ids.next(),
      revision: 1,
      taskId: proposal.taskId,
      assignmentId: proposal.assignmentId,
      requesterId: proposal.requesterId,
      recipientIds: recipients,
      purpose: proposal.purpose,
      text: proposal.text,
      contentHash: this.deps.hash(proposal.text),
      sourceRefs: [...proposal.sourceRefs],
      memoryRefs: refs,
      collaborationId: proposal.collaborationId,
      authorizationId: grant.id,
      authorizationRevision: grant.revision,
      state: reason ? 'needs_decision' : 'prepared',
      reason,
      createdAt: this.deps.clock.now(),
      deliveryEvidence: [],
    };
    this.deps.repositories.disclosures.save(plan);
    return plan;
  }
  approveDisclosure(id: string, principal: Principal, decisionId: string): DisclosurePlan {
    if (
      !principal.verified ||
      principal.kind !== 'owner' ||
      principal.id !== this.deps.identity.ownerId ||
      !decisionId.trim()
    )
      throw new Error('Verified owner decision required');
    return this.deps.uow.run(() => {
      const plan = this.deps.repositories.disclosures.get(id);
      if (!plan) throw new Error('Disclosure not found');
      if (plan.state === 'cancelled') throw new Error('Cancelled disclosure cannot be approved');
      if (plan.rejectionId) throw new Error('Rejected disclosure cannot be approved; prepare a new proposal');
      if (plan.approvalId === decisionId && plan.state !== 'needs_decision') return plan;
      if (plan.contentHash !== this.deps.hash(plan.text))
        throw new Error('Disclosure content changed after preparation');
      for (const ref of plan.memoryRefs) {
        const fact = this.gateway.knowledge.get(ref.id);
        if (!fact || !this.gateway.knowledge.referenceUsable(ref))
          throw new Error('Disclosure references changed; prepare a new owner decision');
      }
      const next: DisclosurePlan = {
        ...plan,
        revision: (plan.revision ?? 0) + 1,
        state: 'prepared',
        reason: undefined,
        approvalId: decisionId,
        approvedBy: principal.id,
      };
      this.deps.repositories.disclosures.save(next);
      return next;
    });
  }
  rejectDisclosure(id: string, principal: Principal, decisionId: string): DisclosurePlan {
    if (
      !principal.verified ||
      principal.kind !== 'owner' ||
      principal.id !== this.deps.identity.ownerId ||
      !decisionId.trim()
    )
      throw new Error('Verified owner decision required');
    return this.deps.uow.run(() => {
      const plan = this.deps.repositories.disclosures.get(id);
      if (!plan) throw new Error('Disclosure not found');
      if (plan.state === 'cancelled') return plan;
      if (plan.rejectionId === decisionId) return plan;
      if (plan.state === 'delivered')
        throw new Error('A delivered disclosure cannot be retroactively rejected');
      const next: DisclosurePlan = {
        ...plan,
        revision: (plan.revision ?? 0) + 1,
        state: 'failed',
        reason: 'Owner rejected this disclosure',
        rejectionId: decisionId,
        rejectedBy: principal.id,
        deliveryEvidence: [
          ...plan.deliveryEvidence,
          { at: this.deps.clock.now(), stage: 'owner_rejected', evidenceRef: decisionId },
        ],
      };
      this.deps.repositories.disclosures.save(next);
      this.deps.feedback?.report({
        key: `memory:disclosure:${id}`,
        source: 'Q',
        code: 'DISCLOSURE_REJECTED',
        state: 'failed',
        severity: 'warning',
        audience: 'both',
        requiresAction: true,
        taskId: plan.taskId,
        assignmentId: plan.assignmentId,
        operationId: id,
        message: '一项对外发送没有获得许可，已取消这次发送。',
        impact: '相关材料没有因此送达；依赖它的协作或交付尚未完成。',
        next: '中控需要改用已授权材料、重新拟定发送方案，或明确结束这项协作。',
      });
      return next;
    });
  }
  readyDisclosure(id: string): DisclosurePlan | undefined {
    const plan = this.deps.repositories.disclosures.get(id);
    if (!plan) throw new Error('Disclosure not found');
    if (['needs_decision', 'failed', 'cancelled'].includes(plan.state)) return undefined;
    let reason: string | undefined;
    let currentPlan = plan;
    if (plan.contentHash !== this.deps.hash(plan.text))
      reason = 'Disclosure content differs from the persisted authorization';
    const audience = plan.recipientIds.filter((recipient) => recipient !== this.deps.identity.agentId);
    for (const ref of plan.memoryRefs) {
      const fact = this.gateway.knowledge.get(ref.id);
      if (!fact || !this.gateway.knowledge.referenceUsable(ref)) {
        reason = 'Memory changed before disclosure delivery';
        break;
      }
      if (!plan.approvalId && !factVisible(fact, audience, false)) {
        reason = 'Memory audience changed before delivery';
        break;
      }
    }
    if (this.bindings) {
      const grant = this.bindings.authorizeDisclosure(
        plan.taskId,
        plan.assignmentId,
        plan.recipientIds,
        plan.purpose,
        !!plan.approvalId && plan.approvedBy === this.deps.identity.ownerId,
      );
      if (!audienceAllowed(grant, audience, this.deps.identity.ownerId))
        reason = 'Disclosure authorization changed before delivery';
      else if (grant.id !== plan.authorizationId || grant.revision !== plan.authorizationRevision) {
        currentPlan = {
          ...plan,
          revision: (plan.revision ?? 0) + 1,
          authorizationId: grant.id,
          authorizationRevision: grant.revision,
        };
        this.deps.repositories.disclosures.save(currentPlan);
      }
    }
    if (reason) {
      this.deps.repositories.disclosures.save({
        ...plan,
        revision: (plan.revision ?? 0) + 1,
        state: 'needs_decision',
        reason,
      });
      return undefined;
    }
    return currentPlan;
  }
  holdDisclosure(id: string, reason: string): DisclosurePlan {
    const plan = this.deps.repositories.disclosures.get(id);
    if (!plan) throw new Error('Disclosure not found');
    if (['delivered', 'failed', 'cancelled'].includes(plan.state)) return plan;
    if (plan.state === 'needs_decision' && plan.reason === reason) return plan;
    const next = { ...plan, revision: (plan.revision ?? 0) + 1, state: 'needs_decision' as const, reason };
    this.deps.repositories.disclosures.save(next);
    return next;
  }
  /** A local delivery limitation is not an authorization request or a transport receipt. */
  failUnsentDisclosure(id: string, reason: string): DisclosurePlan {
    const plan = this.deps.repositories.disclosures.get(id);
    if (!plan) throw new Error('Disclosure not found');
    if (['delivered', 'failed', 'cancelled'].includes(plan.state)) return plan;
    if (plan.deliveryEvidence.some((item) => ['enqueued', 'native_execution_admitted'].includes(item.stage)))
      throw new Error('An already issued disclosure requires its actual execution outcome');
    const next: DisclosurePlan = {
      ...plan,
      revision: (plan.revision ?? 0) + 1,
      state: 'failed',
      reason,
      deliveryEvidence: [
        ...plan.deliveryEvidence,
        { at: this.deps.clock.now(), stage: 'local_capacity_failed' },
      ],
    };
    this.deps.repositories.disclosures.save(next);
    return next;
  }
  /** Withdraw an unsent plan without pretending that an owner rejected or approved it. */
  cancelDisclosure(id: string, reason: string): DisclosurePlan {
    if (!reason.trim()) throw new Error('Disclosure cancellation requires a reason');
    return this.deps.uow.run(() => {
      const plan = this.deps.repositories.disclosures.get(id);
      if (!plan) throw new Error('Disclosure not found');
      if (['delivered', 'failed', 'cancelled'].includes(plan.state)) return plan;
      if (plan.deliveryEvidence.some((item) => item.stage === 'native_execution_admitted'))
        throw new Error('An admitted native action must be reconciled, not cancelled as an unsent message');
      const next: DisclosurePlan = {
        ...plan,
        revision: (plan.revision ?? 0) + 1,
        state: 'cancelled',
        reason,
        deliveryEvidence: [...plan.deliveryEvidence, { at: this.deps.clock.now(), stage: 'withdrawn' }],
      };
      this.deps.repositories.disclosures.save(next);
      this.deps.feedback?.resolve(
        `memory:disclosure:${id}`,
        '这项内容已不再需要，旧发送意图已撤销；已在途的递送仍以实际回执为准。',
      );
      return next;
    });
  }
  /** Explicit Owner-authored replacement is a new message, never a relabelled old memory version. */
  replaceDisclosure(
    id: string,
    principal: Principal,
    input: { text: string; memoryRefs?: Array<{ id: string; version: number }>; recipientIds?: string[] },
    decisionId: string,
  ): DisclosurePlan {
    if (
      !principal.verified ||
      principal.kind !== 'owner' ||
      principal.id !== this.deps.identity.ownerId ||
      !decisionId.trim()
    )
      throw new Error('Verified owner replacement decision required');
    if (!input.text.trim() || input.text.length > 200_000) throw new Error('Replacement body is invalid');
    return this.deps.uow.run(() => {
      const old = this.deps.repositories.disclosures.get(id);
      if (!old) throw new Error('Disclosure not found');
      if (old.state === 'cancelled') throw new Error('Cancelled disclosure cannot be replaced');
      if (old.state === 'delivered')
        throw new Error('A delivered message remains history; send a separate correction');
      const prior = this.deps.repositories.disclosures
        .list()
        .find((plan) => plan.replacesDisclosureId === id && plan.approvalId === decisionId);
      if (prior) return prior;
      if (old.supersededByDisclosureId) throw new Error('Disclosure already has a reviewed replacement');
      const recipients = [...new Set(input.recipientIds ?? old.recipientIds)];
      if (!recipients.length || recipients.some((recipient) => !old.recipientIds.includes(recipient)))
        throw new Error('Replacement cannot expand the original audience');
      const memoryRefs = uniqueRefs(
        (input.memoryRefs ?? []).map((ref) => {
          const fact = this.gateway.knowledge.get(ref.id);
          if (!fact?.active || fact.version !== ref.version)
            throw new Error('Replacement requires explicitly chosen current memory versions');
          return asMemoryRef(fact);
        }),
      );
      const grant = this.bindings?.authorizeDisclosure(
        old.taskId,
        undefined,
        recipients,
        'Owner-reviewed replacement',
      ) ?? {
        id: old.authorizationId,
        revision: old.authorizationRevision,
        actorId: principal.id,
        readScopes: [],
        writeScopes: [],
        allowedPeers: recipients,
        allowedAudience: recipients,
        allowMemory: true,
        allowExternal: true,
        allowRetention: false,
        allowedNodes: [],
      };
      const permitted = audienceAllowed(grant, recipients, this.deps.identity.ownerId);
      const next: DisclosurePlan = {
        id: this.deps.ids.next(),
        revision: 1,
        taskId: old.taskId,
        requesterId: principal.id,
        recipientIds: recipients,
        purpose: 'Owner-reviewed replacement',
        text: input.text,
        contentHash: this.deps.hash(input.text),
        sourceRefs: [{ id: `owner-replacement:${decisionId}`, kind: 'source' }],
        memoryRefs,
        collaborationId: old.collaborationId,
        authorizationId: grant.id,
        authorizationRevision: grant.revision,
        state: permitted ? 'prepared' : 'needs_decision',
        reason: permitted ? undefined : 'Current policy still requires a disclosure decision',
        createdAt: this.deps.clock.now(),
        deliveryEvidence: [
          { at: this.deps.clock.now(), stage: 'owner_reviewed_replacement', evidenceRef: decisionId },
        ],
        approvalId: decisionId,
        approvedBy: principal.id,
        replacesDisclosureId: old.id,
      };
      this.deps.repositories.disclosures.save(next);
      this.deps.repositories.disclosures.save({
        ...old,
        revision: (old.revision ?? 0) + 1,
        state: 'failed',
        supersededByDisclosureId: next.id,
        reason: `Superseded by reviewed message ${next.id}`,
        deliveryEvidence: [
          ...old.deliveryEvidence,
          { at: this.deps.clock.now(), stage: 'owner_replaced', evidenceRef: decisionId },
        ],
      });
      return next;
    });
  }
  /** Private native execution admission must precede every corresponding completion fact. */
  recordIssuedDisclosure(id: string, admissionRef: string): DisclosurePlan {
    if (!admissionRef.trim() || admissionRef.length > 500)
      throw new Error('A native disclosure admission reference is required');
    const persisted = this.deps.repositories.disclosures.get(id);
    if (
      !persisted ||
      persisted.state === 'delivered' ||
      persisted.state === 'failed' ||
      persisted.state === 'cancelled' ||
      persisted.deliveryEvidence.some((item) =>
        ['native_execution_received', 'native_execution_failed'].includes(item.stage),
      )
    )
      throw new Error('Only a currently authorized disclosure may be admitted for execution');
    const plan = this.readyDisclosure(id);
    if (!plan || ['delivered', 'failed', 'cancelled'].includes(plan.state))
      throw new Error('Only a currently authorized disclosure may be admitted for execution');
    const elsewhere = this.deps.repositories.disclosures
      .list()
      .some(
        (other) =>
          other.id !== id &&
          other.deliveryEvidence.some(
            (evidence) =>
              evidence.stage === 'native_execution_admitted' && evidence.evidenceRef === admissionRef,
          ),
      );
    if (elsewhere) throw new Error('Native admission is already bound to another disclosure');
    if (
      plan.deliveryEvidence.some(
        (evidence) => evidence.stage === 'native_execution_admitted' && evidence.evidenceRef !== admissionRef,
      )
    )
      throw new Error('Disclosure is already admitted for another native call');
    if (
      plan.deliveryEvidence.some(
        (evidence) => evidence.stage === 'native_execution_admitted' && evidence.evidenceRef === admissionRef,
      )
    )
      return plan;
    const next: DisclosurePlan = {
      ...plan,
      revision: (plan.revision ?? 0) + 1,
      deliveryEvidence: [
        ...plan.deliveryEvidence,
        {
          at: this.deps.clock.now(),
          stage: 'native_execution_admitted',
          evidenceRef: admissionRef,
        },
      ],
    };
    this.deps.repositories.disclosures.save(next);
    return next;
  }

  /** A late actual outcome is history; it never grants a fresh send of a changed memory version. */
  confirmIssuedDisclosure(
    id: string,
    admissionRef: string,
    evidence: { stage: 'received' | 'failed' | 'unknown'; evidenceRef?: string },
  ): DisclosurePlan {
    const plan = this.deps.repositories.disclosures.get(id);
    if (
      !plan ||
      !plan.deliveryEvidence.some(
        (item) => item.stage === 'native_execution_admitted' && item.evidenceRef === admissionRef,
      )
    )
      throw new Error('Native completion has no matching previously admitted disclosure');
    const stage = `native_execution_${evidence.stage}`;
    const receiptRef = `${admissionRef}:${evidence.evidenceRef ?? ''}`;
    const prior = plan.deliveryEvidence.find(
      (item) =>
        ['native_execution_received', 'native_execution_failed'].includes(item.stage) &&
        item.evidenceRef?.startsWith(`${admissionRef}:`),
    );
    if (prior) {
      if (prior.stage !== stage || prior.evidenceRef !== receiptRef)
        throw new Error('Native disclosure outcome conflicts with a recorded completion');
      return plan;
    }
    if (plan.deliveryEvidence.some((item) => item.stage === stage && item.evidenceRef === receiptRef))
      return plan;
    const next: DisclosurePlan = {
      ...plan,
      revision: (plan.revision ?? 0) + 1,
      state:
        evidence.stage === 'received'
          ? 'delivered'
          : evidence.stage === 'failed'
            ? 'failed'
            : 'needs_decision',
      reason:
        evidence.stage === 'unknown'
          ? 'The native external call was admitted but its outcome is unknown; reconcile before retrying'
          : plan.reason,
      deliveryEvidence: [
        ...plan.deliveryEvidence,
        { at: this.deps.clock.now(), stage, evidenceRef: receiptRef },
      ],
    };
    this.deps.repositories.disclosures.save(next);
    return next;
  }

  confirmDisclosure(
    id: string,
    evidence: { stage: string; evidenceRef?: string; failed?: boolean; notify?: boolean },
  ): DisclosurePlan {
    return this.deps.uow.run(() => {
      const plan = this.deps.repositories.disclosures.get(id);
      if (!plan) throw new Error('Disclosure not found');
      // A real transport receipt remains history even when its question or grant changed in flight.
      const accepted = evidence.stage === 'received' || evidence.stage === 'transport_accepted';
      const transportOutcome =
        (accepted || evidence.failed) &&
        plan.deliveryEvidence.some((item) => item.stage === 'enqueued');
      if (plan.state === 'cancelled' && !accepted) return plan;
      if (plan.state === 'delivered' && evidence.failed) return plan;
      if ((plan.state === 'needs_decision' || plan.state === 'cancelled') && !transportOutcome)
        throw new Error('Disclosure requires an authorized decision before sending');
      if (
        plan.deliveryEvidence.some(
          (item) => item.stage === evidence.stage && item.evidenceRef === evidence.evidenceRef,
        )
      )
        return plan;
      const next: DisclosurePlan = {
        ...plan,
        revision: (plan.revision ?? 0) + 1,
        state: evidence.failed ? 'failed' : accepted ? 'delivered' : plan.state,
        deliveryEvidence: [
          ...plan.deliveryEvidence,
          { at: this.deps.clock.now(), stage: evidence.stage, evidenceRef: evidence.evidenceRef },
        ],
      };
      this.deps.repositories.disclosures.save(next);
      if (evidence.failed && evidence.notify !== false)
        this.deps.feedback?.report({
          key: `memory:disclosure:${id}`,
          source: 'Q',
          code: 'DISCLOSURE_DELIVERY_FAILED',
          state: 'failed',
          severity: 'error',
          audience: 'both',
          requiresAction: true,
          taskId: plan.taskId,
          assignmentId: plan.assignmentId,
          operationId: id,
          message: '一项已登记的对外发送未能完成。',
          impact: '相关材料不能视为已送达，等待中的工作需要重新安排。',
          next: '请核对实际递送事实，选择重试、替代方案或取消。',
        });
      else if (accepted)
        this.deps.feedback?.resolve(
          `memory:disclosure:${id}`,
          evidence.stage === 'transport_accepted' ? '私聊渠道已确认发送。'
            : '接收端已确认收信；这不代表对方已完成相关工作。',
        );
      return next;
    });
  }
}
