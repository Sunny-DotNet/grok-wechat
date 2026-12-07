import { isAuthorizedUser } from "./authz.ts";
import { MessageItemType, MessageState, MessageType, type WeixinMessage } from "./types.ts";

export type InboundDisposition = "accept" | "unauthorized" | "skip";

export function classifyMessage(
  message: WeixinMessage,
  boundUserId: string | undefined,
  botId: string | undefined,
  allowlist: readonly string[],
): InboundDisposition {
  if (message.message_type === MessageType.BOT) return "skip";
  if (botId && message.from_user_id === botId) return "skip";
  if (message.message_state === MessageState.GENERATING) return "skip";
  const groupId = message.group_id?.trim();
  const inGroup = Boolean(groupId && groupId !== "0");
  const authorized = isAuthorizedUser(message.from_user_id, boundUserId, allowlist);
  if (inGroup) return authorized ? "skip" : "unauthorized";
  if (!authorized) return "unauthorized";
  if (!hasDisplayableContent(message)) return "skip";
  return "accept";
}

export function hasDisplayableContent(message: WeixinMessage): boolean {
  for (const item of message.item_list ?? []) {
    if (item.text_item?.text?.trim()) return true;
    if (item.voice_item?.text?.trim()) return true;
    if (item.ref_msg?.title?.trim()) return true;
    if (item.type === MessageItemType.IMAGE || item.type === MessageItemType.FILE || item.type === MessageItemType.VIDEO || item.type === MessageItemType.VOICE) {
      return true;
    }
  }
  return false;
}

export function messageText(message: WeixinMessage): string {
  const lines: string[] = [];
  for (const item of message.item_list ?? []) {
    const text = item.text_item?.text?.trim();
    if (text) lines.push(text);
    const transcript = item.voice_item?.text?.trim();
    if (transcript) lines.push(transcript);
    const quoted = item.ref_msg?.title?.trim();
    if (quoted) lines.push(`Quoted: ${quoted}`);
  }
  return lines.join("\n").trim();
}
