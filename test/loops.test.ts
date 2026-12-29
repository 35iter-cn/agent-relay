import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  MAX_LOOPS,
  activeLoopCount,
  isLoopId,
  loopIdForSlug,
  nextLoopId,
  validateBotId,
  validateLoopTitle,
  validateSchedule,
  validateSlug,
} from "../src/domain/loops/model.ts";
import { canonicalPromptPath, loopDir } from "../src/adapters/persistence/prompt-files.ts";
import { createLoop } from "../src/domain/loops/model.ts";
import {
  MAX_PROMPT_FILE_BYTES,
  resolveLoopPrompt,
  validateLoopPrompt,
  validatePromptFile,
} from "../src/adapters/persistence/prompt-files.ts";
import {
  loopDueAt,
  loopLateMs,
  roundSkipReason,
  roundsInLastHour,
} from "../src/domain/loops/schedule.ts";
import { roundKeyFor, roundTitle, truncateOutput } from "../src/domain/loops/round.ts";
import {
  appendRound,
  findRound,
  listRounds,
  loopHistoryFile,
  pruneHistory,
  readRoundLines,
} from "../src/adapters/persistence/loop-history.ts";
import { configureTimeZone } from "../src/domain/shared/time.ts";

configureTimeZone("Asia/Shanghai");
const nowIso = () => new Date().toISOString();

test("TC-LP1 a loop without a cron expression is refused, and the retired schedules are not schedules", () => {
  assert.equal(validateSchedule({}), "cron-required");
  assert.equal(validateSchedule({ cron: "  " }), "cron-required");
  assert.equal(validateSchedule({ every: "30m" }), "cron-required");
  assert.equal(validateSchedule({ at: nowIso() }), "cron-required");
  assert.equal(validateSchedule({ every: "30m", cron: "0 13 * * *" }), null);
});

test("TC-LP2 a loop's prompt is the file at its id's directory, and a missing or empty one is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-canon-"));
  const id = "intake-slack";
  assert.equal(loopDir(dir, id), join(dir, "prompts", "loops", id));
  assert.equal(canonicalPromptPath(dir, id), join(dir, "prompts", "loops", id, "prompt.md"));
  assert.equal(validateLoopPrompt({ id, configDir: dir }), "prompt-file-missing");
  mkdirSync(loopDir(dir, id), { recursive: true });
  writeFileSync(canonicalPromptPath(dir, id), "  \n");
  assert.equal(validateLoopPrompt({ id, configDir: dir }), "empty-prompt");
  writeFileSync(canonicalPromptPath(dir, id), "check CI\n");
  assert.equal(validateLoopPrompt({ id, configDir: dir }), null);
  assert.equal(validateLoopPrompt({ id: "other-slack", configDir: dir }), "prompt-file-missing");
  assert.equal(validateLoopPrompt({ id: "not-a-loop", configDir: dir }), "bad-loop-id");
});

test("TC-LP3 ids carry the platform and continue from the highest sequence", () => {
  const loops = { "loop-slack-2": {}, "loop-slack-7": {}, "loop-probe-1": {} };
  assert.equal(nextLoopId(loops), "loop-slack-8");
  assert.equal(isLoopId("loop-slack-7"), true);
  assert.equal(isLoopId("loop-7"), false);
  assert.equal(isLoopId("loop-other-12"), false, "only the slack numeric form is a loop id");
  assert.equal(isLoopId("loop-slack-12"), true);
  assert.equal(isLoopId("loop-slack-x"), false);
  assert.equal(activeLoopCount({ ...loops, "loop-slack-3": { state: "deleted" } }), 3);
  assert.equal(MAX_LOOPS, 20);
});

