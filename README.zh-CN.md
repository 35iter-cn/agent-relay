<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-wordmark-light.svg">
    <img src="docs/assets/logo-wordmark-light.svg" width="320" alt="agent-relay">
  </picture>
</p>

<p align="center">
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

# agent-relay

**在 Slack 里调度本机编码 Agent。**

agent-relay 是一个自托管守护进程，把你机器上已经装好的编码 Agent——**pi、Claude Code、Codex、OpenCode、Grok 和 omp**——接到 Slack bot 后面。给 bot 发消息，Agent 就在代码所在的机器上跑，按 thread 隔离会话，并把结果回帖到 thread。它还支持定时任务与 cron 循环，以及可回复的状态通知。

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Runtime: Bun ≥ 1.1](https://img.shields.io/badge/runtime-Bun%20%E2%89%A5%201.1-fbf0df)](https://bun.sh)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-architecture-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-architecture-light.svg">
    <img src="docs/assets/hero-architecture-light.svg" alt="agent-relay architecture">
  </picture>
</p>

## 演示视频

https://github.com/user-attachments/assets/96ad2fe8-2fe4-4061-a834-cecb709d0c98

60 秒汇总：多 Agent `@mention` 路由 → 单 thread 多 bot 协作 → 自然语言 cron 循环与自动核验。

[English version](https://github.com/user-attachments/assets/e1dbeb2e-fe96-473b-ae8e-ef2a9866830c) · [全部演示场景](./docs/demo/README.md)

## 为什么用 agent-relay

- **一个 Slack 工作区管齐本机 Agent。** 给每个 Agent 配一个 Slack bot，并在配置里选择 harness：`pi`（RPC）、`omp`、`grok`、`claude`（`claude-agent-acp`）与 `codex`（`codex-acp`）（ACP 池化），或 `opencode`（本地 HTTP/SSE）。继续用你已有的 Agent 与模型配置——relay 的配置里只有 Slack token（不含 LLM 厂商密钥），没有托管服务，代码留在本机。
- **跑在代码所在的机器上，可跨机部署。** 每台机器跑一个守护进程——Linux、macOS 或 Windows——并把 bot 接到同一 Slack 工作区。启动触发器（systemd 用户单元、launchd 或 Windows 计划任务）会在登录与重启后把守护进程拉起来。
- **内置定时检查与循环。** 一次性的 `schedule` 任务和 cron 驱动的 `loop` 轮次按时间表跑 Agent，保留轮次历史，连续失败后暂停，并把结果发到对应 Slack 频道。Agent 也可以在对话里给自己排下一次检查。
- **以 thread 为中心的多 bot 协作。** 多个 bot 可共享频道与 thread：普通消息路由到正确的 bot，`@` 提及可把工作交给另一个 bot；每个 `(thread, bot)` 有独立可恢复会话，Agent 用 `agent-relay thread read` 按时间分页读 thread，每次最多 3 条。
- **面向长时间任务。** SQLite 状态与重启恢复、排队轮次、卡住看门狗、取消与转向、分块重试回复与附件、可回复的状态通知——重启或工具卡住时，任务不会凭空消失。

## 支持的 Agent

| Harness                                   | 配置值（`bots[].agent`） | 协议               |
| ----------------------------------------- | ------------------------ | ------------------ |
| pi（默认）                                | `pi`                     | RPC                |
| omp                                       | `omp`                    | ACP（池化）        |
| Codex（经 `codex-acp` 桥接）              | `codex-acp`              | ACP（池化）        |
| Grok                                      | `grok`                   | ACP（池化）        |
| Claude Code（经 `claude-agent-acp` 桥接） | `claude-agent-acp`       | ACP（池化）        |
| OpenCode                                  | `opencode`               | 本地 HTTP/SSE 服务 |

每个 harness 都需要已安装、已登录，并在 `PATH` 上配置好可用模型。也可以传绝对路径或包装脚本；协议按可执行文件的 basename 判定（`grok`、`omp`、`codex-acp`、`claude-agent-acp` 等），无法识别的名称按 pi RPC 处理。`claude` 可作为 Claude worker 的别名（默认二进制为 `claude-agent-acp`）。

## 你需要准备什么

- [bun](https://bun.sh) 1.1 或更新版本
- 可安装 bot 的 Slack 工作区——没有的话可在 [slack.com/create](https://slack.com/create) 创建；你需要在该工作区安装应用的权限（通常是 owner/admin，或经管理员批准）
- 已安装、已登录，并在 PATH 上配置好可用模型的编码 Agent harness——relay 只负责启动并与之通信。安装 harness、配置模型提供商、完成登录都不在 agent-relay 范围内；没有本机配置好的 Agent，relay 无法工作。默认 worker 是 `pi`；支持的 harness 二进制为 `pi`、`grok`、`omp`、`codex-acp`、`opencode`、`claude-agent-acp` 与 `claude`。

  用各自的包或安装器把 harness 全局装好，并先在终端确认对应二进制能跑起来，再启动 relay。例如：

  | Harness  | Agent 二进制       | 全局安装                                                                                        |
  | -------- | ------------------ | ----------------------------------------------------------------------------------------------- |
  | pi       | `pi`               | `bun add -g @earendil-works/pi-coding-agent`                                                    |
  | grok     | `grok`             | `curl -fsSL https://x.ai/cli/install.sh \| bash`                                                |
  | omp      | `omp`              | `bun add -g @oh-my-pi/pi-coding-agent`                                                          |
  | opencode | `opencode`         | `curl -fsSL https://opencode.ai/install \| bash`                                                |
  | claude   | `claude-agent-acp` | `bun add -g @anthropic-ai/claude-code`，然后 `bun add -g @agentclientprotocol/claude-agent-acp` |
  | codex    | `codex-acp`        | `bun add -g @agentclientprotocol/codex-acp`                                                     |

  claude harness 需要同时安装 Claude Code CLI（`claude`）和 ACP 桥接（`claude-agent-acp`）；`codex-acp` 自带兼容的 Codex 依赖，Codex 的模型与 provider 设置放在它自己的 `~/.codex/config.toml`。relay 本身不会安装任何 harness。

### 面向 ACP 的 Codex 设置

Codex 自己把模型、provider 与 catalog 配置放在 `~/.codex/config.toml` 和 `~/.codex/models.json`；relay 不读写这些文件。`codex-acp` 创建新会话时会设置 `agent-full-access` 的 ACP 模式，并接受 relay 的自动权限选择，因此 Codex bot 和其他池化 harness 一样可以无人值守运行。

在 Windows 上，`pi` 的 shell 工具需要 Git Bash（或在 pi 设置里配置 `shellPath`），Agent 才能执行例如 `agent-relay thread read` 这类命令。

### 面向 ACP 的 Claude Code 设置

Claude Code 读取 `~/.claude/settings.json`。当 relay 通过 `claude-agent-acp` 驱动它时，桥接会自动批准提供的权限选项（先 `allow_always`，再 `allow_once`），因此人类不必在 Slack 里回答权限提示。推荐的权限配置仍然是：

```json
{
  "permissions": {
    "defaultMode": "bypassPermissions"
  },
  "skipDangerousModePermissionPrompt": true
}
```

`defaultMode: "bypassPermissions"` 会在不做权限提示的情况下启动每个工具，从而让无人值守的 Slack 轮次可预期。若不显式设置 `defaultMode`，桥接会以 `auto` 模式开启会话。在使用网关或非 Claude 模型时，`auto` 模式会发出分类器警告；并且在 2027 年 2 月 16 日之后，需要检查的操作可能弹出询问或不执行——因此对 relay 来说，bypass 才是可靠选择。已恢复的会话会保留 transcript 里记录的权限模式，所以改完这项设置后请开一个新会话（或 reload 对话）。

**安全：** 使用 `bypassPermissions` 时，每个工具都会在无提示的情况下运行。Slack 频道里只要有该 bot，任何人类用户都可能触发这些工具。可选择在同一 settings 文件里添加 `permissions.deny` 条目，以拦截特定工具或模式。

## 快速开始

### 1. 创建 Slack bot

按 [`docs/slack-bot/create-bot.md`](docs/slack-bot/create-bot.md) 操作。它会用附带的 manifest 创建 Slack 应用、安装到工作区，并给出两个 token（`xapp-…` 与 `xoxb-…`）以及 bot 的 user id。文档也说明了如何创建默认频道并找到其 `C…` id。

### 2. 安装

```bash
bun add -g github:35iter-cn/agent-relay#v0.1.0
```

版本以 `vX.Y.Z` tag 发布，每个 GitHub Release 页面带有该版本的变更说明；流程见 [`docs/release.md`](docs/release.md)。省略 ref 则安装最新的 `main`。

### 3. 配置

创建 `~/.config/agent-relay/config.json`：

```json
{
  "bots": [
    {
      "name": "pi",
      "appToken": "xapp-…",
      "botToken": "xoxb-…",
      "botUser": "U…",
      "agent": "pi"
    }
  ],
  "groups": [{ "name": "system", "channel": "C…" }]
}
```

- `bots` — 每个 Slack bot 一条；第一条是通知与兜底工作的默认 bot。`agent` 默认为 `pi`（`pi`、`grok`、`omp`、`codex-acp`、`opencode`、`claude-agent-acp`，或绝对路径/包装脚本）。`icon` 仅为旧配置保留且已被忽略；进度已改用 Slack 的 Agent Sessions 状态而不是 reaction。应用头像在 Slack app 上配置——见 [`docs/slack-bot/create-bot.md`](docs/slack-bot/create-bot.md#app-avatar-required)。
- `groups` — 用于通知的命名 Slack 频道。约定上 `system` 接收 relay 状态/错误通知，`loop` 接收 loop 轮次结果；若缺失，投递回退到第一个 group。
- `autoUpgrade` — 可选布尔值，省略时为 `true`。设为 `false` 可关闭守护进程的[自动升级](#升级)。
- `workdir` — 可选，所有 worker 的启动目录，省略时为 `~/code`。填绝对路径或以 `~/` 开头的路径。每次启动 worker 都会检查；目录不存在或不是目录时，worker 改在系统临时目录启动，并记录 `workdir-fallback` 警告。
- `slackFormat` — 可选，`"rich_text"`（默认）或 `"markdown"`。`"rich_text"` 使用 relay 自己的 AST 渲染器输出显式 `rich_text`/`table` blocks；`"markdown"` 把 agent 的 Markdown 交给 Slack 的 `markdown` block 渲染。
- 顶层只接受 `bots`、`groups`、`autoUpgrade`、`workdir` 与 `slackFormat`；未知字段会在启动时被拒绝。没有 `allowedUser`：频道里有 bot 时，任何人类用户都可以给它发消息。

切勿把这些 token 提交进仓库。

### 4. 启动

```bash
agent-relay service install   # 写入启动触发器；升级说明要求时再跑一次
agent-relay up                # 启动守护进程
agent-relay status            # 检查是否在运行
```

已安装触发器时，`up` 通过服务启动；没有触发器时则直接跑守护进程。`serve` 在前台运行。各系统细节（Windows S4U 开机任务、macOS LaunchDaemon 的 `PATH`、Linux 的 `loginctl enable-linger`）见 [作为服务运行](#作为服务运行)。

### 5. 开始对话

在 Slack 频道里给 bot 发消息。频道里只有一个 bot 时，普通消息即可到达；有两个及以上时，用 `@` 提及你要的那个。它会在 thread 里回复，并发送可回复的状态通知。

## 功能一览

| 功能             | 作用                                                                                                                                                           |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 按 thread 会话   | 每个 `(thread, bot)` 保留独立可恢复的 harness 会话。对话空闲 30 分钟后，下一条消息会冷启动并从 thread 重建上下文。                                             |
| 多 bot 路由      | 频道里一个 bot：普通消息即可。多个 bot：用 `@` 提及目标；bot 之间也可通过 `@` 交接 thread。                                                                    |
| 排队             | 按对话排队轮次；最多 10 个 worker 并行。                                                                                                                       |
| 卡住看门狗 | 一轮静默 10 分钟，或卡在同一工具 10 分钟，会发出 stall 通知；可用 `turn cancel` / `turn restart`，或在该通知的 thread 里回复以开启一轮。持续有进展的对话轮次会一直运行；loop 轮次运行 45 分钟后会收到提醒，6 小时后会 park。 |
| Agent 状态与停止 | 每个 bot 按 thread 上报 Slack Agent Sessions 的 `processing` / `active` 状态，并把原生停止按钮接到取消该 thread 的工作；不再使用进度 reaction。                                                                     |
| 取消与转向       | `turn cancel`、`turn restart`（同一 agent 会话中新开一个 turn），以及在 harness 支持时向运行中的 turn 注入转向消息。                                                    |
| 可靠回复         | 长回复会分块并重试；`turn redeliver` 可重发投递失败的回复。Agent 可通过带绝对路径的 Markdown 图片行附上本地文件。                                               |
| 入站文件         | Slack 附件（最多 4 个文件，每个 20 MB）会保存给 Agent。                                                                                                        |
| 可回复通知       | `notice send` 向 group 或频道发状态通知；在频道顶层通知的 thread 里回复，会与发帖的 bot 开启对话。                                                             |
| 定时任务         | `schedule` 为稍后排队一轮（`--in 30m`、`--at <iso>`），目标为创建时所在的对话或 loop 轮次。                                                                    |
| Cron 循环        | `loop create <id> --cron "0 9 * * 1-5" --bot <bot>` 按时钟在每轮新会话中跑 prompt，保留历史（`round list`），连续失败三次后暂停。                                |
| Souls            | `soul` 管理命名身份库（语气、立场、如何称呼人），可按 `(thread, bot)` 绑定到对话。                                                                             |
| 重启恢复         | 状态保存在 SQLite；`agent-relay restart` 会等飞行中的轮次结束后再重启。                                                                                        |

## CLI 参考

```text
agent-relay serve | up | down | status
agent-relay service install | uninstall | status
agent-relay restart [status|cancel]
agent-relay turn list | cancel | restart | redeliver
agent-relay delivery retry <turn>
agent-relay schedule [--name ... --in|--at ...] | schedule list | schedule cancel <name>
agent-relay loop create | list | show | update | pause | resume | delete | run
agent-relay round list [--loop <id>]
agent-relay notice send | list | show
agent-relay thread read
agent-relay soul list | show | set | delete | load | unload
agent-relay conversation reload | status
```

对每个命令运行 `agent-relay <command> --help` 可查看动作与参数。

## 作为服务运行

启动触发器在 Linux 上是 systemd 用户单元，在 macOS 上是 LaunchAgent，在 Windows 上是计划任务。

- **Linux：** 用 `loginctl enable-linger <user>` 可在未登录时于开机启用用户单元。
- **macOS：** 以当前用户安装会写入登录时启动的 LaunchAgent；`sudo agent-relay service install` 会写入系统 LaunchDaemon，在开机时以调用用户身份运行。LaunchDaemon 只有 launchd 的最小 `PATH`；若 harness 在 `~/.bun/bin`、`/opt/homebrew/bin` 等路径，请把 `agent` 设为绝对路径或包装脚本。
- **Windows：** 无管理员权限时注册登录任务；在提升权限的终端中则用 S4U 注册开机任务。

## 升级

每次升级前，先读目标版本的 [GitHub Release](https://github.com/35iter-cn/agent-relay/releases) 说明和对应的 `CHANGELOG.md` 小节；跨版本升级时，中间跳过的版本也要读。然后按说明的顺序执行其中点名的每一步。

```bash
# 先读目标版本的发布说明
bun add -g github:35iter-cn/agent-relay#vX.Y.Z   # 任一已发布 tag；装旧 tag 即回滚
agent-relay service install                      # 刷新启动触发器
# 执行发布说明点名的其他安装后步骤
agent-relay restart
agent-relay status
agent-relay --version
```

`service install` 在首次安装时写入启动触发器，升级时重写它。守护进程运行期间它不碰状态库，由下一次启动完成迁移。在 macOS 和 Windows 上，`agent-relay service install --refresh` 会在守护进程入口未变时保留正在运行的触发器。如果 `service install` 因 drop-in 覆盖了 `ExecStart` 而拒绝，请先自行更新该 drop-in 再重启。

`restart` 会等待飞行中的轮次结束，然后由启动触发器拉起新版本。没有 `update` 或 `rollback` 命令。回滚不会降低状态库的 schema，需要恢复升级前的备份。

### 自动升级

从 GitHub 全局安装、并由启动触发器运行的守护进程，会在启动时和之后每 6 小时检查一次最新正式版，忽略预发布版本。正式版比当前运行版本新时，守护进程会等到没有 running 或 queued 的轮次，且最近结束的一轮已经 settle；尚未到期的定时任务和 loop 不会阻塞升级。随后它把状态库备份到 `~/.config/agent-relay/backups/`，安装该 tag，执行新版本的 `service install --refresh`，再优雅重启。新版本会向 `system` group 发送带新旧版本号的 `N1003` 通知。

升级失败只写日志，并在下一次检查时重试。如果 `service install` 拒绝（例如存在 drop-in），守护进程不会重启。在 `config.json` 中设置 `"autoUpgrade": false` 可关闭自动升级；回滚前也应先关闭。

## 常见问题

**agent-relay 会安装或配置我的编码 Agent 吗？** 不会。relay 只负责启动并与之通信；安装、模型提供商与登录由你自行完成。

**支持哪些聊天平台？** 目前是 Slack（经 Socket Mode，无需公网 URL）。Slack 集成边界隔离在 `src/relay/adapters/slack/`。

**在 npm 上吗？** 目前没有——请按上文从 GitHub 安装。

## 文档

- [`docs/slack-bot/`](docs/slack-bot/) — 创建与更新 Slack bot。
- [`docs/PRODUCT.md`](docs/PRODUCT.md) · [`docs/DESIGN.md`](docs/DESIGN.md) · [`docs/SECURITY.md`](docs/SECURITY.md) — 产品、设计与安全原则。
- [`AGENTS.md`](AGENTS.md) — 给改仓库的 Agent：如何改、测、发。

## 许可证

[MIT](LICENSE) © 2026 Hao
