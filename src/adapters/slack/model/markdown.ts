import { SLACK_CHUNK_LIMIT } from "../../../application/ports/slack.ts";
export { SLACK_CHUNK_LIMIT };
export const MAX_TABLE_CHARS = 10000;
export const MAX_MARKDOWN_CHARS = 12000;
const MAX_BLOCKS = 50;
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLS = 20;
const MAX_MESSAGE_TEXT = 40000;

export type TextStyle = {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
};

export type InlineElement =
  | { type: "text"; text: string; style?: TextStyle }
  | { type: "link"; url: string; text?: string }
  | { type: "user"; user_id: string }
  | { type: "channel"; channel_id: string };

export type RichTextElement =
  | { type: "rich_text_section"; elements: InlineElement[] }
  | {
      type: "rich_text_list";
      style: "ordered" | "bullet";
      indent?: number;
      offset?: number;
      elements: Array<{ type: "rich_text_section"; elements: InlineElement[] }>;
    }
  | { type: "rich_text_preformatted"; elements: InlineElement[] }
  | { type: "rich_text_quote"; elements: InlineElement[] };

export type SlackBlock =
  | { type: "rich_text"; elements: RichTextElement[] }
  | { type: "markdown"; text: string }
  | { type: "table"; rows: Array<Array<{ type: "raw_text"; text: string }>> }
  | { type: "divider" };

export interface SlackRenderedPart {
  text: string;
  blocks: SlackBlock[];
}

export interface SlackRenderedMessagePart extends SlackRenderedPart {
  hash: string;
}

type ListItem = { depth: number; style: "ordered" | "bullet"; text: string };

type AstBlock =
  | { kind: "paragraph"; raw: string; text: string }
  | { kind: "heading"; raw: string; level: number; text: string }
  | { kind: "code"; raw: string; language: string; text: string }
  | { kind: "quote"; raw: string; text: string }
  | { kind: "list"; raw: string; items: ListItem[] }
  | { kind: "table"; raw: string; rows: string[][] }
  | { kind: "divider"; raw: string };

