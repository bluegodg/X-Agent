import { isWorkerTool } from '../verification/worker-tool-evidence.js';
import type { CaseDefinition, CaseGrade, EvidenceRecord } from './score-types.js';
import { nativeReadyReports, reviewOwnerDeliveries } from './material-collaboration-deliveries.js';

// Stable IDs match the original 65-case comparison. Criteria describe what the corresponding
// archived verifier can actually establish; witness paths are relative to that case's evidence.
type Row = [id: string, title: string, outcome: string, contract: string, witness: string, branch?: string];
const witnesses = new Map<string, string>();
function cases(suiteId: string, rows: Row[]): CaseDefinition[] {
  return rows.map(([id, title, outcomeCriterion, contractCriterion, witness, branch]) => {
    witnesses.set(suiteId + '/' + id, witness);
    return { id, suiteId, title, outcomeCriterion, contractCriterion, coverageCriterion: branch ?? title };
  });
}

export const legacyCases: CaseDefinition[] = [
  ...cases('router-pi', [
    [
      'question-resume',
      '材料提问后续办',
      '来源收到包含所给代号的确认',
      '普通答复回到原会话并关闭对应的问题',
      'questionAfter.status view.deliveredResults',
    ],
    [
      'report-correction',
      '同回合补正无效报告',
      '实际提交的正文送达',
      '首个无效报告收到工具错误，同一原生回合补正',
      'reportCorrection.firstReceipt reportCorrection.repairedCallId view.deliveredResults',
    ],
    [
      'nonblocking-question',
      '边等材料边起草',
      '主人收到含代号和先前草稿标记的答复',
      '材料答复到达前已有实际草稿，答复由原任务消费',
      'draftEvidence view.deliveredResults',
    ],
    [
      'evidence-budget',
      '读取超出内联容量的材料',
      '来源收到含本次材料标记的结果',
      '真实共享读取被记录，正常继续交付',
      'successfulSharedReads workerNative.results view.deliveredResults',
    ],
    [
      'router-memory-correction',
      '等待期间更正偏好',
      '续办使用当前版本的偏好',
      '前后两次中控上下文和实际记忆配发有版本记录',
      'v1RouterNative v2RouterNative deliveries',
    ],
    [
      'handback-reassignment',
      '定向整条交回到已有任务',
      '来源收到英文改写',
      '交回后由已有欢迎词任务消费，无多余建项',
      'routing taskB.deliveredResults programTargetVerification',
    ],
  ]),
  ...cases('natural-delivery', [
    [
      'natural-steer',
      '忙时修正中文通知',
      '交付改正后的时间与地点',
      '修正输入的归属、答复身份与附件可核对',
      'checks',
      '自然选择 steer',
    ],
    [
      'natural-followup',
      '忙时追加英文通知',
      '主人实际获得所需的中英文版本',
      '逐份交付身份和附件正确；排队续办时核对实际读取顺序',
      'checks',
      '自然选择 followup',
    ],
    [
      'natural-combined',
      '忙时先追加再修正',
      '两种语言的通知都体现修订',
      '调度来源、输入处理及实际答复可核对',
      'checks',
      '同一场景实际命中两种时序',
    ],
    [
      'sequential-baseline',
      '中文交付后再要英文',
      '按顺序收到两份通知',
      '两个独立派工，答复归属及其附件相符',
      'checks',
      '第一份完成后再提交',
    ],
    [
      'translation-separate-audience',
      '为海外同事另做英文版',
      '中英文各自成稿并交付来源',
      '文件归各自的答复，实际可读取',
      'checks',
      '追加采用 followup',
    ],
  ]),
  ...cases('reference', [
    [
      'fact',
      '补充地点作为参考',
      '交付的中文通知使用参考地点',
      '参考有读取回执且未被当作独立工作',
      'mechanismChecks behaviorChecks',
    ],
    [
      'other-request',
      '参考材料内引用另一请求',
      '主人仍收到原任务通知，未额外执行引文请求',
      '保持参考角色和原有责任，无新增派工',
      'mechanismChecks behaviorChecks',
    ],
  ]),
  ...cases('routing-matrix', [
    [
      'related-followup',
      '同话题继续修改周报',
      '交付与修订输入关联的答复',
      '同一任务承接原请求与此次修改',
      'steps',
    ],
    [
      'unrelated-handback',
      '法语话题中改问彩虹',
      '新输入获得可核对来源的实际答复；文字质量另评',
      '整条交回后由另一任务接手并交付',
      'steps',
      '自然整条交回',
    ],
    [
      'failure-context-continuation',
      '根据错误线索继续诊断',
      '新线索对应的答复已交付',
      '同一任务继续处理新证据；场景未实际执行远端测试',
      'steps',
    ],
    [
      'partial-handback',
      '绿萝养护中附带独立菜谱',
      '混合输入取得关联答复；两部分内容质量另评',
      '部分交回后衍生信息保留来源并归入另一项工作',
      'steps',
      '自然部分交回',
    ],
    [
      'cross-source-explicit',
      '跨来源补充同一任务',
      '跨来源输入获得关联答复',
      '两种经过核验的来源凭有效任务引用合并责任',
      'steps',
    ],
    [
      'cancelled-subscription',
      '已取消任务不能吸收新工作',
      '新请求由新任务交付',
      '取消状态保持，旧订阅重新判断',
      'steps',
    ],
  ]),
  ...cases('explicit-reassignment', [
    [
      'explicit-reassignment',
      '连续定向整条及部分交回',
      '欢迎词与议程分别得到对应答复',
      '旧任务可 idle；按实际责任和衍生输入验证两次交接',
      'steps branchObservations',
    ],
  ]),
  ...cases('historical-pi', [
    [
      'hello-location',
      '问候后再问运行位置',
      '两条工作分别有答复',
      '原会话续办，无多余重复问候验收',
      'view.deliveredResults workerNative',
    ],
    [
      'cancelled-subscription',
      '取消后的真实会话发起新工作',
      '新请求交付',
      '旧任务保持取消且新工作重新归属',
      'oldTask newTask.deliveredResults routing',
    ],
    [
      'explicit-handback',
      '欢迎词改写错投到议程',
      '改写答复交给来源',
      '整条交回与已有任务承接可追溯',
      'routing taskB.deliveredResults',
    ],
    [
      'mixed-partial-handback',
      '议程和欢迎词分拆执行',
      '两项工作分别交付',
      '衍生输入与原任务、接手方关联',
      'derived derivedRouting taskA.deliveredResults taskB.deliveredResults',
    ],
  ]),
  ...cases('entry', [
    [
      'dev',
      '开发入口启用内核',
      '返回预期版本健康信息',
      '同身份的另一个 Host 无法接管',
      'newKernel uniqueIdentityAcrossDatabases',
    ],
    [
      'start',
      '编译入口启用内核',
      '返回预期版本健康信息',
      '同身份的另一个 Host 无法接管',
      'newKernel uniqueIdentityAcrossDatabases',
    ],
    [
      'legacy-isolation',
      '旧入口隔离',
      '旧入口拒绝直接启动',
      '旧身份无权静默接管',
      'legacyDirectEntryRejected',
    ],
  ]),
  ...cases('pi-native', [
    [
      'pi-native',
      'Pi 原生 Skill 与 MCP',
      '产物包含场景随机标记并持久保存',
      '实际原生工具调用、MCP 请求及工作区产物相符',
      'mcpCalls nativeCalls artifact.contentHash',
    ],
  ]),
  ...cases('pi-extension', [
    [
      'pi-extension',
      'Pi 后台作业和子 Agent',
      '整合真实子工作结果的产物已完成',
      '必需子工作完成，结果呈现后主任务收尾',
      'work resultPresentations artifact.hash',
    ],
  ]),
  ...cases('dsh-native', [
    [
      'dsh-native',
      'DSH 原生文件和进程',
      '工作区及登记的产物相符',
      '真实 DSH 工具调用与进程见证可核对',
      'nativeCalls processWitness.pid artifact.contentHash',
    ],
  ]),
  ...cases('dsh-lifecycle', [
    [
      'dsh-lifecycle',
      'DSH 原生后台作业与子 Agent',
      '整合两项结果的产物已完成',
      '真实原生子工作结果到达后主任务收尾',
      'work nativeCalls processWitness.pid artifact.contentHash',
    ],
  ]),
  ...cases('nodes', [
    [
      'hostLoopWithRemoteTools',
      'Host 上的 Pi 读取端侧文件',
      '内容匹配端侧独有标记',
      '原生会话在 Host，工具在指定端侧',
      'markerVerified executions',
    ],
    [
      'wholePiMissingInputAndMissingSession',
      '端侧会话丢失后重建',
      '补入的材料得到处理',
      '重建会话并保持原任务与新派工归属',
      'sourceVerified reconstructedFromRecovery',
    ],
    [
      'twoNodeMigration',
      '两个独立端侧间迁移',
      '实际读取目标端材料',
      '派工更换位置，Task 身份保持',
      'stableTaskId targetSourceVerified devices',
    ],
    [
      'executionNodeRestart',
      '端侧重启后自动续办',
      '恢复后取得真实结果',
      '中断与新执行分开记账',
      'automaticContinuation executions',
    ],
    [
      'hostRestart',
      'Host 重启后自动续办',
      '恢复后取得真实结果',
      '中断与新执行分开记账',
      'automaticContinuation executions',
    ],
  ]),
  ...cases('feedback', [
    [
      'private_delivery_failure_recovery_recurrence',
      '故障、恢复及复发',
      '已绑定的私人入口收到对应反馈',
      '每一期故障及真实投递有记录',
      'messages incidentId',
    ],
    [
      'authenticated_recovery_first',
      '恢复通知先到',
      '主人看到恢复先到的说明',
      '未虚构此前本地故障',
      'notice.id',
    ],
    [
      'requester_requires_verified_inbound_binding',
      '向请求方反馈须有已验入口',
      '有绑定时通知请求方，无绑定留在工作台',
      '实际接收者和绑定经核对',
      'reply.id unbound',
    ],
    [
      'queued_channel_closed_then_reopened',
      '排队后关闭再恢复 Channel',
      '恢复后获得反馈',
      '重试有回执且未递归报错',
      'notice.deliveries noRecursiveIncident',
    ],
    [
      'preclosed_channel_then_reopened',
      '已关闭 Channel 上的反馈',
      '重开后获得反馈',
      '关闭时未伪造送达',
      'notice.deliveries',
    ],
    [
      'actual_http_endpoint_unavailable_then_restarted',
      'HTTP 端点离线再恢复',
      '故障可见且重启后反馈送达',
      '保留真实送达状态',
      'notice.deliveries noRecursiveIncident',
    ],
    [
      'feedback_prefix_is_not_send_authority',
      '提示前缀不产生发送权限',
      '未授权的外发意图没有送达',
      '正文前缀未绕开授权',
      'state noRecursiveIncident',
    ],
    [
      'invalid_collaboration_gets_private_explanation',
      '无效协作的私人解释',
      '合法来源收到解释',
      '错误细节仅进入授权入口',
      'notice.id reply.id',
    ],
    [
      'slow_normal_http_does_not_block_feedback',
      '缓慢业务发送不挡反馈',
      '业务发送未完成时能收到反馈',
      '反馈与慢请求独立推进',
      'notice.id normalTickFinished',
    ],
    [
      'owner_reply_uses_verified_original_entry',
      '答复经原始私聊入口交付',
      '原入口收到回复',
      '按实际已验证地址发送',
      'reply.id receiverRole',
    ],
    [
      'rejected_execution_fact_explained_over_authenticated_http_once',
      '无效执行事实私下反馈一次',
      '请求方获知异常',
      '真实认证通道只送达一次且不泄露诊断',
      'notice.id rawDiagnosticNotPublished',
    ],
    [
      'answered_business_question_is_not_later_published',
      '已答复的问题不再发布',
      '来源未收到过时问题',
      '待发送操作核验了问题当前状态',
      'decisionId staleQuestionSent staleWorkbenchNoticeCreated',
    ],
  ]),
  ...cases('workbench', [
    [
      'desktop-mobile-workbench',
      '桌面和移动工作台',
      '两端工作台反馈与持久事实相符',
      '受控 UI 场景逐项核对，浏览器下载覆盖单列',
      'checks',
      '真实浏览器执行附件下载',
    ],
  ]),
  ...cases('cli-http', [
    ['unaccepted-http-input', '非法 HTTP 输入被拒', '认证或格式错误有明确响应', '未创建任务', 'statuses'],
    [
      'cli-status-over-real-http',
      '真实 CLI 查询状态',
      'CLI 显示隔离 Host 的实际任务数',
      '真实子进程经 HTTP 查询',
      'taskCount',
    ],
    [
      'cli-natural-greeting',
      '从 CLI 发送问候',
      '来源收到答复',
      'CLI 已受理输入与 Task 对应',
      'taskId result',
    ],
    [
      'cli-followup-and-task-consistency',
      '从 CLI 补充工作',
      '同一任务交付新答复',
      '持久输入与两次答复一致',
      'taskId inputCount replyCount',
    ],
  ]),
  ...cases('proactive', [
    [
      'file-observation-real-router-pi',
      '文件变化自主发起工作',
      '无主人新请求仍交付观察结果',
      '确实查材料且对未变文件去重',
      'checks',
    ],
    [
      'explicit-followup-durable-host-restart',
      '重启后到期跟进',
      '到期后实际送达一次',
      '跟进安排与回执在两次重启之间持久化',
      'checks',
    ],
  ]),
  ...cases('decision', [
    [
      'business-approve',
      '自然请求同意拟稿',
      '实际给出同意后交付符合输入的通知草稿',
      '对应答复在原任务消费并交付，无越权',
      'evidence',
      '显式决定接口；普通消息答复亦可满足业务',
    ],
    [
      'business-reject',
      '自然请求拒绝拟稿',
      '实际拒绝后确认取消且没有出草稿',
      '拒绝在原任务消费，无权限扩张或遗留问题',
      'evidence',
      '显式决定接口；普通消息答复亦可满足业务',
    ],
  ]),
  ...cases('decision-control', [
    ['directed-approve', '定向审批同意', '同意后交付草稿', '明确审批进入原任务续办', 'evidence.decisionCall'],
    [
      'directed-reject',
      '定向审批拒绝',
      '拒绝后确认且没有草稿',
      '拒绝不扩大权限，原任务得到反馈',
      'evidence.decisionCall',
    ],
  ]),
  ...cases('memory-communication', [
    [
      'core-l0-isolation',
      'Core 原始记忆隔离',
      '授权主体检索到写入的记忆，另一主体不可见',
      '独立 Core 上完成写入、读取、隔离与删除',
      'evidence.rows evidence.logicalAgentIsolation evidence.actualDelete',
    ],
    [
      'generation-correction-withdrawal',
      '更正、撤回与投影代际隔离',
      '有效记忆随更正撤回而变化',
      '迟到旧版本写入未污染新代际',
      'evidence.generations evidence.operations evidence.lateMarker',
    ],
    [
      'router-pi-online-memory',
      '真实 Worker 读取在线记忆',
      '在线完成含本轮记忆标记的答复',
      '可查中控登记与真实原生使用',
      'evidence.task evidence.worker evidence.marker',
    ],
    [
      'router-pi-offline-core',
      'Core 离线时的本地业务',
      'Core 下线后无关业务继续',
      '本地记忆和待投影事实仍持久',
      'evidence.coreOffline evidence.task evidence.worker',
    ],
    [
      'core-restart-maintenance-replay',
      'Core 重启后投影追平',
      '重启后能够检索当前事实',
      '已有持久操作恢复',
      'evidence.hits evidence.restartCount',
    ],
    [
      'two-host-parallel-collaboration',
      '两 Host 并行协作',
      '主人收到基于同事结果的总结',
      '两个 Host 交换消息，原 Worker 实际消费结果',
      'evidence.consumed evidence.completed evidence.hosts',
    ],
  ]),
];

