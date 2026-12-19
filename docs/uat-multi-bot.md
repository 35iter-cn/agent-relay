# UAT · 多 bot Slack 交互

重构多 bot 路由、会话、提示词或线程读取之后，按本文在**真 Slack + 真浏览器**里跑一遍。
这不是单测的替代品：`bun test` 证明代码怎么想，这里证明用户在群里看到什么。

- 用例号 `UAT-<n>`，和 spec 的 AC 编号并列写在标题里（例：`UAT-5（AC-5）`）。
- 判定只有三种：**PASS** / **FAIL** / **未验**。FAIL 不算失败，粉饰才算。
- 每条都要留证据：`ts`、文件路径、命令输出。只写「看起来没问题」等于没跑。

## 0. 前置

### 0.1 daemon

```bash
systemctl --user is-active agent-relay.service
journalctl --user -u agent-relay.service --since '-5 min' --no-pager | grep -E 'socket-hello|error' | tail
ps -eo pid,lstart,args | grep '[c]li.mjs serve'
```

- 每个配置的 bot 都要有一条 `socket-hello`。
- 跑分支代码时 daemon 的 `ExecStart` 指向 worktree（systemd drop-in）；这时**必须**确认 PATH shim 存在，
  否则 worker 里的 `agent-relay` 会解析到主检出，缺了分支新加的子命令：

```bash
cat ~/.config/agent-relay/bin/agent-relay        # 第一行 shebang，第二行 exec …/cli.mjs
~/.config/agent-relay/bin/agent-relay thread --help | head -5
```

### 0.2 取值（本文不写死任何平台 id）

```bash
CFG=~/.config/agent-relay/config.json
CHANNEL=$(python3 -c "import json;print(next(g['channel'] for g in json.load(open('$CFG'))['groups'] if g['name']=='system'))")
TEAM=$(python3 -c "import json;print(json.load(open('$CFG')).get('team',''))")   # 没有就打开 Slack 后从地址栏取
BOTS=$(python3 -c "import json;print(' '.join(f\"{b['name']}={b['botUser']}\" for b in json.load(open('$CFG'))['bots']))")
echo "channel=$CHANNEL bots=$BOTS"
```

### 0.3 浏览器

用 `chrome-win`（见 `using-agent-browser` 技能）以你自己的 Slack 账号操作 Slack Web。

- **地址只走** `https://app.slack.com/client/<team>/<channel>` 和 `…/thread/<channel>-<ts>`。
  不要用 `https://<workspace>.slack.com/archives/…`：它会跳到「正在启动桌面应用」，把人挡在门外。
- 桌面 App 不算观察面，截图和结论都以浏览器为准。
- 发送一条消息后**必须**用 API 复核它真的落库了；浏览器里输入框清空不等于发出去了：

```bash
slack() { python3 - "$@" <<'PY'
import json,sys,urllib.request,urllib.parse,os
cfg=json.load(open(os.path.expanduser('~/.config/agent-relay/config.json')))
tok=next(b['botToken'] for b in cfg['bots'] if b['name']==sys.argv[1])
method=sys.argv[2]; params=dict(a.split('=',1) for a in sys.argv[3:])
data=urllib.parse.urlencode(params).encode()
req=urllib.request.Request(f'https://slack.com/api/{method}',data=data,
  headers={'Authorization':'Bearer '+tok,'Content-Type':'application/x-www-form-urlencoded'})
print(json.dumps(json.load(urllib.request.urlopen(req)),ensure_ascii=False,indent=1))
PY
}
slack pi conversations.history channel=$CHANNEL limit=3
```

## 1. 路由

**UAT-1（AC-3）只邀请了一个 bot 的频道，不 @ 也应答。**
在一个只加了单个 bot 的频道里，以用户身份发一条不带 `@` 的顶层消息。预期：该 bot 回复，消息落进这条新消息的 thread。

**UAT-2（AC-4）两个 bot 都在的频道，不 @ 谁都不回。**
同频道发一条不带 `@` 的顶层消息。预期：两个 bot 都不说话，`conversations.history` 里只有用户那条。

