import { createJob } from "../../domain/jobs/model.ts";
import type { JobInboundInput } from "../../domain/jobs/types.ts";
import type { JobRecord, LoopRecord } from "../../application/contracts/runtime.ts";
import type { RoundRow } from "../../application/contracts/types.ts";
import type { SqliteDb } from "../../storage.ts";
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
import { appendRound, pruneHistory, removeLoopHistory } from "./loop-history.ts";
import {
  canonicalPromptPath,
  jobPromptPath,
  loopDir,
  promptFileExists,
  readPromptText,
  resolveLoopPrompt,
  validateLoopPrompt,
  writeJobPromptFile,
} from "./prompt-files.ts";
import {
  addressBusy as queryAddressBusy,
  agentSessionIdForConversation,
  conversationById,
  conversationIdForKey as queryConversationIdForKey,
  lastTurnEndedAt,
  latestJobSender,
  latestAgentSessionIdForKey,
  pendingSteers,
  threadTsForConversation,
} from "./queries.ts";
import {
  clearResetPending,
  conversationNeedsReset,
  conversationSoulId,
  conversationsUsingSoul,
  deleteSoul,
  listSouls,
  markSoulChanged,
  requestConversationReset,
  setConversationSoul,
  soulByName,
  soulForConversation,
  upsertSoul,
} from "./souls.ts";
import { consumeSteers } from "./write-jobs.ts";
import { CONVERSATION_RELOAD_IDLE_MS } from "../../application/shared/limits.ts";
import { addressKey, addressOfJob } from "./address.ts";
import type {
  AddressRepository,
  ConversationRepositoryPort,
  LoopHistoryPort,
  PromptRepositoryPort,
  SoulRepositoryPort,
  SteerRepositoryPort,
} from "../../application/contracts/persistence.ts";
import type { RowAddress } from "../../application/contracts/types.ts";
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

