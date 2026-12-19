import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Minimal prompt tree matching src/prompts after the XML rename. */
export function seedPromptTree(promptsDir, {
  message = "<message>\n  <sender>\nusername: {{username}}\nuser_id: {{user_id}}\nuser_type: {{user_type}}\n  </sender>\n  <ts>{{message_ts}}</ts>\n  <content>\n{{text}}\n  </content>\n</message>\n\nCONV platform={{platform}}",
  identity = "IDENTITY user={{text}} surface={{surface}} cli={{cli}}",
  delivery = "DELIVERY",
  conversation = "CONVERSATION",
  notice = "NOTICE id={{notice_id}} user={{text}}",
  loopDelivery = "LOOP-DELIVERY NOOP",
  relayLoop = "RELAY-LOOP {{loop_label}} r={{loop_round}}",
  relayTask = "<relay_task kind=\"{{task_kind}}\">\n{{task_body}}\n</relay_task>",
  scheduled = "<relay_task kind=\"{{task_kind}}\">\n<name>{{schedule_name}}</name>\n<at>{{schedule_at}}</at>\n<late>{{schedule_late_seconds}}s</late>\n\n{{brief}}\n</relay_task>",
  loopPromptBody = null,
  soul = "<soul name=\"{{soul_name}}\">\n{{soul_content}}\n</soul>",
  steer = "<relay_note kind=\"steer\">\nSTEER-NOTE text={{text}}\n</relay_note>",
} = {}) {
  mkdirSync(promptsDir, { recursive: true });
  writeFileSync(join(promptsDir, "message.md"), message);
  writeFileSync(join(promptsDir, "developer-identity.md"), `<developer kind="identity">\n${identity}\n</developer>`);
  writeFileSync(join(promptsDir, "developer-delivery.md"), `<developer kind="delivery">\n${delivery}\n</developer>`);
  writeFileSync(join(promptsDir, "developer-conversation.md"), `<developer kind="conversation">\n${conversation}\n</developer>`);
  writeFileSync(join(promptsDir, "developer-notice.md"), `<developer kind="notice">\n${notice}\n</developer>`);
  writeFileSync(join(promptsDir, "developer-loop-delivery.md"), `<developer kind="loop-delivery">\n${loopDelivery}\n</developer>`);
  writeFileSync(join(promptsDir, "relay-loop.md"), `<relay_loop>\n${relayLoop}\n</relay_loop>`);
  // Prefer an explicit loop body fixture when tests assert on LOOP {{loop_prompt}}.
  writeFileSync(join(promptsDir, "relay-task.md"), loopPromptBody
    ? `<relay_task kind="{{task_kind}}">\n${loopPromptBody}\n</relay_task>`
    : relayTask);
  writeFileSync(join(promptsDir, "scheduled.md"), scheduled);
  writeFileSync(join(promptsDir, "soul.md"), soul);
  mkdirSync(join(promptsDir, "messages"), { recursive: true });
  writeFileSync(join(promptsDir, "messages", "steer.md"), steer);
}
