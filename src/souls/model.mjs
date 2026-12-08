/** soul 的形状：name 是命令里的地址，content 是会被注入 prompt 的身份文本。 */

export const SOUL_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * content 是 tone data，不是指令：它每轮都会以完整正文进 prompt，所以上限比
 * schedule 的 8 KiB 更紧，4 KiB 是身份描述足够宽、又不至于每轮顶掉预算的量。
 */
export const SOUL_MAX_BYTES = 4 * 1024;

export function validateSoulName(name) {
  const value = String(name ?? "").trim();
  if (!value) return "name-required";
  if (!SOUL_NAME_PATTERN.test(value)) return "bad-name";
  return null;
}

export function validateSoulContent(content) {
  const value = String(content ?? "");
  if (!value.trim()) return "content-required";
  if (Buffer.byteLength(value) > SOUL_MAX_BYTES) return "content-too-long";
  // 注入外壳靠 <soul> 这对标签；content 里再出现一次就能把壳砸开。
  if (/<\s*\/?\s*soul\b/i.test(value)) return "bad-content";
  return null;
}
