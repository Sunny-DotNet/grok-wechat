const SECRET_KEYS = /"(?:bot_token|typing_ticket|context_token|encrypt_query_param|upload_param|aes_key|aeskey|qrcode|verify_code)"\s*:\s*"[^"]*"/gi;

/** Trim upstream bodies before they reach logs or tool errors. */
export function redactSecrets(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(SECRET_KEYS, (match) => match.replace(/:\s*"[^"]*"/, ': "[redacted]"'))
    .slice(0, 400);
}

const TRUSTED_SUFFIXES = [".weixin.qq.com", ".qq.com"];

/** Accept only HTTPS hosts on the official WeChat / Tencent API domains. */
export function assertTrustedHttps(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Rejected an untrusted WeChat URL");
  }
  const host = url.hostname.toLowerCase();
  const trusted = TRUSTED_SUFFIXES.some((suffix) => host === suffix.slice(1) || host.endsWith(suffix));
  if (url.protocol !== "https:" || !trusted) {
    throw new Error("Rejected an untrusted WeChat URL");
  }
  return url;
}

/** Keep a trusted origin and any path, so the CDN base stays `.../c2c`. */
export function trustedBase(raw: string): string {
  const url = assertTrustedHttps(raw);
  const path = url.pathname.replace(/\/+$/, "");
  return path ? `${url.origin}${path}` : url.origin;
}

export function trustedBaseOrDefault(raw: string | undefined, fallback: string): string {
  if (!raw?.trim()) return fallback;
  try {
    return trustedBase(raw.trim());
  } catch {
    return fallback;
  }
}

export function trustedRedirectHost(raw: string | undefined): string | undefined {
  if (!raw?.trim()) return undefined;
  const host = raw.trim().replace(/^https?:\/\//, "").split("/")[0] ?? "";
  if (!/^[a-z0-9.-]+$/i.test(host)) return undefined;
  try {
    return assertTrustedHttps(`https://${host}`).origin;
  } catch {
    return undefined;
  }
}
