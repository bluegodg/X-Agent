import type { AuthorizationScope, Clock, Entity, Identity, Principal, Repository } from '../shared/ports.js';

export type PolicyAction = 'request_task' | 'supply_input' | 'read_context' | 'disclose' | 'retain';
export interface PolicyRule extends Entity {
  principalId: string;
  action: PolicyAction;
  effect: 'allow' | 'ask' | 'deny';
  resourcePrefix?: string;
  recipientId?: string;
  audienceIds?: string[];
  expiresAt?: string;
}
export interface PolicyDecision {
  outcome: 'allow' | 'ask' | 'deny';
  reason: string;
  ruleId?: string;
}
/** Relationship verified by the receiving platform or set by the owner for that account. */
export type WorkRelationship = 'owner' | 'contact' | 'noncontact';
export interface TaskIntakeSettings {
  contact: PolicyRule['effect'];
  noncontact: PolicyRule['effect'];
}
const intakeSettingsId = 'policy:task-intake';
const defaultIntake: TaskIntakeSettings = { contact: 'allow', noncontact: 'deny' };

/** Shared policy facts. Individual domains retain their business authorization decisions. */
export class PolicyService {
  constructor(
    private readonly options: { identity: Identity; rules: Repository<PolicyRule>; clock: Clock; settings?: Repository<Entity & TaskIntakeSettings> },
  ) {}

  listRules(): PolicyRule[] {
    return this.options.rules.list();
  }

  taskIntakeSettings(): TaskIntakeSettings {
    const saved = this.options.settings?.get(intakeSettingsId);
    return saved ? { contact: saved.contact, noncontact: saved.noncontact } : { ...defaultIntake };
  }

  setTaskIntakeSettings(settings: TaskIntakeSettings, principal: Principal): TaskIntakeSettings {
    if (!this.isOwner(principal)) throw new Error('Only the verified owner can change policy');
    if (!settings || !['allow', 'ask', 'deny'].includes(settings.contact) || !['allow', 'ask', 'deny'].includes(settings.noncontact) ||
      Object.keys(settings).some(key => key !== 'contact' && key !== 'noncontact'))
      throw new Error('Invalid task intake settings');
    if (!this.options.settings) throw new Error('Task intake settings storage unavailable');
    this.options.settings.save({ id: intakeSettingsId, ...settings });
    return this.taskIntakeSettings();
  }

  private isOwner(principal: Principal): boolean {
    return principal.verified && principal.kind === 'owner' && principal.id === this.options.identity.ownerId;
  }

  private isOwnerRequest(principal: Principal, relationship?: WorkRelationship): boolean {
    if (principal.kind === 'human') return principal.verified && relationship === 'owner';
    return this.isOwner(principal) && (relationship === undefined || relationship === 'owner');
  }

  defaultAuthorization(input: {
    id: string;
    principal: Principal;
    audience: readonly string[];
    httpOrigins: readonly string[];
    allowedNodes: string[];
    nativeProfile: Omit<NonNullable<AuthorizationScope['nativeAgent']>, 'trust'>;
  }): AuthorizationScope {
    const { ownerId, agentId } = this.options.identity;
    const { principal, audience } = input;
    const isOwner = this.isOwner(principal);
    const privateOwner = isOwner && audience.every(id => id === agentId || id === ownerId);
    return {
      id: input.id,
      revision: 1,
      actorId: principal.id,
      readScopes: privateOwner ? ['files:inbox', ...input.httpOrigins.map((origin) => `http:${origin}`)] : [],
      writeScopes: ['artifacts'],
      allowMemory: privateOwner,
      allowRetention: privateOwner,
      allowExternal: !privateOwner,
      allowedPeers: isOwner ? [] : [principal.id],
      allowedAudience: audience.filter((id) => id !== agentId),
      allowedNodes: input.allowedNodes,
      nativeAgent: { ...input.nativeProfile, trust: 'trusted-native' },
    };
  }

  setRule(rule: PolicyRule, principal: Principal): PolicyRule {
    if (!this.isOwner(principal))
      throw new Error('Only the verified owner can change policy');
    if (
      !rule.id ||
      !rule.principalId ||
      !['request_task', 'supply_input', 'read_context', 'disclose', 'retain'].includes(rule.action) ||
      !['allow', 'ask', 'deny'].includes(rule.effect) ||
      (rule.expiresAt !== undefined && !Number.isFinite(Date.parse(rule.expiresAt)))
    )
      throw new Error('Invalid policy rule');
    this.options.rules.save(rule);
    return rule;
  }

  requestTask(principal: Principal, relationship?: WorkRelationship): PolicyDecision {
    if (!principal.verified) return { outcome: 'deny', reason: 'Unverified request identity' };
    if (this.isOwnerRequest(principal, relationship))
      return { outcome: 'allow', reason: 'Verified owner instruction' };
    if (principal.id === this.options.identity.ownerId) return { outcome: 'deny', reason: 'Unverified owner identity' };
    const explicit = this.explicit(this.matching(principal.id, 'request_task'));
    if (explicit) return explicit;
    if (principal.kind === 'human' && (relationship === 'contact' || relationship === 'noncontact'))
      return { outcome: this.taskIntakeSettings()[relationship], reason: 'Task intake setting: ' + relationship };
    return { outcome: 'ask', reason: 'No prior authorization covers this request' };
  }

