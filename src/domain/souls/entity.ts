import { validateSoulContent, validateSoulName } from "./model.ts";

export interface SoulShape {
  id?: number;
  name: string;
  content: string;
  createdBy?: string | null;
  createdAt?: string | null;
  updatedAt?: number;
}

export class Soul<T extends SoulShape = SoulShape> {
  constructor(readonly record: T) {}

  validate(): string | null {
    return validateSoulName(this.record.name) ?? validateSoulContent(this.record.content);
  }

  renameContent(name: string, content: string): T {
    this.record.name = name;
    this.record.content = content;
    return this.record;
  }
}
