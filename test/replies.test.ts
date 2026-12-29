import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MESSAGES, messageText, replyText } from "../src/domain/replies.ts";
import { configureTimeZone, localIso } from "../src/domain/shared/time.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const HEAD = /^[EN]\d{4}:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} /;

const walkTs = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walkTs(full) : name.endsWith(".ts") ? [full] : [];
  });

configureTimeZone("Asia/Shanghai");
const AT = Date.parse("2026-12-04T01:12:33Z");

test("TC-REPLY1 the table holds the codes the runtime can say", () => {
  assert.deepEqual(Object.keys(MESSAGES).sort(), [
    "E1001",
    "E1002",
    "E1003",
    "E2001",
    "E2002",
    "E3001",
    "E3002",
    "E3003",
    "E4001",
    "E4002",
    "E4003",
    "E5001",
    "E5002",
    "E6001",
    "N1001",
    "N1002",
    "N1003",
    "N2001",
    "N2002",
    "N3001",
    "N3002",
    "N4001",
    "N5001",
    "N9000",
  ]);
  assert.equal(new Set(Object.keys(MESSAGES)).size, 24);
});

test("TC-REPLY2 every head is code, local time with an offset, and one short sentence", () => {
  for (const code of Object.keys(MESSAGES)) {
    const text = messageText(code, AT);
    assert.match(text, HEAD, `${code} head`);
    assert.match(
      text,
      new RegExp(`^${code}:2026-12-04T09:12:33\\+08:00 `),
      `${code} uses the relay zone`,
    );
    assert.doesNotMatch(text, /\p{Extended_Pictographic}/u, `${code} carries no emoji`);
    assert.doesNotMatch(text, /📣/, `${code} carries no horn`);
  }
});

test("TC-REPLY3 a body is one short sentence without variables, paths, commands or ids", () => {
  for (const [code, body] of Object.entries(MESSAGES)) {
    const text = body();
    assert.ok(
      Array.from(text).length <= 20,
      `${code} body is ${Array.from(text).length} chars: ${text}`,
    );
    assert.doesNotMatch(text, /[{}`/\\]/, `${code} has no template, backtick, slash or path`);
    assert.doesNotMatch(
      text,
      /job-|th-|slack-|--|agent-relay|http/i,
      `${code} names no id or command`,
    );
  }
});

test("TC-REPLY4 every code in the table is used by a caller", () => {
  const read = (name) => readFileSync(join(ROOT, name), "utf8");
  const sources = [
    ...walkTs(join(ROOT, "src/application")).map((file) => readFileSync(file, "utf8")),
    read("src/adapters/slack/platform.ts"),
    read("src/adapters/slack/platform-hops.ts"),
    read("src/adapters/cli/commands/notices.ts"),
  ].join("\n");
  for (const code of Object.keys(MESSAGES)) {
    assert.equal(sources.includes(`"${code}"`), true, `${code} has a call site`);
  }
});

test("TC-REPLY5 no code leaks the old marker or a second time", () => {
  const read = (name) => readFileSync(join(ROOT, name), "utf8");
  const sources = [
    ...walkTs(join(ROOT, "src/application")).map((file) => readFileSync(file, "utf8")),
    read("src/adapters/cli/commands/notices.ts"),
    read("src/application/services/notice.ts"),
    read("src/domain/notices/title.ts"),
  ].join("\n");
  assert.equal(sources.includes("[no output]"), false);
  assert.equal(sources.includes("📣📣📣"), false);
  assert.equal(sources.includes("NOTICE_TITLES"), false);
  for (const code of Object.keys(MESSAGES)) {
    const text = messageText(code, AT);
    assert.equal((text.match(/\d{4}-\d{2}-\d{2}T/g) ?? []).length, 1, `${code} has one timestamp`);
  }
});

test("TC-REPLY6 the same code twice is told apart by its time", () => {
  const first = messageText("N3001", AT);
  const later = messageText("N3001", AT + 1_000);
  assert.notEqual(first, later);
  assert.match(later, /2026-12-04T09:12:34\+08:00/);
});

test("TC-REPLY7 an unknown code throws instead of posting a guess", () => {
  assert.throws(() => messageText("E9999", AT), /unknown code E9999/);
  assert.throws(() => messageText("", AT), /unknown code/);
});

test("TC-REPLY8 the reply alias is the one renderer and N9000 takes the sender's title", () => {
  assert.equal(replyText, messageText);
  assert.match(messageText("N9000", AT, { title: "work hours" }), / work hours$/);
  assert.match(messageText("N9000", AT), / External notice$/);
});

test("TC-REPLY9 localIso writes a numeric offset, never Z", () => {
  assert.equal(localIso(AT), "2026-12-04T09:12:33+08:00");
  configureTimeZone("UTC");
  assert.equal(localIso(AT), "2026-12-04T01:12:33+00:00");
  configureTimeZone("Asia/Shanghai");
});
