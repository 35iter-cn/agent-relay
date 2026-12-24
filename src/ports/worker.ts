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