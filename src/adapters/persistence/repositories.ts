import { createJob } from "../../domain/jobs/model.ts";
import type { JobInboundInput } from "../../domain/jobs/types.ts";
import type { ConversationRecord } from "../../domain/threads/types.ts";
import type { JobRecord, LoopRecord } from "../../application/contracts/runtime.ts";
import type { RoundRow } from "../../application/contracts/types.ts";
import type { DbRow, SqliteDb } from "../../storage.ts";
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
  trigger?: string | null;
  lateMs?: number | null;
}

export interface AttachRoundInput {
  loopId?: unknown;
  round?: unknown;
  messageTs?: unknown;
  channel?: unknown;
  at?: number;
}

export function createRepositories(db: SqliteDb) {
  const jobBaselines = new WeakMap<object, Record<string, unknown>>();
  const convBaselines = new WeakMap<object, Record<string, unknown>>();

  function capture(value: object, skip: Set<string> = new Set()): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    const source = value as Record<string, unknown>;
    for (const key of Object.keys(source)) {
      if (skip.has(key)) continue;
      const item = source[key];
      if (item === undefined) continue;
      out[key] = JSON.parse(JSON.stringify(item)) as unknown;
    }
    return out;
  }

  function clone<T>(value: T): T {
    return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
  }

  function attachJobBaseline(job: JobRecord): JobRecord {
    jobBaselines.set(job, capture(job, new Set(["loop"])));
    return job;
  }
  function hydrateConv(_key: string, fresh: ConversationRecord | null): ConversationRecord | null {
    if (fresh) convBaselines.set(fresh, capture(fresh));
    return fresh;
  }

  function hydrateJob(row: DbRow): JobRecord {
    return attachJobBaseline(jobFromRow(db, row));
  }

  function forgetJob(): void {}

  function raw<T extends object>(value: T): T {
    return value;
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
      if (!row) return attachJobBaseline(plain);
      const saved = hydrateJob(row);
      if (loop) saved.loop = loop;
      return saved;
    },
    save(job: JobRecord): number {
      const baseline = jobBaselines.get(job);
      let target: JobRecord = job;
      const row = db.query("SELECT * FROM jobs WHERE id = ?").get(rowId(job.id));
      if (baseline && row) {
        const fresh = jobFromRow(db, row);
        const incoming = capture(job, new Set(["loop"]));
        const keys = new Set([...Object.keys(baseline), ...Object.keys(incoming)]);
        for (const key of keys) {
          const before = JSON.stringify(baseline[key]);
          const after = JSON.stringify(incoming[key]);
          if (before === after) continue;
          (fresh as unknown as Record<string, unknown>)[key] = clone(
            (job as unknown as Record<string, unknown>)[key],
          );
        }
        if (job.loop !== undefined) fresh.loop = job.loop;
        target = fresh;
        jobBaselines.set(job, capture(job, new Set(["loop"])));
      } else if (!baseline) {
        jobBaselines.set(job, capture(job, new Set(["loop"])));
      }
      const written = persistJobObject(raw(target));
      jobBaselines.set(job, capture(job, new Set(["loop"])));
      return written;
    },
    get(id: unknown): JobRecord | null {
      const n = rowId(id);
      if (!Number.isFinite(n)) return null;
      const row = db.query("SELECT * FROM jobs WHERE id = ?").get(n);
      if (!row) {
        forgetJob();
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
      forgetJob();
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

  const convsRepo = createConversationRepository(db, { hydrateConv, raw, jobs, botIdFromKey });
  const convs = {
    ...convsRepo,
    save(target: ConversationRecord): void {
      const baseline = convBaselines.get(target);
      if (!baseline) {
        convRepoPersist(target);
        convBaselines.set(target, capture(target));
        return;
      }
      const fresh = convsRepo.get(target.key);
      if (!fresh) {
        convRepoPersist(target);
        convBaselines.set(target, capture(target));
        return;
      }
      const incoming = capture(target);
      const keys = new Set([...Object.keys(baseline), ...Object.keys(incoming)]);
      for (const key of keys) {
        const before = JSON.stringify(baseline[key]);
        const after = JSON.stringify(incoming[key]);
        if (before === after) continue;
        (fresh as unknown as Record<string, unknown>)[key] = clone(
          (target as unknown as Record<string, unknown>)[key],
        );
      }
      convRepoPersist(fresh);
      convBaselines.set(target, capture(target));
    },
    persist(target: ConversationRecord): void {
      convsRepo.persist(target);
    },
  };
  function convRepoPersist(target: ConversationRecord): void {
    convsRepo.persist(target);
  }

  const loops = {
    get(id: unknown): LoopRecord | null {
      const row = db.query("SELECT * FROM loops WHERE id = ?").get(String(id ?? ""));
      return row ? loopFromRow(row) : null;
    },
    list(): LoopRecord[] {
      return db
        .query("SELECT * FROM loops ORDER BY rowid")
        .all()
        .map((row) => loopFromRow(row));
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
  const restart = createRestartRepository(db, raw);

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
