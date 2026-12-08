<round_context>
loop: {{loop_label}}
round: {{loop_round}}{{round_hint}}
last: {{loop_last}}
bot: {{loop_bot}}
</round_context>

<round_boundary>
- When 没有值得汇报的内容：只回复 NOOP（不含其他内容），该消息不投递
</round_boundary>

<round_task>
{{loop_prompt}}
</round_task>
