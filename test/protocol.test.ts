import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, it } from "node:test";

import { bearerMatches } from "../src/auth.ts";
import { isAuthorizedUser, parseAllowlist, resolveRecipient } from "../src/ilink/authz.ts";
import { appHeaders, buildOutgoingMessage, endpointUrl, fetchBotQrCode, parseWeixinApiJson, pollQrStatus, randomWechatUin, sendMessage } from "../src/ilink/client.ts";
import { CHANNEL_VERSION, CLIENT_VERSION, encodeClientVersion, encodeVerifyPinBusinessData } from "../src/ilink/constants.ts";
import { classifyMessage } from "../src/ilink/inbound.ts";
import { loginIsCurrent } from "../src/ilink/login.ts";
import { aesEcbPaddedSize, buildCdnDownloadUrl, buildCdnUploadUrl, decryptAesEcb, encryptAesEcb, mediaAesKeyField, parseAesKey } from "../src/ilink/media.ts";
import { qrSvg } from "../src/ilink/qr.ts";
import { assertTrustedHttps, redactSecrets, trustedBaseOrDefault } from "../src/ilink/redact.ts";
import { splitWechatText, toWechatPlainText } from "../src/ilink/text.ts";

describe("iLink identity", () => {
  it("encodes the documented 3.0.1 client version", () => {
    assert.equal(encodeClientVersion(CHANNEL_VERSION), (3 << 16) | 1);
    assert.equal(CLIENT_VERSION, 196609);
    assert.equal(appHeaders()["iLink-App-Id"], "bot");
    assert.equal(appHeaders()["iLink-App-ClientVersion"], "196609");
  });

  it("builds the official PIN business-data string", () => {
    assert.equal(encodeVerifyPinBusinessData(), "eyJ2ZXJpZnlfcGluIjoxfQ==");
  });

  it("adds a cradle route tag only when one is configured", () => {
    const plain = new URL(endpointUrl("https://ilinkai.weixin.qq.com", "ilink/bot/getupdates"));
    assert.equal(plain.searchParams.get("_cradle_hostname"), null);
    const tagged = new URL(endpointUrl("https://ilinkai.weixin.qq.com", "ilink/bot/getupdates", "10086"));
    assert.equal(tagged.searchParams.get("_cradle_hostname"), "g10086");
  });

  it("encodes X-WECHAT-UIN as base64 of a decimal uint32", () => {
    const header = randomWechatUin();
    const decimal = Buffer.from(header, "base64").toString("utf8");
    assert.match(decimal, /^\d+$/);
    assert.ok(BigInt(decimal) <= 0xffffffffn);
  });
});

describe("QR login requests", () => {
  it("posts get_bot_qrcode without a bearer token", async () => {
    let seen: { url: string; headers: Headers; body: string } | undefined;
    await fetchBotQrCode({
      config: {
        fetchImpl: async (input, init) => {
          seen = { url: String(input), headers: new Headers(init?.headers), body: String(init?.body ?? "") };
          return new Response(JSON.stringify({ qrcode: "qr-1", qrcode_img_content: "https://weixin.qq.com/x/abc" }));
        },
      },
    });
    assert.ok(seen);
    assert.match(seen.url, /\/ilink\/bot\/get_bot_qrcode\?bot_type=3$/);
    assert.equal(seen.headers.get("authorization"), null);
    assert.equal(seen.headers.get("authorizationtype"), "ilink_bot_token");
    assert.equal(seen.headers.get("ilink-app-id"), "bot");
    assert.deepEqual(JSON.parse(seen.body), { local_token_list: [] });
  });

  it("polls QR status with GET and no authorization headers", async () => {
    let method = "";
    let headers = new Headers();
    const status = await pollQrStatus({
      config: {
        fetchImpl: async (_input, init) => {
          method = init?.method ?? "";
          headers = new Headers(init?.headers);
          return new Response(JSON.stringify({ status: "wait" }));
        },
      },
      baseUrl: "https://ilinkai.weixin.qq.com",
      qrcode: "qr token",
    });
    assert.equal(status.status, "wait");
    assert.equal(method, "GET");
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("authorizationtype"), null);
  });

  it("treats a QR poll timeout as wait", async () => {
    const status = await pollQrStatus({
      config: {
        fetchImpl: async () => {
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        },
      },
      baseUrl: "https://ilinkai.weixin.qq.com",
      qrcode: "qr",
    });
    assert.equal(status.status, "wait");
  });
});

