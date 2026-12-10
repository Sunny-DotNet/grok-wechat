import { OauthError } from "./service.ts";
import { resourceUrl } from "../service-url.ts";
import { isInstallerId } from "../tenant.ts";
import { assertSigningKey } from "./tokens.ts";

const COOKIE = "gw_installer";

function oauthStub(env: Env): DurableObjectStub<import("./directory.ts").OauthDirectory> {
  return env.OAUTH.get(env.OAUTH.idFromName("directory"));
}

function originOf(request: Request): string {
  return new URL(request.url).origin;
}

function json(body: unknown, status: number, extra?: HeadersInit): Response {
  const headers = new Headers(extra);
  headers.set("content-type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  return new Response(JSON.stringify(body), { status, headers });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char);
}

function readCookie(header: string | null, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return undefined;
}

function installerCookie(id: string, secure: boolean): string {
  const flags = ["HttpOnly", "SameSite=Lax", "Path=/", "Max-Age=31536000"];
  if (secure) flags.push("Secure");
  return `${COOKIE}=${encodeURIComponent(id)}; ${flags.join("; ")}`;
}

function signingKey(env: Env): string | Response {
  try {
    return assertSigningKey(env.TOKEN_SIGNING_KEY);
  } catch {
    return json({ error: "operator_setup", message: "The service operator has not configured TOKEN_SIGNING_KEY." }, 503);
  }
}

export async function handleOauthRequest(request: Request, env: Env): Promise<Response | null> {
  const url = new URL(request.url);
  const origin = originOf(request);
  const resource = resourceUrl(origin);

  if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
    return json({
      resource,
      authorization_servers: [origin],
      bearer_methods_supported: ["header"],
      scopes_supported: ["wechat"],
    }, 200);
  }
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    return json({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: ["wechat"],
    }, 200);
  }
  if (url.pathname === "/register" && request.method === "POST") return register(request, env);
  if (url.pathname === "/authorize" && request.method === "GET") return authorizeGet(request, env, resource);
  if (url.pathname === "/authorize" && request.method === "POST") return authorizePost(request, env);
  if (url.pathname === "/token" && request.method === "POST") return token(request, env, origin, resource);
  if (url.pathname === "/register" || url.pathname === "/authorize" || url.pathname === "/token") {
    return json({ error: "invalid_request", error_description: "Method not allowed." }, 405);
  }
  return null;
}

async function register(request: Request, env: Env): Promise<Response> {
  let body: {
    redirect_uris?: string[];
    client_name?: string;
    token_endpoint_auth_method?: string;
  };
  try {
    body = await request.json() as typeof body;
  } catch {
    return json({ error: "invalid_client_metadata", error_description: "Expected JSON." }, 400);
  }
  try {
    const created = await oauthStub(env).registerClient({
      redirectUris: body.redirect_uris ?? [],
      clientName: body.client_name,
      tokenEndpointAuthMethod: body.token_endpoint_auth_method,
      now: Date.now(),
    });
    return json(created, 201);
  } catch (error) {
    return oauthFailure(error);
  }
}

async function authorizeGet(request: Request, env: Env, resource: string): Promise<Response> {
  const url = new URL(request.url);
  const secure = url.protocol === "https:";
  const existing = readCookie(request.headers.get("cookie"), COOKIE);
  const installerId = existing && isInstallerId(existing) ? existing.toLowerCase() : crypto.randomUUID();
  try {
    const txn = await oauthStub(env).beginAuthorize({
      clientId: url.searchParams.get("client_id") ?? "",
      redirectUri: url.searchParams.get("redirect_uri") ?? "",
      codeChallenge: url.searchParams.get("code_challenge") ?? "",
      codeChallengeMethod: url.searchParams.get("code_challenge_method") ?? "",
      state: url.searchParams.get("state") ?? "",
      resource: url.searchParams.get("resource") ?? resource,
      installerId,
      responseType: url.searchParams.get("response_type") ?? "",
      expectedResource: resource,
      now: Date.now(),
    });
    const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Connect WeChat</title>
<style>
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; background: #0e3b2e; color: #f4fbf7; }
  main { max-width: 36rem; margin: 0 auto; padding: 3rem 1.5rem; }
  button { font: inherit; margin-right: 0.75rem; padding: 0.55rem 0.9rem; border: 0; border-radius: 0.4rem; }
  .yes { background: #9be7c4; color: #10231c; }
  .no { background: transparent; color: #f4fbf7; border: 1px solid #f4fbf7; }
</style>
<main>
  <h1>Connect your WeChat</h1>
  <p><strong>${escapeHtml(txn.clientName)}</strong> is asking to connect a private WeChat channel for this Grok install. It cannot see anyone else's WeChat.</p>
  <p>After you approve, the bot will show a QR code. Scan it from WeChat → Me → Settings → Plugins → WeChat ClawBot.</p>
  <form method="post" action="/authorize">
    <input type="hidden" name="txn" value="${escapeHtml(txn.txnId)}">
    <button class="yes" name="decision" value="approve" type="submit">Approve</button>
    <button class="no" name="decision" value="deny" type="submit">Deny</button>
  </form>
</main>
</html>`;
    const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    if (!existing || !isInstallerId(existing)) headers.append("set-cookie", installerCookie(installerId, secure));
    return new Response(page, { status: 200, headers });
  } catch (error) {
    return oauthFailure(error);
  }
}

async function authorizePost(request: Request, env: Env): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  try {
    const result = await oauthStub(env).completeAuthorize({
      txnId: form.get("txn") ?? "",
      approve: form.get("decision") === "approve",
      now: Date.now(),
    });
    return new Response(null, { status: 302, headers: { location: result.location, "cache-control": "no-store" } });
  } catch (error) {
    return oauthFailure(error);
  }
}

async function token(request: Request, env: Env, issuer: string, resource: string): Promise<Response> {
  const key = signingKey(env);
  if (key instanceof Response) return key;
  const form = new URLSearchParams(await request.text());
  const grant = form.get("grant_type") ?? "";
  const clientId = form.get("client_id") ?? "";
  const requestedResource = form.get("resource") ?? resource;
  try {
    if (grant === "authorization_code") {
      const tokens = await oauthStub(env).exchangeCode({
        code: form.get("code") ?? "",
        clientId,
        redirectUri: form.get("redirect_uri") ?? "",
        codeVerifier: form.get("code_verifier") ?? "",
        resource: requestedResource,
        signingKey: key,
        issuer,
        now: Date.now(),
      });
      return json(tokens, 200);
    }
    if (grant === "refresh_token") {
      const tokens = await oauthStub(env).refresh({
        refreshToken: form.get("refresh_token") ?? "",
        clientId,
        resource: requestedResource,
        signingKey: key,
        issuer,
        now: Date.now(),
      });
      return json(tokens, 200);
    }
    return json({ error: "unsupported_grant_type", error_description: "Use authorization_code or refresh_token." }, 400);
  } catch (error) {
    return oauthFailure(error);
  }
}

function oauthFailure(error: unknown): Response {
  if (error instanceof OauthError) {
    return json({ error: error.code, error_description: error.message.replace(`${error.code}: `, "") }, error.status);
  }
  const message = error instanceof Error ? error.message : "OAuth request failed";
  const match = /^([a-z0-9_]+):\s*([\s\S]*)$/.exec(message);
  if (match) return json({ error: match[1], error_description: match[2] }, 400);
  return json({ error: "invalid_request", error_description: message }, 400);
}
