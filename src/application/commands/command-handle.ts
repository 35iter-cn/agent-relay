import type {
  ConversationStore,
  JobStore,
  LoopStore,
  RestartRepoOps,
  JobRecord,
} from "../contracts/runtime.ts";
import type { NoticePort } from "../contracts/notice.ts";
import type {
  CommandFilePort,
  ConversationRepositoryPort,
  NoticeTargetRepositoryPort,
  PromptRepositoryPort,
  SoulRepositoryPort,
} from "../contracts/persistence.ts";
import type { PlatformAdapter } from "../contracts/messaging.ts";
import type { Log, RelayConfig } from "../contracts/config.ts";
import { validateSoulContent, validateSoulName } from "../../domain/souls/model.ts";
import {
  activeLoopCount,
  isLoopId,
  loopBotId,
  normalizeLoopTitle,
  validateBotId,
  validateLoopTitle,
  validateSchedule,
} from "../../domain/loops/model.ts";
import type { LoopState } from "../../domain/loops/types.ts";
import type { LoopRecord } from "../contracts/runtime.ts";
import { createLoop } from "../../domain/loops/model.ts";
import { isoAt } from "../../domain/shared/time.ts";
import type {
  Command,
  CommandResult,
  CommandExactOp,
  CommandPrefix,
} from "../contracts/command.ts";
import type { CommandFile } from "../contracts/types.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

const COMMAND_TTL_MS = 10 * 60_000;

type CommandInput = CommandFile;
type CommandOutcome = Omit<CommandResult, "ok"> & { ok?: boolean; rejected?: string };
export interface CommandHandlerDeps {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  cancelJob: (command: CommandInput) => Promise<CommandOutcome>;
  cancelRestart: (command: CommandInput) => CommandOutcome;
  cancelScheduled: (command: CommandInput) => CommandOutcome;
  commandDir: string;
  config: RelayConfig;
  convs: ConversationStore;
  exitProcess: (code: number) => void;
  isoNow: () => string;
  jobs: JobStore;
  log: Log;
  loopBusy: (id: string) => boolean;
  loops: LoopStore;
  notices: NoticePort;
  now: () => number;
  openRoundJob: (loop: LoopRecord) => JobRecord | null;
  purgeLoopEverywhere: (id: string) => void;
  redeliver: (command: CommandInput) => Promise<CommandOutcome>;
  requestRestart: (command: CommandInput) => CommandOutcome;
  restartJob: (command: CommandInput) => Promise<CommandOutcome>;
  restartRepo: RestartRepoOps;
  runLoopRound: (loop: LoopRecord, opts?: { trigger?: string }) => Promise<JobRecord>;
  scheduleJob: (command: CommandInput) => Promise<CommandOutcome>;
  commandFiles: CommandFilePort;
  conversations: ConversationRepositoryPort;
  noticeTargets: NoticeTargetRepositoryPort;
  prompts: PromptRepositoryPort;
  souls: SoulRepositoryPort;
}

