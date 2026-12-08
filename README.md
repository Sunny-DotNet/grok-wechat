# Grok WeChat

A Grok Build plugin that lets a Grok bot send and receive WeChat messages through the official WeChat ClawBot / iLink API at `https://ilinkai.weixin.qq.com`.

The bot shows a QR code. The user scans it from the official WeChat ClawBot plugin. The worker stores the resulting session and talks to iLink on the bot's behalf. Grok calls the worker over public HTTPS. This repository does not deploy that worker; deployment stays a separate step after you review the hosting section below.

This connector does not use personal-account protocols, web WeChat, itchat, or WeChaty.

## What the tools can change

| Tool | Effect |
| --- | --- |
| `wechat_start_login` | Asks iLink for a ClawBot bind QR code. |
| `wechat_login_poll` | Waits for the scan, submits a phone PIN when WeChat asks for one, and stores the session when login is confirmed. |
| `wechat_session` | Reads connection state. It does not return the bot token. |
| `wechat_receive_messages` | Long-polls iLink and returns direct messages from the authorized user. Other senders and group chats are discarded. |
| `wechat_send_text` | Converts the reply to plain text, splits it if it is long, shows a typing indicator, and sends it. |
| `wechat_set_typing` | Shows or clears the typing indicator. |
| `wechat_send_media` | Encrypts an image, video, or file and uploads it through the official CDN, then sends it. A caption is a separate plain-text bubble. |
| `wechat_logout` | Tells iLink the client stopped and deletes the stored session. |

Sending is refused unless the recipient is the WeChat account that scanned the QR code, or an iLink user id listed in `WECHAT_USER_ALLOWLIST`. The model cannot widen that list.

WeChat does not render Markdown. Text tools strip it before sending.

## Requirements

- WeChat **iOS 8.0.70+** or **Android 8.0.69+**
- The official **WeChat ClawBot** plugin visible at **Me → Settings → Plugins**. Tencent is rolling this out by account. If the entry is missing, this connector cannot log in.
- A public HTTPS URL for the MCP server before Grok can call it. Local `wrangler dev` is only reachable from Grok through a tunnel.
- For production hosting, a Cloudflare account on a Workers plan that allows a request to wait on the iLink long-poll (about 20 seconds) and to run AES on attachments up to 3 MB. The free plan's CPU limit is too small for that.

## Configuration

Plugin variables are set in Grok when the plugin is installed or via Plugins → Configure. They are not stored in this repository.

| Variable | Purpose |
| --- | --- |
| `WECHAT_MCP_URL` | HTTPS URL of the MCP endpoint, ending in `/mcp`. |
| `WECHAT_MCP_TOKEN` | Bearer token. The same value as the Worker secret `MCP_AUTH_TOKEN`. This is not a WeChat bot token. |

Worker configuration lives in `wrangler.jsonc` and secrets. No token is committed.

| Worker setting | Purpose |
| --- | --- |
| `MCP_AUTH_TOKEN` | Required secret. Requests to `/mcp` without this bearer token are rejected. |
| `WECHAT_USER_ALLOWLIST` | Optional comma-separated iLink user ids, in addition to the account that scanned the QR. Empty means only the bound account. |
| `ILINK_ROUTE_TAG` | Leave empty. Set only if Tencent gives you a route tag. |
| `ILINK_API_BASE` | `https://ilinkai.weixin.qq.com` |
| `ILINK_CDN_BASE` | `https://novac2c.cdn.weixin.qq.com/c2c` |

The bot token from a confirmed QR login is written only to the worker's Durable Object storage. Tools never return it.

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars
```

Put a long random value in `MCP_AUTH_TOKEN` inside `.dev.vars`. Do not commit `.dev.vars`.

```bash
npm test
npm run typecheck
npm run dev
```

Wrangler serves `http://localhost:8787`. These URLs are local:

- `http://localhost:8787/health` returns `{"ok":true,"service":"grok-wechat"}`
- `http://localhost:8787/mcp` is the MCP endpoint and requires `Authorization: Bearer <MCP_AUTH_TOKEN>`

Grok's cloud cannot call localhost. For a real bot test, expose the dev server with a tunnel and set `WECHAT_MCP_URL` to `https://<tunnel-host>/mcp`:

