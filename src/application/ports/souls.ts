export interface SoulRecord {
  id: number;
  name: string;
  content: string;
  createdBy: string | null;
  createdAt: number | null;
  updatedAt: number;
}

export interface SoulRepository {
  list(): SoulRecord[];
  byName(name: string): SoulRecord | null;
  upsert(input: { name: string; content: string; createdBy?: string | null; at?: number }): {
    id: number;
    created: boolean;
    changed: boolean;
  };
  bindConversation(conversationId: number, soulId: number | null): boolean;
  delete(id: number): boolean;
  conversationsUsing(soulId: number): Array<{ id: number }>;
  forConversation(conversationId: number): SoulRecord | null;
  idForConversation(conversationId: number): number | null;
  markSoulChanged(soulId: number): number[];
}
