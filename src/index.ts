import { hostHeaderValidationResponse } from "@modelcontextprotocol/server";

import { createWechatHandler } from "./mcp.ts";
import { handleOauthRequest } from "./oauth/routes.ts";
import { assertSigningKey, verifyAccessToken } from "./oauth/tokens.ts";
import { resourceUrl } from "./service-url.ts";

export { OauthDirectory } from "./oauth/directory.ts";
export { WechatSession } from "./session.ts";

const HOME_HTML = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Grok WeChat</title>
<style>
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; background: #0e3b2e; color: #f4fbf7; }
  main { max-width: 42rem; margin: 0 auto; padding: 3rem 1.5rem; }
  h1 { font-size: 1.8rem; margin-bottom: 0.5rem; }
  code { background: #10231c; padding: 0.1rem 0.35rem; border-radius: 0.3rem; }
  a { color: #9be7c4; }
</style>
<main>
  <h1>Grok WeChat</h1>
  <p>Shared MCP service for the official WeChat ClawBot / iLink API. Every Grok install uses this same address. The first connection is an OAuth approval for that install only, then a WeChat QR code.</p>
  <p>This page never shows a WeChat session or a token. Health check: <a href="/health"><code>/health</code></a></p>
</main>
</html>`;

function cors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-headers", "authorization, content-type, accept, mcp-protocol-version, mcp-session-id");
  headers.set("access-control-allow-methods", "POST, GET, DELETE, OPTIONS");
  headers.set("access-control-max-age", "86400");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function json(body: unknown, status: number, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

function allowedHosts(request: Request): string[] {
  return [new URL(request.url).hostname, "localhost", "127.0.0.1", "[::1]"];
}

function unauthorized(origin: string): Response {
  const metadata = `${origin}/.well-known/oauth-protected-resource`;
  return json({ error: "unauthorized" }, 401, {
    "www-authenticate": `Bearer realm="grok-wechat", resource_metadata="${metadata}"`,
  });
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const rejected = hostHeaderValidationResponse(request, allowedHosts(request));
    if (rejected) return rejected;
    if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));

    const oauth = await handleOauthRequest(request, env);
    if (oauth) return cors(oauth);

    if (url.pathname === "/health") return cors(json({ ok: true, service: "grok-wechat" }, 200));
    if (url.pathname === "/" && request.method === "GET") {
      return cors(new Response(HOME_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
    }
    if (url.pathname !== "/mcp") return cors(json({ error: "not_found" }, 404));

    let signingKey: string;
    try {
      signingKey = assertSigningKey(env.TOKEN_SIGNING_KEY);
    } catch {
      console.error(JSON.stringify({ message: "TOKEN_SIGNING_KEY is not configured" }));
      return cors(json({ error: "operator_setup", message: "The service operator has not configured TOKEN_SIGNING_KEY." }, 503));
    }
    const header = request.headers.get("authorization");
    const token = /^Bearer\s+(\S+)$/i.exec(header ?? "")?.[1];
    const claims = token
      ? await verifyAccessToken({
          token,
          signingKey,
          audience: resourceUrl(url.origin),
          issuer: url.origin,
          nowSec: Math.floor(Date.now() / 1000),
        })
      : null;
    if (!claims) return cors(unauthorized(url.origin));

    console.log(JSON.stringify({ message: "mcp request", method: request.method, installer: claims.installerId.slice(0, 8) }));
    const response = await createWechatHandler(env, claims.installerId).fetch(request);
    return cors(response);
  },
} satisfies ExportedHandler<Env>;
