---
name: connect-wechat
description: Show the official WeChat ClawBot QR code and wait until the account is connected
---

# Connect WeChat

Connect this bot to WeChat through the official ClawBot plugin.

1. Call `wechat_session`. If it is already connected, say who the bound user is and stop. The first call may ask this installer to approve OAuth in the browser. That approval is only for this install.
2. Call `wechat_start_login`. Show the QR image from the tool result to the user. Tell them to open WeChat on iOS 8.0.70+ or Android 8.0.69+, then Me → Settings → Plugins → WeChat ClawBot → Scan. If that plugin entry is missing, the account is not in the rollout yet.
3. Call `wechat_login_poll` until status is `confirmed`. If `needs_pin` is true, ask the user for the digits on the phone and pass them as `verify_code`. If the QR refreshes, show the new image.
4. Ask the user to send a message in the WeChat ClawBot chat. Call `wechat_receive_messages`, then reply with `wechat_send_text` in plain text.