const FENCE = /^\s*(```|~~~)(.*)$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const HORIZONTAL_RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)]|[•·○◦▪▫])\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;

function splitRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell) => cell.trim());
}

function isSeparator(line: string): boolean {
  if (!line.includes("|")) return false;
  const cells = splitRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

function looksLikeRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.includes("|") && splitRow(trimmed).length >= 2;
}

function expandTabs(line: string): string {
  return line.replace(/\t/g, "    ");
}

function isBlockStart(lines: string[], index: number): boolean {
  const line = lines[index];
  if (FENCE.test(line) || HEADING.test(line) || HORIZONTAL_RULE.test(line)) return true;
  if (QUOTE.test(line) || LIST_ITEM.test(line)) return true;
  if (looksLikeRow(line) && index + 1 < lines.length && isSeparator(lines[index + 1])) return true;
  return false;
}

function parseBlocks(source: string): AstBlock[] {
  const rawLines = source.replace(/\r\n?/g, "\n").split("\n");
  const lines = rawLines.map(expandTabs);
  const blocks: AstBlock[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }
    const fence = line.match(FENCE);
    if (fence) {
      const start = index;
      const marker = fence[1];
      const language = fence[2].trim().split(/\s+/)[0] ?? "";
      const body: string[] = [];
      index += 1;
      while (index < lines.length) {
        const close = lines[index].match(FENCE);
        if (close && close[1] === marker) {
          index += 1;
          break;
        }
        body.push(rawLines[index]);
        index += 1;
      }
      blocks.push({
        kind: "code",
        raw: rawLines.slice(start, index).join("\n"),
        language,
        text: body.join("\n"),
      });
      continue;
    }
    const heading = line.match(HEADING);
    if (heading) {
      blocks.push({
        kind: "heading",
        raw: rawLines[index],
        level: heading[1].length,
        text: heading[2].trim(),
      });
      index += 1;
      continue;
    }
    if (HORIZONTAL_RULE.test(line)) {
      blocks.push({ kind: "divider", raw: rawLines[index] });
      index += 1;
      continue;
    }
    if (looksLikeRow(line) && index + 1 < lines.length && isSeparator(lines[index + 1])) {
      const start = index;
      const rows: string[][] = [splitRow(line)];
      index += 2;
      while (index < lines.length && lines[index].trim() && looksLikeRow(lines[index])) {
        rows.push(splitRow(lines[index]));
        index += 1;
      }
      blocks.push({ kind: "table", raw: rawLines.slice(start, index).join("\n"), rows });
      continue;
    }
    if (QUOTE.test(line)) {
      const start = index;
      const parts: string[] = [];
      while (index < lines.length) {
        const match = lines[index].match(QUOTE);
        if (!match) break;
        parts.push(match[1]);
        index += 1;
      }
      blocks.push({
        kind: "quote",
        raw: rawLines.slice(start, index).join("\n"),
        text: parts.join(" ").trim(),
      });
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const start = index;
      const items: ListItem[] = [];
      const indents: number[] = [];
      let current: ListItem | null = null;
      while (index < lines.length) {
        const currentLine = lines[index];
        const item = currentLine.match(LIST_ITEM);
        if (item) {
          const spaces = item[1].length;
          while (indents.length && spaces < indents[indents.length - 1]) indents.pop();
          if (!indents.length) indents.push(spaces);
          else if (spaces > indents[indents.length - 1]) indents.push(spaces);
          const depth = Math.min(8, indents.length - 1);
          const marker = item[2];
          const style: "ordered" | "bullet" = /^\d/.test(marker) ? "ordered" : "bullet";
          current = { depth, style, text: item[3].trim() };
          items.push(current);
          index += 1;
          continue;
        }
        if (!currentLine.trim()) {
          let next = index + 1;
          while (next < lines.length && !lines[next].trim()) next += 1;
          if (next < lines.length && LIST_ITEM.test(lines[next])) {
            index = next;
            continue;
          }
          break;
        }
        if (current && /^\s+/.test(currentLine) && !isBlockStart(lines, index)) {
          current.text = `${current.text} ${currentLine.trim()}`.trim();
          index += 1;
          continue;
        }
        break;
      }
      blocks.push({ kind: "list", raw: rawLines.slice(start, index).join("\n"), items });
      continue;
    }
    const start = index;
    const paragraph: string[] = [line.trim()];
    index += 1;
    while (index < lines.length && lines[index].trim() && !isBlockStart(lines, index)) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    blocks.push({
      kind: "paragraph",
      raw: rawLines.slice(start, index).join("\n"),
      text: paragraph.join(" "),
    });
  }
  return blocks;
}

function styleKey(style?: TextStyle): string {
  return JSON.stringify(style ?? {});
}

function pushInline(out: InlineElement[], element: InlineElement, inherited: TextStyle = {}): void {
  if (element.type === "text") {
    const style = { ...inherited, ...(element.style ?? {}) };
    const merged = Object.keys(style).length ? style : undefined;
    const last = out[out.length - 1];
    if (last?.type === "text" && styleKey(last.style) === styleKey(merged)) {
      last.text += element.text;
      return;
    }
    out.push(
      merged
        ? { type: "text", text: element.text, style: merged }
        : { type: "text", text: element.text },
    );
    return;
  }
  out.push(element);
}

function findClosing(text: string, start: number, delimiter: string): number {
  return text.indexOf(delimiter, start);
}

function parseInline(
  source: string,
  inherited: TextStyle = {},
  out: InlineElement[] = [],
): InlineElement[] {
  let buffer = "";
  const flush = () => {
    if (!buffer) return;
    pushInline(out, { type: "text", text: buffer }, inherited);
    buffer = "";
  };
  let index = 0;
  while (index < source.length) {
    const rest = source.slice(index);
    if (rest.startsWith("\\") && index + 1 < source.length) {
      buffer += source[index + 1];
      index += 2;
      continue;
    }
    if (source[index] === "`") {
      let ticks = 0;
      while (source[index + ticks] === "`") ticks += 1;
      const delimiter = "`".repeat(ticks);
      const close = findClosing(source, index + ticks, delimiter);
      if (close >= 0) {
        const inner = source.slice(index + ticks, close);
        flush();
        const mention = inner.trim().match(/^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/);
        if (mention) pushInline(out, { type: "user", user_id: mention[1] }, inherited);
        else pushInline(out, { type: "text", text: inner, style: { code: true } }, inherited);
        index = close + ticks;
        continue;
      }
    }
    const mention = rest.match(/^<@([UWB][A-Z0-9]+)(?:\|[^>]*)?>/);
    if (mention) {
      flush();
      const id = mention[1];
      if (/^[UW]/.test(id)) pushInline(out, { type: "user", user_id: id }, inherited);
      else pushInline(out, { type: "text", text: mention[0] }, inherited);
      index += mention[0].length;
      continue;
    }
    const channel = rest.match(/^<#([CGD][A-Z0-9]+)(?:\|[^>]*)?>/);
    if (channel) {
      flush();
      pushInline(out, { type: "channel", channel_id: channel[1] }, inherited);
      index += channel[0].length;
      continue;
    }
    if (rest.startsWith("<!")) {
      const end = rest.indexOf(">");
      if (end > 0) {
        flush();
        pushInline(out, { type: "text", text: rest.slice(0, end + 1) }, inherited);
        index += end + 1;
        continue;
      }
    }
    const slackLink = rest.match(/^<((?:https?|mailto):[^>|]+)(?:\|([^>]*))?>/);
    if (slackLink) {
      flush();
      pushInline(
        out,
        { type: "link", url: slackLink[1], text: slackLink[2] || slackLink[1] },
        inherited,
      );
      index += slackLink[0].length;
      continue;
    }
    const mdImage = rest.match(/^!\[([^\]]*)\]\(([^)\s]+)\)/);
    if (mdImage) {
      flush();
      pushInline(out, { type: "link", url: mdImage[2], text: mdImage[1] || mdImage[2] }, inherited);
      index += mdImage[0].length;
      continue;
    }
    const mdLink = rest.match(/^\[([^\]]+)\]\(([^)\s]+)\)/);
    if (mdLink) {
      flush();
      pushInline(out, { type: "link", url: mdLink[2], text: mdLink[1] }, inherited);
      index += mdLink[0].length;
      continue;
    }
    const bareUrl = rest.match(/^https?:\/\/[^\s<>()]+/);
    if (bareUrl) {
      flush();
      const url = bareUrl[0].replace(/[.,;:!?]+$/, "");
      pushInline(out, { type: "link", url, text: url }, inherited);
      index += url.length;
      continue;
    }
    const styled: Array<[string, keyof TextStyle]> = [
      ["**", "bold"],
      ["__", "bold"],
      ["~~", "strike"],
      ["*", "italic"],
      ["_", "italic"],
    ];
    let matched = false;
    for (const [delimiter, styleName] of styled) {
      if (!rest.startsWith(delimiter)) continue;
      if (delimiter.length === 1 && rest.startsWith(delimiter.repeat(2))) continue;
      const close = findClosing(source, index + delimiter.length, delimiter);
      if (close <= index + delimiter.length) continue;
      const inner = source.slice(index + delimiter.length, close);
      if (!inner.trim()) continue;
      flush();
      const nextInherited: TextStyle = { ...inherited, [styleName]: true };
      pushInline(out, { type: "text", text: inner }, nextInherited);
      index = close + delimiter.length;
      matched = true;
      break;
    }
    if (matched) continue;
    buffer += source[index];
    index += 1;
  }
  flush();
  return out;
}

