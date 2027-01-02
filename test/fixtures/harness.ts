import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRelay, type TestCoreDeps } from "../../src/cli/composition.ts";
import type { InboundDelivery, MediaFile, ReplyTarget } from "../../src/shared/messaging.ts";
import type { WorkerFactory, WorkerHandle } from "../../src/relay/application/ports/workers.ts";

export interface TestConfig {
  home: string;
  cwd: string;
  configDir: string;
  logDir: string;
  configFile: string;
  configProblem: string | null;
  slackFormat: "markdown" | "rich_text";
  bots: Record<
    string,
    { name: string; botUser: string; botToken: string; appToken: string; agent: string }
  >;
  groups: Array<{ name: string; channel: string }>;
  promptsDir: string;
  userPromptsDir: string;
  uploadsDir: string;
  loopHistoryDir: string;
  cli: string;
  stateDb: () => string;
  commandDir: () => string;
}

export function makeConfig(prefix = "relay-test-"): TestConfig {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const configDir = join(dir, "cfg");
  const promptsDir = join(dir, "prompts");
  const userPromptsDir = join(configDir, "prompts");
  mkdirSync(join(promptsDir, "messages"), { recursive: true });
  mkdirSync(userPromptsDir, { recursive: true });
  const files: Record<string, string> = {
    "message.md": "<message>{{text}}</message>",
    "developer-identity.md": "IDENT {{self_username}}",
    "developer-delivery.md": "DELIVERY",
    "developer-conversation.md": "CONVERSATION {{conversation_id}}",
    "developer-notice.md": "NOTICE {{notice_id}}",
    "developer-loop-delivery.md": "LOOP-DELIVERY",
    "relay-loop.md": "LOOP {{loop_label}} {{loop_round}}",
    "scheduled.md": "SCHEDULED {{task_kind}} {{schedule_name}} {{brief}}",
    "soul.md": "<soul>{{soul_content}}</soul>",
    "messages/reload.md": "RELOAD {{reload_reason}}",
    "messages/steer.md": "STEER",
    "messages/empty-retry.md": "EMPTY-RETRY",
    "messages/ask-unavailable.md": "ASK-UNAVAILABLE",
    "messages/restart.md": "RESTART",
  };
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(promptsDir, name), body);
  }
  return {
    home: dir,
    cwd: dir,
    configDir,
    logDir: join(dir, "logs"),
    configFile: join(dir, "config.json"),
    configProblem: null,
    slackFormat: "rich_text",
    bots: {
      pi: {
        name: "pi",
        botUser: "U0BOT",
        botToken: "xoxb-test",
        appToken: "xapp-test",
        agent: "pi",
      },
    },
    groups: [{ name: "system", channel: "C0SYSTEM" }],
    promptsDir,
    userPromptsDir,
    uploadsDir: join(configDir, "uploads"),
    loopHistoryDir: join(dir, "loops"),
    cli: "agent-relay",
    stateDb: () => join(configDir, "state.db"),
    commandDir: () => join(configDir, "commands"),
  };
}

export interface Recorded {
  replies: Array<{ ctx: unknown; text: string }>;
  notices: Array<{ text: string; opts: unknown }>;
  progress: unknown[];
  progressDone: unknown[];
}

export interface FakePlatform {
  recorded: Recorded;
  name: string;
  surface?: string;
  bots: TestConfig["bots"];
  maxWorkers: number;
  piBin: string;
  workspaceFor: (botId: string) => string;
  identityFor: (botId: string) => string | null;
  reply(
    ctx: ReplyTarget,
    text: string,
  ): Promise<{ messageId: string | null; channel?: string | null }>;
  postMedia(ctx: ReplyTarget, files?: MediaFile[]): Promise<{ messageId: null; degraded: boolean }>;
  locateReply(ctx: ReplyTarget, opts?: { text?: string; since?: number }): Promise<string | null>;
  edit(ctx: ReplyTarget, messageId: string | null, text: string): Promise<boolean>;
  onProgress(
    ctx: ReplyTarget,
  ): Promise<{ mode: string; messageId: string | null; name: string | null } | null>;
  onProgressDone(ctx: ReplyTarget): Promise<void>;
  prune(): void;
  postNotice(
    text: string,
    opts?: {
      channel?: string | null;
      group?: string;
      botId?: string | null;
      thread?: string | null;
    },
  ): Promise<{ messageId: string | null; channel: string }>;
}

export function fakePlatform(
  config: TestConfig,
  recorded: Recorded = { replies: [], notices: [], progress: [], progressDone: [] },
  overrides: Partial<FakePlatform> = {},
): FakePlatform {
  let counter = 0;
  const platform: FakePlatform = {
    recorded,
    name: "test",
    surface: "this thread",
    bots: config.bots as never,
    maxWorkers: 2,
    piBin: "pi",
    workspaceFor: () => "",
    identityFor: () => "bot:U0BOT",
    async reply(ctx, text) {
      recorded.replies.push({ ctx, text });
      counter += 1;
      return { messageId: `m${counter}`, channel: ctx.channel ?? "C1" };
    },
    async postMedia() {
      return { messageId: null, degraded: false };
    },
    async locateReply() {
      return null;
    },
    async edit() {
      return true;
    },
    async onProgress(ctx) {
      recorded.progress.push(ctx);
      return { mode: "agent_session", messageId: "thread", name: null };
    },
    async onProgressDone(ctx) {
      recorded.progressDone.push(ctx);
    },
    prune() {},
    async postNotice(text, opts) {
      recorded.notices.push({ text, opts });
      counter += 1;
      return {
        messageId: opts?.thread ?? `n${counter}`,
        channel: opts?.channel ?? "C0SYSTEM",
      };
    },
    ...overrides,
  };
  return platform;
}

