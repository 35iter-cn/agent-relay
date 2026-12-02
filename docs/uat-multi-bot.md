# UAT · 多 bot Slack 交互

重构多 bot 路由、会话、提示词或线程读取之后，按本文在**真 Slack + 真浏览器**里跑一遍。
这不是单测的替代品：`bun test` 证明代码怎么想，这里证明用户在群里看到什么。

- 用例号 `UAT-<n>`，和 spec 的 AC 编号并列写在标题里（例：`UAT-5（AC-5）`）。
- 判定只有三种：**PASS** / **FAIL** / **未验**。FAIL 不算失败，粉饰才算。
- 每条都要留证据：`ts`、文件路径、命令输出。只写「看起来没问题」等于没跑。

## 0. 前置

### 0.1 daemon

```bash
systemctl --user is-active agent-relay@slack
journalctl --user -u agent-relay@slack --since '-5 min' --no-pager | grep -E 'socket-hello|error' | tail
ps -eo pid,lstart,args | grep '[c]li.mjs serve slack'
```

- 每个配置的 bot 都要有一条 `socket-hello`。
- 跑分支代码时 daemon 的 `ExecStart` 指向 worktree（systemd drop-in）；这时**必须**确认 PATH shim 存在，
  否则 worker 里的 `agent-relay` 会解析到主检出，缺了分支新加的子命令：

```bash
cat ~/.config/agent-relay/bin/agent-relay        # 第一行 shebang，第二行 exec …/cli.mjs
~/.config/agent-relay/bin/agent-relay thread help | head -3
```

### 0.2 取值（本文不写死任何平台 id）

```bash
CFG=~/.config/agent-relay/config.json
CHANNEL=$(python3 -c "import json;print(json.load(open('$CFG'))['slack']['groups']['system'])")
TEAM=$(python3 -c "import json;print(json.load(open('$CFG'))['slack'].get('team',''))")   # 没有就打开 Slack 后从地址栏取
BOTS=$(python3 -c "import json;print(' '.join(f\"{k}={v['botUser']}\" for k,v in json.load(open('$CFG'))['slack']['bots'].items()))")
echo "channel=$CHANNEL bots=$BOTS"
```

### 0.3 浏览器

用 `chrome-win`（见 `using-agent-browser` 技能）以 `allowedUser` 的身份操作 Slack Web。

- **地址只走** `https://app.slack.com/client/<team>/<channel>` 和 `…/thread/<channel>-<ts>`。
  不要用 `https://<workspace>.slack.com/archives/…`：它会跳到「正在启动桌面应用」，把人挡在门外。
- 桌面 App 不算观察面，截图和结论都以浏览器为准。
- 发送一条消息后**必须**用 API 复核它真的落库了；浏览器里输入框清空不等于发出去了：

```bash
slack() { python3 - "$@" <<'PY'
import json,sys,urllib.request,urllib.parse,os
cfg=json.load(open(os.path.expanduser('~/.config/agent-relay/config.json')))
tok=cfg['slack']['bots'][sys.argv[1]]['botToken']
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

预期：**每轮（含只有一条消息的首轮）都有这个 bot 的 cursor**；窗口从它自己上一条消息之后起算；**它自己的回复不出现在自己的窗口里**；author 与正文提及都是 `name:id`（`Hao:U…` / `pi:U…`），解析不出来才退成 `unknown:<id>`；
读不到的 thread 返回 `{ok:false,error,hint}` 而不是报错崩掉。

**UAT-9（AC-10）grok 只投结论，不投过程句。**
让 grok 做一件要调工具的事（例如「现在几点了，用一句话说」）。预期：Slack 里只有最终那句话，
没有「先查一下…再核对…」这类过程句；ACP 侧这些文本以 `stopReason: toolUse` 收尾，不进 Slack。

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
| 多 bot 频道里 `@` 了却没反应 | 打出来的是纯文本 `@name`，不是真 mention；用 `<@U…>` 或从补全列表里选 |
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
