import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileCommandQueue } from "../src/relay/adapters/commands/file-command-queue.ts";
import { DispatchCommand } from "../src/relay/adapters/commands/dispatch-command.ts";
import { DrainCommands } from "../src/relay/adapters/commands/drain-commands.ts";
import type {
  CommandInput,
  CommandResult,
  CommandUseCase,
} from "../src/relay/adapters/commands/model.ts";

describe("operations command gateway", () => {
  test("dispatch routes each op to its action use case and refuses unknown ops", async () => {
    const seen: CommandInput[] = [];
    const handler: CommandUseCase = {
      execute(command): CommandResult {
        seen.push(command);
        return { ok: true, op: command.op };
      },
    };
    const dispatch = new DispatchCommand({ "turn-list": handler, stop: handler });
    expect(await dispatch.execute({ op: "turn-list" })).toEqual({ ok: true, op: "turn-list" });
    expect(await dispatch.execute({ op: "stop" })).toEqual({ ok: true, op: "stop" });
    expect(seen).toHaveLength(2);
    expect(await dispatch.execute({ op: "unknown" })).toEqual({
      ok: false,
      refused: "unknown-command",
    });
  });

  test("drain removes files, skips expired commands, records results and exits on stop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-command-queue-"));
    const queue = new FileCommandQueue(dir);
    const now = new Date().toISOString();
    writeFileSync(join(dir, "001.json"), JSON.stringify({ at: now, op: "stop" }));
    writeFileSync(
      join(dir, "002.json"),
      JSON.stringify({ at: new Date(0).toISOString(), op: "turn-list" }),
    );
    writeFileSync(join(dir, "003.json"), JSON.stringify({ at: now, op: "boom" }));
    const dispatch = new DispatchCommand({
      stop: { execute: () => ({ ok: true }) },
      boom: {
        execute: () => {
          throw new Error("boom");
        },
      },
    });
    const exits: number[] = [];
    const drain = new DrainCommands(queue, dispatch, (code) => exits.push(code));
    expect(await drain.execute()).toBe(2);
    expect(existsSync(join(dir, "001.json"))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "001.json.result"), "utf8"))).toEqual({ ok: true });
    expect(existsSync(join(dir, "002.json"))).toBe(false);
    expect(existsSync(join(dir, "002.json.result"))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "003.json.result"), "utf8"))).toEqual({
      ok: false,
      refused: "failed",
    });
    expect(exits).toEqual([0]);
  });
});
