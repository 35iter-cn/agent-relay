import { createJob } from "../../domain/jobs/model.ts";
import type { JobInboundInput } from "../../domain/jobs/types.ts";
import type {
  ConversationRecord,
  JobRecord,
  LoopRecord,
} from "../../application/contracts/runtime.ts";
import type { RoundRow } from "../../application/contracts/services.ts";
import type { DbRow, SqliteDb } from "../../application/contracts/storage.ts";
import {
  ensureLoop,
  purgeLoop,
  rememberConversation,
  rememberRound,
  saveJob,
  saveLoop,
  setMeta,
  attachRoundThread,
} from "./write.ts";
import {
  conversationBusy,
  conversationIdForKey,
  parseRoundKey,
  roundBusy,
  roundFor,
  roundById,
} from "./queries.ts";
import { jobFromRow, loopFromRow, rowId } from "./mappers.ts";
import { createConversationRepository } from "./repository-convs.ts";
import { createWorkerSessionRepository } from "./worker-sessions.ts";
import {
  createMetaRepository,
  createNoticeRepository,
  createRestartRepository,
  createSeenRepository,
} from "./repository-aux.ts";

export interface LoopTouchInput {
  loopId?: unknown;
  round?: unknown;
  runId?: unknown;
  at?: number;
}

export interface RememberRoundInput {
  loopId?: unknown;
  round?: unknown;
  jobId?: unknown;
  sessionId?: unknown;
  startedAt?: number;
}

export interface AttachRoundInput {
  loopId?: unknown;
  round?: unknown;
  messageTs?: unknown;
  channel?: unknown;
  at?: number;
}

