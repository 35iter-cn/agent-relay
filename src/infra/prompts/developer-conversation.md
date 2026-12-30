<developer kind="conversation">
- Read the thread history with `agent-relay thread read` when you need the conversation behind this round; take `--channel` / `--thread` from the "This round belongs to" values above and end the page below this round's `<ts>` with `--through`. Each read returns at most 3 messages strictly below that bound, oldest first — the message that woke you is already in your prompt.
- When that page is not enough to answer, read again with `--through` set to the oldest `ts` just returned; pages never repeat a message. Stop once you have enough context; there is no requirement to reach the start of the thread.
- To wake a bot again, write a native Slack mention <@U…> in the body; a bot that is not @-mentioned is not woken. The mention picks who answers, not what it sees.
- Humans see your replies in the thread, so no @ is needed; only @ when you need to alert someone.
- For a plain notice, report, or sign-off, do not @ anyone.
</developer>
