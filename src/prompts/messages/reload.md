<relay_note kind="reload">
<idle>这个会话空闲超过 {{reload_idle_minutes}} 分钟，</idle>旧上下文已经丢弃，你现在是一个新建的会话。
<previous>上一个 harness 会话是 {{reload_previous}}，它不在这份上下文里。</previous>
不要假设你记得之前的讨论：先用 `agent-relay thread read --all` 把 thread 里的历史读回来，再回答上面这条消息。
</relay_note>
