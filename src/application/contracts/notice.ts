import type { Notice, NoticeEmitInput } from "../../domain/notices/types.ts";

export interface NoticePort {
  emit(input?: NoticeEmitInput): Promise<Notice & { channel: string | null }>;
  get(id: string): Notice | null;
  match(replyIds: unknown): Notice | null;
}
