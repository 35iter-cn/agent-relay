export const TYPE_BY_EXT = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

export function mimeForExt(ext) {
  return TYPE_BY_EXT[String(ext ?? "").toLowerCase()] ?? null;
}
