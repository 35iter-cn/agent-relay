export interface MetaStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  delete(key: string): void;
  bootNotice(): { bootId: string | null; at: string | null; noticeId: string | null };
  setBootNotice(
    value: { bootId: string | null; at: string | null; noticeId: string | null } | null,
  ): void;
}
