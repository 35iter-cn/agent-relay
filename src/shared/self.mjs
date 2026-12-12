import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * cli.mjs 的自身路径，钉在本模块（src/shared/）的位置上：checkout 里跑、包里跑、
 * 被软链调用，拿到的都是同一份可执行文件。不读 `process.argv[1]`——那是被调用的
 * 路径，worktree 的 daemon 会因此把 worker 指到别的检出上。
 */
const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.mjs");

/** 起这个程序要的 argv 前缀：运行时 + cli.mjs 的自身路径。 */
export function selfCommand({ execPath = process.execPath, cliPath = CLI_PATH } = {}) {
  return [execPath, cliPath];
}