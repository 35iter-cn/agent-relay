const FENCE = /^\s*(```|~~~)/;

type Segment = { type: "text"; text: string } | { type: "table"; rows: string[][] };

function splitRow(line: unknown): string[] {
  return String(line)
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function isSeparator(line: unknown): boolean {
  if (!String(line ?? "").includes("|")) return false;
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function looksLikeRow(line: unknown): boolean {
  const trimmed = String(line ?? "").trim();
  return trimmed.includes("|") && splitRow(trimmed).length >= 2;
}

export function tableBullet(cells: string[]): string {
  const [head, ...rest] = cells;
  if (!head) return "";
  if (!rest.length) return `- ${head}`;
  const tail = rest.filter(Boolean).join(" · ");
  return tail ? `- **${head}**: ${tail}` : `- **${head}**`;
}

export function splitTables(text: unknown): Segment[] {
  const lines = String(text ?? "").split("\n");
  const segments: Segment[] = [];
  let buffer: string[] = [];
  let fenced = false;
  const flush = () => {
    const body = buffer.join("\n").trim();
    if (body) segments.push({ type: "text", text: body });
    buffer = [];
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (FENCE.test(line)) {
      fenced = !fenced;
      buffer.push(line);
      continue;
    }
    if (fenced || !looksLikeRow(line) || !isSeparator(lines[index + 1])) {
      buffer.push(line);
      continue;
    }
    flush();
    const rows = [splitRow(line)];
    index += 1;
    while (index + 1 < lines.length && looksLikeRow(lines[index + 1])) {
      index += 1;
      rows.push(splitRow(lines[index]));
    }
    segments.push({ type: "table", rows });
  }
  flush();
  return segments;
}

export function flattenTables(text: unknown): string {
  const lines = String(text ?? "").split("\n");
  const out = [];
  let fenced = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (FENCE.test(line)) {
      fenced = !fenced;
      out.push(line);
      continue;
    }
    if (fenced || !looksLikeRow(line) || !isSeparator(lines[index + 1])) {
      out.push(line);
      continue;
    }
    index += 1;
    while (index + 1 < lines.length && looksLikeRow(lines[index + 1])) {
      index += 1;
      const cells = splitRow(lines[index]);
      if (cells.some(Boolean)) out.push(tableBullet(cells));
    }
  }
  return out.join("\n");
}

export function normalizeSlackMarkdown(text: unknown): string {
  const lines = String(text ?? "").split("\n");
  const out = [];
  let fenced = false;
  let inTable = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (FENCE.test(line)) {
      fenced = !fenced;
      inTable = false;
      out.push(line);
      continue;
    }
    if (!fenced && looksLikeRow(line) && isSeparator(lines[index + 1])) {
      inTable = true;
      out.push(line);
      continue;
    }
    if (inTable && looksLikeRow(line)) {
      out.push(line);
      continue;
    }
    if (inTable) {
      inTable = false;
      if (line.trim()) out.push("");
    }
    out.push(line);
  }
  return out.join("\n");
}
