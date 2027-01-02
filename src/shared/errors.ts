export interface ErrorLike {
  message?: unknown;
  stack?: unknown;
  code?: unknown;
  name?: unknown;
  cause?: unknown;
}

export function errorMessage(value: unknown): string {
  if (value && typeof value === "object" && "message" in value) {
    const message = (value as ErrorLike).message;
    if (message != null) return String(message);
  }
  return String(value ?? "");
}

export function errorStack(value: unknown): string {
  if (value && typeof value === "object" && "stack" in value) {
    const stack = (value as ErrorLike).stack;
    if (stack != null) return String(stack);
  }
  return errorMessage(value);
}

export function errorCode(value: unknown): string | undefined {
  if (value && typeof value === "object" && "code" in value) {
    const code = (value as ErrorLike).code;
    if (code != null) return String(code);
  }
  return undefined;
}