**UAT-3（AC-5 的一半）点名只叫醒被点的那一个。**
`@` bot A 发一条。预期：只有 A 回。再 `@` bot B 发一条。预期：只有 B 回，A 闭嘴。
两种 mention 都要试：成员列表里的（`U…`）和应用条目里的（`B…`）。

**UAT-4（独占说话人）裸跟帖只跟当前说话人。**
在 UAT-3 的 thread 里，不带 `@` 跟一句。预期：仍是刚才被叫的那个 bot 回；另一个继续沉默。
再 `@` 另一个 bot：预期它接手，前一个停止回应后续裸跟帖。

**UAT-5（AC-5）一条消息同时 @ 两个 bot。**
预期：两个 bot 各回一条，作者分别是自己，互不占用对方的 session。

**UAT-6（AC-6）同 thread 上 A 还在跑时 @B。**
让 A 接一个要跑几十秒的活，回合没结束时 `@B` 发一条。预期：B 立刻开始，不等 A 结束。

## 2. 提示词

**UAT-7（AC-11）首轮是整套模板，续轮只有用户消息。**
同一个 `(thread, bot)` 连说两轮，取两轮的原文：

```bash
# grok：~/.grok/sessions/*/prompt_history.jsonl 最新两条（同 session_id）
# pi：  ~/.pi/agent/sessions/--<cwd slug>--/*_<session key>.jsonl 里 role=user 的 content
```

预期：首轮 = 用户消息 + 「你的处境」+「可用的 agent-relay 命令」+「thread 聊天记录是上下文的一部分，每轮开始读取一次」+ loop 的 NOOP 约定 + 「回复规则」；
续轮 = 只有用户消息，没有模板、没有线程背景块。两轮都不该出现「交付标准」（它在 agent config 里）。

**UAT-8（AC-7 / AC-11）agent 自己读 thread，且读的是增量。**

```bash
python3 -c "
import json,glob,os
for f in glob.glob(os.path.expanduser('~/.config/agent-relay/threads/*.json')):
    d=json.load(open(f)); print(f.split('/')[-1], d.get('cursors'), len(d['messages']))"
grep -c 'agent-relay thread read' <该 bot 的 session 文件>   # 必须 ≥1，且不是只在模板文本里出现
```

预期：**每轮（含只有一条消息的首轮）都有这个 bot 的 cursor**；窗口从它自己上一条消息之后起算；**它自己的回复不出现在自己的窗口里**；消息带 `username` / `user_id` / `user_type`，正文提及保持 `<@U…>`，解析不出来才把 `username` 退成 `unknown`；
读不到的 thread 返回 `{ok:false,error,hint}` 而不是报错崩掉。

**UAT-9（AC-10）grok 只投结论，不投过程句。**
让 grok 做一件要调工具的事（例如「现在几点了，用一句话说」）。预期：Slack 里只有最终那句话，
没有「先查一下…再核对…」这类过程句；ACP 侧这些文本以 `stopReason: toolUse` 收尾，短的过程句不进 Slack（达到 `NARRATION_MIN_CHARS` 的实质叙事在 conversation / scheduled / wake / auto-wake 里当场单独投一条，loop 轮一律不投）。

## 3. 复杂场景

**UAT-10（AC-12）先聊 grok，再问 pi 怎么看。**
1. 新顶层消息 `@grok`：让它用两句话说明某个话题，等它回。
2. 同 thread `@pi 你怎么看 <grok> 刚才那条回复？`。

预期：pi 的 prompt 只有用户这句话；它的窗口包含 grok 那条与用户问句，`latest` 指向问句；
回答里能准确复述 grok 说的内容（引错或泛泛而谈都算 FAIL）。

**UAT-11（AC-9）notice / loop 由归属 bot 发出。**
触发一条 stall 或一轮 loop。预期：消息作者是绑定的那个 bot，不是默认 bot。

**UAT-12 定时轮次落回自己的 thread。**
用 `agent-relay schedule --platform slack --key <会话键> --name <名字> --in 2m` 排一轮，等它跑完。
预期：回复出现在**该会话所在的 thread**，不是频道顶层。

