-- kv 只装真正的标量；schema 版本在 PRAGMA user_version，不在这里
CREATE TABLE meta (
  k TEXT PRIMARY KEY,   -- boot_id / boot_at / boot_notice_id
  v TEXT                -- 开机通知的去重依据：同一台机器的同一个 boot 只发一次 N1001
) STRICT;

-- 一次 agent-relay restart 的请求槽位；单行，seq 只增，新请求替换旧的
CREATE TABLE restart (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  seq           INTEGER NOT NULL,  -- 请求序号，进日志与 N1002
  status        TEXT    NOT NULL,  -- pending / stopping / done / expired / cancelled
  requested_at  INTEGER,           -- 收到请求的时刻，算 waited_ms 用
  reason        TEXT,              -- 请求者给的原因，进 N1002 正文
  deadline_at   INTEGER,           -- 愿意等多久；超过就 expired 并发 E6001
  waited_ms     INTEGER NOT NULL DEFAULT 0,  -- 等线程清空用了多久
  finished_jobs INTEGER NOT NULL DEFAULT 0,  -- 停之前收尾了几轮，进 N1002
  error         TEXT               -- 失败原因
) STRICT;

-- 告警冷却：同一 kind 30 分钟内只发一次
CREATE TABLE alert_mutes (
  kind TEXT PRIMARY KEY,  -- stale（读 thread 失败）/ files（上传失败）
  at   INTEGER NOT NULL   -- 上次发出的时刻
) STRICT;

-- 定时任务定义；每轮都是全新会话
CREATE TABLE loops (
  id            TEXT PRIMARY KEY,   -- intake-slack
  title         TEXT,               -- 消息头部显示名，空则用 id
  cron          TEXT NOT NULL,      -- 五段 cron 表达式
  state         TEXT NOT NULL CHECK (state IN ('armed','paused','deleted')),
  bot_id        TEXT,               -- 由哪个 bot 跑这一轮
  prompt        TEXT,               -- 内联正文（prompt_inline 为真时用它）
  prompt_file   TEXT,               -- 正文文件的规范路径，每轮重读
  prompt_inline INTEGER NOT NULL DEFAULT 0,  -- 内联正文是创建时显式许可的；loop doctor 靠它区分 warn 与 fail
  created_at    INTEGER NOT NULL,
  last_run_at   INTEGER,            -- 上一轮开始时刻
  last_run_id   TEXT,               -- 上一轮 runId
  last_round    INTEGER NOT NULL DEFAULT 0,  -- 轮次计数，只增
  last_outcome  TEXT,               -- ok / noop / failed
  last_skip_at  INTEGER,            -- 最近一次被限速跳过的时间
  fail_streak   INTEGER NOT NULL DEFAULT 0   -- 连续失败数，到 3 自动暂停
) STRICT;

-- 一个 thread 的根消息；Slack 里根消息的 ts 就是 thread_ts，两者同一个值
CREATE TABLE threads (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_ts   TEXT NOT NULL UNIQUE,  -- 根消息 ts
  channel     TEXT NOT NULL,         -- 所在频道
  origin      TEXT NOT NULL CHECK (origin IN ('user','notice','loop_result')),  -- 根消息从哪来
  root_text   TEXT,                  -- 用户原话 / 通知正文 / loop 结果；所有 bot 共用一份
  last_msg_at INTEGER,               -- 30 天时钟，prune 时连会话一起级联删
  created_at  INTEGER NOT NULL
) STRICT;

-- 一个 thread 里每个 bot 一条；@ 第二个 bot 就多一条，各带自己的会话
CREATE TABLE conversations (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id        INTEGER NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  bot_id           TEXT NOT NULL,
  agent_session_id TEXT,             -- harness 报回的会话 id，续会话只认它
  created_at       INTEGER NOT NULL,
  UNIQUE (thread_id, bot_id)
) STRICT;

