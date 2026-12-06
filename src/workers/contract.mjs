/**
 * Worker harness surface used by runtime/core.
 * Implementations: `pi.mjs` (Pi RPC), `grok.mjs` (ACP), `opencode-server.mjs`
 * (private `opencode serve` over HTTP/SSE).
 *
 * A worker exposes:
 * - prompt / steer / abort / state / command / close
 * - onEvent(listener) / exited() / pid (via lease helpers)
 * Core must not import Pi RPC frame types; only this contract.
 */

export const WORKER_KINDS = ["pi", "grok", "omp", "opencode"];

/**
 * ACP methods a harness uses to ask the client a question mid-turn. They arrive as
 * server→client *requests*, so the worker has to answer them or the round waits forever.
 * Grok's `_x.ai/ask_user_question` also carries the `x.ai/` spelling in older builds.
 */
export const ASK_METHODS = new Set(["_x.ai/ask_user_question", "x.ai/ask_user_question"]);

/**
 * The terminal outcome used when nobody can operate the harness's dialog: it closes the
 * tool call and tells the model to put its question in its own words. `accepted` is the
 * other terminal value that works, but its tool result licenses the model to guess a
 * default ("continue with your best judgment"), which is what we are trying to prevent.
 */
export const ASK_DECLINE_OUTCOME = "chat_about_this";

/**
 * Worker→core event: the harness asked something the platform cannot render. The worker
 * has already answered the harness by the time this is emitted; the event is what lets the
 * kernel say so in its own voice and stop a round that keeps asking.
 */
export const INTERACTION_REQUEST = "interaction_request";
