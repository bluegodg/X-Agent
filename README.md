<h1>
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/x-agent-cover-mobile.png">
    <img src="docs/assets/x-agent-cover.png" alt="X-Agent · 持续在线的个人超级管家">
  </picture>
</h1>

<p align="center"><a href="#启动"><strong>本机启动</strong></a>　·　<a href="#同一任务的中控视角">工作台演示</a>　·　<a href="docs/usage.md">使用与部署</a></p>

**X-Agent 是一个持续在线的个人超级管家。** 你可以把几件事同时交给它，在平常使用的渠道补充要求，然后回去做自己的事。它替你操作合适的 Agent，记住每件事由谁承办、相关资料在哪里，把可以使用的成果送回来。遇到需要你取舍的事，它会把问题和依据一起带给你。你也可以随时查看实际执行过程。

X-Agent 的 Router–Worker 架构受到 DeepSeek 团队 Super-agent 设计的启发。常驻中控 **Router** 担任你的私人幕僚长（Personal Chief of Staff），在授权范围内组织和协调工作；Pi、DeepSeek Harness、Codex 和 Claude Code 在各自的原生会话中执行。项目的长期目标是成为你的**个人事务操作系统（Personal Operating System）**，让分散在不同渠道、设备和 Agent 里的工作，都能围绕你的目标持续开展。[DeepSeek Super-agent 设计原则](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/000-philosophy.md)

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/workbench-delivery-mobile.png">
  <img src="docs/assets/workbench-delivery.png" alt="X-Agent 工作台示例。用户把读书会时长补充为 30 分钟，随后收到分为暖场、共读和收束三个环节的提纲，以及可打开的 Markdown 文件。">
</picture>

Task 视角里的两条要求和一份交付，来自同一项读书会任务。下文的中控视角也使用这组示例数据。[打开图中的 Markdown 文件](docs/examples/reading-club.md)

## 你可以怎样用它

- **在聊天里交代工作。** 从工作台、飞书私聊或 QQ 发来要求，X-Agent 可以在原会话答复。已经派出去的工作，点进对应任务就能补材料、回答问题，也能在中控视角回看 Worker 实际用过的工具。[连接飞书与 QQ](docs/usage.md#飞书与-qq)
- **把一件事长期托付给它。** 在已绑定的主人私聊里说「每周一北京时间上午九点，把本周待办发给我」，到时会在同一私聊收到清单。如果托付的是长期目标，可以写明怎样算办好、是否允许派工，以及什么情况需要问你。[工作议程](docs/work-agenda.md)
- **在另一台设备上继续。** 在工位机上写到一半的草稿，出门时可以从工作台迁到笔记本接着改。原设备离线时，可以先查看中控最后收到的版本，再决定是否接手。[连接设备与同步工作区](docs/usage.md#工作区与同步)

## 启动

一台电脑即可体验。准备 Node.js **24.13.0 或更高的 24.x**、**pnpm 11.28.5**，以及一个给中控使用的模型 API Key。需要安装 pnpm 时，运行 `npm install --global pnpm@11.28.5`。

```sh
git clone https://github.com/bluegodg/X-Agent.git
cd X-Agent
pnpm install --frozen-lockfile
pnpm dev
```

1. 打开[本机工作台](http://127.0.0.1:4312/)，首次使用时设置至少 12 个字符的工作台密码。点「设置中控模型」，选择提供方和模型，保存 API Key。
2. 选一个做事的 **Worker**。本机的 Pi 配好后就可以接单，也可以选已经登录的 Codex 或 Claude Code。首次配置 Pi 时，在「设置 → Worker 预设 → 设备上的模型与密钥」中选择本机的 Pi，为它指定提供方、模型和密钥。[选择 Worker](docs/usage.md#选择-worker)
3. 点「新任务」，在「执行选项」选好 Worker，试试下面两句话。第二句发在同一任务里，随后可以在 **Task 视角**打开交付的文件。

> 帮我给周五的《小王子》读书会整理一份讨论提纲，存成 Markdown 文件。
>
> 只有 30 分钟，开场留一个新朋友也能回答的问题。

关闭浏览器后，运行中的 Host 会继续办理任务。Worker 使用执行设备上的系统账号和原生 Agent 权限读写文件、运行命令。

### 使用 Docker

使用 Docker Compose v2.20.0 或更新版本。在部署环境配置 `X_AGENT_OWNER_PASSWORD`，或在项目根目录的 `.env.next` 中为它设置一个至少 12 个字符的密码。使用该文件时，从项目根目录运行

```sh
docker compose --env-file .env.next up --build -d
```

若已在部署环境设置密码，可省略 `--env-file .env.next`。打开[本机工作台](http://127.0.0.1:4312/)，登录后分别配置中控模型与 Worker。容器内的 Pi 使用容器自己的凭据。[部署到服务器](docs/usage.md#部署与连接设备) · [备份与恢复](docs/usage.md#备份与恢复)

## 同一任务的中控视角

切到「中控视角」可以回看 Pi 收到的补充要求，展开工具调用，核对它读过哪份文件、读到了什么。

<picture>
  <source media="(max-width: 600px)" srcset="docs/assets/workbench-session-mobile.png">
  <img src="docs/assets/workbench-session.png" alt="同一个读书会任务的中控视角。Pi 的第一次派工先后收到两条要求，写入并读取提纲，随后提交文件和答复。">
</picture>

<details>
<summary>播放操作演示 · 从交付文件切到 Worker 的执行过程</summary>

![在 Task 视角预览文件，切换到中控视角，再展开 Pi 的工具调用](docs/assets/workbench-walkthrough.gif)

</details>

## 实现边界

中控 **Router** 负责接单、派工、请示与交付。承办任务的 **Worker** 在原生会话中使用工具、检查成果并交稿。一项 Task 可以经历多次派工，用户始终能在原任务找到要求、答复和附件。[运行机制与代码入口](docs/runtime.md)

## 验证

`pnpm typecheck` 检查类型，`pnpm test` 运行受控测试，`pnpm build` 构建 Host 和工作台。浏览器回归、真实模型、跨设备执行和恢复各有对应的冒烟入口。[按场景选择验证命令](docs/runtime.md#验证)

## 许可证

X-Agent 原创代码采用 [Apache-2.0 许可证](LICENSE)。工作台使用的第三方 Agent 标识见[图标声明](AGENT-ICON-NOTICES.txt)。