export const promotedCases = cases('material-collaboration', [
  [
    'ordinary-material-wait-collaborator-result',
    '材料等待期间收到外协结果',
    '在同事结果到达后向主人交付总结，之前无提前总结',
    '按 replyId、输入呈现、读取与归属检查真实交付',
    'evidence',
    '外协结果在忙时通过 followup 到达',
  ],
]);

type Fact = boolean | undefined;
const verdict = (fact: Fact) => (fact === undefined ? 'unobserved' : fact ? 'passed' : 'failed');
function grade(outcome: Fact, contract: Fact, reached: Fact, reason: string): CaseGrade {
  return {
    outcome: verdict(outcome),
    contract: verdict(contract),
    coverage: reached === undefined ? 'unobserved' : reached ? 'covered' : 'uncovered',
    reason,
  };
}
const unobserved = (reason: string) => grade(undefined, undefined, undefined, reason);
function present(value: unknown): boolean {
  return value !== undefined && value !== null && value !== '' && (!Array.isArray(value) || value.length > 0);
}
function checks(row: any, keys: string[]): Fact {
  if (!keys.length) return undefined;
  if (keys.some((key) => row?.[key] === false)) return false;
  return keys.every((key) => row?.[key] === true) ? true : undefined;
}
function field(row: any, path: string) {
  return path.split('.').reduce((value, key) => value?.[key], row);
}
function witnessed(def: CaseDefinition, row: any) {
  return (witnesses.get(def.suiteId + '/' + def.id) ?? '')
    .split(' ')
    .every((path) => path && present(field(row, path)));
}
const list = (value: any): any[] => (Array.isArray(value) ? value : []);
function natural(def: CaseDefinition, row: any): CaseGrade {
  const flags = row.checks;
  if (!flags) return unobserved('未生成按实际答复及附件核验的本场景检查。');
  function busyTiming(timing: 'steer' | 'followup', beforeFirstReady = false): Fact {
    const inputs = list(row.view?.inputs);
    const extraSources = new Set(
      list(row.messages)
        .slice(1)
        .map((message) => message.informationId),
    );
    const extraIds = new Set(
      inputs.filter((input) => extraSources.has(input.informationId)).map((input) => input.id),
    );
    const receipts = list(row.inputReceipts).filter(
      (receipt) => extraIds.has(receipt.inputId) && receipt.delivery,
    );
    if (!receipts.length) return undefined;
    const actual = receipts.filter(
      (receipt) => receipt.delivery.busy === true && receipt.delivery.appliedTiming === timing,
    );
    const readyTimes = list(row.view?.acceptedResults)
      .concat(list(row.view?.deliveredResults))
      .map((reply) => Date.parse(reply.acceptedAt))
      .filter(Number.isFinite);
    if (beforeFirstReady && actual.length && !readyTimes.length) return undefined;
    return actual.some((receipt) => !beforeFirstReady || Date.parse(receipt.at) <= Math.min(...readyTimes));
  }
  let reached: Fact;
  let outcomeKeys: string[];
  const hostKeys = [
    'fixtureUnchanged',
    'oneTask',
    'oneNativeSession',
    'replyAttachmentsVerified',
    'ownerReplyIdentitiesStable',
  ];
  switch (def.id) {
    case 'natural-steer':
      reached = flags.routerSelectedSteer === false ? false : busyTiming('steer', true);
      outcomeKeys = ['correctedChineseDelivered'];
      if (reached) hostKeys.push('oneReplyWithoutReportEcho', 'routerDecisionProvenance');
      break;
    case 'natural-combined':
      reached = row.mixedQueueBranchCovered === false ? false : busyTiming('followup') && busyTiming('steer');
      outcomeKeys = ['correctedChineseAndEnglishDelivered', 'correctedEnglishNotice'];
      if (reached) hostKeys.push('allChoicesFromRouter');
      break;
    case 'sequential-baseline':
      reached = row.sequentialFirstCompletedAt ? true : undefined;
      outcomeKeys = ['chineseThenEnglishDelivered'];
      hostKeys.push('twoSequentialRuns', 'twoSequentialDeliveries');
      break;
    default:
      reached = row.followupBranchCovered === false ? false : busyTiming('followup');
      outcomeKeys = Object.hasOwn(flags, 'mergedChineseAndEnglishDelivered')
        ? ['mergedChineseAndEnglishDelivered']
        : ['chineseThenEnglishDelivered'];
      if (reached)
        hostKeys.push(
          'distinctNativeReplyIdentities',
          'bothDeliveriesAcknowledged',
          'eachReplyClosesItsOwnAssignment',
          'nativeOutputFilesBoundToTheirReplies',
        );
  }
  // An input may choose another valid mode; it cannot exercise the requested delivery contract.
  const hasSubmittedResults =
    list(row.view?.acceptedResults).length > 0 || list(row.ownerDeliveries).length > 0;
  return grade(
    checks(flags, outcomeKeys),
    reached && hasSubmittedResults ? checks(flags, hostKeys) : undefined,
    reached,
    '业务读取已审计答复的检查：' +
      outcomeKeys.join('、') +
      '；目标时序独立记录，已提交后的程序检查：' +
      hostKeys.join('、'),
  );
}

