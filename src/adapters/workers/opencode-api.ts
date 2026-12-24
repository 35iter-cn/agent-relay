export function createOpencodeManagerApi(ctx: any) {
  return {
    id: ctx.id,
    kind: "opencode",
    get pid() { return ctx.proc?.pid ?? null; },
    get url() { return ctx.url; },
    exited: () => ctx.exited,
    busy: ctx.busy,
    stderrTail: (limit: number = 1024) => ctx.stderr.slice(-limit),
    newSessionId: ctx.newSessionId,
    open: ctx.open,
    sessionWorker: ctx.sessionWorker,
    close: () => ctx.stopServer("closed"),
  };
}