export function createRepositories(db: SqliteDb) {
  const rawOf = new WeakMap<object, object>();
  const proxies = new WeakMap<object, object>();
  const jobCache = new Map<number, { proxy: JobRecord; target: JobRecord }>();
  const convCache = new Map<string, { proxy: ConversationRecord; target: ConversationRecord }>();

  function hydrateConv(key: string, fresh: ConversationRecord | null): ConversationRecord | null {
    if (!fresh) return null;
    const held = convCache.get(key);
    if (held) {
      for (const field of Object.keys(held.target))
        delete (held.target as unknown as Record<string, unknown>)[field];
      Object.assign(held.target, fresh);
      return held.proxy;
    }
    const target = fresh;
    const proxy = proxyFor(target, (t) => convs.persist(t));
    convCache.set(key, { proxy, target });
    return proxy;
  }

  function hydrateJob(row: DbRow): JobRecord {
    const id = Number(row.id);
    const fresh = jobFromRow(db, row);
    const held = jobCache.get(id);
    if (held) {
      const loop = held.target.loop;
      for (const key of Object.keys(held.target))
        delete (held.target as unknown as Record<string, unknown>)[key];
      Object.assign(held.target, fresh);
      if (loop) held.target.loop = loop;
      return held.proxy;
    }
    const target = fresh;
    const proxy = proxyFor(target, (t) => persistJobObject(t));
    jobCache.set(id, { proxy, target });
    return proxy;
  }

  function forgetJob(id: unknown): void {
    const n = rowId(id);
    if (Number.isFinite(n)) jobCache.delete(n);
  }

  function raw<T extends object>(value: T): T {
    return (rawOf.get(value) ?? value) as T;
  }

  function proxyFor<T extends object>(target: T, persist: (target: T) => void): T {
    const held = proxies.get(target);
    if (held) return held as T;
    let saving = false;
    const handler: ProxyHandler<T> = {
      get(t, prop, receiver) {
        return Reflect.get(t, prop, receiver);
      },
      set(t, prop, value) {
        const ok = Reflect.set(t, prop, value);
        if (!saving) {
          saving = true;
          try {
            persist(t);
          } finally {
            saving = false;
          }
        }
        return ok;
      },
      deleteProperty(t, prop) {
        const ok = Reflect.deleteProperty(t, prop);
        if (!saving) {
          saving = true;
          try {
            persist(t);
          } finally {
            saving = false;
          }
        }
        return ok;
      },
    };
    const proxy = new Proxy(target, handler);
    rawOf.set(proxy, target);
    proxies.set(target, proxy);
    return proxy;
  }

  function metaGet(key: unknown): string | null {
    const value = db.query("SELECT v FROM meta WHERE k = ?").get(String(key))?.v;
    return value == null ? null : String(value);
  }

  function metaSet(key: unknown, value: unknown): void {
    setMeta(db, key, value);
  }

  function nextJobId(): string {
    const maxRow = Number(db.query("SELECT COALESCE(MAX(id), 0) AS id FROM jobs").get()?.id ?? 0);
    const prev = Number(metaGet("job_seq") ?? 0);
    const seq = Math.max(prev, maxRow) + 1;
    metaSet("job_seq", seq);
    return `job-${seq}`;
  }

  function jobAddress(
    key: string | null | undefined,
    kind: string | null | undefined,
    origin: string = "user",
  ): { conversationId?: number; targetRoundId?: number } {
    if (!key) return {};
    const conversationId = conversationIdForKey(db, key);
    if (conversationId != null) return { conversationId };
    if (kind === "loop" || kind === "conversation") return {};
    const parsed = parseRoundKey(key);
    if (parsed) {
      const round = roundFor(db, parsed.loopId, parsed.round);
      if (round?.id != null) return { targetRoundId: Number(round.id) };
    }
    const held = rememberConversation(
      db,
      {
        key,
        session: key,
        inbound: {
          botId: botIdFromKey(key) || "pi",
          text: "",
          rootText: "",
          channel: null,
          name: null,
        },
      },
      { origin },
    );
    return held ? { conversationId: held.conversationId } : {};
  }

  function botIdFromKey(key: unknown): string | null {
    return /^slack-\d+-([a-z][a-z0-9-]*)$/.exec(String(key ?? ""))?.[1] ?? null;
  }

  function persistJobObject(job: JobRecord): number {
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
    build(
      inbound: JobInboundInput,
      nowIso: () => string,
      overrides: Record<string, unknown> = {},
    ): JobRecord {
      const input = { ...inbound, key: String(inbound.key ?? "") };
      const job = createJob(nextJobId(), input, nowIso);
      Object.assign(job, overrides);
      return job;
    },
    add(plain: JobRecord): JobRecord {
      if (!plain.id) plain.id = nextJobId();
      const rawPlain = raw(plain);
      const loop = rawPlain.loop;
      persistJobObject(rawPlain);
      const row = db.query("SELECT * FROM jobs WHERE id = ?").get(rowId(rawPlain.id));
      if (!row) return plain;
      const proxy = hydrateJob(row);
      if (loop) proxy.loop = loop;
      return proxy;
    },
    save(job: JobRecord): number {
      return persistJobObject(raw(job));
    },
    get(id: unknown): JobRecord | null {
      const n = rowId(id);
      if (!Number.isFinite(n)) return null;
      const row = db.query("SELECT * FROM jobs WHERE id = ?").get(n);
      if (!row) {
        forgetJob(n);
        return null;
      }
      return hydrateJob(row);
    },
    list(): JobRecord[] {
      return db
        .query("SELECT * FROM jobs ORDER BY id")
        .all()
        .map((row) => hydrateJob(row));
    },
    delete(id: unknown): void {
      const n = rowId(id);
      if (!Number.isFinite(n)) return;
      forgetJob(n);
      db.query("DELETE FROM job_runtime WHERE job_id = ?").run(n);
      db.query("DELETE FROM jobs WHERE id = ?").run(n);
    },
    queued(nowMs: number = Date.now()): JobRecord[] {
      return db
        .query(
          "SELECT * FROM jobs WHERE status = 'queued' AND (retry_at IS NULL OR retry_at <= ?) ORDER BY updated_at, id",
        )
        .all(Number(nowMs))
        .map((row) => hydrateJob(row));
    },
    queuedCount(): number {
      return Number(
        db.query("SELECT COUNT(*) AS c FROM jobs WHERE status = 'queued'").get()?.c ?? 0,
      );
    },
    latestForKey(key: unknown): JobRecord | null {
      const row = db
        .query("SELECT * FROM jobs WHERE key = ? ORDER BY updated_at DESC, id DESC LIMIT 1")
        .get(String(key ?? ""));
      if (!row) return null;
      return hydrateJob(row);
    },
    findByDedupe(key: unknown): JobRecord | null {
      const row = db.query("SELECT * FROM jobs WHERE dedupe_id = ? LIMIT 1").get(String(key ?? ""));
      if (!row) return null;
      return hydrateJob(row);
    },
    findByName(name: unknown): JobRecord | null {
      const row = db.query("SELECT * FROM jobs WHERE name = ? LIMIT 1").get(String(name ?? ""));
      if (!row) return null;
      return hydrateJob(row);
    },
    activeForKey(key: unknown): string | null {
      const text = String(key ?? "");
      const conversationId = conversationIdForKey(db, text);
      if (conversationId != null) {
        const row = db
          .query(
            "SELECT id FROM jobs WHERE conversation_id = ? AND status IN ('running','retrying','answered') ORDER BY id DESC LIMIT 1",
          )
          .get(conversationId);
        return row ? `job-${row.id}` : null;
      }
      const parsed = parseRoundKey(text);
      if (!parsed) return null;
      const round = roundFor(db, parsed.loopId, parsed.round);
      if (!round) return null;
      if (round.job_id != null) {
        const row = db
          .query("SELECT id FROM jobs WHERE id = ? AND status IN ('running','retrying','answered')")
          .get(Number(round.job_id));
        if (row) return `job-${row.id}`;
      }
      const follow = db
        .query(
          "SELECT id FROM jobs WHERE target_loop_round_id = ? AND status IN ('running','retrying','answered') ORDER BY id DESC LIMIT 1",
        )
        .get(Number(round.id));
      return follow ? `job-${follow.id}` : null;
    },
  };

  const convs = createConversationRepository(db, { hydrateConv, raw, jobs, botIdFromKey });

  const loops = {
    get(id: unknown): LoopRecord | null {
      const row = db.query("SELECT * FROM loops WHERE id = ?").get(String(id ?? ""));
      if (!row) return null;
      return proxyFor(loopFromRow(row), (target) => {
        saveLoop(db, target);
      });
    },
    list(): LoopRecord[] {
      return db
        .query("SELECT * FROM loops ORDER BY rowid")
        .all()
        .map((row) => proxyFor(loopFromRow(row), (target) => saveLoop(db, target)));
    },
    add(plain: LoopRecord): LoopRecord | null {
      saveLoop(db, raw(plain));
      return loops.get(plain.id);
    },
    save(loop: LoopRecord): string {
      return saveLoop(db, raw(loop));
    },
    delete(id: unknown): void {
      db.query("DELETE FROM loops WHERE id = ?").run(String(id ?? ""));
    },
    ensure(loop: LoopRecord, at: number = Date.now()): void {
      ensureLoop(db, raw(loop), at);
    },
    touch(input: LoopTouchInput): void {
      const target = raw(input);
      db.query(
        "UPDATE loops SET last_round = ?, last_run_id = ?, last_run_at = ? WHERE id = ?",
      ).run(
        Number(target.round),
        target.runId == null ? null : String(target.runId),
        Number(target.at ?? Date.now()),
        String(target.loopId),
      );
    },
    rememberRound(input: RememberRoundInput): number {
      return rememberRound(db, input);
    },
    roundFor(loopId: unknown, round: unknown): RoundRow | null {
      return roundFor(db, loopId, round);
    },
    roundById(id: unknown): RoundRow | null {
      return roundById(db, id);
    },
    attachRoundThread(input: AttachRoundInput): number | null {
      return attachRoundThread(db, input);
    },
    purge(loopId: unknown, jobIds: Array<string | number> = []): void {
      purgeLoop(db, loopId, jobIds);
    },
  };

  const workerSessions = createWorkerSessionRepository(db, convs);
  const notices = createNoticeRepository(db, metaGet, metaSet);
  const seen = createSeenRepository(db);
  const meta = createMetaRepository(db, metaGet, metaSet);
  const restart = createRestartRepository(db, proxyFor, raw);

  const repos = {
    db,
    jobs,
    convs,
    loops,
    workerSessions,
    notices,
    seen,
    meta,
    restart,
    conversationBusy: (conversationId: unknown, options: { excludeJobId?: unknown } = {}) =>
      conversationBusy(db, conversationId, options),
    roundBusy: (roundId: unknown, options: { excludeJobId?: unknown } = {}) =>
      roundBusy(db, roundId, options),
    conversationIdForKey: (key: unknown) => conversationIdForKey(db, key),
    raw,
  };
  return repos;
}

export type Repositories = ReturnType<typeof createRepositories>;
