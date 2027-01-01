import { asClass, type AwilixContainer } from "awilix";
import { NoticeStore } from "./store.ts";
import { NoticeService } from "./service.ts";

export function registerNotices(container: AwilixContainer): void {
  container.register({
    noticeStore: asClass(NoticeStore).singleton(),
    notices: asClass(NoticeService).singleton(),
  });
}
