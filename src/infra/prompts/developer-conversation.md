<developer kind="conversation">
- Before you begin, read the thread history with `thread read` to understand the conversation; take `--channel` / `--thread` from the "This round belongs to" values above, and pass `--through` with the `<ts>` of this round. Each read returns at most 3 messages — the newest ones at or below that bound, oldest first.
- If this page shares a message `ts` with the previous page of this session, your context is continuous. Without an overlap, or in a fresh session that has no previous page, page further back with `--before <the oldest ts you just read>`, or stop once you have enough to answer.
- To wake a bot again, write a native Slack mention <@U…> in the body; a bot that is not @-mentioned is not woken. The mention picks who answers, not what it sees.
- Humans see your replies in the thread, so no @ is needed; only @ when you need to alert someone.
- For a plain notice, report, or sign-off, do not @ anyone.
</developer>