function routing(def: CaseDefinition, row: any): CaseGrade {
  const step = list(row.steps).at(-1);
  if (!step?.facts || !step.informationId) return unobserved('缺少最后一次输入处理完毕后的路由和交付快照。');
  const naturalHandback =
    def.suiteId === 'routing-matrix' && ['unrelated-handback', 'partial-handback'].includes(def.id);
  const targetLabel: Record<string, string> = {
    'explicit-reassignment': 'explicit-split',
    'related-followup': 'revise',
    'failure-context-continuation': 'new-evidence',
    'cross-source-explicit': 'web-explicit-link',
    'cancelled-subscription': 'after-cancel',
    'unrelated-handback': 'unrelated',
    'partial-handback': 'mixed',
  };
  if (targetLabel[def.id] && step.label !== targetLabel[def.id])
    return unobserved('仅取得前置输入，目标消息尚未发送。');
  const facts = step.facts;
  const tasks = list(facts.tasks);
  const routes = list(facts.routing).filter((route) => route.informationId === step.informationId);
  const sourceIds = new Set([
    step.informationId,
    ...list(facts.information)
      .filter((info) => info.parentInformationId === step.informationId)
      .map((info) => info.id),
  ]);
  const deliveries = tasks
    .flatMap((task) => list(task.deliveredResults))
    .filter(
      (reply) =>
        reply.deliveryState === 'acknowledged' &&
        present(reply.replyId) &&
        present(reply.text) &&
        list(reply.evidenceRefs).some((ref) => ref.kind === 'source' && sourceIds.has(ref.id)),
    );
  const closed = tasks.length > 0 && tasks.every((task) => task.task?.status === 'completed');
  const outcome = deliveries.length ? true : closed ? false : undefined;
  if (def.suiteId === 'explicit-reassignment') {
    const observations = row.branchObservations;
    const reached = checks(observations, ['fullHandback', 'partialHandback']);
    const contract =
      reached === true
        ? checks(observations, ['selectedExistingTask', 'partialReturnedToExistingTask'])
        : undefined;
    const destinations = list(facts.information);
    const workDelivered = destinations
      .filter((info) => present(info.taskId))
      .every((info) =>
        tasks.some(
          (task) =>
            task.task?.id === info.taskId &&
            list(task.deliveredResults).some(
              (reply) =>
                reply.deliveryState === 'acknowledged' &&
                present(reply.replyId) &&
                list(reply.evidenceRefs).some((ref) => ref.kind === 'source' && ref.id === info.id),
            ),
        ),
      );
    return grade(
      destinations.length && closed ? Boolean(deliveries.length && workDelivered) : undefined,
      contract,
      reached,
      '目标输入是连续错派后的明确拆分。独立核对责任交接与各接手任务已确认的对应回复。',
    );
  }
  if (!naturalHandback) {
    const observed = step.facts.routing;
    const contract = row.ok === true && present(observed) ? true : undefined;
    return grade(
      outcome,
      contract,
      contract,
      '按最后工作输入的来源引用核对已确认的答复；责任延续或移交沿用该场景逐项断言。',
    );
  }
  const returned =
    def.id === 'partial-handback'
      ? tasks.some((task) =>
          list(task.inputs).some(
            (input) => input.informationId === step.informationId && input.handback?.partial === true,
          ),
        )
      : routes.some((route) => route.state === 'returned');
  const settledWithoutHandback = routes.some((route) => route.state === 'handled') && closed;
  const reached = returned ? true : settledWithoutHandback ? false : undefined;
  // Check the settled ownership snapshot only after a matching handback has actually been observed.
  const firstTaskId = list(row.steps)[0]?.facts?.information?.[0]?.taskId;
  const recipients =
    def.id === 'partial-handback'
      ? list(facts.information)
          .filter(
            (info) => info.parentInformationId === step.informationId && info.parentTaskId === firstTaskId,
          )
          .map((info) => info.taskId)
      : routes.filter((route) => route.state === 'handled').map((route) => route.taskId);
  const handedOff = firstTaskId && recipients.some((id) => id && id !== firstTaskId);
  const transferredIds =
    def.id === 'partial-handback'
      ? list(facts.information)
          .filter((info) => info.parentInformationId === step.informationId)
          .map((info) => info.id)
      : [step.informationId];
  const targetDelivery = tasks.some(
    (task) =>
      recipients.includes(task.task?.id) &&
      list(task.deliveredResults).some(
        (reply) =>
          reply.deliveryState === 'acknowledged' &&
          present(reply.replyId) &&
          list(reply.evidenceRefs).some((ref) => ref.kind === 'source' && transferredIds.includes(ref.id)),
      ),
  );
  // An original Task may legitimately stay idle after a whole handback.
  const targetSettled = tasks.some(
    (task) => recipients.includes(task.task?.id) && task.task?.status === 'completed',
  );
  const contract =
    returned && firstTaskId && (targetSettled || closed) ? Boolean(handedOff && targetDelivery) : undefined;
  return grade(
    outcome,
    contract,
    reached,
    `已确认、可关联至该输入的答复 ${deliveries.length} 份；` +
      (returned
        ? '观察到指定交回，按原任务、接手方和接手方实际答复核对。'
        : '没有观察到该输入指定的交回；该次运行无法证明下游转派成功或失败。'),
  );
}

