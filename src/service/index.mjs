/**
 * The supervisor that keeps the daemon alive. The three platform adapters land in
 * P-3; until then there is no supervisor anywhere: `up` always detaches a serve of
 * its own, and `restart` with no daemon has nothing to start.
 *
 * The contract every adapter keeps:
 * - `status()` → `{kind, installed, active}` — what is written, and whether it runs.
 * - `start()/stop()/install()/uninstall()` → `{ok: true}` or `{ok: false, error}`.
 *   Nothing throws: a failed supervisor action is a fact to report, not a crash.
 */
export function serviceFor(config, deps = {}) {
  return {
    kind: "none",
    async status() {
      return { kind: "none", installed: false, active: false };
    },
    async start() {
      return { ok: false, error: "no-supervisor" };
    },
    async stop() {
      return { ok: false, error: "no-supervisor" };
    },
    async install() {
      return { ok: false, error: "no-supervisor" };
    },
    async uninstall() {
      return { ok: false, error: "no-supervisor" };
    },
  };
}