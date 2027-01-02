import type { NoticeService } from "../../../application/usecases/notices/service.ts";
import { now as clockNow } from "../../../../shared/clock.ts";
import type { CommandInput, CommandResult, CommandUseCase } from "../model.ts";

export class EmitNoticeCommand implements CommandUseCase {
  constructor(private readonly notices: NoticeService) {}

  async execute(command: CommandInput): Promise<CommandResult> {
    const notice = await this.notices.emit({
      head: command.head ?? "",
      text: command.text ?? "",
      prompt: command.prompt ?? "",
      channel: command.channel ?? null,
      group: command.group ?? "",
      thread: command.thread ?? null,
      botId: command.botId ?? null,
      at: clockNow(),
    });
    return { ok: true, id: notice.id, messageId: notice.messageId, channel: notice.channel };
  }
}

export class ListNotices implements CommandUseCase {
  constructor(private readonly notices: NoticeService) {}

  execute(): CommandResult {
    return { ok: true, rows: this.notices.all() };
  }
}

export class ShowNotice implements CommandUseCase {
  constructor(private readonly notices: NoticeService) {}

  execute(command: CommandInput): CommandResult {
    const notice = this.notices.get(String(command.id ?? command.name ?? ""));
    return notice ? { ok: true, notice } : { ok: false, refused: "unknown-notice" };
  }
}