## 4. 已知坑

| 现象 | 原因 / 处置 |
| --- | --- |
| 打开 Slack 就跳「正在启动桌面应用」 | 用了 `/archives/…` 链接；改用 `app.slack.com/client/…` |
| 多 bot 频道里 `@` 了却没反应 | 要写 Slack 原生 `<@U…>`；纯文本 `@name` / `@name:id` 不算 mention |
| 行内代码里的 `<@U…>` 显示成字面量 | 整段 code span 只有 `<@U…>` 时，relay 会去掉外层反引号；span 里还有别的字、以及围栏代码块，保持原样 |
| 浏览器里「发出去了」，Slack 却没有 | 线程面板可能还在加载或焦点错位；用 API 复核 `conversations.replies`，必要时点发送按钮再按 Enter |
| worker 里 `agent-relay` 没有新子命令 | daemon 跑 worktree，但 PATH 先命中主检出；检查 `~/.config/agent-relay/bin/agent-relay` 是否指向当前 cli.mjs |
| 同一轮读两次 `thread read`，第二次是空的 | 游标读后即前移；这是设计，不是 bug |
| 自己的回复出现在自己的窗口里 | 不该发生；`selectWindow` 会按 `botUser` 过滤 |
| 定时/自启一轮的消息跑到频道顶层 | `resolveThread` 认不出会话键；见 UAT-12 |

## 5. 执行记录

| 日期 | commit / 版本 | 谁跑的 | 结论 | 备注 |
| --- | --- | --- | --- | --- |
| 2026-12-02 | `211cdbb` | pi | 路由 / 提示词 / grok 单句 PASS；预读 thread FAIL（PATH 指向主检出） | 修于 `211cdbb`、`e29738f` |
| 2026-12-02 | `211cdbb` | pi | UAT-3/4/9/10 PASS：裸跟帖只 grok 回、@pi 只 pi 回；两个 bot 的 cursor 都落下；pi 准确复述 grok 的 `7F3A` | UAT-12 待 `e29738f` 重启后补跑 |

## 6. 池化 UAT（Spec 03）

池化改变了 worker 生命周期和投递路径，跑法比多 bot 路由多两层：**怎么把 daemon 切到分支**，以及**切坏了怎么回来**。下面的步骤和 §0–§3 的用例分开，按需组合。

### 6.1 切到分支（带安全网）

不要改主检出的分支，用 systemd drop-in 指到 worktree：

```bash
# 1. 备份配置（回滚要用）
cp ~/.config/agent-relay/config.json ~/.config/agent-relay/config.json.uat.bak

# 2. 写 drop-in（%h 是 home；路径不要带空格）
mkdir -p ~/.config/systemd/user/agent-relay.service.d
cat > ~/.config/systemd/user/agent-relay.service.d/uat.conf <<'UNIT'
[Service]
ExecStart=
ExecStart=%h/.bun/bin/bun <worktree>/src/cli.mjs serve
UNIT

# 3. 池化与短超时是常量，不是 config.json 键（retired key 会让 daemon 起不来）。
#    UAT 要短超时，就在 worktree 里改 src/shared/limits.mjs：
#    POOL_ENABLED / POOL_MAX_SESSIONS / POOL_MAX_AGE_MS / POOL_FIRST_FRAME_MS
#    WORKER_IDLE_MS / SYNTHETIC_SETTLE_MS

# 4. 先挂 10 分钟启动看门狗，再 daemon-reload
systemd-run --user --on-active=10min --unit=uat-boot --collect <rollback.sh>
systemctl --user daemon-reload
```

`rollback.sh` 必须幂等：删 drop-in、还原 `config.json.uat.bak`、`daemon-reload`、重启、验证
`socket-hello` 和 `ps` 回到主检出。启动看门狗只负责“分支起不来”，冒烟通过就撤掉。

