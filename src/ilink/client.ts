import {
  BOT_AGENT,
  BOT_TYPE,
  CHANNEL_VERSION,
  CLIENT_VERSION,
  DEFAULT_API_BASE,
  ILINK_APP_ID,
  encodeVerifyPinBusinessData,
} from "./constants.ts";
import { redactSecrets, trustedBaseOrDefault } from "./redact.ts";
import type { BaseInfo, GetUpdatesResp, MessageItem, QrCodeResponse, QrStatusResponse, SendMessageResp, WeixinMessage } from "./types.ts";

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);

export interface IlinkConfig {
  apiBase?: string;
  routeTag?: string;
  fetchImpl?: typeof fetch;
}

export function baseInfo(): BaseInfo {
  return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT };
}

/** X-WECHAT-UIN is the base64 of the decimal form of a random uint32. */
export function randomWechatUin(): string {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const value = new DataView(bytes.buffer).getUint32(0, false);
  return btoa(String(value));
}

export function appHeaders(routeTag?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(CLIENT_VERSION),
  };
  if (routeTag?.trim()) headers.SKRouteTag = routeTag.trim();
  return headers;
}

export function endpointUrl(base: string, endpoint: string, routeTag?: string): string {
  const root = base.endsWith("/") ? base : `${base}/`;
  const url = new URL(endpoint.replace(/^\//, ""), root);
  const tag = routeTag?.trim();
  if (tag) url.searchParams.set("_cradle_hostname", tag.startsWith("g") ? tag : `g${tag}`);
  return url.toString();
}

/**
 * Quote uint64 id fields before JSON.parse so they survive as strings.
 * Mirrors the official openclaw-weixin parser.
 */
export function parseWeixinApiJson<T>(rawText: string): T {
  const trimmed = rawText.trim();
  if (!trimmed) return {} as T;
  let output = "";
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index];
      index += 1;
      continue;
    }
    const stringStart = index;
    index += 1;
    let escaped = false;
    while (index < rawText.length) {
      const char = rawText[index];
      index += 1;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') break;
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;
    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor += 1;
    if (rawText[cursor] !== ":") continue;
    let key: unknown;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;
    output += rawText.slice(index, cursor + 1);
    cursor += 1;
    while (/\s/.test(rawText[cursor] ?? "")) {
      output += rawText[cursor];
      cursor += 1;
    }
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor += 1;
    while (/\d/.test(rawText[cursor] ?? "")) cursor += 1;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output) as T;
}

