export interface ReleaseInfo {
  tag: string;
  prerelease: boolean;
  draft: boolean;
}

interface ParsedVersion {
  core: [number, number, number];
  pre: string[];
}

export const AUTO_UPGRADE_BY = "auto-upgrade";

export function parseVersion(value: unknown): ParsedVersion | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    String(value ?? "").trim(),
  );
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split(".") : [],
  };
}

function comparePre(a: string[], b: string[]): number {
  if (!a.length || !b.length) return b.length - a.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i];
    const right = b[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) return Number(left) - Number(right);
    if (leftNum !== rightNum) return leftNum ? -1 : 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

export function compareVersions(a: unknown, b: unknown): number | null {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (let i = 0; i < 3; i += 1) {
    if (left.core[i] !== right.core[i]) return left.core[i] - right.core[i];
  }
  return comparePre(left.pre, right.pre);
}

export function upgradeTarget(running: string, release: ReleaseInfo | null): string | null {
  if (!release || release.prerelease || release.draft) return null;
  if (!/^v\d+\.\d+\.\d+$/.test(release.tag)) return null;
  const order = compareVersions(release.tag, running);
  return order !== null && order > 0 ? release.tag.slice(1) : null;
}

export function upgradeReason(from: string, to: string): string {
  return `${from} -> ${to}`;
}

export function parseUpgradeReason(reason: unknown): { from: string; to: string } | null {
  const match = /^(\S+) -> (\S+)$/.exec(String(reason ?? ""));
  if (!match || !parseVersion(match[1]) || !parseVersion(match[2])) return null;
  return { from: match[1], to: match[2] };
}
