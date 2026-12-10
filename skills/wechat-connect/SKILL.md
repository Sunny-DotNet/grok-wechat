---
name: wechat-connect
description: Connect a Grok bot to WeChat with the official ClawBot QR login. Use when the user wants to link, scan, log in, reconnect, or check the WeChat session, or when a WeChat tool reports not_connected.
---

# Connect WeChat

Use the official WeChat ClawBot plugin and the iLink API. Do not use personal-account bridges, web WeChat, or unofficial protocols.

This plugin is one shared service. The person using this Grok install has their own WeChat channel. You cannot see or send from another installer's WeChat. The account that scans the QR code is the only WeChat user this channel serves.

## Before login

1. Call `wechat_session`.
2. If `connected` is true, tell the user the bound user id and stop. Do not start a second login unless they asked to reconnect.
3. If `paused_until` is set, wait until that time. Do not keep polling WeChat.

## Show the QR code

1. Call `wechat_start_login`. Leave `verify_pin` unset unless the user explicitly wants the phone PIN check.
2. Show the QR image from the tool result. The SVG is also in `qr_svg` if the client does not render the image block.
3. Tell the user to scan it from WeChat, not from the system camera:
   - iOS 8.0.70 or newer, or Android 8.0.69 or newer
   - Me → Settings → Plugins → WeChat ClawBot → Scan
4. If that plugin entry is missing, say the feature is still rolling out to accounts. Do not invent another login path.
5. Do not paste the QR payload into a third-party QR website.

## Wait for confirmation

Call `wechat_login_poll` and repeat while `status` is `wait` or `scaned`.

- `needs_pin`: ask the user for the digits on the phone. Pass them as `verify_code`. Never guess a PIN. If `pin_rejected` is true, ask again.
- `refreshed` or a new `qr_svg`: the old code died. Show the new image.
- `stopped`: wait about a minute, then `wechat_start_login` once.
- `confirmed`: the bound user id is the authorized account. Do not reveal a bot token; the tool does not return one.

Then ask the user to send a first message in the WeChat ClawBot chat. Continue with the WeChat messages skill: receive that message and answer in plain text.
