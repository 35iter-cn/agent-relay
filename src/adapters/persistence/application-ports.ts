import type {
  ConversationRepositoryPort,
  LoopHistoryPort,
  PromptRepositoryPort,
  SoulRepositoryPort,
  SteerRepositoryPort,
} from "../../application/contracts/persistence.ts";
import type { SqliteDb } from "../../application/contracts/storage.ts";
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
  conversationById,
  conversationIdForKey,
  lastTurnEndedAt,
  latestJobSender,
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
import { pendingSteers } from "./queries.ts";
import { setAgentSession } from "./write-threads.ts";

export function createConversationPort(db: SqliteDb): ConversationRepositoryPort {
  return {
    conversationById: (id) => conversationById(db, id),
    conversationIdForKey: (key) => conversationIdForKey(db, key),
    threadTsForConversation: (threadId) => threadTsForConversation(db, threadId),
    latestJobSender: (id) => latestJobSender(db, id),
    lastTurnEndedAt: (id, options) => lastTurnEndedAt(db, id, options),
    clearResetPending: (id) => clearResetPending(db, id),
    conversationNeedsReset: (id) => conversationNeedsReset(db, id),
    setAgentSession: (id, sessionId) => setAgentSession(db, id, sessionId),
  };
}

export function createSoulPort(db: SqliteDb): SoulRepositoryPort {
  return {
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
}

export function createHistoryPort(): LoopHistoryPort {
  return { appendRound, removeLoopHistory, pruneHistory };
}

export function createPromptPort(): PromptRepositoryPort {
  return {
    canonicalPromptPath,
    loopDir,
    jobPromptPath,
    promptFileExists,
    readPromptText,
    resolveLoopPrompt,
    validateLoopPrompt,
    writeJobPromptFile,
  };
}

export function createSteerPort(db: SqliteDb): SteerRepositoryPort {
  return {
    pendingSteers: (jobId) => pendingSteers(db, jobId),
    consumeSteers: (jobId, seqs) => consumeSteers(db, jobId, seqs),
  };
}
