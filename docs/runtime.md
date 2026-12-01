# X-Agent 运行机制

[默认 Host 入口](../src/runtime/main.ts)加载运行配置和工作台登录凭据。[服务装配](../src/runtime/composition.ts)将中控 Router、任务管理、各设备上的 Worker、存储和外部通信接入同一个运行时。部署和命令行操作见[使用与部署](usage.md)。

## 从工作台到中控

[工作台](../src/runtime/workbench/main.tsx)使用 React 和 Assistant UI 的会话、消息及输入框组件。`pnpm dev` 启动本地工作台，`pnpm build` 将浏览器资源随 Host 一起构建。工作台和 CLI 通过认证 API 进入中控，共享同一套任务状态。

工作台新会话、飞书私聊、QQ 私聊和 QQ 群聊由 Router 判断如何处理。普通问候可以直接在原会话回答，群内也可以保持安静。需要查资料、生成文件或后续办理时，Router 决定新建或追加 Task。在已打开的 Task 中发送的消息归入该任务。[信息关联与分发](../src/runtime/flows/information.ts) · [通信与接单策略](usage.md#飞书与-qq)

**Task 视角**显示主人消息、向真人交付的定稿和附件、提问及审批。**中控视角**按派工增量读取 Worker 实际收到的输入、原生输出和工具活动。重新打开任务可以接着回看。工作台按派工展示原生会话的方式参考了 [Multica 的工单执行历史](https://multica.ai/docs/tasks#viewing-run-history)。

## 实现边界

| 入口 | 职责 |
| --- | --- |
| [中控主会话](../src/kernel/coordinator/) | 管理中控会话、事件和回合，记录工作议程及其进展。 |
| [信息服务](../src/kernel/information/)与[决策服务](../src/kernel/decision/) | 组织消息来源、话题、订阅与关联，读取材料并提出建议。 |
| [任务服务](../src/kernel/tasks/) | 管理目标、授权、输入、派工、依赖、问题和交付意图。 |
| [执行服务](../src/kernel/execution/) | 在所属派工登记执行位置、原生 Session、执行状态、停止确认与恢复事实。 |
| [工作区服务](../src/kernel/workspaces/) | 登记设备上的目录和任务文件依据。执行节点确认原生 Worker 的实际工作目录。 |
| [记忆服务](../src/kernel/memory/) | 管理学习、有效版本、任务配发、披露受众与独立投影。 |
| [持久命令](../src/kernel/operations/)与[授权策略](../src/kernel/policy/) | 保存待执行的副作用、核对重试，根据既定授权决定执行或请示。 |
| [运行时流程](../src/runtime/flows/) | 通过业务模块的公开接口衔接信息处理、执行、通信和交付。 |
| [运行时适配器](../src/runtime/adapters/)、[执行节点](../src/runtime/node/)与[存储](../src/runtime/storage/) | 接入 Worker Harness、记忆与通信服务、SQLite、端侧文件和原生进程。 |
| [HTTP](../src/runtime/http.ts)、[工作台](../src/runtime/workbench/)与[命令行](../src/runtime/cli.ts) | 认证、校验、展示和调用应用接口。 |

业务状态与待执行命令同事务提交，模型和网络调用在事务之外。重启或远端结果不明时，可以依据原执行标识和回执核对副作用，再决定是否重试。

## 任务、派工与交付

Task 表示长期工作，记录目标、授权和主 Worker。Worker 是承办这项工作的 Agent。Assignment 表示该 Worker 的一次连续承办，Session 是它实际使用的原生会话。工作台和 CLI 可以从 `GET /v1/tasks/:id` 或 `GET /v1/snapshot` 的 `assignments[]` 读取每次派工的 `assignmentId`。启动后，`assignment.execution` 记录执行位置、原生 Session 及执行事实。控制后台工作时同时指定任务、派工和工作编号。

| 发生的事 | 哪次派工负责 |
| --- | --- |
| 工作中收到补充，或另一个独立要求已排队 | `steer` 可补入当前工作，`followup` 进入原派工的原生后续回合。 |
| 周报还缺同事的统计结果 | 中控跟踪必要外协，收到结果后安排原派工处理相应版本。需要主人决定时回到原对话提问。 |
| 工作结清后又要求修改，或将任务迁往另一设备 | 建立新派工。条件允许时可以沿用原生 Session。 |

Worker 自查成果，每份可独立交付的 `report(ready)` 按自己的 `replyId` 保存原报告和附件，一次派工可以有多份。中控核对授权、执行归属、未决问题与必要依赖。请求人要求合并交付时，等整项工作完成再发。

向真人交付前，Router 根据原请求、收件人、渠道和附件决定沿用原文或重新措辞。Task 视角与原会话展示定稿，中控视角保留 Worker 原文。另一台 X-Agent 发来的委托通过协作协议回传，协议 `result` 表示整项受托工作完成。消息送达、接单、取得结果和整项完成分别记录。[任务服务](../src/kernel/tasks/) · [派工执行流程](../src/runtime/flows/execution.ts)

## 原生 Worker 与工具

Pi、DSH、Codex 和 Claude Code 各自公布可用能力，并通过同名 `x_agent` MCP 服务使用中控工具。执行节点只为当前派工配置本机 Streamable HTTP 地址和临时凭据。工具清单按授权、设备和 Profile 提供。Pi 继续使用执行节点上的原生工具、Skills、AGENTS、扩展、MCP 和本地配置。启用的原生扩展和脚本属于该设备的可信环境。[原生 Harness 适配器](../src/adapters/harness/) · [选择 Worker](usage.md#选择-worker)

**输入与后台工作。** `queued` 表示输入已排队，`read` 表示已进入原生历史，`covered` 表示后续回合已覆盖该输入。Pi Profile 启用后台命令或子 Agent 后，当前 Session 可用 `run_job`、`spawn_subagent` 等工具。`read_work()` 查看列表，`read_work({workId})` 读取结果。已登记工作的结果通过可识别的输入唤醒父会话。主循环空闲、子工作结束、Task 完成各有对应执行记录。扩展自行派生的其他进程超出这套记录范围。

DSH 使用原生 jobs 和 subagents 服务。适配器记录输入消费、运行状态、结果回读和停止确认。Profile 中的权限与模型参数沿用执行节点配置，Skills、插件和 MCP 也保留在执行节点。对 DSH 受管工作请求 handoff 或 reattach 时，适配器会返回不支持。远端停止以执行节点的确认记录为准。

**接入另一种 Harness。** 把[Worker MCP 服务](../src/adapters/harness/worker-mcp.ts)返回的 URL 和请求头交给原生 MCP 客户端。同一 `/mcp` 地址支持两种协议。旧协议客户端先发 `initialize`，随后携带 `Mcp-Session-Id`。支持 `2026-07-28` 的客户端可直接发送无状态请求。两者均通过 `tools/list` 查询本次派工获准的工具，通过 `tools/call` 执行。派工结束时适配器关闭端点。

受理 `report(ready)` 时，返回 `recorded` 及 `x-agent/replyId`。旧协议在同一 MCP Session 内重发相同就绪请求可以取回原回执。无状态协议的 JSON-RPC 请求编号仅在单次交换内有效。交付按所属派工及业务答复核对。原生 Session 的启动、恢复、追加输入、消费观察和停止执行由各 Harness 的生命周期适配器负责。[协议兼容测试](../tests/kernel/worker-mcp.test.ts)

## 工作区、材料与附件

在工作台登记项目工作区后，可以在任务详情查看 Worker 的设备、实际工作目录和会话。执行节点主动用 WebSocket 接收派工、追加输入、停止和实时文件请求，文件内容通过 HTTPS 传输。工作区增量同步到常驻 Host，原机离线时仍可浏览最后确认的版本，由主人决定是否据此换机续办。[工作区与同步](usage.md#工作区与同步)

| Worker 要做的事 | 处理方式 |
| --- | --- |
| 取得材料 | 已知且获准的本机路径可以用原生工具打开。`mcp__x_agent__get_resource({resource:"files:inbox/"})` 列出中控材料及引用。传文件引用或 `artifact:<id>` 可读取文本，受信任的原生 Worker 还可传 `as:"file"` 取得当前工作区的副本。历史产物沿用所属 Task 的授权。 |
| 发布附件 | `mcp__x_agent__publish({path:"outputs/report.pdf"})` 将工作区内已有文件保存为中控产物。仅有受控文本能力的 Worker 可调用 `publish({name:"summary.md",text:"…"})`。执行设备离线后，Host 仍提供下载。 |
| 报告可交付结果 | 默认按任务划分的工作区会自动收集 `outputs/`。多个任务共用固定工作区时，只自动收集能核实由本次派工写入的文件。脚本或编辑器生成的文件可显式 `publish` 指定版本，再用 `report` 提交答复。 |

单份文件上限为 32 MiB，内联文本上限为 1,000,000 字节。超限时文件留在执行节点，工具返回原因。原生联网能力由 Harness 和执行环境提供，通过 X-Agent 管理的连接器访问站点时按任务授权执行。

## 记忆与对外协作

Worker 使用的记忆由中控登记后按授权配发。请求越出授权时会保存问题并请示，遭拒后仍可使用其他获准材料续办。中控使用的记忆也会关联后续 Task。事实失效时，派工和 Session 会留下记录，后续受控模型请求和网络重试需核对 Host 的当前状态。影响任务条件时，中控会登记上下文复核事项。已准入的请求和已经送达的消息保留原有历史。

Tencent MemoryCore 作为独立私有服务运行，服务离线时 Host 仍保留有效事实和投影待办。对外发送时，Router 核对来源、接收者与当前授权。群聊交付保留群受众，从主人私有资料中提取内容另需匹配的披露授权。[记忆服务](../src/kernel/memory/) · [通信流程](../src/runtime/flows/communication.ts)

## 验证

在项目根目录运行 `pnpm typecheck`、`pnpm test`、`pnpm build` 检查类型、运行测试并构建 Host 和工作台。涉及原生模型、多设备或浏览器的改动可以按下表选择冒烟入口。真实模型冒烟会调用配置的模型服务，组合场景使用隔离身份并将证据写入本机 `.x-agent-next/verification`。

| 想核对的结果 | 从项目根目录运行 |
| --- | --- |
| 原生 Pi 或 DSH 会话，文件及进程工具 | `pnpm smoke:pi`、`pnpm smoke:dsh` |
| 真实模型使用 Skills、脚本与 MCP | `pnpm smoke:native-worker` |
| 真实 MemoryCore 接入 | `pnpm smoke:memory`，配置 `X_AGENT_MEMORY_URL` 和 `X_AGENT_MEMORY_TOKEN` |
| 真实模型、Host 与两个独立执行节点 | `pnpm smoke:nodes` |
| 独立执行节点写草稿，重启后从主人聊天取回 | `pnpm smoke:workspace` |
| 三个独立节点间的增量传输、离线接管和冲突保护 | `pnpm smoke:workspace-sync` |
| 真实 Router 和 Pi 在另一台执行节点续办同一任务 | `pnpm smoke:workspace-sync-task` |
| 真实 Core、两个 Host、两个独立端侧 Pi 的主动工作、外协和恢复 | `pnpm smoke:system`。`smoke:proactive` 和 `smoke:collaboration` 使用同一组场景。 |
| 真实 Router 自主发现、静默、派工交付及跨目标取舍 | `pnpm smoke:work-agenda` |
| 对已完成的系统冒烟证据核对界面和持久任务状态 | `pnpm smoke:ui <已完成的 kernel-system 证据目录>` |
| 隔离数据和受控模型端口下的真实 Edge 工作台 | `pnpm smoke:workbench` |

组合场景的 MemoryCore 凭据可用 `KERNEL_MEMORY_URL`、`KERNEL_MEMORY_TOKEN` 或 `X_AGENT_MEMORY_URL`、`X_AGENT_MEMORY_TOKEN` 配置。Benchmark 1.4.0 分别记录使用方结果、程序契约和目标路径覆盖。可运行 `pnpm benchmark:regrade <原始 run.json>` 对已完成的记录离线重判。[基准场景](../scripts/benchmark/suites.json) · [命令定义](../package.json)

已有验证记录包括 Ubuntu 从源码构建镜像、工作台登录、Pi 首个任务及重建容器后的任务找回。另有云端 Host 与两台执行设备的公网记录、桌面及 390 像素宽 Edge 视口检查。真实多进程场景曾覆盖两种外协、源材料核验、Session 丢失重建、设备迁移和 Host／执行节点硬重启续办。评估当前版本时，应按实际运行的入口和证据报告结果。生产负载仍待验证。

## 设计来源与历史原型

Router–Worker 分工受到 DeepSeek 团队 Super-agent 原型启发。多 Harness 适配与设备发现参考了 Multica 的 Agent 适配器，X-Agent 的 TypeScript 适配器将原生 Session 接入本项目的派工、授权和交付流程。[DSH 设计原则](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/000-philosophy.md) · [Multica Agent 适配器](https://github.com/multica-ai/multica/tree/a7a9cecac9c6d57bb9f173d09f6342a40171293f/server/pkg/agent)

当前工作台使用根目录的 [Compose 配置](../compose.yaml)和 [Dockerfile](../Dockerfile)。历史原型通过 `pnpm dev:legacy` 启动，在独立身份和数据目录中运行。旧容器入口保存在 [Compose 参考](../deploy/compose.legacy.yaml.reference)与 [Dockerfile 参考](../deploy/Dockerfile.legacy.reference)。