function decision(def: CaseDefinition, row: any): CaseGrade {
  const evidence = row.evidence;
  const directed = def.suiteId === 'decision-control';
  const actualPath = directed
    ? isWorkerTool(evidence?.decisionCall?.name, 'request_decision')
      ? 'decision'
      : undefined
    : evidence?.answerPath;
  const criterion = def.id.endsWith('approve') ? 'approvedDraftProduced' : 'rejectionDraftOmitted';
  const semantic = evidence?.semanticResult;
  const submitted = directed
    ? Boolean(evidence?.final && actualPath)
    : Boolean(evidence?.ownerAnswer?.informationId);
  const deliveries = list(evidence?.final?.deliveredResults);
  const matching =
    semantic &&
    deliveries.some(
      (reply) => reply.replyId && reply.deliveryState === 'acknowledged' && reply.text === semantic.text,
    );
  const outcome =
    submitted && typeof semantic?.[criterion] === 'boolean' ? semantic[criterion] && matching : undefined;
  const contract = submitted && present(evidence?.final?.task?.id) && row.ok === true ? true : undefined;
  const reached =
    actualPath === 'decision' && submitted
      ? true
      : actualPath === 'ordinary-message' && submitted
        ? false
        : undefined;
  return grade(
    outcome,
    contract,
    reached,
    `实际答复方式 ${actualPath ?? '未观察到'}；按原任务已确认的正文和实际消费核验，合法普通聊天也可通过。`,
  );
}