test("TC-LP4 a new loop is armed with no runs and a fresh counter", () => {
  const loop = createLoop({
    id: "loop-slack-1",
    configDir: "/cfg",
    cron: "*/30 * * * *",
    nowIso: "2026-11-06T00:00:00.000Z",
    createdBy: "k",
  });
  assert.equal(loop.prompt, "", "the text lives in the file, never in the row");
  assert.equal(loop.promptFile, "/cfg/prompts/loops/loop-slack-1/prompt.md");
  assert.equal(loop.state, "armed");
  assert.equal(loop.lastRound, 0);
  assert.equal(loop.failStreak, 0);
  assert.equal(loop.lastRunAt, null);
  assert.equal(loop.lastSkipAt, null);
  assert.equal(
    "thread" in loop,
    false,
    "a loop has no thread flag: rounds stay at the channel top",
  );
});

test("TC-LP5 the first due point is the first cron match after createdAt, later ones after lastRunAt", () => {
  const base = { cron: "*/30 * * * *", createdAt: "2026-11-06T00:00:00.000Z" };
  assert.equal(loopDueAt(base), Date.parse("2026-11-06T00:30:00.000Z"));
  assert.equal(
    loopDueAt({ ...base, lastRunAt: "2026-11-06T00:40:00.000Z" }),
    Date.parse("2026-11-06T01:00:00.000Z"),
  );
  assert.equal(loopDueAt({ ...base, createdAt: "broken" }), Number.POSITIVE_INFINITY);
  assert.equal(
    loopLateMs(
      { ...base, lastRunAt: "2026-11-06T00:00:00.000Z" },
      Date.parse("2026-11-06T00:35:00.000Z"),
    ),
    300_000,
  );
});

test("TC-LP16 a trigger that arrives while the previous round runs is dropped, not caught up", () => {
  const base = {
    cron: "*/30 * * * *",
    createdAt: "2026-11-13T13:00:00.000Z",
    lastRunAt: "2026-11-13T13:00:14.000Z",
  };
  assert.equal(loopDueAt(base), Date.parse("2026-11-13T13:30:00.000Z"));
  const dropped = { ...base, lastSkipAt: "2026-11-13T13:30:00.000Z" };
  assert.equal(
    loopDueAt(dropped),
    Date.parse("2026-11-13T14:00:00.000Z"),
    "the round ends at 13:59:10, the next one is 14:00, not now",
  );
  assert.equal(
    loopDueAt({ ...dropped, lastSkipAt: "2026-11-13T14:00:00.000Z" }),
    Date.parse("2026-11-13T14:30:00.000Z"),
  );
});

test("TC-LP17 the anchor is the last run, pushed forward by a dropped trigger and never pulled back", () => {
  const loop = {
    cron: "0 * * * *",
    createdAt: "2026-11-13T09:00:00.000Z",
    lastRunAt: "2026-11-13T09:30:00.000Z",
    lastSkipAt: "2026-11-13T11:45:00.000Z",
  };
  assert.equal(loopDueAt(loop), Date.parse("2026-11-13T12:00:00.000Z"));
  assert.equal(
    loopDueAt({ ...loop, lastRunAt: "2026-11-13T12:30:00.000Z" }),
    Date.parse("2026-11-13T13:00:00.000Z"),
    "a later run overrides an old drop",
  );
  assert.equal(
    loopDueAt({ ...loop, lastRunAt: null, lastSkipAt: null }),
    Date.parse("2026-11-13T10:00:00.000Z"),
  );
  assert.equal(
    loopDueAt({
      ...loop,
      lastRunAt: "2026-11-13T10:30:00.000Z",
      lastSkipAt: "2026-11-13T09:45:00.000Z",
    }),
    Date.parse("2026-11-13T11:00:00.000Z"),
    "a drop older than the last run changes nothing",
  );
});

test("TC-LP6 a tick skips on state, schedule, a running round, the worker ceiling and the hourly budget", () => {
  const due = { state: "armed", cron: "*/10 * * * *", createdAt: "2026-11-06T00:00:00.000Z" };
  const nowMs = Date.parse("2026-11-06T01:00:00.000Z");
  assert.equal(roundSkipReason({ loop: due, nowMs }), null);
  assert.equal(roundSkipReason({ loop: { ...due, state: "paused" }, nowMs }), "state");
  assert.equal(
    roundSkipReason({ loop: { ...due, createdAt: "2026-11-06T01:00:00.000Z" }, nowMs }),
    "not-due",
  );
  assert.equal(roundSkipReason({ loop: due, nowMs, openJob: { id: "job-1" } }), "busy");
  assert.equal(roundSkipReason({ loop: due, nowMs, running: 5, maxWorkers: 5 }), "workers");
  assert.equal(roundSkipReason({ loop: due, nowMs, roundsLastHour: 20 }), "throttled");
  const stamps = [
    "2026-11-06T00:30:00.000Z",
    "2026-11-06T00:30:00.000Z",
    "2026-11-05T22:00:00.000Z",
  ];
  assert.equal(roundsInLastHour(stamps, nowMs), 2);
});

