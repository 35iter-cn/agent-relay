export interface HelpVerb {
  verb: string;
  usage: string;
  detail?: string[];
  example?: string;
}

export interface HelpSection {
  heading: string;
  lines: string[] | (() => string[]) | unknown;
}

export interface HelpInput {
  title: string;
  summary?: string[];
  verbs: HelpVerb[];
  sections?: Array<HelpSection | { heading: string; lines: () => string[] }>;
}

// A usage longer than one line carries its own breaks; every line stays copyable.
function usageLines(usage: string, label: string): string[] {
  const [first, ...rest] = String(usage).split("\n");
  return [`${label}${first}`, ...rest.map((line) => `      ${line}`)];
}

// One page per command: every action with its usage, then the sections that answer the
// questions the flags do not (limits, exit codes, flow).
export function renderHelp({ title, summary = [], verbs, sections = [] }: HelpInput): string {
  const lines = [title, ""];
  if (summary.length) lines.push(...summary, "");
  lines.push("usage:");
  for (const item of verbs) {
    lines.push(...usageLines(item.usage, "  "));
    for (const line of item.detail ?? []) lines.push(`      ${line}`);
    if (item.example)
      lines.push(`      example: ${String(item.example).replace(/\n/g, "\n      ")}`);
  }
  for (const section of sections) {
    lines.push("", `${section.heading}:`);
    const content = typeof section.lines === "function" ? section.lines() : section.lines;
    for (const line of Array.isArray(content) ? content : []) lines.push(`  ${String(line)}`);
  }
  return `${lines.join("\n")}\n`;
}