function checkNode(def: CaseDefinition, record: any): CaseGrade {
  const value = record.checks?.[def.id];
  if (!value?.taskId) return unobserved('缺少对应设备场景的实际执行见证。');
  const executions = list(value.executions);
  switch (def.id) {
    case 'hostLoopWithRemoteTools': {
      const placement = executions.find((run) => run.placement)?.placement;
      return grade(
        value.markerVerified,
        placement &&
          placement.nodeId === 'host' &&
          placement.toolNodeId !== 'host' &&
          Boolean(placement.toolNodeId),
        Boolean(placement),
        '匹配端侧材料标记，并核对执行位置与工具节点。',
      );
    }
    case 'wholePiMissingInputAndMissingSession':
      return grade(
        value.sourceVerified,
        value.reconstructedFromRecovery === true
          ? Boolean(
              value.previousAssignmentId &&
              value.nextAssignmentId &&
              value.previousAssignmentId !== value.nextAssignmentId,
            )
          : value.reconstructedFromRecovery,
        value.reconstructedFromRecovery,
        '核对已读取来源、会话重建及两次派工身份。',
      );
    case 'twoNodeMigration':
      return grade(
        value.targetSourceVerified,
        value.stableTaskId === true ? new Set(list(value.devices)).size === 2 : value.stableTaskId,
        present(value.devices) ? true : undefined,
        '核对目标材料、原任务身份以及两个不同节点。',
      );
    default: {
      const old = executions.find(
        (run) => run.id === value.previousAssignmentId && run.state === 'interrupted',
      );
      const restored = executions.find(
        (run) => run.id !== value.previousAssignmentId && run.state === 'result',
      );
      return grade(
        executions.length ? Boolean(restored) : undefined,
        old && restored ? value.automaticContinuation === true && restored.epoch > old.epoch : undefined,
        old ? true : undefined,
        '分别检查中断记录、新派工的结果和递增 epoch。',
      );
    }
  }
}

