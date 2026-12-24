import { createJob } from "../../domain/jobs/model.ts";
import { matchNotice } from "../../application/use-cases/notice-emit.ts";
import {
  ensureConversation,
  ensureLoop,
  ensureThread,
  purgeLoop,
  rememberConversation,
  rememberRound,
  saveConversationFields,
  saveJob,
  saveJobRuntime,
  saveLoop,
  saveNotice,
  saveRestartRow,
  saveThreadRelayHop,
  setAlertMute,
  setMeta,
  setThreadSpeakers,
  deleteThreadRelayHop,
  appendLoopRoundStamp,
  attachRoundThread,
  touchThread,
} from "./write.ts";
import { conversationBusy, conversationIdForKey, parseRoundKey, roundBusy, roundFor, roundById } from "./queries.ts";

const iso = (ms: any): string | null => (Number(ms) > 0 ? new Date(Number(ms)).toISOString() : null);
const rowId = (value: any): number => Number(String(value ?? "").replace(/^job-/, ""));

function jobFromRow(db: any, row: any) {
  let key: string | null = row.key ?? null;
  if (!key && row.conversation_id) {
    key = db.query(`SELECT 'slack-' || replace(t.thread_ts, '.', '') || '-' || c.bot_id AS k
                      FROM conversations c JOIN threads t ON t.id = c.thread_id WHERE c.id = ?`).get(row.conversation_id)?.k ?? null;
  }
  if (!key && row.target_loop_round_id) {
    const round = db.query("SELECT loop_id || '-r' || round AS k FROM loop_rounds WHERE id = ?").get(row.target_loop_round_id);
    key = round?.k ?? null;
  }
  const job: any = {
    id: `job-${row.id}`,
    key,
    session: row.session ?? key,
    conversationId: row.conversation_id ?? null,
    targetRoundId: row.target_loop_round_id ?? null,
    kind: row.kind,
    status: row.status,
    chain: row.chain,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    dueAt: iso(row.due_at),
    expiresAt: iso(row.expires_at),
    lateMs: row.late_ms,
    elapsedMs: row.elapsed_ms,
    answer: row.answer ?? undefined,
    emptyRetryAt: row.empty_retry_at ? iso(row.empty_retry_at) : null,
    progress: null,
    lease: null,
    deliveryFailedAt: row.delivery_failed_at ? iso(row.delivery_failed_at) : undefined,
    waitFor: row.wait_for ?? undefined,
    retryAt: row.retry_at ? iso(row.retry_at) : undefined,
    waitLoggedAt: row.wait_logged_at ? iso(row.wait_logged_at) : undefined,
    deliveryError: row.delivery_error ?? undefined,
    deliveryRetryAt: row.delivery_retry_at ? iso(row.delivery_retry_at) : undefined,
    noop: Boolean(row.noop),
    ephemeral: Boolean(row.ephemeral),
    auto: row.auto ?? undefined,
    noticeId: row.notice_id ? `ntc-${row.notice_id}` : null,
    noticeSent: Boolean(row.notice_sent),
    attempts: row.attempts,
    deliveryAttempts: row.delivery_attempts,
    error: row.error_text ?? null,
    ...(row.error_code ? { code: row.error_code } : {}),
    parts: db.query("SELECT * FROM job_parts WHERE job_id = ? ORDER BY seq").all(row.id).map((part: any) => ({
      i: part.seq, messageId: part.message_id === "" ? null : part.message_id, hash: part.hash, sentAt: iso(part.sent_at),
      ...(part.located ? { located: true } : {}),
      ...(part.uncertain_since != null ? { uncertainSince: part.uncertain_since } : {}),
      ...(part.kind ? { kind: part.kind } : {}),
    })),
    receipts: db.query("SELECT * FROM job_receipts WHERE job_id = ? ORDER BY seq").all(row.id).map((item: any) => ({
      channel: item.channel, messageId: item.message_id, at: iso(item.at),
      ...(item.name ? { name: item.name } : {}),
      ...(item.bot_id ? { botId: item.bot_id } : {}),
    })),
    steers: db.query("SELECT * FROM job_steers WHERE job_id = ? ORDER BY seq").all(row.id).map((item: any) => ({ ts: item.ts, messageId: item.message_id, at: iso(item.at), text: item.text, chars: item.chars, disposition: item.disposition, consumed: Boolean(item.consumed), kind: item.kind })),
    inbound: {
      key,
      session: key,
      text: row.text,
      rootText: row.root_text,
      channel: row.channel,
      thread: row.thread,
      replyTo: row.reply_to,
      messageId: row.message_id,
      authorId: row.author_id,
      authorUsername: row.author_username,
      authorType: row.author_type,
      authorBotId: row.author_bot_id,
      mentioned: row.mentioned ? JSON.parse(row.mentioned) : [],
      dedupeId: row.dedupe_id,
      name: row.name,
      botId: row.bot_id,
      promptFile: row.prompt_file ?? null,
      boundKey: row.bound_key ?? null,
      channelPost: row.channel_post ?? null,
      attachments: db.query("SELECT * FROM job_attachments WHERE job_id = ? ORDER BY seq").all(row.id).map((item: any) => ({
        ...(item.kind ? { kind: item.kind } : {}),
        path: item.path,
        ...(item.name ? { name: item.name } : {}),
        ...(item.mime ? { mime: item.mime } : {}),
      })),
    },
  };
  if (row.raw) job.raw = row.raw;
  if (row.cutoff_at) job.cutoffAt = iso(row.cutoff_at);
  if (row.cutoff_basis) job.cutoffBasis = row.cutoff_basis;
  if (row.auto_terminated) job.autoTerminated = row.auto_terminated;
  if (row.stall_cancelled) job.stallCancelled = true;
  if (row.merged_into) job.mergedInto = row.merged_into;
  if (row.turn_started_at) job.turnStartedAt = row.turn_started_at;
  if (row.last_activity_at) job.lastActivityAt = iso(row.last_activity_at);
  if (row.budget_ms != null) job.budgetMs = row.budget_ms;
  if (row.ask_declines) job.askDeclines = row.ask_declines;
  if (row.ask_declined_at) job.askDeclinedAt = iso(row.ask_declined_at);
  if (row.run_started_at != null) job.startedAt = row.run_started_at;
  const runtime = db.query("SELECT * FROM job_runtime WHERE job_id = ?").get(row.id);
  if (runtime) {
    if (runtime.pid != null || runtime.pid_start_ticks != null || runtime.pool_id != null || runtime.pool_session_id != null || runtime.started_at != null) {
      job.lease = { pid: runtime.pid, startTicks: runtime.pid_start_ticks, startedAt: runtime.started_at, poolId: runtime.pool_id, sessionId: runtime.pool_session_id, instanceId: runtime.instance_id };
    }
    const open = runtime.activity_open ? JSON.parse(runtime.activity_open) : null;
    if (runtime.activity_at != null || open) job.activity = { at: runtime.activity_at ?? runtime.started_at ?? Date.now(), open };
    if (runtime.instance_id) job.instanceId = runtime.instance_id;
    job.waitingFirstFrame = Boolean(runtime.waiting_first_frame);
    job.turnWaitingAt = runtime.turn_waiting_at;
    if (runtime.stall_at != null) job.stallNotifiedAt = iso(runtime.stall_at);
    if (runtime.stall_reason != null) job.stallReason = runtime.stall_reason;
    if (runtime.stall_silence_ms != null) job.stallSilenceMs = runtime.stall_silence_ms;
    if (runtime.stall_tool != null) job.stallTool = runtime.stall_tool;
    if (runtime.stall_running_ms != null) job.stallRunningMs = runtime.stall_running_ms;
    job.progress = runtime.progress_message_id ? { mode: runtime.progress_mode, messageId: runtime.progress_message_id, name: runtime.progress_name } : null;
    if (runtime.budget_noticed_at != null) job.budgetNoticedAt = iso(runtime.budget_noticed_at);
    if (runtime.budget_graced_at != null) job.budgetGracedAt = iso(runtime.budget_graced_at);
    if (runtime.budget_ends_at != null) job.budgetEndsAt = iso(runtime.budget_ends_at);
    if (runtime.budget_ended_at != null) job.budgetEndedAt = iso(runtime.budget_ended_at);
    if (runtime.loop_notice_at != null) job.loopNoticeAt = iso(runtime.loop_notice_at);
    if (runtime.loop_notice_count) job.loopNoticeCount = runtime.loop_notice_count;
    if (runtime.ask_restart) job.askRestart = true;
    if (runtime.loop_parked_at != null) job.loopParkedAt = iso(runtime.loop_parked_at);
    if (runtime.parked_round_minutes != null) job.parkedRoundMinutes = runtime.parked_round_minutes;
    if (runtime.cutoff_at != null && job.cutoffAt == null) job.cutoffAt = iso(runtime.cutoff_at);
    if (runtime.cutoff_basis != null && job.cutoffBasis == null) job.cutoffBasis = runtime.cutoff_basis;
    if (runtime.budget_ms != null && job.budgetMs == null) job.budgetMs = runtime.budget_ms;
    if (runtime.last_activity_at != null && job.lastActivityAt == null) job.lastActivityAt = iso(runtime.last_activity_at);
  }
  return job;
}