async function requestText(params: {
  config: IlinkConfig;
  method: "GET" | "POST";
  baseUrl: string;
  endpoint: string;
  body?: string;
  token?: string;
  timeoutMs: number;
  label: string;
  jsonPost: boolean;
}): Promise<{ status: number; text: string; headers: Headers }> {
  const headers: Record<string, string> = params.jsonPost
    ? {
        "Content-Type": "application/json",
        AuthorizationType: "ilink_bot_token",
        "X-WECHAT-UIN": randomWechatUin(),
        ...appHeaders(params.config.routeTag),
      }
    : appHeaders(params.config.routeTag);
  if (params.token) headers.Authorization = `Bearer ${params.token}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), params.timeoutMs);
  const fetchImpl = params.config.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(endpointUrl(params.baseUrl, params.endpoint, params.config.routeTag), {
      method: params.method,
      headers,
      body: params.body,
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${params.label} failed with HTTP ${response.status}: ${redactSecrets(text)}`);
    }
    return { status: response.status, text, headers: response.headers };
  } catch (error) {
    if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
      const aborted = new Error(`${params.label} timed out`);
      aborted.name = "AbortError";
      throw aborted;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchBotQrCode(params: {
  config: IlinkConfig;
  localTokens?: string[];
  verifyPin?: boolean;
  timeoutMs?: number;
}): Promise<QrCodeResponse> {
  const body: { local_token_list: string[]; bot_spam_business_data?: string } = {
    local_token_list: (params.localTokens ?? []).filter((token) => token.trim()).slice(0, 10),
  };
  if (params.verifyPin) body.bot_spam_business_data = encodeVerifyPinBusinessData();
  const response = await requestText({
    config: params.config,
    method: "POST",
    baseUrl: DEFAULT_API_BASE,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(BOT_TYPE)}`,
    body: JSON.stringify(body),
    timeoutMs: params.timeoutMs ?? 15_000,
    label: "get_bot_qrcode",
    jsonPost: true,
  });
  const parsed = JSON.parse(response.text) as QrCodeResponse;
  if (!parsed.qrcode || !parsed.qrcode_img_content) {
    throw new Error("get_bot_qrcode did not return a QR code");
  }
  return parsed;
}

export async function pollQrStatus(params: {
  config: IlinkConfig;
  baseUrl: string;
  qrcode: string;
  verifyCode?: string;
  timeoutMs?: number;
}): Promise<QrStatusResponse> {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(params.qrcode)}`;
  if (params.verifyCode) endpoint += `&verify_code=${encodeURIComponent(params.verifyCode)}`;
  try {
    const response = await requestText({
      config: params.config,
      method: "GET",
      baseUrl: params.baseUrl,
      endpoint,
      timeoutMs: params.timeoutMs ?? 20_000,
      label: "get_qrcode_status",
      jsonPost: false,
    });
    return JSON.parse(response.text) as QrStatusResponse;
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") return { status: "wait" };
    return { status: "wait" };
  }
}

export async function getUpdates(params: {
  config: IlinkConfig;
  baseUrl: string;
  token: string;
  cursor: string;
  timeoutMs?: number;
}): Promise<GetUpdatesResp> {
  const timeoutMs = params.timeoutMs ?? 20_000;
  try {
    const response = await requestText({
      config: params.config,
      method: "POST",
      baseUrl: params.baseUrl,
      endpoint: "ilink/bot/getupdates",
      token: params.token,
      body: JSON.stringify({ get_updates_buf: params.cursor, base_info: baseInfo() }),
      timeoutMs,
      label: "getUpdates",
      jsonPost: true,
    });
    return parseWeixinApiJson<GetUpdatesResp>(response.text);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      return { ret: 0, msgs: [], get_updates_buf: params.cursor };
    }
    throw error;
  }
}

export async function postIlinkJson(params: {
  config: IlinkConfig;
  baseUrl: string;
  endpoint: string;
  token: string;
  body: unknown;
  timeoutMs?: number;
  label: string;
}): Promise<string> {
  const response = await requestText({
    config: params.config,
    method: "POST",
    baseUrl: params.baseUrl,
    endpoint: params.endpoint,
    token: params.token,
    body: JSON.stringify(params.body),
    timeoutMs: params.timeoutMs ?? 15_000,
    label: params.label,
    jsonPost: true,
  });
  return response.text;
}

export function buildOutgoingMessage(params: {
  toUserId: string;
  item: MessageItem;
  contextToken?: string;
}): { msg: WeixinMessage } {
  const clientId = `grok-wechat:${crypto.randomUUID()}`;
  return {
    msg: {
      from_user_id: "",
      to_user_id: params.toUserId,
      client_id: clientId,
      message_type: 2,
      message_state: 2,
      item_list: [params.item],
      ...(params.contextToken ? { context_token: params.contextToken } : {}),
    },
  };
}

export async function sendMessage(params: {
  config: IlinkConfig;
  baseUrl: string;
  token: string;
  toUserId: string;
  item: MessageItem;
  contextToken?: string;
  timeoutMs?: number;
}): Promise<SendMessageResp> {
  const envelope = buildOutgoingMessage({
    toUserId: params.toUserId,
    item: params.item,
    contextToken: params.contextToken,
  });
  const response = await requestText({
    config: params.config,
    method: "POST",
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/sendmessage",
    token: params.token,
    body: JSON.stringify({ ...envelope, base_info: baseInfo() }),
    timeoutMs: params.timeoutMs ?? 15_000,
    label: "sendMessage",
    jsonPost: true,
  });
  const parsed = parseWeixinApiJson<SendMessageResp>(response.text);
  if (parsed.ret && parsed.ret !== 0) {
    throw new Error(`sendMessage rejected the message (${redactSecrets(parsed.errmsg ?? "no detail")})`);
  }
  return parsed;
}

export async function getTypingTicket(params: {
  config: IlinkConfig;
  baseUrl: string;
  token: string;
  userId: string;
  contextToken?: string;
}): Promise<string | undefined> {
  const response = await requestText({
    config: params.config,
    method: "POST",
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/getconfig",
    token: params.token,
    body: JSON.stringify({
      ilink_user_id: params.userId,
      ...(params.contextToken ? { context_token: params.contextToken } : {}),
      base_info: baseInfo(),
    }),
    timeoutMs: 10_000,
    label: "getConfig",
    jsonPost: true,
  });
  const parsed = JSON.parse(response.text) as { ret?: number; typing_ticket?: string };
  if (parsed.ret !== undefined && parsed.ret !== 0) return undefined;
  const ticket = parsed.typing_ticket?.trim();
  return ticket || undefined;
}

export async function sendTyping(params: {
  config: IlinkConfig;
  baseUrl: string;
  token: string;
  userId: string;
  ticket: string;
  status: 1 | 2;
}): Promise<void> {
  await requestText({
    config: params.config,
    method: "POST",
    baseUrl: params.baseUrl,
    endpoint: "ilink/bot/sendtyping",
    token: params.token,
    body: JSON.stringify({
      ilink_user_id: params.userId,
      typing_ticket: params.ticket,
      status: params.status,
      base_info: baseInfo(),
    }),
    timeoutMs: 10_000,
    label: "sendTyping",
    jsonPost: true,
  });
}

export async function notifyLifecycle(params: {
  config: IlinkConfig;
  baseUrl: string;
  token: string;
  action: "start" | "stop";
}): Promise<void> {
  const endpoint = params.action === "start" ? "ilink/bot/msg/notifystart" : "ilink/bot/msg/notifystop";
  await requestText({
    config: params.config,
    method: "POST",
    baseUrl: params.baseUrl,
    endpoint,
    token: params.token,
    body: JSON.stringify({ base_info: baseInfo() }),
    timeoutMs: 10_000,
    label: params.action === "start" ? "notifyStart" : "notifyStop",
    jsonPost: true,
  });
}

export function messageApiBase(raw: string | undefined, fallback = DEFAULT_API_BASE): string {
  return trustedBaseOrDefault(raw, fallback);
}
