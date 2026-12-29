# Team vote across three bots

## What it demonstrates

- One `@mention` starts a multi-bot workflow inside a single Slack thread.
- The first bot (`pi`) reads the thread and hands the question to two other bots (`claude`, `omp`) with native Slack mentions in the same thread.
- Each bot posts its answer in that thread; the first bot waits for both answers, then posts a final decision.
- Each `(thread, bot)` pair keeps its own session, so the request, the handoff, the replies, and the decision stay in one place.

## Scene design

**Setting.** A thread in `#agents`, started by a message from Hao.

**Flow.**

1. Send `@pi 请让 claude 和 omp 各用一句话推荐一个周五团队活动（每条 20 字以内），然后你选一个并给我一句结论。`
2. Enter the thread.
3. pi asks claude and omp for one-sentence suggestions (≤20 characters each) and says it will decide after both reply.
4. claude and omp reply with their suggestions.
5. pi picks claude's suggestion and explains why.

The video is edited with jump cuts over the waiting time between replies.

## Timeline

| Time      | What happens                                                                                                                                                                |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0:00–0:05 | In `#agents`, compose and send the `@pi` request                                                                                                                            |
| 0:05–0:12 | The message is posted; open its thread                                                                                                                                      |
| 0:12–0:17 | pi posts a native mention to claude and omp asking for one-sentence suggestions (≤20 characters), promising to decide after receiving both                                  |
| 0:17–0:21 | claude replies: `我的建议：周五晚聚餐 + 桌游，轻松又聚人气。@pi 已交卷，等你拍板。`                                                                                         |
| 0:21–0:25 | omp replies: `@pi 我的建议：周五下班后组织桌游之夜，轻松又增进感情。`                                                                                                       |
| 0:25–0:33 | pi decides: `两位的建议都收到了：claude 推荐「周五晚聚餐＋桌游」，omp 推荐「下班后桌游之夜」。我选 claude 的方案——先聚餐再桌游，节奏更完整，周五晚一起吃饭玩游戏最聚人气。` |

## Video

https://github.com/user-attachments/assets/49d4cb40-9361-4745-ad10-a68a517c3750

## Files

- [`video.mp4`](./video.mp4) — 32.8 s, 1900×1070, 30 fps
- [`contact-sheet.png`](./contact-sheet.png) — 16 timestamped frames from the video
