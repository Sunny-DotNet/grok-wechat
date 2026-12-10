import assert from "node:assert/strict";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import { OauthService } from "../src/oauth/service.ts";
import { pkceS256, signAccessToken, verifyAccessToken } from "../src/oauth/tokens.ts";
import { PLACEHOLDER_MCP_URL, resourceUrl } from "../src/service-url.ts";
import { durableObjectName, sessionStub } from "../src/tenant.ts";
import type { SqlDb } from "../src/oauth/service.ts";

const SIGNING_KEY = "test-signing-key-at-least-32-characters";
const ISSUER = "https://grok-wechat.example.invalid";
const RESOURCE = resourceUrl(ISSUER);
const REDIRECT = "https://grok.example/oauth/callback";

function memoryDb(): SqlDb {
  const db = new DatabaseSync(":memory:");
  return {
    query(sql, ...bindings) {
      const statement = db.prepare(sql);
      if (/^\s*select/i.test(sql)) return statement.all(...bindings) as Array<Record<string, unknown>>;
      statement.run(...bindings);
      return [];
    },
  };
}

function verifier(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

async function connectInstaller(service: OauthService, clientId: string, installerId: string) {
  const codeVerifier = verifier();
  const txn = service.beginAuthorize({
    clientId,
    redirectUri: REDIRECT,
    codeChallenge: await pkceS256(codeVerifier),
    codeChallengeMethod: "S256",
    state: `state-${installerId.slice(0, 8)}`,
    resource: RESOURCE,
    installerId,
    responseType: "code",
    expectedResource: RESOURCE,
    now: 1_000,
  });
  const approved = service.completeAuthorize({ txnId: txn.txnId, approve: true, now: 1_000 });
  const code = new URL(approved.location).searchParams.get("code");
  assert.ok(code);
  const tokens = await service.exchangeCode({
    code,
    clientId,
    redirectUri: REDIRECT,
    codeVerifier,
    resource: RESOURCE,
    signingKey: SIGNING_KEY,
    issuer: ISSUER,
    now: 1_000,
  });
  return { tokens, code };
}

function isolatedEnv() {
  const boxes = new Map<string, string[]>();
  const env = {
    WECHAT_SESSION: {
      idFromName(name: string) {
        return name;
      },
      get(name: string) {
        let inbox = boxes.get(name);
        if (!inbox) {
          inbox = [];
          boxes.set(name, inbox);
        }
        return {
          async sendText(input: { text: string }) {
            inbox!.push(input.text);
            return { ok: true as const };
          },
          async receiveMessages() {
            return { ok: true as const, messages: inbox!.map((text) => ({ text })) };
          },
        };
      },
    },
  };
  return { env: env as unknown as Env, boxes };
}

describe("public plugin address", () => {
  it("bakes one placeholder URL and asks installers for no secret", () => {
    const mcp = JSON.parse(fs.readFileSync(new URL("../mcp.json", import.meta.url), "utf8")) as {
      mcpServers: { wechat: { url?: string; headers?: unknown } };
    };
    const plugin = JSON.parse(fs.readFileSync(new URL("../.cursor-plugin/plugin.json", import.meta.url), "utf8")) as {
      variables?: unknown;
    };
    assert.equal(mcp.mcpServers.wechat.url, PLACEHOLDER_MCP_URL);
    assert.equal(mcp.mcpServers.wechat.headers, undefined);
    assert.equal(JSON.stringify(mcp).includes("WECHAT_MCP"), false);
    assert.equal(plugin.variables, undefined);
    assert.equal(JSON.stringify(plugin).includes("WECHAT_MCP"), false);
  });
});

describe("per-installer WeChat channels", () => {
  it("gives two installers different tokens, sessions, and inboxes", async () => {
    const service = new OauthService(memoryDb(), signAccessToken);
    service.ensureSchema();
    const client = service.registerClient({ redirectUris: [REDIRECT], clientName: "Grok", now: 1_000 });
    const installerA = crypto.randomUUID();
    const installerB = crypto.randomUUID();
    const first = await connectInstaller(service, client.client_id, installerA);
    const second = await connectInstaller(service, client.client_id, installerB);

    const claimsA = await verifyAccessToken({
      token: first.tokens.access_token,
      signingKey: SIGNING_KEY,
      audience: RESOURCE,
      issuer: ISSUER,
      nowSec: 1,
    });
    const claimsB = await verifyAccessToken({
      token: second.tokens.access_token,
      signingKey: SIGNING_KEY,
      audience: RESOURCE,
      issuer: ISSUER,
      nowSec: 1,
    });
    assert.equal(claimsA?.installerId, installerA);
    assert.equal(claimsB?.installerId, installerB);
    assert.notEqual(durableObjectName(installerA), durableObjectName(installerB));
    assert.equal(durableObjectName(installerA).includes("primary"), false);

    const { env, boxes } = isolatedEnv();
    const channelA = sessionStub(env, claimsA!.installerId);
    const channelB = sessionStub(env, claimsB!.installerId);
    await channelA.sendText({ text: "hello from A" });
    await channelB.sendText({ text: "hello from B" });
    assert.deepEqual(await channelB.receiveMessages({}), { ok: true, messages: [{ text: "hello from B" }] });
    assert.deepEqual(await channelA.receiveMessages({}), { ok: true, messages: [{ text: "hello from A" }] });
    assert.equal(boxes.has("primary"), false);
    assert.equal(boxes.size, 2);
  });

  it("rejects a reused code, a bad PKCE verifier, and a rotated refresh token", async () => {
    const service = new OauthService(memoryDb(), signAccessToken);
    service.ensureSchema();
    const client = service.registerClient({ redirectUris: [REDIRECT], now: 1_000 });
    const installer = crypto.randomUUID();
    const connected = await connectInstaller(service, client.client_id, installer);
    await assert.rejects(
      () => service.exchangeCode({
        code: connected.code,
        clientId: client.client_id,
        redirectUri: REDIRECT,
        codeVerifier: verifier(),
        resource: RESOURCE,
        signingKey: SIGNING_KEY,
        issuer: ISSUER,
        now: 1_000,
      }),
      /invalid_grant/,
    );

    const codeVerifier = verifier();
    const txn = service.beginAuthorize({
      clientId: client.client_id,
      redirectUri: REDIRECT,
      codeChallenge: await pkceS256(codeVerifier),
      codeChallengeMethod: "S256",
      state: "s",
      resource: RESOURCE,
      installerId: installer,
      responseType: "code",
      expectedResource: RESOURCE,
      now: 1_000,
    });
    const approved = service.completeAuthorize({ txnId: txn.txnId, approve: true, now: 1_000 });
    const code = new URL(approved.location).searchParams.get("code") ?? "";
    await assert.rejects(
      () => service.exchangeCode({
        code,
        clientId: client.client_id,
        redirectUri: REDIRECT,
        codeVerifier: verifier(),
        resource: RESOURCE,
        signingKey: SIGNING_KEY,
        issuer: ISSUER,
        now: 1_000,
      }),
      /invalid_grant/,
    );

    const refreshed = await service.refresh({
      refreshToken: connected.tokens.refresh_token,
      clientId: client.client_id,
      resource: RESOURCE,
      signingKey: SIGNING_KEY,
      issuer: ISSUER,
      now: 1_000,
    });
    const claims = await verifyAccessToken({
      token: refreshed.access_token,
      signingKey: SIGNING_KEY,
      audience: RESOURCE,
      issuer: ISSUER,
      nowSec: 1,
    });
    assert.equal(claims?.installerId, installer);
    await assert.rejects(
      () => service.refresh({
        refreshToken: connected.tokens.refresh_token,
        clientId: client.client_id,
        resource: RESOURCE,
        signingKey: SIGNING_KEY,
        issuer: ISSUER,
        now: 1_000,
      }),
      /invalid_grant/,
    );
  });
});
