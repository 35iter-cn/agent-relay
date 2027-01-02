import { Command } from "commander";
import { spawn as spawnProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createConfig } from "../infra/config/config.ts";
import { openConfiguredDb } from "../infra/sqlite/db.ts";
import type { RelayConfig } from "../infra/config/types.ts";
import { parseDurationMs } from "../shared/duration.ts";
import { ioOf, refuse, type CliIo } from "./io.ts";
import { resolveCliIdentity } from "./identity.ts";
import { sendCommand as sendFile } from "./send.ts";
import type { CommandInput, CommandResult } from "../relay/adapters/commands/model.ts";
import { serviceFor } from "../relay/adapters/runtime/service/index.ts";
import {
  isLockHolderAlive,
  readLock,
  waitForLock,
  waitLockGone,
} from "../relay/adapters/runtime/instance-lock.ts";
import { selfCommand } from "../shared/self.ts";
import { canonicalPromptPath, validatePromptFile } from "../infra/prompts/files.ts";
import { fetchThreadReplies } from "../relay/adapters/slack/thread-reader.ts";
import { mergeMessages, selectWindow } from "../relay/adapters/slack/model/thread.ts";
import { parseSlackTs } from "../shared/time.ts";
import type { SqliteDb } from "../infra/sqlite/types.ts";
import { errorCode } from "../shared/errors.ts";

const UP_WAIT_MS = 10_000;
const DOWN_WAIT_MS = 10_000;
const KILL_WAIT_MS = 5_000;

export interface CliDeps {
  config?: RelayConfig;
  startDaemon?: (config: RelayConfig, deps?: Record<string, unknown>) => Promise<unknown> | unknown;
  dbFor?: () => SqliteDb;
  io?: Partial<CliIo>;
  version?: string;
  env?: NodeJS.ProcessEnv;
}

function parseMsFlag(value: unknown): number | null {
  if (value === undefined) return null;
  const text = String(value).trim();
  if (/^\d+$/.test(text)) return Number(text);
  const ms = parseDurationMs(text);
  if (ms === null) return null;
  return ms;
}

function printRows(rows: unknown[]) {
  const io = ioOf();
  for (const row of rows) io.stdout.write(`${JSON.stringify(row)}\n`);
}

function resultExit(
  sent: { delivered: boolean; result: CommandResult | null },
  io: CliIo,
  word: (r: CommandResult | null) => string,
): boolean {
  const result = sent.result;
  const refused = result?.refused ?? (result && result.ok === false ? "failed" : null);
  if (refused) {
    refuse(String(refused), io);
    return false;
  }
  if (!sent.delivered) {
    io.stdout.write("pending\n");
    io.setExitCode(1);
    return false;
  }
  io.stdout.write(`${word(result)}\n`);
  io.setExitCode(0);
  return true;
}

