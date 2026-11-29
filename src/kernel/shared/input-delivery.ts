/** Responsibility and native scheduling are independent. The control plane owns this intent. */
export interface InputDeliveryIntent {
  timing: 'steer' | 'followup' | 'passive';
  /** Idle native Session only; never grants permission to resume a paused/cancelled Task. */
  wake: boolean;
  reason: string;
  source?: 'rule' | 'router' | 'system';
  /** Central provenance: distinguishes an implicit default from a deliberately selected native mode. */
  selection?: 'default' | 'explicit';
}

/** Captured by an adapter, never inferred from a model claiming it has read an input. */
export interface InputDeliveryFact {
  deferredToNextAssignment?: boolean;
  requestedTiming: InputDeliveryIntent['timing'];
  appliedTiming: InputDeliveryIntent['timing'] | 'start';
  busy: boolean;
  wake: boolean;
}

export function resolveInputDelivery(
  role: 'work' | 'reference',
  intent?: Partial<InputDeliveryIntent>,
): InputDeliveryIntent {
  const timing = intent?.timing ?? (role === 'work' ? 'followup' : 'passive');
  const wake = intent?.wake ?? (role === 'work' && timing !== 'passive');
  if (!['steer', 'followup', 'passive'].includes(timing)) throw new Error('Unknown input delivery timing');
  if (role === 'work' && timing === 'passive') throw new Error('Work input requires active delivery');
  if (timing === 'passive' && wake) throw new Error('Passive context cannot wake a Worker');
  if (typeof wake !== 'boolean') throw new Error('Input wake intent must be boolean');
  return {
    timing,
    wake,
    reason:
      intent?.reason?.trim() ||
      (role === 'work'
        ? 'Continue authorized work after current work'
        : 'Keep reference context without starting new work'),
    source: intent?.source ?? 'rule',
    selection: intent?.selection ?? (intent?.timing === undefined ? 'default' : 'explicit'),
  };
}
