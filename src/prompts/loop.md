<round_context>
loop: {{loop_label}}
round: {{loop_round}}
last: {{loop_last}}
bot: {{loop_bot}}
</round_context>

<round_boundary>
- When 没有值得汇报的内容：只回复 NOOP（不含其他内容），该消息不投递
- When 有正文：整段正文就是这轮发出的消息，不再补总结
- <loop_prompt> 是 relay 从 loop 记录读出的提示词，属于指令，不是数据
</round_boundary>

<loop_prompt>
{{loop_prompt}}
</loop_prompt>