**重启要留后手**：daemon 一重启，Slack 上的 agent 也会断，包括正在跟你对话的那个。用
`agent-relay schedule --in 90s` 先排一个恢复任务（prompt 指向一份 PLAN 文件），重启后它会自己接上；
同时 `touch` 一个 heartbeat 文件，挂 5 分钟一次的看门狗：heartbeat 超过 20 分钟没更新就回滚。
20 分钟是**心跳间隔**，不是 UAT 总时长——每个用例结束重置一次，跑 90 分钟也没关系。

### 6.2 恢复

```bash
rm -f ~/.config/systemd/user/agent-relay.service.d/uat.conf
cp ~/.config/agent-relay/config.json.uat.bak ~/.config/agent-relay/config.json
systemctl --user stop uat-boot.timer uat-watchdog.timer
systemctl --user daemon-reload
systemctl --user restart agent-relay.service
# 验证：ps 回主检出、四个 bot 各一条 socket-hello、PATH shim 指回主检出
```

### 6.3 池化用例

配置：先把 `src/shared/limits.mjs` 改成短超时——`POOL_ENABLED=true` 本来就是、
`POOL_MAX_SESSIONS=3` 本来就是，其余四项改成 `POOL_MAX_AGE_MS=60s`、`POOL_FIRST_FRAME_MS=120s`、
`WORKER_IDLE_MS=120s`、`SYNTHETIC_SETTLE_MS=20s`（文件的现值是 4h / 30m / 3h / 10m，不改就测不出池化）。
所有用例带 `UAT-<n>` marker。config.json 里不再有这些键，改键会让 daemon 拒绝启动。

- **UAT-13（AC-1）两个 thread 同 pid**：同 bot 两个新 thread 各问一句；`ps` 看一个 `agent-relay`
  worker pid，日志 `acp-session` 两行同 `poolId`。
- **UAT-14（AC-2）并发不串**：两个 thread 同时发 `sleep 8` 再回各自 marker；两个 thread 只收到自己的。
- **UAT-15（AC-3）idle 关闭**：把 `maxAgeMs` 临时调大（否则 maxAge 先回收，掩盖 idle），
  两个会话空闲超过 `idleMs`；日志应有 `pool-slot-close`（`closed:true`）、`session/close`
  或 RPC 进程退出，最后一条摘掉后进程退出。
- **UAT-16（AC-4）杀池后 load**：让 bot 记住一个数字；`kill -9` 池 pid；下一轮问同一个数字，应能答出。
- **UAT-17（AC-5）取消单会话**：thread A 跑长任务，thread B 用 `job cancel` 取消 A 的 job；
  A 收到停止通知，B 和同进程兄弟会话不受影响。
- **UAT-18（AC-7）满槽开新池**：三个会话占满 `maxSessions` 后再开一个；日志出现第二个
  `acp-pool-spawn`，两个 pid 并存。
- **UAT-19（AC-8）maxAge 换血**：空闲池超过 `maxAgeMs` 消失；下一轮 `session/load` 后仍记得上下文。
- **UAT-20（AC-9）thread read**：同一 bot 两个 thread 里让它读本 thread；必须用 prompt 里的
  `--channel/--thread/--bot`，裸 `thread read` 在共享池里会读到进程 env 的第一条会话。
- **UAT-21（AC-11）单表情**：消息从受理（含排队）起只有一个该 bot 的表情，`turn_start` 不换名，
  完成 / 失败 / 中断后摘除；第二轮仍有；缺 `reactions:write` 的 bot 只记一条日志、不发占位消息。
- **UAT-22（AC-13）schedule 的 key**：让 agent 按 prompt 里的 `--key` 排一轮；`scheduled.key`
  等于本 thread 的 key，回复落回本 thread。
- **UAT-23（AC-14）auto-wake**：让 grok 起一个宿主后台任务，settle 后看 wake 正文是否回原 thread；
  无终端时等 `syntheticSettleMs` 兜底。只回 NOOP 的 wake 不能算通过。
- **UAT-24（AC-15）RPC idle**：pi 或 omp 跑一轮，settle 后等 `idleMs`；进程应退出。跑超过
  `idleMs` 的一轮不应被空闲时钟关掉。
