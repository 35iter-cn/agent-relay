import test from "node:test";
import assert from "node:assert/strict";
import { unquoteMentions } from "../src/adapters/slack/mentions.ts";

test("a native mention is already the wire format", () => {
  assert.equal(unquoteMentions("<@UPI12345> got it"), "<@UPI12345> got it");
  assert.equal(
    unquoteMentions("conclusion first, then <@UPI12345> add a line"),
    "conclusion first, then <@UPI12345> add a line",
  );
  assert.equal(unquoteMentions("<@UPI12345|pi> got it"), "<@UPI12345|pi> got it");
});

test("the old @name:id dialect is no longer an address", () => {
  assert.equal(unquoteMentions("@pi:UPI12345 got it"), "@pi:UPI12345 got it");
  assert.equal(unquoteMentions("@grok:UGROK12 look"), "@grok:UGROK12 look");
});

test("an inline span that is only a mention loses its backticks", () => {
  assert.equal(unquoteMentions("`<@UPI12345>` was promoted"), "<@UPI12345> was promoted");
  assert.equal(
    unquoteMentions("look at ``<@UPI12345>`` before speaking"),
    "look at <@UPI12345> before speaking",
  );
  assert.equal(unquoteMentions("`<@UPI12345|pi>` was promoted"), "<@UPI12345|pi> was promoted");
});

test("a span with other text around the mention stays byte for byte", () => {
  assert.equal(
    unquoteMentions("`look at <@UPI12345> here` got it"),
    "`look at <@UPI12345> here` got it",
  );
  assert.equal(unquoteMentions("`code` and <@UPI12345>"), "`code` and <@UPI12345>");
});

test("fenced blocks are never touched", () => {
  const fenced = "```\n<@UPI12345>\n```";
  assert.equal(unquoteMentions(fenced), fenced);
  const tilde = "~~~\n<@UPI12345>\n~~~";
  assert.equal(unquoteMentions(tilde), tilde);
});

test("a mention that is already a tag is never double-wrapped", () => {
  assert.equal(unquoteMentions("<@UPI12345> got it"), "<@UPI12345> got it");
});
