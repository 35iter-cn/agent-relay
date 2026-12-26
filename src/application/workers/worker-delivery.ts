import type { JobInboundInput } from "../../domain/jobs/types.ts";
import type { InteractionRecord, JobInboundRecord, WorkerHandle } from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";
import type { WorkersDeps } from "../contracts/workers-deps.ts";

export function createWorkerDelivery(
  input: WorkersDeps,
  hooks: { handleSessionOrphanEvent: (key: string, record: InteractionRecord) => Promise<void> },
) {
  const {
    drainInbox,
    releaseWaiter,
    log,
    appendLog,
    convs,
    sessionDelivery,
    sessionJobHandlers,
    syntheticBuffers,
    now,
  } = input;
  const { handleSessionOrphanEvent } = hooks;

  function attachSessionDelivery(key: string, worker: WorkerHandle): void {
    // One durable consumer per key. A pooled session gets a fresh facade on every acquire,
    // so drop the previous listener instead of stacking stale ones.
    const previous = sessionDelivery.get(key);
    if (previous?.worker === worker) return;
    previous?.off?.();
    const off = worker.onEvent((record: InteractionRecord) => {
      const current = sessionDelivery.get(key);
      if (!current || current.worker !== worker) return; // stale process
      // Wire traces for host auto-wake / orphan turns (no owning prompt job).
      if (record?.type === "acp_wire") {
        const { type: _t, ...fields } = record;
        void _t;
        if (
          !sessionJobHandlers.get(key) ||
          syntheticBuffers.has(key) ||
          fields.method === "session/request_permission"
        ) {
          appendLog({ event: "acp-wire", key, ...fields });
        }
        return;
      }
      if (record?.type === "agent_settled" && releaseWaiter(key)) setTimeout(drainInbox, 0);
      const handler = sessionJobHandlers.get(key);
      if (handler) {
        handler(record);
        return;
      }
      void handleSessionOrphanEvent(key, record).catch((error) =>
        log("warn", "session-orphan", errorMessage(error)),
      );
    });
    sessionDelivery.set(key, { worker, off });
  }

  function rememberDeliveryCtx(key: string, inbound: JobInboundRecord | null | undefined): void {
    const entry = convs.get(key);
    if (!entry || !inbound) return;
    entry.deliveryCtx = {
      channel: inbound.channel ?? entry.channel ?? null,
      replyTo: inbound.replyTo ?? null,
      messageId: inbound.messageId ?? null,
      thread: inbound.thread ?? null,
      botId: inbound.botId ?? null,
      authorId: inbound.authorId ?? null,
      channelPost: inbound.channelPost ?? null,
    };
    if (inbound.channel) entry.channel = inbound.channel;
    convs.save(entry);
  }

  function deliveryInboundFor(
    key: string,
  ): JobInboundInput & { key: string; text: string; dedupeId: string } {
    const entry = convs.get(key);
    const ctx = entry?.deliveryCtx ?? {};
    return {
      key,
      session: entry?.session ?? key,
      channel: ctx.channel ?? entry?.channel ?? null,
      replyTo: ctx.replyTo ?? null,
      messageId: ctx.messageId ?? null,
      thread: ctx.thread ?? null,
      botId: ctx.botId ?? null,
      authorId: ctx.authorId ?? null,
      channelPost: ctx.channelPost ?? null,
      text: "",
      rootText: entry?.rootText ?? "",
      dedupeId: `synthetic-${key}-${now()}`,
      kind: "conversation",
    };
  }

  function assistantTextOf(record: InteractionRecord): string {
    const content = Array.isArray(record?.message?.content) ? record.message.content : [];
    return content
      .filter((part) => part && part.type === "text")
      .map((part) => part.text ?? "")
      .join("");
  }

  return { attachSessionDelivery, rememberDeliveryCtx, deliveryInboundFor, assistantTextOf };
}