function plainInline(elements: InlineElement[]): string {
  let out = "";
  for (const element of elements) {
    if (element.type === "text") out += element.text;
    else if (element.type === "link") out += element.text ?? element.url;
    else if (element.type === "user") out += `<@${element.user_id}>`;
    else if (element.type === "channel") out += `<#${element.channel_id}>`;
  }
  return out;
}

function inlineCharCount(elements: InlineElement[]): number {
  return elements.reduce((sum, element) => {
    if (element.type === "text") return sum + element.text.length;
    if (element.type === "link") return sum + (element.text ?? element.url).length;
    if (element.type === "user") return sum + element.user_id.length + 3;
    return sum + element.channel_id.length + 3;
  }, 0);
}

function splitTextElement(element: InlineElement, max: number): InlineElement[] {
  if (element.type !== "text" || element.text.length <= max) return [element];
  const out: InlineElement[] = [];
  let remaining = element.text;
  while (remaining.length > 0) {
    let cut = Math.min(max, remaining.length);
    if (cut < remaining.length) {
      const space = remaining.lastIndexOf(" ", cut);
      const newline = remaining.lastIndexOf("\n", cut);
      const boundary = Math.max(space, newline);
      if (boundary > Math.floor(max / 2)) cut = boundary + 1;
    }
    out.push({ type: "text", text: remaining.slice(0, cut), style: element.style });
    remaining = remaining.slice(cut);
  }
  return out;
}

function splitInline(elements: InlineElement[], max: number): InlineElement[][] {
  const chunks: InlineElement[][] = [];
  let current: InlineElement[] = [];
  let size = 0;
  for (const element of elements) {
    const pieces = splitTextElement(element, max);
    for (const piece of pieces) {
      const pieceSize = inlineCharCount([piece]);
      if (current.length && size + pieceSize > max) {
        chunks.push(current);
        current = [];
        size = 0;
      }
      current.push(piece);
      size += pieceSize;
    }
  }
  if (current.length) chunks.push(current);
  return chunks.length ? chunks : [[{ type: "text", text: " " }]];
}

