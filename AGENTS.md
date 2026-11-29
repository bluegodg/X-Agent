# X-Agent 开发指南

## 术语与表达

回复、文档、代码审查、图表和代码注释一律使用完整的职责名称或实际代码标识符，禁止用单个字母代称模块、服务或其他程序实体。引用架构图时也要写出节点含义，例如“任务记忆协调”“信息关联与分发”，或“执行调度服务（`ExecutionService`）”。

## 从哪里入手

默认 Host 由 `pnpm dev` 启动。从 [runtime/main.ts](src/runtime/main.ts) 进入，[composition.ts](src/runtime/composition.ts) 说明服务怎样装配。涉及旧原型时再查 `src/core`、`src/host` 和 `dev:legacy`。完整模块归属见 [README 的实现边界](README.md#实现边界)。

| 要改的行为 | 从这里追 |
| --- | --- |
| 一条消息应归入哪个 Task，作为工作请求还是参考材料 | [InformationFlow](src/runtime/flows/information.ts) 负责路由；归入 Task 后从 [TaskService](src/kernel/tasks/index.ts) 追业务状态。 |
| 提问、补充输入、续办或换设备 | [TaskService](src/kernel/tasks/index.ts) 持有问题、输入和 Assignment；[RuntimeExecutionFlow](src/runtime/flows/execution.ts) 与 [ExecutionService](src/kernel/execution/service.ts) 负责派工执行、投递与恢复。 |
| Pi／DSH 怎样接收输入、产生答复 | 从 [Worker 适配器](src/runtime/adapters/execution/) 追到对应 [Harness](src/adapters/harness/)。 |
| 记忆能否读取或披露，消息怎样发给外部协作者 | 查[记忆域](src/kernel/memory/)的授权与接收者范围；对端身份、消息关联和交付由 [CommunicationFlow](src/runtime/flows/communication.ts) 衔接。 |

## 哪些决定仍然有效

v0.2.1 功能架构是冻结基线。维护者在有内部设计资料时一并查阅已采纳的精简决定；具体路径按下列主题查阅，再用当前入口和测试核对。遇到差异，说明设计要求与实际行为分别是什么。单个旧实现、研究笔记或历史冒烟结果都不足以推翻已采纳的决定。

- **Task、Worker、Assignment 和 Session 各有身份。** Assignment 表示一次连续承办。每份可独立交付的 ready 按自己的 replyId 交付，已排队的后续工作和待返回的必要外协仍归原派工。工作结清后新提的修改使用新 Assignment，可以沿用原生 Session。执行位置、输入回执和恢复事实归所属 Assignment。[实现边界](README.md#实现边界)
- **Worker 自查成果，中控确认归属并交付。** Worker 执行、检查并报告；中控核对授权、执行归属、未决问题和必要依赖。旧规格中的逐份结果独立模型验收与自动 `revise` 流程已取消。
- **业务输入与原生投递分层。** `work/reference` 表示输入承担的业务责任，`steer/followup/passive` 表示投递时序。普通材料答复关联原 Task 后沿已有输入路径继续；原生对话框和权限审批须匹配具体请求。
- **持久化和副作用分开。** 业务状态与待执行命令同事务提交，模型和网络调用在事务外执行。处理重试、重启或远端结果不明时，按已有标识和回执核对，再决定是否重试。变更记忆访问或对外发送时，同样保留原有授权、来源和接收者检查。[实现边界](README.md#实现边界) · [运行与恢复](docs/usage.md#备份与恢复)

## 改完怎么验证

从仓库根目录按改动选择检查。跨入口行为要从实际入口验证，例如材料回答既可能来自问题卡，也可能来自聊天。下面是常用入口。

| 改动 | 验证 |
| --- | --- |
| Kernel、Runtime 或适配器的依赖方向 | `pnpm exec vitest run tests/kernel/layers.test.ts` |
| 问题回答、输入时序、活动派工与结束后的续办 | `pnpm exec vitest run tests/kernel/material-question-lifecycle.test.ts tests/kernel/input-delivery-policy.test.ts` |
| 跨 Host 协作提问、迟到或重复的答复 | `pnpm exec vitest run tests/kernel/communication-question-freshness.test.ts tests/kernel/collaboration-questions.test.ts` |

TypeScript 改动用 `pnpm typecheck`；需要全量回归时用 `pnpm test`，验证编译产物用 `pnpm build`。涉及真实模型、原生进程或跨 Host 交付的结论，按 [验证入口](README.md#验证) 选相应冒烟，使用隔离身份、数据目录和端口。

报告结果时写清验证到哪一层。命令已入队、输入已进入原生历史、后续回合已覆盖输入、Task 已完成，各有对应证据。只跑了受控测试就标明测试范围。