-- relay 主动发出的消息；每条都有自己的消息 id，可选用 bound_conversation_id 绑定一个会话
CREATE TABLE notices (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,  -- 对外 ntc-N
  message_id            TEXT    NOT NULL,   -- 通知自己那条消息的 ts；有人回复后它就是 thread root
  sent_at               INTEGER NOT NULL,   -- 发出时刻
  bot_id                TEXT,               -- 用哪个 bot 发的，回复也归它
  code                  TEXT,               -- N1001 / E4002 这类码；老的自由文本通知为空
  text                  TEXT,               -- 发到 Slack 的正文（含 code:iso 首行）
  prompt                TEXT,               -- 用户回复它时喂给 agent 的正文
  bound_conversation_id INTEGER REFERENCES conversations(id)  -- 绑定的会话；为空就是纯播报。绑定的通知不存 text / prompt
) STRICT;

-- 一轮 = 一条 job：消息进来建一条，终态后留 30 天或 2000 条
CREATE TABLE jobs (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,  -- 对外 job-N
  conversation_id       INTEGER REFERENCES conversations(id),  -- 这一轮跑在哪个会话；loop 轮为空
  kind                  TEXT    NOT NULL CHECK (kind IN ('conversation','scheduled','loop','wake')),
  status                TEXT    NOT NULL CHECK (status IN ('scheduled','queued','running','retrying','answered','done','failed','cancelled','interrupted')),
  target_loop_round_id  INTEGER REFERENCES loop_rounds(id),  -- 排程目标是一轮 loop；不做级联，没跑的排程不能被连坐
  chain                 INTEGER NOT NULL DEFAULT 0,  -- bot 间转交的跳数，上限 60 防乒乓
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,  -- 也是终态时间，prune 与去重都按它
  due_at                INTEGER,           -- 排程轮到期时刻
  expires_at            INTEGER,           -- 到期后最多等多久，超时直接不跑
  late_ms               INTEGER,           -- 实际开始比 due_at 晚了多少
  elapsed_ms            INTEGER,           -- 整轮耗时
  channel               TEXT,              -- 这条消息所在频道
  thread                TEXT,              -- 它所在的 thread
  reply_to              TEXT,              -- 回答落在哪条消息下
  message_id            TEXT,              -- 触发这条轮次的消息
  author_id             TEXT,              -- 谁说的（Slack user id）
  author_username       TEXT,              -- 显示名，进 prompt 的身份标注
  author_type           TEXT,              -- human / bot
  author_bot_id         TEXT,              -- 说话的是哪个 bot，进 prompt
  mentioned             TEXT,              -- 显式 @ 到的 bot 列表（JSON 数组）
  dedupe_id             TEXT    NOT NULL,  -- 去重键：bot:消息ts，或排程名 / loop runId
  name                  TEXT,              -- schedule --name
  bot_id                TEXT,              -- 这一轮由哪个 bot 说话
  text                  TEXT    NOT NULL,  -- 触发正文；排程轮就是排程正文本身
  root_text             TEXT    NOT NULL,  -- 会话首句，给 prompt 做背景
  answer                TEXT,              -- 最终回答，job redeliver 靠它重发
  loop_output           TEXT,              -- loop 轮要投递的结果正文
  loop_round_status     TEXT,              -- loop 轮自己的成败，与 job.status 分开
  noop                  INTEGER NOT NULL DEFAULT 0,  -- 这一轮决定不说话
  ephemeral             INTEGER NOT NULL DEFAULT 0,  -- 自动唤醒轮，只跑不投递
  auto                  TEXT,              -- 自动产生的原因：stall-restart 等
  notice_id             INTEGER,           -- 这一轮是回哪条通知开出来的
  notice_sent           INTEGER NOT NULL DEFAULT 0,  -- 该发的通知已经发过
  attempts              INTEGER NOT NULL DEFAULT 1,  -- 首次投递 + 重开次数
  delivery_attempts     INTEGER NOT NULL DEFAULT 0,  -- 投递重试次数
  empty_retry_at        INTEGER,           -- 空回答重试的时刻
  retry_at              INTEGER,           -- 轮次级延后重试的时刻；排队中也存在，所以不在 job_runtime
  delivery_error        TEXT,              -- 最近一次投递失败的原因；retrying 期间也要能读回
  delivery_retry_at     INTEGER,           -- 下一次投递重试的时刻；同样属于这一行
  wait_for              TEXT,              -- settled：worker 正忙，排队期间就要记，drainInbox 靠它跳过
  wait_logged_at        INTEGER,           -- 等待开始时刻，保证日志只打一次；scheduled 阶段就写
  delivery_failed_at    INTEGER,           -- 第一次投递失败的时刻
  error_code            TEXT,              -- E2002 / E3001 这类码
  error_text            TEXT,              -- 失败原因或 harness 的最后一段输出
  ask_declines          INTEGER NOT NULL DEFAULT 0,  -- 连续被拒的提问次数，到 3 停轮
  ask_declined_at       INTEGER,
  CHECK (
    (kind = 'loop' AND conversation_id IS NULL)
    OR (kind <> 'loop' AND (conversation_id IS NOT NULL OR target_loop_round_id IS NOT NULL))
  )
) STRICT;

