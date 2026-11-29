export const asyncContractCases = [
  {
    id: 'late-result-replay-after-host-reopen',
    suiteId: 'async-contracts',
    title: '必要外协晚到，宿主重新打开后重收同一结果',
    outcomeCriterion: '主人在原任务中只收到一份包含实际回传值的总结。',
    contractCriterion:
      '等待时不发布结果。同一协作信封跨宿主重开只生成一条业务输入；其消费记录、最终答复和工作台通知可对应。',
    coverageCriterion:
      '观察到原派工结束且任务等待外协；结果实际经认证入口受理，使用同一数据库重开后再投递同一信封。',
  },
  {
    id: 'reverse-results-shared-peer-thread',
    suiteId: 'async-contracts',
    title: '同一个同事在同一会话中倒序回传两项工作的结果',
    outcomeCriterion: '主人分别在各自任务中收到对应材料的总结，每项恰好一份。',
    contractCriterion:
      '后委派的结果先到时，只续办对应任务。另一任务保持等待；两份结果的输入、消费和交付各自绑定。',
    coverageCriterion: '两项必要外协同时处于等待，结果按委派的反序经过同一认证主体和同一 Thread 的收件入口。',
  },
] as const;

export type AsyncAxis = 'outcome' | 'contract';
export type AsyncCheck = { axis: AsyncAxis; name: string; passed: boolean };

export function observedVerdict(checks: AsyncCheck[], axis: AsyncAxis, allRequiredFactsObserved: boolean) {
  const observations = checks.filter((item) => item.axis === axis);
  if (observations.some((item) => !item.passed)) return 'failed';
  return allRequiredFactsObserved && observations.length ? 'passed' : 'unobserved';
}

interface PublicationView {
  taskId: string;
  status: string;
  notifications: { id: string; recipientId?: string; text: string }[];
  publications: {
    payload: { assignmentId?: string; replyId?: string; notificationId?: string; recipientId?: string };
  }[];
  replies: { assignmentId: string; replyId: string; text: string }[];
}

export function gradePublication(
  view: PublicationView,
  finalText: string,
  ready?: { assignmentId: string; replyId: string },
) {
  const visible = view.notifications.filter((item) => item.text === finalText);
  const ownerReceived = visible.filter((item) => item.recipientId === 'owner');
  const publication = view.publications[0]?.payload;
  const reply = view.replies[0];
  return {
    outcome:
      view.status === 'completed' &&
      ownerReceived.length === 1 &&
      view.replies.length === 1 &&
      reply.text === finalText,
    contract:
      !!ready &&
      view.publications.length === 1 &&
      publication.recipientId === 'owner' &&
      publication.replyId === ready.replyId &&
      publication.assignmentId === ready.assignmentId &&
      view.replies.length === 1 &&
      reply.replyId === ready.replyId &&
      reply.assignmentId === ready.assignmentId &&
      visible.length === 1 &&
      ownerReceived.length === 1 &&
      ownerReceived[0].id === 'notification:' + view.taskId + ':' + publication.notificationId,
  };
}

export function bystanderUnchanged(
  view: {
    status: string;
    assignmentIds: string[];
    inputs: { dependencyResult?: unknown; text: string }[];
    publications: unknown[];
    replies: unknown[];
  },
  previousAssignments: string[],
  foreignMaterial: string,
) {
  return (
    view.status === 'waiting_external' &&
    view.assignmentIds.length === previousAssignments.length &&
    view.assignmentIds.every((id, index) => id === previousAssignments[index]) &&
    !view.replies.length &&
    !view.publications.length &&
    !view.inputs.some((input) => input.dependencyResult || input.text.includes(foreignMaterial))
  );
}
