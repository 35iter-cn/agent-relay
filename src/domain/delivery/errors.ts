export interface DeliveryError extends Error {
  retryable?: boolean;
  code?: unknown;
}

export function deliveryError(
  message: unknown,
  { retryable = true, code = null }: { retryable?: boolean; code?: unknown } = {},
): DeliveryError {
  const error = new Error(String(message)) as DeliveryError;
  error.retryable = retryable;
  error.code = code;
  return error;
}

export function isRetryable(error: unknown): boolean {
  if (error && typeof error === "object" && "retryable" in error) {
    return (error as { retryable?: boolean }).retryable !== false;
  }
  return true;
}