-- 一个会话同时只能有一轮在跑，这条不变式由索引保证（loop 轮由 loop_rounds 的唯一键保证）
CREATE UNIQUE INDEX idx_jobs_one_running ON jobs(conversation_id) WHERE status IN ('running','retrying','answered');
-- 只兜住「同一轮的两个跟进排程」；轮次本身还在跑由 keyIsBusy 查 loop_rounds.job_id 的 status
CREATE UNIQUE INDEX idx_jobs_one_target ON jobs(target_loop_round_id) WHERE status = 'running' AND target_loop_round_id IS NOT NULL;

-- 一轮 loop：先有它，后有 thread；发出去之后 thread_id 才有值
CREATE TABLE loop_rounds (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id           INTEGER UNIQUE REFERENCES jobs(id) ON DELETE SET NULL,  -- 可空：job 被清理后 round 留着，等指向它的排程也走完
  loop_id          TEXT    NOT NULL REFERENCES loops(id),
  round            INTEGER NOT NULL,
  agent_session_id TEXT,               -- 这一轮自己的会话，发消息前就有；排程落回这轮时用它续
  thread_id        INTEGER REFERENCES threads(id),  -- 发出去之后才填；为空说明这轮还没产出消息
  trigger          TEXT,               -- tick / manual，进轮次历史
  late_ms          INTEGER,            -- 这一轮比计划晚了多少
  last_line        TEXT,               -- 上一轮的摘要行，本轮 prompt 里显示
  started_at       INTEGER NOT NULL,
  UNIQUE (loop_id, round)
) STRICT;

-- 轮次的运行态：只在轮次存活期间存在，终态即整行删除
CREATE TABLE job_runtime (
  job_id              INTEGER PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
  instance_id         TEXT    NOT NULL,  -- 哪个 daemon 实例在跑这轮
  pid                 INTEGER,           -- worker 进程
  pid_start_ticks     TEXT,              -- 防 pid 复用，判断进程还是不是原来那个
  pool_id             TEXT,              -- ACP 池 id
  pool_session_id     TEXT,              -- ACP 池里的槽位 id；不是对话的 agent_session_id
  started_at          INTEGER,           -- 这一轮开始跑的时刻
  activity_open       TEXT,              -- 当前打开的工具（JSON），看门狗的进度信号
  turn_waiting_at     INTEGER,           -- 开始等首帧的时刻
  waiting_first_frame INTEGER NOT NULL DEFAULT 0,  -- 还没收到任何内容帧
  progress_mode       TEXT,              -- 进度标记的类型（reaction）
  progress_message_id TEXT,              -- 挂在哪个消息上
  progress_name       TEXT,              -- 用哪个 bot 的 emoji
  stall_at            INTEGER,           -- 判定卡住的时刻
  stall_silence_ms    INTEGER,           -- 静默了多久
  stall_reason        TEXT,              -- first_frame / silence / tool
  stall_tool          TEXT,              -- 卡在哪个工具上，进 N3001
  stall_running_ms    INTEGER,           -- 那个工具已经跑了多久
  budget_noticed_at   INTEGER,           -- 75% 预算提醒发出时刻
  budget_graced_at    INTEGER,           -- 工具中途的预算宽限开始时刻
  budget_ends_at      INTEGER,           -- 预算到期的时刻
  budget_ended_at     INTEGER,           -- 预算真的到期的时刻
  loop_notice_at      INTEGER,           -- 45 分钟 N3002 的发出时刻
  loop_notice_count   INTEGER NOT NULL DEFAULT 0,  -- 提醒发了第几次，上限 3
  ask_restart         INTEGER NOT NULL DEFAULT 0,  -- 提问被拒后要重开这一轮
  loop_parked_at      INTEGER            -- loop 轮停机（park）的时刻
) STRICT;

