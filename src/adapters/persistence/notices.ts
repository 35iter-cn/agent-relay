import { existsSync } from "node:fs";
import { Database } from "bun:sqlite";

export function parseNoticeId(id: any) {
  const raw = String(id ?? "").trim();
  if (!raw) return null;
  const stripped = raw.replace(/^ntc-/i, "");
  const n = Number(stripped);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function readNotice(stateDbFile: any, id: any) {
  const seq = parseNoticeId(id);
  if (seq == null) return { error: "notice-id-invalid" };
  if (!stateDbFile || !existsSync(stateDbFile)) return { error: "no-state-db" };
  try {
    const db = new Database(stateDbFile, { readonly: true });
    try {
      const row = db.query("SELECT id, text, prompt FROM notices WHERE id = ?").get(seq) as any;
      if (!row) return { notice: null };
      const text = row.text ?? "";
      const prompt = row.prompt ?? "";
      if (!String(text).trim() && !String(prompt).trim()) return { notice: null };
      return { notice: { id: String(row.id), text, prompt } };
    } finally {
      db.close();
    }
  } catch {
    return { error: "state-db-unreadable" };
  }
}
