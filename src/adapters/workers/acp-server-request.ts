import { INTERACTION_REQUEST } from "../../application/contracts/workers.ts";
import { ASK_DECLINE_OUTCOME, ASK_METHODS } from "./contract.ts";
import { choosePermissionOption, summarizeAcpWire } from "./acp-frames.ts";
import type { WorkerRecord } from "./types.ts";

export function createServerRequestHandler(ctx: {
  emit: (record: WorkerRecord) => void;
  write: (record: Record<string, unknown>) => boolean;
  completeMethods: Set<string>;
  getPromptBusy: () => boolean;
}) {
  const { emit, write, completeMethods } = ctx;
  function handleServerRequest(rawMsg: unknown): void {
    if (!rawMsg || typeof rawMsg !== "object") return;
    const msg = rawMsg as Record<string, unknown>;
    const params =
      msg.params && typeof msg.params === "object" ? (msg.params as Record<string, unknown>) : {};
    if (msg.method === "session/request_permission") {
      const choice = choosePermissionOption(params.options);
      const selectedOptionId = choice?.optionId ?? null;
      emit({
        type: "acp_wire",
        promptBusy: ctx.getPromptBusy(),
        ...summarizeAcpWire(msg, {
          completeMethods,
          selectedOptionId,
          selectedOptionKind: choice?.kind ?? null,
        }),
      });
      write({
        jsonrpc: "2.0",
        id: msg.id,
        result: choice
          ? { outcome: { outcome: "selected", optionId: selectedOptionId } }
          : { outcome: { outcome: "cancelled" } },
      });
      return;
    }
    if (ASK_METHODS.has(String(msg.method))) {
      emit({
        type: INTERACTION_REQUEST,
        kind: "question",
        requestId: String(msg.id),
        method: String(msg.method),
        toolCallId: params.toolCallId ?? null,
        questionCount: Array.isArray(params.questions) ? params.questions.length : null,
        declinedWith: ASK_DECLINE_OUTCOME,
      });
      write({ jsonrpc: "2.0", id: msg.id, result: { outcome: ASK_DECLINE_OUTCOME } });
      return;
    }
    write({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `method not found: ${msg.method}` },
    });
  }
  return handleServerRequest;
}
