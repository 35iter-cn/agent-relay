import type { Notice } from "../../domain/notices/model.ts";

export interface NoticeRepository {
  insert(notice: Notice, sentAtMs: number): void;
  get(id: string): Notice | null;
  byMessageId(messageId: string): Notice | null;
  all(): Notice[];
  match(replyIds?: string[] | null): Notice | null;
  nextSeq(): number;
}
