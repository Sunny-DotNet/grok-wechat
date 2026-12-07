import { hostHeaderValidationResponse } from "@modelcontextprotocol/server";

import { bearerMatches } from "./auth.ts";
import { createWechatHandler } from "./mcp.ts";

let mcpHandler: ReturnType<typeof createWechatHandler> | undefined;

function handlerFor(env: Env): ReturnType<typeof createWechatHandler> {
  if (!mcpHandler) mcpHandler = createWechatHandler(env);
  return mcpHandler;
}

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
  <p>Remote MCP endpoint for the official WeChat ClawBot / iLink API. Grok connects to <code>/mcp</code> with the bearer token configured for this worker.</p>
  <p>Login happens in the bot conversation: the agent shows a QR code, and you scan it from WeChat → Me → Settings → Plugins → WeChat ClawBot. This page never displays a session or a token.</p>
  <p>Health check: <a href="/health"><code>/health</code></a></p>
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
  return new Response(JSON.stringify(body), { status, headers });
}

function allowedHosts(request: Request): string[] {
  return [new URL(request.url).hostname, "localhost", "127.0.0.1", "[::1]"];
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const rejected = hostHeaderValidationResponse(request, allowedHosts(request));
    if (rejected) return rejected;

    if (request.method === "OPTIONS") return cors(new Response(null, { status: 204 }));
    if (url.pathname === "/health") return cors(json({ ok: true, service: "grok-wechat" }, 200));
    if (url.pathname === "/" && request.method === "GET") {
      return cors(new Response(HOME_HTML, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }));
    }
    if (url.pathname !== "/mcp") return cors(json({ error: "not_found" }, 404));

    if (!env.MCP_AUTH_TOKEN) {
      console.error(JSON.stringify({ message: "MCP_AUTH_TOKEN is not configured" }));
      return cors(json({ error: "mcp_auth_not_configured" }, 503));
    }
    const authorized = await bearerMatches(request.headers.get("authorization"), env.MCP_AUTH_TOKEN);
    if (!authorized) {
      return cors(json({ error: "unauthorized" }, 401, { "www-authenticate": 'Bearer realm="grok-wechat"' }));
    }

    console.log(JSON.stringify({ message: "mcp request", method: request.method, path: url.pathname }));
    const response = await handlerFor(env).fetch(request);
    return cors(response);
  },
} satisfies ExportedHandler<Env>;
