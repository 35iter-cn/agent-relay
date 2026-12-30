#!/usr/bin/env bun
import { appendFileSync } from "node:fs";

const spawnLog = process.env.OMP_STUB_SPAWN_LOG;
if (spawnLog) appendFileSync(spawnLog, "spawn\n");

const out = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
let seq = 0;
let buffer = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index = buffer.indexOf("\n");
  while (index >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    index = buffer.indexOf("\n");
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    const id = record.id;
    const respond = (result) => out({ jsonrpc: "2.0", id, result });
    if (record.method === "initialize") {
      respond({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { close: {} },
        },
        _meta: { steering: { supported: true } },
      });
    } else if (record.method === "session/new") {
      seq += 1;
      respond({ sessionId: `e2e-omp-${seq}-${process.pid}` });
    } else if (record.method === "session/load") {
      respond({});
    } else if (record.method === "session/prompt") {
      const sid = String(record.params?.sessionId ?? "");
      const update = (payload) =>
        out({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: sid, update: payload },
        });
      update({
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: `NARRATION-BEFORE-TOOL ${"x".repeat(220)}`,
        },
      });
      update({
        sessionUpdate: "tool_call",
        toolCallId: "call-1",
        title: "bash",
        kind: "execute",
        status: "in_progress",
      });
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-1",
        status: "completed",
      });
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `OMP-FINAL-${sid}` },
      });
      respond({ stopReason: "max_tokens" });
    } else if (record.method === "_session/steering") {
      respond({ outcome: "injected" });
    } else if (record.method === "session/close" || record.method === "session/cancel") {
      respond({});
    } else if (id !== undefined) {
      respond({});
    }
  }
});
process.stdin.on("end", () => process.exit(0));
setInterval(() => {}, 1_000);
