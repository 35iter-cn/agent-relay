import { openStateDb } from "../../src/infra/sqlite/db.ts";
import { createRepositories } from "../../src/adapters/persistence/repositories.ts";
import {
  ensureConversation,
  ensureLoop,
  ensureThread,
  rememberRound,
  saveConversationFields,
  saveLoop,
  saveRestartRow,
  touchThread,
} from "../../src/adapters/persistence/write.ts";

export function emptyState() {
  return {
    cursor: null,
    seen: {},
    convs: {},
    threadSpeak: {},
    alerts: {},
    jobs: {},
    inbox: [],
    notices: {},
    loops: {},
    meta: { schemaVersion: 7, jobSeq: 0, noticeSeq: 0, loopRoundStamps: [] },
  };
}

const SLACK_KEY = /^slack-(\d+)-([a-z][a-z0-9-]*)$/;
const ROUND_KEY = /^(.+)-r(\d+)$/;

function convKeyFor(threadTs: string, botId: string): string {
  if (/^\d{10}\.\d+$/.test(threadTs)) return `slack-${threadTs.replaceAll(".", "")}-${botId}`;
  return threadTs;
}

export function seedConv(db: any, key: string, entry: any = {}): void {
  if (!key) return;
  const round = ROUND_KEY.exec(key);
  if (round && db.query("SELECT id FROM loops WHERE id = ?").get(round[1])) {
    const loopId = round[1];
    const roundNo = Number(round[2]);
    const startedAt = Date.parse(String(entry?.lastMsgTs ?? "")) || Date.now();
    const roundId = rememberRound(db, { loopId, round: roundNo, sessionId: entry?.harnessSessionId ?? null, startedAt });
    if (entry?.harnessSessionFile) db.query("UPDATE loop_rounds SET harness_session_file = ? WHERE id = ?").run(entry.harnessSessionFile, roundId);
    if (entry?.messageId) {
      const threadId = ensureThread(db, { threadTs: String(entry.messageId), channel: entry.channel ?? null, origin: "loop_result", rootText: entry.rootText ?? null, at: startedAt });
      db.query("UPDATE loop_rounds SET thread_id = ? WHERE id = ?").run(threadId, roundId);
      if (entry.channel) db.query("UPDATE threads SET channel = ? WHERE id = ?").run(String(entry.channel), threadId);
    }
    return;
  }
  const slack = SLACK_KEY.exec(key);
  const threadTs = slack ? `${slack[1].slice(0, 10)}.${slack[1].slice(10)}` : key;
  const botId = slack ? slack[2] : (/^slack-\d+-([a-z][a-z0-9-]*)$/.exec(key)?.[1] ?? "pi");
  const at = Date.parse(String(entry?.lastMsgTs ?? "")) || Date.now();
  const threadId = ensureThread(db, { threadTs, channel: entry?.channel ?? null, origin: "user", rootText: entry?.rootText ?? null, at });
  if (entry?.lastMsgTs) touchThread(db, threadId, at);
  const conversationId = ensureConversation(db, { threadId, botId, at });
  saveConversationFields(db, conversationId, {
    agent_session_id: entry?.harnessSessionId ?? null,
    harness_session_file: entry?.harnessSessionFile ?? null,
    delivery_ctx: entry?.deliveryCtx ?? null,
    notice_id: entry?.noticeId ?? null,
    reset_reason: "resetReason" in (entry ?? {}) ? entry.resetReason ?? null : undefined,
    reset_session: "resetSession" in (entry ?? {}) ? entry.resetSession ?? null : undefined,
    root_message_id: entry?.messageId ?? null,
    session: entry?.session ?? null,
  });
  if (entry?.channel) db.query("UPDATE threads SET channel = ? WHERE id = ?").run(String(entry.channel), threadId);
  if (entry?.rootText) db.query("UPDATE threads SET root_text = ? WHERE id = ?").run(String(entry.rootText), threadId);
}

