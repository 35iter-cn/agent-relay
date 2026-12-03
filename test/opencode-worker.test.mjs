import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createOpencodeWorker } from "../src/workers/opencode.mjs";

function fakeOpencodeChild() {
  const child = new EventEmitter();
  child.pid = 616161;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const msg = JSON.parse(String(chunk).trim());
      child.written.push(msg);
      queueMicrotask(() => {
        if (msg.method === "initialize") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })}\n`,
          );
        } else if (msg.method === "initialized") {
          // notification
        } else if (msg.method === "authenticate") {
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { message: "skip" } })}\n`);
        } else if (msg.method === "session/new") {
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_oc_1" } })}\n`);
        } else if (msg.method === "session/load") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params?.sessionId ?? "ses_loaded" } })}\n`,
          );
        } else if (msg.method === "session/prompt") {
          child.stdout.emit(
            "data",
            `${JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "oc-hi" } } },
            })}\n`,
          );
          child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } })}\n`);
        } else if (msg.method === "session/cancel") {
          // notification
        }
      });
      return true;
    },
    end: () => {},
  };
  child.kill = () => child.emit("exit", 0, null);
  return child;
}

test("TC-OO4 opencode ACP handshakes with initialized, prompts, cancel is notification", async () => {
  const child = fakeOpencodeChild();
  let captured = null;
  const events = [];
  const worker = createOpencodeWorker({
    bin: "opencode",
    session: "slack-1-opencode",
    cwd: "/tmp",
    deps: {
      spawn: (bin, args) => {
        captured = { bin, args };
        return child;
      },
    },
  });
  worker.onEvent((record) => events.push(record.type));
  const state = await worker.state();
  assert.equal(captured.bin, "opencode");
  assert.deepEqual(captured.args, ["acp"]);
  assert.equal(state.sessionId, "ses_oc_1");
  assert.ok(child.written.some((m) => m.method === "initialize"));
  assert.ok(child.written.some((m) => m.method === "initialized" && m.id == null));
  assert.ok(child.written.some((m) => m.method === "session/new"));

  await worker.prompt({ text: "hi" });
  assert.ok(events.includes("message_end"));
  assert.ok(events.includes("agent_settled"));

  await worker.abort();
  assert.ok(child.written.some((m) => m.method === "session/cancel" && m.id == null));
  await worker.close();
});

test("TC-OO5 opencode resumes with session/load; a mid-turn steer is refused, not faked", async () => {
  const child = fakeOpencodeChild();
  const logs = [];
  const worker = createOpencodeWorker({
    bin: "opencode",
    session: "slack-1-opencode",
    cwd: "/tmp",
    resumeSessionId: "ses_prior",
    log: (level, ...parts) => logs.push([level, ...parts].join(" ")),
    deps: { spawn: () => child },
  });
  const state = await worker.state();
  assert.equal(state.sessionId, "ses_prior");
  assert.ok(child.written.some((m) => m.method === "session/load" && m.params?.sessionId === "ses_prior"));
  assert.equal(child.written.some((m) => m.method === "session/new"), false);

  // Start a prompt that stays busy until we resolve — use a child that holds prompt.
  const hold = fakeOpencodeChild();
  const held = [];
  hold.stdin.write = (chunk) => {
    const msg = JSON.parse(String(chunk).trim());
    held.push(msg);
    queueMicrotask(() => {
      if (msg.method === "initialize") {
        hold.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } })}\n`);
      } else if (msg.method === "authenticate") {
        hold.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} })}\n`);
      } else if (msg.method === "session/new") {
        hold.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ses_busy" } })}\n`);
      } else if (msg.method === "session/prompt") {
        // leave pending — do not answer
      }
    });
    return true;
  };
  const busyLogs = [];
  const busy = createOpencodeWorker({
    bin: "opencode",
    session: "slack-busy",
    cwd: "/tmp",
    log: (...parts) => busyLogs.push(parts.join(" ")),
    deps: { spawn: () => hold },
  });
  await busy.state();
  const promptPromise = busy.prompt({ text: "long" });
  await new Promise((r) => setTimeout(r, 20));
  const steer = await busy.steer({ text: "nudge" });
  assert.equal(steer, null, "ACP refuses a second prompt; claiming queued loses the message");
  assert.equal(held.filter((m) => m.method === "session/prompt").length, 1, "no second prompt is sent");
  assert.ok(busyLogs.some((line) => line.includes("steer-degraded")));
  // cancel must wait for the harness to answer `cancelled`; a new prompt sent
  // before that is refused as "already has an active prompt".
  let abortDone = false;
  const abortPromise = busy.abort().then(() => (abortDone = true));
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(abortDone, false, "abort waits for the cancelled answer");
  const pendingPrompt = held.find((m) => m.method === "session/prompt");
  hold.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: pendingPrompt.id, result: { stopReason: "cancelled" } })}\n`);
  await abortPromise;
  assert.equal(abortDone, true);
  await promptPromise;
  await busy.close();
  await worker.close();
});

test("TC-OO7 a harness that advertises steering takes the interjection instead of a second prompt", async () => {
  const child = new EventEmitter();
  child.pid = 616162;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.written = [];
  const respond = (msg, result) =>
    queueMicrotask(() => child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`));
  child.stdin = {
    writable: true,
    write: (chunk) => {
      const msg = JSON.parse(String(chunk).trim());
      child.written.push(msg);
      if (msg.method === "initialize") return respond(msg, { protocolVersion: 1, _meta: { steering: { supported: true } } });
      if (msg.method === "authenticate") return respond(msg, {});
      if (msg.method === "session/new") return respond(msg, { sessionId: "ses_steer" });
      if (msg.method === "session/prompt") return; // hold the turn open
      if (msg.method === "_session/steering") return respond(msg, { outcome: "injected" });
      return respond(msg, {});
    },
    end: () => {},
  };
  child.kill = () => child.emit("exit", 0, null);

  const worker = createOpencodeWorker({
    bin: "opencode",
    session: "slack-steer-opencode",
    cwd: "/tmp",
    deps: { spawn: () => child },
  });
  await worker.state();
  assert.equal(worker.steerMode, "native", "the advertisement is read from initialize");
  worker.prompt({ text: "long" }).catch(() => {});
  await new Promise((r) => setTimeout(r, 20));
  const steer = await worker.steer({ text: "nudge" });
  assert.equal(steer, "steered");
  const steering = child.written.find((m) => m.method === "_session/steering");
  assert.equal(steering?.params?.prompt?.[0]?.text, "nudge");
  assert.equal(child.written.filter((m) => m.method === "session/prompt").length, 1, "no second prompt");
  child.stdout.emit("data", `${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel" })}\n`);
  await worker.close();
});
