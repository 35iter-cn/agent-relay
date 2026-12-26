import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";
import { localStamp } from "../shared/time.mjs";
import { findRound } from "./history.mjs";
import { isLoopId } from "./model.mjs";

export function parseRunId(runId) {
  const match = /^(.+)-r(\d+)$/.exec(String(runId ?? ""));
  if (!match || !isLoopId(match[1])) return null;
  return { loopId: match[1], round: Number(match[2]) };
}

function stamp(ms) {
  return Number.isFinite(ms) && ms > 0 ? localStamp(ms) : "-";
}

export function readRoundInfo({ stateDbFile, historyDir, runId }) {
  const id = String(runId ?? "");
  if (!id) return { error: "missing-id" };
  const parsed = parseRunId(id);
  if (!parsed) return { error: "bad-run-id" };
  const history = historyDir ? findRound(historyDir, id) ?? null : null;
  let row = null;
  let dbError = null;
  if (stateDbFile && existsSync(stateDbFile)) {
    try {
      const db = new Database(stateDbFile, { readonly: true });
      try {
        row =
          db
            .query(
              `SELECT r.id AS round_id, r.loop_id, r.round, r.agent_session_id, r.thread_id, r.trigger, r.started_at,
                      j.id AS job_id, j.status AS job_status, j.bot_id, j.updated_at AS job_updated_at,
                      t.thread_ts, t.channel
                 FROM loop_rounds r
                 LEFT JOIN jobs j ON j.id = r.job_id
                 LEFT JOIN threads t ON t.id = r.thread_id
                WHERE r.loop_id = ? AND r.round = ?`,
            )
            .get(parsed.loopId, parsed.round) ?? null;
      } finally {
        db.close();
      }
    } catch {
      dbError = "state-db-unreadable";
    }
  } else if (stateDbFile) {
    dbError = "no-state-db";
  }
  if (!row && !history) {
    if (dbError) return { error: dbError };
    return { info: null };
  }
  const finishedMs = Date.parse(history?.at ?? "");
  return {
    info: {
      runId: id,
      roundId: row?.round_id ?? history?.roundId ?? null,
      jobId: row?.job_id != null ? `job-${row.job_id}` : history?.jobId ?? null,
      loopId: parsed.loopId,
      round: parsed.round,
      bot: row?.bot_id ?? history?.bot ?? null,
      trigger: row?.trigger ?? history?.trigger ?? null,
      status: row?.job_status ?? null,
      outcome: history?.outcome ?? null,
      startedAt: row?.started_at ?? null,
      finishedAt: Number.isFinite(finishedMs) ? finishedMs : row?.job_updated_at ?? null,
      agentSessionId: row?.agent_session_id ?? history?.agentSessionId ?? null,
      threadId: row?.thread_id ?? null,
      channel: row?.channel ?? null,
      threadTs: row?.thread_ts ?? null,
      messageId: history?.messageId ?? null,
    },
  };
}

export function formatRoundInfo(info) {
  return [
    `runId: ${info.runId}`,
    `roundId: ${info.roundId ?? "-"}`,
    `jobId: ${info.jobId ?? "-"}`,
    `loopId: ${info.loopId}`,
    `round: ${info.round}`,
    `bot: ${info.bot ?? "-"}`,
    `trigger: ${info.trigger ?? "-"}`,
    `status: ${info.status ?? "-"}`,
    `outcome: ${info.outcome ?? "-"}`,
    `startedAt: ${stamp(info.startedAt)}`,
    `finishedAt: ${stamp(info.finishedAt)}`,
    `agentSessionId: ${info.agentSessionId ?? "-"}`,
    `threadId: ${info.threadId ?? "-"}`,
    `channel: ${info.channel ?? "-"}`,
    `threadTs: ${info.threadTs ?? "-"}`,
    `messageId: ${info.messageId ?? "-"}`,
  ].join("\n");
}
