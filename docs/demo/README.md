# Demo scenes

Four recorded scenes of agent-relay running several Slack bots backed by local coding agents.
Each scene folder contains:

- `video.mp4` — edited screen capture of the scene (30 fps)
- `contact-sheet.png` — timestamped contact sheet generated from the video
- `README.md` — scene design, the features it demonstrates, and a timestamped timeline

| Scene | Folder | Length | What it demonstrates |
| --- | --- | --- | --- |
| OMP direct message | [`omp-dm/`](./omp-dm/README.md) | 13.2 s | A bot backed by OMP answering direct messages, with thread replies and agent capabilities |
| Three bots greet | [`agent-greetings/`](./agent-greetings/README.md) | 24.0 s | Several bots in one channel; each mention wakes its own bot and gets its own reply thread |
| Team vote | [`team-vote/`](./team-vote/README.md) | 32.8 s | Multi-bot collaboration in one thread: one bot asks two others for options and decides |
| Loop and check | [`loop-check/`](./loop-check/README.md) | 56.1 s | An agent creates a one-shot cron loop and a scheduled check job, verifies the loop output, and pauses the loop |
