# Grok WeChat

A public Grok plugin that connects each installer to their own WeChat through the official WeChat ClawBot / iLink API.

Everyone installs the same plugin and talks to one shared Worker. The first time an installer connects, Grok runs OAuth for that install only, then the bot shows a WeChat QR code. After the scan, that installer's WeChat session stays on the Worker. Another installer gets a different login and cannot read or send on the first person's WeChat.

The shared Worker is operated by the repository owner on their Cloudflare account. It stores each installer's WeChat session, including the iLink bot token, in a private Durable Object. Installers do not paste a URL or a token.

This connector does not use personal-account protocols, web WeChat, itchat, or WeChaty.

The Worker is not deployed yet. `mcp.json` points at the placeholder `https://grok-wechat.example.invalid/mcp`. The owner replaces that one address after deploying. Installers never edit it.

## How a connection works

1. Grok calls the fixed MCP URL with no shared secret.
2. The Worker answers `401` and points at its OAuth metadata. Grok Bot supports [OAuth 2.1 with PKCE and dynamic client registration](https://docs.grok.com/grok-bot/mcp), and each plugin install keeps its own credential slot.
3. The installer approves the connection in the browser. The Worker creates an installer id, stores it in an HttpOnly cookie on the Worker origin, and returns access and refresh tokens whose subject is that id.
4. Later MCP calls send that installer's access token. The Worker opens only the Durable Object named for that id.
5. The bot calls `wechat_start_login`. The QR code and the WeChat bot token are stored in that object alone. Tools never return the bot token.

A refresh token stays tied to the same installer. A new browser approval without the cookie starts a new channel and needs a new QR scan. Grok keeps the refresh token, so ordinary use does not ask again.

There is no global bearer token. A secret that every caller shared would let one person open every WeChat channel. Do not add one.

If a Grok surface can only send a static header and cannot run this OAuth flow, it cannot use the public plugin. Do not fall back to a pasted shared secret.

## What the tools can change

| Tool | Effect on this installer's WeChat only |
| --- | --- |
| `wechat_start_login` | Asks iLink for a ClawBot bind QR code. |
| `wechat_login_poll` | Waits for that scan, submits a phone PIN when WeChat asks, and stores the session. |
| `wechat_session` | Reads this channel. It does not return the bot token or anyone else's channel. |
| `wechat_receive_messages` | Returns direct messages from the WeChat account that scanned this QR. Other senders and group chats are discarded. |
| `wechat_send_text` | Sends plain text to that account, split when it is long, with a typing indicator. |
| `wechat_set_typing` | Shows or clears typing for that account. |
| `wechat_send_media` | Uploads an image, video, or file through the official CDN and sends it to that account. |
| `wechat_logout` | Tells iLink this channel stopped and deletes its stored session. |

WeChat does not render Markdown. Text tools strip it before sending.

## Who operates the service

Sunny-DotNet runs the Worker and the Durable Objects on their Cloudflare account. That account holds other people's WeChat bot tokens and message cursors so the bot can keep working after the QR scan. The operator can read that storage. Installers should treat the operator as the host of the channel.

The OAuth directory stores client registrations, short-lived login codes, and hashes of refresh tokens. It does not store WeChat bot tokens.

## Requirements

- WeChat **iOS 8.0.70+** or **Android 8.0.69+**
- The official **WeChat ClawBot** plugin at **Me → Settings → Plugins**. Tencent is still rolling this out. If the entry is missing, the QR scan cannot succeed.
- A Grok client that can complete OAuth against a remote MCP server. Grok Bot can, as of the MCP support note dated 27 November 2026.

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars
```

Put a random string of at least 32 characters in `TOKEN_SIGNING_KEY`. That key only signs access tokens. Do not commit `.dev.vars`.

```bash
npm test
npm run typecheck
npm run dev
```

Wrangler serves `http://localhost:8787`.

- `http://localhost:8787/health` returns `{"ok":true,"service":"grok-wechat"}`
- `http://localhost:8787/mcp` without an OAuth access token returns 401 and a `resource_metadata` challenge
- `http://localhost:8787/.well-known/oauth-authorization-server` describes the OAuth server

`npm run check:worker` bundles the Worker with `wrangler deploy --dry-run`. It does not deploy.

## Deploying the shared Worker

Do this only when the owner wants the service on their Cloudflare account. It is not part of plugin installation.

```bash
npx wrangler secret put TOKEN_SIGNING_KEY
npx wrangler deploy
```

The live MCP URL will look like `https://grok-wechat.<account>.workers.dev/mcp`. Replace the placeholder in `mcp.json` with that exact URL. Do not add an `Authorization` header. Installers still do not configure anything.

Logs and traces are enabled in `wrangler.jsonc`. Lower `head_sampling_rate` once more than a handful of people use the service. Logs record an 8-character prefix of the installer id, not the WeChat bot token.

Marketplace submission is a later step. This repository does not submit the plugin.

## Reviewer test

Automated:

```bash
npm test
npm run typecheck
```

`test/tenancy.test.ts` connects two installers through the OAuth code flow and checks that each token opens a different WeChat channel. A message sent on one channel is not visible on the other. Reusing a code, failing PKCE, or replaying a rotated refresh token is rejected.

With a phone, after the owner has deployed and updated `mcp.json`:

1. Install the plugin. There is nothing to paste.
2. Ask the bot to connect WeChat. Approve the browser prompt for this install.
3. On the phone, open WeChat **Me → Settings → Plugins → WeChat ClawBot → Scan** (iOS 8.0.70+ or Android 8.0.69+) and scan the QR code the bot shows.
4. Send `hello` in the WeChat ClawBot chat. Expect a plain-text reply.
5. A second Grok install must show its own QR code. It must not see the first install's messages.

## Protocol and limits

The client follows the iLink bot API documented by Tencent in [openclaw-weixin `docs/protocol.md`](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md):

- `POST /ilink/bot/get_bot_qrcode?bot_type=3` and `GET /ilink/bot/get_qrcode_status`
- `POST /ilink/bot/getupdates`, `/ilink/bot/sendmessage`, `/ilink/bot/getconfig`, `/ilink/bot/sendtyping`
- `POST /ilink/bot/msg/notifystart` and `/ilink/bot/msg/notifystop`
- CDN upload and download with AES-128-ECB and PKCS#7, `no_need_thumb: true`

`channel_version` is `3.0.1/grok-wechat-1.0.0`. `iLink-App-Id` is `bot`. Login is the self-bind QR flow.

Limits:

- Text is split around 1800 characters.
- Outbound images, videos, and files are limited to 3 MB. Inbound attachments are inlined up to 1 MB.
- Inbound voice is the transcript only. Outbound voice notes are not sent.
- An iLink error `-14` pauses that installer's polling for one hour.
- API base URLs are accepted only for HTTPS on `weixin.qq.com` or `qq.com`.

## License

MIT. See [LICENSE](LICENSE).
