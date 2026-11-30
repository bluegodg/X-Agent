# X-Agent

**X-Agent 是一个持续在线的个人超级管家。** 你可以把几件事同时交给它，在平常使用的渠道补充要求，然后回去做自己的事。它替你操作合适的 Agent，记住每件事由谁承办、相关资料在哪里，把可以使用的成果送回来。遇到需要你取舍的事，它会把问题和依据一起带给你。你也可以随时查看实际执行过程。

X-Agent 的 Router–Worker 架构受到 DeepSeek 团队 Super-agent 设计的启发。常驻中控 **Router** 担任你的私人幕僚长（Personal Chief of Staff），在授权范围内组织和协调工作。Pi、DeepSeek Harness、Codex 和 Claude Code 作为 **Worker**，在各自的原生会话中执行任务。项目的长期目标是成为你的**个人事务操作系统（Personal Operating System）**，让分散在不同渠道、设备和 Agent 里的工作，都能围绕你的目标持续开展。[DSH Super-agent 的设计原则](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/000-philosophy.md)

![读书会任务的 Task 视角。主人发出「请给周五的读书会写一句中文欢迎词。」，下方收到了欢迎词和一版更简短的措辞，任务显示已完成。](docs/workbench-reading-club.png)

## 启动

在一台电脑上即可开始。准备你想给中控使用的模型服务凭据，例如 DeepSeek、OpenAI、Anthropic 或 Google 的 API Key。Worker 默认使用执行设备上对应 Agent 自己的账号或密钥。

**1. 安装依赖。** 准备 Node.js 24（24.13.0 或更高的 24.x）和 pnpm 11.28.5，在项目根目录运行下面的命令。没有 pnpm 时，先运行 `npm install --global pnpm@11.28.5`。

```sh
pnpm install --frozen-lockfile
```