function headingElements(text: string): InlineElement[] {
  const out = parseInline(text).map((element) =>
    element.type === "text"
      ? { ...element, style: { ...(element.style ?? {}), bold: true } }
      : element,
  );
  return out.length ? out : [{ type: "text", text: " " }];
}

class PartBuilder {
  private parts: SlackRenderedPart[] = [];
  private current: {
    blocks: SlackBlock[];
    lines: string[];
    chars: number;
    tableChars: number;
  } | null = null;
  private pendingGap = false;

  private ensurePart(): {
    blocks: SlackBlock[];
    lines: string[];
    chars: number;
    tableChars: number;
  } {
    if (!this.current) {
      this.current = { blocks: [], lines: [], chars: 0, tableChars: 0 };
    }
    return this.current;
  }

  private startNewPart(): {
    blocks: SlackBlock[];
    lines: string[];
    chars: number;
    tableChars: number;
  } {
    if (this.current && (this.current.blocks.length || this.current.lines.length)) {
      this.parts.push({ text: this.current.lines.join("\n"), blocks: this.current.blocks });
    }
    this.current = { blocks: [], lines: [], chars: 0, tableChars: 0 };
    this.pendingGap = false;
    return this.current;
  }

  addGap(): void {
    if (this.current && (this.current.blocks.length || this.current.lines.length)) {
      this.pendingGap = true;
    }
  }

  private insertGap(): void {
    const part = this.ensurePart();
    const spacer: RichTextElement = {
      type: "rich_text_section",
      elements: [{ type: "text", text: " " }],
    };
    const last = part.blocks[part.blocks.length - 1];
    if (last?.type === "rich_text") last.elements.push(spacer);
    else part.blocks.push({ type: "rich_text", elements: [spacer] });
    part.lines.push("");
    part.chars += 2;
  }

  private reserve(
    cost: number,
    tableCost = 0,
  ): {
    blocks: SlackBlock[];
    lines: string[];
    chars: number;
    tableChars: number;
  } {
    if (this.pendingGap) {
      if (this.hasCapacity(cost + 2, tableCost)) this.insertGap();
      else this.startNewPart();
    }
    this.pendingGap = false;
    if (!this.hasCapacity(cost, tableCost)) this.startNewPart();
    return this.ensurePart();
  }

  private hasCapacity(cost: number, tableCost = 0): boolean {
    const part = this.ensurePart();
    if (part.blocks.length >= MAX_BLOCKS) return false;
    if (tableCost > 0 && part.tableChars + tableCost > MAX_TABLE_CHARS) return false;
    return part.chars === 0 || part.chars + cost <= SLACK_CHUNK_LIMIT;
  }

  private pushRich(element: RichTextElement, plain: string): void {
    const cost = Math.max(1, plain.length + 1);
    const part = this.reserve(cost);
    const last = part.blocks[part.blocks.length - 1];
    if (last?.type === "rich_text") last.elements.push(element);
    else part.blocks.push({ type: "rich_text", elements: [element] });
    if (plain) part.lines.push(plain);
    part.chars += cost;
  }

  addSection(elements: InlineElement[]): void {
    for (const chunk of splitInline(elements, SLACK_CHUNK_LIMIT)) {
      const plain = plainInline(chunk);
      this.pushRich({ type: "rich_text_section", elements: chunk }, plain);
    }
  }

  addHeading(elements: InlineElement[]): void {
    this.addSection(elements);
  }

  private expandLongItems(items: InlineElement[][]): InlineElement[][] {
    const max = Math.max(1, SLACK_CHUNK_LIMIT - 8);
    const out: InlineElement[][] = [];
    for (const item of items) {
      if (plainInline(item).length <= max) {
        out.push(item);
        continue;
      }
      out.push(...splitInline(item, max));
    }
    return out;
  }

  addList(style: "ordered" | "bullet", indent: number, items: InlineElement[][], offset = 0): void {
    const expanded = this.expandLongItems(items);
    let index = 0;
    let base = offset;
    while (index < expanded.length) {
      const batch: InlineElement[][] = [];
      const plainLines: string[] = [];
      let chars = 0;
      while (index < expanded.length) {
        const item = expanded[index];
        const plain = plainInline(item);
        const num = base + batch.length + 1;
        const prefix = style === "ordered" ? `${num}. ` : "- ";
        const line = `${"  ".repeat(indent)}${prefix}${plain}`;
        if (batch.length && chars + line.length + 1 > SLACK_CHUNK_LIMIT) break;
        batch.push(item);
        plainLines.push(line);
        chars += line.length + 1;
        index += 1;
      }
      const cost = chars + 1;
      const part = this.reserve(cost);
      const element: RichTextElement = {
        type: "rich_text_list",
        style,
        ...(indent > 0 ? { indent } : {}),
        ...(style === "ordered" && base > 0 ? { offset: base } : {}),
        elements: batch.map((item) => ({
          type: "rich_text_section" as const,
          elements: item.length ? item : [{ type: "text" as const, text: " " }],
        })),
      };
      const last = part.blocks[part.blocks.length - 1];
      if (last?.type === "rich_text") last.elements.push(element);
      else part.blocks.push({ type: "rich_text", elements: [element] });
      part.lines.push(...plainLines);
      part.chars += cost;
      base += batch.length;
    }
  }

