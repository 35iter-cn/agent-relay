import { createRpcWorker, HANDSHAKE_MS } from "../runtime/worker-rpc.mjs";

export { HANDSHAKE_MS };

/**
 * OMP RPC worker: Pi-shaped RPC without `--session-id`.
 * Continuity is `switch_session({ sessionPath })` against `harnessSessionFile`.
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
  /** Absolute path to a prior OMP session jsonl; omit to keep the process-created session. */
  resumeSessionFile = null,
} = {}) {
  const worker = createRpcWorker({
    bin,
    session,
    cwd,
    env,
    log,
    deps,
    handshakeMs,
    args: args ?? ["--mode", "rpc", "--auto-approve"],
  });

  let sessionFile = resumeSessionFile ?? null;
  const ready = (async () => {
    let state = await worker.state();
    if (resumeSessionFile) {
      await worker.command("switch_session", { sessionPath: resumeSessionFile });
      state = await worker.state();
    }
    sessionFile = state?.sessionFile ?? resumeSessionFile ?? null;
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
