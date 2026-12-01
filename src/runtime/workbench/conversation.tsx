import type { Information } from '../../kernel/information/types.js';
import type { WorkspaceReply } from '../flows/workspace-chat.js';
import type { ChatMessage } from './chat.js';
import type { Snapshot, TaskDetail } from './models.js';
import { ClarificationCard, DecisionCard } from './task-tools.js';

export interface PendingMessage {
  sourceId: string;
  threadId: string;
  text: string;
  createdAt: string;
}

function informationMessage(info: Information): ChatMessage {
  return { id: info.id, role: 'user', text: info.text, createdAt: info.createdAt };
}

function workspaceReply(reply: WorkspaceReply): ChatMessage {
  const file = reply.file;
  return {
    id: 'workspace:' + reply.id, role: 'assistant', replyKind: 'answer', text: reply.text, createdAt: reply.at,
    artifacts: reply.artifact ? [reply.artifact] : file ? [{
      id: reply.id,
      name: file.path.split('/').at(-1) ?? file.path,
      href: '/v1/workspaces/' + encodeURIComponent(file.workspaceId) + '/content?' + new URLSearchParams({
        path: file.path, version: file.version, ...(file.revision ? { revision: String(file.revision) } : {}),
      }),
    }] : [],
  };
}

export function conversationMessages(
  snapshot: Snapshot,
  threadId: string,
  task: TaskDetail | undefined,
  pending: PendingMessage[],
  act: (path: string, body?: unknown) => Promise<void>,
): ChatMessage[] {
  const inputs = task?.inputs ?? [];
  const inputInformation = new Set(inputs.map(input => input.informationId));
  const information = snapshot.information.filter(info => info.actorId === snapshot.identity.ownerId &&
    !inputInformation.has(info.id) && (info.taskId ? info.taskId === task?.task.id
      : info.threadId === threadId || info.originalThreadRef === threadId));
  const sources = new Set(snapshot.information.map(info => info.sourceId));
  const visibleInformation = new Set([...inputInformation, ...information.map(info => info.id)]);
  const messages: ChatMessage[] = information.map(informationMessage);
  for (const info of information) {
    if (info.status === 'answered' && info.replyText) messages.push({
      id: 'router:' + info.id, role: 'assistant', replyKind: 'answer', text: info.replyText, createdAt: info.answeredAt ?? info.createdAt,
    });
  }
  for (const local of pending) {
    if (local.threadId === threadId && !sources.has(local.sourceId)) {
      messages.push({ id: local.sourceId, role: 'user', text: local.text, createdAt: local.createdAt });
    }
  }
  for (const input of inputs) {
    const origin = snapshot.information.find(info => info.id === input.informationId);
    const own = input.actorId === snapshot.identity.ownerId && origin?.kind !== 'observation';
    messages.push({
      id: input.id, role: own ? 'user' : 'assistant', text: own && origin?.clarificationRef ? origin.text : input.text,
      createdAt: origin?.clarificationRef ? origin.createdAt : input.createdAt,
      label: own ? undefined : origin?.kind === 'observation' ? '主动观察' : snapshot.peers.find(peer => peer.id === input.actorId)?.displayName || input.actorId,
      details: input.role === 'reference' || input.handback ? (
        <details className="message-details">
          <summary>{input.role === 'reference' ? '参考材料' : '已交回中控'}</summary>
          {input.handback && <p>{input.handback.reason}</p>}
        </details>
      ) : undefined,
    });
  }
  if (task && !inputs.length && !messages.length) {
    messages.push({ id: task.task.id + ':goal', role: 'user', label: '任务目标', text: task.task.goal, createdAt: task.task.createdAt });
  }
  const replies = task ? task.workspaceReplies : snapshot.workspaceReplies.filter(reply => reply.threadId === threadId);
  for (const reply of replies ?? []) messages.push(workspaceReply(reply));
  const sent = new Set<string>();
  for (const delivery of task?.deliveredResults ?? task?.acceptedResults ?? []) {
    const id = delivery.assignmentId + ':' + (delivery.replyId ?? 'first');
    if (delivery.deliveryState !== 'acknowledged' || (!delivery.text && !delivery.artifacts.length) || sent.has(id)) continue;
    sent.add(id);
    messages.push({
      id: 'reply:' + id, role: 'assistant', replyKind: 'answer', text: delivery.text,
      artifacts: delivery.artifacts, createdAt: delivery.completedAt ?? delivery.acceptedAt,
    });
  }
  for (const decision of snapshot.decisions) {
    if (decision.taskId !== task?.task.id || decision.recipientId !== snapshot.identity.ownerId) continue;
    messages.push({
      id: 'decision:' + decision.id, role: 'assistant', text: '', createdAt: decision.createdAt,
      replyKind: decision.status === 'pending' ? 'open-question' : 'closed-question',
      details: <DecisionCard decision={decision} act={act}
        showResponse={!visibleInformation.has(decision.answerInformationId ?? 'decision:' + decision.id)} />,
    });
  }
  for (const clarification of snapshot.clarifications) {
    if (clarification.requesterId !== snapshot.identity.ownerId || !visibleInformation.has(clarification.informationId)) continue;
    const answerId = clarification.responseInformationId;
    const response = answerId && !visibleInformation.has(answerId)
      ? snapshot.information.find(info => info.id === answerId && info.actorId === snapshot.identity.ownerId)?.text
      : undefined;
    messages.push({
      id: 'clarification:' + clarification.id, role: 'assistant', text: '', createdAt: clarification.createdAt,
      replyKind: clarification.state === 'pending' ? 'open-question' : 'closed-question',
      details: <ClarificationCard item={clarification} act={act} inline response={response} />,
    });
  }
  return messages.sort((first, second) => (first.createdAt ?? '').localeCompare(second.createdAt ?? ''));
}
