export const SCHEMA_VERSION = 7;

const LEGACY_THREAD_KEY = /^\d{10}\.\d+$/;
const LEGACY_SESSION = /^slack-(\d+)$/;

/** `chatId`/`threadId`/`threadTs` became `channel`/`thread`; state written before that keeps the old keys. */
function migrateNaming(state: any): void {
  const rename = (record: any, from: string, to: string) => {
    if (!record || record[from] === undefined || record[to] !== undefined) return;
    record[to] = record[from];
    delete record[from];
  };
  for (const entry of Object.values(state.convs ?? {}) as any[]) {
    if (!entry) continue;
    rename(entry, "chatId", "channel");
    if (entry.deliveryCtx) {
      rename(entry.deliveryCtx, "chatId", "channel");
      rename(entry.deliveryCtx, "threadId", "thread");
    }
  }
  for (const job of Object.values(state.jobs ?? {}) as any[]) {
    if (!job) continue;
    rename(job.inbound, "chatId", "channel");
    rename(job.inbound, "threadId", "thread");
    for (const receipt of job.receipts ?? []) rename(receipt, "chatId", "channel");
  }
  for (const notice of Object.values(state.notices ?? {}) as any[]) rename(notice, "chatId", "channel");
}

function migrateConversationKeys(state: any): void {
  const convs = state.convs ?? {};
  const renamed: Record<string, any> = {};
  for (const [key, entry] of Object.entries(convs) as [string, any][]) {
    if (!entry) continue;
    let nextKey = key;
    if (LEGACY_THREAD_KEY.test(key)) {
      nextKey = `slack-${key.replaceAll(".", "")}-pi`;
    } else {
      const bare = key.match(LEGACY_SESSION);
      if (bare) nextKey = `slack-${bare[1]}-pi`;
    }
    if (entry.session && LEGACY_SESSION.test(entry.session)) {
      entry.session = `${entry.session}-pi`;
    } else if (entry.session && LEGACY_THREAD_KEY.test(entry.session)) {
      entry.session = `slack-${entry.session.replaceAll(".", "")}-pi`;
    }
    if (!entry.session) entry.session = nextKey;
    renamed[nextKey] = entry;
  }
  state.convs = renamed;

  for (const job of Object.values(state.jobs ?? {}) as any[]) {
    const inbound = job?.inbound;
    if (!inbound) continue;
    if (inbound.key && LEGACY_THREAD_KEY.test(inbound.key)) {
      inbound.key = `slack-${inbound.key.replaceAll(".", "")}-pi`;
    } else if (inbound.key && LEGACY_SESSION.test(inbound.key)) {
      inbound.key = `${inbound.key}-pi`;
    }
    if (inbound.session && LEGACY_SESSION.test(inbound.session)) inbound.session = `${inbound.session}-pi`;
    if (inbound.boundKey && LEGACY_THREAD_KEY.test(inbound.boundKey)) {
      inbound.boundKey = `slack-${inbound.boundKey.replaceAll(".", "")}-pi`;
    }
  }
  for (const notice of Object.values(state.notices ?? {}) as any[]) {
    const reply = notice?.reply;
    if (!reply?.key) continue;
    if (LEGACY_THREAD_KEY.test(reply.key)) reply.key = `slack-${reply.key.replaceAll(".", "")}-pi`;
    else if (LEGACY_SESSION.test(reply.key)) reply.key = `${reply.key}-pi`;
  }
}

const KIND_BY_ORIGIN = {
  user: "conversation",
  self: "scheduled",
  external: "scheduled",
  system: "loop",
  loop: "loop",
};

function migrateJobs(jobs: any): void {
  for (const job of Object.values(jobs ?? {}) as any[]) {
    if (!job) continue;
    if (!job.kind) job.kind = KIND_BY_ORIGIN[(job.origin ?? "user") as keyof typeof KIND_BY_ORIGIN] ?? "conversation";
    delete job.origin;
  }
}

export function emptyState() {
  return {
    cursor: null,
    seen: {},
    convs: {},
    /** Slack thread_ts → bot id[] that currently own bare replies in that thread. */
    threadSpeak: {},
    alerts: {},
    jobs: {},
    inbox: [],
    notices: {},
    loops: {},
    meta: { schemaVersion: SCHEMA_VERSION, jobSeq: 0, noticeSeq: 0, loopRoundStamps: [] },
  };
}

// Notices in old (pre-SQLite) snapshots may carry a `reply` binding. The binding itself is gone; only one
// thing remains: restore that conversation's thread root message, or scheduled rounds on it lose their landing spot.
function latestBoundNotices(notices: any): Map<any, any> {
  const latest = new Map();
  for (const notice of Object.values(notices ?? {}) as any[]) {
    if (!notice || notice.reply?.mode !== "conversation") continue;
    const key = notice.reply.key;
    if (!key || !notice.messageId) continue;
    const held = latest.get(key);
    if (!held || String(notice.sentAt ?? "") >= String(held.sentAt ?? "")) latest.set(key, notice);
  }
  return latest;
}

function bindLegacyConversations(state: any): void {
  const latest = latestBoundNotices(state.notices);
  for (const [key, entry] of Object.entries(state.convs ?? {}) as [string, any][]) {
    if (!entry || entry.messageId) continue;
    const notice = latest.get(key);
    if (notice?.messageId) entry.messageId = String(notice.messageId);
  }
  for (const job of Object.values(state.jobs ?? {}) as any[]) {
    const inbound = job?.inbound;
    if (!inbound || inbound.boundKey) continue;
    const replyTo = inbound.replyTo;
    if (!replyTo || !state.convs?.[replyTo]) continue;
    inbound.boundKey = String(replyTo);
    inbound.replyTo = null;
  }
}

export function upgradeState(state: any): any {
  const next = state ?? emptyState();
  next.seen = next.seen ?? {};
  next.convs = next.convs ?? {};
  next.alerts = next.alerts ?? {};
  next.meta = next.meta ?? {};
  next.jobs = next.jobs ?? {};
  next.inbox = next.inbox ?? [];
  next.notices = next.notices ?? {};
  next.loops = next.loops ?? {};
  next.meta.loopRoundStamps = next.meta.loopRoundStamps ?? [];
  const from = next.meta.schemaVersion;
  if (from !== SCHEMA_VERSION) {
    for (const [dedupeId, value] of Object.entries(next.seen) as [string, any][]) {
      if (value !== "legacy" && !next.jobs[value]) next.seen[dedupeId] = "legacy";
    }
    for (const entry of Object.values(next.convs) as any[]) {
      if (entry && entry.activeJob === undefined) entry.activeJob = null;
      if (entry && entry.messageId === undefined) entry.messageId = null;
    }
    for (const loop of Object.values(next.loops) as any[]) {
      if (loop) delete loop.thread;
    }
    bindLegacyConversations(next);
    migrateJobs(next.jobs);
    if (from === undefined || from < 6) migrateConversationKeys(next);
    if (from === undefined || from < 7) migrateNaming(next);
    next.meta.schemaVersion = SCHEMA_VERSION;
  }
  return next;
}
