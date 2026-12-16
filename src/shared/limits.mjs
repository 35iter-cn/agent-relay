// Runtime limits: how the relay behaves, not how a deployment differs.
//
// These were `relay.*` keys in config.json. They are not tuning knobs any more:
// changing one is a code change with a test, not a config edit. Deployment
// identity (timeZone, restart.unit, tokens, channels) stays in config.json.

/** A worker with no active job is closed after this long. */
export const WORKER_IDLE_MS = 3 * 3_600_000;
/**
 * A conversation idle this long is reloaded instead of resumed: the next turn drops the
 * harness session and starts cold. Resuming a stale context costs more than rebuilding it
 * from the thread, and the reload note tells the new session to do exactly that.
 */
export const CONVERSATION_RELOAD_IDLE_MS = 30 * 60_000;
/** No ACP terminal: flush the buffered closing message after this much silence. */
export const SYNTHETIC_SETTLE_MS = 10 * 60_000;
/**
 * Narration merged into a turn's closing message. Text an assistant writes before a tool
 * call (stopReason toolUse) is dropped by default; only narration at least this long is
 * collected and merged ahead of the closing message, so one turn still posts one message.
 * Short narration stays inside the session. Changing this is a code change, not a knob.
 */
export const NARRATION_MIN_CHARS = 120;
/** Wall-clock budget of a conversation turn. */
export const ROUND_MAX_MS = 90 * 60_000;
/** Default harness binary; a bot may name its own under bots.<id>.worker.bin. */
export const DEFAULT_WORKER_BIN = "pi";

/** Parallel workers. Messages always queue; the backlog breaker is separate. */
export const MAX_WORKERS = 10;

/** Stall watchdog: silence, open tool, and how often the watchdog looks. */
export const STALL_SILENCE_MS = 10 * 60_000;
export const STALL_TOOL_MS = 10 * 60_000;
export const STALL_CHECK_MS = 60_000;

/** How long a round already mid-tool may overrun its budget. */
export const BUDGET_GRACE_MS = 10 * 60_000;

/** Bot→bot handoffs in one thread before a person has to speak again. */
export const MAX_RELAY_HOPS = 60;

/** A loop round's running notice, reminder interval, count and park ceiling. */
export const LOOP_NOTICE_MS = 45 * 60_000;
export const LOOP_RENOTICE_MS = 2 * 3_600_000;
export const LOOP_NOTICE_MAX = 3;
export const LOOP_PARK_MS = 6 * 3_600_000;

/** Restart: no deadline by default; the quiet window after the last finished round. */
export const RESTART_WAIT_MS = 0;
export const RESTART_SETTLE_MS = 15_000;
/**
 * The one cross-platform restart contract: a daemon that was asked to restart exits
 * with this code once it has flushed. systemd's Restart=always, launchd's KeepAlive
 * and Task Scheduler's restart-on-failure all pull it back up; a plain exit 0 is not
 * pulled up by Task Scheduler, which is why `down` without a supervisor exits 0.
 */
export const RESTART_EXIT_CODE = 75;
/** The stopping daemon waits this long before exiting, so the request's receipt lands. */
export const RESTART_EXIT_DELAY_MS = 500;

/**
 * ACP session pool (grok). Pooling is the only grok mode this deployment runs;
 * opencode is HTTP-only and pi/omp stay 1:1.
 */
export const POOL_ENABLED = true;
export const POOL_MAX_SESSIONS = 3;
export const POOL_MAX_AGE_MS = 4 * 3_600_000;
export const POOL_FIRST_FRAME_MS = 30 * 60_000;