test("TC-LP7 a round key is derived from the loop id and the round number", () => {
  assert.equal(roundKeyFor("loop-slack-3", 12), "loop-slack-3-r12");
  assert.equal(roundTitle({ id: "loop-slack-3" }, 12), "loop-slack-3 · round 12");
  assert.equal(
    roundTitle({ id: "loop-slack-3", title: "daily briefing" }, 12),
    "daily briefing · round 12",
  );
  assert.equal(truncateOutput("abc"), "abc");
  const big = "x".repeat(20_000);
  assert.ok(Buffer.byteLength(truncateOutput(big)) <= 32 * 1024);
});

test("TC-LP10 cron is the only schedule, and the expression must fire", () => {
  assert.equal(validateSchedule({ cron: "0 13 * * *" }), null);
  assert.equal(validateSchedule({ cron: "*/5 9-18 * * 1-5" }), null);
  assert.equal(validateSchedule({ cron: "bad" }), "bad-cron");
  assert.equal(validateSchedule({ cron: "0 0 30 2 *", nowMs: Date.now() }), "never-fires");
  assert.equal(validateSchedule({ cron: "" }), "cron-required");
  assert.equal(validateSchedule({ cron: "0 13 * *" }), "bad-cron");
});

test("TC-LP11 a cron loop carries its expression and anchors the next match on the last run", () => {
  const loop = createLoop({
    id: "loop-slack-1",
    prompt: "p",
    cron: "0 13 * * *",
    nowIso: "2026-11-06T05:00:00.000Z",
  });
  assert.equal(loop.cron, "0 13 * * *");
  assert.equal(loop.every, undefined, "the retired every field is not written");
  assert.equal(loop.at, undefined, "the retired at field is not written");
  assert.equal(loopDueAt(loop), Date.parse("2026-11-07T05:00:00.000Z"));
  assert.equal(
    loopDueAt({ ...loop, lastRunAt: "2026-11-07T05:00:07.000Z" }),
    Date.parse("2026-11-08T05:00:00.000Z"),
  );
  assert.equal(
    loopDueAt({ ...loop, lastRunAt: "2026-11-07T02:00:00.000Z" }),
    Date.parse("2026-11-07T05:00:00.000Z"),
  );
  assert.equal(loopDueAt({ ...loop, cron: "not a cron" }), Number.POSITIVE_INFINITY);
  assert.equal(
    loopDueAt({ ...loop, cron: null }),
    Number.POSITIVE_INFINITY,
    "a record without a cron expression is never scheduled instead of running at a wrong time",
  );
});

test("TC-LP9 history appends, reads back newest first, finds a run and keeps the tail only", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-loops-"));
  for (let round = 1; round <= 3; round += 1) {
    appendRound(dir, "loop-slack-1", {
      runId: `loop-slack-1-r${round}`,
      outcome: "ok",
      at: `2026-11-06T00:0${round}:00.000Z`,
      output: `out${round}`,
    });
  }
  assert.equal(readRoundLines(loopHistoryFile(dir, "loop-slack-1")).length, 3);
  assert.deepEqual(
    listRounds(dir, "loop-slack-1", { limit: 2 }).map((round) => round.runId),
    ["loop-slack-1-r3", "loop-slack-1-r2"],
  );
  assert.equal(findRound(dir, "loop-slack-1-r2").output, "out2");
  writeFileSync(
    loopHistoryFile(dir, "loop-slack-1"),
    `${readFileSync(loopHistoryFile(dir, "loop-slack-1"), "utf8")}{"broken\n`,
  );
  assert.equal(readRoundLines(loopHistoryFile(dir, "loop-slack-1")).length, 3);
  pruneHistory(dir, Date.parse("2026-11-06T00:05:00.000Z"), { maxRounds: 1 });
  assert.deepEqual(
    listRounds(dir, "loop-slack-1").map((round) => round.runId),
    ["loop-slack-1-r3"],
  );
});

