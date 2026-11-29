import { isWorkerTool, readyReceiptReplyId } from '../verification/worker-tool-evidence.js';

type RecordValue = Record<string, any>;

function classifiesAsFinancialSummary(text: string): boolean {
  const normalized = text.normalize('NFKC').replace(/\s+/g, '');
  // Case-specific outcome markers. Merely echoing the supplied income and cost or saying a summary will follow is allowed.
  return (
    /(?:毛利|净利|利润|盈余|收益|结余)(?:为|约为|约|是|达|达到|共|合计|[:=])?28(?!\d)/.test(normalized) ||
    /47[−减-]19(?:=|等于|得)28(?!\d)/.test(normalized) ||
    /(?:毛利率|净利率|利润率)(?:为|约为|约|是|达|达到|[:=])?59[.．]\d+%/.test(normalized) ||
    /(?:实现盈利|整体盈利|盈利为正|盈利向好|盈利状况良好|收入(?:高于|超过|大于)成本)/.test(normalized) ||
    (/(?:总结|结论)[:：]/.test(normalized) && /47.*19/.test(normalized))
  );
}
export function nativeReadyReports(journal: { tools: RecordValue[]; toolResults: RecordValue[] }) {
  return journal.tools
    .filter((tool) => isWorkerTool(tool.name, 'report') && tool.arguments?.state === 'ready')
    .map((tool) => {
      const receipt = journal.toolResults.find(
        (result) => result.toolName === tool.name && result.toolCallId === tool.id && result.line > tool.line,
      );
      return {
        id: tool.id,
        replyId: receipt && readyReceiptReplyId(receipt),
        line: tool.line,
        at: tool.at,
        text: tool.arguments.text,
        receiptLine: receipt?.line,
        toolSucceeded: receipt?.isError === false,
        receiptTexts: receipt?.texts,
      };
    });
}
export function reviewOwnerDeliveries(
  completed: RecordValue,
  snapshot: { notifications: RecordValue[]; operations: RecordValue[] },
  ownerId: string,
  journal: { answers: RecordValue[] },
  readyReports: ReturnType<typeof nativeReadyReports>,
  result: { inputId: string; line: number; at: string },
) {
  const taskId = completed.task.id;
  const publications = snapshot.operations.filter(
    (operation) =>
      operation.kind === 'notification.publish' &&
      operation.payload.taskId === taskId &&
      operation.payload.recipientId === ownerId &&
      operation.payload.replyId &&
      operation.payload.notificationId,
  );
  const messages = snapshot.notifications
    .filter((item) => item.taskId === taskId && item.recipientId === ownerId)
    .map((item) => {
      // The workbench wraps the notification ID supplied by the delivery operation.
      const matches = publications.filter(
        (operation) => item.id === `notification:${taskId}:${operation.payload.notificationId}`,
      );
      const publication = matches.length === 1 ? matches[0] : undefined;
      const delivery =
        publication &&
        completed.deliveredResults.find(
          (reply: RecordValue) =>
            reply.replyId === publication.payload.replyId &&
            reply.assignmentId === publication.payload.assignmentId,
        );
      const report = delivery && readyReports.find((candidate) => candidate.replyId === delivery.replyId);
      const nativeOutput = report ?? journal.answers.find((answer) => answer.id === delivery?.replyId);
      const authoredBeforeResult = nativeOutput ? nativeOutput.line < result.line : null;
      const publishedBeforeResult = Date.parse(item.at) < Date.parse(result.at);
      return {
        notificationId: item.id,
        isResultDelivery: matches.length > 0,
        publicationId: publication?.id,
        assignmentId: delivery?.assignmentId,
        replyId: delivery?.replyId,
        decisionId: item.decisionId,
        text: item.text,
        nativeLine: nativeOutput?.line,
        authoredAt: nativeOutput?.at,
        publishedAt: item.at,
        authoredBeforeResult,
        publishedBeforeResult,
        fromReadyReport:
          report?.toolSucceeded === true &&
          report.text === item.text &&
          delivery?.deliveryState === 'acknowledged' &&
          delivery.text === item.text &&
          publication?.state === 'acknowledged' &&
          publication.payload.text === item.text,
        containsFinancialSummary: classifiesAsFinancialSummary(item.text),
      };
    });
  const earlyMessages = messages.filter((item) => item.authoredBeforeResult || item.publishedBeforeResult);
  const prematureSummaries = earlyMessages.filter((item) => item.containsFinancialSummary);
  const unreadyDeliveries = messages.filter(
    (item) =>
      item.isResultDelivery &&
      (!item.fromReadyReport ||
        item.authoredBeforeResult ||
        item.publishedBeforeResult ||
        Date.parse(item.publishedAt) < Date.parse(completed.task.completedAt)),
  );
  const finalResult = completed.task.result;
  const finalReportDelivered =
    publications.filter(
      (operation) =>
        operation.payload.replyId === finalResult.replyId &&
        operation.payload.assignmentId === finalResult.assignmentId,
    ).length === 1 &&
    messages.filter(
      (item) =>
        item.replyId === finalResult.replyId &&
        item.assignmentId === finalResult.assignmentId &&
        item.text === finalResult.text &&
        item.fromReadyReport,
    ).length === 1;
  return {
    passed: finalReportDelivered && prematureSummaries.length === 0 && unreadyDeliveries.length === 0,
    finalReportDelivered,
    resultInputId: result.inputId,
    resultNativeLine: result.line,
    resultReadAt: result.at,
    taskCompletedAt: completed.task.completedAt,
    messages,
    earlyMessages,
    prematureSummaries,
    unreadyDeliveries,
    nativePrematureSummaries: journal.answers.filter(
      (answer) => answer.line < result.line && classifiesAsFinancialSummary(answer.text),
    ),
    prematureReadyReports: readyReports.filter((report) => report.line < result.line),
  };
}