  addCode(text: string): void {
    const lines = text.split("\n");
    let batch: string[] = [];
    let chars = 0;
    const flushBatch = () => {
      if (!batch.length) return;
      const body = batch.join("\n");
      const plain = body || " ";
      this.pushRich(
        { type: "rich_text_preformatted", elements: [{ type: "text", text: body || " " }] },
        plain,
      );
      batch = [];
      chars = 0;
    };
    for (const line of lines) {
      if (line.length + 1 > SLACK_CHUNK_LIMIT) {
        flushBatch();
        for (let offset = 0; offset < line.length; offset += SLACK_CHUNK_LIMIT) {
          const piece = line.slice(offset, offset + SLACK_CHUNK_LIMIT) || " ";
          this.pushRich(
            { type: "rich_text_preformatted", elements: [{ type: "text", text: piece }] },
            piece,
          );
        }
        continue;
      }
      if (batch.length && chars + line.length + 1 > SLACK_CHUNK_LIMIT) flushBatch();
      batch.push(line);
      chars += line.length + 1;
    }
    flushBatch();
  }

  addQuote(elements: InlineElement[]): void {
    for (const chunk of splitInline(elements, Math.max(1, SLACK_CHUNK_LIMIT - 2))) {
      const plain = plainInline(chunk);
      this.pushRich({ type: "rich_text_quote", elements: chunk }, `> ${plain}`);
    }
  }

  private addTableBlock(rows: string[][]): void {
    const cols = Math.max(...rows.map((row) => row.length));
    const normalized = rows.map((row) =>
      Array.from({ length: cols }, (_, index) => String(row[index] ?? "").trim() || " "),
    );
    const tableRows = normalized.map((row) =>
      row.map((cell) => ({ type: "raw_text" as const, text: cell })),
    );
    const plainLines = normalized.map((row) => row.join(" | "));
    const tableCost = normalized.reduce(
      (sum, row) => sum + row.reduce((rowSum, cell) => rowSum + cell.length, 0),
      0,
    );
    const cost = plainLines.join("\n").length + 1;
    const target = this.reserve(cost, tableCost);
    target.blocks.push({ type: "table", rows: tableRows });
    target.lines.push(...plainLines);
    target.chars += cost;
    target.tableChars += tableCost;
  }

  private addTableFallback(rows: string[][]): void {
    for (const row of rows) {
      const text = row.filter(Boolean).join(" · ");
      if (text) this.addList("bullet", 0, [parseInline(text)]);
    }
  }

  addTable(rows: string[][]): void {
    if (!rows.length) return;
    const cols = Math.max(...rows.map((row) => row.length));
    if (cols > MAX_TABLE_COLS) {
      this.addTableFallback(rows);
      return;
    }
    const normalizedRows = rows.map((row) =>
      Array.from({ length: cols }, (_, index) => String(row[index] ?? "").trim() || " "),
    );
    const rowChars = (row: string[]) => row.reduce((sum, cell) => sum + cell.length, 0);
    const header = normalizedRows[0];
    const headerChars = rowChars(header);
    if (
      headerChars > MAX_TABLE_CHARS ||
      normalizedRows.some((row) => headerChars + rowChars(row) > MAX_TABLE_CHARS)
    ) {
      this.addTableFallback(rows);
      return;
    }
    const body = normalizedRows.slice(1);
    const chunks: string[][][] = [];
    let chunk: string[][] = [header];
    let chars = headerChars;
    for (const row of body) {
      const nextChars = rowChars(row);
      if (chunk.length >= MAX_TABLE_ROWS || chars + nextChars > MAX_TABLE_CHARS) {
        chunks.push(chunk);
        chunk = [header];
        chars = headerChars;
      }
      chunk.push(row);
      chars += nextChars;
    }
    chunks.push(chunk);
    for (const tableRows of chunks) this.addTableBlock(tableRows);
  }

