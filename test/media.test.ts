import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractMedia } from "../src/infra/fs/media.ts";
import { mediaHash } from "../src/domain/jobs/media.ts";

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "relay-media-"));
  return (name, bytes = "png-bytes") => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
}

const ref = (path) => `![](${path})`;

test("TC-M1 a lone reference line between paragraphs is removed without leaving a blank line", () => {
  const make = sandbox();
  const png = make("a.png");
  const parsed = extractMedia(`first segment\n\n${ref(png)}\n\nsecond segment`);
  assert.equal(parsed.text, "first segment\n\nsecond segment");
  assert.deepEqual(
    parsed.files.map((file) => file.path),
    [png],
  );
});

test("TC-M2 a reference on the first line leaves no leading newline", () => {
  const make = sandbox();
  const png = make("a.png");
  assert.equal(extractMedia(`${ref(png)}\ntitle body`).text, "title body");
});

test("TC-M3 a reference on the last line leaves no trailing newline", () => {
  const make = sandbox();
  const png = make("a.png");
  assert.equal(extractMedia(`body\n${ref(png)}`).text, "body");
});

test("TC-M4 a reference between two list lines leaves the list adjacent", () => {
  const make = sandbox();
  const png = make("a.png");
  assert.equal(extractMedia(`• first\n${ref(png)}\n• second`).text, "• first\n• second");
});

test("TC-M5 a reference sharing a line with prose is left byte-for-byte alone", () => {
  const make = sandbox();
  const png = make("a.png");
  const answer = `see the red part ${ref(png)} in the image below`;
  const parsed = extractMedia(answer);
  assert.equal(parsed.text, answer);
  assert.deepEqual(parsed.files, []);
});

test("TC-M6 a remote reference becomes a link while a relative path is still dropped and counted", () => {
  const make = sandbox();
  const png = make("a.png");
  const parsed = extractMedia(
    `conclusion\n![](./rel.png)\n![](https://example.com/x.png)\n${ref(png)}`,
  );
  assert.equal(
    parsed.text,
    `conclusion\n[https://example.com/x.png](https://example.com/x.png)\n(1 attachment references could not be read; not sent)`,
  );
  assert.deepEqual(
    parsed.files.map((file) => file.path),
    [png],
  );
});

test("TC-M13 a reply that only points at a remote image keeps the link and uploads nothing", () => {
  const parsed = extractMedia("look at the image ![a](https://example.com/x.png)");
  assert.equal(
    parsed.text,
    "look at the image ![a](https://example.com/x.png)",
    "a mid-line reference is left alone",
  );
  const alone = extractMedia("conclusion\n![image](https://example.com/x.png)");
  assert.equal(alone.text, "conclusion\n[image](https://example.com/x.png)");
  assert.deepEqual(alone.files, []);
  assert.deepEqual(alone.invalid, []);
});

test("TC-M7 an extension outside the attachment whitelist is dropped and counted", () => {
  const make = sandbox();
  const bin = make("unknown.xyz");
  const parsed = extractMedia(`conclusion\n${ref(bin)}`);
  assert.equal(parsed.text, `conclusion\n(1 attachment references could not be read; not sent)`);
  assert.deepEqual(parsed.files, []);
});

test("TC-M8 a missing file is dropped and counted", () => {
  const parsed = extractMedia(`conclusion\n![](/nonexistent/relay-media.png)`);
  assert.equal(parsed.text, `conclusion\n(1 attachment references could not be read; not sent)`);
});

test("TC-M9 a file over the byte limit is dropped and counted", () => {
  const make = sandbox();
  const png = make("big.png", "x".repeat(64));
  const parsed = extractMedia(`conclusion\n${ref(png)}`, { maxBytes: 10 });
  assert.equal(parsed.text, `conclusion\n(1 attachment references could not be read; not sent)`);
  assert.deepEqual(parsed.files, []);
});

test("TC-M10 a reply with more than eight references keeps every attachment", () => {
  const make = sandbox();
  const paths = ["a", "b", "c", "d", "e", "f", "g", "h", "i"].map((name) => make(`${name}.png`));
  const parsed = extractMedia(`nine images\n${paths.map(ref).join("\n")}`);
  assert.equal(parsed.files.length, 9);
  assert.deepEqual(
    parsed.files.map((file) => file.path),
    paths,
  );
  assert.equal(parsed.text, "nine images");
});

test("TC-M11 the media hash ignores order-irrelevant noise but follows size and mtime", () => {
  const make = sandbox();
  const png = make("a.png");
  const [file] = extractMedia(ref(png)).files;
  const first = mediaHash([file]);
  assert.equal(mediaHash([{ ...file }]), first);
  assert.notEqual(mediaHash([{ ...file, size: file.size + 1 }]), first);
  const later = new Date(Date.now() + 5_000);
  utimesSync(png, later, later);
  const [restat] = extractMedia(ref(png)).files;
  assert.notEqual(mediaHash([restat]), first);
});

test("TC-M12 an answer without references comes back unchanged", () => {
  const answer = "  \nfirst segment\n\n\nsecond segment  \n";
  const parsed = extractMedia(answer);
  assert.equal(parsed.text, answer);
  assert.deepEqual(parsed.files, []);
});

test("TC-M14 video, audio and document references become attachments with their mime", () => {
  const make = sandbox();
  const clip = make("clip.mp4", "mp4-bytes");
  const report = make("report.PDF", "pdf-bytes");
  const sheet = make("sheet.xlsx", "xlsx-bytes");
  const track = make("track.mp3", "mp3-bytes");
  const answer = `conclusion\n${ref(clip)}\n${ref(report)}\n${ref(sheet)}\n${ref(track)}`;
  const parsed = extractMedia(answer);
  assert.equal(parsed.text, "conclusion");
  assert.deepEqual(
    parsed.files.map((file) => [file.name, file.mime]),
    [
      ["clip.mp4", "video/mp4"],
      ["report.PDF", "application/pdf"],
      ["sheet.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
      ["track.mp3", "audio/mpeg"],
    ],
  );
  assert.deepEqual(parsed.invalid, []);
});
