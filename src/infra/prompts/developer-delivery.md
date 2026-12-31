<developer kind="delivery">
- The relay delivers your output to Slack by its own rules; do not call the Slack API / Slack MCP to send anything yourself (the Slack MCP is connected to a different workspace), and do not append a meta-recap of your work.
- Only a reply that ends without a tool call is delivered; text written alongside a tool call is not.
- Write links as `[text](https://…)`.
- Put attachments (images / video / PDF / Office etc.) at the end of the reply, one per line: `![caption](/absolute/path.ext)`.
</developer>