describe("messages", () => {
  it("keeps uint64 message ids as strings", () => {
    const parsed = parseWeixinApiJson<{ message_id?: string }>(`{"message_id":9007199254740993,"ret":0}`);
    assert.equal(parsed.message_id, "9007199254740993");
  });

  it("builds a finished bot text message and sends the context token back", async () => {
    const built = buildOutgoingMessage({
      toUserId: "user-1",
      contextToken: "ctx-1",
      item: { type: 1, text_item: { text: "Hello" } },
    });
    assert.equal(built.msg.message_type, 2);
    assert.equal(built.msg.message_state, 2);
    assert.equal(built.msg.context_token, "ctx-1");
    assert.equal(built.msg.from_user_id, "");
    assert.equal(JSON.stringify(built).includes("bot_token"), false);

    let body = "";
    let authorization = "";
    await sendMessage({
      config: {
        fetchImpl: async (_input, init) => {
          body = String(init?.body ?? "");
          authorization = new Headers(init?.headers).get("authorization") ?? "";
          return new Response("{}");
        },
      },
      baseUrl: "https://ilinkai.weixin.qq.com",
      token: "secret-token",
      toUserId: "user-1",
      item: { type: 1, text_item: { text: "Hello" } },
    });
    const parsed = JSON.parse(body) as { base_info: { channel_version: string; bot_agent: string } };
    assert.equal(parsed.base_info.channel_version, CHANNEL_VERSION);
    assert.equal(parsed.base_info.bot_agent, "GrokWechat/1.0.0");
    assert.equal(authorization, "Bearer secret-token");
    assert.equal(body.includes("secret-token"), false);
  });

  it("turns Markdown into plain text and splits long replies", () => {
    const plain = toWechatPlainText("# Hello\n\nSee **the** [notes](https://example.com/a) and `code`.");
    assert.equal(plain.includes("#"), false);
    assert.equal(plain.includes("**"), false);
    assert.match(plain, /Hello/);
    assert.match(plain, /notes \(https:\/\/example.com\/a\)/);
    assert.match(plain, /code/);
    assert.equal(toWechatPlainText("See <https://example.com>"), "See https://example.com");
    assert.equal(toWechatPlainText("x < 5 && y > 0"), "x < 5 && y > 0");
    assert.equal(toWechatPlainText("`x < 5 && y > 0`"), "x < 5 && y > 0");
    const parts = splitWechatText("word ".repeat(800), 500);
    assert.ok(parts.length > 1);
    assert.match(parts[0] ?? "", /^\(1\//);
    assert.ok((parts[0] ?? "").length <= 520);
  });
});

describe("authorization", () => {
  it("serves the bound user and an allowlist, and nobody else", () => {
    assert.deepEqual(parseAllowlist(" a, b\na "), ["a", "b"]);
    assert.equal(isAuthorizedUser("bound", "bound", []), true);
    assert.equal(isAuthorizedUser("friend", "bound", ["friend"]), true);
    assert.equal(isAuthorizedUser("stranger", "bound", ["friend"]), false);
    assert.throws(() => resolveRecipient("stranger", "bound", []), /Refusing/);
    assert.equal(resolveRecipient(undefined, "bound", []), "bound");
  });

  it("drops group chats and other senders", () => {
    assert.equal(classifyMessage({ from_user_id: "bound", message_type: 1, item_list: [{ type: 1, text_item: { text: "hi" } }] }, "bound", "bot", []), "accept");
    assert.equal(classifyMessage({ from_user_id: "other", message_type: 1, item_list: [{ type: 1, text_item: { text: "hi" } }] }, "bound", "bot", []), "unauthorized");
    assert.equal(classifyMessage({ from_user_id: "bound", group_id: "room", message_type: 1, item_list: [{ type: 1, text_item: { text: "hi" } }] }, "bound", "bot", []), "skip");
    assert.equal(classifyMessage({ from_user_id: "bot", message_type: 2, item_list: [{ type: 1, text_item: { text: "echo" } }] }, "bound", "bot", []), "skip");
  });

  it("ignores a QR result after the login attempt changes", () => {
    const current = { loginAttempt: 2, qrcode: "new" };
    assert.equal(loginIsCurrent(current, 2, "new"), true);
    assert.equal(loginIsCurrent(current, 1, "old"), false);
    assert.equal(loginIsCurrent({ loginAttempt: 0 }, 2, "old"), false);
  });
});

describe("media and secrets", () => {
  it("round-trips AES-128-ECB and the official key encodings", () => {
    assert.equal(aesEcbPaddedSize(0), 16);
    assert.equal(aesEcbPaddedSize(16), 32);
    const key = randomBytes(16);
    const plain = Buffer.from("hello wechat");
    assert.equal(decryptAesEcb(encryptAesEcb(plain, key), key).toString(), "hello wechat");
    const hex = key.toString("hex");
    assert.deepEqual(parseAesKey(Buffer.from(hex, "utf8").toString("base64")), key);
    assert.deepEqual(parseAesKey(key.toString("base64")), key);
    assert.equal(Buffer.from(mediaAesKeyField(hex), "base64").toString("utf8"), hex);
  });

  it("builds CDN urls without putting the bot token in them", () => {
    assert.equal(
      buildCdnUploadUrl({ cdnBaseUrl: "https://novac2c.cdn.weixin.qq.com/c2c", uploadParam: "up", filekey: "fk" }),
      "https://novac2c.cdn.weixin.qq.com/c2c/upload?encrypted_query_param=up&filekey=fk",
    );
    assert.match(buildCdnDownloadUrl("https://novac2c.cdn.weixin.qq.com/c2c", "a b"), /encrypted_query_param=a%20b/);
  });

  it("rejects non-WeChat hosts and redacts tokens", () => {
    assert.equal(assertTrustedHttps("https://ilinkai.weixin.qq.com/ilink/bot/getupdates").hostname, "ilinkai.weixin.qq.com");
    assert.equal(trustedBaseOrDefault("https://ilinkai.weixin.qq.com", "fallback"), "https://ilinkai.weixin.qq.com");
    assert.equal(
      trustedBaseOrDefault("https://novac2c.cdn.weixin.qq.com/c2c", "fallback"),
      "https://novac2c.cdn.weixin.qq.com/c2c",
    );
    assert.equal(
      buildCdnDownloadUrl(trustedBaseOrDefault("https://novac2c.cdn.weixin.qq.com/c2c/", "fallback"), "param"),
      "https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=param",
    );
    assert.throws(() => assertTrustedHttps("https://evil.example/steal"), /untrusted/);
    assert.throws(() => assertTrustedHttps("http://ilinkai.weixin.qq.com/a"), /untrusted/);
    const redacted = redactSecrets('{"bot_token":"super-secret","text":"hi"} Bearer super-secret');
    assert.equal(redacted.includes("super-secret"), false);
  });

  it("compares bearer tokens in constant length and rejects a missing secret", async () => {
    assert.equal(await bearerMatches("Bearer correct-token", "correct-token"), true);
    assert.equal(await bearerMatches("Bearer wrong", "correct-token"), false);
    assert.equal(await bearerMatches(null, "correct-token"), false);
    assert.equal(await bearerMatches("Bearer correct-token", ""), false);
  });

  it("renders a local SVG QR code", () => {
    const svg = qrSvg("https://weixin.qq.com/x/example");
    assert.match(svg, /<svg/);
    assert.ok(svg.length > 100);
  });
});