  addDivider(): void {
    const cost = 4;
    const part = this.reserve(cost);
    part.blocks.push({ type: "divider" });
    part.lines.push("---");
    part.chars += cost;
  }

  finish(): SlackRenderedPart[] {
    if (this.current && (this.current.blocks.length || this.current.lines.length)) {
      this.parts.push({ text: this.current.lines.join("\n"), blocks: this.current.blocks });
    }
    this.current = null;
    return this.parts.filter((part) => part.blocks.length > 0);
  }
}

function renderList(builder: PartBuilder, items: ListItem[]): void {
  type Group = {
    style: "ordered" | "bullet";
    depth: number;
    offset: number;
    items: InlineElement[][];
  };
  const groups: Group[] = [];
  const counts = new Map<number, { style: "ordered" | "bullet"; count: number }>();
  let current: Group | null = null;
  for (const item of items) {
    for (const depth of [...counts.keys()]) {
      if (depth > item.depth) counts.delete(depth);
    }
    const state = counts.get(item.depth);
    if (!current || current.depth !== item.depth || current.style !== item.style) {
      let offset = 0;
      if (item.style === "ordered") {
        if (state && state.style === item.style) offset = state.count;
        else counts.set(item.depth, { style: item.style, count: 0 });
      }
      current = { style: item.style, depth: item.depth, offset, items: [] };
      groups.push(current);
    }
    const inline = parseInline(item.text);
    current.items.push(inline.length ? inline : [{ type: "text", text: " " }]);
    const nextState = counts.get(item.depth);
    if (nextState && nextState.style === item.style) nextState.count += 1;
    else counts.set(item.depth, { style: item.style, count: 1 });
  }
  for (const group of groups) {
    builder.addList(group.style, group.depth, group.items, group.offset);
  }
}

function inlineIssues(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || !value.length) return [`${path}: must be a non-empty array`];
  const issues: string[] = [];
  for (const [index, raw] of value.entries()) {
    if (!raw || typeof raw !== "object") {
      issues.push(`${path}[${index}]: must be an object`);
      continue;
    }
    const element = raw as Record<string, unknown>;
    if (element.type === "text") {
      if (typeof element.text !== "string" || !element.text.length)
        issues.push(`${path}[${index}]: text must be a non-empty string`);
    } else if (element.type === "link") {
      if (typeof element.url !== "string" || !element.url.length)
        issues.push(`${path}[${index}]: link url must be a non-empty string`);
    } else if (element.type === "user") {
      if (typeof element.user_id !== "string" || !element.user_id.length)
        issues.push(`${path}[${index}]: user_id must be a non-empty string`);
    } else if (element.type === "channel") {
      if (typeof element.channel_id !== "string" || !element.channel_id.length)
        issues.push(`${path}[${index}]: channel_id must be a non-empty string`);
    } else {
      issues.push(`${path}[${index}]: unknown inline type ${String(element.type)}`);
    }
  }
  return issues;
}

function richTextIssues(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || !value.length) return [`${path}: must be a non-empty array`];
  const issues: string[] = [];
  for (const [index, raw] of value.entries()) {
    const itemPath = `${path}[${index}]`;
    if (!raw || typeof raw !== "object") {
      issues.push(`${itemPath}: must be an object`);
      continue;
    }
    const element = raw as Record<string, unknown>;
    if (
      element.type === "rich_text_section" ||
      element.type === "rich_text_preformatted" ||
      element.type === "rich_text_quote"
    ) {
      issues.push(...inlineIssues(element.elements, `${itemPath}.elements`));
      continue;
    }
    if (element.type === "rich_text_list") {
      if (element.style !== "bullet" && element.style !== "ordered")
        issues.push(`${itemPath}: style must be bullet or ordered`);
      if (element.indent !== undefined) {
        if (
          !Number.isInteger(element.indent) ||
          Number(element.indent) < 0 ||
          Number(element.indent) > 8
        )
          issues.push(`${itemPath}: indent must be an integer from 0 to 8`);
      }
      if (element.offset !== undefined) {
        if (!Number.isInteger(element.offset) || Number(element.offset) < 0)
          issues.push(`${itemPath}: offset must be a non-negative integer`);
      }
      if (!Array.isArray(element.elements) || !element.elements.length) {
        issues.push(`${itemPath}: elements must be a non-empty array`);
      } else {
        for (const [row, rawRow] of element.elements.entries()) {
          const rowPath = `${itemPath}.elements[${row}]`;
          const section = rawRow as Record<string, unknown> | null;
          if (!section || section.type !== "rich_text_section") {
            issues.push(`${rowPath}: list item must be a rich_text_section`);
            continue;
          }
          issues.push(...inlineIssues(section.elements, `${rowPath}.elements`));
        }
      }
      continue;
    }
    issues.push(`${itemPath}: unknown rich_text element type ${String(element.type)}`);
  }
  return issues;
}

