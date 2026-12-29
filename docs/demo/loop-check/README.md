# Loop and scheduled check

## What it demonstrates

- An agent creates a one-shot `loop`: its cron expression points at one specific minute and its prompt file lives in the loop prompt directory.
- The loop runs its round in a fresh session and posts the round's main report to the configured loop notification channel (`#agent-loop`).
- The agent also schedules a one-shot `schedule` job for one minute after the loop target. The scheduled turn reuses the original thread session, reads the loop history, verifies the output and the round outcome, and pauses the loop so the yearly cron match cannot run again.
- The video uses jump cuts over the waiting time. Timestamps inside the Slack replies show the real schedule: setup around 16:03, loop at 16:07, check at 16:08.

## Scene design

**Setting.** A thread in `#agents` plus the `#agent-loop` notification channel configured as the relay's loop group.

**Flow.**

1. Ask pi to confirm the current time with `date`, create a loop that runs only once at the next whole minute four minutes from now, post a cheer message of at most 20 characters to the loop notification channel, and schedule a check job one minute later.
2. pi reports the confirmed time, the target minute (`16:07`) and the exact cron expression (`7 16 22 12 *`).
3. pi creates loop `cheer-slack` (due `16:07:00`), schedules the check job for `16:08`, and says it will pause the loop after verifying.
4. Jump cut to `#agent-loop` at 16:07: the loop round posts a single cheer message.
5. Jump cut back to the `#agents` thread: the check job reports the round ran once, the output was delivered, the loop is paused, and nothing remains to repeat.

The prompt used in the demo:

```text
请先用 date 确认当前时间，再设置一个只在四分钟后的整分钟执行一次、之后不重复的 loop（cron 精确指向今天那个整分钟，不要用 * * * * *），让它在 loop 通知频道发一句 20 字以内的团队加油语；再设一个一分钟后的 check job 检查 loop 的结果并在这里告诉我。
```

A four-minute lead was chosen so the local model's cold-start thinking and the relay's command polling both finish before the target minute.

## Timeline

| Time      | What happens                                                                                                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0:00–0:05 | In `#agents`, compose and send the `@pi` request                                                                                                                                                        |
| 0:05–0:09 | Open the thread under the request                                                                                                                                                                       |
| 0:09–0:19 | pi progress message: confirmed time `16:03:28`, target minute `16:07`, cron `7 16 22 12 *`, prompt directory ready                                                                                      |
| 0:19–0:33 | pi setup reply: loop `cheer-slack` due `16:07:00`; check job scheduled for `16:08`; it will verify and run `loop pause cheer-slack`                                                                     |
| 0:33–0:38 | `#agent-loop` shows loop round 1: `团队加油 · 第 1 轮` / `今天也一起加油，稳稳向前！` (13 characters)                                                                                                   |
| 0:38–0:56 | Back in the `#agents` thread, the check job reports: loop fired once at `16:07:13` with outcome `ok`, the cheer was posted to the loop channel, the loop is paused, and everything matches expectations |

## Video

https://github.com/user-attachments/assets/95db53ab-e9fe-4328-8877-9ecf3ea5c268

## Files

- [`video.mp4`](./video.mp4) — 56.1 s, 1900×1070, 30 fps
- [`contact-sheet.png`](./contact-sheet.png) — 20 timestamped frames from the video
