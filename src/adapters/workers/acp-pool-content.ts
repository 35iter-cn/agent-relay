import type { WorkerPromptInput } from "../../application/contracts/runtime.ts";

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export type AcpPoolContentFn = (
  text: unknown,
  images?: WorkerPromptInput["images"],
) => AcpContentBlock[];
