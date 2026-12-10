import { isInstallerId } from "../tenant.ts";

const ACCESS_TTL_SEC = 60 * 60;

export function accessTokenTtlSec(): number {
  return ACCESS_TTL_SEC;
}

function base64url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function decodeBase64url(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, "base64url"));
}

async function hmacKey(secret: string, usages: Array<"sign" | "verify">): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, usages);
}

export function assertSigningKey(secret: string | undefined): string {
  if (!secret || secret.length < 32) {
    throw new Error("TOKEN_SIGNING_KEY is not configured");
  }
  return secret;
}

export async function signAccessToken(params: {
  installerId: string;
  audience: string;
  issuer: string;
  signingKey: string;
  nowSec: number;
}): Promise<string> {
  if (!isInstallerId(params.installerId)) throw new Error("Invalid installer id");
  const header = base64url(new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const body = base64url(new TextEncoder().encode(JSON.stringify({
    iss: params.issuer,
    sub: params.installerId.toLowerCase(),
    aud: params.audience,
    scope: "wechat",
    iat: params.nowSec,
    exp: params.nowSec + ACCESS_TTL_SEC,
  })));
  const data = `${header}.${body}`;
  const key = await hmacKey(params.signingKey, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)));
  return `${data}.${base64url(sig)}`;
}

export async function verifyAccessToken(params: {
  token: string;
  audience: string;
  issuer: string;
  signingKey: string;
  nowSec: number;
}): Promise<{ installerId: string } | null> {
  const parts = params.token.split(".");
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts as [string, string, string];
  try {
    const key = await hmacKey(params.signingKey, ["verify"]);
    const ok = await crypto.subtle.verify("HMAC", key, decodeBase64url(sig), new TextEncoder().encode(`${header}.${body}`));
    if (!ok) return null;
    const claims = JSON.parse(new TextDecoder().decode(decodeBase64url(body))) as {
      iss?: string;
      sub?: string;
      aud?: string;
      exp?: number;
    };
    if (claims.iss !== params.issuer || claims.aud !== params.audience) return null;
    if (typeof claims.exp !== "number" || claims.exp <= params.nowSec) return null;
    if (!claims.sub || !isInstallerId(claims.sub)) return null;
    return { installerId: claims.sub.toLowerCase() };
  } catch {
    return null;
  }
}

export async function pkceS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Buffer.from(digest).toString("hex");
}

export function randomToken(bytes = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(bytes)));
}
