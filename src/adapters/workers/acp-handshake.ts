import type { AcpHandshakeApi } from "./acp-contract.ts";

interface LoadOrNewDeps {
  request: AcpHandshakeApi["request"];
  log: AcpHandshakeApi["log"];
  cwd: string;
  resumeSessionId: string | null;
  setSessionId: AcpHandshakeApi["setSessionId"];
  sessionNewParams: (cwd: string) => Record<string, unknown>;
}

export async function acpLoadOrNewSession({
  request,
  log,
  cwd,
  resumeSessionId,
  setSessionId,
  sessionNewParams,
}: LoadOrNewDeps): Promise<string> {
  if (resumeSessionId) {
    const loaded = await request("session/load", {
      cwd,
      sessionId: resumeSessionId,
      mcpServers: [],
    }).catch((error: unknown) => {
      log("warn", "acp-load", String(error instanceof Error ? error.message : error));
      return null;
    });
    const loadedSession = loaded?.session as Record<string, unknown> | undefined;
    const id = String(loaded?.sessionId ?? loadedSession?.sessionId ?? resumeSessionId);
    setSessionId(id);
    if (loaded && !loaded.error) return id;
    log("warn", "acp-load-fallback-new", resumeSessionId);
  }
  const created = await request("session/new", sessionNewParams(cwd));
  const createdSession = created?.session as Record<string, unknown> | undefined;
  const idValue = created?.sessionId ?? createdSession?.sessionId ?? null;
  const id = idValue == null ? null : String(idValue);
  setSessionId(id);
  if (!id) throw new Error("acp session/new returned no sessionId");
  return id;
}
