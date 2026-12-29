# OMP direct message

## What it demonstrates

- A Slack bot backed by the OMP harness responds in a direct message conversation.
- Each DM message opens its own thread; the bot replies in the thread and keeps the exchange in the same session.
- The conversation shows the bot doing real agent work: a minimal `OK` round trip, a one-sentence self-introduction, and an overview of what the agent can do (coding, command verification, browser automation, scheduling and collaboration through agent-relay).
- The bot's custom avatar is visible in the DM list and in the thread.

## Scene design

**Setting.** Direct message conversation with the `omp` bot in the demo Slack workspace.

**Flow.**

1. Scroll the DM with `omp` to show three existing exchanges.
2. Hover the last user message and open its thread in the side panel.
3. Read the detailed capability reply in the thread.

This clip is a walkthrough of an existing DM rather than a new round trip. It is cut to 13.2 s from a longer recording.

## Timeline

| Time      | What happens                                                                                                                                                                                         |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0:00–0:04 | The `omp` DM opens. Three exchanges are visible: `hi, reply with OK only` → `OK`, a self-introduction, and `你好，你能帮我做什么？`                                                                  |
| 0:04–0:08 | The cursor moves over the third message and opens its thread                                                                                                                                         |
| 0:08–0:13 | The thread panel shows the long reply: coding and editing, command verification (tests, builds, static checks), browser automation/LSP/parallel agents, and scheduling/collaboration via agent-relay |

## Video

https://github.com/user-attachments/assets/2926a9e3-8f9f-476e-a6f2-d7889fc3a27a

## Files

- [`video.mp4`](./video.mp4) — 13.2 s, 2668×1372, 30 fps
- [`contact-sheet.png`](./contact-sheet.png) — 12 timestamped frames from the video
