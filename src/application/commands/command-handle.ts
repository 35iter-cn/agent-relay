import { parseAt } from "../../domain/shared/time.ts";
import { utf8Bytes } from "../../domain/shared/bytes.ts";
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
import { log } from "../shared/log.ts";
import type { RelayConfig } from "../contracts/config.ts";
import { Loop } from "../../domain/loops/entity.ts";
import { Soul } from "../../domain/souls/entity.ts";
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
export interface CommandHandlerDepsClock {
  now: () => number;
  isoNow: () => string;
}

export interface CommandHandlerDepsStores {
  jobs: JobStore;
  convs: ConversationStore;
  loops: LoopStore;
  restartRepo: RestartRepoOps;
  commandFiles: CommandFilePort;
  conversations: ConversationRepositoryPort;
  noticeTargets: NoticeTargetRepositoryPort;
  prompts: PromptRepositoryPort;
  souls: SoulRepositoryPort;
}

export interface CommandHandlerDepsOps {
  cancelJob: (command: CommandInput) => Promise<CommandOutcome>;
  cancelRestart: (command: CommandInput) => CommandOutcome;
  cancelScheduled: (command: CommandInput) => CommandOutcome;
  loopBusy: (id: string) => boolean;
  openRoundJob: (loop: LoopRecord) => JobRecord | null;
  purgeLoopEverywhere: (id: string) => void;
  redeliver: (command: CommandInput) => Promise<CommandOutcome>;
  requestRestart: (command: CommandInput) => CommandOutcome;
  restartJob: (command: CommandInput) => Promise<CommandOutcome>;
  runLoopRound: (loop: LoopRecord, opts?: { trigger?: string }) => Promise<JobRecord>;
  scheduleJob: (command: CommandInput) => Promise<CommandOutcome>;
  exitProcess: (code: number) => void;
}

export interface CommandHandlerDepsPlatform {
  adapter: PlatformAdapter;
  appendLog: (record: Record<string, unknown>) => void;
  config: RelayConfig;
  notices: NoticePort;
  commandDir: string;
}

export interface CommandHandlerDeps {
  clock: CommandHandlerDepsClock;
  stores: CommandHandlerDepsStores;
  ops: CommandHandlerDepsOps;
  platform: CommandHandlerDepsPlatform;
}

type Handler = (
  command: CommandInput,
  writtenAt?: number,
) => CommandOutcome | Promise<CommandOutcome>;

type MissingCommandOp = Exclude<Command["op"], CommandExactOp | `${CommandPrefix}${string}`>;