function loopFromRow(row: any) {
  return {
    id: row.id,
    title: row.title ?? undefined,
    cron: row.cron,
    state: row.state,
    botId: row.bot_id ?? undefined,
    prompt: row.prompt ?? undefined,
    promptFile: row.prompt_file ?? null,
    promptInline: Boolean(row.prompt_inline),
    createdAt: iso(row.created_at),
    lastRunAt: iso(row.last_run_at),
    lastRunId: row.last_run_id,
    lastRound: row.last_round,
    lastOutcome: row.last_outcome,
    lastSkipAt: iso(row.last_skip_at),
    failStreak: row.fail_streak,
    lastMessageId: row.last_message_id ?? null,
  };
}

export function createRepositories(db: any) {
  const rawOf = new WeakMap<object, any>();
  const proxies = new WeakMap<object, any>();
  const jobCache = new Map<number, { proxy: any; target: any }>();
  const convCache = new Map<string, { proxy: any; target: any }>();

  function hydrateConv(key: string, fresh: any) {
    if (!fresh) return null;
    const held = convCache.get(key);
    if (held) {
      for (const field of Object.keys(held.target)) delete held.target[field];
      Object.assign(held.target, fresh);
      return held.proxy;
    }
    const target = fresh;
    const proxy = proxyFor(target, (t) => convs.persist(t));
    convCache.set(key, { proxy, target });
    return proxy;
  }

  function hydrateJob(row: any) {
    const id = Number(row.id);
    const fresh = jobFromRow(db, row);
    const held = jobCache.get(id);
    if (held) {
      const loop = held.target.loop;
      for (const key of Object.keys(held.target)) delete held.target[key];
      Object.assign(held.target, fresh);
      if (loop) held.target.loop = loop;
      return held.proxy;
    }
    let target: any = fresh;
    const proxy = proxyFor(target, (t) => persistJobObject(t));
    target = rawOf.get(proxy) ?? target;
    jobCache.set(id, { proxy, target });
    return proxy;
  }

  function forgetJob(id: any) {
    const n = rowId(id);
    if (Number.isFinite(n)) jobCache.delete(n);
  }

  function raw(value: any) {
    return rawOf.get(value) ?? value;
  }

  function proxyFor<T extends object>(target: T, persist: (target: any) => void): T {
    const held = proxies.get(target);
    if (held) return held;
    let saving = false;
    const handler: ProxyHandler<any> = {
      get(t, prop, receiver) {
        return Reflect.get(t, prop, receiver);
      },
      set(t, prop, value) {
        t[prop] = value;
        if (!saving) {
          saving = true;
          try {
            persist(t);
          } finally {
            saving = false;
          }
        }
        return true;
      },
      deleteProperty(t, prop) {
        delete t[prop];
        if (!saving) {
          saving = true;
          try {
            persist(t);
          } finally {
            saving = false;
          }
        }
        return true;
      },
    };
    const proxy = new Proxy(target, handler);
    rawOf.set(proxy, target);
    proxies.set(target, proxy);
    return proxy;
  }

  function metaGet(key: any): string | null {
    return db.query("SELECT v FROM meta WHERE k = ?").get(String(key))?.v ?? null;
  }

  function metaSet(key: any, value: any): void {
    setMeta(db, key, value);
  }

  function nextJobId(): string {
    const maxRow = Number(db.query("SELECT COALESCE(MAX(id), 0) AS id FROM jobs").get()?.id ?? 0);
    const prev = Number(metaGet("job_seq") ?? 0);
    const seq = Math.max(prev, maxRow) + 1;
    metaSet("job_seq", seq);
    return `job-${seq}`;
  }

  function jobAddress(key: string | null | undefined, kind: string | null | undefined, origin: string = "user"): { conversationId?: number; targetRoundId?: number } {
    if (!key) return {};
    const conversationId = conversationIdForKey(db, key);
    if (conversationId != null) return { conversationId };
    if (kind === "loop" || kind === "conversation") return {};
    const parsed = parseRoundKey(key);
    if (parsed) {
      const round = roundFor(db, parsed.loopId, parsed.round);
      if (round?.id != null) return { targetRoundId: Number(round.id) };
    }
    const held = rememberConversation(db, { key, session: key, inbound: { botId: botIdFromKey(key) || "pi", text: "", rootText: "", channel: null, name: null } }, { origin });
    return held ? { conversationId: held.conversationId } : {};
  }

  function botIdFromKey(key: unknown): string | null {
    return /^slack-\d+-([a-z][a-z0-9-]*)$/.exec(String(key ?? ""))?.[1] ?? null;
  }

  function persistJobObject(job: any): number {
    let targetRoundId = job.targetRoundId != null ? Number(job.targetRoundId) : null;
    let conversationId = job.conversationId != null ? Number(job.conversationId) : null;
    if (targetRoundId != null) {
      conversationId = null;
      job.conversationId = null;
      job.targetRoundId = targetRoundId;
      return saveJob(db, job, { targetRoundId });
    }
    if (conversationId == null) {
      const address = jobAddress(job.key, job.kind, job.noticeId ? "notice" : "user");
      if (address.conversationId != null) {
        conversationId = Number(address.conversationId);
        job.conversationId = conversationId;
      } else if (address.targetRoundId != null) {
        targetRoundId = Number(address.targetRoundId);
        job.targetRoundId = targetRoundId;
        job.conversationId = null;
        return saveJob(db, job, { targetRoundId });
      }
    }
    if (conversationId != null) {
      job.conversationId = conversationId;
      return saveJob(db, job, { conversationId });
    }
    return saveJob(db, job);
  }

  const jobs = {
    nextId: nextJobId,
    build(inbound: any, nowIso: () => string, overrides: Record<string, any> = {}) {
      const job = createJob(nextJobId(), inbound, nowIso) as any;
      Object.assign(job, overrides);
      return job;
    },
    add(plain: any) {
      if (!plain.id) plain.id = nextJobId();
      const rawPlain = raw(plain);
      const loop = rawPlain.loop;
      persistJobObject(rawPlain);
      const row = db.query("SELECT * FROM jobs WHERE id = ?").get(rowId(rawPlain.id));
      const proxy = hydrateJob(row);
      if (loop) proxy.loop = loop;
      return proxy;
    },
    save(job: any) {
      return persistJobObject(raw(job));
    },
    get(id: any) {
      const n = rowId(id);
      if (!Number.isFinite(n)) return null;
      const row = db.query("SELECT * FROM jobs WHERE id = ?").get(n);
      if (!row) {
        forgetJob(n);
        return null;
      }
      return hydrateJob(row);
    },
    list() {
      return db.query("SELECT * FROM jobs ORDER BY id").all().map((row: any) => hydrateJob(row));
    },
    delete(id: any) {
      const n = rowId(id);
      if (!Number.isFinite(n)) return;
      forgetJob(n);
      db.query("DELETE FROM job_runtime WHERE job_id = ?").run(n);
      db.query("DELETE FROM jobs WHERE id = ?").run(n);
    },
    queued(nowMs: number = Date.now()) {
      return db
        .query("SELECT * FROM jobs WHERE status = 'queued' AND (retry_at IS NULL OR retry_at <= ?) ORDER BY updated_at, id")
        .all(Number(nowMs))
        .map((row: any) => hydrateJob(row));
    },
    queuedCount(): number {
      return Number(db.query("SELECT COUNT(*) AS c FROM jobs WHERE status = 'queued'").get()?.c ?? 0);
    },
    latestForKey(key: any) {
      const row = db.query("SELECT * FROM jobs WHERE key = ? ORDER BY updated_at DESC, id DESC LIMIT 1").get(String(key ?? ""));
      if (!row) return null;
      return hydrateJob(row);
    },
    findByDedupe(key: any) {
      const row = db.query("SELECT * FROM jobs WHERE dedupe_id = ? LIMIT 1").get(String(key ?? ""));
      if (!row) return null;
      return hydrateJob(row);
    },
    findByName(name: any) {
      const row = db.query("SELECT * FROM jobs WHERE name = ? LIMIT 1").get(String(name ?? ""));
      if (!row) return null;
      return hydrateJob(row);
    },
    activeForKey(key: any): string | null {
      const conversationId = conversationIdForKey(db, key);
      if (conversationId != null) {
        const row = db.query("SELECT id FROM jobs WHERE conversation_id = ? AND status IN ('running','retrying','answered') ORDER BY id DESC LIMIT 1").get(conversationId);
        return row ? `job-${row.id}` : null;
      }
      const parsed = parseRoundKey(key);
      if (!parsed) return null;
      const round = roundFor(db, parsed.loopId, parsed.round);
      if (!round) return null;
      if (round.job_id != null) {
        const row = db.query("SELECT id FROM jobs WHERE id = ? AND status IN ('running','retrying','answered')").get(Number(round.job_id));
        if (row) return `job-${row.id}`;
      }
      const follow = db.query("SELECT id FROM jobs WHERE target_loop_round_id = ? AND status IN ('running','retrying','answered') ORDER BY id DESC LIMIT 1").get(Number(round.id));
      return follow ? `job-${follow.id}` : null;
    },
  };

  const convs = {
    resolveKey(key: string) {
      if (!key) return null;
      const parsedRound = parseRoundKey(key);
      if (parsedRound) {
        const round = roundFor(db, parsedRound.loopId, parsedRound.round);
        if (round) return { kind: "round" as const };
      }
      const slack = /^slack-(\d+)-([a-z][a-z0-9-]*)$/.exec(key);
      if (slack) {
        const threadTs = `${slack[1].slice(0, 10)}.${slack[1].slice(10)}`;
        const row = db
          .query(`SELECT c.*, t.thread_ts, t.channel, t.root_text, t.last_msg_at, t.id AS t_id
                    FROM conversations c JOIN threads t ON t.id = c.thread_id
                   WHERE t.thread_ts = ? AND c.bot_id = ?`)
          .get(threadTs, slack[2]);
        if (row) return { kind: "conv" as const, row, key };
        const thread = db.query("SELECT * FROM threads WHERE thread_ts = ?").get(threadTs);
        if (thread) {
          const conv = db.query("SELECT * FROM conversations WHERE thread_id = ? AND bot_id = ?").get(thread.id, slack[2]);
          if (conv) return { kind: "conv" as const, row: { ...conv, thread_ts: thread.thread_ts, channel: thread.channel, root_text: thread.root_text, last_msg_at: thread.last_msg_at, t_id: thread.id }, key };
        }
        return null;
      }
      const row = db
        .query(`SELECT c.*, t.thread_ts, t.channel, t.root_text, t.last_msg_at, t.id AS t_id
                  FROM conversations c JOIN threads t ON t.id = c.thread_id
                 WHERE t.thread_ts = ? ORDER BY c.id LIMIT 1`)
        .get(key);
      if (row) return { kind: "conv" as const, row, key };
      return null;
    },
    hydrate(key: string, resolved: any) {
      if (!resolved) return null;
      if (resolved.kind === "round") {
        const parsed = parseRoundKey(key)!;
        const round = roundFor(db, parsed.loopId, parsed.round);
        if (!round) return null;
        const thread = round.thread_id != null ? db.query("SELECT * FROM threads WHERE id = ?").get(round.thread_id) : null;
        const roundJobSession = db.query("SELECT session FROM jobs WHERE key = ? ORDER BY id DESC LIMIT 1").get(key)?.session;
        const entry: any = {
          key,
          loopRoundId: Number(round.id),
          loopId: round.loop_id,
          round: Number(round.round),
          session: roundJobSession ?? `slack-${round.loop_id}-r${round.round}`,
          rootText: thread?.root_text ?? `${round.loop_id} round ${round.round}`,
          lastMsgTs: iso(round.started_at),
          messageId: thread?.thread_ts ?? null,
          activeJob: jobs.activeForKey(key),
          channel: thread?.channel ?? null,
          harnessSessionId: round.agent_session_id ?? null,
        };
        if (round.harness_session_file) entry.harnessSessionFile = round.harness_session_file;
        if (round.thread_id != null) entry.threadId = Number(round.thread_id);
        return entry;
      }
      const row = resolved.row;
      const entry: any = {
        key,
        conversationId: Number(row.id),
        threadId: Number(row.t_id ?? row.thread_id),
        botId: row.bot_id,
        session: row.session ?? key,
        rootText: row.root_text ?? null,
        lastMsgTs: iso(row.last_msg_at),
        messageId: row.root_message_id ?? null,
        activeJob: jobs.activeForKey(key),
        channel: row.channel ?? null,
        harnessSessionId: row.agent_session_id ?? null,
      };
      if (row.harness_session_file) entry.harnessSessionFile = row.harness_session_file;
      if (row.delivery_ctx) entry.deliveryCtx = JSON.parse(row.delivery_ctx);
      if (row.notice_id) entry.noticeId = row.notice_id;
      if (row.reset_reason) entry.resetReason = row.reset_reason;
      if (row.reset_session) entry.resetSession = row.reset_session;
      return entry;
    },
    persist(target: any) {
      const key = String(target.key ?? "");
      if (parseRoundKey(key)) {
        const parsed = parseRoundKey(key)!;
        const round = roundFor(db, parsed.loopId, parsed.round);
        if (!round) return;
        if (target.messageId && !round.thread_id) {
          const threadId = ensureThread(db, { threadTs: target.messageId, channel: target.channel ?? null, origin: "loop_result", at: Date.now() });
          db.query("UPDATE loop_rounds SET thread_id = ? WHERE id = ?").run(threadId, round.id);
          target.threadId = Number(threadId);
          if (target.channel) db.query("UPDATE threads SET channel = ? WHERE id = ?").run(String(target.channel), threadId);
        } else if (round.thread_id) {
          db.query("UPDATE threads SET channel = COALESCE(?, channel), root_text = COALESCE(?, root_text) WHERE id = ?").run(target.channel ?? null, target.rootText ?? null, round.thread_id);
          if (target.messageId) db.query("UPDATE loop_rounds SET thread_id = (SELECT id FROM threads WHERE thread_ts = ?) WHERE id = ?").run(String(target.messageId), round.id);
        }
        db.query("UPDATE loop_rounds SET agent_session_id = ?, harness_session_file = ? WHERE id = ?").run(
          target.harnessSessionId ?? null, target.harnessSessionFile ?? null, round.id,
        );
        return;
      }
      const id = target.conversationId != null ? Number(target.conversationId) : conversationIdForKey(db, key);
      if (id == null) return;
      saveConversationFields(db, id, {
        agent_session_id: target.harnessSessionId ?? null,
        harness_session_file: target.harnessSessionFile ?? null,
        delivery_ctx: target.deliveryCtx ?? null,
        notice_id: target.noticeId ?? null,
        reset_reason: "resetReason" in target ? target.resetReason ?? null : undefined,
        reset_session: "resetSession" in target ? target.resetSession ?? null : undefined,
        root_message_id: target.messageId ?? null,
        session: target.session ?? null,
      });
      if (target.threadId != null) {
        db.query("UPDATE threads SET channel = COALESCE(?, channel), root_text = COALESCE(?, root_text), last_msg_at = COALESCE(?, last_msg_at) WHERE id = ?").run(
          target.channel ?? null,
          target.rootText ?? null,
          Date.parse(String(target.lastMsgTs ?? "")) || null,
          Number(target.threadId),
        );
      }
    },
    get(key: any) {
      const text = String(key ?? "");
      if (!text) return null;
      const resolved = convs.resolveKey(text);
      const entry = convs.hydrate(text, resolved);
      if (!entry) return null;
      return hydrateConv(text, entry);
    },
    ensure(key: any, defaults: any = {}) {
      const text = String(key ?? "");
      if (!text) return null;
      const existing = convs.get(text);
      if (existing) return existing;
      if (parseRoundKey(text)) return null;
      const slack = /^slack-(\d+)-([a-z][a-z0-9-]*)$/.exec(text);
      const threadTs = slack ? `${slack[1].slice(0, 10)}.${slack[1].slice(10)}` : text;
      const botId = slack ? slack[2] : botIdFromKey(text) ?? (defaults.botId || "pi");
      const at = Date.parse(String(defaults.lastMsgTs ?? "")) || Date.now();
      const threadId = ensureThread(db, { threadTs, channel: defaults.channel ?? null, origin: defaults.origin ?? "user", rootText: defaults.rootText ?? null, at });
      const conversationId = ensureConversation(db, { threadId, botId, at });
      const resolved = convs.resolveKey(text);
      const entry = convs.hydrate(text, resolved);
      if (!entry) return null;
      entry.conversationId = conversationId;
      return hydrateConv(text, entry);
    },
    set(key: any, value: any) {
      const entry = convs.ensure(key, value);
      if (!entry) return null;
      const plain = raw(value);
      for (const field of ["session", "rootText", "lastMsgTs", "messageId", "channel", "harnessSessionId", "harnessSessionFile", "deliveryCtx", "noticeId", "resetReason", "resetSession"]) {
        if (field in plain && plain[field] !== undefined) (entry as any)[field] = plain[field];
      }
      return entry;
    },
    list() {
      const out: any[] = [];
      const rows = db.query(`SELECT c.id, c.bot_id, c.thread_id, t.thread_ts, t.id AS t_id
                               FROM conversations c JOIN threads t ON t.id = c.thread_id ORDER BY c.id`).all();
      for (const row of rows) {
        const slack = db.query("SELECT * FROM threads WHERE id = ?").get(row.thread_id);
        const key = row.thread_ts && /^\d{10}\.\d+$/.test(String(row.thread_ts))
          ? `slack-${String(row.thread_ts).replaceAll(".", "")}-${row.bot_id}`
          : String(row.thread_ts);
        const entry = convs.hydrate(key, convs.resolveKey(key));
        if (entry) out.push(hydrateConv(key, entry));
      }
      const rounds = db.query("SELECT loop_id, round FROM loop_rounds ORDER BY id").all();
      for (const round of rounds) {
        const key = `${round.loop_id}-r${round.round}`;
        const entry = convs.hydrate(key, { kind: "round" });
        if (entry) out.push(hydrateConv(key, entry));
      }
      return out;
    },
    channelMap(): Record<string, { channel: string | null }> {
      const out: Record<string, { channel: string | null }> = {};
      for (const entry of convs.list()) out[entry.key] = { channel: entry.channel ?? null };
      return out;
    },
    delete(key: any) {
      const text = String(key ?? "");
      const parsed = parseRoundKey(text);
      if (parsed) {
        db.query("DELETE FROM loop_rounds WHERE loop_id = ? AND round = ?").run(parsed.loopId, parsed.round);
        return;
      }
      const resolved = convs.resolveKey(text);
      if (resolved?.kind === "conv") db.query("DELETE FROM conversations WHERE id = ?").run(Number(resolved.row.id));
    },
    prune(nowMs: number, retentionMs: number): { dropped: number; threads: number } {
      const cutoff = nowMs - retentionMs;
      const stale = db
        .query(`SELECT c.id FROM conversations c JOIN threads t ON t.id = c.thread_id
                 WHERE (t.last_msg_at IS NOT NULL AND t.last_msg_at < ?)
                   AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.conversation_id = c.id AND j.status IN ('running','retrying','answered'))`)
        .all(cutoff);
      for (const row of stale) db.query("DELETE FROM conversations WHERE id = ?").run(row.id);
      const dropped = stale.length;
      const staleSpeak = db.query("SELECT thread_ts FROM thread_speakers").all().filter((row: any) => {
        const thread = db.query("SELECT last_msg_at FROM threads WHERE thread_ts = ?").get(row.thread_ts);
        if (!thread) return false;
        return thread.last_msg_at != null && thread.last_msg_at < cutoff;
      });
      for (const row of staleSpeak) db.query("DELETE FROM thread_speakers WHERE thread_ts = ?").run(row.thread_ts);
      return { dropped, threads: staleSpeak.length };
    },
  };

  const loops = {
    get(id: any) {
      const row = db.query("SELECT * FROM loops WHERE id = ?").get(String(id ?? ""));
      if (!row) return null;
      return proxyFor(loopFromRow(row), (target) => {
        saveLoop(db, target);
      });
    },
    list() {
      return db.query("SELECT * FROM loops ORDER BY rowid").all().map((row: any) => proxyFor(loopFromRow(row), (target) => saveLoop(db, target)));
    },
    add(plain: any) {
      saveLoop(db, raw(plain));
      return loops.get(plain.id);
    },
    save(loop: any) {
      return saveLoop(db, raw(loop));
    },
    delete(id: any) {
      db.query("DELETE FROM loops WHERE id = ?").run(String(id ?? ""));
    },
    ensure(loop: any, at: number = Date.now()) {
      ensureLoop(db, raw(loop), at);
    },
    touch(input: any) {
      const target = raw(input);
      db.query("UPDATE loops SET last_round = ?, last_run_id = ?, last_run_at = ? WHERE id = ?").run(
        Number(target.round), target.runId == null ? null : String(target.runId), Number(target.at ?? Date.now()), String(target.loopId),
      );
    },
    rememberRound(input: any) {
      return rememberRound(db, input);
    },
    roundFor(loopId: any, round: any) {
      return roundFor(db, loopId, round);
    },
    roundById(id: any) {
      return roundById(db, id);
    },
    attachRoundThread(input: any) {
      return attachRoundThread(db, input);
    },
    purge(loopId: any, jobIds: any[] = []) {
      purgeLoop(db, loopId, jobIds);
    },
  };

  const notices = {
    get(id: any) {
      if (!id) return null;
      const n = /^ntc-/.test(String(id)) ? String(id) : `ntc-${String(id).replace(/^notice-/, "")}`;
      const row = db.query("SELECT * FROM notices WHERE id = ?").get(Number(String(n).replace(/^ntc-/, "")));
      if (!row) return null;
      return {
        id: `ntc-${row.id}`,
        platform: "",
        messageId: row.message_id ?? null,
        sentAt: iso(row.sent_at) ?? new Date(Number(row.sent_at) || 0).toISOString(),
        ...(row.bot_id ? { botId: row.bot_id } : {}),
        ...(row.code ? { code: row.code } : {}),
        text: row.text ?? "",
        prompt: row.prompt ?? "",
      };
    },
    all() {
      const out: Record<string, any> = {};
      for (const row of db.query("SELECT * FROM notices ORDER BY id").all()) {
        out[`ntc-${row.id}`] = notices.get(row.id);
      }
      return out;
    },
    byMessageId(messageId: any) {
      const row = db.query("SELECT * FROM notices WHERE message_id = ? ORDER BY sent_at DESC, id DESC LIMIT 1").get(String(messageId ?? ""));
      return row ? notices.get(row.id) : null;
    },
    match(replyIds: any) {
      return matchNotice(notices.all(), replyIds as any[]);
    },
    insert(notice: any, sentAtMs: number) {
      saveNotice(db, notice, sentAtMs);
    },
    nextSeq(): number {
      const maxRow = Number(db.query("SELECT COALESCE(MAX(id), 0) AS id FROM notices").get()?.id ?? 0);
      const seq = Math.max(Number(metaGet("notice_seq") ?? 0), maxRow) + 1;
      metaSet("notice_seq", seq);
      return seq;
    },
  };

  const seen = {
    get(key: any): string | null {
      const text = String(key ?? "");
      if (!text) return null;
      const row = db.query("SELECT id FROM jobs WHERE dedupe_id = ? OR name = ? ORDER BY id DESC LIMIT 1").get(text, text);
      if (row) return `job-${row.id}`;
      const steer = db.query("SELECT job_id FROM job_steers WHERE ts = ? ORDER BY job_id DESC LIMIT 1").get(text);
      return steer ? `job-${steer.job_id}` : null;
    },
    has(key: any): boolean {
      return seen.get(key) != null;
    },
    set(_key: any, _id: any): void {},
    delete(_key: any): void {},
    prune(): void {},
  };

  const meta = {
    get: metaGet,
    set: metaSet,
    delete(key: any) {
      metaSet(key, null);
    },
    getJson(key: any): any {
      const value = metaGet(key);
      if (!value) return null;
      try {
        return JSON.parse(value);
      } catch {
        return null;
      }
    },
    setJson(key: any, value: any) {
      metaSet(key, value == null ? null : JSON.stringify(value));
    },
    bootNotice() {
      const bootId = metaGet("boot_id");
      const at = metaGet("boot_at");
      const noticeId = metaGet("boot_notice_id");
      if (!bootId && !at && !noticeId) return null;
      return { bootId, at, noticeId };
    },
    setBootNotice(boot: any) {
      metaSet("boot_id", boot?.bootId ?? null);
      metaSet("boot_at", boot?.at ?? null);
      metaSet("boot_notice_id", boot?.noticeId ?? null);
    },
    roundStamps(): string[] {
      return db.query("SELECT at FROM loop_round_stamps ORDER BY at").all().map((row: any) => iso(row.at)).filter(Boolean) as string[];
    },
    addRoundStamp(atMs: number) {
      appendLoopRoundStamp(db, atMs);
    },
    hop(thread: any) {
      const row = db.query("SELECT count, ts, ts_text, noticed FROM thread_relay_hops WHERE thread_ts = ?").get(String(thread ?? ""));
      if (!row) return undefined;
      return { count: row.count, ...(row.ts_text != null ? { ts: row.ts_text } : {}), ...(row.noticed ? { noticed: true } : {}) };
    },
    setHop(thread: any, hop: any) {
      saveThreadRelayHop(db, thread, hop);
    },
    deleteHop(thread: any) {
      deleteThreadRelayHop(db, thread);
    },
    crossHost(): Record<string, number> {
      return meta.getJson("cross_host_notices") ?? {};
    },
    setCrossHost(value: any) {
      meta.setJson("cross_host_notices", value);
    },
    threadSpeak(thread: any): string[] {
      return db.query("SELECT bot_id FROM thread_speakers WHERE thread_ts = ? ORDER BY rowid").all(String(thread ?? "")).map((row: any) => row.bot_id);
    },
    setThreadSpeak(thread: any, ids: any[]) {
      setThreadSpeakers(db, thread, ids);
    },
    threadSpeakMap(): Record<string, string[]> {
      const out: Record<string, string[]> = {};
      for (const row of db.query("SELECT thread_ts, bot_id FROM thread_speakers ORDER BY rowid").all()) {
        (out[row.thread_ts] ??= []).push(row.bot_id);
      }
      return out;
    },
    alert(kind: any): string | null {
      const row = db.query("SELECT at FROM alert_mutes WHERE kind = ?").get(String(kind ?? ""));
      return row ? iso(row.at) : null;
    },
    setAlert(kind: any, atIso: any) {
      setAlertMute(db, kind, atIso);
    },
  };

  const restart = {
    get() {
      const req = db.query("SELECT * FROM restart WHERE id = 1").get();
      if (!req) return null;
      const value: any = {
        seq: req.seq,
        status: req.status,
        requestedAt: iso(req.requested_at),
        reason: req.reason ?? "",
        waitMs: req.wait_ms ?? 0,
        deadlineAt: iso(req.deadline_at),
        startedAt: iso(req.started_at),
        completedAt: iso(req.completed_at),
        waitedMs: req.waited_ms,
        finishedJobs: req.finished_jobs,
        error: req.error ?? null,
      };
      if (req.by) value.by = req.by;
      if (req.cancelled_at != null) value.cancelledAt = iso(req.cancelled_at);
      if (req.cancelled_by) value.cancelledBy = req.cancelled_by;
      return proxyFor(value, (target) => {
        saveRestartRowFull(db, target);
      });
    },
    save(value: any) {
      saveRestartRowFull(db, raw(value));
    },
    set(value: any) {
      const plain = raw(value);
      saveRestartRowFull(db, plain);
      return restart.get();
    },
  };

  function saveRestartRowFull(db: any, value: any): void {
    saveRestartRow(db, value);
    const at = (key: string) => Date.parse(String(value?.[key] ?? "")) || null;
    db.query("UPDATE restart SET by = ?, wait_ms = ?, started_at = ?, completed_at = ?, cancelled_at = ?, cancelled_by = ? WHERE id = 1").run(
      value?.by ?? null,
      Number.isFinite(Number(value?.waitMs)) ? Number(value.waitMs) : 0,
      at("startedAt"),
      at("completedAt"),
      at("cancelledAt"),
      value?.cancelledBy ?? null,
    );
  }

  const repos = {
    db,
    jobs,
    convs,
    loops,
    notices,
    seen,
    meta,
    restart,
    conversationBusy: (conversationId: any, options: any) => conversationBusy(db, conversationId, options),
    roundBusy: (roundId: any, options: any) => roundBusy(db, roundId, options),
    conversationIdForKey: (key: any) => conversationIdForKey(db, key),
    raw,
  };
  return repos;
}

export type Repositories = ReturnType<typeof createRepositories>;
