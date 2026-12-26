import { isConversationCategory } from "../../domain/jobs/model.ts";
import type { JobRecord, TurnRunRecord, TurnOutcome, WorkerHandle } from "../contracts/runtime.ts";
import { errorMessage } from "../../domain/shared/errors.ts";

export function isBusyError(error: unknown): boolean {
  return /already processing|rpc-timeout prompt/i.test(errorMessage(error));
}

/**
 * A round that ended with nothing on the wire: no segments, no text, and no stop of its own.
 * A dead harness is excluded — its session is gone, so "say that again" has nobody to reach.
 */
export function isEmptyTurn(
  run: TurnRunRecord,
  outcome: TurnOutcome,
  worker: WorkerHandle | null | undefined,
): boolean {
  return (
    !outcome.handled &&
    !outcome.exit &&
    !outcome.aborted &&
    !worker?.exited?.() &&
    !run.text &&
    run.segments.length === 0
  );
}

/**
 * Every conversation-category turn is retried, once per job. A loop round with nothing to
 * say is a quiet round by contract; an aborted round is a person pressing stop.
 */
export function mayRetryEmpty(job: JobRecord): boolean {
  return isConversationCategory(job) && !job.emptyRetryAt;
}