export class CommandService {
  private adapter;
  private cancelJob;
  private cancelRestart;
  private cancelScheduled;
  private loopBusy;
  private openRoundJob;
  private purgeLoopEverywhere;
  private redeliver;
  private requestRestart;
  private restartJob;
  private runLoopRound;
  private scheduleJob;
  private commandFiles;
  private conversations;
  private noticeTargets;
  private promptRepo;
  private souls;
  private config;
  private notices;
  private appendLog;
  private now;
  private exitProcess;
  private commandDir;
  private isoNow;
  private jobs;
  private loopsRepo;
  private convs;
  private restartRepo;
  private _commandUnionExhaustive: MissingCommandOp extends never ? true : never;
  private exactHandlers: Record<CommandExactOp, Handler>;
  private prefixHandlers: Record<CommandPrefix, Handler>;
  constructor(private readonly deps: CommandHandlerDeps) {
    this.adapter = this.deps.platform.adapter;
    this.cancelJob = this.deps.ops.cancelJob;
    this.cancelRestart = this.deps.ops.cancelRestart;
    this.cancelScheduled = this.deps.ops.cancelScheduled;
    this.loopBusy = this.deps.ops.loopBusy;
    this.openRoundJob = this.deps.ops.openRoundJob;
    this.purgeLoopEverywhere = this.deps.ops.purgeLoopEverywhere;
    this.redeliver = this.deps.ops.redeliver;
    this.requestRestart = this.deps.ops.requestRestart;
    this.restartJob = this.deps.ops.restartJob;
    this.runLoopRound = this.deps.ops.runLoopRound;
    this.scheduleJob = this.deps.ops.scheduleJob;
    this.commandFiles = this.deps.stores.commandFiles;
    this.conversations = this.deps.stores.conversations;
    this.noticeTargets = this.deps.stores.noticeTargets;
    this.promptRepo = this.deps.stores.prompts;
    this.souls = this.deps.stores.souls;
    this.config = this.deps.platform.config;
    this.notices = this.deps.platform.notices;
    this.appendLog = this.deps.platform.appendLog;
    this.now = this.deps.clock.now;
    this.exitProcess = this.deps.ops.exitProcess;
    this.commandDir = this.deps.platform.commandDir;
    this.isoNow = this.deps.clock.isoNow;
    this.jobs = this.deps.stores.jobs;
    this.loopsRepo = this.deps.stores.loops;
    this.convs = this.deps.stores.convs;
    this.restartRepo = this.deps.stores.restartRepo;
    this._commandUnionExhaustive = true;
    void this._commandUnionExhaustive;
    this.exactHandlers = {
      emit: async (command, writtenAt) => {
        const thread = String(command.thread ?? "").trim() || null;
        // the target is resolved here exactly once: group name, channel id, thread ownership, default group — using the db's facts,
        // not the snapshot in the caller's hand. An old CLI put the resolved result in group; this still catches it.
        const target = this.noticeTargets.resolveNoticeTarget(this.config, {
          channel: command.channel || command.group || "",
          thread,
          state: { convs: this.convs.channelMap() },
        });
        if (target.refused) return { ok: false, refused: target.refused };
        await this.notices.emit({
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
        const outcome = await this.scheduleJob(command);
        this.appendLog({
          event: "command-schedule",
          ...outcome,
          key: String(command.key ?? ""),
          source: command.identitySource ?? null,
        });
        return outcome.rejected
          ? { ok: false, refused: outcome.rejected }
          : { ok: true, ...outcome };
      },
      "loop-list": () => ({
        ok: true,
        loops: Object.fromEntries(this.loopsRepo.list().map((loop) => [loop.id, loop])),
      }),
      "list-jobs": (command) => {
        const scheduledOnly = command.scheduledOnly === true;
        const rows = this.jobs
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
        const outcome = this.cancelScheduled(command);
        this.appendLog({
          event: "command-cancel-schedule",
          ...outcome,
          name: String(command.name ?? ""),
        });
        return outcome.rejected
          ? { ok: false, refused: outcome.rejected }
          : { ok: true, ...outcome };
      },
      "cancel-job": async (command) => {
        const outcome = await this.cancelJob(command);
        this.appendLog({ event: "command-cancel-job", ...outcome, job: String(command.job ?? "") });
        return outcome.rejected
          ? { ok: false, refused: outcome.rejected }
          : { ok: true, ...outcome };
      },
      "restart-job": async (command) => {
        const outcome = await this.restartJob(command);
        this.appendLog({
          event: "command-restart-job",
          ...outcome,
          job: String(command.job ?? ""),
        });
        return outcome.rejected
          ? { ok: false, refused: outcome.rejected }
          : { ok: true, ...outcome };
      },
      restart: (command) => {
        const outcome = this.requestRestart(command);
        return { ok: true, ...outcome };
      },
      "restart-cancel": (command) => {
        const outcome = this.cancelRestart(command);
        return outcome.rejected
          ? { ok: false, refused: outcome.rejected }
          : { ok: true, ...outcome };
      },
      "restart-status": () => ({ ok: true, restart: this.restartRepo.get() }),
      stop: () => ({ ok: true }),
      redeliver: async (command) => {
        const outcome = await this.redeliver(command);
        this.appendLog({ event: "command-redeliver", ...outcome });
        return outcome.rejected
          ? { ok: false, refused: outcome.rejected }
          : { ok: true, ...outcome };
      },
    };
    this.prefixHandlers = {
      "soul-": (command) => {
        const outcome = this.applySoulCommand(command);
        return outcome?.refused
          ? { ok: false, refused: outcome.refused }
          : { ok: true, ...outcome };
      },
      "conversation-": (command) => {
        const outcome = this.applyConversationCommand(command);
        return outcome?.refused
          ? { ok: false, refused: outcome.refused }
          : { ok: true, ...outcome };
      },
      "loop-": async (command) => {
        const outcome = await this.applyLoopCommand(command);
        this.appendLog({ event: command.op, ...outcome });
        return outcome?.refused
          ? { ok: false, refused: outcome.refused }
          : { ok: true, ...outcome };
      },
    };
  }
  drainCommands = async () => {
    let names = [];
    try {
      names = this.commandFiles.listCommandFiles(this.commandDir);
    } catch {
      return 0;
    }
    let handled = 0;
    for (const name of names) {
      const file = this.commandFiles.commandFilePath(this.commandDir, name);
      let command = null;
      try {
        command = this.commandFiles.readCommandJson(file);
      } catch {}
      try {
        this.commandFiles.removeCommandFile(file);
      } catch {}
      if (!command) continue;
      const writtenAt = parseAt(command.at);
      if (writtenAt == null || this.now() - writtenAt > COMMAND_TTL_MS) continue;
      let result: CommandOutcome;
      try {
        const op = String(command.op ?? "");
        if (Object.prototype.hasOwnProperty.call(this.exactHandlers, op)) {
          result = await this.exactHandlers[op as CommandExactOp](command, writtenAt);
        } else {
          const prefix = `${op.split("-")[0]}-` as CommandPrefix;
          if (Object.prototype.hasOwnProperty.call(this.prefixHandlers, prefix)) {
            result = await this.prefixHandlers[prefix](command);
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
        this.commandFiles.writeCommandResult(file, result);
      } catch (error) {
        log("warn", "command-result", errorMessage(error));
      }
      if (command.op === "stop") {
        // `down` without a supervisor: the receipt is on disk and the state is
        // flushed, so the daemon leaves through the front door. Exit 0 — no
        // supervisor pulls a plain exit up, and nothing should.
        this.exitProcess(0);
      }
    }
    return handled;
  };
  /**
   * Who is calling: in a round, look at this round's job author_type; in the terminal, only trust command.terminal (the CLI has
   * verified stdin is a TTY). No db, no session, or no running round in the session — none of these is a
   * legitimate write.
   */
  soulCaller = (command: CommandInput) => {
    const conversationId = Number(command.conversationId);
    if (Number.isFinite(conversationId) && conversationId > 0) {
      const row = this.conversations.conversationById(conversationId);
      if (!row) return { refused: "not-in-turn" };
      const job = this.conversations.latestJobSender(conversationId);
      if (!job) return { refused: "not-in-turn" };
      return {
        conversationId,
        human: String(job.author_type ?? "") === "human",
        botId: job.bot_id ?? row.bot_id,
      };
    }
    if (command.terminal === true) return { conversationId: null, human: true, botId: "terminal" };
    return { refused: "human-only" };
  };
  /**
   * soul's six actions. Write operations re-verify the human on the daemon side: the CLI's latch only proves "it is the terminal" or
   * "it carries some round's id", not that the round was human-triggered.
   */
  applySoulCommand = (command: CommandInput) => {
    const op = String(command.op ?? "");
    const caller = this.soulCaller(command);
    if (caller.refused) return { op, refused: caller.refused };
    if (op === "soul-set") {
      if (!caller.human) return { op, refused: "human-only" };
      const name = String(command.name ?? "");
      const refused = new Soul({ name, content: String(command.content ?? "") }).validate();
      if (refused) return { op, refused };
      const soul = this.souls.upsertSoul({
        name,
        content: String(command.content ?? ""),
        createdBy: caller.botId,
        at: this.now(),
      });
      const reload = soul.created || !soul.changed ? [] : this.souls.markSoulChanged(soul.id);
      this.appendLog({
        event: "soul-set",
        name,
        created: soul.created,
        changed: soul.changed,
        reload,
      });
      return { op, name, created: soul.created, reload };
    }
    if (op === "soul-list") {
      const activeId =
        caller.conversationId == null ? null : this.souls.conversationSoulId(caller.conversationId);
      const rows = this.souls.listSouls().map((row) => ({
        name: row.name,
        bytes: utf8Bytes(row.content),
        edited: isoAt(row.updated_at),
        active: activeId != null && row.id === activeId,
      }));
      return { op, rows };
    }
    if (op === "soul-show") {
      const row = this.souls.soulByName(String(command.name ?? ""));
      if (!row) return { op, refused: "not-found" };
      return { op, name: row.name, content: row.content };
    }
    if (op === "soul-delete") {
      if (!caller.human) return { op, refused: "human-only" };
      const row = this.souls.soulByName(String(command.name ?? ""));
      if (!row) return { op, refused: "not-found" };
      const inUse = this.souls.conversationsUsingSoul(row.id);
      if (inUse.length)
        return { op, refused: "soul-in-use", conversations: inUse.map((item) => item.id) };
      this.souls.deleteSoul(row.id);
      this.appendLog({ event: "soul-delete", name: row.name });
      return { op, name: row.name };
    }
    if (op === "soul-load") {
      if (caller.conversationId == null) return { op, refused: "not-in-turn" };
      const row = this.souls.soulByName(String(command.name ?? ""));
      if (!row) return { op, refused: "not-found" };
      const current = this.souls.conversationSoulId(caller.conversationId);
      if (current === row.id) return { op, name: row.name, content: row.content, reset: false };
      this.souls.setConversationSoul(caller.conversationId, row.id);
      this.appendLog({
        event: "soul-load",
        name: row.name,
        conversation: caller.conversationId,
        reset: true,
      });
      return { op, name: row.name, content: row.content, reset: true };
    }
    if (op === "soul-unload") {
      if (caller.conversationId == null) return { op, refused: "not-in-turn" };
      if (this.souls.conversationSoulId(caller.conversationId) == null)
        return { op, refused: "no-soul" };
      this.souls.setConversationSoul(caller.conversationId, null);
      this.appendLog({ event: "soul-unload", conversation: caller.conversationId, reset: true });
      return { op, reset: true };
    }
    return { op, refused: "unknown-command" };
  };
  /**
   * `conversation reload` and `conversation status`. They act on exactly one session: the caller comes in with
   * its own round's conversation id, and the kernel does not guess another for it. No session means not-in-turn.
   *
   * reload only sets the mark; it does not close the worker or cancel the running round: it takes effect at the start of the next ordinary
   * message (prepareTurn). scheduled / loop rounds do not consume it; the mark stays on the session waiting for that ordinary message.
   * The identity (`soul_id`) does not move: a reload clears the context, not the person.
   */
  applyConversationCommand = (command: CommandInput) => {
    const op = String(command.op ?? "");
    const caller = this.soulCaller(command);
    if (caller.refused) return { op, refused: caller.refused };
    if (caller.conversationId == null) return { op, refused: "not-in-turn" };
    const row = this.conversations.conversationById(caller.conversationId);
    if (!row) return { op, refused: "not-in-turn" };
    const conversationId = row.id;
    if (op === "conversation-status") {
      const soul = this.souls.soulForConversation(conversationId);
      return {
        op,
        conversation: conversationId,
        agent_session_id: this.conversations.agentSessionIdFor(conversationId),
        reset_pending: Number(row.reset_pending ?? 0) === 1,
        soul: soul?.name ?? null,
      };
    }
    if (op === "conversation-reload") {
      if (!caller.human) return { op, refused: "human-only" };
      // hand the dropped session id back with the receipt: if it is null, this shot hit a cold session.
      const session = this.conversations.agentSessionIdFor(conversationId);
      this.souls.requestConversationReset(conversationId);
      this.appendLog({ event: "conversation-reload", conversation: conversationId, session });
      return { op, conversation: conversationId, session, takesEffect: "next-message" };
    }
    return { op, refused: "unknown-command" };
  };
  applyLoopCommand = async (command: CommandInput) => {
    const op = String(command.op ?? "");
    const loops = Object.fromEntries(this.loopsRepo.list().map((loop) => [loop.id, loop]));
    /** The bots this slack daemon actually configured. No table (unit tests) means nothing to check. */
    const botTable = (() => {
      const table = this.adapter.bots;
      return table && typeof table === "object" && Object.keys(table).length ? table : null;
    })();
    const botProblem = (botId: unknown): string | null =>
      validateBotId(botId) ??
      (botTable && !botTable[String(botId ?? "").trim()] ? "unknown-bot" : null);
    if (op === "loop-create") {
      const id = String(command.id ?? "");
      if (!isLoopId(id)) return { op, refused: "bad-loop-id" };
      const refused =
        validateSchedule({ cron: command.cron, nowMs: this.now() }) ??
        validateLoopTitle(command.title) ??
        this.promptRepo.validateLoopPrompt({ id, configDir: this.config.configDir });
      if (refused) return { op, refused };
      if (loops[id]) return { op, refused: "duplicate", id };
      if (activeLoopCount(loops) >= 20) return { op, refused: "too-many-loops" };
      const botId = String(command.botId ?? "").trim();
      const botRefused = botProblem(botId);
      if (botRefused) return { op, refused: botRefused };
      const created = createLoop({
        promptFile: this.promptRepo.canonicalPromptPath(this.config.configDir, id),
        id,
        configDir: this.config.configDir,
        cron: command.cron ?? null,
        title: command.title ?? null,
        botId,
        createdBy: command.createdBy ?? null,
        nowIso: this.isoNow(),
      });
      this.loopsRepo.add(created);
      return { op, id };
    }
    if (op === "loop-run") {
      const loop = loops[String(command.id ?? "")];
      if (!loop) return { op, refused: "not-found" };
      if (loop.state === "deleted") return { op, refused: "deleted" };
      if (this.openRoundJob(loop)) return { op, refused: "busy" };
      const job = await this.runLoopRound(loop, { trigger: "manual" });
      return { op, id: loop.id, job: job.id };
    }
    const loop = loops[String(command.id ?? "")];
    if (!loop) return { op, refused: "not-found" };
    if (op === "loop-delete") {
      if (this.loopBusy(loop.id)) return { op, refused: "busy" };
      this.purgeLoopEverywhere(loop.id);
      return { op, id: loop.id, deleted: true };
    }
    if (op === "loop-state") {
      const next = String(command.state ?? "");
      if (!["armed", "paused"].includes(next)) return { op, refused: "bad-state" };
      new Loop(loop).setState(next as LoopState);
      this.loopsRepo.save(loop);
      return { op, id: loop.id, state: loop.state };
    }
    if (op === "loop-update") {
      if (command.cron !== undefined) {
        const refused = validateSchedule({ cron: command.cron, nowMs: this.now() });
        if (refused) return { op, refused };
        new Loop(loop).setCron(String(command.cron ?? ""));
      }
      if (command.title !== undefined) {
        const refused = validateLoopTitle(command.title);
        if (refused) return { op, refused };
        new Loop(loop).setTitle(normalizeLoopTitle(command.title));
      }
      if (command.botId !== undefined) {
        const botId = String(command.botId ?? "").trim();
        const botRefused = botProblem(botId);
        if (botRefused) return { op, refused: botRefused };
        // A round already in flight keeps the bot it was accepted with; this lands on the next one.
        const from = loopBotId(loop);
        if (from !== botId) {
          new Loop(loop).setBot(botId);
          this.appendLog({ event: "loop-bot", loop: loop.id, from, to: botId });
        }
      }
      this.loopsRepo.save(loop);
      return { op, id: loop.id };
    }
    return { op, refused: "unknown-op" };
  };
}
