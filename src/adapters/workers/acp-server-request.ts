import { INTERACTION_REQUEST } from "../../application/contracts/workers.ts";
import { ASK_DECLINE_OUTCOME, ASK_METHODS } from "./contract.ts";
import { choosePermissionOption, summarizeAcpWire } from "./acp-frames.ts";

export function createServerRequestHandler(ctx: { emit: (record: any) => void; write: (record: any) => boolean; completeMethods: Set<string>; getPromptBusy: () => boolean }) {
  const { emit, write, completeMethods } = ctx;
function handleServerRequest(msg: any): void {
  if (msg.method === "session/request_permission") {
    const choice = choosePermissionOption(msg.params?.options);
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
      toolCallId: msg.params?.toolCallId ?? null,
      questionCount: Array.isArray(msg.params?.questions) ? msg.params.questions.length : null,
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
