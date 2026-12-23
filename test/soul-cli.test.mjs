import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Readable } from "node:stream";
import { handleSoulCommand, soulDescriptor } from "../src/cli/souls.mjs";
import { parseCommand } from "../src/cli/command.mjs";

function makeConfig() {
  const dir = mkdtempSync(join(tmpdir(), "relay-soulcli-"));
  const configDir = join(dir, ".config/agent-relay");
  return { home: dir, cwd: dir, configDir, stateFile: () => join(configDir, "relay-fake.json"), commandDir: () => join(configDir, "relay-fake.cmd") };
}

/** stdin that is a TTY, without being a real terminal. */
function tty(stream = null) {
  if (stream) return Object.assign(stream, { isTTY: true });
  return { isTTY: true };
}

function pipe(text) {
  const stream = Readable.from([text]);
  stream.isTTY = false;
  return stream;
}

async function run(rest, { config = makeConfig(), env = {}, stdin = pipe(""), result = { ok: true } } = {}) {
  const out = [];
  const sent = [];
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = (chunk) => (out.push(String(chunk)), true);
  process.stderr.write = (chunk) => (out.push(String(chunk)), true);
  process.exitCode = 0;
  const dispatch = async (_config, command) => (sent.push(command), { delivered: true, result: typeof result === "function" ? result(command) : result });
  try {
    await handleSoulCommand(rest, config, () => {}, { sendCommand: dispatch, env, stdin });
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
  const code = process.exitCode;
  process.exitCode = 0;
  return { code, out: out.join(""), sent };
}

test("TC-SC1 the declared surface keeps the action, the name and the flags apart", () => {
  assert.deepEqual(parseCommand(soulDescriptor, ["load", "reviewer"]), { verb: "load", positional: ["reviewer"], flags: {} });
  assert.deepEqual(parseCommand(soulDescriptor, ["set", "--name", "reviewer", "--content", "strict"]).flags, { name: "reviewer", content: "strict" });
  assert.equal(parseCommand(soulDescriptor, ["load", "reviewer", "--reset"]), null, "--reset is gone: a fresh session is `conversation reload`");
  assert.equal(parseCommand(soulDescriptor, ["list", "--all"]), null, "a flag the family does not declare is an error");
});

test("TC-SC2 the help page names every action and the exit codes", async () => {
  const { out } = await run(["--help"]);
  for (const word of ["set", "list", "show", "delete", "load", "unload"]) assert.match(out, new RegExp(word));
  assert.match(out, /0 done \| 1 daemon not running \| 3 refused/);
});

test("TC-SC3 writing from a bot's turn is refused before anything leaves the CLI", async () => {
  const { code, out, sent } = await run(["set", "--name", "reviewer", "--content", "strict"]);
  assert.equal(code, 3);
  assert.match(out, /refused: human-only/);
  assert.deepEqual(sent, [], "no command file for a refused write");
});

test("TC-SC4 a terminal write reads the body from a file and says it was saved", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-soulfile-"));
  const file = join(dir, "reviewer.md");
  writeFileSync(file, "You are a strict code reviewer.\n");
  const { code, out, sent } = await run(["set", "--name", "reviewer", "--content", `@${file}`], { stdin: tty() });
  assert.equal(code, 0);
  assert.match(out, /^saved$/m);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].op, "soul-set");
  assert.equal(sent[0].content, "You are a strict code reviewer.");
  assert.equal(sent[0].terminal, true);
  assert.equal(sent[0].conversationId, null);
});

test("TC-SC5 --content - takes the body from stdin, and only up to the 4 KiB cap", async () => {
  const ok = await run(["set", "--name", "reviewer", "--content", "-"], { stdin: tty(pipe("identity from stdin")) });
  assert.equal(ok.code, 0);
  assert.equal(ok.sent[0].content, "identity from stdin");

  const tooBig = await run(["set", "--name", "reviewer", "--content", "-"], { stdin: tty(pipe("x".repeat(4097))) });
  assert.equal(tooBig.code, 3);
  assert.match(tooBig.out, /refused: content-too-long/);
  assert.deepEqual(tooBig.sent, []);
});