export function normalizeJob(id: string, job: any): any {
  const inbound = job.inbound ?? {};
  return {
    ...job,
    id: job.id ?? id,
    key: job.key ?? inbound.key ?? id,
    session: job.session ?? job.key ?? id,
    kind: job.kind ?? "conversation",
    status: job.status ?? "queued",
    chain: Number(job.chain ?? 0),
    createdAt: job.createdAt ?? new Date().toISOString(),
    updatedAt: job.updatedAt ?? job.createdAt ?? new Date().toISOString(),
    attempts: Number(job.attempts ?? 1),
    deliveryAttempts: Number(job.deliveryAttempts ?? 0),
    noticeSent: Boolean(job.noticeSent),
    noop: Boolean(job.noop),
    ephemeral: Boolean(job.ephemeral),
    parts: Array.isArray(job.parts) ? job.parts : [],
    receipts: Array.isArray(job.receipts) ? job.receipts : [],
    steers: Array.isArray(job.steers) ? job.steers : [],
    inbound: {
      text: inbound.text ?? job.text ?? "",
      rootText: inbound.rootText ?? inbound.text ?? "",
      channel: inbound.channel ?? null,
      authorId: inbound.authorId ?? null,
      authorUsername: inbound.authorUsername ?? null,
      authorType: inbound.authorType ?? null,
      authorBotId: inbound.authorBotId ?? null,
      mentioned: Array.isArray(inbound.mentioned) ? inbound.mentioned : [],
      dedupeId: inbound.dedupeId ?? job.id ?? id,
      name: inbound.name ?? null,
      promptFile: inbound.promptFile ?? null,
      messageId: inbound.messageId ?? null,
      thread: inbound.thread ?? null,
      replyTo: inbound.replyTo ?? null,
      boundKey: inbound.boundKey ?? null,
      channelPost: inbound.channelPost ?? null,
      attachments: Array.isArray(inbound.attachments) ? inbound.attachments : [],
      botId: inbound.botId ?? null,
    },
  };
}

export function seedState(db: any, stateLike: any = {}): void {
  const repos = createRepositories(db);
  const state = stateLike ?? {};
  for (const loop of Object.values(state.loops ?? {}) as any[]) {
    if (!loop?.id) continue;
    if (!String(loop.cron ?? "").trim() && loop.cron !== undefined && loop.cron !== null) continue;
    saveLoop(db, loop, Date.parse(String(loop.createdAt ?? "")) || Date.now());
  }
  for (const [key, entry] of Object.entries(state.convs ?? {}) as [string, any][]) seedConv(db, key, entry ?? {});
  for (const [id, job] of Object.entries(state.jobs ?? {}) as [string, any][]) {
    const plain = normalizeJob(id, job);
    const jobNo = Number(String(plain.id).replace(/^job-/, ""));
    const clash = db.query("SELECT id FROM jobs WHERE dedupe_id = ? AND id <> ?").get(plain.inbound.dedupeId, Number.isFinite(jobNo) ? jobNo : 0);
    if (clash) plain.inbound.dedupeId = `${plain.inbound.dedupeId}#${plain.id}`;
    if (plain.inbound.name) {
      const nameClash = db.query("SELECT id FROM jobs WHERE name = ? AND id <> ?").get(plain.inbound.name, Number.isFinite(jobNo) ? jobNo : 0);
      if (nameClash) plain.inbound.name = `${plain.inbound.name}#${plain.id}`;
    }
    repos.jobs.save(plain);
    const round = ROUND_KEY.exec(String(plain.key ?? ""));
    if (round) {
      const row = repos.loops.roundFor(round[1], Number(round[2]));
      if (row && row.job_id == null && plain.kind === "loop") db.query("UPDATE loop_rounds SET job_id = ? WHERE id = ?").run(Number(String(plain.id).replace(/^job-/, "")), row.id);
    }
    if (plain.loop) {
      const proxy = repos.jobs.get(plain.id);
      if (proxy) proxy.loop = plain.loop;
    }
  }
  for (const [id, notice] of Object.entries(state.notices ?? {}) as [string, any][]) {
    const seq = Number(String(id).replace(/^ntc-/, ""));
    if (!Number.isFinite(seq)) continue;
    db.query("INSERT OR REPLACE INTO notices (id,message_id,sent_at,bot_id,code,text,prompt) VALUES (?,?,?,?,?,?,?)")
      .run(seq, String(notice.messageId ?? ""), Date.parse(String(notice.sentAt ?? "")) || Date.now(), notice.botId ?? null, notice.code ?? null, notice.text ?? null, notice.prompt ?? null);
  }
  for (const [thread, ids] of Object.entries(state.threadSpeak ?? {}) as [string, any][]) repos.meta.setThreadSpeak(thread, ids ?? []);
  for (const [kind, at] of Object.entries(state.alerts ?? {}) as [string, any][]) repos.meta.setAlert(kind, at);
  (state.meta?.loopRoundStamps ?? []).forEach((stamp: any, index: number) => {
    const at = Date.parse(String(stamp ?? ""));
    if (!Number.isFinite(at)) return;
    let held = at;
    while (db.query("SELECT 1 FROM loop_round_stamps WHERE at = ?").get(held)) held -= 1;
    repos.meta.addRoundStamp(held);
  });
  if (state.meta?.bootNotice) {
    const boot = state.meta.bootNotice;
    repos.meta.setBootNotice({ bootId: boot.bootId ?? null, at: boot.at ?? null, noticeId: boot.noticeId ?? null });
  }
  if (state.meta?.loopThrottleAt) repos.meta.set("loop_throttle_at", state.meta.loopThrottleAt);
  if (state.meta?.crossHostNotices) repos.meta.setCrossHost(state.meta.crossHostNotices);
  for (const [threadTs, hop] of Object.entries(state.meta?.threadRelayHops ?? {}) as [string, any][]) {
    if (hop) repos.meta.setHop(threadTs, hop);
  }
  if (state.meta?.jobSeq != null) repos.meta.set("job_seq", Number(state.meta.jobSeq));
  if (state.meta?.noticeSeq != null) repos.meta.set("notice_seq", Number(state.meta.noticeSeq));
  if (state.restart) {
    saveRestartRow(db, state.restart);
    const at = (key: string) => Date.parse(String((state.restart as any)[key] ?? "")) || null;
    db.query("UPDATE restart SET by = ?, wait_ms = ?, started_at = ?, completed_at = ?, cancelled_at = ?, cancelled_by = ? WHERE id = 1").run(
      state.restart.by ?? null, Number(state.restart.waitMs ?? 0), at("startedAt"), at("completedAt"), at("cancelledAt"), state.restart.cancelledBy ?? null,
    );
  }
}