export function createRepositories(db: SqliteDb, opts?: { reloadIdleMs?: number }) {
  const reloadIdleMs = Number.isFinite(Number(opts?.reloadIdleMs))
    ? Number(opts?.reloadIdleMs)
    : CONVERSATION_RELOAD_IDLE_MS;

  /** Creation stamp: the resume target rides into the INSERT. Guards mirror prepareTurn's cold-start conditions; a resolved conversation derives by its link, otherwise the key is the round's stable identity. */
  function stampAgentSession(job: JobRecord, conversationId: number | null): boolean {
    if (job.agentSessionId != null) return false;
    const derived =
      conversationId != null
        ? agentSessionIdForConversation(db, conversationId)
        : latestAgentSessionIdForKey(db, String(job.key ?? ""));
    if (!derived) return false;
    if ((job.kind ?? "conversation") === "conversation" && conversationId != null) {
      if (conversationNeedsReset(db, conversationId)) return false;
      const endedAt = lastTurnEndedAt(db, conversationId, {
        excludeJobId: Number(String(job.id ?? "").replace(/^job-/, "")),
      });
      if (endedAt != null && Date.now() - endedAt > reloadIdleMs) return false;
    }
    job.agentSessionId = derived;
    return true;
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
    const opts = (stamped: boolean) =>
      stamped && job.agentSessionId != null ? { agentSessionId: job.agentSessionId } : {};
    let targetRoundId = job.targetRoundId != null ? Number(job.targetRoundId) : null;
    let conversationId = job.conversationId != null ? Number(job.conversationId) : null;
    if (targetRoundId != null) {
      conversationId = null;
      job.conversationId = null;
      job.targetRoundId = targetRoundId;
      return saveJob(db, job, { targetRoundId, ...opts(stampAgentSession(job, null)) });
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
        return saveJob(db, job, { targetRoundId, ...opts(stampAgentSession(job, null)) });
      }
    }
    if (conversationId != null) {
      job.conversationId = conversationId;
      return saveJob(db, job, { conversationId, ...opts(stampAgentSession(job, conversationId)) });
    }
    return saveJob(db, job, opts(stampAgentSession(job, null)));
  }

  const jobs = {
    nextId: nextJobId,
    build(
      inbound: JobInboundInput,
      nowIso: () => string,
      overrides: Partial<JobRecord> = {},
    ): JobRecord {
      const input = { ...inbound, key: String(inbound.key ?? "") };
      const job = createJob(nextJobId(), input, nowIso);
      Object.assign(job, overrides);
      return job;
    },
    add(plain: JobRecord): JobRecord {
      if (!plain.id) plain.id = nextJobId();
      const loop = plain.loop;
      persistJobObject(plain);
      const row = db.query("SELECT * FROM jobs WHERE id = ?").get(rowId(plain.id));
      if (!row) return plain;
      const saved = jobFromRow(db, row);
      if (loop) saved.loop = loop;
      return saved;
    },
    save(job: JobRecord): number {
      return persistJobObject(job);
    },
    get(id: unknown): JobRecord | null {
      const n = rowId(id);
      if (!Number.isFinite(n)) return null;
      const row = db.query("SELECT * FROM jobs WHERE id = ?").get(n);
      if (!row) return null;
      return jobFromRow(db, row);
    },
    list(): JobRecord[] {
      return db
        .query("SELECT * FROM jobs ORDER BY id")
        .all()
        .map((row) => jobFromRow(db, row));
    },
    delete(id: unknown): void {
      const n = rowId(id);
      if (!Number.isFinite(n)) return;
      db.query("DELETE FROM job_runtime WHERE job_id = ?").run(n);
      db.query("DELETE FROM jobs WHERE id = ?").run(n);
    },
    queued(nowMs: number = Date.now()): JobRecord[] {
      return db
        .query(
          "SELECT * FROM jobs WHERE status = 'queued' AND (retry_at IS NULL OR retry_at <= ?) ORDER BY updated_at, id",
        )
        .all(Number(nowMs))
        .map((row) => jobFromRow(db, row));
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
      return jobFromRow(db, row);
    },
    findByDedupe(key: unknown): JobRecord | null {
      const row = db.query("SELECT * FROM jobs WHERE dedupe_id = ? LIMIT 1").get(String(key ?? ""));
      if (!row) return null;
      return jobFromRow(db, row);
    },
    findByName(name: unknown): JobRecord | null {
      const row = db.query("SELECT * FROM jobs WHERE name = ? LIMIT 1").get(String(name ?? ""));
      if (!row) return null;
      return jobFromRow(db, row);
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

  const convs = createConversationRepository(db, { jobs, botIdFromKey });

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
      saveLoop(db, plain);
      return loops.get(plain.id);
    },
    save(loop: LoopRecord): string {
      return saveLoop(db, loop);
    },
    delete(id: unknown): void {
      db.query("DELETE FROM loops WHERE id = ?").run(String(id ?? ""));
    },
    ensure(loop: LoopRecord, at: number = Date.now()): void {
      ensureLoop(db, loop, at);
    },
    touch(input: LoopTouchInput): void {
      db.query(
        "UPDATE loops SET last_round = ?, last_run_id = ?, last_run_at = ? WHERE id = ?",
      ).run(
        Number(input.round),
        input.runId == null ? null : String(input.runId),
        Number(input.at ?? Date.now()),
        String(input.loopId),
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
  const restart = createRestartRepository(db);

  const addresses: AddressRepository = {
    addressSlot(
      key: string,
      job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null = null,
    ): string {
      let address = addressOfJob(job);
      if (!address && key) {
        const conversationId = conversationIdForKey(db, key);
        if (conversationId != null) address = { conversationId: Number(conversationId) };
        else {
          const parsed = parseRoundKey(key);
          const round = parsed ? roundFor(db, parsed.loopId, parsed.round) : null;
          if (round?.id != null) address = { loopRoundId: Number(round.id) };
        }
      }
      return addressKey(address) ?? key;
    },
    addressOfJob(
      job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null | undefined,
    ): RowAddress | null {
      return addressOfJob(job);
    },
    jobAddress(
      job: Pick<JobRecord, "conversationId" | "targetRoundId"> | null | undefined,
      key: string | null | undefined,
    ): RowAddress | null {
      const direct = addressOfJob(job);
      if (direct) return direct;
      if (!job && !key) return null;
      const conversationId = conversationIdForKey(db, key);
      let loopRoundId: number | null = null;
      if (conversationId == null) {
        const parsed = parseRoundKey(key);
        loopRoundId = parsed ? (roundFor(db, parsed.loopId, parsed.round)?.id ?? null) : null;
      }
      return addressOfJob({ conversationId, targetRoundId: loopRoundId });
    },
    addressBusy(address: RowAddress | null | undefined, options = {}): boolean {
      return queryAddressBusy(db, address, options);
    },
    roundIdFor(loopId: string, round?: number): number | null {
      return roundFor(db, loopId, round)?.id ?? null;
    },
  };

  const conversations: ConversationRepositoryPort = {
    conversationById: (id) => conversationById(db, id),
    conversationIdForKey: (key) => queryConversationIdForKey(db, key),
    threadTsForConversation: (threadId) => threadTsForConversation(db, threadId),
    latestJobSender: (id) => latestJobSender(db, id),
    lastTurnEndedAt: (id, options) => lastTurnEndedAt(db, id, options),
    clearResetPending: (id) => clearResetPending(db, id),
    conversationNeedsReset: (id) => conversationNeedsReset(db, id),
    blankAgentSessionsForConversation: (conversationId) =>
      db
        .query("UPDATE jobs SET agent_session_id = NULL WHERE conversation_id = ?")
        .run(Number(conversationId)),
    agentSessionIdFor: (id) => agentSessionIdForConversation(db, id),
  };

  const souls: SoulRepositoryPort = {
    conversationSoulId: (id) => conversationSoulId(db, id),
    conversationsUsingSoul: (id) => conversationsUsingSoul(db, id),
    deleteSoul: (id) => deleteSoul(db, id),
    listSouls: () => listSouls(db),
    markSoulChanged: (id) => markSoulChanged(db, id),
    requestConversationReset: (id) => requestConversationReset(db, id),
    setConversationSoul: (id, soulId) => setConversationSoul(db, id, soulId),
    soulByName: (name) => soulByName(db, name),
    soulForConversation: (id) => soulForConversation(db, id),
    upsertSoul: (input) =>
      upsertSoul(db, {
        ...input,
        name: String(input.name ?? ""),
        content: String(input.content ?? ""),
      }),
  };

  const history: LoopHistoryPort = { appendRound, removeLoopHistory, pruneHistory };

  const prompts: PromptRepositoryPort = {
    canonicalPromptPath,
    loopDir,
    jobPromptPath,
    promptFileExists,
    readPromptText,
    resolveLoopPrompt,
    validateLoopPrompt,
    writeJobPromptFile,
  };

  const steers: SteerRepositoryPort = {
    pendingSteers: (jobId) => pendingSteers(db, jobId),
    consumeSteers: (jobId, seqs) => consumeSteers(db, jobId, seqs),
  };

  const repos = {
    jobs,
    convs,
    loops,
    workerSessions,
    notices,
    seen,
    meta,
    restart,
    addresses,
    conversations,
    souls,
    history,
    prompts,
    steers,
    conversationBusy: (conversationId: unknown, options: { excludeJobId?: unknown } = {}) =>
      conversationBusy(db, conversationId, options),
    roundBusy: (roundId: unknown, options: { excludeJobId?: unknown } = {}) =>
      roundBusy(db, roundId, options),
    conversationIdForKey: (key: unknown) => conversationIdForKey(db, key),
  };
  return repos;
}

export type Repositories = ReturnType<typeof createRepositories>;