function tableIssues(value: unknown, path: string): { issues: string[]; chars: number } {
  const rows = (value as Record<string, unknown> | null)?.rows;
  if (!Array.isArray(rows) || !rows.length)
    return { issues: [`${path}: rows must be a non-empty array`], chars: 0 };
  const issues: string[] = [];
  let chars = 0;
  if (rows.length > MAX_TABLE_ROWS) issues.push(`${path}: rows must be at most ${MAX_TABLE_ROWS}`);
  for (const [rowIndex, rawRow] of rows.entries()) {
    if (!Array.isArray(rawRow) || !rawRow.length) {
      issues.push(`${path}.rows[${rowIndex}]: row must be a non-empty array`);
      continue;
    }
    if (rawRow.length > MAX_TABLE_COLS)
      issues.push(`${path}.rows[${rowIndex}]: row must be at most ${MAX_TABLE_COLS} cells`);
    for (const [cellIndex, rawCell] of rawRow.entries()) {
      const cell = rawCell as Record<string, unknown> | null;
      if (!cell || cell.type !== "raw_text" || typeof cell.text !== "string") {
        issues.push(`${path}.rows[${rowIndex}][${cellIndex}]: cell must be raw_text`);
        continue;
      }
      chars += cell.text.length;
    }
  }
  if (chars > MAX_TABLE_CHARS)
    issues.push(`${path}: table cells exceed ${MAX_TABLE_CHARS} characters`);
  return { issues, chars };
}

export function slackPartIssues(part: { text?: unknown; blocks?: unknown }): string[] {
  const issues: string[] = [];
  if (typeof part.text !== "string") issues.push("text must be a string");
  else if (part.text.length > MAX_MESSAGE_TEXT)
    issues.push(`text must be at most ${MAX_MESSAGE_TEXT} characters`);
  if (!Array.isArray(part.blocks) || !part.blocks.length) {
    issues.push("blocks must be a non-empty array");
    return issues;
  }
  if (part.blocks.length > MAX_BLOCKS) issues.push(`blocks must be at most ${MAX_BLOCKS} items`);
  let tableChars = 0;
  let markdownChars = 0;
  for (const [index, rawBlock] of part.blocks.entries()) {
    const path = `blocks[${index}]`;
    const block = rawBlock as Record<string, unknown> | null;
    if (!block || typeof block !== "object") {
      issues.push(`${path}: must be an object`);
      continue;
    }
    if (block.type === "rich_text") {
      issues.push(...richTextIssues(block.elements, `${path}.elements`));
      continue;
    }
    if (block.type === "markdown") {
      if (typeof block.text !== "string" || !block.text.length)
        issues.push(`${path}: markdown text must be a non-empty string`);
      else markdownChars += block.text.length;
      continue;
    }
    if (block.type === "table") {
      const checked = tableIssues(block, path);
      issues.push(...checked.issues);
      tableChars += checked.chars;
      continue;
    }
    if (block.type === "divider") continue;
    issues.push(`${path}: unknown block type ${String(block.type)}`);
  }
  if (tableChars > MAX_TABLE_CHARS)
    issues.push(`table cells across the message exceed ${MAX_TABLE_CHARS} characters`);
  if (markdownChars > MAX_MARKDOWN_CHARS)
    issues.push(`markdown blocks exceed ${MAX_MARKDOWN_CHARS} characters`);
  return issues;
}

function splitRawByLines(raw: string, limit: number): string[] {
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(trimmed);
    current = "";
  };
  for (const line of raw.split("\n")) {
    if (line.length > limit) {
      flush();
      for (let offset = 0; offset < line.length; offset += limit) {
        const piece = line.slice(offset, offset + limit).trim();
        if (piece) chunks.push(piece);
      }
      continue;
    }
    const next = current ? `${current}\n${line}` : line;
    if (current && next.length > limit) {
      flush();
      current = line;
    } else {
      current = next;
    }
  }
  flush();
  return chunks;
}