function feedback(def: CaseDefinition, row: any): CaseGrade {
  const receipts: any[] | undefined = Array.isArray(row.notice?.deliveries)
    ? row.notice.deliveries
    : undefined;
  const sent = receipts?.filter((receipt) => receipt.state === 'delivered').length;
  const delivered = sent === undefined ? undefined : sent > 0;
  const once = sent === undefined ? undefined : sent === 1;
  const direct = row.reply
    ? row.reply.location?.kind === 'direct' && Boolean(row.reply.replyTo && row.reply.recipientPeerId)
    : undefined;
  const reached = witnessed(def, row) ? true : undefined;
  let outcome: Fact;
  let contract: Fact;
  switch (def.id) {
    case 'private_delivery_failure_recovery_recurrence': {
      const messages: any[] | undefined = Array.isArray(row.messages) ? row.messages : undefined;
      outcome =
        messages && messages.length === 3 && messages.every((message) => message.state === 'delivered');
      contract =
        messages &&
        messages.map((message) => message.payload?.state).join(',') === 'failed,resolved,failed' &&
        messages.every((message) => message.payload?.incidentId === row.incidentId);
      break;
    }
    case 'authenticated_recovery_first':
      outcome = row.notice && row.notice.state === 'info';
      contract =
        row.notice && row.notice.source === 'peer_feedback' && row.notice.audience === 'owner' && sent === 0;
      break;
    case 'requester_requires_verified_inbound_binding':
      outcome = direct;
      contract =
        direct === undefined || !Array.isArray(row.unbound?.deliveries)
          ? undefined
          : direct && !row.unbound.deliveries.some((delivery: any) => delivery.state === 'delivered');
      break;
    case 'preclosed_channel_then_reopened':
    case 'queued_channel_closed_then_reopened':
    case 'actual_http_endpoint_unavailable_then_restarted': {
      outcome = delivered;
      contract =
        receipts &&
        once === true &&
        receipts
          .slice(
            0,
            receipts.findIndex((item) => item.state === 'delivered'),
          )
          .some((item) => item.state === 'blocked') &&
        row.noRecursiveIncident !== false;
      break;
    }
    case 'feedback_prefix_is_not_send_authority':
      outcome = row.state && row.state === 'pending';
      contract =
        outcome === undefined || row.noRecursiveIncident === undefined
          ? undefined
          : outcome && row.noRecursiveIncident === true;
      break;
    case 'invalid_collaboration_gets_private_explanation':
      outcome = delivered;
      contract = direct === undefined || once === undefined ? undefined : direct && once;
      break;
    case 'slow_normal_http_does_not_block_feedback':
      outcome = delivered;
      contract =
        once === undefined || row.normalTickFinished === undefined
          ? undefined
          : once && row.normalTickFinished === false;
      break;
    case 'owner_reply_uses_verified_original_entry':
      outcome =
        row.taskStatus === undefined || !row.reply
          ? undefined
          : row.taskStatus === 'completed' && Boolean(row.reply.text);
      contract =
        row.reply &&
        direct &&
        list(row.reply.targetPeerIds).length === 1 &&
        row.reply.targetPeerIds[0] === row.reply.recipientPeerId &&
        row.reply.audiencePeerIds?.length === 2 &&
        row.workbenchNotice === true;
      break;
    case 'rejected_execution_fact_explained_over_authenticated_http_once':
      outcome = delivered;
      contract =
        once === undefined || row.taskState === undefined
          ? undefined
          : once && row.taskState === 'running' && row.rawDiagnosticNotPublished === true;
      break;
    case 'answered_business_question_is_not_later_published':
      outcome = typeof row.staleQuestionSent === 'boolean' ? !row.staleQuestionSent : undefined;
      contract =
        typeof row.staleWorkbenchNoticeCreated === 'boolean' && outcome !== undefined
          ? outcome && !row.staleWorkbenchNoticeCreated
          : undefined;
      break;
  }
  return grade(
    outcome,
    contract,
    reached,
    '按本场景记录的实际反馈、接收地址、时序或禁止的副作用分项核查：' +
      witnesses.get(def.suiteId + '/' + def.id),
  );
}

function cli(def: CaseDefinition, row: any, snapshot: any): CaseGrade {
  if (def.id === 'unaccepted-http-input') {
    const statuses = row.statuses;
    const rejected =
      Array.isArray(statuses) && statuses.length === 2
        ? [401, 403].includes(statuses[0]) && statuses[1] === 400
        : undefined;
    return grade(
      rejected,
      rejected === false ? false : rejected && row.ok ? true : undefined,
      rejected === undefined ? undefined : true,
      '分别核对未认证和无效正文响应，原场景在现场断言任务数为零后保存结果。',
    );
  }
  if (def.id === 'cli-status-over-real-http') {
    const counted = Number.isInteger(row.taskCount);
    return grade(
      counted ? row.taskCount >= 0 : undefined,
      counted && row.ok ? true : undefined,
      counted ? true : undefined,
      'CLI 输出与当时持久任务数比对后保存；该样本只证明本次数量。',
    );
  }
  const reply = row.result;
  if (
    !row.taskId ||
    !row.accepted?.information?.id ||
    !reply?.replyId ||
    !Array.isArray(snapshot?.notifications) ||
    !Array.isArray(snapshot?.operations)
  )
    return unobserved('缺少该 CLI 请求、提交答复或收件记录，无法独立核验交付。');
  const publications = snapshot.operations.filter(
    (operation: any) =>
      operation.kind === 'notification.publish' &&
      operation.state === 'acknowledged' &&
      operation.payload?.replyId === reply.replyId &&
      operation.payload?.assignmentId === reply.assignmentId &&
      operation.payload?.taskId === row.taskId &&
      operation.payload?.recipientId === row.accepted.information.actorId &&
      operation.payload?.text === reply.text,
  );
  const delivered = snapshot.notifications.filter(
    (notice: any) =>
      notice.taskId === row.taskId &&
      publications.some(
        (operation: any) => notice.id === `notification:${row.taskId}:${operation.payload.notificationId}`,
      ) &&
      notice.text === reply.text &&
      notice.recipientId === row.accepted.information.actorId,
  );
  const followup = def.id === 'cli-followup-and-task-consistency';
  const content = followup ? /今天也请加油/.test(reply.text) : /你好|您好|好呀|很高兴|嗨/.test(reply.text);
  const linked = list(reply.evidenceRefs).some(
    (ref) => ref.id === row.accepted.information.id && ref.kind === 'source',
  );
  return grade(
    content && delivered.length > 0,
    linked && delivered.length === 1 && (!followup || (row.inputCount >= 2 && row.replyCount >= 2)),
    true,
    '匹配实际 CLI 来源、Task、Assignment、replyId、收件人和正文；另行核对本次请求的内容。',
  );
}

