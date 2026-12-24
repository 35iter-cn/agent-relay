#!/usr/bin/env bun

export function chunkText(text: unknown, limit: number): string[] {
  if (!Number.isInteger(limit) || limit <= 0) throw new Error(`invalid chunk limit: ${limit}`);
  const source = String(text ?? "");
  if (!source) return [""];
  const chunks: string[] = [];
  let buffer = "";
  for (const line of source.split("\n")) {
    const piece = buffer ? `${buffer}\n${line}` : line;
    if (buffer && length(piece) > limit) {
      chunks.push(buffer);
      buffer = line;
    } else {
      buffer = piece;
    }
    while (length(buffer) > limit) {
      const [head, rest] = splitAt(buffer, limit);
      chunks.push(head);
      buffer = rest;
    }
  }
  if (buffer) chunks.push(buffer);
  return chunks.length ? chunks : [""];
}

function length(value: string): number {
  return [...value].length;
}

function splitAt(value: string, limit: number): [string, string] {
  const chars = [...value];
  return [chars.slice(0, limit).join(""), chars.slice(limit).join("")];
}
