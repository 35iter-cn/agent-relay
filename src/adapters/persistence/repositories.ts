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
import { iso, jobFromRow, loopFromRow, rowId } from "./mappers.ts";
import { createConversationRepository } from "./repository-convs.ts";
import { createMetaRepository, createNoticeRepository, createRestartRepository, createSeenRepository } from "./repository-aux.ts";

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

  const convs = createConversationRepository(db, { hydrateConv, raw, jobs, botIdFromKey });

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

  const notices = createNoticeRepository(db, metaGet, metaSet);
  const seen = createSeenRepository(db);
  const meta = createMetaRepository(db, metaGet, metaSet);
  const restart = createRestartRepository(db, proxyFor, raw);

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
