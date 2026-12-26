import test from "node:test";
import assert from "node:assert/strict";
import { cronNext, parseCron } from "../src/domain/loops/cron.ts";
import { configureTimeZone } from "../src/domain/shared/time.ts";

configureTimeZone("Asia/Shanghai");
const at = (iso) => Date.parse(iso);
const next = (expr, iso) => cronNext(parseCron(expr), at(iso));
const iso = (ms) => new Date(ms).toISOString();

test("TC-CR1 a five-field expression accepts the documented grammar and refuses the rest", () => {
  assert.ok(parseCron("* * * * *"));
  assert.ok(parseCron("0 13 * * *"));
  assert.ok(parseCron("*/5 0-6 1,15 1-12 0-6"));
  assert.ok(parseCron("10-50/10 9 1 * 1"));
  assert.ok(parseCron("0 21 L * *"));
  assert.equal(parseCron("0 13 * *"), null);
  assert.equal(parseCron("0 0 13 * * *"), null);
  assert.equal(parseCron("60 * * * *"), null);
  assert.equal(parseCron("* 24 * * *"), null);
  assert.equal(parseCron("* * 0 * *"), null);
  assert.equal(parseCron("* * * 13 *"), null);
  assert.equal(parseCron("* * * * 8"), null);
  assert.equal(parseCron("* * * *"), null);
  assert.equal(parseCron("mon * * * *"), null);
  assert.equal(parseCron("*/0 * * * *"), null);
  assert.equal(parseCron("5-1 * * * *"), null);
  assert.equal(parseCron(""), null);
  assert.equal(parseCron(null), null);
});

test("TC-CR2 day and weekday are OR-ed only when both are restricted", () => {
  // 2026-12-01 is both the 1st and a Tuesday; 12-07 is the next Monday.
  const both = [];
  let cursor = at("2026-12-01T00:00:00+08:00");
  for (let i = 0; i < 6; i += 1) {
    cursor = cronNext(parseCron("0 9 1 * 1"), cursor);
    both.push(iso(cursor));
  }
  assert.deepEqual(both, [
    "2026-12-01T01:00:00.000Z",
    "2026-12-07T01:00:00.000Z",
    "2026-12-14T01:00:00.000Z",
    "2026-12-21T01:00:00.000Z",
    "2026-12-28T01:00:00.000Z",
    "2027-01-01T01:00:00.000Z",
  ]);
  assert.equal(iso(next("0 9 1 * *", "2026-12-02T00:00:00+08:00")), "2027-01-01T01:00:00.000Z");
  assert.equal(iso(next("0 9 * * 1", "2026-12-01T00:00:00+08:00")), "2026-12-07T01:00:00.000Z");
  assert.equal(iso(next("0 9 * * 7", "2026-12-01T00:00:00+08:00")), "2026-12-06T01:00:00.000Z");
});

test("TC-CR3 the next match is strictly after the anchor, in Asia/Shanghai", () => {
  assert.equal(next("0 13 * * *", "2026-11-07T14:00:00+08:00"), at("2026-11-08T13:00:00+08:00"));
  assert.equal(next("0 13 * * *", "2026-11-07T12:59:30+08:00"), at("2026-11-07T13:00:00+08:00"));
  assert.equal(next("0 13 * * *", "2026-11-07T13:00:07+08:00"), at("2026-11-08T13:00:00+08:00"));
  assert.equal(next("*/15 * * * *", "2026-11-07T13:00:07+08:00"), at("2026-11-07T13:15:00+08:00"));
  assert.equal(next("30 9 * * 1-5", "2026-11-07T13:00:00+08:00"), at("2026-11-09T09:30:00+08:00"));
});

test("TC-CR4 month, year and leap-day boundaries are skipped correctly", () => {
  assert.equal(next("0 0 1 3 *", "2026-11-07T00:00:00+08:00"), at("2027-03-01T00:00:00+08:00"));
  assert.equal(next("0 0 29 2 *", "2026-03-01T00:00:00+08:00"), at("2028-02-29T00:00:00+08:00"));
  assert.equal(next("0 0 31 12 *", "2026-11-07T00:00:00+08:00"), at("2026-12-31T00:00:00+08:00"));
});