  canSupplyInput(
    principal: Principal,
    task: { requesterId: string; authorization: AuthorizationScope },
    relationship?: WorkRelationship,
    answersRequestedMaterial = false,
  ): boolean {
    if (this.isOwnerRequest(principal, relationship)) return true;
    if (principal.id === this.options.identity.ownerId) return false;
    const explicit = this.explicit(this.matching(principal.id, 'supply_input'));
    if (explicit && explicit.outcome !== 'allow') return false;
    if (principal.kind === 'human' && relationship && !answersRequestedMaterial &&
      principal.id !== task.requesterId && explicit?.outcome !== 'allow') return false;
    return (
      principal.verified &&
      (answersRequestedMaterial || principal.id === task.requesterId ||
        task.authorization.allowedPeers.includes(principal.id))
    );
  }

  disclosure(
    scope: AuthorizationScope,
    recipientId: string,
    audienceIds: string[],
    resource?: string,
  ): PolicyDecision {
    const rules = this.matching(scope.actorId, 'disclose').filter(
      (rule) =>
        (!rule.recipientId || rule.recipientId === recipientId) &&
        (!rule.resourcePrefix ||
          (resource ? this.covers(rule.resourcePrefix, resource) : rule.effect !== 'allow')) &&
        (!rule.audienceIds ||
          (rule.effect === 'deny'
            ? audienceIds.some((id) => rule.audienceIds!.includes(id))
            : audienceIds
                .filter((id) => id !== this.options.identity.agentId)
                .every((id) => rule.audienceIds!.includes(id)))),
    );
    const policy = this.explicit(rules);
    const privateOwnerDelivery = recipientId === this.options.identity.ownerId &&
      audienceIds.every((id) => id === recipientId || id === this.options.identity.agentId);
    if (policy?.outcome === 'deny') return policy;
    if (policy?.outcome === 'ask' && !(privateOwnerDelivery && scope.actorId === recipientId)) return policy;
    if (privateOwnerDelivery)
      return { outcome: 'allow', reason: 'Private owner delivery' };
    if (!scope.allowExternal || !scope.allowedPeers.includes(recipientId))
      return { outcome: 'ask', reason: 'Recipient is outside the task disclosure authorization' };
    const permitted = new Set([...scope.allowedAudience, recipientId, this.options.identity.agentId]);
    if (audienceIds.some((id) => !permitted.has(id)))
      return { outcome: 'ask', reason: 'Audience exceeds task visibility' };
    return { outcome: 'allow', reason: 'Recipient and audience covered by task authorization' };
  }

  canRead(scope: AuthorizationScope, resource: string): boolean {
    return this.readDecision(scope, resource).outcome === 'allow';
  }

  /** Frozen native tool grants cannot represent a newly restricted subtree; hold the broad grant. */
  executionReadAllowed(scope: AuthorizationScope, resources: string[]): boolean {
    const restricted = this.matching(scope.actorId, 'read_context').filter((rule) => rule.effect !== 'allow');
    return resources.every(
      (resource) =>
        this.readDecision(scope, resource).outcome === 'allow' &&
        !restricted.some(
          (rule) =>
            !rule.resourcePrefix ||
            this.covers(rule.resourcePrefix, resource) ||
            this.covers(resource, rule.resourcePrefix),
        ),
    );
  }

  readDecision(scope: AuthorizationScope, resource: string): PolicyDecision {
    const decision = this.explicit(
      this.matching(scope.actorId, 'read_context').filter(
        (rule) => !rule.resourcePrefix || this.covers(rule.resourcePrefix, resource),
      ),
    );
    if (decision && decision.outcome !== 'allow') return decision;
    return (
      resource === 'memory'
        ? scope.allowMemory
        : scope.readScopes.some((prefix) => this.covers(prefix, resource))
    )
      ? {
          outcome: 'allow',
          reason: 'The existing task grant permits this resource',
          ruleId: decision?.ruleId,
        }
      : { outcome: 'ask', reason: 'Resource is outside the task read grant' };
  }

  retention(scope: AuthorizationScope): PolicyDecision {
    const decision = this.explicit(this.matching(scope.actorId, 'retain'));
    if (decision && decision.outcome !== 'allow') return decision;
    return scope.allowRetention
      ? {
          outcome: 'allow',
          reason: 'Long-term retention is covered by the task grant',
          ruleId: decision?.ruleId,
        }
      : { outcome: 'ask', reason: 'Long-term retention is outside the task grant' };
  }

  private covers(prefix: string, resource: string): boolean {
    return resource === prefix || resource.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`);
  }

  private explicit(rules: PolicyRule[]): PolicyDecision | undefined {
    for (const outcome of ['deny', 'ask', 'allow'] as const) {
      const rule = rules.find((rule) => rule.effect === outcome);
      if (rule)
        return {
          outcome,
          reason:
            outcome === 'deny'
              ? 'Explicit policy denial'
              : outcome === 'ask'
                ? 'Explicit policy requires owner approval'
                : 'Existing policy authorization',
          ruleId: rule.id,
        };
    }
    return undefined;
  }

  private matching(principalId: string, action: PolicyAction): PolicyRule[] {
    const at = this.options.clock.now();
    return this.options.rules
      .list()
      .filter(
        (rule) =>
          [principalId, '*'].includes(rule.principalId) &&
          !(principalId === this.options.identity.ownerId && rule.principalId === '*' &&
            rule.effect === 'ask' && !rule.resourcePrefix && !rule.recipientId && !rule.audienceIds) &&
          rule.action === action &&
          (!rule.expiresAt || Date.parse(rule.expiresAt) > Date.parse(at)),
      );
  }

}
