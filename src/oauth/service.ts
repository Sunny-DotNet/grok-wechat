import { isInstallerId } from "../tenant.ts";
import { pkceS256, randomToken, sha256Hex, signAccessToken } from "./tokens.ts";

type Signer = typeof signAccessToken;

const CODE_TTL_MS = 60_000;
const TXN_TTL_MS = 10 * 60_000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface SqlDb {
  query(sql: string, ...bindings: Array<string | number>): Array<Record<string, unknown>>;
}

export class OauthError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, message: string, status = 400) {
    super(`${code}: ${message}`);
    this.name = "OauthError";
    this.code = code;
    this.status = status;
  }
}

export function isAllowedRedirect(uri: string): boolean {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.username || url.password) return false;
  if (url.protocol === "https:") return true;
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  return url.protocol === "http:" && local;
}

export class OauthService {
  readonly #db: SqlDb;
  readonly #sign: Signer;

  constructor(db: SqlDb, sign: Signer) {
    this.#db = db;
    this.#sign = sign;
  }

  ensureSchema(): void {
    this.#db.query(`CREATE TABLE IF NOT EXISTS clients (
      client_id TEXT PRIMARY KEY,
      client_name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`);
    this.#db.query(`CREATE TABLE IF NOT EXISTS auth_txns (
      txn_id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      state TEXT NOT NULL,
      resource TEXT NOT NULL,
      installer_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
    this.#db.query(`CREATE TABLE IF NOT EXISTS auth_codes (
      code TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      resource TEXT NOT NULL,
      installer_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
    this.#db.query(`CREATE TABLE IF NOT EXISTS refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      resource TEXT NOT NULL,
      installer_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    )`);
  }

  registerClient(input: {
    redirectUris: string[];
    clientName?: string;
    tokenEndpointAuthMethod?: string;
    now: number;
  }): { client_id: string; client_name: string; redirect_uris: string[]; token_endpoint_auth_method: "none"; client_id_issued_at: number } {
    if (input.tokenEndpointAuthMethod && input.tokenEndpointAuthMethod !== "none") {
      throw new OauthError("invalid_client_metadata", "This server only supports public clients with PKCE.");
    }
    if (!Array.isArray(input.redirectUris) || input.redirectUris.length === 0 || input.redirectUris.length > 8) {
      throw new OauthError("invalid_client_metadata", "redirect_uris must contain 1 to 8 URLs.");
    }
    if (input.redirectUris.some((uri) => !isAllowedRedirect(uri))) {
      throw new OauthError("invalid_redirect_uri", "Redirect URIs must be https, or http on localhost.");
    }
    const clientId = crypto.randomUUID();
    const name = (input.clientName ?? "Grok").slice(0, 120);
    this.#db.query(
      "INSERT INTO clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)",
      clientId,
      name,
      JSON.stringify(input.redirectUris),
      input.now,
    );
    return {
      client_id: clientId,
      client_name: name,
      redirect_uris: input.redirectUris,
      token_endpoint_auth_method: "none",
      client_id_issued_at: Math.floor(input.now / 1000),
    };
  }

  beginAuthorize(input: {
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
    state: string;
    resource: string;
    installerId: string;
    responseType: string;
    expectedResource: string;
    now: number;
  }): { txnId: string; clientName: string } {
    if (input.responseType !== "code") throw new OauthError("unsupported_response_type", "Only authorization code is supported.");
    if (input.codeChallengeMethod !== "S256") throw new OauthError("invalid_request", "PKCE S256 is required.");
    if (!/^[A-Za-z0-9_-]{43,128}$/.test(input.codeChallenge)) throw new OauthError("invalid_request", "Invalid PKCE challenge.");
    if (!isInstallerId(input.installerId)) throw new OauthError("invalid_request", "Invalid installer id.");
    if (input.resource !== input.expectedResource) throw new OauthError("invalid_target", "The resource must be this server's MCP URL.");
    const client = this.#client(input.clientId);
    if (!client.redirectUris.includes(input.redirectUri)) throw new OauthError("invalid_redirect_uri", "Redirect URI is not registered.");
    const txnId = randomToken(32);
    this.#db.query(
      `INSERT INTO auth_txns (txn_id, client_id, redirect_uri, code_challenge, state, resource, installer_id, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      txnId,
      input.clientId,
      input.redirectUri,
      input.codeChallenge,
      input.state.slice(0, 512),
      input.resource,
      input.installerId.toLowerCase(),
      input.now + TXN_TTL_MS,
    );
    return { txnId, clientName: client.name };
  }

