const PERMANENT_MESSAGE_ERRORS = new Set([
  "invalid_thread_ts",
  "thread_not_found",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "is_read_only",
  "missing_scope",
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "account_inactive",
  "msg_too_long",
  "invalid_arguments",
  "invalid_blocks",
  "invalid_blocks_format",
  "msg_blocks_too_long",
]);

export function isPermanentSlackError(error: unknown): boolean {
  return PERMANENT_MESSAGE_ERRORS.has(String(error ?? ""));
}
