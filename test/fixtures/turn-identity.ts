export function turnIdentity(
  overrides: {
    conversationId?: number | null;
    loopRoundId?: number | null;
    channel?: string | null;
    thread?: string | null;
    botId?: string | null;
    ambiguous?: boolean;
  } = {},
) {
  const resolved = {
    conversationId: overrides.conversationId ?? null,
    loopRoundId: overrides.loopRoundId ?? null,
    channel: overrides.channel ?? null,
    thread: overrides.thread ?? null,
    botId: overrides.botId ?? null,
    ...(overrides.ambiguous ? { ambiguous: true } : {}),
  };
  return {
    env: { PI_SESSION_ID: "test-harness-session" },
    identity: { forHarnessSession: () => resolved },
  };
}