  completeAuthorize(input: { txnId: string; approve: boolean; now: number }): { location: string } {
    const rows = this.#db.query("SELECT * FROM auth_txns WHERE txn_id = ?", input.txnId);
    const txn = rows[0];
    if (!txn) throw new OauthError("invalid_request", "This login prompt expired. Start the connection again.", 400);
    this.#db.query("DELETE FROM auth_txns WHERE txn_id = ?", input.txnId);
    if (Number(txn.expires_at) <= input.now) throw new OauthError("invalid_request", "This login prompt expired. Start the connection again.");
    const redirect = new URL(String(txn.redirect_uri));
    const state = String(txn.state ?? "");
    if (state) redirect.searchParams.set("state", state);
    if (!input.approve) {
      redirect.searchParams.set("error", "access_denied");
      return { location: redirect.toString() };
    }
    const code = randomToken(32);
    this.#db.query(
      `INSERT INTO auth_codes (code, client_id, redirect_uri, code_challenge, resource, installer_id, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      code,
      String(txn.client_id),
      String(txn.redirect_uri),
      String(txn.code_challenge),
      String(txn.resource),
      String(txn.installer_id),
      input.now + CODE_TTL_MS,
    );
    redirect.searchParams.set("code", code);
    return { location: redirect.toString() };
  }

  async exchangeCode(input: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
    resource: string;
    signingKey: string;
    issuer: string;
    now: number;
  }): Promise<{ access_token: string; refresh_token: string; token_type: "Bearer"; expires_in: number; scope: "wechat" }> {
    const rows = this.#db.query("SELECT * FROM auth_codes WHERE code = ?", input.code);
    this.#db.query("DELETE FROM auth_codes WHERE code = ?", input.code);
    const row = rows[0];
    if (!row || Number(row.expires_at) <= input.now) throw new OauthError("invalid_grant", "Authorization code is invalid or expired.");
    if (String(row.client_id) !== input.clientId || String(row.redirect_uri) !== input.redirectUri || String(row.resource) !== input.resource) {
      throw new OauthError("invalid_grant", "Authorization code does not match this client.");
    }
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeVerifier)) throw new OauthError("invalid_grant", "Invalid PKCE verifier.");
    const challenge = await pkceS256(input.codeVerifier);
    if (challenge !== String(row.code_challenge)) throw new OauthError("invalid_grant", "PKCE verification failed.");
    return this.#issue(String(row.installer_id), input);
  }

  async refresh(input: {
    refreshToken: string;
    clientId: string;
    resource: string;
    signingKey: string;
    issuer: string;
    now: number;
  }): Promise<{ access_token: string; refresh_token: string; token_type: "Bearer"; expires_in: number; scope: "wechat" }> {
    const hash = await sha256Hex(input.refreshToken);
    const rows = this.#db.query("SELECT * FROM refresh_tokens WHERE token_hash = ?", hash);
    this.#db.query("DELETE FROM refresh_tokens WHERE token_hash = ?", hash);
    const row = rows[0];
    if (!row || Number(row.expires_at) <= input.now) throw new OauthError("invalid_grant", "Refresh token is invalid or expired.");
    if (String(row.client_id) !== input.clientId || String(row.resource) !== input.resource) {
      throw new OauthError("invalid_grant", "Refresh token does not match this client.");
    }
    return this.#issue(String(row.installer_id), input);
  }

  async #issue(installerId: string, input: { clientId: string; resource: string; signingKey: string; issuer: string; now: number }) {
    const refresh = randomToken(32);
    this.#db.query(
      "INSERT INTO refresh_tokens (token_hash, client_id, resource, installer_id, expires_at) VALUES (?, ?, ?, ?, ?)",
      await sha256Hex(refresh),
      input.clientId,
      input.resource,
      installerId,
      input.now + REFRESH_TTL_MS,
    );
    const access = await this.#sign({
      installerId,
      audience: input.resource,
      issuer: input.issuer,
      signingKey: input.signingKey,
      nowSec: Math.floor(input.now / 1000),
    });
    return { access_token: access, refresh_token: refresh, token_type: "Bearer" as const, expires_in: 3600, scope: "wechat" as const };
  }

  #client(clientId: string): { name: string; redirectUris: string[] } {
    const rows = this.#db.query("SELECT client_name, redirect_uris FROM clients WHERE client_id = ?", clientId);
    const row = rows[0];
    if (!row) throw new OauthError("invalid_client", "Unknown OAuth client.", 401);
    return { name: String(row.client_name), redirectUris: JSON.parse(String(row.redirect_uris)) as string[] };
  }
}
