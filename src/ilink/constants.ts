/**
 * Wire identity for the official iLink bot API.
 *
 * Tencent's protocol requires another host to put the openclaw-weixin
 * generation in the first three version numbers and its own version in the
 * suffix. `iLink-App-Id` for this API is `bot`.
 */
export const DEFAULT_API_BASE = "https://ilinkai.weixin.qq.com";
export const DEFAULT_CDN_BASE = "https://novac2c.cdn.weixin.qq.com/c2c";
export const CHANNEL_VERSION = "3.0.1/grok-wechat-1.0.0";
export const ILINK_APP_ID = "bot";
export const BOT_AGENT = "GrokWechat/1.0.0";
export const BOT_TYPE = "3";

/** Historical WeChat text bubbles get hard to read well before this. */
export const TEXT_CHUNK_CHARS = 1800;

export const SESSION_PAUSE_MS = 60 * 60 * 1000;
export const MAX_QR_REFRESH = 3;
export const MAX_MEDIA_BYTES = 3 * 1024 * 1024;
export const MAX_INLINE_MEDIA_BYTES = 1_000_000;
export const INBOX_CAP = 100;
export const SEEN_CAP = 1000;

/** Encode `major.minor.patch` as the uint32 iLink-App-ClientVersion. */
export function encodeClientVersion(version: string): number {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/i.exec(version.trim());
  if (!match) return 0;
  const major = Number(match[1]) & 0xff;
  const minor = Number(match[2]) & 0xff;
  const patch = Number(match[3]) & 0xff;
  return (major << 16) | (minor << 8) | patch;
}

export const CLIENT_VERSION = encodeClientVersion(CHANNEL_VERSION);

/** `{"verify_pin":1}` as standard base64, the official PIN-request flag. */
export function encodeVerifyPinBusinessData(): string {
  return Buffer.from(JSON.stringify({ verify_pin: 1 }), "utf8").toString("base64");
}