export function inbound(overrides: Partial<InboundDelivery> = {}): InboundDelivery {
  return {
    key: "slack-1700000000000100-pi",
    thread: "1700000000.000100",
    session: "x",
    botId: "pi",
    dedupeId: `pi:${Date.now()}-${Math.random()}`,
    messageId: "1700000000.000101",
    authorId: "U_HUMAN",
    authorBotId: null,
    authorUsername: "hao",
    authorType: "human",
    relayed: false,
    mentioned: [],
    text: "hi",
    channel: "C1",
    rootText: "hi",
    replyTo: "1700000000.000100",
    replyIds: [],
    attachments: [],
    ...overrides,
  };
}

export interface ScriptedWorkerOptions {
  answer?: string;
  exit?: boolean;
  stopReason?: string;
  hold?: boolean;
}

export function scriptedWorker(options: ScriptedWorkerOptions = {}) {
  const prompts: string[] = [];
  const steers: string[] = [];
  const instances: Array<{
    handle: WorkerHandle;
    emit: (record: Record<string, unknown>) => void;
    exit: (code?: number | null) => void;
    prompts: string[];
    steers: string[];
  }> = [];
  const factory = () => {
    const eventListeners = new Set<(record: Record<string, unknown>) => void>();
    const exitListeners = new Set<(exit: { code: number | null; signal: string | null }) => void>();
    let exited = false;
    const local = { prompts, steers };
    const emit = (record: Record<string, unknown>) => {
      for (const listener of [...eventListeners]) listener(record);
    };
    const handle: WorkerHandle = {
      mode: "rpc",
      kind: "pi",
      pid: 4242,
      exited: () => exited,
      state: async () => ({ sessionId: "sess-test", isStreaming: Boolean(options.hold) }),
      onEvent(listener) {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
      onExit(listener) {
        exitListeners.add(listener);
        return () => exitListeners.delete(listener);
      },
      async prompt(input) {
        const text =
          typeof input === "string" ? input : String((input as { text?: string })?.text ?? "");
        local.prompts.push(text);
        if (!options.hold) {
          setTimeout(() => {
            if (options.exit) {
              exited = true;
              for (const listener of [...exitListeners]) listener({ code: 1, signal: null });
            } else {
              emit({
                type: "turn_settled",
                text: options.answer ?? "pong",
                stopReason: options.stopReason ?? "stop",
                aborted: false,
              });
            }
          }, 5);
        }
        return "started";
      },
      async steer(input) {
        const text =
          typeof input === "string" ? input : String((input as { text?: string })?.text ?? "");
        local.steers.push(text);
        return "queued";
      },
      async abort() {},
      kill() {},
      stderrTail: () => "",
      async close() {},
      setWakeBusy() {},
    };
    instances.push({
      handle,
      emit,
      exit: () => {
        exited = true;
        for (const listener of [...exitListeners]) listener({ code: 1, signal: null });
      },
      prompts: local.prompts,
      steers: local.steers,
    });
    return handle;
  };
  return { factory: factory as WorkerFactory, instances, prompts, steers };
}

export async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("waitFor timed out");
}

export function makeCore(
  config: TestConfig,
  platform: FakePlatform,
  worker: { factory: WorkerFactory },
  extra: Omit<TestCoreDeps, "slack" | "workerFactoryForKind" | "db"> = {},
) {
  const slack = {
    workspace: {
      name: platform.name,
      surface: platform.surface ?? "this thread",
      bots: platform.bots,
      maxWorkers: platform.maxWorkers,
      piBin: platform.piBin,
      workspaceFor: platform.workspaceFor,
      identityFor: platform.identityFor,
    },
    composeReply: {
      parts: (text: unknown) =>
        String(text ?? "").trim() ? [{ text: String(text), blocks: [], hash: String(text) }] : [],
    },
    deliverReply: {
      execute: (ctx: ReplyTarget, part: { text: string }) => platform.reply(ctx, part.text),
      sendText: (ctx: ReplyTarget, text: string) => platform.reply(ctx, text),
    },
    editMessage: {
      execute: (ctx: ReplyTarget, messageId: string | null, part: { text: string }) =>
        platform.edit(ctx, messageId, part.text),
    },
    locateReply: {
      execute: (ctx: ReplyTarget, opts?: { text?: string; since?: number }) =>
        platform.locateReply(ctx, opts),
    },
    uploadMedia: {
      execute: (ctx: ReplyTarget, files: MediaFile[]) => platform.postMedia(ctx, files),
    },
    sendNotice: {
      execute: (
        text: string,
        opts?: {
          channel?: string | null;
          group?: string;
          botId?: string | null;
          thread?: string | null;
        },
      ) => platform.postNotice(text, opts),
    },
    pruneUploads: { execute: () => platform.prune() },
    startStatus: { execute: (ctx: ReplyTarget) => platform.onProgress(ctx) },
    finishStatus: { execute: (ctx: ReplyTarget) => platform.onProgressDone(ctx) },
    runSocket: { execute: async () => {} },
  };
  return createRelay({
    config: config as never,
    deps: {
      slack,
      workerFactoryForKind: () => worker.factory,
      ...extra,
    },
  });
}
