import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";

import type { WechatSession } from "./session.ts";
import { failure } from "./results.ts";

const recipient = z.string().min(1).max(256).optional().describe("iLink user id. Defaults to the bound WeChat account. Anyone else is rejected unless WECHAT_USER_ALLOWLIST includes them.");

function sessionStub(env: Env): DurableObjectStub<WechatSession> {
  return env.WECHAT_SESSION.get(env.WECHAT_SESSION.idFromName("primary"));
}

function toolText(value: unknown, images: Array<{ data: string; mimeType: string }> = []) {
  const failed = typeof value === "object" && value !== null && "ok" in value && (value as { ok?: boolean }).ok === false;
  return {
    content: [
      { type: "text" as const, text: JSON.stringify(value, null, 2) },
      ...images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType })),
    ],
    isError: failed,
  };
}

function svgImage(svg: string | undefined): Array<{ data: string; mimeType: string }> {
  if (!svg) return [];
  return [{ data: Buffer.from(svg, "utf8").toString("base64"), mimeType: "image/svg+xml" }];
}

function receiveContent(value: unknown) {
  if (typeof value !== "object" || value === null || !("messages" in value)) return toolText(value);
  const copy = structuredClone(value) as {
    messages?: Array<{ media?: Array<{ inline_base64?: string; mime_type?: string; inlined_as_image?: boolean }> }>;
  };
  const images: Array<{ data: string; mimeType: string }> = [];
  for (const message of copy.messages ?? []) {
    for (const media of message.media ?? []) {
      if (media.inline_base64 && media.mime_type?.startsWith("image/")) {
        images.push({ data: media.inline_base64, mimeType: media.mime_type });
        delete media.inline_base64;
        media.inlined_as_image = true;
      }
    }
  }
  return toolText(copy, images);
}

async function call(work: () => Promise<unknown>): Promise<unknown> {
  try {
    return await work();
  } catch (error) {
    return failure("upstream", error instanceof Error ? error.message : "WeChat request failed");
  }
}

export function buildWechatServer(env: Env): McpServer {
  const server = new McpServer({ name: "grok-wechat", version: "1.0.0" });
  const stub = () => sessionStub(env);

  server.registerTool(
    "wechat_start_login",
    {
      title: "Start WeChat login",
      description: "Create an official WeChat ClawBot QR code. Show qr_svg to the user and tell them to scan it from WeChat → Me → Settings → Plugins → WeChat ClawBot. Requires iOS 8.0.70+ or Android 8.0.69+. The plugin is still rolling out. Never send the QR payload to a third-party QR site.",
      inputSchema: z.object({
        verify_pin: z.boolean().optional().describe("Ask WeChat to require the PIN shown on the phone. Leave false unless the user wants that check."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ verify_pin }) => {
      const result = await call(() => stub().startLogin({ verifyPin: verify_pin === true }));
      const svg = typeof result === "object" && result !== null && "qr_svg" in result ? result.qr_svg : undefined;
      return toolText(result, svgImage(typeof svg === "string" ? svg : undefined));
    },
  );

  server.registerTool(
    "wechat_login_poll",
    {
      title: "Poll WeChat login",
      description: "Wait for the ClawBot QR scan. Call again while status is wait or scaned. If needs_pin is true, ask the user for the digits on the phone and pass them as verify_code. Do not invent a PIN. A confirmed result means the account that scanned is the only user this bot will serve.",
      inputSchema: z.object({
        verify_code: z.string().optional().describe("Digits shown on the phone after WeChat asks for a PIN."),
        wait_ms: z.number().int().min(1000).max(25000).optional().describe("How long to wait for a status change. Default 20000."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ verify_code, wait_ms }) => {
      const result = await call(() => stub().pollLogin({ verifyCode: verify_code, waitMs: wait_ms }));
      const svg = typeof result === "object" && result !== null && "qr_svg" in result ? result.qr_svg : undefined;
      return toolText(result, svgImage(typeof svg === "string" ? svg : undefined));
    },
  );

  server.registerTool(
    "wechat_session",
    {
      title: "WeChat session",
      description: "Show whether WeChat is connected, who the bound user is, how many messages are queued, and whether the session is paused. Does not return the bot token.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async () => toolText(await call(() => stub().getSession())),
  );

  server.registerTool(
    "wechat_receive_messages",
    {
      title: "Receive WeChat messages",
      description: "Return queued direct messages from the bound user, plus any iLink user ids in the worker allowlist. Messages from everyone else and from group chats are discarded. Reply with wechat_send_text. WeChat does not render Markdown.",
      inputSchema: z.object({
        wait_ms: z.number().int().min(0).max(20000).optional().describe("How long to wait for a new message when the queue is empty. Default 15000."),
        limit: z.number().int().min(1).max(20).optional().describe("Maximum messages to return. Default 10."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ wait_ms, limit }) => receiveContent(await call(() => stub().receiveMessages({ waitMs: wait_ms, limit }))),
  );

  server.registerTool(
    "wechat_send_text",
    {
      title: "Send WeChat text",
      description: "Send a plain-text WeChat reply to the bound user. Markdown is stripped and long replies are split. The tool shows a typing indicator before the message and clears it afterward. Refuses any recipient who is not the bound user or on the server allowlist.",
      inputSchema: z.object({
        text: z.string().min(1).max(20000).describe("Reply text. Markdown is converted to plain text."),
        to_user_id: recipient,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ text, to_user_id }) => toolText(await call(() => stub().sendText({ text, toUserId: to_user_id }))),
  );

  server.registerTool(
    "wechat_set_typing",
    {
      title: "Set WeChat typing",
      description: "Show or clear the WeChat typing indicator for the bound user. wechat_send_text already does this around a reply. Use this when work will take a while before the reply is ready, and cancel it if you stop without sending.",
      inputSchema: z.object({
        status: z.enum(["typing", "cancel"]),
        to_user_id: recipient,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ status, to_user_id }) => toolText(await call(() => stub().setTyping({ status, toUserId: to_user_id }))),
  );

  server.registerTool(
    "wechat_send_media",
    {
      title: "Send WeChat media",
      description: "Upload an image, video, or file through the official iLink CDN and send it to the bound user. The bytes are AES-128-ECB encrypted the way the official API requires. A caption is sent as a separate plain-text message. Voice notes are not sent; inbound voice is returned only as a transcript. Maximum size is 3 MB.",
      inputSchema: z.object({
        media_type: z.enum(["image", "video", "file"]),
        filename: z.string().min(1).max(256),
        content_base64: z.string().min(1).max(6_000_000).describe("Base64-encoded file bytes, at most 3 MB decoded."),
        caption: z.string().max(2000).optional().describe("Optional plain-text caption. Markdown is stripped."),
        to_user_id: recipient,
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ media_type, filename, content_base64, caption, to_user_id }) =>
      toolText(await call(() => stub().sendMedia({
        mediaType: media_type,
        filename,
        contentBase64: content_base64,
        caption,
        toUserId: to_user_id,
      }))),
  );

  server.registerTool(
    "wechat_logout",
    {
      title: "Disconnect WeChat",
      description: "Tell WeChat this client stopped, delete the stored bot session, and clear queued messages. The user must scan a new QR code to connect again.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    },
    async () => toolText(await call(() => stub().logout())),
  );

  return server;
}

export function createWechatHandler(env: Env) {
  return createMcpHandler(() => buildWechatServer(env), {
    legacy: "stateless",
    responseMode: "json",
    maxRequestBodySize: 8 * 1024 * 1024,
    onerror: (error) => {
      console.error(JSON.stringify({ message: "mcp handler error", error: error.message }));
    },
  });
}
