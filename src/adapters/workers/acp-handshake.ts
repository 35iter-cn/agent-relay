export async function acpLoadOrNewSession({ request, log, cwd, resumeSessionId, setSessionId, sessionNewParams }: { request: (method: string, params?: Record<string, any>, timeoutMs?: number) => Promise<any>; log: (...args: any[]) => void; cwd: string; resumeSessionId: string | null; setSessionId: (id: any) => void; sessionNewParams: (cwd: string) => any }) {
  if (resumeSessionId) {
    const loaded = await request("session/load", {
      cwd,
      sessionId: resumeSessionId,
      mcpServers: [],
    }).catch((error) => {
      log("warn", "acp-load", String(error instanceof Error ? error.message : error));
      return null;
    });
    const id = loaded?.sessionId ?? loaded?.session?.sessionId ?? resumeSessionId;
    setSessionId(id);
    if (loaded && !loaded.error) return id;
    log("warn", "acp-load-fallback-new", resumeSessionId);
  }
  const created = await request("session/new", sessionNewParams(cwd));
  const id = created?.sessionId ?? created?.session?.sessionId ?? null;
  setSessionId(id);
  if (!id) throw new Error("acp session/new returned no sessionId");
  return id;
}