test("TC-CR5 an expression that never matches answers POSITIVE_INFINITY", () => {
  assert.equal(
    cronNext(parseCron("0 0 30 2 *"), at("2026-11-07T00:00:00+08:00")),
    Number.POSITIVE_INFINITY,
  );
  assert.equal(cronNext(null, at("2026-11-07T00:00:00+08:00")), Number.POSITIVE_INFINITY);
  assert.equal(cronNext(parseCron("0 13 * * *"), Number.NaN), Number.POSITIVE_INFINITY);
});

test("TC-CR7 L is the last day of the month, in 31-, 30- and 28-day months and in a leap February", () => {
  const months = [];
  let cursor = at("2027-01-01T00:00:00+08:00");
  for (let i = 0; i < 4; i += 1) {
    cursor = cronNext(parseCron("0 21 L * *"), cursor);
    months.push(iso(cursor));
  }
  assert.deepEqual(months, [
    "2027-01-31T13:00:00.000Z",
    "2027-02-28T13:00:00.000Z",
    "2027-03-31T13:00:00.000Z",
    "2027-04-30T13:00:00.000Z",
  ]);
  assert.equal(iso(next("0 21 L * *", "2028-02-01T00:00:00+08:00")), "2028-02-29T13:00:00.000Z");
});

test("TC-CR8 L stands alone in the day field, and the OR rule survives it", () => {
  assert.equal(parseCron("1,L * * * *"), null);
  assert.equal(parseCron("L,1 * * * *"), null);
  assert.equal(parseCron("L-3 * * * *"), null);
  assert.equal(parseCron("LW * * * *"), null);
  assert.equal(parseCron("l * * * *"), null);
  assert.equal(parseCron("L * * * *"), null);
  assert.equal(parseCron("* * * L *"), null);
  assert.equal(parseCron("* * * * L"), null);
  assert.equal(iso(next("0 21 L 12 *", "2027-01-01T00:00:00+08:00")), "2027-12-31T13:00:00.000Z");
  // 2026-12-01 is a Tuesday, so L-with-Monday answers the Mondays and then the 31st.
  const both = [];
  let cursor = at("2026-12-01T00:00:00+08:00");
  for (let i = 0; i < 5; i += 1) {
    cursor = cronNext(parseCron("0 9 L * 1"), cursor);
    both.push(iso(cursor));
  }
  assert.deepEqual(both, [
    "2026-12-07T01:00:00.000Z",
    "2026-12-14T01:00:00.000Z",
    "2026-12-21T01:00:00.000Z",
    "2026-12-28T01:00:00.000Z",
    "2026-12-31T01:00:00.000Z",
  ]);
});

test("TC-CR9 L keeps its meaning across twelve consecutive months", () => {
  const days = [];
  let cursor = at("2027-01-01T00:00:00+08:00");
  for (let i = 0; i < 12; i += 1) {
    cursor = cronNext(parseCron("0 21 L * *"), cursor);
    days.push(iso(cursor).slice(8, 10));
  }
  assert.deepEqual(days, ["31", "28", "31", "30", "31", "30", "31", "31", "30", "31", "30", "31"]);
});

test("TC-CR10 every dialect the library knows stays outside the documented grammar", () => {
  for (const expr of [
    "0 9 LW * *",
    "0 9 15W * *",
    "0 9 * * 5L",
    "0 9 * * 0L",
    "0 9 * * 1#2",
    "0 21 * * * *",
    "*/30 * * * * *",
    "@daily",
    "@hourly",
    "5/15 * * * *",
    "0 9 ? * *",
  ]) {
    assert.equal(parseCron(expr), null, expr);
  }
});

test("TC-CR11 the parsed form belongs to the zone that built it", () => {
  const shanghai = iso(next("0 9 * * *", "2026-12-01T00:00:00+08:00"));
  configureTimeZone("America/New_York");
  const newYork = iso(next("0 9 * * *", "2026-12-01T00:00:00+08:00"));
  assert.notEqual(newYork, shanghai);
  assert.equal(newYork, "2026-12-01T14:00:00.000Z");
  configureTimeZone("Asia/Shanghai");
  assert.equal(iso(next("0 9 * * *", "2026-12-01T00:00:00+08:00")), shanghai);
});
