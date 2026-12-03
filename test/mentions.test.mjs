import test from "node:test";
import assert from "node:assert/strict";
import { expandAddressMentions } from "../src/platforms/shared/mentions.mjs";

test("TC-AD1 a name:id label becomes the Slack tag wherever it sits", () => {
  assert.equal(expandAddressMentions("@pi:UPI12345 收"), "<@UPI12345> 收");
  assert.equal(expandAddressMentions("先说结论，然后 @pi:UPI12345 你补一句"), "先说结论，然后 <@UPI12345> 你补一句");
  assert.equal(expandAddressMentions("第一行\n第二行才 @grok:UGROK12"), "第一行\n第二行才 <@UGROK12>");
});

test("TC-AD2 a display name with a space still resolves", () => {
  assert.equal(expandAddressMentions("@John Doe:UHAO1234 看这个"), "<@UHAO1234> 看这个");
});

test("TC-AD3 a bare @name is not an address", () => {
  assert.equal(expandAddressMentions("@pi 收"), "@pi 收");
  assert.equal(expandAddressMentions("我 @pi 说过了"), "我 @pi 说过了");
});

test("TC-AD4 code keeps its text — fenced blocks and inline spans", () => {
  const fenced = ["例子：", "```", "@pi:UPI12345 只是示例", "```", "结束"].join("\n");
  assert.equal(expandAddressMentions(fenced), fenced);
  assert.equal(expandAddressMentions("`@pi:UPI12345` 升成了"), "`@pi:UPI12345` 升成了");
  assert.equal(expandAddressMentions("先看 ``@pi:UPI12345`` 再说话"), "先看 ``@pi:UPI12345`` 再说话");
});

test("TC-AD6 prose around an inline span still expands", () => {
  assert.equal(
    expandAddressMentions("@Hao:UHAO1234 看 `code` 和 @pi:UPI12345"),
    "<@UHAO1234> 看 `code` 和 <@UPI12345>",
  );
});

test("TC-AD5 an existing tag is left alone", () => {
  assert.equal(expandAddressMentions("<@UPI12345> 收"), "<@UPI12345> 收");
});
