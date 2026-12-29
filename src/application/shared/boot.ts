export function shouldAnnounceBoot(previousId: string | null, currentId: string | null): boolean {
  if (!currentId) return false;
  return previousId !== currentId;
}