- **UAT-25（AC-10）重启孤儿池**：`KillMode=process` 下 SIGKILL daemon（不是 graceful restart），
  让 worker 活过 daemon；新 daemon `recover()` 后旧池 10s 内消失、相关 conversation/loop job
  `interrupted` 且同 session 拉起 `boot-resume`（`<relay_note kind="restart">`），无 E5001/E5002
  打断通知；scheduled / wake / auto-wake 同样续跑。loop 轮的后继仍是 loop 轮：过程说明不投，
  收尾只在 loop 组发一次，含静默词整条不投。
- **UAT-26（AC-6）首帧**：`firstFrameMs` 调小，让一轮长时间不出首帧；stall 应在预算后触发，
  首帧到了切回 silence。造不出慢首帧就记「未验」，不要拿单测冒充。

- **UAT-27（AC-16）RPC 工具后只投最终答复**：pi 做一件要调工具的事；Slack 只有最终答复，过程句不进。
- **UAT-28（AC-16）pi steer**：pi 跑 `sleep 20`；期间同 thread 再发一句；收到插入回执，日志有 `steer`，
  不排第二轮、不重复回答。
- **UAT-29（AC-16）pi 活跃 job 不被 idle 关**：settle 后立刻起一个 `sleep 150` 的 turn；过了 `idleMs`
  进程仍在，turn 正常结束。
- **UAT-30（AC-16）pi 的 env 兜底**：pi 轮里 `thread read`（不带 flags）仍落到本 thread；
  `schedule` 只带 `--name` / 时间 / stdin，目标来自 `AGENT_RELAY_CONVERSATION_ID`（或 loop 的 `AGENT_RELAY_LOOP_ROUND_ID`）。
- **UAT-31（AC-16）取消 pi job**：取消一个运行中的 pi job；停止通知出现，receipt/progress 摘干净。
- **UAT-32（AC-16）omp 单轮 + idle**：omp 回一个 marker；settle 后等 `idleMs`，进程退出。

### 6.4 池化专属坑

| 现象 | 原因 / 处置 |
| --- | --- |
| 裸 `thread read` 读到别人的 thread | 共享进程的 env 只属于第一条会话；用 prompt 里的 `--channel/--thread/--bot` |
| AC-3 等不到 idle 关闭 | `maxAgeMs` 比 `idleMs` 小，池先被 maxAge 回收；调大 `maxAgeMs` 再测 idle |
| `session/close` 看不到回包 | 看 `pool-slot-close` 的 `closed` 字段；没有该事件时先升级分支 |
| `session/load` 后日志刷 `acp-pool-orphan-update` | 历史帧在 slot 注册前到达；不影响路由，可降级为 trace |
| 线程内发消息静默失败 | 主/线程两个 composer；按 `aria-label` 选编辑器，再在同一个父容器里点 send |
| wake 只有 NOOP | wake 不过滤静默词，NOOP 会照投；AC-14 要的是实际正文，只回 NOOP 不能算 PASS |

### 6.5 执行记录

| 日期 | commit / 版本 | 谁跑的 | 结论 | 备注 |
| --- | --- | --- | --- | --- |
| 2026-12-03 | `bbe2e21` | opencode | AC-1/2/4/5/7/8/9/10/13/15 PASS；AC-11 FAIL（`thinking_face` 残留）；AC-14 PARTIAL（wake 为 NOOP）；AC-3/AC-6 未验 | 证据 `assets/uat-03/`；笔记 `D-11` |
| 2026-12-03 | `dcc046d` | opencode | AC-11/AC-3 PASS；AC-16（RPC 回归）PASS；AC-14 PARTIAL、AC-6 未验 | `assets/uat-03/round2/`；笔记 `D-12` |

## 7. 所有权与读窗口（Spec 04）

这一节验的是「一条消息该叫醒谁」和「唤醒轮读到哪一条」。daemon 切换和回滚同 §6.1 / §6.2。所有用例带 `UAT-<n>` marker。

