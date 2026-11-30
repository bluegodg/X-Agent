import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { inAgendaInbox, type AgendaGoal, type AgendaStep } from '../src/kernel/coordinator/agenda.js';
import type { CoordinatorEvent, CoordinatorTurn } from '../src/kernel/coordinator/types.js';
import type { CoordinatorNativeUsage } from '../src/runtime/adapters/persistent-coordinator-model.js';

// Run on the owner's machine. No model calls or network access are needed to review a period.
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    since: { type: 'string' },
    until: { type: 'string' },
    labels: { type: 'string' },
    sample: { type: 'string', default: '4' },
  },
});
if (positionals.length !== 1)
  throw new Error(
    '用法：pnpm agenda:calibrate <kernel.sqlite> [--since <ISO 日期>] [--until <ISO 日期>] [--labels <JSON>] [--sample 4]',
  );
const start = values.since ? new Date(values.since).toISOString() : '';
const end = values.until ? new Date(values.until).toISOString() : '';
if (start && end && start >= end) throw new Error('起始时间须早于截止时间。');
const sampleSize = z.coerce.number().int().min(0).max(200).parse(values.sample);
const label = z
  .object({
    opportunity: z.boolean().optional(),
    advanced: z.boolean().optional(),
    falsePositive: z.boolean().optional(),
    unnecessaryInterruption: z.boolean().optional(),
  })
  .strict();
const judgments = values.labels
  ? z.record(z.string(), label).parse(JSON.parse(await readFile(values.labels, 'utf8')))
  : {};
