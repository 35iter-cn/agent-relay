import test from "node:test";
import assert from "node:assert/strict";
import {
  flattenTables,
  normalizeSlackMarkdown,
  splitTables,
} from "../src/adapters/slack/presenter.ts";

test("TC-MD1 a github table becomes a bullet per data row", () => {
  const input = [
    "| field | value |",
    "| --- | --- |",
    "| protocol | UDP |",
    "| external port | 41641 |",
    "",
    "Just save it.",
  ].join("\n");
  assert.equal(
    flattenTables(input),
    ["- **protocol**: UDP", "- **external port**: 41641", "", "Just save it."].join("\n"),
  );
});

test("TC-MD2 three columns keep their order and drop the header", () => {
  const input = ["a | b | c", "--- | --- | ---", "1 | 2 | 3"].join("\n");
  assert.equal(flattenTables(input), "- **1**: 2 · 3");
});

test("TC-MD3 text around the table survives verbatim", () => {
  const input = [
    "Once inside: Apps → Advanced NAT settings",
    "",
    "|field|value|",
    "|:---|:---:|",
    "|protocol|UDP|",
    "",
    "- first item",
  ].join("\n");
  assert.equal(
    flattenTables(input),
    [
      "Once inside: Apps → Advanced NAT settings",
      "",
      "- **protocol**: UDP",
      "",
      "- first item",
    ].join("\n"),
  );
});

test("TC-MD4 a fence keeps its pipes untouched", () => {
  const input = ["```", "| field | value |", "| --- | --- |", "| a | b |", "```"].join("\n");
  assert.equal(flattenTables(input), input);
});

test("TC-MD5 a pipe line without a separator is not a table", () => {
  const input = ["a | b", "c | d"].join("\n");
  assert.equal(flattenTables(input), input);
  assert.equal(flattenTables("no pipes here"), "no pipes here");
  assert.equal(flattenTables(""), "");
});

test("TC-MD6 a table is split into its own segment with the header as the first row", () => {
  const input = [
    "Notes",
    "",
    "| field | value |",
    "| --- | --- |",
    "| protocol | UDP |",
    "| port | 41641 |",
    "",
    "Wrap-up",
  ].join("\n");
  assert.deepEqual(splitTables(input), [
    { type: "text", text: "Notes" },
    {
      type: "table",
      rows: [
        ["field", "value"],
        ["protocol", "UDP"],
        ["port", "41641"],
      ],
    },
    { type: "text", text: "Wrap-up" },
  ]);
});

test("TC-MD7 a fenced table stays inside its text segment", () => {
  const input = ["```", "| a | b |", "| --- | --- |", "```"].join("\n");
  assert.deepEqual(splitTables(input), [{ type: "text", text: input }]);
});

test("TC-MD8 slack normalization puts the blank line after a table, not before it", () => {
  const table = "| column | value |\n|---|---|\n| a | 1 |";
  assert.equal(
    normalizeSlackMarkdown(`before\n${table}\nafter body`),
    `before\n${table}\n\nafter body`,
  );
  assert.equal(
    normalizeSlackMarkdown(`before\n${table}\n\nafter body`),
    `before\n${table}\n\nafter body`,
    "an existing blank line is not doubled",
  );
  assert.equal(
    normalizeSlackMarkdown(`before\n${table}`),
    `before\n${table}`,
    "a table at the end needs nothing",
  );
  assert.equal(
    normalizeSlackMarkdown("```\n| a | b |\n|---|---|\ntail\n```"),
    "```\n| a | b |\n|---|---|\ntail\n```",
    "a fence is opaque",
  );
});

test("TC-MD9 a bare url, a code span and a code fence are handed to Slack untouched", () => {
  for (const source of [
    "see https://example.com/x. then",
    "`MessageSource.App`",
    "`git ls-remote http://192.0.2.10:2222/example/repo.git` fails outright",
    "[text](https://example.com/x)",
  ]) {
    assert.equal(normalizeSlackMarkdown(source), source);
  }
});