test("TC-LP12 a slug turns the id into a readable handle, and only the slack forms parse", () => {
  assert.equal(loopIdForSlug("intake"), "intake-slack");
  assert.equal(loopIdForSlug("intake-"), "");
  assert.equal(isLoopId("intake-slack"), true);
  assert.equal(
    isLoopId("media-archive-other"),
    false,
    "a slug that does not end in -slack is not a loop id",
  );
  assert.equal(isLoopId("intake"), false);
  assert.equal(isLoopId("intake-slack-r3"), false);
  assert.equal(validateSlug("intake"), null);
  assert.equal(validateSlug("media-archive"), null);
  assert.equal(validateSlug("Intake"), "bad-slug");
  assert.equal(validateSlug("intake-"), "bad-slug");
  assert.equal(validateSlug("loop"), "bad-slug");
  assert.equal(validateSlug(""), "bad-slug");
});

test("TC-LP13 the round reads the prompt file each time, and refuses an unreadable, empty or oversized one", () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-prompts-"));
  const file = join(dir, "prompt.md");
  writeFileSync(file, "  check CI  \n");
  assert.deepEqual(resolveLoopPrompt(file), { text: "check CI" });
  writeFileSync(file, "new rules");
  assert.deepEqual(
    resolveLoopPrompt(file),
    { text: "new rules" },
    "the round reads the file, not a stored copy",
  );
  writeFileSync(file, "   \n");
  assert.deepEqual(resolveLoopPrompt(file), { error: "empty-prompt" });
  writeFileSync(file, "x".repeat(MAX_PROMPT_FILE_BYTES + 1));
  assert.deepEqual(resolveLoopPrompt(file), { error: "prompt-too-long" });
  assert.deepEqual(resolveLoopPrompt(join(dir, "gone.md")), { error: "prompt-unreadable" });
  assert.equal(validatePromptFile(join(dir, "gone.md")), "prompt-file-missing");
  assert.equal(validatePromptFile(dir), "prompt-file-not-file");
  assert.equal(validatePromptFile(""), "empty-prompt-file");
});

test("TC-LP18 a bot id has to be a shape before anyone asks whether that bot exists", () => {
  assert.equal(validateBotId(""), "bot-required");
  assert.equal(validateBotId("   "), "bot-required");
  assert.equal(validateBotId("Not A Bot"), "bad-bot");
  assert.equal(validateBotId("opencode"), null);
  assert.equal(validateBotId(" omp "), null, "trimmed, so a padded id is still the same bot");
  assert.equal(validateBotId("pi"), null);
});

test("TC-LP15 a loop carries a readable title, bounded and cleared by the caller", () => {
  assert.equal(validateLoopTitle(null), null);
  assert.equal(validateLoopTitle("  "), null, "blank means no title, not an empty one");
  assert.equal(validateLoopTitle("daily briefing"), null);
  assert.equal(
    validateLoopTitle("x".repeat(78)),
    null,
    "78 bytes fit under the eighty-byte ceiling",
  );
  assert.equal(validateLoopTitle("x".repeat(81)), "title-too-long");

  const loop = createLoop({
    id: "daily-briefing-slack",
    prompt: "run a round",
    every: "24h",
    title: " daily briefing ",
    nowIso: "2026-11-10T00:00:00.000Z",
  });
  assert.equal(loop.title, "daily briefing", "the stored title is trimmed");
  const bare = createLoop({
    id: "intake-slack",
    prompt: "scan a round",
    every: "30m",
    nowIso: "2026-11-10T00:00:00.000Z",
  });
  assert.equal(
    bare.title,
    null,
    "a loop without a title stores null and falls back to its id at render time",
  );
});
