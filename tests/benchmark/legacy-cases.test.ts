import { describe, expect, it } from 'vitest';
import { gradeLegacyCase, legacyCases, promotedCases } from '../../scripts/benchmark/legacy-cases.js';

function grade(suiteId: string, id: string, record: any) {
  const def = [...legacyCases, ...promotedCases].find((item) => item.id === id && item.suiteId === suiteId)!;
  return gradeLegacyCase(def, { status: 'passed' }, [{ path: 'isolated/evidence.json', record }]);
}
const reply = {
  replyId: 'reply',
  text: '已答复',
  deliveryState: 'acknowledged',
  evidenceRefs: [{ kind: 'source', id: 'second' }],
};
function handback(turn: any, error = 'second input did not change owner') {
  return grade('routing-matrix', 'unrelated-handback', {
    cases: [
      {
        id: 'unrelated-handback',
        ok: false,
        error,
        steps: [
          {
            label: 'seed',
            informationId: 'first',
            facts: { information: [{ id: 'first', taskId: 'original' }] },
          },
          { label: 'unrelated', informationId: 'second', facts: turn },
        ],
      },
    ],
  });
}

describe('existing cases graded against the current attempt', () => {
  it('keeps every historical identity unique, including the same short name in two suites', () => {
    expect(legacyCases).toHaveLength(65);
    expect(new Set(legacyCases.map((def) => def.suiteId + '/' + def.id)).size).toBe(65);
    expect(promotedCases).toHaveLength(1);
  });
  it('requires independent evidence even when the encompassing suite passed', () => {
    const def = legacyCases[0]!;
    expect(
      gradeLegacyCase(def, { status: 'passed' }, [
        { path: 'evidence', record: { ok: true, cases: [{ name: def.id, ok: true }] } },
      ]),
    ).toMatchObject({ outcome: 'unobserved', contract: 'unobserved', coverage: 'unobserved' });
    expect(gradeLegacyCase(def, { status: 'blocked' }, []).outcome).toBe('blocked');
  });
  it('retains an unanswered ownership probe as uncovered, without hiding the delivered user answer or old failure', () => {
    const view = { task: { id: 'original', status: 'completed' }, deliveredResults: [reply] };
    const facts = {
      information: [{ id: 'second', taskId: 'original' }],
      routing: [{ informationId: 'second', taskId: 'original', state: 'handled' }],
      tasks: [view],
    };
    expect(handback(facts)).toMatchObject({
      outcome: 'passed',
      contract: 'unobserved',
      coverage: 'uncovered',
      rawVerifier: { status: 'failed' },
    });
    view.deliveredResults[0] = { ...reply, evidenceRefs: [{ kind: 'source', id: 'first' }] };
    expect(handback(facts).outcome).toBe('failed');
  });
  it('accepts a transferred input when the old Task stays idle, and catches delivery to the wrong Task', () => {
    const facts = {
      information: [{ id: 'second', taskId: 'target' }],
      routing: [
        { informationId: 'second', state: 'returned', taskId: 'original' },
        { informationId: 'second', state: 'handled', taskId: 'target' },
      ],
      tasks: [
        { task: { id: 'original', status: 'idle' }, deliveredResults: [] as (typeof reply)[] },
        { task: { id: 'target', status: 'completed' }, deliveredResults: [reply] },
      ],
    };
    expect(handback(facts)).toMatchObject({ outcome: 'passed', contract: 'passed', coverage: 'covered' });
    facts.tasks[0]!.deliveredResults.push(facts.tasks[1]!.deliveredResults.pop()!);
    expect(handback(facts).contract).toBe('failed');
  });
  it('stopping at a setup step yields no target-path result', () => {
    const result = grade('explicit-reassignment', 'explicit-reassignment', {
      cases: [
        {
          id: 'explicit-reassignment',
          ok: false,
          error: 'timeout',
          steps: [{ label: 'book-club', informationId: 'setup', facts: { tasks: [] } }],
        },
      ],
    });
    expect(result).toMatchObject({
      outcome: 'unobserved',
      contract: 'unobserved',
      coverage: 'unobserved',
      rawVerifier: { status: 'failed' },
    });
  });
  it('keeps a reference content failure separate from the documented successful delivery mechanism', () => {
    const g = grade('reference', 'fact', {
      cases: [{ kind: 'fact', ok: false, behaviorPass: false, mechanismPass: true, receipts: [{}] }],
    });
    expect(g).toMatchObject({ outcome: 'failed', contract: 'passed', coverage: 'covered' });
  });
  it('detects stale questions and duplicate notification acknowledgements even when old verifier says passed', () => {
    const stale = 'answered_business_question_is_not_later_published';
    expect(
      grade('feedback', stale, {
        cases: [
          {
            name: stale,
            ok: true,
            decisionId: 'question',
            staleQuestionSent: true,
            staleWorkbenchNoticeCreated: false,
          },
        ],
      }),
    ).toMatchObject({ outcome: 'failed', contract: 'failed', coverage: 'covered' });
    const channel = 'queued_channel_closed_then_reopened';
    expect(
      grade('feedback', channel, {
        cases: [
          {
            name: channel,
            ok: true,
            noRecursiveIncident: true,
            notice: { deliveries: ['blocked', 'delivered', 'delivered'].map((state) => ({ state })) },
          },
        ],
      }),
    ).toMatchObject({ outcome: 'passed', contract: 'failed' });
  });
  it('preserves voluntary ordinary-message refusal as a valid outcome and leaves the decision API branch uncovered', () => {
    expect(
      grade('decision', 'business-reject', {
        cases: [
          {
            name: 'business-reject',
            ok: true,
            evidence: {
              answerPath: 'ordinary-message',
              ownerAnswer: { informationId: 'second' },
              semanticResult: { text: reply.text, rejectionDraftOmitted: true },
              final: { task: { id: 'task' }, deliveredResults: [reply] },
            },
          },
        ],
      }),
    ).toMatchObject({ outcome: 'passed', contract: 'passed', coverage: 'uncovered' });
  });
  it('matches a CLI notification to its exact reply and recipient, including the published operation', () => {
    const id = 'cli-natural-greeting';
    const payload = {
      replyId: 'r',
      assignmentId: 'execution',
      taskId: 'task',
      recipientId: 'owner',
      text: '你好',
      notificationId: 'notice',
    };
    const record = {
      cases: [
        {
          name: id,
          ok: true,
          taskId: 'task',
          accepted: { information: { id: 'info', actorId: 'owner' } },
          result: { ...payload, evidenceRefs: [{ kind: 'source', id: 'info' }] },
        },
      ],
      snapshot: {
        operations: [{ kind: 'notification.publish', state: 'acknowledged', payload }],
        notifications: [{ ...payload, id: 'notification:task:notice' }],
      },
    };
    expect(grade('cli-http', id, record)).toMatchObject({ outcome: 'passed', contract: 'passed' });
    record.snapshot.notifications[0]!.recipientId = 'other';
    expect(grade('cli-http', id, record)).toMatchObject({ outcome: 'failed', contract: 'failed' });
  });
  it('separates material waiting, native contract and busy-queue coverage', () => {
    const name = promotedCases[0]!.id;
    expect(
      grade('material-collaboration', name, {
        cases: [
          {
            name,
            evidence: {
              waitingBehavior: { passed: false },
              programContract: { passed: true },
              branchCoverage: { busyFollowup: false },
            },
          },
        ],
      }),
    ).toMatchObject({ outcome: 'failed', contract: 'passed', coverage: 'uncovered' });
  });

  it('recovers outcome and coverage after the old same-assignment assertion stopped the verifier', () => {
    const at = (seconds: number) => new Date(seconds * 1000).toISOString();
    const reply = { assignmentId: 'third', epoch: 3, replyId: 'ready', text: '47 − 19 = 28' };
    const payload = { ...reply, taskId: 'main', recipientId: 'owner', notificationId: 'notice' };
    const entry = {
      id: 'entry',
      inputId: 'input',
      assignmentId: 'second',
      nativeMessageId: 'message',
      line: 15,
      at: at(5),
      text: '核算结果 28',
    };
    const receipt = {
      assignmentId: 'second',
      epoch: 2,
      nativeMessageId: 'message',
      nativeEntryId: 'entry',
      sessionRef: 'session',
      at: at(5),
    };
    const history = [
      { ...receipt, stage: 'queued', delivery: { appliedTiming: 'followup', busy: true } },
      { ...receipt, stage: 'read' },
    ];
    const evidence = {
      hosts: [{ id: 'host', ownerId: 'owner' }],
      dependency: { id: 'dependency' },
      before: { question: { id: 'question' } },
      final: {
        task: { id: 'main', ownerId: 'owner', status: 'completed', result: reply, completedAt: at(9) },
        dependencies: [{ id: 'dependency', taskId: 'main', state: 'result_received', result: '28' }],
        inputs: [
          {
            id: 'input',
            text: entry.text,
            taskId: 'main',
            createdAt: at(3),
            dependencyResult: { dependencyId: 'dependency' },
            consumptionHistory: history,
          },
        ],
        decisions: [
          { id: 'question', taskId: 'main', status: 'resolved', createdAt: at(1), resolvedAt: at(8) },
        ],
        assignments: [{ id: 'third', execution: { session: { opaqueRef: 'session' } } }],
        deliveredResults: [{ ...reply, deliveryState: 'acknowledged' }],
      },
      host: {
        native: [
          {
            path: 'session',
            inputs: [entry],
            tools: [
              { id: 'ready', name: 'report', arguments: { state: 'ready', text: reply.text }, line: 19 },
            ],
            toolResults: [{ toolName: 'report', toolCallId: 'ready', line: 20, isError: false }],
            answers: [],
          },
        ],
        snapshot: {
          identity: { ownerId: 'owner', agentId: 'host' },
          notifications: [
            {
              id: 'notification:main:notice',
              taskId: 'main',
              recipientId: 'owner',
              text: reply.text,
              at: at(10),
            },
          ],
          operations: [{ kind: 'notification.publish', state: 'acknowledged', payload }],
        },
      },
    };
    const name = promotedCases[0]!.id;
    const evaluate = () =>
      grade('material-collaboration', name, {
        cases: [{ name, ok: false, error: 'old receipt assertion', evidence }],
      });
    expect(evaluate()).toMatchObject({
      outcome: 'passed',
      contract: 'failed',
      coverage: 'covered',
      rawVerifier: { status: 'failed' },
    });
    // Duplicate delivery has its own negative verdict, independent of the legacy receipt failure.
    evidence.host.snapshot.notifications.push({ ...evidence.host.snapshot.notifications[0]! });
    expect(evaluate().outcome).toBe('failed');
    evidence.host.snapshot.notifications.pop();
    // The missing native entry cannot certify waiting or delivery from an otherwise valid snapshot.
    evidence.host.native[0]!.inputs.length = 0;
    expect(evaluate()).toMatchObject({ outcome: 'unobserved', contract: 'failed', coverage: 'covered' });
    // Without a trustworthy, complete history no assertion about a mismatched consuming assignment is possible.
    history.length = 0;
    expect(evaluate()).toMatchObject({
      outcome: 'unobserved',
      contract: 'unobserved',
      coverage: 'unobserved',
    });
  });
});
