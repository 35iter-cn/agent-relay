export const INTERACTION_REQUEST = "interaction_request";

export interface WorkerHandle {
  prompt(text: string): Promise<void>;
  steer(text: string): Promise<void>;
  abort(): Promise<void>;
  close(): Promise<void>;
  onEvent(handler: (event: unknown) => void): void;
  exited(): Promise<number | null>;
  kill(): void;
  stderrTail(): string;
  write(data: string): void;
  command(name: string, args: unknown): Promise<unknown>;
}
export function isPoolableKind(kind: unknown): boolean {
  return kind === "grok";
}

export function workerKindFromBin(bin: unknown): string {
  const name =
    String(bin ?? "")
      .split(/[/\\]/)
      .pop() ?? "";
  if (name === "opencode" || name.startsWith("opencode")) return "opencode";
  if (name === "omp" || name.startsWith("omp")) return "omp";
  if (name === "grok" || name.startsWith("grok")) return "grok";
  if (name === "claude" || name.startsWith("claude")) return "claude";
  return "pi";
}
