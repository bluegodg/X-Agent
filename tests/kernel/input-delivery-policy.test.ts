import { describe, expect, it } from 'vitest';
import { resolveInputDelivery } from '../../src/kernel/shared/input-delivery.js';

describe('central input scheduling policy', () => {
  it('keeps responsibility independent of native timing and resolves legacy defaults', () => {
    expect(resolveInputDelivery('work')).toMatchObject({ timing: 'followup', wake: true, source: 'rule' });
    expect(resolveInputDelivery('work').selection).toBe('default');
    expect(resolveInputDelivery('work', { timing: 'followup', source: 'rule' }).selection).toBe('explicit');
    const defaultIntent = resolveInputDelivery('work');
    expect(resolveInputDelivery('work', defaultIntent)).toEqual(defaultIntent);
    expect(resolveInputDelivery('reference')).toMatchObject({ timing: 'passive', wake: false });
    expect(
      resolveInputDelivery('reference', {
        timing: 'steer',
        wake: true,
        reason: 'Affects active investigation',
        source: 'router',
      }),
    ).toMatchObject({ timing: 'steer', wake: true, source: 'router' });
    expect(resolveInputDelivery('reference', { timing: 'followup', wake: false })).toMatchObject({
      timing: 'followup',
      wake: false,
    });
  });
  it('does not admit passive work, a passive wake, or an unknown native mode', () => {
    expect(() => resolveInputDelivery('work', { timing: 'passive' })).toThrow('active delivery');
    expect(() => resolveInputDelivery('reference', { timing: 'passive', wake: true })).toThrow('cannot wake');
    expect(() => resolveInputDelivery('reference', { timing: 'skip' as 'steer' })).toThrow('Unknown');
  });
});
