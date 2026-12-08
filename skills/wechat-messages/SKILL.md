---
name: wechat-messages
description: Send and receive WeChat ClawBot messages, typing indicators, and image, video, or file attachments. Use when the user mentions WeChat, Weixin, ClawBot, or a message that should be delivered to or read from WeChat.
---

# WeChat messages

WeChat does not render Markdown. `wechat_send_text` converts Markdown to plain text and splits long replies. Write the reply as normal sentences anyway, not as a Markdown document.

If `wechat_session` says `connected` is false, follow the WeChat connect skill before sending or receiving.

## Who you may talk to

- Default recipient is the bound user, the account that scanned the QR code.
- Pass `to_user_id` only when it is that user or an id already listed by `wechat_session` in `allowlist`.
- The server rejects everyone else. Do not retry a forbidden recipient with a different id.
- Group chats are ignored. If `ignored_unauthorized` is greater than zero, you may tell the bound user that other senders were ignored. Do not ask for those messages and do not invent their contents.

## Receive

1. Call `wechat_receive_messages`. Use `wait_ms` around 15000 when you are waiting for the user.
2. Answer each returned message. Text is in `text`. Voice is a transcript only; this connector does not decode silk audio. Images may arrive as image blocks.
3. A `session_paused` error means WeChat paused the account for about an hour. Tell the user the `paused_until` time and stop polling.

## Reply

1. If you need time before the answer, call `wechat_set_typing` with `status` `typing`. Cancel it if you stop without sending.
2. Send the answer with `wechat_send_text`. That tool shows typing and clears it. Do not also wrap the reply in Markdown such as headings, tables, or fenced code.
3. Check `plain_preview` if you need to see what WeChat actually received.
4. For a photo, video, or file the user asked to send, call `wechat_send_media` with base64 bytes, at most 3 MB. Put words in `caption`; they are sent as a separate plain-text bubble. Do not try to send a voice note.

## First message

After a new login, the user must send the first chat in WeChat ClawBot. Receive that message, then reply. A reply with no prior inbound message can be missing a conversation context; if a send warns about that, ask the user to message the ClawBot chat first and try again.
