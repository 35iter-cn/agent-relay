import test from "node:test";
import assert from "node:assert/strict";
import { unquoteMentions } from "../src/platforms/shared/mentions.mjs";

test("a native mention is already the wire format", () => {
  assert.equal(unquoteMentions("<@UPI12345> 收"), "<@UPI12345> 收");
  assert.equal(unquoteMentions("先说结论，然后 <@UPI12345> 你补一句"), "先说结论，然后 <@UPI12345> 你补一句");
  assert.equal(unquoteMentions("<@UPI12345|pi> 收"), "<@UPI12345|pi> 收");
});

test("the old @name:id dialect is no longer an address", () => {
  assert.equal(unquoteMentions("@pi:UPI12345 收"), "@pi:UPI12345 收");
  assert.equal(unquoteMentions("@grok:UGROK12 你看"), "@grok:UGROK12 你看");
});

test("an inline span that is only a mention loses its backticks", () => {
  assert.equal(unquoteMentions("`<@UPI12345>` 升成了"), "<@UPI12345> 升成了");
  assert.equal(unquoteMentions("先看 ``<@UPI12345>`` 再说话"), "先看 <@UPI12345> 再说话");
  assert.equal(unquoteMentions("`<@UPI12345|pi>` 升成了"), "<@UPI12345|pi> 升成了");
});

test("a span with other text around the mention stays byte for byte", () => {
  assert.equal(unquoteMentions("`看 <@UPI12345> 这里` 收"), "`看 <@UPI12345> 这里` 收");
  assert.equal(unquoteMentions("`code` 和 <@UPI12345>"), "`code` 和 <@UPI12345>");
});

test("fenced blocks are never touched", () => {
  const fenced = "```\n<@UPI12345>\n```";
  assert.equal(unquoteMentions(fenced), fenced);
  const tilde = "~~~\n<@UPI12345>\n~~~";
  assert.equal(unquoteMentions(tilde), tilde);
});

test("a mention that is already a tag is never double-wrapped", () => {
  assert.equal(unquoteMentions("<@UPI12345> 收"), "<@UPI12345> 收");
});
