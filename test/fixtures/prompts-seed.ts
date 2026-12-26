import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Minimal prompt tree matching src/infra/prompts after the XML rename. */
export function seedPromptTree(
  promptsDir,
  {
    message = "<message>\n  <sender>\nusername: {{username}}\nuser_id: {{user_id}}\nuser_type: {{user_type}}\n  </sender>\n  <ts>{{message_ts}}</ts>\n  <content>\n{{text}}\n  </content>\n</message>\n\nCONV platform={{platform}}",
    identity = "IDENTITY user={{text}} surface={{surface}} cli={{cli}}",
    delivery = "DELIVERY",
    conversation = "CONVERSATION",
    notice = "NOTICE id={{notice_id}} user={{text}}",
    loopDelivery = "LOOP-DELIVERY NOOP",
    scheduled = '<message kind="{{task_kind}}">\n<name>{{schedule_name}}</name>\n<at>{{schedule_at}}</at>\n<late>{{schedule_late_seconds}}s</late>\n\n{{brief}}\n</message>',
    soul = '<soul name="{{soul_name}}">\n{{soul_content}}\n</soul>',
    steer = '<developer kind="steer">\nSTEER-NOTE text={{text}}\n</developer>',
  } = {},
) {
  mkdirSync(promptsDir, { recursive: true });
  writeFileSync(join(promptsDir, "message.md"), message);
  writeFileSync(
    join(promptsDir, "developer-identity.md"),
    `<developer kind="identity">\n${identity}\n</developer>`,
  );
  writeFileSync(
    join(promptsDir, "developer-delivery.md"),
    `<developer kind="delivery">\n${delivery}\n</developer>`,
  );
  writeFileSync(
    join(promptsDir, "developer-conversation.md"),
    `<developer kind="conversation">\n${conversation}\n</developer>`,
  );
  writeFileSync(
    join(promptsDir, "developer-notice.md"),
    `<developer kind="notice">\n${notice}\n</developer>`,
  );
  writeFileSync(
    join(promptsDir, "developer-loop-delivery.md"),
    `<developer kind="loop-delivery">\n${loopDelivery}\n</developer>`,
  );
  writeFileSync(
    join(promptsDir, "relay-loop.md"),
    "<message>\nloop: {{loop_label}}\nround: {{loop_round}}\nlast: {{loop_last}}\nprompt: {{loop_prompt_file}}\n</message>",
  );
  writeFileSync(join(promptsDir, "scheduled.md"), scheduled);
  writeFileSync(join(promptsDir, "soul.md"), soul);
  mkdirSync(join(promptsDir, "messages"), { recursive: true });
  writeFileSync(join(promptsDir, "messages", "steer.md"), steer);
}