function keysOf(db: any, table: string, column: string, where = ""): string[] {
  return db.query(`SELECT ${column} AS k FROM ${table} ${where}`).all().map((row: any) => String(row.k));
}

export function stateView(db: any, sharedRepos: any = null): any {
  const repos = sharedRepos ?? createRepositories(db);
  const jobs = new Proxy({}, {
    get(_t, prop) {
      if (prop === "then" || typeof prop !== "string") return undefined;
      return repos.jobs.get(prop) ?? undefined;
    },
    set(_t, prop, value) {
      if (typeof prop !== "string") return true;
      const plain = normalizeJob(prop, { ...(value ?? {}), id: value?.id ?? prop });
      repos.jobs.save(plain);
      return true;
    },
    deleteProperty(_t, prop) {
      if (typeof prop === "string") repos.jobs.delete(prop);
      return true;
    },
    has(_t, prop) {
      return typeof prop === "string" && Boolean(repos.jobs.get(prop));
    },
    ownKeys() {
      return keysOf(db, "jobs", "id").map((id) => `job-${id}`);
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== "string") return undefined;
      const job = repos.jobs.get(prop);
      if (!job) return undefined;
      return { configurable: true, enumerable: true, writable: true, value: job };
    },
  });
  const convs = new Proxy({}, {
    get(_t, prop) {
      if (prop === "then" || typeof prop !== "string") return undefined;
      return repos.convs.get(prop) ?? undefined;
    },
    set(_t, prop, value) {
      if (typeof prop !== "string") return true;
      const existing = repos.convs.get(prop);
      if (existing) {
        for (const field of ["rootText", "lastMsgTs", "messageId", "channel", "harnessSessionId", "harnessSessionFile", "deliveryCtx", "noticeId", "resetReason", "resetSession"]) {
          if (field in (value ?? {})) (existing as any)[field] = value[field];
        }
      } else {
        seedConv(db, prop, value ?? {});
      }
      return true;
    },
    ownKeys() {
      return repos.convs.list().map((entry: any) => entry.key);
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== "string") return undefined;
      const entry = repos.convs.get(prop);
      if (!entry) return undefined;
      return { configurable: true, enumerable: true, writable: true, value: entry };
    },
  });
  const seen = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      return repos.seen.get(prop) ?? undefined;
    },
    has(_t, prop) {
      return typeof prop === "string" && repos.seen.has(prop);
    },
    ownKeys() {
      return db.query("SELECT dedupe_id AS k FROM jobs UNION SELECT name AS k FROM jobs WHERE name IS NOT NULL").all().map((row: any) => String(row.k));
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== "string") return undefined;
      const value = repos.seen.get(prop);
      if (!value) return undefined;
      return { configurable: true, enumerable: true, writable: true, value };
    },
  });
  const loops = new Proxy({}, {
    get(_t, prop) {
      if (prop === "then" || typeof prop !== "string") return undefined;
      return repos.loops.get(prop) ?? undefined;
    },
    set(_t, prop, value) {
      if (typeof prop !== "string" || !value) return true;
      repos.loops.add({ ...value, id: value.id ?? prop });
      return true;
    },
    ownKeys() {
      return keysOf(db, "loops", "id");
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== "string") return undefined;
      const loop = repos.loops.get(prop);
      if (!loop) return undefined;
      return { configurable: true, enumerable: true, writable: true, value: loop };
    },
  });
  const notices = new Proxy({}, {
    get(_t, prop) {
      if (typeof prop !== "string") return undefined;
      return repos.notices.get(prop) ?? undefined;
    },
    set(_t, prop, value) {
      if (typeof prop !== "string" || !value) return true;
      const seq = Number(String(prop).replace(/^ntc-/, ""));
      if (!Number.isFinite(seq)) return true;
      db.query("INSERT OR REPLACE INTO notices (id,message_id,sent_at,bot_id,code,text,prompt) VALUES (?,?,?,?,?,?,?)")
        .run(seq, String(value.messageId ?? ""), Date.parse(String(value.sentAt ?? "")) || Date.now(), value.botId ?? null, value.code ?? null, value.text ?? null, value.prompt ?? null);
      return true;
    },
    ownKeys() {
      return keysOf(db, "notices", "id").map((id) => `ntc-${id}`);
    },
    getOwnPropertyDescriptor(_t, prop) {
      if (typeof prop !== "string") return undefined;
      const notice = repos.notices.get(prop);
      if (!notice) return undefined;
      return { configurable: true, enumerable: true, writable: true, value: notice };
    },
  });
  let inboxOverride: any = null;
  const state: any = {
    set loops(value) {
      db.query("DELETE FROM loops").run();
      for (const loop of Object.values(value ?? {}) as any[]) if (loop?.id) repos.loops.add(loop);
    },
    get jobs() { return jobs; },
    get convs() { return convs; },
    get seen() { return seen; },
    get loops() { return loops; },
    get notices() { return notices; },
    get inbox() {
      if (inboxOverride) return inboxOverride;
      return repos.jobs.queued(Date.now()).filter((job: any) => job.status === "queued").map((job: any) => job.id);
    },
    set inbox(value) {
      if (Array.isArray(value) && value.length === 0) {
        for (const job of repos.jobs.list()) {
          if (job.status === "queued") jobs[job.id] = { ...job, status: "cancelled", error: "stopped" };
        }
      }
      inboxOverride = value;
    },
    get meta() {
      return {
        schemaVersion: 7,
        jobSeq: Number(repos.meta.get("job_seq") ?? 0),
        noticeSeq: Number(repos.meta.get("notice_seq") ?? 0),
        loopRoundStamps: repos.meta.roundStamps(),
        loopThrottleAt: repos.meta.get("loop_throttle_at"),
        bootNotice: repos.meta.bootNotice() ?? undefined,
        crossHostNotices: repos.meta.getJson("cross_host_notices") ?? undefined,
      };
    },
    get alerts() {
      const out: Record<string, string> = {};
      for (const row of db.query("SELECT kind, at FROM alert_mutes").all()) out[row.kind] = new Date(Number(row.at)).toISOString();
      return out;
    },
    get threadSpeak() {
      return repos.meta.threadSpeakMap();
    },
    get restart() {
      return repos.restart.get() ?? undefined;
    },
  };
  return state;
}

export function createTestDb(prefix = "relay-db-"): { db: any; file: string } {
  return { db: openStateDb(":memory:"), file: ":memory:" };
}

export function wrapCoreWithState(core: any, db: any): any {
  return new Proxy(core, {
    get(target, prop) {
      if (prop === "state") return stateView(db, target.repos);
      return Reflect.get(target, prop);
    },
  });
}

export { openStateDb };