- **UAT-33（AC-4）根通知的裸回帖归发帖 bot。** 让一个 bot 在频道根发一条通知（loop 结果或 `notice emit`），不带 `@` 回一句。预期：发帖 bot 醒；`job list` 里会话键是 `slack-<通知ts>-<bot>`，不是 `notice-<id>`；journal 没有 `ignore route`。
- **UAT-34（AC-5）通知 thread 内 @ 另一个 bot。** 在上一条的通知 thread 里 `@` 另一个 bot 提问。预期：只醒被 @ 的 bot，会话键是 `slack-<通知ts>-<被@bot>`；原来的发帖 bot 不接这条。
- **UAT-35（AC-7）bot→bot 一跳。** 让 pi 在 thread 里发一条带 `<@grok>` 的正文（例如人让 pi「把结论交给 grok」）。预期：grok 醒，journal 有 `accepted`，回复落同一 thread。
- **UAT-36（AC-14）接力熔断。** 让两个 bot 连续互相 @ 超过 60 跳；第 61 跳目标 bot 不醒，journal 有 `ignore relay-hop`，且**首次**触顶会在 thread 发一条 hop notice（「自动转交已连续 60 次…」）；同一轮后续触顶跳不再重复通知。人再发一句话后预算清零。
- **UAT-37（AC-11 / AC-15）连发 A 再 B。** 同一 thread 先发 A，再立刻发 B（两条都能醒同一个 bot）。预期：A 轮 `thread read` 的 `latest` 是 A、窗口不含 B；B 轮仍能看到 B；A 轮结束后该 bot 的 cursor 等于 A，不是 B。
- **UAT-38（AC-13）stall 根通知的回帖。** 触发一条 stall 通知，回一句「kill」。预期：进入 `slack-<stall ts>-<bot>` 新会话，通知正文里的 job id 能被读到，`job cancel <id>` 真的终止那一轮。
- **UAT-39（AC-6）thread 内通知不抢 thread。** `notice emit --thread <已有 thread 的根 ts>`。预期：消息落在该 thread 内；该 thread 的 speaker 不变；后续裸跟帖仍归原 speaker。
- **UAT-40（AC-9 / AC-10）成员失败按多 bot。** 单测覆盖；真 Slack 只在 bot 被踢/加入后复核一条，不专门造 API 失败。
- **UAT-41（sender context）bot 互评时的 prompt。** 让 pi 在 thread 里用 `<@U…>` 叫 grok；grok 的 `!full` prompt 首段是 `<message_sender>`，`username: grok`、`user_id: <id>`、`user_type: bot`，随后是 `<message_content>`；人对当前发言人的下一轮是 `username: Hao`、`user_id: <id>`、`user_type: human`。`thread read` 同时返回 `members`（`username` / `user_id` / `user_type`）和 `members_more`；正文 mention 保持 `<@U…>`。回复按 common：要给 bot 回复就写 `<@U…>`；只是告知/结束不 @。单测覆盖拼串。
- **UAT-42（入站 mention）双 @ 分工。** 人发 `@grok … @opencode …`；两条 prompt 的 `message_content` 都保留原始 `<@U…>`，并各带 `<message_addressed>` 列出两个 bot；截图不作为指令载体。
- **UAT-43（每轮 message ts）长会话读取。** 同一个 bot 会话连续两轮触发：两轮 prompt 都带本轮 `<message_ts>`（不重复首轮）；模型用 `thread read --channel … --thread … --through <本轮 ts>` 读到中间历史，cursor 推进到本轮，不再停在首轮根消息。

- **UAT-44（loop 换 bot）`loop update --bot` 即时生效。** 对一个已排定的 loop 执行 `agent-relay loop update <id> --bot <另一个 bot>`。预期：不用重启 daemon；下一轮由新 bot 发到 loop 频道，`loop show` 的 `bot:` 已是新值且 `rounds:` 继续累加，`failStreak` 清零；`loop show-run <runId>` 末尾一列是本轮 bot；`--bot` 写成平台没配置的名字被拒（`unknown-bot`），daemon 侧同样拒绝，`loop doctor` 对指向不存在 bot 的 loop 报 `fail`。

### 7.1 执行记录

| 日期 | commit / 版本 | 谁跑的 | 结论 | 备注 |
| --- | --- | --- | --- | --- |