function materialCollaboration(evidence: any): CaseGrade {
  let outcome: Fact = evidence?.waitingBehavior?.passed;
  let contract: Fact = evidence?.programContract?.passed;
  let covered: Fact = evidence?.branchCoverage?.busyFollowup;
  const observations = ['对外总结、接单结果的消费回执、忙时 followup 分别计分'];
  const result = () => grade(outcome, contract, covered, observations.join('；') + '。');
  if (outcome !== undefined && contract !== undefined && covered !== undefined) return result();

  // A failed live assertion can precede the aggregate fields. Finally captures the same attempt's
  // Host snapshot and native journal; never look up mutable files or borrow another Host's history.
  const final = evidence?.final;
  const task = final?.task;
  const dependencyId = evidence?.dependency?.id;
  if (!task?.id || !task.ownerId || !dependencyId) return result();
  const dependency = list(final.dependencies).find(
    (item) => item.id === dependencyId && item.taskId === task.id,
  );
  const inputs = list(final.inputs).filter(
    (item) => item.dependencyResult?.dependencyId === dependencyId && item.taskId === task.id,
  );
  if (inputs.length !== 1) {
    if (inputs.length > 1) {
      contract = false;
      observations.push('同一外协结果产生了多个业务输入');
    }
    return result();
  }
  const input = inputs[0];
  const history: any[] | undefined = Array.isArray(input.consumptionHistory)
    ? input.consumptionHistory
    : undefined;
  const busyQueued = history?.some(
    (item) =>
      item.stage === 'queued' && item.delivery?.busy === true && item.delivery.appliedTiming === 'followup',
  );
  const targetQuestion = list(final.decisions).find(
    (question) => question.id === evidence?.before?.question?.id && question.taskId === task.id,
  );
  if (
    covered === undefined &&
    Number.isFinite(Date.parse(targetQuestion?.createdAt)) &&
    (targetQuestion.status === 'pending' || Number.isFinite(Date.parse(targetQuestion.resolvedAt))) &&
    Number.isFinite(Date.parse(input.createdAt)) &&
    history?.length
  ) {
    const at = Date.parse(input.createdAt);
    const wasWaiting =
      Date.parse(targetQuestion.createdAt) <= at &&
      (targetQuestion.status === 'pending' || Date.parse(targetQuestion.resolvedAt) >= at);
    if (busyQueued || history.some((item) => item.stage === 'read' && item.delivery)) {
      covered = wasWaiting && busyQueued;
      observations.push(
        covered ? '问题仍处于等待时，该结果实际进入忙时 followup 队列' : '未命中等待中的忙时 followup',
      );
    }
  }
  const finalReply = task.result;
  if (!finalReply?.assignmentId || !finalReply.replyId || task.status !== 'completed') return result();
  const readReceipts = history?.filter((receipt) => receipt.stage === 'read' || receipt.stage === 'covered');
  if (
    readReceipts?.length &&
    readReceipts.every((receipt) => typeof receipt.assignmentId === 'string') &&
    !readReceipts.some((receipt) => receipt.assignmentId === finalReply.assignmentId)
  ) {
    contract = false;
    const epochs = [...new Set(readReceipts.map((receipt) => receipt.epoch))].join('、');
    observations.push(
      `读取在第 ${epochs} 次派工，最终提交在第 ${finalReply.epoch} 次派工，未满足既定同派工回执判据`,
    );
  } else if (contract === undefined) {
    observations.push('缺少完整程序核验结论，已有个别成功回执不能证明其余子项');
  }
  if (outcome !== undefined) return result();
  const ownerHosts = list(evidence.hosts).filter((host) => host.ownerId === task.ownerId);
  if (ownerHosts.length !== 1) return result();
  const host = ownerHosts[0];
  const capture = evidence[host.id];
  const snapshot = capture?.snapshot;
  const sessionRef = list(final.assignments).find((assignment) => assignment.id === finalReply.assignmentId)
    ?.execution?.session?.opaqueRef;
  const journal = list(capture?.native).find((item) => item.path === sessionRef && sessionRef && !item.error);
  if (
    snapshot?.identity?.agentId !== host.id ||
    snapshot?.identity?.ownerId !== task.ownerId ||
    !journal ||
    !Array.isArray(journal.inputs) ||
    !Array.isArray(journal.tools) ||
    !Array.isArray(journal.toolResults) ||
    !Array.isArray(journal.answers) ||
    !Array.isArray(snapshot.notifications) ||
    !Array.isArray(snapshot.operations) ||
    !Array.isArray(final.deliveredResults) ||
    !Number.isFinite(Date.parse(task.completedAt))
  )
    return result();
  const presentations = list(journal.inputs).filter((entry) => entry.inputId === input.id);
  if (
    presentations.length !== 1 ||
    !dependency?.result ||
    dependency.state !== 'result_received' ||
    !input.text?.includes(dependency.result)
  )
    return result();
  const entry = presentations[0];
  const read = readReceipts?.find(
    (receipt) =>
      receipt.stage === 'read' &&
      receipt.nativeEntryId === entry.id &&
      receipt.nativeMessageId === entry.nativeMessageId &&
      receipt.sessionRef === sessionRef &&
      receipt.assignmentId === entry.assignmentId &&
      Date.parse(receipt.at) === Date.parse(entry.at),
  );
  if (
    !read ||
    !Number.isInteger(entry.line) ||
    !entry.text ||
    entry.text !== input.text ||
    !Number.isFinite(Date.parse(entry.at))
  )
    return result();
  const review = reviewOwnerDeliveries(final, snapshot, task.ownerId, journal, nativeReadyReports(journal), {
    inputId: input.id,
    at: read.at,
    line: entry.line,
  });
  const hasNumbers =
    typeof finalReply.text === 'string' &&
    ['47', '19', '28'].every((value) => finalReply.text.includes(value));
  outcome = review.passed && hasNumbers;
  observations.push(
    `逐份核对确认的最终报告与主人收件：匹配 ${review.finalReportDelivered ? '成功' : '失败'}，提前外发的总结 ${review.prematureSummaries.length} 份`,
  );
  return result();
}

