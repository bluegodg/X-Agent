import { createHash } from 'node:crypto';
import type {
  TaskHistoryAccess,
  TaskHistoryEntry,
  TaskHistoryPage,
  TaskHistoryQueryResult,
  TaskHistoryReadReference,
  TaskHistoryReader,
  TaskHistorySection,
} from '../../kernel/decision/index.js';
import { TaskHistoryUnavailableError } from '../../kernel/decision/index.js';
import type { Information, InformationService, TaskSummary } from '../../kernel/information/index.js';
import type { Clock, IdGenerator, Identity } from '../../kernel/shared/ports.js';
import type { Task, TaskReportRecord, TaskService } from '../../kernel/tasks/index.js';
import { canAcceptWorkInput } from '../../kernel/tasks/index.js';
import { isQqGroupLocation } from '../shared/qq-group.js';

interface HistoryRoute {
  id: string;
  informationId: string;
  taskId: string;
  role: 'work' | 'reference';
  state: string;
  reason: string;
  createdAt: string;
  handback?: { reason: string; remainderText?: string };
}
export interface RuntimeTaskHistoryOptions {
  tasks: Pick<TaskService, 'list' | 'get' | 'inputs' | 'decisions'> & {
    reportRecords?(taskId: string): TaskReportRecord[];
  };
  information: Pick<InformationService, 'list'> & {
    routingHistory?(informationId?: string): HistoryRoute[];
  };
  activity?(taskId: string): TaskHistoryEntry[];
  identity: Identity;
  clock: Clock;
  ids: IdGenerator;
}
const sections = new Set<TaskHistorySection>(['overview', 'inputs', 'reports', 'decisions', 'routing', 'activity']);
const excerpt = (text: string) =>
  text.length > 2400 ? `${text.slice(0, 2400)}\n[Business history excerpt truncated]` : text;

/** Scoped business history for attribution; never opens native Harness transcripts or memory deliveries. */
export class RuntimeTaskHistoryReader implements TaskHistoryReader {
  constructor(private readonly options: RuntimeTaskHistoryOptions) {}

  async query(
    input: TaskHistoryAccess & { query: string; offset?: number; limit?: number },
  ): Promise<TaskHistoryQueryResult> {
    this.assertAccess(input);
    if (typeof input.query !== 'string' || input.query.length > 1000)
      throw new Error('Invalid task-history query');
    const { offset, limit } = this.page(input.offset, input.limit);
    const query = input.query.trim().toLocaleLowerCase();
    const matched = this.options.tasks
      .list()
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .flatMap((task) => {
        if (this.excluded(task.id, input)) return [];
        const view = this.view(task, input);
        if (!view) return [];
        // Search only what this caller may actually see, never the hidden canonical goal.
        const searchable = [
          view.task.id,
          view.task.goal,
          view.task.status,
          ...view.entries.map((entry) => entry.text),
        ].join('\n');
        return !query || searchable.toLocaleLowerCase().includes(query) ? [view] : [];
      });
    const tasks = matched.slice(offset, offset + limit).map((view) => view.task);
    return {
      tasks,
      attachableTaskIds: tasks
        .filter((task) => this.canAttach(this.options.tasks.get(task.id), input))
        .map((task) => task.id),
      offset,
      limit,
      total: matched.length,
      reference: this.reference(
        'query',
        tasks.map((task) => task.id),
        { query: input.query, offset, limit },
        tasks,
      ),
    };
  }

  async readHistory(
    input: TaskHistoryAccess & {
      taskId: string;
      section?: TaskHistorySection;
      offset?: number;
      limit?: number;
    },
  ): Promise<TaskHistoryPage> {
    this.assertAccess(input);
    const section = input.section ?? 'overview';
    if (!sections.has(section)) throw new Error('Invalid task-history section');
    const { offset, limit } = this.page(input.offset, input.limit);
    // Unknown and unauthorized tasks intentionally have the same visible error.
    const task = this.options.tasks.list().find((task) => task.id === input.taskId);
    const view = task && this.view(task, input, section === 'activity');
    if (!view) throw new TaskHistoryUnavailableError();
    const entries = view.entries.filter(
      (entry) =>
        section === 'overview' ||
        (section === 'inputs' && (entry.kind === 'input' || entry.kind === 'request')) ||
        (section === 'reports' && entry.kind === 'report') ||
        (section === 'activity' && entry.kind === 'activity') ||
        (section === 'decisions' && entry.kind === 'decision') ||
        (section === 'routing' && entry.kind === 'routing'),
    );
    const shown = entries.slice(offset, offset + limit);
    return {
      task: view.task,
      attachable: this.canAttach(task!, input),
      originalRequest: view.originalRequest,
      section,
      entries: shown,
      offset,
      limit,
      total: entries.length,
      reference: this.reference(
        'read',
        [input.taskId],
        { taskId: input.taskId, section, offset, limit },
        { task: view.task, originalRequest: view.originalRequest, entries: shown },
      ),
    };
  }

