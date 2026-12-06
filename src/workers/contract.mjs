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