function splitRawCode(block: Extract<AstBlock, { kind: "code" }>, limit: number): string[] {
  const rawLines = block.raw.split("\n");
  const open = rawLines[0]?.trimEnd() || "```";
  const marker = open.trim().match(/^(`{3,}|~{3,})/)?.[1] ?? "```";
  const close = marker;
  const overhead = open.length + close.length + 2;
  const budget = Math.max(1, limit - overhead);
  const chunks: string[] = [];
  let batch: string[] = [];
  let chars = 0;
  const flush = () => {
    if (!batch.length) return;
    chunks.push(`${open}\n${batch.join("\n")}\n${close}`);
    batch = [];
    chars = 0;
  };
  for (const line of block.text.split("\n")) {
    if (line.length > budget) {
      flush();
      for (let offset = 0; offset < line.length; offset += budget) {
        const piece = line.slice(offset, offset + budget);
        chunks.push(`${open}\n${piece}\n${close}`);
      }
      continue;
    }
    if (batch.length && chars + line.length + 1 > budget) flush();
    batch.push(line);
    chars += line.length + 1;
  }
  flush();
  return chunks.length ? chunks : [`${open}\n${close}`];
}

function splitRawTable(block: Extract<AstBlock, { kind: "table" }>, limit: number): string[] {
  const rawLines = block.raw.split("\n");
  if (rawLines.length < 2) return splitRawByLines(block.raw, limit);
  const header = rawLines[0];
  const separator = rawLines[1];
  const body = rawLines.slice(2);
  if (!body.length) return [block.raw];
  const headerCells = splitRow(header);
  const headerChars = headerCells.reduce((sum, cell) => sum + cell.length, 0);
  const headerBaseLen = header.length + 1 + separator.length;
  const chunks: string[] = [];
  let rows: string[] = [];
  let cellChars = headerChars;
  let rawLen = headerBaseLen;
  const flush = () => {
    if (!rows.length) return;
    chunks.push([header, separator, ...rows].join("\n"));
    rows = [];
    cellChars = headerChars;
    rawLen = headerBaseLen;
  };
  for (const line of body) {
    const rowChars = splitRow(line).reduce((sum, cell) => sum + cell.length, 0);
    if (
      rows.length &&
      (rows.length >= MAX_TABLE_ROWS - 1 ||
        cellChars + rowChars > MAX_TABLE_CHARS ||
        rawLen + line.length + 1 > limit)
    )
      flush();
    rows.push(line);
    cellChars += rowChars;
    rawLen += line.length + 1;
  }
  flush();
  return chunks.length ? chunks : [block.raw];
}

export function renderSlackMarkdown(source: unknown): SlackRenderedPart[] {
  const text = String(source ?? "")
    .replace(/\r\n?/g, "\n")
    .trim();
  if (!text) return [];
  const pieces: string[] = [];
  for (const block of parseBlocks(text)) {
    if (block.kind === "table") pieces.push(...splitRawTable(block, SLACK_CHUNK_LIMIT));
    else if (block.kind === "code") pieces.push(...splitRawCode(block, SLACK_CHUNK_LIMIT));
    else pieces.push(...splitRawByLines(block.raw, SLACK_CHUNK_LIMIT));
  }
  const chunks: string[] = [];
  let current = "";
  for (const piece of pieces) {
    const trimmed = piece.trim();
    if (!trimmed) continue;
    const next = current ? `${current}\n\n${trimmed}` : trimmed;
    if (current && next.length > SLACK_CHUNK_LIMIT) {
      chunks.push(current);
      current = trimmed;
    } else {
      current = next;
    }
  }
  if (current) chunks.push(current);
  return chunks.map((raw) => ({
    text: slackPlainText(parseSlackMarkdown(raw)),
    blocks: [{ type: "markdown", text: raw }],
  }));
}

export function parseSlackMarkdown(source: unknown): SlackRenderedPart[] {
  const text = String(source ?? "");
  if (!text.trim()) return [];
  const builder = new PartBuilder();
  const blocks = parseBlocks(text);
  for (const [index, block] of blocks.entries()) {
    if (index > 0 && block.kind !== "divider" && blocks[index - 1]?.kind !== "divider")
      builder.addGap();
    if (block.kind === "paragraph") builder.addSection(parseInline(block.text));
    else if (block.kind === "heading") builder.addHeading(headingElements(block.text));
    else if (block.kind === "code") builder.addCode(block.text);
    else if (block.kind === "quote") builder.addQuote(parseInline(block.text));
    else if (block.kind === "list") renderList(builder, block.items);
    else if (block.kind === "table") builder.addTable(block.rows);
    else if (block.kind === "divider") builder.addDivider();
  }
  return builder.finish();
}

/** Plain text fallback for notifications/previews and reply locating. */
export function slackPlainText(parts: SlackRenderedPart[]): string {
  return parts.map((part) => part.text).join("\n\n");
}

export { plainInline };