  private assertAccess(input: TaskHistoryAccess): void {
    if (
      !input.principal.verified ||
      !input.information.principal.verified ||
      input.principal.id !== input.information.principal.id ||
      input.principal.id !== input.information.actorId
    )
      throw new Error('Task history requires the original verified caller');
  }

  private page(offset = 0, limit = 20): { offset: number; limit: number } {
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 50
    )
      throw new Error('Task-history pagination must use a nonnegative offset and a limit from 1 to 50');
    return { offset, limit };
  }

  private owner(input: TaskHistoryAccess): boolean {
    return input.principal.id === this.options.identity.ownerId;
  }

  private canAttach(task: Task, access: TaskHistoryAccess): boolean {
    return (
      canAcceptWorkInput(task) &&
      !this.excluded(task.id, access) &&
      (this.owner(access) ||
        task.requesterId === access.principal.id ||
        task.authorization.allowedPeers.includes(access.principal.id))
    );
  }

  private excluded(taskId: string, access: TaskHistoryAccess): boolean {
    return (
      (access.information as Information & { excludedTaskIds?: string[] }).excludedTaskIds?.includes(
        taskId,
      ) ?? false
    );
  }

  private visibleInformation(info: Information, access: TaskHistoryAccess): boolean {
    if (this.owner(access)) return true;
    const current = access.information.location;
    if (current.kind === 'group') {
      // Moving a private reply or an old group's message into a different audience is not a history permission.
      return (
        info.location.kind === 'group' &&
        info.location.id === current.id &&
        info.location.topicId === current.topicId &&
        info.location.audienceIds.includes(access.principal.id) &&
        JSON.stringify([...new Set(info.location.audienceIds)].sort()) ===
          JSON.stringify([...new Set(current.audienceIds)].sort())
      );
    }
    if (isQqGroupLocation(info.location)) return false;
    return info.actorId === access.principal.id;
  }

  private view(
    task: Task,
    access: TaskHistoryAccess,
    includeActivity = false,
  ): { task: TaskSummary; originalRequest?: TaskHistoryEntry; entries: TaskHistoryEntry[] } | undefined {
    const owner = this.owner(access);
    const routes = this.options.information.routingHistory?.() ?? [];
    const associatedIds = new Set(
      routes.filter((route) => route.taskId === task.id).map((route) => route.informationId),
    );
    const sourceMessages = this.options.information.list()
      .filter(info => info.taskId === task.id || associatedIds.has(info.id));
    const sourceLocations = new Map(sourceMessages.map(info => [info.id, info.location]));
    const inputs = this.options.tasks.inputs(task.id);
    if (!owner) {
      const origin = inputs[0] && sourceLocations.get(inputs[0].informationId);
      const current = access.information.location;
      // 复用 Worker 会话也会复用原始材料；群聊与私聊应各在自己的工作上下文继续。
      if ((isQqGroupLocation(current) || isQqGroupLocation(origin)) &&
          (origin?.kind !== current.kind || origin.id !== current.id)) return;
    }
    const information = sourceMessages.filter(info => this.visibleInformation(info, access));
    const byId = new Map(information.map((info) => [info.id, info]));
    // Being allowed to supply an input does not grant access to the task's private history.
    if (!owner && !information.length) return;
    const visibleInputs = inputs.flatMap((entry) => {
      const source = byId.get(entry.informationId);
      if (
        !owner &&
        !source &&
        !(access.information.location.kind !== 'group' && entry.actorId === access.principal.id &&
          !isQqGroupLocation(sourceLocations.get(entry.informationId)))
      )
        return [];
      return [
        {
          id: entry.id,
          kind: 'input' as const,
          actorId: entry.actorId,
          informationId: entry.informationId,
          at: entry.createdAt,
          text: excerpt(owner || !source ? entry.text : source.text),
        },
      ];
    });
    const originalInput = visibleInputs[0];
    const originalInfo = information.slice().sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
    const originalRequest: TaskHistoryEntry | undefined = originalInput
      ? { ...originalInput, kind: 'request' }
      : originalInfo
        ? {
            id: originalInfo.id,
            kind: 'request',
            at: originalInfo.createdAt,
            text: excerpt(originalInfo.text),
            actorId: originalInfo.actorId,
            informationId: originalInfo.id,
          }
        : undefined;
    const summary: TaskSummary = {
      id: task.id,
      requesterId: task.requesterId,
      goal: owner ? excerpt(task.goal) : (originalRequest?.text ?? ''),
      status: task.status,
      threadId: owner ? task.threadId : (originalInfo?.threadId ?? ''),
      allowedInputPeers: owner ? task.authorization.allowedPeers : [],
      ...(owner
        ? {
            executionKind:
              task.preferredHarness === 'external' ? ('external' as const) : ('managed' as const),
          }
        : {}),
    };
    const entries: TaskHistoryEntry[] = visibleInputs.map((entry) =>
      entry.id === originalInput?.id ? { ...entry, kind: 'request' } : entry,
    );
    if (!entries.length && originalRequest) entries.push(originalRequest);
    if (owner) {
      const records = this.options.tasks.reportRecords?.(task.id) ?? [];
      const { kind, audienceIds } = access.information.location;
      const privateAudience =
        kind !== 'group' &&
        audienceIds.every((id) => id === task.ownerId || id === this.options.identity.agentId);
      if (privateAudience && includeActivity) entries.push(...(this.options.activity?.(task.id) ?? []));
      for (const report of records) {
        if (report.kind === 'idle' && !privateAudience) continue;
        entries.push(this.reportEntry(report));
      }
      if (
        !records.some(
          (report) => report.kind === 'result' && report.assignmentId === task.result?.assignmentId,
        ) &&
        task.result
      )
        entries.push({
          id: `result:${task.result.assignmentId}`,
          kind: 'report',
          at: task.completedAt ?? task.updatedAt,
          text: excerpt(task.result.text),
        });
    }
    for (const decision of this.options.tasks.decisions(task.id)) {
      if (!owner && decision.recipientId !== access.principal.id) continue;
      entries.push({
        id: decision.id,
        kind: 'decision',
        at: decision.createdAt,
        text: excerpt(
          `${decision.kind} (${decision.status}): ${decision.question}${decision.response && (owner || decision.resolvedBy === access.principal.id) ? `\nReply: ${decision.response}` : ''}`,
        ),
      });
    }
    for (const route of routes.filter(
      (route) => route.taskId === task.id && (owner || byId.has(route.informationId)),
    ))
      entries.push({
        id: route.id,
        kind: 'routing',
        at: route.createdAt,
        informationId: route.informationId,
        text: excerpt(
          `${route.role}: ${route.state}${owner ? `\n${route.reason}${route.handback ? `\nHandback: ${route.handback.reason}` : ''}` : ''}`,
        ),
      });
    entries.sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
    return { task: summary, originalRequest, entries };
  }

  private reportEntry(report: TaskReportRecord): TaskHistoryEntry {
    const payload =
      report.payload && typeof report.payload === 'object'
        ? (report.payload as { text?: unknown; question?: unknown; reason?: unknown })
        : {};
    const text = [payload.text, payload.question, payload.reason]
      .filter((value): value is string => typeof value === 'string')
      .join('\n');
    return {
      id: report.id,
      kind: 'report',
      at: report.createdAt,
      text: excerpt(
        `${report.kind === 'idle' ? 'idle (unsubmitted Worker text, not a delivered result)' : report.kind}${report.stale ? ' (historical, superseded execution)' : ''}${text ? `\n${text}` : ''}`,
      ),
    };
  }

  private reference(
    operation: 'query' | 'read',
    taskIds: string[],
    details: Pick<TaskHistoryReadReference, 'offset' | 'limit'> & Partial<TaskHistoryReadReference>,
    content: unknown,
  ): TaskHistoryReadReference {
    return {
      ...details,
      id: this.options.ids.next(),
      operation,
      taskIds,
      at: this.options.clock.now(),
      contentHash: createHash('sha256').update(JSON.stringify(content)).digest('hex'),
      taskRevisions: taskIds.map((taskId) => ({ taskId, revision: this.options.tasks.get(taskId).revision })),
    };
  }
}
