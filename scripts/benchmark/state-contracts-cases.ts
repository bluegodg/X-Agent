export const stateContractCases = [
  {
    id: 'create-rollback-restart-retry',
    suiteId: 'state-contracts',
    title: '指定不可用的 Worker Profile，重开宿主后用同一来源修正重试',
    outcomeCriterion: '第一次建任务被拒绝；改正 Profile 后仅创建一项任务，保留主人原文。',
    contractCriterion:
      '失败后无残留信息、任务、订阅、派工或待执行命令；重开宿主后仍无残留；成功时原输入和启动命令各一份，旁观任务不受影响。',
    coverageCriterion: '隔离 Host 实际处理了错误配置和重开后的修正请求，两次使用同一来源 ID。',
  },
  {
    id: 'decision-replay-with-bystander',
    suiteId: 'state-contracts',
    title: '两项任务询问同一个问题，审批重放只影响指定任务',
    outcomeCriterion: '选择拒绝的决定持续有效，相反答复返回冲突；另一个同文问题仍在等待主人。',
    contractCriterion:
      '第一次答复只在目标任务存入一条准确的答复，并安排一次续办；宿主重开、同向重放和相反答复均不改变该事实，不扩权且不改旁观任务。',
    coverageCriterion:
      '两项不同 Task 的受控问题均已落库；第一次审批后重开真实宿主，再通过 HTTP 实际提交重复与相反的决定。',
  },
] as const;
