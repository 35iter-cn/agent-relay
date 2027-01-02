import { describe, expect, test } from "bun:test";
import {
  MAX_MARKDOWN_CHARS,
  SLACK_CHUNK_LIMIT,
  parseSlackMarkdown,
  renderSlackMarkdown,
  slackPartIssues,
  type SlackBlock,
  type RichTextElement,
} from "../src/relay/adapters/slack/model/markdown.ts";

function richElements(blocks: SlackBlock[]): RichTextElement[] {
  return blocks.flatMap((block) => (block.type === "rich_text" ? block.elements : []));
}

describe("Slack Markdown AST", () => {
  test("nested ordered lists continue numbering with offset", () => {
    const source = [
      "具体流程：",
      "1. 注册",
      "2. 选镜像",
      "   - 懒人路线",
      "   ○ 自己装路线",
      "3. 打开界面",
      "4. 注意磁盘",
    ].join("\n");
    const [part] = parseSlackMarkdown(source);
    const elements = richElements(part.blocks);
    const lists = elements.filter((element) => element.type === "rich_text_list");
    expect(lists).toHaveLength(3);
    expect(lists[0].style).toBe("ordered");
    expect((lists[0] as { indent?: number }).indent).toBeUndefined();
    expect(lists[0].type === "rich_text_list" && lists[0].elements).toHaveLength(2);
    expect(lists[1]).toMatchObject({ style: "bullet", indent: 1 });
    expect(lists[2]).toMatchObject({ style: "ordered", offset: 2 });
    expect(lists[2].type === "rich_text_list" && lists[2].elements).toHaveLength(2);
    expect(part.text).toContain("3. 打开界面");
    expect(part.text).toContain("4. 注意磁盘");
    expect(part.text).not.toContain("○");
    expect(part.text).not.toContain("1. 打开界面");
  });

  test("code fences stay opaque and tables become table blocks", () => {
    const source = [
      "Intro",
      "",
      "```ts",
      "1. not a list",
      "**not bold**",
      "```",
      "",
      "| name | value |",
      "| --- | --- |",
      "| a | 1 |",
      "| b | 2 |",
    ].join("\n");
    const [part] = parseSlackMarkdown(source);
    const elements = richElements(part.blocks);
    const code = elements.find((element) => element.type === "rich_text_preformatted");
    expect(code).toBeDefined();
    expect(code?.type === "rich_text_preformatted" && code.elements[0]).toEqual({
      type: "text",
      text: "1. not a list\n**not bold**",
    });
    const table = part.blocks.find((block) => block.type === "table");
    expect(table).toEqual({
      type: "table",
      rows: [
        [
          { type: "raw_text", text: "name" },
          { type: "raw_text", text: "value" },
        ],
        [
          { type: "raw_text", text: "a" },
          { type: "raw_text", text: "1" },
        ],
        [
          { type: "raw_text", text: "b" },
          { type: "raw_text", text: "2" },
        ],
      ],
    });
  });

  test("inline formatting, links and mentions map to rich text elements", () => {
    const [part] = parseSlackMarkdown(
      "Hello **bold** [docs](https://example.com) <@U01234567> `<@U09876543>`",
    );
    const section = richElements(part.blocks).find((el) => el.type === "rich_text_section");
    expect(section?.type === "rich_text_section" && section.elements).toEqual([
      { type: "text", text: "Hello " },
      { type: "text", text: "bold", style: { bold: true } },
      { type: "text", text: " " },
      { type: "link", url: "https://example.com", text: "docs" },
      { type: "text", text: " " },
      { type: "user", user_id: "U01234567" },
      { type: "text", text: " " },
      { type: "user", user_id: "U09876543" },
    ]);
  });

  test("a nested list restarts under a new parent while the outer list keeps numbering", () => {
    const source = [
      "1. outer one",
      "2. outer two",
      "   1. inner one",
      "   2. inner two",
      "3. outer three",
      "   1. fresh inner",
      "4. outer four",
    ].join("\n");
    const [part] = parseSlackMarkdown(source);
    const lists = richElements(part.blocks).filter(
      (element): element is Extract<RichTextElement, { type: "rich_text_list" }> =>
        element.type === "rich_text_list",
    );
    expect(
      lists.map((list) => [list.style, list.indent ?? 0, list.offset ?? 0, list.elements.length]),
    ).toEqual([
      ["ordered", 0, 0, 2],
      ["ordered", 1, 0, 2],
      ["ordered", 0, 2, 1],
      ["ordered", 1, 0, 1],
      ["ordered", 0, 3, 1],
    ]);
    expect(part.text).toContain("3. outer three");
    expect(part.text).toContain("4. outer four");
    expect(part.text).toContain("  1. fresh inner");
  });

  test("headings, quotes, code and dividers stay structured", () => {
    const source = [
      "## Title",
      "",
      "> quoted **text**",
      "",
      "```",
      "line 1",
      "line 2",
      "```",
      "",
      "---",
    ].join("\n");
    const [part] = parseSlackMarkdown(source);
    const elements = richElements(part.blocks);
    expect(
      elements.some(
        (element) =>
          element.type === "rich_text_section" &&
          element.elements[0]?.type === "text" &&
          element.elements[0].style?.bold,
      ),
    ).toBe(true);
    expect(elements.some((element) => element.type === "rich_text_quote")).toBe(true);
    expect(elements.some((element) => element.type === "rich_text_preformatted")).toBe(true);
    expect(part.blocks.some((block) => block.type === "divider")).toBe(true);
    expect(slackPartIssues(part)).toEqual([]);
  });

  test("tables split within row and character limits and repeat the header", () => {
    const source = [
      "| name | value |",
      "| --- | --- |",
      ...Array.from({ length: 150 }, (_, index) => `| row ${index} | ${index} |`),
    ].join("\n");
    const parts = parseSlackMarkdown(source);
    const tables = parts.flatMap((part) =>
      part.blocks.filter(
        (block): block is Extract<SlackBlock, { type: "table" }> => block.type === "table",
      ),
    );
    expect(tables.length).toBe(2);
    expect(tables[0].rows.length).toBe(100);
    expect(tables[1].rows.length).toBe(52);
    for (const table of tables) {
      expect(table.rows.length).toBeLessThanOrEqual(100);
      expect(table.rows[0]).toEqual([
        { type: "raw_text", text: "name" },
        { type: "raw_text", text: "value" },
      ]);
      expect(table.rows.every((row) => row.length <= 20)).toBe(true);
    }
    for (const part of parts) expect(slackPartIssues(part)).toEqual([]);
  });

  test("tables share the per-message table character budget and oversized tables spill over", () => {
    const table = (prefix: string) =>
      [
        `| ${prefix} | value |`,
        "| --- | --- |",
        ...Array.from({ length: 20 }, (_, index) => `| ${prefix} ${index} | ${"x".repeat(240)} |`),
      ].join("\n");
    const source = [table("one"), table("two"), table("three")].join("\n\n");
    const parts = parseSlackMarkdown(source);
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(slackPartIssues(part)).toEqual([]);
      const tableChars = part.blocks
        .filter((block): block is Extract<SlackBlock, { type: "table" }> => block.type === "table")
        .flatMap((block) => block.rows.flat())
        .reduce((sum, cell) => sum + cell.text.length, 0);
      expect(tableChars).toBeLessThanOrEqual(10_000);
      for (const block of part.blocks) {
        if (block.type === "table") expect(block.rows.length).toBeLessThanOrEqual(100);
      }
    }
  });

  test("validation rejects invalid list indent, offsets and table shapes", () => {
    const section = (text: string) => ({
      type: "rich_text_section" as const,
      elements: [{ type: "text" as const, text }],
    });
    const rich = (element: unknown) => ({
      text: "x",
      blocks: [{ type: "rich_text", elements: [element] }],
    });
    expect(
      slackPartIssues(
        rich({ type: "rich_text_list", style: "ordered", indent: 9, elements: [section("x")] }),
      ),
    ).toContain("blocks[0].elements[0]: indent must be an integer from 0 to 8");
    expect(
      slackPartIssues(
        rich({ type: "rich_text_list", style: "ordered", offset: -1, elements: [section("x")] }),
      ),
    ).toContain("blocks[0].elements[0]: offset must be a non-negative integer");
    const rows = Array.from({ length: 2 }, () =>
      Array.from({ length: 21 }, () => ({ type: "raw_text", text: "x" })),
    );
    expect(slackPartIssues({ text: "x", blocks: [{ type: "table", rows }] })).toContain(
      "blocks[0].rows[0]: row must be at most 20 cells",
    );
  });

  test("top-level blocks get a blank spacer line while lists stay compact", () => {
    const source = ["Intro", "", "## Heading", "", "- one", "- two", "", "Outro"].join("\n");
    const [part] = parseSlackMarkdown(source);
    const elements = richElements(part.blocks);
    expect(elements.map((element) => element.type)).toEqual([
      "rich_text_section",
      "rich_text_section",
      "rich_text_section",
      "rich_text_section",
      "rich_text_list",
      "rich_text_section",
      "rich_text_section",
    ]);
    const spacer = elements[1];
    expect(
      spacer.type === "rich_text_section" &&
        spacer.elements[0]?.type === "text" &&
        spacer.elements[0].text.trim(),
    ).toBe("");
    expect(part.text).toBe("Intro\n\nHeading\n\n- one\n- two\n\nOutro");
    expect(slackPartIssues(part)).toEqual([]);
  });

  test("a list that does not fit the current part moves intact to the next part", () => {
    const source = ["a".repeat(7995), "", "1. one", "2. two"].join("\n");
    const parts = parseSlackMarkdown(source);
    expect(parts).toHaveLength(2);
    const list = richElements(parts[1].blocks).find((element) => element.type === "rich_text_list");
    expect(list?.type === "rich_text_list" && list.elements.length).toBe(2);
    expect(parts[0].text).toBe("a".repeat(7995));
    expect(parts[1].text).toBe("1. one\n2. two");
  });

  test("long code blocks split into preformatted chunks without truncation", () => {
    const lines = Array.from({ length: 1500 }, (_, index) => `line ${index} ${"y".repeat(8)}`);
    const parts = parseSlackMarkdown(["```", ...lines, "```"].join("\n"));
    expect(parts.length).toBeGreaterThan(1);
    const texts = parts.flatMap((part) =>
      richElements(part.blocks)
        .filter((element) => element.type === "rich_text_preformatted")
        .map((element) =>
          element.elements.map((item) => (item.type === "text" ? item.text : "")).join(""),
        ),
    );
    expect(texts.join("\n")).toContain("line 1499");
    for (const part of parts) expect(slackPartIssues(part)).toEqual([]);
  });

  test("markdown block mode preserves raw markdown and builds a plain preview", () => {
    const source = [
      "Intro with **bold** and [link](https://example.com)",
      "",
      "## Heading",
      "",
      "1. one",
      "   - child",
      "2. two",
      "",
      "```ts",
      "	const x = 1;",
      "```",
      "",
      "| a | b |",
      "| --- | --- |",
      "| 1 | 2 |",
    ].join("\n");
    const parts = renderSlackMarkdown(source);
    expect(parts).toHaveLength(1);
    expect(parts[0].blocks).toEqual([{ type: "markdown", text: source }]);
    expect(parts[0].text).toContain("Intro with bold and link");
    expect(parts[0].text).toContain("Heading");
    expect(parts[0].text).toContain("1. one");
    expect(parts[0].text).not.toContain("**");
    expect(slackPartIssues(parts[0])).toEqual([]);
  });

  test("markdown block mode splits long output at block boundaries and keeps fences balanced", () => {
    const lines = Array.from({ length: 1200 }, (_, index) => `line ${index} ${"z".repeat(8)}`);
    const parts = renderSlackMarkdown(["```ts", ...lines, "```"].join("\n"));
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts) {
      expect(slackPartIssues(part)).toEqual([]);
      const block = part.blocks[0];
      expect(block.type).toBe("markdown");
      if (block.type === "markdown") {
        expect(block.text.length).toBeLessThanOrEqual(SLACK_CHUNK_LIMIT);
        expect(block.text.startsWith("```ts\n")).toBe(true);
        expect(block.text.endsWith("\n```")).toBe(true);
      }
    }
    expect(parts.flatMap((part) => part.text).join("\n")).toContain("line 1199");
  });

  test("markdown block mode splits oversized tables with the header repeated", () => {
    const source = [
      "| name | value |",
      "| --- | --- |",
      ...Array.from({ length: 150 }, (_, index) => `| row ${index} | ${index} |`),
    ].join("\n");
    const parts = renderSlackMarkdown(source);
    const markdown = parts.flatMap((part) =>
      part.blocks
        .filter(
          (block): block is Extract<SlackBlock, { type: "markdown" }> => block.type === "markdown",
        )
        .map((block) => block.text),
    );
    const headers = markdown.join("\n\n").match(/\| name \| value \|/g) ?? [];
    expect(headers.length).toBe(2);
    for (const part of parts) expect(slackPartIssues(part)).toEqual([]);
  });

  test("markdown block validation enforces text and cumulative limits", () => {
    expect(slackPartIssues({ text: "x", blocks: [{ type: "markdown", text: "" }] })).toContain(
      "blocks[0]: markdown text must be a non-empty string",
    );
    expect(
      slackPartIssues({
        text: "x",
        blocks: [
          { type: "markdown", text: "a".repeat(MAX_MARKDOWN_CHARS) },
          { type: "markdown", text: "b" },
        ],
      }),
    ).toContain(`markdown blocks exceed ${MAX_MARKDOWN_CHARS} characters`);
  });

  test("long lists split by chunk limit and keep ordered offsets", () => {
    const lines = Array.from({ length: 1000 }, (_, index) => `${index + 1}. item ${index + 1}`);
    const parts = parseSlackMarkdown(lines.join("\n"));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts[0].text.length).toBeLessThanOrEqual(SLACK_CHUNK_LIMIT + 120);
    const second = richElements(parts[1].blocks).find(
      (element) => element.type === "rich_text_list",
    );
    expect(second?.type === "rich_text_list" && second.offset).toBeGreaterThan(0);
    expect(parts[1].text).toMatch(/^\d+\. item/);
    const firstLines = parts[0].text.split("\n").length;
    expect(parts[1].text.startsWith(`${firstLines + 1}. item`)).toBe(true);
    for (const part of parts) expect(slackPartIssues(part)).toEqual([]);
  });
});
