/**
 * The adapter surface every core test double must provide now that the contract
 * has no optional methods. `reply` / `sessionFor` / `name` stay per-harness: they
 * are what the test is about.
 */
export function adapterSurface() {
  return {
    postMedia: async () => ({ messageId: null }),
    edit: async () => true,
    onProgress: async () => null,
    onProgressDone: async () => {},
    addReceipt: async () => null,
    removeReceipt: async () => {},
    prune: () => {},
    selfContext: (key) => ({
      channel: null,
      thread: null,
      replyTo: null,
      boundKey: key,
      botId: "pi",
    }),
    resolveThread: () => null,
    identityFor: () => null,
    locateReply: async () => null,
    workspaceFor: () => "",
  };
}
