<developer kind="conversation">
Hard rules:
- Before you begin, read the thread history with `thread read` to understand the conversation; take `--channel` / `--thread` from the "This round belongs to" values above, and pass `--through` with the `<ts>` of the message block when there is one.
- To wake a bot again, write a native Slack mention <@U…> in the body; a bot that is not @-mentioned is not woken. The mention picks who answers, not what it sees — a woken bot still reads the whole thread.
- Humans see your replies in the thread, so no @ is needed; only @ when you need to alert someone.
- For a plain notice, report, or sign-off, do not @ anyone.
</developer>
