# QQ 登录恢复

适用于由 systemd 托管、启动命令含 `-q 助手QQ号` 的单账号 NapCat Shell。恢复检查与 Router 分开运行，使用同机 OneBot 的 16199 端口和 NapCat WebUI 的 16099 端口。生产通知通过已绑定的主人飞书私聊送达。

把同目录的两个 Python 脚本放在 `/usr/local/lib/x-agent/`，把 `.service` 和 `.timer` 放在 `/etc/systemd/system/`。脚本和配置由 root 持有，通知脚本需要可执行。创建 `/etc/x-agent/napcat-session-recovery.env` 并填入当前部署的值。

```ini
QQ_ACCOUNT=助手的数字QQ号
NAPCAT_UNIT=对应的systemd服务名.service
NAPCAT_DATA=/var/lib/xagent-napcat
FEISHU_ENV_FILE=/正式部署的绝对路径/private/feishu.env
XAGENT_STATE_DB=/正式部署的绝对路径/state/实例名/kernel.sqlite
```

`FEISHU_ENV_FILE` 指向已有的飞书应用配置。通知程序从 Host 数据库只读查询该应用的主人绑定。应用必须具备主动向该用户发送消息的权限。发送成功以后记录回执状态，同一离线事件重试复用同一个飞书消息 UUID。

运行 `systemctl daemon-reload` 和 `systemctl enable --now napcat-session-recovery.timer` 启用。通过 `journalctl -u napcat-session-recovery.service` 查看检查结果。用 `systemctl disable --now napcat-session-recovery.timer` 关闭后续定时检查。

登录失效时先给 NapCat 自行重连的时间，再用已有账号尝试快速登录。确认快捷登录身份失效或缺少该账号的历史登录记录、且已进入扫码阶段并生成新码时，才给飞书发提醒。主人可在 Codex 调取当前二维码，用助手 QQ 在手机确认。确认目标账号实际在线后结束本次恢复。
