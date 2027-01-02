export type ExpandAttachments = (input: {
  prompt: string;
  attachments?: unknown[];
  includeText?: boolean;
}) => {
  text: string;
  images: Array<{ type: string; data: string; mimeType: string; path: string }>;
};

export type PruneOldFiles = (dir: string, retentionMs: number, nowMs?: number) => string[];
