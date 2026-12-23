import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { conversationDescriptor, handleConversationCommand } from "../src/cli/conversations.mjs";
import { parseCommand } from "../src/cli/command.mjs";

function makeConfig() {
  const dir = mkdtempSync(join(tmpdir(), "relay-convcli-"));
  const configDir = join(dir, ".config/agent-relay");
  return { home: dir, cwd: dir, configDir, stateFile: () => join(configDir, "relay-fake.json"), commandDir: () => join(configDir, "relay-fake.cmd") };
}

async function run(rest, { config = makeConfig(), env = {}, result = { ok: true } } = {}) {
  const out = [];
  const sent = [];
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = (chunk) => (out.push(String(chunk)), true);
  process.stderr.write = (chunk) => (out.push(String(chunk)), true);
  process.exitCode = 0;
  const dispatch = async (_config, command) => (sent.push(command), { delivered: true, result: typeof result === "function" ? result(command) : result });
  try {
    await handleConversationCommand(rest, config, () => {}, { sendCommand: dispatch, env });
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  const code = process.exitCode;
  process.exitCode = 0;
  return { code, out: out.join(""), sent };
}

const IN_TURN = { AGENT_RELAY_CONVERSATION_ID: "810" };

test("TC-CV6 the declared surface is two actions and no flags at all", () => {
  assert.deepEqual(parseCommand(conversationDescriptor, ["reload"]), { verb: "reload", positional: [], flags: {} });
  assert.deepEqual(parseCommand(conversationDescriptor, ["status"]), { verb: "status", positional: [], flags: {} });
  assert.equal(parseCommand(conversationDescriptor, ["reload", "--now"]), null, "a flag the family does not declare is an error");
});

test("TC-CV7 the help page names both actions, the timing and the exit codes", async () => {
  const { out } = await run(["--help"]);
  for (const word of ["conversation reload", "conversation status"]) assert.match(out, new RegExp(word.replace(" ", "\\s")));
  assert.match(out, /next message/);
  assert.match(out, /0 done \| 1 daemon not running \| 3 refused/);
});

test("TC-CV8 with no conversation there is nothing to reload: refused before anything is sent", async () => {
  const { code, out, sent } = await run(["reload"], { env: {} });
  assert.equal(code, 3);
  assert.match(out, /refused: not-in-turn/);
  assert.deepEqual(sent, [], "no command file for a refused reload");
});

test("TC-CV9 reload reports the session it drops and when it lands; status reports the row", async () => {
  const reload = await run(["reload"], {
    env: IN_TURN,
    result: { ok: true, op: "conversation-reload", conversation: 810, session: "sess-old", takesEffect: "next-message" },
  });
  assert.equal(reload.code, 0);
  assert.equal(reload.sent[0].op, "conversation-reload");
  assert.equal(reload.sent[0].conversationId, 810);
  assert.deepEqual(JSON.parse(reload.out), { ok: true, conversation: 810, session: "sess-old", takesEffect: "next-message" });

  const cold = await run(["reload"], { env: IN_TURN, result: { ok: true, conversation: 810, session: null, takesEffect: "next-message" } });
  assert.equal(JSON.parse(cold.out).session, null, "a conversation that was already cold says so");

  const status = await run(["status"], {
    env: IN_TURN,
    result: { ok: true, op: "conversation-status", conversation: 810, agent_session_id: "sess-old", reset_pending: true, soul: "reviewer" },
  });
  assert.equal(status.sent[0].op, "conversation-status");
  assert.deepEqual(JSON.parse(status.out), {
    ok: true,
    conversation: 810,
    agent_session_id: "sess-old",
    reset_pending: true,
    soul: "reviewer",
  });
});

test("TC-CV10 a refusal from the daemon surfaces as the reason, not as a receipt", async () => {
  const { code, out, sent } = await run(["reload"], { env: IN_TURN, result: { ok: false, refused: "human-only" } });
  assert.equal(code, 3);
  assert.match(out, /refused: human-only/);
  assert.equal(sent.length, 1, "the CLI asks anyway; the daemon is the one that checks the author");
});