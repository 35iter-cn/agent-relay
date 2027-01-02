import { HANDSHAKE_MS, RpcWorker } from "./worker-rpc.ts";
import type {
  WorkerExit,
  WorkerFactoryOptions,
  WorkerHandle,
  WorkerPromptInput,
  WorkerStateSnapshot,
} from "../../application/ports/workers.ts";
import type { WorkerListener } from "../../application/ports/workers.ts";

export class PiWorker implements WorkerHandle {
  readonly mode = "rpc";
  readonly steerMode = "native";
  readonly pid: number | null;
  readonly session: unknown;
  private readonly worker: RpcWorker;

  constructor({
    bin = "pi",
    session,
    cwd,
    env = {},
    deps = {},
    handshakeMs = HANDSHAKE_MS,
    args = null,
    resumeSessionId = null,
  }: WorkerFactoryOptions = {}) {
    const launchArgs = args ?? [
      "--mode",
      "rpc",
      ...(resumeSessionId ? ["--session-id", String(resumeSessionId)] : []),
    ];
    this.worker = new RpcWorker({
      bin,
      session,
      cwd,
      env,
      deps,
      handshakeMs,
      args: launchArgs,
    });
    this.pid = this.worker.pid ?? null;
    this.session = session;
  }

  exited(): boolean | WorkerExit | null {
    return this.worker.exited();
  }

  kill(signal: string): boolean | void {
    return this.worker.kill(signal);
  }

  stderrTail(limit: number = 1024): string {
    return this.worker.stderrTail(limit);
  }

  write(record: Record<string, unknown>): boolean {
    return this.worker.write(record);
  }

  command(
    type: string,
    payload: Record<string, unknown> = {},
    opts?: { timeoutMs?: number },
  ): Promise<unknown> {
    return this.worker.command(type, payload, opts);
  }

  onEvent(listener: WorkerListener): () => boolean {
    let text = "";
    let stopReason: string | null = null;
    const textOf = (record: Record<string, unknown>): string => {
      const message = record.message;
      if (!message || typeof message !== "object") return "";
      const content = (message as { content?: unknown }).content;
      if (!Array.isArray(content)) return "";
      return content
        .filter(
          (part) =>
            part && typeof part === "object" && (part as { type?: unknown }).type === "text",
        )
        .map((part) => String((part as { text?: unknown }).text ?? ""))
        .join("");
    };
    return this.worker.onEvent((record) => {
      const raw = record as Record<string, unknown>;
      const type = String(raw.type ?? "");
      if (type === "message_end") {
        const message = raw.message;
        if (!message || typeof message !== "object") return;
        const role = (message as { role?: unknown }).role;
        if (role !== "assistant") return;
        const reason = (message as { stopReason?: unknown }).stopReason;
        const stop = reason == null ? null : String(reason);
        if (stop === "toolUse") {
          text = "";
          stopReason = null;
          listener({ type: "session_activity" });
          return;
        }
        text = textOf(raw);
        stopReason = stop;
        return;
      }
      if (type === "agent_settled") {
        const settledStop = raw.stopReason == null ? stopReason : String(raw.stopReason);
        const settledText = text;
        text = "";
        stopReason = null;
        listener({
          type: "turn_settled",
          text: settledText,
          stopReason: settledStop,
          aborted: Boolean(raw.aborted),
          via: raw.via == null ? null : String(raw.via),
          promptId: raw.promptId == null ? null : String(raw.promptId),
        });
        return;
      }
      if (type === "message_start" || type === "message_update" || type === "turn_end") {
        listener({ type: "session_activity" });
        return;
      }
      if (
        type === "turn_start" ||
        type === "turn_waiting" ||
        type === "session_activity" ||
        type === "tool_execution_start" ||
        type === "tool_execution_end" ||
        type === "interaction_request"
      ) {
        listener(record);
      }
    });
  }

  onExit(listener: (exited: WorkerExit) => void): () => boolean {
    return this.worker.onExit(listener);
  }

  state(options?: unknown): Promise<WorkerStateSnapshot | null> {
    return this.worker.state(options);
  }

  prompt(opts: WorkerPromptInput): Promise<string> {
    return this.worker.prompt(opts);
  }

  steer(opts: WorkerPromptInput): Promise<string | null> {
    return this.worker.steer(opts);
  }

  abort(): Promise<unknown> {
    return this.worker.abort();
  }

  close(): Promise<void> {
    return this.worker.close();
  }
}
