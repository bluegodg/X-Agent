import { describe, expect, it } from 'vitest';
import {
  verifyManagedResultPresentation,
  type NativeEvidenceEntry,
} from '../../scripts/verification/pi-managed-result-evidence.js';

const record = {
  id: 'job',
  taskId: 'task',
  assignmentId: 'assignment',
  state: 'failed',
  deliveryId: 'work-result:job',
  result: { text: 'actual parser error', error: 'Native job exited with code 1' },
  resultWake: { stage: 'withdrawn' },
};
function returned(name: string, value: unknown, args: Record<string, unknown> = {}): NativeEvidenceEntry[] {
  return [
    {
      id: 'call-entry',
      message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call', name, arguments: args }] },
    },
    {
      id: 'result-entry',
      message: {
        role: 'toolResult',
        toolName: name,
        toolCallId: 'call',
        isError: false,
        content: [{ type: 'text', text: JSON.stringify(value) }],
      },
    },
    { id: 'later-assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Recovered' }] } },
  ];
}

describe('real Pi managed-result verification evidence', () => {
  it('accepts an actually covered asynchronous result wake', () => {
    const work = { ...record, resultWake: { stage: 'read' } };
    expect(
      verifyManagedResultPresentation(
        work,
        [{ inputId: work.deliveryId, assignmentId: work.assignmentId, stage: 'covered' }],
        { ...work, resultDelivery: 'wake' },
        [],
      ).channel,
    ).toBe('wake');
  });
  it('accepts an inline failed result with the exact native foreground tool return and later response', () => {
    expect(
      verifyManagedResultPresentation(
        record,
        [],
        { ...record, resultDelivery: 'inline' },
        returned('run_job', { work: record, background: false }),
      ),
    ).toMatchObject({ channel: 'inline-tool', nativeEntryId: 'result-entry' });
  });
  it.each([
    ['read_work', true],
    ['read_work', false],
    ['mcp__x_agent__read_work', false],
    ['mcp__x_agent__read_work', true],
    ['list_work', false], // Previously persisted Pi histories.
  ] as const)(
    'accepts the actual result consumed by %s (by ID: %s) without requiring an additional wake',
    (name, byId) => {
      const work = { ...record, resultWake: { stage: 'read' } };
      expect(
        verifyManagedResultPresentation(
          work,
          [],
          { ...work, resultDelivery: 'wake' },
          returned(name, byId ? work : [work], byId ? { workId: work.id } : {}),
        ).channel,
      ).toBe('native-tool');
    },
  );
  it('rejects arbitrary withdrawal, different results and returns with no later model response', () => {
    const actual = returned('run_job', { work: record, background: false });
    expect(() =>
      verifyManagedResultPresentation(record, [], { ...record, resultDelivery: 'wake' }, actual),
    ).toThrow(/no verified native presentation/);
    expect(() =>
      verifyManagedResultPresentation(
        record,
        [],
        { ...record, resultDelivery: 'inline' },
        returned('run_job', { work: { ...record, result: { text: 'different' } }, background: false }),
      ),
    ).toThrow(/no verified native presentation/);
    expect(() =>
      verifyManagedResultPresentation(
        record,
        [],
        { ...record, resultDelivery: 'inline' },
        actual.slice(0, 2),
      ),
    ).toThrow(/no verified native presentation/);
  });
});