function createCommandsImpl(deps: CommandHandlerDeps) {
  const {
    adapter,
    cancelJob,
    cancelRestart,
    cancelScheduled,
    loopBusy,
    openRoundJob,
    purgeLoopEverywhere,
    redeliver,
    requestRestart,
    restartJob,
    runLoopRound,
    scheduleJob,
  } = deps;
  const {
    commandFiles,
    conversations,
    noticeTargets,
    prompts: promptRepo,
    souls,
    config,
    notices,
    log,
    appendLog,
    now,
    exitProcess,
    commandDir,
    isoNow,
    jobs,
    loops: loopsRepo,
    convs,
    restartRepo,
  } = deps;

  type Handler = (
    command: CommandInput,
    writtenAt?: number,
  ) => CommandOutcome | Promise<CommandOutcome>;
  type MissingCommandOp = Exclude<Command["op"], CommandExactOp | `${CommandPrefix}${string}`>;
  const _commandUnionExhaustive: MissingCommandOp extends never ? true : never = true;
  void _commandUnionExhaustive;

  const exactHandlers: Record<CommandExactOp, Handler> = {
    emit: async (command, writtenAt) => {
      const thread = String(command.thread ?? "").trim() || null;
      // the target is resolved here exactly once: group name, channel id, thread ownership, default group — using the db's facts,
      // not the snapshot in the caller's hand. An old CLI put the resolved result in group; this still catches it.
      const target = noticeTargets.resolveNoticeTarget(config, {
        channel: command.channel || command.group || "",
        thread,
        state: { convs: convs.channelMap() },
      });
      if (target.refused) return { ok: false, refused: target.refused };
      await notices.emit({
        head: String(command.head ?? ""),
        text: String(command.text ?? ""),
        prompt: String(command.prompt ?? ""),
        channel: target.channel ?? null,
        group: target.group ?? "",
        thread,
        at: writtenAt,
      });
      return { ok: true };
    },
    schedule: async (command) => {
      const outcome = await scheduleJob(command);
      appendLog({ event: "command-schedule", ...outcome, key: String(command.key ?? "") });
      return outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
    },
    "loop-list": () => ({
      ok: true,
      loops: Object.fromEntries(loopsRepo.list().map((loop) => [loop.id, loop])),
    }),
    "list-jobs": (command) => {
      const scheduledOnly = command.scheduledOnly === true;
      const rows = jobs
        .list()
        .filter((job) =>
          scheduledOnly
            ? job.status === "scheduled"
            : job.status === "scheduled" || job.status === "running",
        )
        .filter((job) => !command.key || job.key === command.key)
        .sort((a, b) => String(a.dueAt ?? "").localeCompare(String(b.dueAt ?? "")))
        .map(
          (job) =>
            `${job.status}\t${job.id}\t${job.key}\t${job.inbound?.name ?? "-"}\t${job.dueAt ?? "-"}\t${
              job.inbound?.promptFile ??
              String(job.inbound?.text ?? "")
                .split("\n")[0]
                .slice(0, 60)
            }`,
        );
      return { ok: true, rows };
    },
    "cancel-schedule": (command) => {
      const outcome = cancelScheduled(command);
      appendLog({ event: "command-cancel-schedule", ...outcome, name: String(command.name ?? "") });
      return outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
    },
    "cancel-job": async (command) => {
      const outcome = await cancelJob(command);
      appendLog({ event: "command-cancel-job", ...outcome, job: String(command.job ?? "") });
      return outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
    },
    "restart-job": async (command) => {
      const outcome = await restartJob(command);
      appendLog({ event: "command-restart-job", ...outcome, job: String(command.job ?? "") });
      return outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
    },
    restart: (command) => {
      const outcome = requestRestart(command);
      return { ok: true, ...outcome };
    },
    "restart-cancel": (command) => {
      const outcome = cancelRestart(command);
      return outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
    },
    "restart-status": () => ({ ok: true, restart: restartRepo.get() }),
    stop: () => ({ ok: true }),
    redeliver: async (command) => {
      const outcome = await redeliver(command);
      appendLog({ event: "command-redeliver", ...outcome });
      return outcome.rejected ? { ok: false, refused: outcome.rejected } : { ok: true, ...outcome };
    },
  };

  const prefixHandlers: Record<CommandPrefix, Handler> = {
    "soul-": (command) => {
      const outcome = applySoulCommand(command);
      return outcome?.refused ? { ok: false, refused: outcome.refused } : { ok: true, ...outcome };
    },
    "conversation-": (command) => {
      const outcome = applyConversationCommand(command);
      return outcome?.refused ? { ok: false, refused: outcome.refused } : { ok: true, ...outcome };
    },
    "loop-": async (command) => {
      const outcome = await applyLoopCommand(command);
      appendLog({ event: command.op, ...outcome });
      return outcome?.refused ? { ok: false, refused: outcome.refused } : { ok: true, ...outcome };
    },
  };

  async function drainCommands() {
    let names = [];
    try {
      names = commandFiles.listCommandFiles(commandDir);
    } catch {
      return 0;
    }
    let handled = 0;
    for (const name of names) {
      const file = commandFiles.commandFilePath(commandDir, name);
      let command = null;
      try {
        command = commandFiles.readCommandJson(file);
      } catch {}
      try {
        commandFiles.removeCommandFile(file);
      } catch {}
      if (!command) continue;
      const writtenAt = Date.parse(command.at ?? "");
      if (!Number.isFinite(writtenAt) || now() - writtenAt > COMMAND_TTL_MS) continue;
      let result: CommandOutcome;
      try {
        const op = String(command.op ?? "");
        if (Object.prototype.hasOwnProperty.call(exactHandlers, op)) {
          result = await exactHandlers[op as CommandExactOp](command, writtenAt);
        } else {
          const prefix = `${op.split("-")[0]}-` as CommandPrefix;
          if (Object.prototype.hasOwnProperty.call(prefixHandlers, prefix)) {
            result = await prefixHandlers[prefix](command);
          } else {
            log("warn", "command-unknown", op, "ignored");
            result = { ok: false, refused: "unknown-command" };
          }
        }
        handled += 1;
      } catch (error) {
        log("error", "command", errorMessage(error));
        result = { ok: false, refused: "failed" };
      }
      try {
        // The CLI reads this file after the result lands: flush before publishing it.
        commandFiles.writeCommandResult(file, result);
      } catch (error) {
        log("warn", "command-result", errorMessage(error));
      }
      if (command.op === "stop") {
        // `down` without a supervisor: the receipt is on disk and the state is
        // flushed, so the daemon leaves through the front door. Exit 0 — no
        // supervisor pulls a plain exit up, and nothing should.
        exitProcess(0);
      }
    }
    return handled;
  }

  /**
   * Who is calling: in a round, look at this round's job author_type; in the terminal, only trust command.terminal (the CLI has
   * verified stdin is a TTY). No db, no session, or no running round in the session — none of these is a
   * legitimate write.
   */
  function soulCaller(command: CommandInput) {
    const conversationId = Number(command.conversationId);
    if (Number.isFinite(conversationId) && conversationId > 0) {
      const row = conversations.conversationById(conversationId);
      if (!row) return { refused: "not-in-turn" };
      const job = conversations.latestJobSender(conversationId);
      if (!job) return { refused: "not-in-turn" };
      return {
        conversationId,
        human: String(job.author_type ?? "") === "human",
        botId: job.bot_id ?? row.bot_id,
      };
    }
    if (command.terminal === true) return { conversationId: null, human: true, botId: "terminal" };
    return { refused: "human-only" };
  }

  /**
   * soul's six actions. Write operations re-verify the human on the daemon side: the CLI's latch only proves "it is the terminal" or
   * "it carries some round's id", not that the round was human-triggered.
   */
  function applySoulCommand(command: CommandInput) {
    const op = String(command.op ?? "");
    const caller = soulCaller(command);
    if (caller.refused) return { op, refused: caller.refused };
    if (op === "soul-set") {
      if (!caller.human) return { op, refused: "human-only" };
      const name = String(command.name ?? "");
      const refused = validateSoulName(name) ?? validateSoulContent(command.content);
      if (refused) return { op, refused };
      const soul = souls.upsertSoul({
        name,
        content: String(command.content ?? ""),
        createdBy: caller.botId,
        at: now(),
      });
      const reload = soul.created || !soul.changed ? [] : souls.markSoulChanged(soul.id);
      appendLog({ event: "soul-set", name, created: soul.created, changed: soul.changed, reload });
      return { op, name, created: soul.created, reload };
    }
    if (op === "soul-list") {
      const activeId =
        caller.conversationId == null ? null : souls.conversationSoulId(caller.conversationId);
      const rows = souls.listSouls().map((row) => ({
        name: row.name,
        bytes: Buffer.byteLength(row.content),
        edited: isoAt(row.updated_at),
        active: activeId != null && row.id === activeId,
      }));
      return { op, rows };
    }
    if (op === "soul-show") {
      const row = souls.soulByName(command.name);
      if (!row) return { op, refused: "not-found" };
      return { op, name: row.name, content: row.content };
    }
    if (op === "soul-delete") {
      if (!caller.human) return { op, refused: "human-only" };
      const row = souls.soulByName(command.name);
      if (!row) return { op, refused: "not-found" };
      const inUse = souls.conversationsUsingSoul(row.id);
      if (inUse.length)
        return { op, refused: "soul-in-use", conversations: inUse.map((item) => item.id) };
      souls.deleteSoul(row.id);
      appendLog({ event: "soul-delete", name: row.name });
      return { op, name: row.name };
    }
    if (op === "soul-load") {
      if (caller.conversationId == null) return { op, refused: "not-in-turn" };
      const row = souls.soulByName(command.name);
      if (!row) return { op, refused: "not-found" };
      const current = souls.conversationSoulId(caller.conversationId);
      if (current === row.id) return { op, name: row.name, content: row.content, reset: false };
      souls.setConversationSoul(caller.conversationId, row.id);
      appendLog({
        event: "soul-load",
        name: row.name,
        conversation: caller.conversationId,
        reset: true,
      });
      return { op, name: row.name, content: row.content, reset: true };
    }
    if (op === "soul-unload") {
      if (caller.conversationId == null) return { op, refused: "not-in-turn" };
      if (souls.conversationSoulId(caller.conversationId) == null)
        return { op, refused: "no-soul" };
      souls.setConversationSoul(caller.conversationId, null);
      appendLog({ event: "soul-unload", conversation: caller.conversationId, reset: true });
      return { op, reset: true };
    }
    return { op, refused: "unknown-command" };
  }

  /**
   * `conversation reload` and `conversation status`. They act on exactly one session: the caller comes in with
   * its own round's conversation id, and the kernel does not guess another for it. No session means not-in-turn.
   *
   * reload only sets the mark; it does not close the worker or cancel the running round: it takes effect at the start of the next ordinary
   * message (prepareTurn). scheduled / loop rounds do not consume it; the mark stays on the session waiting for that ordinary message.
   * The identity (`soul_id`) does not move: a reload clears the context, not the person.
   */
  function applyConversationCommand(command: CommandInput) {
    const op = String(command.op ?? "");
    const caller = soulCaller(command);
    if (caller.refused) return { op, refused: caller.refused };
    const row = conversations.conversationById(caller.conversationId);
    if (!row) return { op, refused: "not-in-turn" };
    const conversationId = row.id;
    if (op === "conversation-status") {
      const soul = souls.soulForConversation(conversationId);
      return {
        op,
        conversation: conversationId,
        agent_session_id: row.agent_session_id ?? null,
        reset_pending: Number(row.reset_pending ?? 0) === 1,
        soul: soul?.name ?? null,
      };
    }
    if (op === "conversation-reload") {
      if (!caller.human) return { op, refused: "human-only" };
      // hand the dropped session id back with the receipt: if it is null, this shot hit a cold session.
      const session = row.agent_session_id ?? null;
      souls.requestConversationReset(conversationId);
      appendLog({ event: "conversation-reload", conversation: conversationId, session });
      return { op, conversation: conversationId, session, takesEffect: "next-message" };
    }
    return { op, refused: "unknown-command" };
  }

  async function applyLoopCommand(command: CommandInput) {
    const op = String(command.op ?? "");
    const loops = Object.fromEntries(loopsRepo.list().map((loop) => [loop.id, loop]));
    /** The bots this slack daemon actually configured. No table (unit tests) means nothing to check. */
    const botTable = (() => {
      const table = adapter.bots;
      return table && typeof table === "object" && Object.keys(table).length ? table : null;
    })();
    const botProblem = (botId: unknown): string | null =>
      validateBotId(botId) ??
      (botTable && !botTable[String(botId ?? "").trim()] ? "unknown-bot" : null);
    if (op === "loop-create") {
      const id = String(command.id ?? "");
      if (!isLoopId(id)) return { op, refused: "bad-loop-id" };
      const refused =
        validateSchedule({ cron: command.cron }) ??
        validateLoopTitle(command.title) ??
        promptRepo.validateLoopPrompt({ id, configDir: config.configDir });
      if (refused) return { op, refused };
      if (loops[id]) return { op, refused: "duplicate", id };
      if (activeLoopCount(loops) >= 20) return { op, refused: "too-many-loops" };
      const botId = String(command.botId ?? "").trim();
      const botRefused = botProblem(botId);
      if (botRefused) return { op, refused: botRefused };
      const created = createLoop({
        promptFile: promptRepo.canonicalPromptPath(config.configDir, id),
        id,
        configDir: config.configDir,
        cron: command.cron ?? null,
        title: command.title ?? null,
        botId,
        createdBy: command.createdBy ?? null,
        nowIso: isoNow(),
      });
      loopsRepo.add(created);
      return { op, id };
    }
    if (op === "loop-run") {
      const loop = loops[String(command.id ?? "")];
      if (!loop) return { op, refused: "not-found" };
      if (loop.state === "deleted") return { op, refused: "deleted" };
      if (openRoundJob(loop)) return { op, refused: "busy" };
      const job = await runLoopRound(loop, { trigger: "manual" });
      return { op, id: loop.id, job: job.id };
    }
    const loop = loops[String(command.id ?? "")];
    if (!loop) return { op, refused: "not-found" };
    if (op === "loop-delete") {
      if (loopBusy(loop.id)) return { op, refused: "busy" };
      purgeLoopEverywhere(loop.id);
      return { op, id: loop.id, deleted: true };
    }
    if (op === "loop-state") {
      const next = String(command.state ?? "");
      if (!["armed", "paused"].includes(next)) return { op, refused: "bad-state" };
      loop.state = next as LoopState;
      if (next === "armed") loop.failStreak = 0;
      loopsRepo.save(loop);
      return { op, id: loop.id, state: loop.state };
    }
    if (op === "loop-update") {
      if (command.cron !== undefined) {
        const refused = validateSchedule({ cron: command.cron });
        if (refused) return { op, refused };
        loop.cron = String(command.cron ?? "");
        loop.lastSkipAt = null;
      }
      if (command.title !== undefined) {
        const refused = validateLoopTitle(command.title);
        if (refused) return { op, refused };
        loop.title = normalizeLoopTitle(command.title);
      }
      if (command.botId !== undefined) {
        const botId = String(command.botId ?? "").trim();
        const botRefused = botProblem(botId);
        if (botRefused) return { op, refused: botRefused };
        // A round already in flight keeps the bot it was accepted with; this lands on the next one.
        const from = loopBotId(loop);
        if (from !== botId) {
          loop.botId = botId;
          loop.failStreak = 0;
          appendLog({ event: "loop-bot", loop: loop.id, from, to: botId });
        }
      }
      loopsRepo.save(loop);
      return { op, id: loop.id };
    }
    return { op, refused: "unknown-op" };
  }

  return {
    drainCommands,
    soulCaller,
    applySoulCommand,
    applyConversationCommand,
    applyLoopCommand,
  };
}

export class CommandService {
  private readonly impl: ReturnType<typeof createCommandsImpl>;
  constructor(deps: CommandHandlerDeps) {
    this.impl = createCommandsImpl(deps);
  }
  drainCommands = (...args: Parameters<ReturnType<typeof createCommandsImpl>["drainCommands"]>) =>
    this.impl.drainCommands(...args);
  soulCaller = (...args: Parameters<ReturnType<typeof createCommandsImpl>["soulCaller"]>) =>
    this.impl.soulCaller(...args);
  applySoulCommand = (
    ...args: Parameters<ReturnType<typeof createCommandsImpl>["applySoulCommand"]>
  ) => this.impl.applySoulCommand(...args);
  applyConversationCommand = (
    ...args: Parameters<ReturnType<typeof createCommandsImpl>["applyConversationCommand"]>
  ) => this.impl.applyConversationCommand(...args);
  applyLoopCommand = (
    ...args: Parameters<ReturnType<typeof createCommandsImpl>["applyLoopCommand"]>
  ) => this.impl.applyLoopCommand(...args);
}