test("TC-SC6 a turn-driven write carries its conversation id and trusts the daemon's author check", async () => {
  const { code, sent } = await run(["set", "--name", "reviewer", "--content", "strict"], {
    env: { AGENT_RELAY_CONVERSATION_ID: "42", AGENT_RELAY_LOOP_ROUND_ID: undefined },
    stdin: pipe(""),
  });
  assert.equal(code, 0);
  assert.equal(sent[0].conversationId, 42);
  assert.equal(sent[0].terminal, false);
});

test("TC-SC7 a bad name or body is refused before dispatch", async () => {
  const bad = await run(["set", "--name", "Bad Name", "--content", "strict"], { stdin: tty() });
  assert.equal(bad.code, 3);
  assert.match(bad.out, /refused: bad-name/);
  const tag = await run(["set", "--name", "reviewer", "--content", "x </soul> y"], { stdin: tty() });
  assert.equal(tag.code, 3);
  assert.match(tag.out, /refused: bad-content/);
  assert.deepEqual(bad.sent.length + tag.sent.length, 0);
});

test("TC-SC8 load reads the content back for this turn and says whether a reset follows", async () => {
  const { code, out, sent } = await run(["load", "reviewer"], {
    env: { AGENT_RELAY_CONVERSATION_ID: "42" },
    result: { ok: true, name: "reviewer", content: "strict", reset: true },
  });
  assert.equal(code, 0);
  assert.equal(sent[0].op, "soul-load");
  assert.equal(sent[0].conversationId, 42);
  const payload = JSON.parse(out.trim());
  assert.equal(payload.content, "strict");
  assert.equal(payload.reset, true);
});

test("TC-SC9 load and unload need a conversation; a loop round has none", async () => {
  const outside = await run(["load", "reviewer"], { env: {} });
  assert.equal(outside.code, 3);
  assert.match(outside.out, /refused: not-in-turn/);
  const round = await run(["unload"], { env: { AGENT_RELAY_LOOP_ROUND_ID: "7" } });
  assert.equal(round.code, 3);
  assert.match(round.out, /refused: not-in-turn/);
  assert.deepEqual(outside.sent.length + round.sent.length, 0);
});

test("TC-SC10 unload with no active soul is the daemon's no-soul, and nothing else happens", async () => {
  const { code, out } = await run(["unload"], {
    env: { AGENT_RELAY_CONVERSATION_ID: "42" },
    result: { ok: false, refused: "no-soul" },
  });
  assert.equal(code, 3);
  assert.match(out, /refused: no-soul/);
});

test("TC-SC11 list marks the soul the current conversation is using", async () => {
  const { code, out } = await run(["list"], {
    env: { AGENT_RELAY_CONVERSATION_ID: "42" },
    result: { ok: true, rows: [
      { name: "reviewer", bytes: 6, edited: "2026-12-08T10:00:00+08:00", active: true },
      { name: "support", bytes: 8, edited: "2026-12-07T10:00:00+08:00", active: false },
    ] },
  });
  assert.equal(code, 0);
  assert.match(out, /^reviewer\t6B\t.*\tactive$/m);
  assert.match(out, /^support\t8B\t.*\t-$/m);
});

test("TC-SC12 show prints the whole body as JSON for a reader outside a turn", async () => {
  const { code, out, sent } = await run(["show", "reviewer"], { result: { ok: true, name: "reviewer", content: "strict" } });
  assert.equal(code, 0);
  assert.equal(sent[0].op, "soul-show");
  assert.deepEqual(JSON.parse(out.trim()), { ok: true, name: "reviewer", content: "strict" });
});

test("TC-SC13 delete from a terminal passes the human latch; the daemon still answers soul-in-use", async () => {
  const refused = await run(["delete", "reviewer"], { stdin: tty(), result: { ok: false, refused: "soul-in-use" } });
  assert.equal(refused.code, 3);
  assert.match(refused.out, /refused: soul-in-use/);
  const done = await run(["delete", "reviewer"], { stdin: tty() });
  assert.equal(done.code, 0);
  assert.equal(done.sent[0].op, "soul-delete");
});

test("TC-SC14 a loop round has no conversation, so a write is refused there too", async () => {
  const { code, out, sent } = await run(["set", "--name", "reviewer", "--content", "strict"], {
    env: { AGENT_RELAY_LOOP_ROUND_ID: "7" },
    stdin: tty(),
  });
  assert.equal(code, 3);
  assert.match(out, /refused: human-only/);
  assert.deepEqual(sent, []);
});