export async function runMain(argv: string[], deps: CliDeps = {}): Promise<void> {
  const config = deps.config ?? createConfig();
  const io = ioOf(deps.io ?? {});
  const env = deps.env ?? process.env;
  let cliDb: SqliteDb | null = null;
  const dbFor = deps.dbFor ?? (() => (cliDb ??= openConfiguredDb(config)));
  const send = (command: CommandInput, waitMs?: number) => sendFile(config, command, { waitMs });

  const identity = () => resolveCliIdentity(dbFor(), env);

  const program = new Command("agent-relay")
    .helpCommand(true)
    .showHelpAfterError(true)
    .exitOverride()
    .configureOutput({
      writeOut: (text) => io.stdout.write(text),
      writeErr: (text) => io.stderr.write(text),
    });
  if (deps.version) program.version(deps.version);

  program
    .command("serve")
    .description("run the daemon in the foreground")
    .action(async () => {
      const { runDaemon } = await import("./daemon.ts");
      await (deps.startDaemon ?? runDaemon)(config, { io });
    });

  const service = serviceFor(config);

  program
    .command("up")
    .description("start the daemon")
    .action(async () => {
      const holder = readLock(config.configDir);
      if (holder && isLockHolderAlive(holder)) {
        io.stdout.write(`already running (pid ${holder.pid})\n`);
        io.setExitCode(0);
        return;
      }
      const status = await service.status();
      if (status.installed) {
        const started = await service.start();
        if (!started.ok) {
          io.stdout.write(`service start failed: ${started.error}\n`);
          io.setExitCode(1);
          return;
        }
      } else {
        const [exec, script] = selfCommand();
        const child = spawnProcess(exec, [script, "serve"], { detached: true, stdio: "ignore" });
        child?.unref?.();
      }
      const pid = await waitForLock(config.configDir, UP_WAIT_MS, {
        read: readLock,
        alive: isLockHolderAlive,
      });
      if (pid) {
        io.stdout.write(`started (pid ${pid})\n`);
        io.setExitCode(0);
      } else {
        io.stdout.write("did not start\n");
        io.setExitCode(1);
      }
    });

  program
    .command("down")
    .description("stop the daemon")
    .action(async () => {
      const holder = readLock(config.configDir);
      if (!holder || !isLockHolderAlive(holder)) {
        io.stdout.write("not running\n");
        io.setExitCode(0);
        return;
      }
      const status = await service.status();
      if (status.installed) {
        const stopped = await service.stop();
        if (!stopped.ok) {
          io.stdout.write(`service stop failed: ${stopped.error}\n`);
          io.setExitCode(1);
          return;
        }
      } else {
        await send({ op: "stop" }, 5_000).catch(() => ({
          delivered: false,
          result: null,
          file: "",
        }));
      }
      const gone = await waitLockGone(config.configDir, DOWN_WAIT_MS, {
        read: readLock,
        alive: isLockHolderAlive,
      });
      if (gone) {
        io.stdout.write(`stopped (pid ${holder.pid})\n`);
        io.setExitCode(0);
        return;
      }
      try {
        process.kill(holder.pid, "SIGTERM");
      } catch {}
      const goneKill = await waitLockGone(config.configDir, KILL_WAIT_MS, {
        read: readLock,
        alive: isLockHolderAlive,
      });
      io.stdout.write(
        goneKill ? `stopped (pid ${holder.pid})\n` : `still running (pid ${holder.pid})\n`,
      );
      io.setExitCode(goneKill ? 0 : 1);
    });

  program
    .command("status")
    .description("daemon and service status")
    .action(async () => {
      const holder = readLock(config.configDir);
      const running = Boolean(holder && isLockHolderAlive(holder));
      const status = await service.status();
      const serviceLine =
        status.kind === "none"
          ? "service: none installed"
          : `service: ${status.kind}, ${status.installed ? "installed" : "not installed"}${status.installed ? `, ${status.active ? "active" : "inactive"}` : ""}`;
      io.stdout.write(
        `${running ? `running (pid ${holder!.pid})` : "not running"}\n${serviceLine}\n`,
      );
      io.setExitCode(running ? 0 : 1);
    });

  const serviceCmd = program.command("service").description("daemon supervisor");
  serviceCmd
    .command("install")
    .option("--refresh", "refresh an existing unit")
    .action(async (opts: { refresh?: boolean }) => {
      const result =
        opts.refresh && service.refresh ? await service.refresh() : await service.install();
      if (!result.ok) {
        refuse(
          result.error === "drop-in"
            ? `drop-in-overrides-execstart ${result.path ?? ""}`
            : (result.error ?? "failed"),
          io,
        );
        return;
      }
      io.stdout.write(
        `installed (${service.kind})${result.startup ? `\nstartup: ${result.startup}` : ""}\n`,
      );
      io.setExitCode(0);
    });
  serviceCmd.command("uninstall").action(async () => {
    const result = await service.uninstall();
    if (!result.ok) return refuse(result.error ?? "failed", io);
    io.stdout.write(`uninstalled (${service.kind})\n`);
    io.setExitCode(0);
  });
  serviceCmd.command("status").action(async () => {
    const status = await service.status();
    io.stdout.write(
      `${status.kind} ${status.installed ? "installed" : "not installed"} ${status.active ? "active" : "inactive"}\n`,
    );
    io.setExitCode(0);
  });

  const restart = program.command("restart").description("request a graceful daemon restart");
  restart
    .option("--wait <duration>", "how long the request may wait")
    .option("--reason <text>", "why")
    .action(async (opts: { wait?: string; reason?: string }) => {
      const waitMs = opts.wait ? (parseMsFlag(opts.wait) ?? undefined) : undefined;
      if (opts.wait && waitMs === undefined) return refuse("bad-wait", io);
      const sent = await send({
        op: "restart",
        waitMs,
        reason: opts.reason ?? "",
        by: env.USER ?? "",
      });
      resultExit(
        sent,
        io,
        (r) => `restart ${String(r?.request ?? "?")} ${String(r?.status ?? "pending")}`,
      );
    });
  restart.command("cancel").action(async () => {
    const sent = await send({ op: "restart-cancel", by: env.USER ?? "" });
    resultExit(
      sent,
      io,
      (r) => `restart ${String(r?.request ?? "?")} ${String(r?.outcome ?? "cancelled")}`,
    );
  });
  restart.command("status").action(async () => {
    const sent = await send({ op: "restart-status" });
    resultExit(sent, io, (r) => JSON.stringify(r?.restart ?? null));
  });

  const turn = program.command("turn").description("executed turns");
  turn
    .command("list")
    .option("--conversation <id>", "filter by conversation")
    .option("--scheduled-only", "only pending")
    .action(async (opts: { conversation?: string; scheduledOnly?: boolean }) => {
      const sent = await send({
        op: "turn-list",
        conversationId: opts.conversation ? Number(opts.conversation) : null,
        scheduledOnly: Boolean(opts.scheduledOnly),
      });
      if (!sent.delivered || !sent.result?.ok) {
        resultExit(sent, io, () => "");
        return;
      }
      printRows((sent.result.rows as unknown[]) ?? []);
      io.setExitCode(0);
    });
  turn.command("cancel <id>").action(async (id: string) => {
    const sent = await send({ op: "turn-cancel", turn: id });
    resultExit(
      sent,
      io,
      (r) => `turn ${String(r?.turn ?? id)} ${String(r?.outcome ?? "cancelled")}`,
    );
  });
  turn
    .command("restart <id> [text...]")
    .description("stop a turn and start a successor")
    .action(async (id: string, text: string[] = []) => {
      const sent = await send({ op: "turn-restart", turn: id, text: text.join(" ") });
      resultExit(
        sent,
        io,
        (r) => `turn ${String(r?.next ?? id)} ${String(r?.outcome ?? "restarted")}`,
      );
    });
  turn.command("redeliver <id>").action(async (id: string) => {
    const sent = await send({ op: "turn-redeliver", turn: id });
    resultExit(
      sent,
      io,
      (r) => `turn ${String(r?.turn ?? id)} ${String(r?.outcome ?? "delivered")}`,
    );
  });

  const delivery = program.command("delivery").description("delivery outbox");
  delivery.command("retry <turnId>").action(async (turnId: string) => {
    const sent = await send({ op: "turn-redeliver", turn: turnId });
    resultExit(
      sent,
      io,
      (r) => `turn ${String(r?.turn ?? turnId)} ${String(r?.outcome ?? "delivered")}`,
    );
  });

  const schedule = program.command("schedule").description("one-shot scheduled or wake turns");
  schedule
    .option("--name <name>", "schedule name")
    .option("--in <duration>", "delay from now")
    .option("--at <iso>", "run at ISO time")
    .option("--grace <duration>", "how long a due turn may wait")
    .option("--join", "steer into a running turn instead of queueing")
    .option("--conversation <id>", "target conversation id")
    .option("--round <id>", "target round id")
    .action(async (opts: Record<string, string | boolean | undefined>) => {
      const name = String(opts.name ?? "").trim();
      if (!name) return refuse("name-invalid", io);
      const id = identity();
      if (id.ambiguous) return refuse("ambiguous-session", io);
      const conversationId =
        opts.conversation != null ? Number(opts.conversation) : id.conversationId;
      const roundId = opts.round != null ? Number(opts.round) : id.loopRoundId;
      if (conversationId == null && roundId == null)
        return refuse(id.source ? "session-unresolved" : "not-in-turn", io);
      let prompt = "";
      for await (const chunk of process.stdin) prompt += String(chunk);
      prompt = prompt.trim();
      if (!prompt) return refuse("empty-prompt", io);
      let dueAt: string | undefined;
      if (opts.in != null) {
        const ms = parseMsFlag(opts.in);
        if (ms === null) return refuse("bad-due", io);
        dueAt = new Date(Date.now() + ms).toISOString();
      } else if (opts.at != null) {
        const at = Date.parse(String(opts.at));
        if (!Number.isFinite(at)) return refuse("bad-due", io);
        dueAt = new Date(at).toISOString();
      }
      const grace = opts.grace != null ? parseMsFlag(opts.grace) : null;
      if (opts.grace != null && grace === null) return refuse("bad-grace", io);
      const sent = await send({
        op: "schedule-create",
        name,
        prompt,
        dueAt,
        graceMs: grace ?? undefined,
        join: Boolean(opts.join),
        conversationId,
        targetRoundId: roundId,
        identitySource: id.source,
      });
      resultExit(
        sent,
        io,
        (r) =>
          `scheduled\t${String(r?.schedule ?? name)}${r?.turn ? `\tturn ${String(r.turn)}` : ""}`,
      );
    });
  schedule.command("list").action(async () => {
    const sent = await send({ op: "schedule-list" });
    if (!sent.delivered || !sent.result?.ok) {
      resultExit(sent, io, () => "");
      return;
    }
    printRows((sent.result.rows as unknown[]) ?? []);
    io.setExitCode(0);
  });
  schedule.command("cancel <name>").action(async (name: string) => {
    const sent = await send({ op: "schedule-cancel", name });
    resultExit(sent, io, (r) => `schedule ${String(r?.schedule ?? name)} cancelled`);
  });

  const loop = program.command("loop").description("cron loops");
  loop.command("list").action(async () => {
    const sent = await send({ op: "loop-list" });
    if (!sent.delivered || !sent.result?.ok) {
      resultExit(sent, io, () => "");
      return;
    }
    printRows(Object.values((sent.result.loops as Record<string, unknown>) ?? {}));
    io.setExitCode(0);
  });
  loop
    .command("create <id>")
    .option("--cron <expr>", "cron expression")
    .option("--title <text>", "display title")
    .option("--bot <id>", "bot id", "pi")
    .option("--prompt <text>", "inline prompt text")
    .option("--prompt-file <path>", "prompt file to copy")
    .action(
      async (
        id: string,
        opts: { cron?: string; title?: string; bot?: string; prompt?: string; promptFile?: string },
      ) => {
        const canonical = canonicalPromptPath(config.configDir, id);
        try {
          if (opts.promptFile) {
            const text = readFileSync(opts.promptFile, "utf8");
            mkdirSync(join(canonical, ".."), { recursive: true, mode: 0o700 });
            writeFileSync(canonical, text, { mode: 0o600 });
          } else if (opts.prompt != null) {
            mkdirSync(join(canonical, ".."), { recursive: true, mode: 0o700 });
            writeFileSync(canonical, opts.prompt, { mode: 0o600 });
          }
        } catch {
          return refuse("prompt-file-unreadable", io);
        }
        const promptProblem = validatePromptFile(canonical);
        if (promptProblem) return refuse(promptProblem, io);
        const sent = await send({
          op: "loop-create",
          id,
          cron: opts.cron,
          title: opts.title ?? null,
          botId: opts.bot ?? "",
          by: env.USER ?? "",
        });
        resultExit(sent, io, (r) => `loop ${String(r?.id ?? id)} created`);
      },
    );
  loop.command("show <id>").action(async (id: string) => {
    const sent = await send({ op: "loop-list" });
    if (!sent.delivered || !sent.result?.ok) {
      resultExit(sent, io, () => "");
      return;
    }
    const loops = (sent.result.loops as Record<string, unknown>) ?? {};
    io.stdout.write(`${JSON.stringify(loops[id] ?? null)}\n`);
    io.setExitCode(0);
  });
  loop
    .command("update <id>")
    .option("--cron <expr>")
    .option("--title <text>")
    .option("--bot <id>")
    .action(async (id: string, opts: { cron?: string; title?: string; bot?: string }) => {
      const sent = await send({
        op: "loop-update",
        id,
        cron: opts.cron,
        title: opts.title,
        botId: opts.bot,
      });
      resultExit(sent, io, (r) => `loop ${String(r?.id ?? id)} updated`);
    });
  loop.command("pause <id>").action(async (id: string) => {
    const sent = await send({ op: "loop-state", id, state: "paused" });
    resultExit(sent, io, (r) => `loop ${String(r?.id ?? id)} ${String(r?.state ?? "paused")}`);
  });
  loop.command("resume <id>").action(async (id: string) => {
    const sent = await send({ op: "loop-state", id, state: "armed" });
    resultExit(sent, io, (r) => `loop ${String(r?.id ?? id)} ${String(r?.state ?? "armed")}`);
  });
  loop.command("delete <id>").action(async (id: string) => {
    const sent = await send({ op: "loop-delete", id });
    resultExit(sent, io, (r) => `loop ${String(r?.id ?? id)} deleted`);
  });
  loop.command("run <id>").action(async (id: string) => {
    const sent = await send({ op: "loop-run", id });
    resultExit(sent, io, (r) => `loop ${String(r?.id ?? id)} turn ${String(r?.turn ?? "?")}`);
  });

  const round = program.command("round").description("loop rounds");
  round
    .command("list")
    .option("--loop <id>", "filter by loop")
    .option("--limit <n>", "max rows", "20")
    .action(async (opts: { loop?: string; limit?: string }) => {
      const sent = await send({ op: "round-list", id: opts.loop, limit: Number(opts.limit ?? 20) });
      if (!sent.delivered || !sent.result?.ok) {
        resultExit(sent, io, () => "");
        return;
      }
      printRows((sent.result.rounds as unknown[]) ?? []);
      io.setExitCode(0);
    });

  const thread = program.command("thread").description("Slack threads");
  thread
    .command("read")
    .option("--channel <id>", "channel id")
    .option("--thread <ts>", "thread root ts")
    .option("--through <ts>", "page strictly below this ts")
    .option("--bot <id>", "bot id for the token")
    .action(async (opts: { channel?: string; thread?: string; through?: string; bot?: string }) => {
      const id = identity();
      const channel = opts.channel ?? id.channel;
      const threadTs = opts.thread ?? id.thread;
      if (id.ambiguous) return refuse("ambiguous-session", io);
      if (!channel || !threadTs) return refuse("thread-required", io);
      if (opts.through && parseSlackTs(opts.through) == null) return refuse("bad-through-ts", io);
      const botId = opts.bot ?? id.botId ?? Object.keys(config.bots)[0];
      const bot = config.bots[botId];
      if (!bot?.botToken) return refuse("unknown-bot", io);
      try {
        const raw = await fetchThreadReplies({
          channel,
          thread: threadTs,
          botToken: bot.botToken,
        });
        const messages = mergeMessages(raw);
        const page = selectWindow(messages, {
          botUser: bot.botUser ?? null,
          through: opts.through ?? null,
        });
        io.stdout.write(`${JSON.stringify({ ok: true, channel, thread: threadTs, ...page })}\n`);
        io.setExitCode(0);
      } catch (error) {
        io.stdout.write(
          `${JSON.stringify({
            ok: false,
            channel,
            thread: threadTs,
            error: String((error as Error)?.message ?? error),
          })}\n`,
        );
        io.setExitCode(1);
      }
    });

  const soul = program.command("soul").description("conversation souls");
  soul.command("list").action(async () => {
    const sent = await send({ op: "soul-list" });
    if (!sent.delivered || !sent.result?.ok) {
      resultExit(sent, io, () => "");
      return;
    }
    printRows((sent.result.souls as unknown[]) ?? []);
    io.setExitCode(0);
  });
  soul.command("show <name>").action(async (name: string) => {
    const sent = await send({ op: "soul-show", name });
    if (!sent.delivered || !sent.result?.ok) {
      resultExit(sent, io, () => "");
      return;
    }
    io.stdout.write(`${JSON.stringify(sent.result.soul ?? null)}\n`);
    io.setExitCode(0);
  });
  soul
    .command("set <name>")
    .option("--content <text>", "soul content")
    .option("--file <path>", "read content from file")
    .action(async (name: string, opts: { content?: string; file?: string }) => {
      const content = opts.file ? readFileSync(opts.file, "utf8") : String(opts.content ?? "");
      const sent = await send({ op: "soul-set", name, content, by: env.USER ?? "" });
      resultExit(
        sent,
        io,
        (r) => `soul ${name} ${r?.created ? "created" : r?.changed ? "updated" : "unchanged"}`,
      );
    });
  soul.command("delete <name>").action(async (name: string) => {
    const sent = await send({ op: "soul-delete", name });
    resultExit(sent, io, () => `soul ${name} deleted`);
  });
  soul.command("load <name>").action(async (name: string) => {
    const id = identity();
    if (id.ambiguous) return refuse("ambiguous-session", io);
    if (id.conversationId == null) return refuse("not-in-turn", io);
    const sent = await send({
      op: "soul-load",
      name,
      conversationId: id.conversationId,
      identitySource: id.source,
    });
    resultExit(
      sent,
      io,
      (r) => `conversation ${String(r?.conversation ?? id.conversationId)} soul ${name}`,
    );
  });
  soul.command("unload").action(async () => {
    const id = identity();
    if (id.ambiguous) return refuse("ambiguous-session", io);
    if (id.conversationId == null) return refuse("not-in-turn", io);
    const sent = await send({
      op: "soul-unload",
      conversationId: id.conversationId,
      identitySource: id.source,
    });
    resultExit(
      sent,
      io,
      (r) => `conversation ${String(r?.conversation ?? id.conversationId)} soul unloaded`,
    );
  });

  const conversation = program.command("conversation").description("conversation state");
  conversation
    .command("status")
    .option("--conversation <id>", "conversation id")
    .action(async (opts: { conversation?: string }) => {
      const id = identity();
      if (id.ambiguous) return refuse("ambiguous-session", io);
      const conversationId = opts.conversation ? Number(opts.conversation) : id.conversationId;
      if (conversationId == null) return refuse("not-in-turn", io);
      const sent = await send({
        op: "conversation-status",
        conversationId,
        identitySource: id.source,
      });
      if (!sent.delivered || !sent.result?.ok) {
        resultExit(sent, io, () => "");
        return;
      }
      io.stdout.write(`${JSON.stringify(sent.result)}\n`);
      io.setExitCode(0);
    });
  conversation
    .command("reload")
    .option("--conversation <id>", "conversation id")
    .action(async (opts: { conversation?: string }) => {
      const id = identity();
      if (id.ambiguous) return refuse("ambiguous-session", io);
      const conversationId = opts.conversation ? Number(opts.conversation) : id.conversationId;
      if (conversationId == null) return refuse("not-in-turn", io);
      const sent = await send({
        op: "conversation-reload",
        conversationId,
        identitySource: id.source,
      });
      resultExit(
        sent,
        io,
        (r) => `conversation ${String(r?.conversation ?? conversationId)} reload next-message`,
      );
    });

  const notice = program.command("notice").description("relay notices");
  notice
    .command("send")
    .option("--head <line>", "first line with N/E code")
    .option("--text <text>", "body")
    .option("--prompt <text>", "prompt for replies")
    .option("--channel <name|id>", "channel or group")
    .option("--group <name>", "group name")
    .option("--thread <ts>", "thread ts")
    .option("--bot <id>", "bot id")
    .action(async (opts: Record<string, string | undefined>) => {
      const sent = await send({
        op: "notice-emit",
        head: opts.head ?? "",
        text: opts.text ?? "",
        prompt: opts.prompt ?? "",
        channel: opts.channel ?? null,
        group: opts.group ?? "",
        thread: opts.thread ?? null,
        botId: opts.bot ?? null,
      });
      resultExit(sent, io, (r) => `notice ${String(r?.id ?? "?")} ${String(r?.messageId ?? "-")}`);
    });
  notice.command("list").action(async () => {
    const sent = await send({ op: "notice-list" });
    if (!sent.delivered || !sent.result?.ok) {
      resultExit(sent, io, () => "");
      return;
    }
    printRows((sent.result.rows as unknown[]) ?? []);
    io.setExitCode(0);
  });
  notice.command("show <id>").action(async (id: string) => {
    const sent = await send({ op: "notice-show", id });
    if (!sent.delivered || !sent.result?.ok) {
      resultExit(sent, io, () => "");
      return;
    }
    io.stdout.write(`${JSON.stringify(sent.result.notice ?? null)}\n`);
    io.setExitCode(0);
  });

  try {
    await program.parseAsync(argv, { from: "user" });
    // commander action may not set exitCode; default 0
  } catch (error) {
    if (error && typeof error === "object" && "code" in error) {
      const code = (error as { exitCode?: number }).exitCode;
      if (typeof code === "number") {
        io.setExitCode(code);
        return;
      }
    }
    const code = errorCode(error);
    if (code === "commander.helpDisplayed" || code === "commander.help") return;
    throw error;
  }
}
