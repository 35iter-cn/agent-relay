import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { RpcWorker } from "../../src/relay/adapters/workers/worker-rpc.ts";
import { fakePlatform, inbound, makeConfig, makeCore, waitFor } from "../fixtures/harness.ts";

const FIXTURE = fileURLToPath(new URL("../fixtures/rpc-hold.ts", import.meta.url));

function realWorkerFactory(answer: string) {
  return (options: Record<string, unknown>) =>
    new RpcWorker({
      ...(options as never),
      bin: process.execPath,
      args: [FIXTURE],
      env: {
        ...((options.env as Record<string, string>) ?? {}),
        RPC_FIXTURE_SESSION: String(options.session ?? ""),
        RPC_FIXTURE_ANSWER: answer,
        RPC_FIXTURE_EXIT: "0",
        RPC_FIXTURE_DELAY_MS: "0",
      },
    });
}

const config = makeConfig("relay-e2e-");
const platform = fakePlatform(config);
const core = makeCore(config, platform, {
  factory: realWorkerFactory("real child answer") as never,
});
assert.equal(await core.handle(inbound({ text: "echo" })), "accepted");
await core.startDueDeliveries();
await waitFor(
  () => core.services.turns.list().some((turn) => turn.state.status === "done"),
  10_000,
);
assert.deepEqual(
  platform.recorded.replies.map((reply) => reply.text),
  ["real child answer"],
);
await core.shutdown();
console.log("ok");
