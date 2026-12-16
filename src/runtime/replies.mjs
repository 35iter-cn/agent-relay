// The only place relay writes its own words. A message is `{code}:{localIso} {body}`;
// the code says what kind of event it was, the time names this occurrence, and the
// body is one short sentence. Reasons and next steps live in logs and the CLI.
import { localIso } from "../shared/time.mjs";

export const MESSAGES = {
  E1001: () => "启动配置不完整",
  E1002: () => "这次没有可停的轮次",
  E1003: () => "排队的轮次已撤掉",
  E2001: () => "这次没开起来",
  E2002: () => "中途断开了",
  E3001: () => "这次没有回答",
  E3002: () => "这一轮的提问没法在这里应答",
  E3003: () => "这个 Agent 的额度用尽了",
  E4001: () => "有内容没有送达",
  E4002: () => "这次排程没有可回复的 thread",
  E4003: () => "这次没有可继续的会话",
  E5001: () => "这次被中止了",
  E5002: () => "这轮 loop 被中止了",
  N1001: () => "relay 已启动",
  N1002: () => "relay 已重启",
  N2001: () => "loop 已暂停",
  N2002: () => "loop 触发限速",
  N3001: () => "任务卡住了",
  N3002: () => "这一轮跑得久",
  N4001: () => "队列积压，暂停接单",
  N5001: () => "当前版本不支持跨主机 bot 交接",
  N9000: () => "外部通知",
  E6001: () => "重启失败",
};

// `title` is the external sender's short sentence (N9000); the table's body is the
// fallback when there is none.
export function messageText(code, at, { title } = {}) {
  const body = MESSAGES[code];
  if (!body) throw new Error(`unknown code ${code}`);
  return `${code}:${localIso(at)} ${title ?? body()}`;
}

export const replyText = messageText;
export const noticeText = messageText;
