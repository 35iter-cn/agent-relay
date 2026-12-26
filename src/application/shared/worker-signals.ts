export const TOOL_GRACE_MS = 60_000;

const HEAD_CHARS = 120;

export function headOfArgs(args: unknown): string {
  const value = (args ?? {}) as { command?: unknown; path?: unknown };
  const raw =
    typeof value.command === "string"
      ? (value.command.split("\n").find((line) => line.trim()) ?? "")
      : typeof value.path === "string"
        ? value.path
        : JSON.stringify(value);
  const head = String(raw).trim();
  return head.length > HEAD_CHARS ? `${head.slice(0, HEAD_CHARS)}…` : head;
}

export function assertHead(toolCall: { arguments?: unknown } | null | undefined): string {
  return headOfArgs(toolCall?.arguments);
}

export function declaredTimeoutMs(
  open: { tools?: Array<{ declaredMs?: unknown }> } | null | undefined,
): number | null {
  const declared = (open?.tools ?? [])
    .map((tool) => tool.declaredMs)
    .filter((ms): ms is number => typeof ms === "number" && Number.isFinite(ms) && ms > 0);
  return declared.length ? Math.max(...declared) : null;
}
