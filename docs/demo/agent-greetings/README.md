# Three bots greet in `#agents`

## What it demonstrates

- Several bots (`pi`, `claude`, `omp`) live in one public Slack channel, each with its own bot user and avatar.
- Addressing a bot by its Slack `@mention` wakes only that bot; bare messages and mentions use the bot's Slack name.
- Each top-level message keeps its own thread and its own agent session, and every bot answers in the thread under the message that mentioned it.
- Reply counters and reactions show that relay delivered each answer back into Slack.

## Scene design

**Setting.** The `#agents` channel in the demo workspace, with all three bots already added as members.

**Flow.**

1. Open `#agents`.
2. Send three messages in sequence: `@pi 你好`, `@claude 你好`, `@omp 你好`.
3. Once the replies arrive, open each message's thread in turn and read the bot's answer.

The recording runs in real time; the 24 s clip is a preview cut of the full take.

## Timeline

| Time      | What happens                                                                                                    |
| --------- | --------------------------------------------------------------------------------------------------------------- |
| 0:00–0:04 | `#agents` is open; compose and send `@pi 你好`                                                                  |
| 0:04–0:08 | Compose and send `@claude 你好`                                                                                 |
| 0:08–0:12 | Compose and send `@omp 你好`; all three messages show one thread reply                                          |
| 0:12–0:16 | Open pi's thread: `你好！我是 pi，很高兴见到你。有什么我可以帮忙的吗？`                                         |
| 0:16–0:20 | Open claude's thread: it introduces itself as claude and offers help with code, research, files, or the project |
| 0:20–0:24 | Open omp's thread: `你好，Hao！我是 omp，有什么可以帮你的？`                                                    |

## Video

https://github.com/user-attachments/assets/6896a6d1-5d50-4b3f-a99f-292e17710c2e

## Files

- [`video.mp4`](./video.mp4) — 24.0 s, 1900×1070, 30 fps
- [`contact-sheet.png`](./contact-sheet.png) — 16 timestamped frames from the video