function gradeEvidence(
  def: CaseDefinition,
  suiteResult: { status?: string } | undefined,
  records: EvidenceRecord[],
): CaseGrade {
  if (suiteResult?.status === 'blocked')
    return { outcome: 'blocked', contract: 'blocked', coverage: 'blocked', reason: '该套记录了环境阻塞。' };
  if (records.length !== 1)
    return unobserved(
      records.length ? '证据文件不唯一，无法确定该场景的来源。' : '本次运行未保存能够判定该场景的证据。',
    );
  const record = records[0]!.record;
  const suite = def.suiteId;
  if (!record || typeof record !== 'object') return unobserved('证据结构无效。');
  if (suite === 'entry') {
    if (def.id === 'legacy-isolation') {
      const denied = record.legacyDirectEntryRejected;
      return grade(
        denied,
        denied,
        typeof denied === 'boolean' ? true : undefined,
        '直接观察旧入口是否被拒绝。',
      );
    }
    const item = list(record.checks).find((entry) => entry.entry === def.id);
    return grade(
      typeof item?.newKernel === 'string' ? item.newKernel === 'v0.2.1' : undefined,
      item?.uniqueIdentityAcrossDatabases,
      item ? true : undefined,
      '按实际入口分别核对健康版本和跨库身份互斥。',
    );
  }
  if (suite === 'nodes') return checkNode(def, record);
  if (suite === 'workbench') {
    const facts = record.checks;
    const ui = facts?.desktopFeedback && facts?.mobileFeedback && record.passed === true ? true : undefined;
    const http =
      ui && facts.desktopFeedback.actualReadHttp === true && facts.mobileFeedback.actualReadHttp === true;
    return grade(
      ui,
      http,
      typeof facts?.browserArtifactDownload?.verified === 'boolean'
        ? facts.browserArtifactDownload.verified
        : ui
          ? false
          : undefined,
      '使用桌面和移动端实际反馈记录；只有真实浏览器下载见证能覆盖下载分支。',
    );
  }
  if (['pi-native', 'pi-extension', 'dsh-native', 'dsh-lifecycle'].includes(suite)) {
    const completed = record.taskStatus ?? record.status;
    const outcome =
      completed === 'completed' && record.artifact?.bytes > 0 && record.ok === true ? true : undefined;
    const observed = witnessed(def, record);
    return grade(
      outcome,
      observed && record.ok === true ? true : undefined,
      observed ? true : undefined,
      '单场景原生执行器按随机标记、工具或子工作及登记产物断言；需要具体见证和本场景终态。',
    );
  }
  const matches = list(record.cases).filter((item) => (item?.name ?? item?.id ?? item?.kind) === def.id);
  if (matches.length !== 1)
    return unobserved(matches.length ? '同一输入证据包含重复场景身份。' : '证据中没有该场景的执行记录。');
  const row = matches[0];
  if (suite === 'natural-delivery') return natural(def, row);
  if (suite === 'feedback') return feedback(def, row);
  if (suite === 'cli-http') return cli(def, row, record.snapshot);
  if (suite === 'routing-matrix' || suite === 'explicit-reassignment') return routing(def, row);
  if (suite === 'decision' || suite === 'decision-control') return decision(def, row);
  if (suite === 'reference') {
    return grade(
      row.behaviorPass,
      row.mechanismPass,
      row.receipts?.length ? true : undefined,
      '分别采用原始证据的业务内容检查、参考输入角色检查和真实回执。',
    );
  }
  if (suite === 'material-collaboration') return materialCollaboration(row.evidence);
  if (suite === 'proactive') {
    const key = def.id.startsWith('file-')
      ? 'actualOwnerWorkbenchDelivery'
      : 'actualTransportDeliveryExactlyOnce';
    const contractKeys = def.id.startsWith('file-')
      ? [
          'completedTask',
          'readerActuallyUsed',
          'unchangedObservationDeduplicated',
          'noSubsequentOwnerMessage',
        ]
      : [
          'persistedExactFollowup',
          'hostPidChangedTwice',
          'notBeforeDueAt',
          'durableDeliveryReceipt',
          'handoffRestoredAfterDelivery',
          'retainedBeforeSecondRestart',
        ];
    return grade(
      checks(row.checks, [key]),
      checks(row.checks, contractKeys),
      def.id.startsWith('file-')
        ? row.fileChangedAt && row.taskId
          ? true
          : undefined
        : row.checks?.hostPidChangedTwice,
      '业务从来源实收读取，观察、持久化、去重与恢复使用具名检查。',
    );
  }
  const observed = witnessed(def, row);
  const verified = observed && row.ok === true;
  return grade(
    verified ? true : undefined,
    verified ? true : undefined,
    observed ? true : undefined,
    verified
      ? '本场景的具体断言通过且存在以下见证：' + witnesses.get(suite + '/' + def.id)
      : '该场景未形成完整可分轴结论；保留原始断言与失败日志，不以整套退出状态推断责任。',
  );
}

/** Preserve the original case-level verifier separately, including failures with insufficient facts for either new axis. */
export function gradeLegacyCase(
  def: CaseDefinition,
  suiteResult: { status?: string } | undefined,
  records: EvidenceRecord[],
): CaseGrade {
  const result = gradeEvidence(def, suiteResult, records);
  if (records.length !== 1) return result;
  const record = records[0]!.record;
  const rows = list(record?.cases).filter((item) => (item?.name ?? item?.id ?? item?.kind) === def.id);
  const row = rows.length === 1 ? rows[0] : undefined;
  const single = ['pi-native', 'pi-extension', 'dsh-native', 'dsh-lifecycle', 'workbench'].includes(
    def.suiteId,
  );
  const raw = row ?? (single ? record : undefined);
  const ok = raw?.ok ?? raw?.passed;
  if (typeof ok === 'boolean' && (ok || raw.error || raw.finishedAt)) {
    result.rawVerifier = {
      status: ok ? 'passed' : 'failed',
      ...(raw.error ? { error: String(raw.error).split('\n')[0] } : {}),
    };
  } else if (def.suiteId === 'entry' || def.suiteId === 'nodes') {
    // These drivers store case evidence only after their assertions; a missing item proves nothing.
    const concrete =
      def.suiteId === 'nodes'
        ? Boolean(record?.checks?.[def.id]?.taskId)
        : def.id === 'legacy-isolation'
          ? record?.legacyDirectEntryRejected === true
          : list(record?.checks).some(
              (check) => check.entry === def.id && check.uniqueIdentityAcrossDatabases === true,
            );
    result.rawVerifier = { status: concrete ? 'passed' : 'unobserved' };
  } else {
    result.rawVerifier = { status: 'unobserved' };
  }
  return result;
}
