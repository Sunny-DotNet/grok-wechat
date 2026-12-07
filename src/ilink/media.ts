import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import { MAX_INLINE_MEDIA_BYTES, MAX_MEDIA_BYTES } from "./constants.ts";
import { assertTrustedHttps } from "./redact.ts";
import { baseInfo, postIlinkJson, type IlinkConfig } from "./client.ts";

export function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** CDNMedia.aes_key is either base64(raw 16 bytes) or base64(32-char hex). */
export function parseAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, "base64");
  if (decoded.length === 16) return decoded;
  const hex = decoded.toString("ascii");
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(hex)) return Buffer.from(hex, "hex");
  throw new Error("Could not read the media encryption key");
}

export function mediaAesKeyField(hexKey: string): string {
  return Buffer.from(hexKey, "utf8").toString("base64");
}

export function buildCdnUploadUrl(params: { cdnBaseUrl: string; uploadParam: string; filekey: string }): string {
  const root = params.cdnBaseUrl.replace(/\/$/, "");
  return `${root}/upload?encrypted_query_param=${encodeURIComponent(params.uploadParam)}&filekey=${encodeURIComponent(params.filekey)}`;
}

export function buildCdnDownloadUrl(cdnBaseUrl: string, encryptQueryParam: string): string {
  const root = cdnBaseUrl.replace(/\/$/, "");
  return `${root}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`;
}

export function decodeBase64Payload(input: string): Buffer {
  const stripped = input.replace(/\s/g, "");
  if (!stripped || !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) {
    throw new Error("content_base64 is not valid base64");
  }
  const bytes = Buffer.from(stripped, "base64");
  if (bytes.length === 0) throw new Error("content_base64 decoded to an empty file");
  if (bytes.length > MAX_MEDIA_BYTES) {
    throw new Error(`Media is larger than ${MAX_MEDIA_BYTES} bytes`);
  }
  return bytes;
}

export function sanitizeFileName(name: string): string {
  const base = name.split(/[/\\]/).pop()?.replace(/[\u0000-\u001f]/g, "") ?? "";
  const cleaned = base.replace(/[^\w.\- ()\u4e00-\u9fff]+/g, "_").slice(0, 128);
  return cleaned || "file";
}

export function sniffMime(bytes: Buffer, fallback: string): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") return "video/mp4";
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString("ascii") === "%PDF") return "application/pdf";
  return fallback;
}

interface UploadUrlResp {
  upload_param?: string;
  upload_full_url?: string;
}

export interface UploadedMedia {
  filekey: string;
  downloadParam: string;
  aesHex: string;
  plainSize: number;
  cipherSize: number;
}

/**
 * Official upload: hash the plaintext, ask getuploadurl, AES-128-ECB encrypt,
 * POST the ciphertext, and read x-encrypted-param.
 */
export async function uploadEncryptedMedia(params: {
  config: IlinkConfig;
  baseUrl: string;
  cdnBaseUrl: string;
  token: string;
  toUserId: string;
  plaintext: Buffer;
  mediaType: number;
}): Promise<UploadedMedia> {
  const rawsize = params.plaintext.length;
  const rawfilemd5 = createHash("md5").update(params.plaintext).digest("hex");
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = randomBytes(16).toString("hex");
  const aesKey = randomBytes(16);
  const aesHex = aesKey.toString("hex");
  const raw = await postIlinkJson({
    config: params.config,
    baseUrl: params.baseUrl,
    token: params.token,
    endpoint: "ilink/bot/getuploadurl",
    timeoutMs: 15_000,
    label: "getUploadUrl",
    body: {
      filekey,
      media_type: params.mediaType,
      to_user_id: params.toUserId,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aesHex,
      base_info: baseInfo(),
    },
  });
  const parsed = JSON.parse(raw) as UploadUrlResp;
  const ciphertext = encryptAesEcb(params.plaintext, aesKey);
  let uploadUrl = parsed.upload_full_url?.trim();
  if (uploadUrl) assertTrustedHttps(uploadUrl);
  else if (parsed.upload_param) uploadUrl = buildCdnUploadUrl({ cdnBaseUrl: params.cdnBaseUrl, uploadParam: parsed.upload_param, filekey });
  else throw new Error("getUploadUrl did not return an upload URL");

  let downloadParam = "";
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const response = await (params.config.fetchImpl ?? fetch)(uploadUrl, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(ciphertext),
    });
    if (response.status >= 400 && response.status < 500) {
      throw new Error(`CDN upload was rejected with HTTP ${response.status}`);
    }
    if (response.status === 200) {
      downloadParam = response.headers.get("x-encrypted-param") ?? "";
      if (downloadParam) break;
      lastError = new Error("CDN upload response missing x-encrypted-param");
    } else {
      lastError = new Error(`CDN upload failed with HTTP ${response.status}`);
    }
    if (attempt === 3) throw lastError instanceof Error ? lastError : new Error("CDN upload failed");
  }
  return { filekey, downloadParam, aesHex, plainSize: rawsize, cipherSize: filesize };
}

export async function downloadMediaBytes(params: {
  cdnBaseUrl: string;
  encryptQueryParam?: string;
  fullUrl?: string;
  fetchImpl?: typeof fetch;
  maxBytes?: number;
}): Promise<Buffer> {
  let url: string;
  if (params.fullUrl?.trim()) {
    url = assertTrustedHttps(params.fullUrl.trim()).toString();
  } else if (params.encryptQueryParam) {
    url = buildCdnDownloadUrl(params.cdnBaseUrl, params.encryptQueryParam);
    assertTrustedHttps(url);
  } else {
    throw new Error("Media has no download URL");
  }
  const response = await (params.fetchImpl ?? fetch)(url, { method: "GET", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Media download failed with HTTP ${response.status}`);
  return readCapped(response, params.maxBytes ?? MAX_INLINE_MEDIA_BYTES);
}

async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("Media is too large to inline");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}

export function resolveMediaKey(hexKey: string | undefined, aesKeyBase64: string | undefined): Buffer | undefined {
  if (hexKey && /^[0-9a-fA-F]{32}$/.test(hexKey)) return Buffer.from(hexKey, "hex");
  if (aesKeyBase64?.trim()) return parseAesKey(aesKeyBase64.trim());
  return undefined;
}
