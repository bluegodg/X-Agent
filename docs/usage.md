# X-Agent 使用与部署

从[本机启动步骤](../README.md#启动)开始，可以试做一份读书会提纲。要单独试试文字交付，可以发送「请给周五的读书会写一句欢迎词」，收到后在同一任务里追加「改成英文」。Task 视角保留每次交付，中控视角可以回看 Worker 的活动。[查看欢迎词任务截图](workbench-reading-club.png)

## 在工作台办理任务

「新任务」开始独立请求。打开已有任务后，在底部输入框发送的补充说明会归入当前任务。Enter 发送，Shift+Enter 换行。关掉网页后，在线的 Host 会继续办理。手机上的任务列表在导航菜单里。

- **收取成果。** Task 视角按时间展示你的消息和收到的答复。可以直接回答提问、处理审批，在对应答复下展开预览或下载附件。
- **回看过程。** 切到中控视角，按派工查看 Worker 实际读到的输入、原生输出和工具活动。连续完成的调用会折叠成摘要，点开可看详情。旧派工只有摘要时会标为历史摘要。要查看远端 Worker 的完整过程记录，请让执行节点与 Host 一同升级。
- **查询运行状态。** 在工作台新会话中问「现在有哪些 Worker 在运行？用的什么模型，上下文还剩多少？」可以按任务或 Worker 追问。Router 根据执行节点最近一次采样答复，标出离线设备和原生会话尚未上报的指标。

## 账户与登录

在侧栏打开「设置 → 账户与安全」，可以更改密码、查看浏览器登录记录、让指定的浏览器退出。改密后当前浏览器保持登录，其他浏览器需以新密码登录。主人自己的飞书或 QQ 身份也在这里绑定。[绑定聊天账号](#飞书与-qq)

如果旧版安装只配置过 `X_AGENT_TOKEN`，可以用原值登录，再设置独立的工作台密码。已有脚本可继续使用原令牌。Docker 或远程部署在启动前通过部署面板或环境变量设置 `X_AGENT_OWNER_PASSWORD`。[Docker 启动步骤](../README.md#使用-docker)

## 常用命令

保持 Host 运行，在项目根目录新开终端。本机连接自动读取本次安装的管理凭据。远程连接则设置 `X_AGENT_URL` 和 `X_AGENT_TOKEN`。以下命令可分别运行，把尖括号中的编号换成列表返回的实际值。

```sh
pnpm cli message "根据 inbox 里的资料写一份摘要"
pnpm cli tasks
pnpm cli task <任务编号>
pnpm cli input <任务编号> "请把摘要缩成三条"
pnpm cli decisions
pnpm cli decision <决定编号> approve "补充材料或决定理由"
```

指定 Agent、登记偏好或建立观察也可用 CLI。下面的 DSH 示例需要先启用 DSH。`default` 是执行配置的 Profile ID，`host` 是执行设备编号。运行 `pnpm cli help` 查看完整用法。

```sh
pnpm cli task-create "使用原生 DSH 完成这个任务" dsh default host
pnpm cli learn preference.language "技术报告默认使用中文"
pnpm cli observe files . 60 "新资料出现时主动准备摘要"
```

## 定时安排与工作议程

在已绑定为主人的 QQ 或飞书私聊中发送「每周一北京时间上午九点，把本周待办发给我」。Router 在原私聊确认，每次到期读取最新待办并发回该会话。支持按指定时区每天或每周执行。在「设置 → 主动观察」可以查看下次执行时间、暂停或恢复安排。Host 离线错过多个周期时，重启后只补最近一次。

要托付长期目标，可在「设置 → 主动观察 → 工作议程」填写成功条件，并决定是否允许派工。Router 在自主工作时段查阅获准材料、准备私人草稿或委派实际工作，遇到需要取舍的决定会请示主人。已绑定的主人也可以在私聊中维护议程。[工作议程与验收](work-agenda.md)

## 选择 Worker

「设置 → 中控模型」只配置 Router。要给一台设备上的 Pi 或 DSH 指定提供方、模型或 API Key，进入「设置 → Worker 预设 → 设备上的模型与密钥」，先选择设备，再选择 Agent。留空密钥会沿用设备上该 Agent 对所选提供方的凭据；已有单独保存的密钥时，勾选「移除已保存的密钥」可以切回原生凭据。选回「使用这个 Agent 自己的模型和凭据」并保存，即可清除整个覆盖。变更从下次启动执行时生效。远程设备通过 HTTPS 使用专门给它配置的密钥。

在工作台的执行设备列表刷新 Agent 目录，查看每台设备发现了哪些 Agent。在「设置 → Worker 预设」选择设备支持的模型、思考力度及风格，再在新任务里选择该预设。Codex 和 Claude Code 使用执行设备上的安装和账号；在启动节点的系统账号下完成登录。

「设置 → Worker 预设 → 新任务派工偏好」可以指定默认设备，以及普通任务和复杂任务的首选 Agent。默认普通任务使用 Pi，复杂任务使用 Codex。单次指定可在「新任务 → 执行选项」中完成。Worker 读写文件和运行命令的范围由执行设备系统账号、Agent 权限和 Worker 预设共同决定。

也可以在工作台新会话或主人私聊中说「看看工位机装了哪些 Agent」「把周报预设的风格改为先列风险」或「以后复杂任务优先用 Codex」。Router 可以查询和刷新设备目录、修改预设和派工偏好、切换中控或指定设备上 Pi／DSH 的模型。目录刷新以设备回报为准，API Key 在工作台设置页填写和更换。

要启用 DSH，在运行 Worker 的 Host 配置 `X_AGENT_DSH_ENABLED=true`，独立执行节点则配置 `X_AGENT_NODE_DSH_ENABLED=true`，重启相应进程。需要自定义 Profile 时可复制 [DSH 配置示例](examples/dsh-profiles.json)，将目录改为本机路径，并通过对应的 `X_AGENT_DSH_PROFILES_FILE` 或 `X_AGENT_NODE_DSH_PROFILES_FILE` 指定文件。

希望让 DSH 成为未设置派工偏好时的默认 Harness，可在 Host 设置 `X_AGENT_WORKER_HARNESS=dsh`。[环境变量示例](../.env.next.example)

## 部署与连接设备

按 [Docker 启动说明](../README.md#使用-docker)部署常驻 Host。只在其他设备运行 Worker 时，给 Host 设置 `X_AGENT_HOST_WORKER_ENABLED=false`。默认 Compose 将工作台映射到回环地址。要从其他设备访问，用 HTTPS 反向代理连接 Host，并启用 WebSocket 转发。

使用部署面板时选择项目根目录的 [Dockerfile](../Dockerfile)，容器端口为 `4312`。为 `/state` 和 `/activation` 挂载持久卷，以便重建容器后继续使用原有任务、工作台密码和助手身份。容器内运行的 Pi 使用容器自己的凭据。

1. 在工作台的执行设备页面注册设备，设置设备编号并分配独立令牌。
2. 在执行设备上安装项目依赖和要使用的 Agent。在该设备的 `.env.next` 中填写 `X_AGENT_HOST_URL`、`X_AGENT_NODE_ID` 和 `X_AGENT_NODE_TOKEN`，然后在项目根目录运行 `pnpm endpoint`。
3. 在工作台确认设备在线，再选择该设备创建任务。设备默认使用运行 Agent 的系统账号已有的凭据，也可以在网页单独配置该设备的 Pi 或 DSH。

使用内置 MemoryCore 时，另设 `X_AGENT_MEMORY_TOKEN`，运行 `docker compose --env-file .env.next --profile memory up --build -d`。已有独立服务时，给 Host 配置对应的 `X_AGENT_MEMORY_URL` 和令牌。更多环境变量见[配置示例](../.env.next.example)。

## 工作区与同步

在存放项目的设备上准备目录。用 `X_AGENT_WORKSPACE_ROOTS`（Host）或 `X_AGENT_NODE_WORKSPACE_ROOTS`（执行节点）指定可登记的目录和读写权限。在工作台的项目工作区页面选择设备、填写该设备上的绝对路径。只读目录可用来浏览和下载材料；派工时选用可写工作区。

**用 Docker 访问已有项目。** 例如项目在宿主机的 `/srv/projects/bookclub`。在根目录新建 `compose.override.yaml`，把项目挂载给实际执行工作的服务。以下示例由 Host 执行。

```yaml
services:
  x-agent-next:
    volumes:
      - /srv/projects/bookclub:/projects/bookclub
```

在同目录的 `.env.next` 中加入 `X_AGENT_WORKSPACE_ROOTS='[{"path":"/projects/bookclub","access":"write"}]'`，运行 `docker compose --env-file .env.next up -d`，再在工作台登记容器内路径 `/projects/bookclub`。若项目在独立的 Docker 执行节点，在那台设备把卷挂到 `execution-node` 服务，改设 `X_AGENT_NODE_WORKSPACE_ROOTS`，用 `docker compose --env-file .env.next --profile node up -d execution-node` 启动。挂载目录需允许容器中的 `node` 用户进行所选操作。仅供读取的材料使用卷后缀 `:ro` 并将 `access` 设为 `read`。

Worker 开始使用工作区后，文件会增量同步到常驻 Host，范围包括隐藏文件、`.git`、`.env` 和依赖目录。请选择适合上传到自己 Host 的项目目录。在任务详情里可以查看实际执行设备、目录和交付附件。

计划换机时，从任务发起迁移，待同步完成后在目标设备续做。原设备突然掉线时，可以先查看最近已同步版本，再决定是否用这个版本继续。工作区同步覆盖项目文件；换机后能否打开同一段原生会话，还取决于对应 Agent。

## 飞书与 QQ

- **飞书私聊**：在自建应用中启用机器人和长连接，订阅 `im.message.receive_v1`，申请 `im:message.p2p_msg:readonly` 和 `im:message:send_as_bot` 权限，发布应用。在 Host 设置 `X_AGENT_FEISHU_APP_ID` 和 `X_AGENT_FEISHU_APP_SECRET`。
- **QQ 官方机器人**可通过 WebSocket 长连接或 Webhook 接收事件。两种方式都通过腾讯 HTTPS 接口回复到原私聊或原群。

1. 在 [QQ 开放平台](https://q.qq.com/) 创建机器人，在开发设置里取得 AppID 和 AppSecret。在运行 Host 的机器上，从项目根目录执行 `node scripts/configure-qqbot.ts`，按提示输入。密钥输入隐藏，默认写入本机的 `.env.next`；可用 `--output 路径` 指定实际部署文件。部署面板也可设置 `X_AGENT_QQ_BOT_APP_ID` 和 `X_AGENT_QQ_BOT_APP_SECRET`。加载配置后重启 Host，使用 Compose 时指定对应的环境文件。
2. 在 Host 和开放平台选择同一种接收方式。

   - **WebSocket** 适合内网主机。执行配置脚本时加 `--transport websocket`，或设置 `X_AGENT_QQ_BOT_TRANSPORT=websocket`。在平台选择 WebSocket。Host 主动连接腾讯，日志显示“QQ 官方机器人 WebSocket 已就绪”后即可收信。续传位置按机器人账号保存在 Host 数据库中，短暂断线或重启后由腾讯 SDK 尝试续接，网关会话过期后重新鉴权。
   - **Webhook** 是已有部署的默认值。让公网 HTTPS 反向代理把 `POST /v1/im/qqbot/webhook` 转给 Host，保留原始正文、`X-Bot-Appid`、`X-Signature-Timestamp` 和 `X-Signature-Ed25519`。在开放平台填入完整的回调地址，例如 `https://你的域名:8443/v1/im/qqbot/webhook`，保存并验证。[腾讯事件订阅说明](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/event-emit.html)

3. 订阅单聊消息、群 @ 消息，以及好友添加 `FRIEND_ADD` 和删除 `FRIEND_DEL`。要接收未 @ 的群聊，请在开放平台开启「接收所有消息」，并接收 `GROUP_MESSAGE_CREATE`。将测试账号和测试群加入机器人的沙箱范围，或使用已发布且已加入目标群的机器人。[消息收发与平台限制](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html)
4. 用自己的 QQ 私聊新机器人，在工作台「设置 → 账户与安全 → 主人的平台账号」选择刚发的消息并绑定。绑定按应用和平台 OpenID 生效。旧个人号绑定的数字 QQ 号不能用来推断机器人的主人。

官方机器人收到的真人群消息在对应群内按联系人策略办理，群主和管理员也遵守同一规则。私聊依据 QQ 的加好友和删好友事件。接入前已有的好友可先私聊机器人，再由主人到「联系人与策略」点「核对 QQ 好友关系」。查询返回「无好友关系」才登记为非好友；关闭主动推送不会取消好友身份。未取得好友证据时，私聊按非联系人策略处理。[用户信息与好友关系](https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_info.get.html)

私聊交付支持正文和不超过 5 MiB 的授权文件，群内回复沿用群聊的公开受众和文本交付。QQ 可能限制被动回复的时间和次数，Host 只在拿到平台消息回执后确认发送。

OneBot／NapCat 个人号实验仍可显式启用。设置 `X_AGENT_QQ_TRANSPORT=onebot`、`X_AGENT_ONEBOT_SELF_ID` 和至少 16 个字符的独立 `X_AGENT_ONEBOT_TOKEN`；协议端配置反向 WebSocket Universal、同一令牌和 `wss://你的域名/v1/im/onebot/ws`。代理转发 WebSocket Upgrade、Authorization 和 X-Self-ID。默认配置下，即使保留了旧凭据，Host 也不会接受 OneBot 连接。

在「设置 → 联系人与策略」调整接单范围。通过主人私聊操作前，先在工作台绑定相应的主人身份。

工作台与聊天渠道使用同一套接单策略。已核验的主人免接单审批，默认联系人可委托工作，非联系人可聊天。需要办理的请求由 Router 新建或归入已有任务。每条追加要求仍按实际发言者和任务授权核对。获准委托的人可使用本次提供的材料并在原会话收取成果。群聊回复对群成员可见，读取或披露主人私有资料须另有相应授权。[材料、记忆与交付的归属](runtime.md#记忆与对外协作)

## 备份与恢复

源码部署使用默认目录时，先停止 Host 和相关执行节点，再运行：

```sh
node --import tsx scripts/kernel-backup.ts backup --data-dir .x-agent-next --activation-dir .x-agent-activation --to backups/host
node --import tsx scripts/kernel-backup.ts restore --from backups/host --data-dir .x-agent-next-restored --activation-dir .x-agent-activation
```

备份和恢复目标使用新的或空的目录。恢复后，将 `X_AGENT_NEXT_DATA_DIR` 指向恢复的目录再启动。若附件目录在数据目录之外，备份和恢复都需指定 `--artifact-root`。远端设备自己的状态和原生会话目录需要在各设备另外备份。

**备份含有密钥，请存放在仅主人可访问的位置。** 工作台保存的 Router 模型、各执行设备的模型设置及对应 API Key 会随 Host 恢复。浏览设备需要重新登录。本机首次启动可在网页设置密码，Docker 或远程部署使用部署时配置的工作台密码。若恢复命令提示备份里没有模型设置，而你曾在网页里配置过，请在「设置」中重新填写。

当前 Host 使用 SQLite schema 6。升级时若原数据库格式不兼容，保留旧目录，分别用 `X_AGENT_NEXT_DATA_DIR` 和 `X_AGENT_NODE_DATA_DIR` 指定新目录，再启动同版本的 Host 和执行节点。旧任务及历史保存在旧目录。
