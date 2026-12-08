import { createRpcWorker, HANDSHAKE_MS } from "../runtime/worker-rpc.mjs";

export { HANDSHAKE_MS };

/**
 * OMP RPC worker: Pi-shaped RPC.
 * Continuity is `--session-id` when the DB already has one; otherwise omp creates
 * a session and reports `sessionId` via get_state for the kernel to persist.
 */
export function createOmpWorker({
  bin = "omp",
  session,
  cwd,
  env = {},
  log = () => {},
  deps = {},
  handshakeMs = HANDSHAKE_MS,
  args = null,
  /** Prior omp session id from state; omit so omp creates a fresh one. */
  resumeSessionId = null,
} = {}) {
  const launchArgs =
    args ??
    ["--mode", "rpc", "--auto-approve", ...(resumeSessionId ? ["--session-id", String(resumeSessionId)] : [])];
  const worker = createRpcWorker({
    bin,
    session,
    cwd,
    env,
    log,
    deps,
    handshakeMs,
    resumeSessionId,
    args: launchArgs,
  });

  let sessionFile = null;
  const ready = (async () => {
    const state = await worker.state();
    sessionFile = state?.sessionFile ?? null;
    return state;
  })();

  async function afterReady(fn) {
    await ready;
    return fn();
  }

  /** OMP emits `session_settled`; core waits on Pi-shaped `agent_settled`. */
  function onEvent(listener) {
    return worker.onEvent((record) => {
      if (record?.type === "session_settled") {
        listener({ type: "agent_settled", aborted: Boolean(record.aborted), stopReason: record.stopReason ?? "stop" });
        return;
      }
      listener(record);
    });
  }

  return {
    mode: "rpc",
    steerMode: "native",
    kind: "omp",
    pid: worker.pid,
    session,
    exited: worker.exited,
    kill: worker.kill,
    stderrTail: worker.stderrTail,
    write: worker.write,
    command: worker.command,
    onEvent,
    onExit: worker.onExit,
    state: () =>
      afterReady(async () => {
        const live = await worker.state();
        return { ...live, sessionFile: live?.sessionFile ?? sessionFile };
      }),
    prompt: (opts) => afterReady(() => worker.prompt(opts)),
    steer: (opts) => afterReady(() => worker.steer(opts)),
    abort: () => afterReady(() => worker.abort()),
    close: () => worker.close(),
  };
}