-- 消息里的附件；路径指向本地 uploads，Slack 侧只是引用
CREATE TABLE job_attachments (
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq    INTEGER NOT NULL,  -- 第几个附件，保持原始顺序
  kind   TEXT,              -- image / file
  path   TEXT NOT NULL,     -- 本地绝对路径
  name   TEXT,              -- 原始文件名
  PRIMARY KEY (job_id, seq)
) STRICT;

-- 一条回答被切成几段发出去时，每段的回执
CREATE TABLE job_parts (
  job_id     INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,  -- 第几段
  message_id TEXT    NOT NULL,  -- 这一段发出去的消息 id
  hash       TEXT,              -- 内容哈希，防重复发送
  sent_at    INTEGER,
  PRIMARY KEY (job_id, seq)
) STRICT;

-- 被 steer 的消息的投递回执（转发到别的 thread 时才有）
CREATE TABLE job_receipts (
  job_id     INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq        INTEGER NOT NULL,
  channel    TEXT,
  message_id TEXT,
  at         INTEGER,
  PRIMARY KEY (job_id, seq)
) STRICT;

-- 轮次运行期间插进来的消息（后台任务完成、用户打断）
CREATE TABLE job_steers (
  job_id      INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  ts          TEXT,     -- 后台任务 id（bg-xxxxxxxx）
  message_id  TEXT,     -- 注入内容对应的消息，可空
  at          INTEGER,
  text        TEXT NOT NULL,  -- 注入的正文
  chars       INTEGER,        -- 长度，用于限流
  disposition TEXT,           -- queued / live：进队列还是当场插进去
  consumed    INTEGER NOT NULL DEFAULT 0,  -- 已被这一轮消费
  kind        TEXT,           -- wake：后台任务完成
  PRIMARY KEY (job_id, seq)
) STRICT;

-- 哪个 bot 正在某个 thread 里裸回复；防止两个 bot 抢着回答
CREATE TABLE thread_speakers (
  thread_ts TEXT NOT NULL,
  bot_id    TEXT NOT NULL,
  PRIMARY KEY (thread_ts, bot_id)
) STRICT;

-- 每轮 loop 的开始时刻，用来限速（每小时轮数上限）
CREATE TABLE loop_round_stamps (at INTEGER PRIMARY KEY) STRICT;

-- thread 之间 bot 转发的跳数，防两个 bot 互相转个没完
CREATE TABLE thread_relay_hops (
  thread_ts TEXT PRIMARY KEY,
  count     INTEGER NOT NULL,  -- 在这个 thread 里已经转发了多少次
  ts        INTEGER NOT NULL   -- 最后一次转发的时刻
) STRICT;

CREATE INDEX idx_jobs_status     ON jobs(status);
CREATE INDEX idx_jobs_conv_status ON jobs(conversation_id, status);
CREATE INDEX idx_jobs_created    ON jobs(created_at);
CREATE INDEX idx_jobs_due        ON jobs(due_at) WHERE due_at IS NOT NULL;
CREATE INDEX idx_jobs_target_round ON jobs(target_loop_round_id) WHERE target_loop_round_id IS NOT NULL;
CREATE UNIQUE INDEX idx_jobs_dedupe ON jobs(dedupe_id);
CREATE UNIQUE INDEX idx_jobs_name   ON jobs(name) WHERE name IS NOT NULL;
CREATE INDEX idx_conv_thread     ON conversations(thread_id);
CREATE INDEX idx_threads_last    ON threads(last_msg_at);
CREATE INDEX idx_notices_sent    ON notices(sent_at);
CREATE INDEX idx_notices_bound   ON notices(bound_conversation_id);