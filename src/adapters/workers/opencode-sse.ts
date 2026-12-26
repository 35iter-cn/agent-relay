export interface SseResponse {
  body?: {
    getReader?: () => {
      read(): Promise<{ value?: Uint8Array; done?: boolean }>;
    };
  } | null;
}

export async function pumpSse(
  response: SseResponse,
  onBlock: (block: string) => void,
): Promise<void> {
  if (!response.body?.getReader) throw new Error("sse response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value ?? new Uint8Array(), { stream: true });
    const blocks = buffer.split(/\r?\n\r?\n/);
    buffer = blocks.pop() ?? "";
    for (const block of blocks) onBlock(block);
  }
}
