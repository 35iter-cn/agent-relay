export interface PromptStore {
  read(name: string): string;
}

export interface LoopPromptFiles {
  canonicalPromptPath(configDir: string, id: string): string;
  resolveLoopPrompt(file: string): { text?: string; error?: string };
  validateLoopPrompt(input?: { id?: unknown; configDir?: unknown }): string | null;
}

export interface SchedulePromptFiles {
  writeJobPromptFile(userPromptsDir: string, name: string, prompt: string): string;
  jobPromptPath(userPromptsDir: string, name: string): string;
  promptFileExists(file: string): boolean;
}