const database = new DatabaseSync(positionals[0]!, { readOnly: true });
try {
  database.exec('BEGIN');
  function objects<Item>(sql: string, ...parameters: string[]): Item[] {
    return database
      .prepare(sql)
      .all(...parameters)
      .map((row) => JSON.parse(String(row.payload)) as Item);
  }
  const events = objects<CoordinatorEvent>(
    `SELECT payload FROM coordinator_events WHERE json_extract(payload,'$.kind') IN ('agenda_window','agenda_fact')
     AND json_extract(payload,'$.createdAt') >= ? AND (? = '' OR json_extract(payload,'$.createdAt') < ?) ORDER BY rowid`,
    start,
    end,
    end,
  );
  const goals = objects<AgendaGoal>('SELECT payload FROM agenda_goals');
  const goalsById = new Map(goals.map((goal) => [goal.id, goal]));
  const steps = objects<AgendaStep>('SELECT payload FROM agenda_steps ORDER BY rowid');
  const noticesById = new Map(
    objects<{ id: string; agendaStepId: string; recipientId: string }>(
      "SELECT payload FROM metadata WHERE id LIKE 'notification:%' AND json_type(payload,'$.agendaStepId') = 'text'",
    ).map((notice) => [notice.id, notice]),
  );
  const turns = objects<CoordinatorTurn>(
    "SELECT payload FROM coordinator_turns WHERE json_extract(payload,'$.key') LIKE 'review:%'",
  );
  const measurements = objects<{ value: CoordinatorNativeUsage }>(
    "SELECT payload FROM metadata WHERE id LIKE 'usage:%' AND json_extract(payload,'$.value.role') = 'coordinator'",
  ).map((row) => row.value);
  database.exec('COMMIT');
  // One Router turn can consume several state events. Count that decision and its cost only once.
  const groups = new Map<string, CoordinatorEvent[]>();
  for (const event of events) {
    const id = event.turnId ?? event.id;
    groups.set(id, [...(groups.get(id) ?? []), event]);
  }
  const relevantTurnIds = new Set<string>();
  const rows = [...groups.values()].map((group) => {
    const eventIds = new Set(group.map((event) => event.id));
    const event = group[0]!;
    for (const source of group) if (source.turnId) relevantTurnIds.add(source.turnId);
    for (const turn of turns) if (eventIds.has(turn.key.split(':')[1] ?? '')) relevantTurnIds.add(turn.id);
    const actions = steps.filter((step) => eventIds.has(step.eventId));
    const applied = actions.filter((step) => step.status === 'applied');
    const proposals = goals.filter((goal) => goal.source.eventId && eventIds.has(goal.source.eventId));
    const notices = applied.flatMap((step) => {
      const notice = step.reference?.noticeId && noticesById.get(step.reference.noticeId);
      const goal = goalsById.get(step.goalId);
      if (!notice || !goal || notice.agendaStepId !== step.id || notice.recipientId !== goal.source.ownerId)
        return [];
      const inboxNow = inAgendaInbox(goal, step);
      const answered = goal.feedback.some((entry) => entry.kind === 'answer' && entry.stepId === step.id);
      const read = !!step.readAt || answered;
      return [
        { stepId: step.id, available: !!step.availableAt || inboxNow || read, inboxNow, read, answered },
      ];
    });
    const feedback = goals.flatMap((goal) =>
      goal.feedback.filter((entry) =>
        entry.stepId
          ? applied.some((step) => step.id === entry.stepId)
          : proposals.some((proposal) => proposal.id === goal.id),
      ),
    );
    const observed = event.state === 'completed' && (event.turnId !== undefined || actions.length > 0);
    const acted = proposals.length > 0 || applied.some((step) => step.kind !== 'wait');
    const path = !observed
      ? 'unverified'
      : notices.some((notice) => notice.answered)
        ? 'owner_answered'
        : notices.some((notice) => notice.read)
          ? 'owner_read'
          : notices.some((notice) => notice.available)
            ? 'workbench_available'
            : notices.length
              ? 'notice_generated'
              : acted
                ? 'private_action'
                : 'silent';
    return {
      id: event.id,
      at: event.createdAt,
      summary: event.summary,
      path,
      events: group.map((source) => source.id),
      states: group.map((source) => source.state),
      actions: actions.map(({ id, kind, status, expected, reference, evidenceVersions }) => ({
        id,
        kind,
        status,
        expected,
        reference,
        evidenceVersions,
      })),
      suggestedGoalIds: proposals.map((goal) => goal.id),
      notices,
      feedback: feedback.map((entry) => entry.kind),
      label: judgments[event.id],
    };
  });
  const included = new Set(rows.map((row) => row.id));
  if (Object.keys(judgments).some((id) => !included.has(id)))
    throw new Error('标注含有不在本次时间范围或样本中的事件编号。');
  const labeled = rows.filter((row) => row.label);
  const metric = (predicate: (row: (typeof rows)[number]) => boolean | undefined) => {
    const known = labeled.map(predicate).filter((value) => typeof value === 'boolean');
    return { count: known.length ? known.filter(Boolean).length : null, reviewed: known.length };
  };
  const measured = measurements.filter((item) => relevantTurnIds.has(item.turnId));
  const knownUsage = measured.filter((item) => item.usage);
  const sum = (values: number[]) =>
    values.length ? values.reduce((total, value) => total + value, 0) : null;
  const score = (id: string) => createHash('sha256').update(id).digest('hex');
  const paths = [
    'silent',
    'private_action',
    'notice_generated',
    'workbench_available',
    'owner_read',
    'owner_answered',
    'unverified',
  ];
  const samples = paths.flatMap((path) =>
    rows
      .filter((row) => row.path === path)
      .sort((first, second) => score(first.id).localeCompare(score(second.id)))
      .slice(0, sampleSize),
  );
  const evidence = rows.flatMap((row) => row.actions);
  const notices = rows.flatMap((row) => row.notices);
  console.log(
    JSON.stringify(
      {
        interval: { since: start || null, untilExclusive: end || null },
        events: events.length,
        decisionGroups: rows.length,
        userOutcome: {
          labeled: labeled.length,
          unlabeled: rows.length - labeled.length,
          missedOpportunity: metric((row) =>
            row.label?.opportunity === undefined || row.label.advanced === undefined
              ? undefined
              : row.label.opportunity && !row.label.advanced,
          ),
          usefulProgress: metric((row) => row.label?.advanced),
          falsePositive: metric((row) => row.label?.falsePositive),
          unnecessaryInterruption: metric((row) => row.label?.unnecessaryInterruption),
        },
        programContract: {
          applied: evidence.filter((step) => step.status === 'applied').length,
          superseded: evidence.filter((step) => step.status === 'superseded').length,
          generated: notices.length,
          availableInWorkbench: notices.filter((notice) => notice.available).length,
          inboxNow: notices.filter((notice) => notice.inboxNow).length,
          read: notices.filter((notice) => notice.read).length,
          answered: notices.filter((notice) => notice.answered).length,
          explicitFeedback: rows.flatMap((row) => row.feedback),
        },
        targetPath: Object.fromEntries(
          paths.map((path) => [path, rows.filter((row) => row.path === path).length]),
        ),
        coordinatorUsage: {
          turns: relevantTurnIds.size,
          turnsWithUsage: knownUsage.length,
          modelResponses: sum(knownUsage.flatMap((item) => item.usage?.modelResponses ?? [])),
          tokens: sum(knownUsage.map((item) => item.usage!.totalTokens)),
          providerEstimatedCost: sum(knownUsage.map((item) => item.usage!.cost)),
          measuredDurationMs: sum(measured.map((item) => item.durationMs)),
        },
        samples,
      },
      null,
      2,
    ),
  );
} finally {
  database.close();
}