```bash
cloudflared tunnel --url http://localhost:8787
```

Point the plugin variable at the `https` URL, including `/mcp`, and set `WECHAT_MCP_TOKEN` to the same string as `MCP_AUTH_TOKEN`.

`npm run check:worker` bundles the worker with `wrangler deploy --dry-run`. It does not deploy.

## Public HTTPS hosting

Deploy only after you want this worker on your Cloudflare account. From this directory:

```bash
npx wrangler secret put MCP_AUTH_TOKEN
# optional, comma-separated iLink user ids:
# npx wrangler secret put WECHAT_USER_ALLOWLIST
npx wrangler deploy
```

The MCP URL is:

```text
https://grok-wechat.<your-subdomain>.workers.dev/mcp
```

Set that as `WECHAT_MCP_URL` and set `WECHAT_MCP_TOKEN` to the secret you just stored. A custom domain is optional; the path stays `/mcp`.

One Durable Object named `primary` holds the single WeChat session, the long-poll cursor, and the message queue. Logs and traces are enabled in `wrangler.jsonc`. Lower `head_sampling_rate` if the worker later handles more than one person's traffic. The bot token is not written to logs.

To disconnect WeChat, ask the bot to log out, or delete the Durable Object state for `WechatSession` / `primary` and scan a new QR code.

## Reviewer test

1. Install this plugin from the repository and set `WECHAT_MCP_URL` and `WECHAT_MCP_TOKEN` to a worker you started with the steps above (a tunnel or a deploy you chose to run).
2. On the phone, update WeChat to iOS 8.0.70+ or Android 8.0.69+. Open **Me → Settings → Plugins** and enable **WeChat ClawBot** if it is listed. If it is not listed, the account is outside the current rollout and the QR scan cannot succeed.
3. Ask the bot to connect WeChat. It should show a QR code from `wechat_start_login`.
4. Scan that QR code with **WeChat ClawBot → Scan**, not the system camera. Confirm on the phone. If the phone shows digits, tell the bot those digits so it can pass `verify_code`.
5. When the bot reports that WeChat is connected, open the WeChat ClawBot chat and send `hello`.
6. The bot should call `wechat_receive_messages`, then `wechat_send_text`. Expect a plain-text reply in that WeChat chat. It will not contain Markdown formatting.
7. A message from any other WeChat user is ignored. `wechat_session` may show `ignored_unauthorized` without the other person's text.

A protocol-level check that does not need a phone:

```bash
npm test
curl -s http://localhost:8787/health
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:8787/mcp
```

`/health` is 200. `/mcp` without a bearer token is 401.

## Protocol and limits

The client follows the iLink bot API documented by Tencent in [openclaw-weixin `docs/protocol.md`](https://github.com/Tencent/openclaw-weixin/blob/main/docs/protocol.md):

- `POST /ilink/bot/get_bot_qrcode?bot_type=3` and `GET /ilink/bot/get_qrcode_status`
- `POST /ilink/bot/getupdates`, `/ilink/bot/sendmessage`, `/ilink/bot/getconfig`, `/ilink/bot/sendtyping`
- `POST /ilink/bot/msg/notifystart` and `/ilink/bot/msg/notifystop`
- CDN upload and download with AES-128-ECB and PKCS#7, `no_need_thumb: true`

`channel_version` is `3.0.1/grok-wechat-1.0.0`, so the first three numbers stay on the openclaw-weixin generation. `iLink-App-Id` is `bot`. Login is the self-bind QR flow. The real-name bind used for linking someone else's ClawBot is not implemented.

Limits:

- Text is split around 1800 characters because the protocol document does not publish a maximum and WeChat bubbles have historically been about 2048 characters.
- Outbound images, videos, and files are limited to 3 MB. Inbound attachments are inlined up to 1 MB.
- Inbound voice is returned as the transcript field only. Silk audio is not decoded, and outbound voice notes are not sent.
- An iLink error `-14` pauses polling for one hour.
- API base URLs returned by WeChat are accepted only when they are HTTPS on `weixin.qq.com` or `qq.com`.

## Development checks

```bash
npm test
npm run typecheck
npm run check:worker
```

## License

MIT. See [LICENSE](LICENSE).