**2. 打开工作台。** 运行以下命令，然后打开[本机工作台](http://127.0.0.1:4312/)。首次使用时，在网页设置至少 12 个字符的工作台密码。以后用这个密码登录。

```sh
pnpm dev
```

**3. 连接模型。** 点首页的「设置中控模型」，或进入「设置 → 中控模型」。选择提供方和模型，粘贴 API Key，点「保存中控设置」。

**4. 选好执行任务的 Agent。** 如果执行设备上的 Pi 已经配置好，可以直接发任务。如果是全新安装，进入「设置 → Worker 预设 → 设备上的模型与密钥」，选择本机的 Pi 和「为这个 Agent 指定模型」，填入要给 Pi 使用的提供方、模型和 Key。也可以选择设备上已经登录的 Codex 或 Claude Code。[选择 Worker](docs/usage.md#选择-worker)

要看一次 Pi 的交付，点「新任务」，展开「执行选项」选择 Pi，发送「请给周五的读书会写一句中文欢迎词。」在 **Task 视角**查看收到的欢迎词。用 Ctrl+C 停止服务，下次运行 `pnpm dev` 后仍可查看原有任务。

Worker 可以在执行设备上读写文件、运行命令，实际范围由运行它的系统账号、Agent 的权限设置和你选择的 Worker 预设共同决定。

### 使用 Docker

使用 Docker Compose v2.20.0 或更新版本时，**先设工作台密码，再启动容器**。可在部署面板设置 `X_AGENT_OWNER_PASSWORD`，也可在项目根目录的 `.env.next` 写入下面一行。

```dotenv
X_AGENT_OWNER_PASSWORD=你为工作台选择的密码（至少12个字符）
```

在项目目录运行

```sh
docker compose --env-file .env.next up --build -d
```

打开[本机工作台](http://127.0.0.1:4312/)，用刚设置的密码登录，按上面第 3、4 步在网页配置模型。容器里的 Pi 使用容器自己的凭据。如果已在部署环境设置工作台密码，可以省略 `--env-file .env.next`。

### 多机部署

需要多台设备时，可以让云端中控持续在线，由执行设备主动连接；同一任务的工作区可以在设备之间同步。Worker 可选 Pi、DSH、Codex 或 Claude Code。部署面板使用项目根目录的 `Dockerfile`，容器端口为 `4312`；给 `/state` 和 `/activation` 挂载数据卷，可以保留任务、工作台密码和助手身份。[连接执行设备](docs/usage.md#部署与连接设备) · [工作区同步与换机](docs/usage.md#工作区与同步)

### 按需配置

| 你想做什么 | 怎么做 |
| --- | --- |
| 用命令行发送消息 | 保持中控运行，新开终端运行 `pnpm cli message "你好"` 或 `pnpm cli tasks`。默认本机连接自动使用本次安装的凭据。 |
| 修改登录密码、查看谁还登录着工作台 | 从侧栏打开「设置」，进入「账户与安全」。可以查看浏览器的登录记录，也可以让某个浏览器退出。改密后当前浏览器保持登录，其他浏览器需要用新密码重新登录。 |
| 指定新任务交给谁 | 在「设置 → Worker 预设 → 新任务派工偏好」选择默认执行设备，以及普通任务和复杂任务分别优先使用的 Agent。默认普通任务用 Pi，复杂任务用 Codex。也可以为单个任务指定设备、模型、思考力度和风格。[Worker 配置说明](docs/usage.md#选择-worker) |
| 部署到自己的服务器 | 在部署面板或服务环境里设置 `X_AGENT_OWNER_PASSWORD`，打开自己的 HTTPS 域名，用这个密码登录。仅运行中控时设 `X_AGENT_HOST_WORKER_ENABLED=false`。[部署与设备接入](docs/usage.md#部署与连接设备) |
| 使用独立记忆服务或更多执行设备 | 单机起步可以只运行 Host。需要时再配置 Tencent MemoryCore 或执行节点，各自使用独立凭据。[运行手册](docs/usage.md#部署与连接设备) |

从旧版升级时，如果你只配置过 `X_AGENT_TOKEN`，可以用原值登录，再到「设置 → 账户与安全」设置独立的网页密码。原有脚本仍能使用原凭据。其他可选设置见[配置示例](.env.next.example)。

### 常用命令

```powershell
pnpm cli message "根据 inbox 里的资料写一份摘要"
pnpm cli tasks
pnpm cli task <任务编号>
pnpm cli input <任务编号> "补充要求……"
pnpm cli task-create "使用原生 DSH 完成这个任务" dsh default host
pnpm cli decisions
pnpm cli decision <决定编号> approve "补充材料或决定理由"
pnpm cli learn preference.language "技术报告默认使用中文"
pnpm cli observe files . 60 "新资料出现时主动准备摘要"
```

默认允许获准的读取、准备和草稿工作；对外协作及记忆披露按任务授权处理。Worker 理解连续输入、自行检查实际结果并报告；中控核对执行归属、未决问题与必要依赖后持久交付，不再调用独立验收模型或自动生成修正任务。关闭 Web 页面不会取消任务。

工作台、飞书私聊、QQ 私聊和 QQ 群聊使用同一套接单策略。一句“你好”可以由 Router 直接回应。需要查资料、生成文件或后续办理时，Router 再决定新建或追加 Task。已核验的主人免接单审批。默认联系人可以委托工作，非联系人可以聊天。QQ 默认使用官方机器人。私聊依据平台好友关系，群内所有成员按联系人处理。在**设置 → 联系人与策略**中可核对 QQ 好友、登记飞书私聊联系人；主人身份在**账户与安全**中单独绑定。[QQ 与飞书接入步骤](docs/usage.md#飞书与-qq)

每条新的工作请求都按发言者和当前授权核对，包括在老 Task 上追加的要求。可以委托工作的人，默认可以使用本次提供的材料并从原会话收取成果。公开群聊保留群受众，主人的私有资料和记忆不会随一条群指令公开。这些约束由 Router、平台资源和交付入口执行。Worker 的原生权限仍由执行设备与 Worker 预设决定。[通信与接单](docs/usage.md#飞书与-qq)

要启用 DSH，在 `.env.next` 设置 `X_AGENT_DSH_ENABLED=true`，然后重启 Host。Web 新任务可选择 Harness、该 Harness 的本地 Profile 和执行设备；CLI 示例中的 `default` 和 `host` 分别是 Profile ID 和节点 ID。设置 `X_AGENT_WORKER_HARNESS=dsh` 可更改未显式选择时的默认值。自定义 DSH Profile 见[配置示例](docs/examples/dsh-profiles.json)。

## Web 工作台

从已绑定为主人的 QQ 或飞书私聊发送「每周一北京时间上午九点，把本周待办发给我」，管家会在原私聊确认，并在每次到期时读取最新待办，把清单发回那里。支持按指定时区每天或每周执行。可以在工作台设置的「主动观察」中查看下次执行时间、暂停或恢复安排。Host 离线错过多个周期时，重启后只补最近一次。

在工作台的「设置 → 主动观察 → 工作议程」中可以托付长期目标、指定成功条件和是否允许派工。Router 在自主工作时段读取获准材料，留下私人草稿、委派实际工作，或在需要主人取舍时向工作台提问。已绑定的主人也可以在私聊中维护议程。[工作议程与验收](docs/work-agenda.md)

在工作台新会话里问「现在有哪些 Worker 在运行？它们用的什么模型、上下文还剩多少？」，Router 主会话会读取执行状态并直接答复。可以按任务或 Worker 追问。执行节点上报原生会话实际提供的模型、思考等级、上下文、MCP 服务及账号限额；答复依据最近的采样，离线设备和未上报的指标会区分说明。在已打开的 Task 内发送补充要求仍是对该任务的追加输入。

在主人私聊或工作台新会话里，也可以说「看看工位机装了哪些 Agent」「把周报预设的风格改为先列风险」或「以后复杂任务优先用 Codex」。Router 可以查询和刷新设备目录、修改 Worker 预设和派工偏好，也能分别切换中控及指定设备上 Pi／DSH 的模型。远端设备回报后才能确认目录已更新。API Key 在工作台设置页填写或更换。

工作台使用 React 和 Assistant UI 的会话、消息和输入框组件。左侧可浏览最近工作和搜索任务，中间阅读当前任务，底部输入框可发送新请求或补充要求。右上角可以打开任务详情、产物和待办审批。手机上，导航收进菜单。

选择任务后，输入框会绑定该任务，“新任务”切回独立请求。支持 Enter 发送、Shift+Enter 换行，以及窄屏侧栏。Web 操作通过原有认证 API 进入中控。

任务对话上方可以切换视角。**Task 视角**按时间显示主人消息、中控交付、提问和审批。提问和审批可在对话里处理，交付附件可在对应答复下下载，支持预览的文件可直接展开。**中控视角**按派工展示 Worker 实际读到的输入、原生输出和工具活动。连续完成的工具调用可按摘要展开，运行中、失败或未收到结果的调用会直接显示。工作台增量读取过程记录，重新打开任务可以回看。旧派工只有活动摘要时会标为历史摘要。远端 Worker 的完整过程记录需要执行节点与 Host 一同升级。

Worker 提交 `report(ready)` 后，原报告和附件按这份答复保存，原生回合可以自然结束。交付给真人前，Router 根据原请求、收件人、渠道和附件决定沿用原文还是重新措辞。主人工作台的普通视角和原消息渠道展示这份定稿，中控视角可以追查 Worker 原文。向另一台 X-Agent 回传的结构化外协结果沿外协协议交付。

前端入口在 [`src/runtime/workbench/main.tsx`](src/runtime/workbench/main.tsx)。`pnpm dev` 启动本地工作台，`pnpm build` 将浏览器资源随 Host 一起构建。按派工回看原生会话参考了 [Multica 的工单执行历史](https://multica.ai/docs/tasks#viewing-run-history)。

Worker 的多 Harness 适配和设备发现参考了 [Multica 的 Agent 适配器](https://github.com/multica-ai/multica/tree/a7a9cecac9c6d57bb9f173d09f6342a40171293f/server/pkg/agent)。X-Agent 的 TypeScript 适配器将原生会话接到本项目的派工、授权与交付流程。

## 实现边界

| 层                                     | 实现与职责                                                                 |
| -------------------------------------- | -------------------------------------------------------------------------- |
| `src/kernel/information`、`decision`   | 信息服务组织来源、话题、订阅和关联。决策服务读取材料并提出建议 |
| `src/kernel/tasks`                     | 任务服务管理目标、授权、Input、Assignment、依赖、问题和交付意图 |
| `src/kernel/execution`                 | 执行服务在 Assignment 上登记位置、Session、执行状态、停止确认和恢复事实 |
| `src/kernel/workspaces`                | 工作区服务登记设备上的目录和任务文件依据。执行节点确认原生 Worker 的实际工作目录 |
| `src/kernel/memory`                    | 记忆服务管理学习、有效版本、任务配发、披露受众和独立投影 |
| `src/kernel/operations`、`policy`      | 持久命令、核对重试、通知与既定授权策略                                     |
| `src/runtime/flows`                    | 用公开接口连接业务流程，不拥有各模块的私有状态                             |
| `src/runtime/adapters`、`node`         | Worker Harness 接入、Tencent HTTP、COM、SQLite、文件、端侧工具与完整原生 Harness 进程  |
| `src/runtime/http.ts`、`web`、`cli.ts` | 认证、校验、展示和调用应用接口                                             |

业务状态和待执行命令同事务提交，模型及网络调用在事务之外。Task 记录长期工作及其主 Worker。Assignment 记录一次连续承办。已排队的后续输入以及必要外协返回的材料由原派工继续处理。结清后收到新的修改要求，或执行迁移至另一台机器时，创建新派工，条件允许时沿用原生 Session。当前受控 Harness 为 Pi、DSH、Codex 和 Claude Code，各自公布可用能力。外部 Agent 的消息送达、接单、结果和整项完成分别记录。

工作台和 CLI 通过 `GET /v1/tasks/:id` 或 `GET /v1/snapshot` 读取 `assignments[]`。每次派工有一个 `assignmentId`。派工启动后，`assignment.execution` 记录执行位置、原生 Session 和执行事实。控制某项后台工作时，同时指定所属任务、派工和工作编号。

当前 Host 使用 SQLite 格式 6。已有旧版工作目录时，为 `X_AGENT_NEXT_DATA_DIR` 和端侧的 `X_AGENT_NODE_DATA_DIR` 分别指定新目录，再启动同版本的 Host 和执行节点。此前的任务与历史保存在原目录。

同一派工可以提交多份有效 `ready`。忙时收到的独立 `followup` 在原派工的原生后续回合处理，`steer` 可以补充正在处理的工作。每份可独立使用的答复以自己的 `replyId` 交付正文和附件。请求人要求一起交付时，等整项工作完成再发。依赖必要外协材料的答复须在 Worker 处理相应版本的材料后提交。向委派方回传的协议 `result` 表示整项受托工作完成。

比如一份周报还缺同事的统计结果，Router 会跟踪这件事，收到结果后安排续办，需要你拍板时回到原对话请示。

Pi Worker 使用原生工具、Skills、AGENTS、扩展、MCP 和本地配置。中控管理会话及提问，Pi 负责内部循环。原生扩展及脚本属于执行节点的可信环境。[选择 Worker](docs/usage.md#选择-worker)

Pi、DSH、Codex 和 Claude Code 通过同一个名为 `x_agent` 的 MCP 服务使用中控工具。执行节点为当前派工的原生 Session 自动配置本机 Streamable HTTP 地址和临时凭据，根据授权、执行位置和 Profile 提供工具。模型可调用 `mcp__x_agent__report` 汇报进度、提问或提交就绪成果。

**Worker 如何取得材料、提交附件**

主人可以在「设置 → 项目工作区」登记项目目录，在任务详情查看 Worker 的实际设备、工作目录和会话。Worker 工作区会增量同步到常驻 Host。原机离线时仍可浏览最后确认的版本，并由主人选择是否据此换机续办。[工作区配置、同步与换机](docs/usage.md#工作区与同步)

- 已知且获准的本机路径可用 Harness 原生工具打开。需要 X-Agent 管理的材料时，`mcp__x_agent__get_resource({resource:"files:inbox/"})` 列出材料及引用。传文件引用或 `artifact:<id>` 可取文本，受信任的原生 Worker 加 `as:"file"` 可取得当前工作区内的副本。历史产物沿用所属 Task 的授权。
- `mcp__x_agent__publish({path:"outputs/report.pdf"})` 将工作区内已有文件保存为中控产物。只有受控文本能力的 Worker 使用 `publish({name:"summary.md",text:"…"})`。Worker 可继续工作，等答复就绪时再用 `report` 提交。已发布的附件由 Host 提供下载，执行设备离线后仍可取回。
- 默认按任务分开的工作区会自动收集 `outputs/`。若预设把多个任务指向一个固定工作区，适配器只自动收集能核实由当前派工写入的文件。在这种工作区用脚本或编辑器生成文件，可显式 `publish` 指定要交付的版本。
- 单份文件支持最多 32 MiB，内联文本提交上限为 1,000,000 字节。超限文件留在执行节点并返回具体原因。联网能力由所选 Harness 和执行环境提供；任务的站点授权继续用于 X-Agent 管理的连接器。

Pi Profile 启用后台命令或子 Agent 后，Pi 的本地扩展在当前 Session 提供 `run_job`、`spawn_subagent` 等工具。Worker 在执行节点启动工作，扩展记录其归属和状态，执行适配器将运行事实交给中控。模型用 `read_work()` 查看列表，用 `read_work({workId})` 读取结果。DSH 通过自己的 jobs 和 subagents 服务执行同类操作。

接入另一种 Harness 时，将 [Worker MCP 服务](src/adapters/harness/worker-mcp.ts) 返回的 URL 和请求头交给其 MCP 客户端。同一个 `/mcp` 地址支持两种连接方式。使用旧协议的客户端先发 `initialize`，随后携带 `Mcp-Session-Id` 调用工具；支持 `2026-07-28` 的客户端可以直接发起无状态请求。两者通过 `tools/list` 看到本次派工获准的同一份工具，通过 `tools/call` 执行。派工结束时适配器关闭端点。

`report(ready)` 受理后，两种协议都返回 `recorded` 和供适配器关联业务答复的 `x-agent/replyId`。旧协议在同一个 MCP Session 内重发相同请求可以取回原就绪回执。新协议中，每次交换独立，客户端不能将 JSON-RPC 请求编号用作跨请求的业务去重凭据。最终交付仍按派工和业务答复记录核对。启动或恢复 Worker 的原生 Session、追加输入、观察消费和停止执行由各 Harness 的生命周期适配器负责。

输入消费区分 `queued`、原生历史 `read` 和后续回合 `covered`；受管后台 job／独立 Pi 子 Agent 的结果通过稳定输入唤醒父会话。Loop idle、子工作结束与任务验收分别判断。仅覆盖已注册工作，不包含任意扩展自行派生的进程。

DSH 使用自身原生 jobs／subagents 服务。X-Agent 记录其输入消费、执行状态、结果回读和停止事实。原生 Profile 的权限与模型参数保持配置语义，Skills／插件／MCP 配置保留在执行节点。DSH 当前不支持受管工作的 handoff／reattach，会明确拒绝；脱离本地观察仍不代表远端已停止。

Worker 的记忆由中控先登记再交付，按既定策略自动处理。越出授权的请求会保存问题并请示，拒绝后可无记忆续办。中控使用的记忆也关联后续 Task。涉及上下文失效时，派工和 Session 留下记录，后续受控模型请求及网络重试核对 Host 当前状态。影响任务条件时，中控保存上下文复核事项。已准入请求与对外送达消息保留历史事实。

Tencent MemoryCore 是独立私有服务。Core 离线时仍保留有效事实及投影待办。执行节点主动通过 WebSocket 接收云端派工、追加输入、停止和实时文件请求，文件内容用 HTTPS 传输。设备接入和备份操作见[使用与部署](docs/usage.md)。

## 验证

Benchmark 1.4.0 分别记录使用方结果、程序契约和目标路径覆盖，支持从原始证据离线重判。

```powershell
pnpm typecheck
pnpm test
pnpm build
pnpm smoke:pi
pnpm smoke:dsh         # 原生 DSH 会话与文件、进程工具
pnpm smoke:native-worker # 真实模型使用 Skill、脚本与 MCP
pnpm smoke:memory      # 需配置真实 X_AGENT_MEMORY_URL/TOKEN
pnpm smoke:nodes       # 真实模型、Host 和两个独立端侧进程
pnpm smoke:workspace   # 真实 Router 和 Pi，在独立节点写草稿，两端重启后从主人聊天取回
pnpm smoke:workspace-sync       # 三个独立节点，核对增量传输、离线接管和冲突保护
pnpm smoke:workspace-sync-task  # 真实 Router 和 Pi，在另一台执行节点续办同一任务
pnpm smoke:system      # 真实 Core、两个 Host、两个独立端侧 Pi
pnpm smoke:work-agenda # 隔离 Host，真实 Router 自主发现、静默、派工交付及跨目标取舍
pnpm smoke:ui <已完成的 kernel-system 证据目录>
pnpm smoke:workbench   # 独立数据、受控模型端口，真实 Edge 浏览器界面回归
```

真实模型冒烟会产生 API 调用。组合冒烟使用隔离身份，将证据写入本机 `.x-agent-next/verification`。Core 地址和凭据通过 `KERNEL_MEMORY_URL/TOKEN` 或 `X_AGENT_MEMORY_URL/TOKEN` 配置。`smoke:proactive` 和 `smoke:collaboration` 运行同一组完整组合场景。

真实多进程验证包含主动工作、两种外协、源材料核验、Session 丢失重建、设备迁移和 Host/端侧硬重启续办。Web 已在实际 Edge 桌面及 390px 视口检查，CLI 与持久任务状态一致。

## 部署与历史原型

默认 Compose 启动当前 Host。已在 Ubuntu 上从源码构建镜像，通过工作台接口登录、让 Pi 完成首个任务，并在重新创建容器后读回该任务。云端中控与两台执行设备另有公网验证记录。生产负载尚待验证。[运行手册](docs/usage.md#部署与连接设备)

飞书私聊、QQ 私聊、QQ 群聊和主人工作台共用 Router 的会话判断。管家可以直接在原会话回复、保持安静，或把需要办理的事归入 Task。QQ 官方机器人接收平台订阅范围内的群消息，开启「接收所有消息」后未被提及时也能接收。保留的 OneBot 个人号实验仍使用好友关系和首次互动规则。[私聊与群聊配置](docs/usage.md#飞书与-qq)

运行旧原型沙箱使用 `pnpm dev:legacy`，它会创建独立身份和数据目录。旧容器配置和镜像入口仅作历史参考，保存在 `deploy/compose.legacy.yaml.reference` 和 `deploy/Dockerfile.legacy.reference`。部署当前工作台使用根目录的 [compose.yaml](compose.yaml) 或 [Dockerfile](Dockerfile)。

## 许可证

本仓库发布的 X-Agent 原创代码采用 Apache-2.0 许可证。第三方依赖和素材遵循各自的许可条款。工作台中四种 Agent 标识的来源、版权及品牌条款见[图标声明](AGENT-ICON-NOTICES.txt)。[项目许可证全文](LICENSE)
