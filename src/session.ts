import { DurableObject } from "cloudflare:workers";

import { parseAllowlist, resolveRecipient } from "./ilink/authz.ts";
import {
  fetchBotQrCode,
  getTypingTicket,
  getUpdates,
  messageApiBase,
  notifyLifecycle,
  pollQrStatus,
  sendMessage,
  sendTyping,
  type IlinkConfig,
} from "./ilink/client.ts";
import {
  DEFAULT_API_BASE,
  DEFAULT_CDN_BASE,
  INBOX_CAP,
  MAX_QR_REFRESH,
  SEEN_CAP,
  SESSION_PAUSE_MS,
} from "./ilink/constants.ts";
import { classifyMessage, messageText } from "./ilink/inbound.ts";
import { loginIsCurrent } from "./ilink/login.ts";
import {
  decryptAesEcb,
  decodeBase64Payload,
  downloadMediaBytes,
  mediaAesKeyField,
  resolveMediaKey,
  sanitizeFileName,
  sniffMime,
  uploadEncryptedMedia,
  type UploadedMedia,
} from "./ilink/media.ts";
import { qrSvg } from "./ilink/qr.ts";
import { redactSecrets, trustedBaseOrDefault, trustedRedirectHost } from "./ilink/redact.ts";
import { splitWechatText, toWechatPlainText } from "./ilink/text.ts";
import { MessageItemType, UploadMediaType, statusNeedsVerifyCode, type MessageItem, type WeixinMessage } from "./ilink/types.ts";
import {
  failure,
  type LoginPollOk,
  type LoginStartResult,
  type LogoutResult,
  type PublicMedia,
  type PublicMessage,
  type ReceiveResult,
  type SendMediaResult,
  type SendTextResult,
  type SessionView,
  type ToolFailure,
  type TypingResult,
} from "./results.ts";

interface StoredSession {
  apiBaseUrl: string;
  messageBaseUrl: string;
  qrcode?: string;
  qrcodeImgContent?: string;
  loginApiBase?: string;
  loginAttempt: number;
  refreshCount: number;
  verifyPin: boolean;
  botToken?: string;
  ilinkBotId?: string;
  boundUserId?: string;
  getUpdatesBuf: string;
  contextByUser: Record<string, string>;
  ignoredUnauthorized: number;
  pollLockUntil: number;
  pausedUntil?: number;
}

const LOGIN_HINT =
  "Show this QR code to the user. They scan it in WeChat with the official ClawBot plugin: Me, Settings, Plugins, WeChat ClawBot, Scan. That entry is on iOS 8.0.70+ and Android 8.0.69+, and it is still rolling out. Do not send the QR payload to a third-party QR website.";

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(level: "info" | "error", message: string, extra?: Record<string, string | number | boolean>): void {
  const line = JSON.stringify({ message, ...extra });
  if (level === "error") console.error(line);
  else console.log(line);
}

export class WechatSession extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS session_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        json TEXT NOT NULL
      )`);
      this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS inbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`);
      this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS seen (
        message_id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL
      )`);
    });
  }

  async startLogin(input: { verifyPin?: boolean }): Promise<LoginStartResult | ToolFailure> {
    try {
      const existingToken = this.#read().botToken;
      let attempt = 0;
      this.#update((session) => {
        session.loginAttempt += 1;
        attempt = session.loginAttempt;
        session.qrcode = undefined;
        session.qrcodeImgContent = undefined;
        session.loginApiBase = undefined;
      });
      const qr = await fetchBotQrCode({
        config: this.#config(),
        localTokens: existingToken ? [existingToken] : [],
        verifyPin: input.verifyPin === true,
      });
      let stored = false;
      this.#update((session) => {
        if (session.loginAttempt !== attempt) return;
        session.qrcode = qr.qrcode;
        session.qrcodeImgContent = qr.qrcode_img_content;
        session.loginApiBase = DEFAULT_API_BASE;
        session.refreshCount = 1;
        session.verifyPin = input.verifyPin === true;
        stored = true;
      });
      if (!stored) {
        return failure("login_replaced", "Another login replaced this QR code. Start login again and show the latest code.");
      }
      log("info", "wechat login qr created", { verify_pin: input.verifyPin === true });
      return {
        ok: true,
        qrcode_img_content: qr.qrcode_img_content ?? "",
        qr_svg: qrSvg(qr.qrcode_img_content ?? ""),
        message: LOGIN_HINT,
      };
    } catch (error) {
      return failure("login_failed", error instanceof Error ? redactSecrets(error.message) : "Could not start WeChat login");
    }
  }

  async pollLogin(input: { verifyCode?: string; waitMs?: number }): Promise<LoginPollOk | ToolFailure> {
    const verifyCode = input.verifyCode?.trim();
    if (verifyCode && !/^\d{1,12}$/.test(verifyCode)) {
      return failure("invalid_pin", "Enter only the digits shown on the phone.");
    }
    const session = this.#read();
    if (!session.qrcode) {
      if (session.botToken && session.boundUserId) {
        return {
          ok: true,
          status: "confirmed",
          connected: true,
          already_connected: true,
          bound_user_id: session.boundUserId,
          ilink_bot_id: session.ilinkBotId,
          message: "WeChat is already connected. Call wechat_receive_messages for new chats.",
        };
      }
      return failure("login_required", "No login is in progress. Call wechat_start_login and show the QR code.");
    }
    const attempt = session.loginAttempt;
    const qrcode = session.qrcode;
    const waitMs = clamp(input.waitMs, 20_000, 1_000, 25_000);
    let status = await pollQrStatus({
      config: this.#config(),
      baseUrl: session.loginApiBase || DEFAULT_API_BASE,
      qrcode,
      verifyCode,
      timeoutMs: waitMs,
    });
    if (!loginIsCurrent(this.#read(), attempt, qrcode)) return this.#superseded();
    if (status.status === "scaned_but_redirect") {
      const redirected = trustedRedirectHost(status.redirect_host);
      if (redirected) {
        this.#update((current) => {
          if (loginIsCurrent(current, attempt, qrcode)) current.loginApiBase = redirected;
        });
        if (!loginIsCurrent(this.#read(), attempt, qrcode)) return this.#superseded();
        status = await pollQrStatus({
          config: this.#config(),
          baseUrl: redirected,
          qrcode,
          timeoutMs: 10_000,
        });
      }
    }
    if (!loginIsCurrent(this.#read(), attempt, qrcode)) return this.#superseded();
    return this.#applyQrStatus(status, Boolean(verifyCode), attempt, qrcode);
  }

  async getSession(): Promise<SessionView> {
    const session = this.#read();
    const view: SessionView = {
      ok: true,
      connected: Boolean(session.botToken && session.boundUserId),
      allowlist: this.#allowlist(),
      login_in_progress: Boolean(session.qrcode),
      queued_messages: this.#count("inbox"),
      ignored_unauthorized: session.ignoredUnauthorized,
    };
    if (session.boundUserId) view.bound_user_id = session.boundUserId;
    if (session.ilinkBotId) view.ilink_bot_id = session.ilinkBotId;
    if (session.pausedUntil && session.pausedUntil > Date.now()) view.paused_until = new Date(session.pausedUntil).toISOString();
    return view;
  }

  async receiveMessages(input: { waitMs?: number; limit?: number }): Promise<ReceiveResult | ToolFailure> {
    const session = this.#read();
    if (!session.botToken || !session.boundUserId) {
      return failure("not_connected", "Scan the WeChat ClawBot QR code before reading messages.");
    }
    const waitMs = clamp(input.waitMs, 15_000, 0, 20_000);
    const limit = clamp(input.limit, 10, 1, 20);
    if (this.#count("inbox") === 0 && waitMs > 0) {
      try {
        await this.#poll(waitMs);
      } catch (error) {
        if (this.#count("inbox") === 0) return this.#failureFrom(error);
      }
    }
    const batch = this.#peekInbox(limit);
    const messages: PublicMessage[] = [];
    for (const row of batch) {
      if (!row.message) {
        this.#deleteInbox(row.id);
        continue;
      }
      try {
        messages.push(await this.#present(row.message));
      } catch {
        const fallback: PublicMessage = {
          from_user_id: row.message.from_user_id ?? "",
          text: messageText(row.message),
          media: [{ type: "file", error: "Could not read an attachment in this message." }],
        };
        if (row.message.message_id) fallback.message_id = row.message.message_id;
        messages.push(fallback);
      }
      this.#deleteInbox(row.id);
    }
    const ignored = this.#read().ignoredUnauthorized;
    const current = this.#read();
    this.#write({ ...current, ignoredUnauthorized: 0 });
    return { ok: true, messages, ignored_unauthorized: ignored };
  }

  async sendText(input: { text: string; toUserId?: string }): Promise<SendTextResult | ToolFailure> {
    const ready = this.#readyRecipient(input.toUserId);
    if (!ready.ok) return ready;
    const plain = toWechatPlainText(input.text);
    const parts = splitWechatText(plain);
    if (!parts.length) return failure("empty_text", "That reply was empty after converting Markdown to plain text.");
    const ids: string[] = [];
    try {
      const typing = await this.#withTyping(ready.toUserId, async () => {
        for (const part of parts) {
          const response = await sendMessage({
            config: this.#config(),
            baseUrl: ready.baseUrl,
            token: ready.token,
            toUserId: ready.toUserId,
            contextToken: ready.contextToken,
            item: { type: MessageItemType.TEXT, text_item: { text: part } },
          });
          if (response.message_id) ids.push(response.message_id);
        }
      });
      log("info", "wechat text sent", { parts: parts.length });
      return {
        ok: true,
        to_user_id: ready.toUserId,
        parts: parts.length,
        message_ids: ids,
        typing,
        context: ready.contextToken ? "present" : "missing",
        plain_preview: plain.slice(0, 160),
      };
    } catch (error) {
      return failure("send_failed", error instanceof Error ? redactSecrets(error.message) : "Could not send the WeChat message");
    }
  }

  async setTyping(input: { status: "typing" | "cancel"; toUserId?: string }): Promise<TypingResult | ToolFailure> {
    const ready = this.#readyRecipient(input.toUserId);
    if (!ready.ok) return ready;
    try {
      const ticket = await getTypingTicket({
        config: this.#config(),
        baseUrl: ready.baseUrl,
        token: ready.token,
        userId: ready.toUserId,
        contextToken: ready.contextToken,
      });
      if (!ticket) return failure("typing_unavailable", "WeChat did not return a typing ticket for this chat.");
      await sendTyping({
        config: this.#config(),
        baseUrl: ready.baseUrl,
        token: ready.token,
        userId: ready.toUserId,
        ticket,
        status: input.status === "typing" ? 1 : 2,
      });
      return { ok: true, to_user_id: ready.toUserId, status: input.status };
    } catch (error) {
      return failure("typing_failed", error instanceof Error ? redactSecrets(error.message) : "Could not update the typing indicator");
    }
  }

  async sendMedia(input: {
    mediaType: "image" | "video" | "file";
    filename: string;
    contentBase64: string;
    caption?: string;
    toUserId?: string;
  }): Promise<SendMediaResult | ToolFailure> {
    const ready = this.#readyRecipient(input.toUserId);
    if (!ready.ok) return ready;
    let plaintext: Buffer;
    try {
      plaintext = decodeBase64Payload(input.contentBase64);
    } catch (error) {
      return failure("invalid_media", error instanceof Error ? error.message : "Could not read the media");
    }
    const fileName = sanitizeFileName(input.filename);
    const mediaType = input.mediaType === "image" ? UploadMediaType.IMAGE : input.mediaType === "video" ? UploadMediaType.VIDEO : UploadMediaType.FILE;
    const ids: string[] = [];
    try {
      const uploaded = await uploadEncryptedMedia({
        config: this.#config(),
        baseUrl: ready.baseUrl,
        cdnBaseUrl: this.#cdnBase(),
        token: ready.token,
        toUserId: ready.toUserId,
        plaintext,
        mediaType,
      });
      const caption = input.caption ? toWechatPlainText(input.caption) : "";
      const typing = await this.#withTyping(ready.toUserId, async () => {
        if (caption) {
          const textResponse = await sendMessage({
            config: this.#config(),
            baseUrl: ready.baseUrl,
            token: ready.token,
            toUserId: ready.toUserId,
            contextToken: ready.contextToken,
            item: { type: MessageItemType.TEXT, text_item: { text: caption } },
          });
          if (textResponse.message_id) ids.push(textResponse.message_id);
        }
        const mediaResponse = await sendMessage({
          config: this.#config(),
          baseUrl: ready.baseUrl,
          token: ready.token,
          toUserId: ready.toUserId,
          contextToken: ready.contextToken,
          item: outgoingMediaItem(input.mediaType, uploaded, fileName),
        });
        if (mediaResponse.message_id) ids.push(mediaResponse.message_id);
      });
      log("info", "wechat media sent", { media_type: input.mediaType, bytes: plaintext.length });
      return {
        ok: true,
        to_user_id: ready.toUserId,
        media_type: input.mediaType,
        message_ids: ids,
        typing,
        context: ready.contextToken ? "present" : "missing",
        file_name: fileName,
      };
    } catch (error) {
      return failure("send_failed", error instanceof Error ? redactSecrets(error.message) : "Could not send the WeChat attachment");
    }
  }

  async logout(): Promise<LogoutResult> {
    const session = this.#read();
    if (session.botToken) {
      try {
        await notifyLifecycle({
          config: this.#config(),
          baseUrl: session.messageBaseUrl,
          token: session.botToken,
          action: "stop",
        });
      } catch (error) {
        log("error", "wechat notifyStop failed", { error: error instanceof Error ? redactSecrets(error.message) : "error" });
      }
    }
    this.ctx.storage.sql.exec("DELETE FROM session_state");
    this.ctx.storage.sql.exec("DELETE FROM inbox");
    this.ctx.storage.sql.exec("DELETE FROM seen");
    try {
      await this.ctx.storage.deleteAlarm();
    } catch (error) {
      log("error", "wechat alarm delete failed", { error: error instanceof Error ? error.message : "error" });
    }
    log("info", "wechat session cleared");
    return { ok: true, message: "Disconnected. The stored WeChat session was deleted from this worker." };
  }

  async alarm(): Promise<void> {
    const session = this.#read();
    if (!session.botToken) return;
    try {
      if (session.pausedUntil && session.pausedUntil > Date.now()) {
        await this.ctx.storage.setAlarm(session.pausedUntil);
        return;
      }
      await this.#poll(20_000);
    } catch (error) {
      log("error", "wechat alarm poll failed", { error: error instanceof Error ? redactSecrets(error.message) : "error" });
    }
    const latest = this.#read();
    if (!latest.botToken) return;
    const when = latest.pausedUntil && latest.pausedUntil > Date.now() ? latest.pausedUntil : Date.now() + 25_000;
    await this.ctx.storage.setAlarm(when);
  }

  #superseded(): LoginPollOk {
    const session = this.#read();
    return {
      ok: true,
      status: "superseded",
      connected: Boolean(session.botToken && session.boundUserId),
      message: "That login was replaced by a newer QR code or a logout. Use the latest QR code.",
    };
  }

  async #applyQrStatus(
    status: { status?: string; bot_token?: string; ilink_bot_id?: string; baseurl?: string; ilink_user_id?: string },
    sentPin: boolean,
    attempt: number,
    qrcode: string,
  ): Promise<LoginPollOk | ToolFailure> {
    if (!loginIsCurrent(this.#read(), attempt, qrcode)) return this.#superseded();
    const current = status.status ?? "wait";
    if (statusNeedsVerifyCode(current)) {
      return {
        ok: true,
        status: current,
        connected: false,
        needs_pin: true,
        ...(sentPin ? { pin_rejected: true } : {}),
        message: sentPin
          ? "Those digits did not match. Ask the user for the digits now shown on the phone and call wechat_login_poll again with verify_code."
          : "The phone is showing a PIN. Ask the user for those digits and call wechat_login_poll with verify_code. Do not invent a PIN.",
      };
    }
    if (current === "expired" || current === "verify_code_blocked") return this.#refreshQr(current, attempt, qrcode);
    if (current === "confirmed") return this.#confirmLogin(status, attempt, qrcode);
    if (current === "binded_redirect") {
      const session = this.#read();
      if (!loginIsCurrent(session, attempt, qrcode)) return this.#superseded();
      this.#clearLoginIfCurrent(attempt, qrcode);
      if (session.botToken && session.boundUserId) {
        return {
          ok: true,
          status: current,
          connected: true,
          already_connected: true,
          bound_user_id: session.boundUserId,
          ilink_bot_id: session.ilinkBotId,
          message: "This WeChat account is already connected. No new credentials were issued.",
        };
      }
      return failure(
        "already_bound_elsewhere",
        "WeChat says this bot is already bound, and this worker has no stored session. Unbind it in the WeChat ClawBot plugin, then start login again.",
      );
    }
    if (current === "scaned") {
      return {
        ok: true,
        status: current,
        connected: false,
        message: sentPin
          ? "The PIN was accepted and the QR code has been scanned. Call wechat_login_poll again until it reports confirmed."
          : "The QR code was scanned. Ask the user to confirm on the phone, then call wechat_login_poll again.",
      };
    }
    return {
      ok: true,
      status: current,
      connected: false,
      message: "Still waiting for a scan. Call wechat_login_poll again. If it keeps waiting, show the QR code from wechat_start_login once more.",
    };
  }

  async #refreshQr(reason: string, attempt: number, qrcode: string): Promise<LoginPollOk | ToolFailure> {
    const before = this.#read();
    if (!loginIsCurrent(before, attempt, qrcode)) return this.#superseded();
    const nextCount = before.refreshCount + 1;
    if (nextCount > MAX_QR_REFRESH) {
      this.#clearLoginIfCurrent(attempt, qrcode);
      return {
        ok: true,
        status: "stopped",
        connected: false,
        message: "The QR code expired repeatedly. Wait a minute, then call wechat_start_login again.",
      };
    }
    try {
      const qr = await fetchBotQrCode({
        config: this.#config(),
        localTokens: before.botToken ? [before.botToken] : [],
        verifyPin: before.verifyPin,
      });
      let stored = false;
      this.#update((session) => {
        if (!loginIsCurrent(session, attempt, qrcode)) return;
        session.loginAttempt += 1;
        session.qrcode = qr.qrcode;
        session.qrcodeImgContent = qr.qrcode_img_content;
        session.loginApiBase = DEFAULT_API_BASE;
        session.refreshCount = nextCount;
        stored = true;
      });
      if (!stored) return this.#superseded();
      log("info", "wechat login qr refreshed", { reason, refresh_count: nextCount });
      return {
        ok: true,
        status: "refreshed",
        connected: false,
        qrcode_img_content: qr.qrcode_img_content ?? "",
        qr_svg: qrSvg(qr.qrcode_img_content ?? ""),
        message: reason === "verify_code_blocked"
          ? "Too many wrong PINs. Show this new QR code and start the scan again."
          : "The previous QR code expired. Show this new one.",
      };
    } catch (error) {
      return failure("login_failed", error instanceof Error ? redactSecrets(error.message) : "Could not refresh the QR code");
    }
  }

  async #confirmLogin(
    status: { bot_token?: string; ilink_bot_id?: string; baseurl?: string; ilink_user_id?: string },
    attempt: number,
    qrcode: string,
  ): Promise<LoginPollOk | ToolFailure> {
    if (!status.bot_token || !status.ilink_bot_id || !status.ilink_user_id) {
      return failure("login_incomplete", "WeChat confirmed the scan but did not return a usable session. Start login again.");
    }
    const session = this.#read();
    if (!loginIsCurrent(session, attempt, qrcode)) return this.#superseded();
    const messageBaseUrl = messageApiBase(status.baseurl, session.apiBaseUrl);
    this.#write({
      ...session,
      qrcode: undefined,
      qrcodeImgContent: undefined,
      loginApiBase: undefined,
      loginAttempt: session.loginAttempt + 1,
      refreshCount: 1,
      botToken: status.bot_token,
      ilinkBotId: status.ilink_bot_id,
      boundUserId: status.ilink_user_id,
      messageBaseUrl,
      getUpdatesBuf: "",
      contextByUser: {},
      ignoredUnauthorized: 0,
      pausedUntil: undefined,
      pollLockUntil: 0,
    });
    this.ctx.storage.sql.exec("DELETE FROM inbox");
    this.ctx.storage.sql.exec("DELETE FROM seen");
    try {
      await notifyLifecycle({ config: this.#config(), baseUrl: messageBaseUrl, token: status.bot_token, action: "start" });
    } catch (error) {
      log("error", "wechat notifyStart failed", { error: error instanceof Error ? redactSecrets(error.message) : "error" });
    }
    try {
      await this.ctx.storage.setAlarm(Date.now() + 25_000);
    } catch (error) {
      log("error", "wechat alarm schedule failed", { error: error instanceof Error ? error.message : "error" });
    }
    log("info", "wechat login confirmed");
    return {
      ok: true,
      status: "confirmed",
      connected: true,
      bound_user_id: status.ilink_user_id,
      ilink_bot_id: status.ilink_bot_id,
      message: "Connected. Ask the user to send the first message in the WeChat ClawBot chat, then call wechat_receive_messages and reply with wechat_send_text.",
    };
  }

  #update(change: (session: StoredSession) => void): void {
    const session = this.#read();
    change(session);
    this.#write(session);
  }

  #clearLoginIfCurrent(attempt: number, qrcode: string): void {
    this.#update((session) => {
      if (!loginIsCurrent(session, attempt, qrcode)) return;
      session.loginAttempt += 1;
      session.qrcode = undefined;
      session.qrcodeImgContent = undefined;
      session.loginApiBase = undefined;
      session.refreshCount = 1;
    });
  }

  async #poll(waitMs: number): Promise<void> {
    const session = this.#read();
    if (!session.botToken || !session.boundUserId) {
      throw new ToolFlowError("not_connected", "Scan the WeChat ClawBot QR code before reading messages.");
    }
    if (session.pausedUntil && session.pausedUntil > Date.now()) {
      throw new ToolFlowError("session_paused", `WeChat paused this session until ${new Date(session.pausedUntil).toISOString()}.`);
    }
    if (!this.#tryLock(waitMs + 15_000)) {
      const deadline = Date.now() + Math.min(waitMs, 20_000);
      while (Date.now() < deadline) {
        if (this.#count("inbox") > 0) return;
        if (this.#read().pollLockUntil <= Date.now()) break;
        await sleep(250);
      }
      return;
    }
    try {
      const response = await getUpdates({
        config: this.#config(),
        baseUrl: session.messageBaseUrl,
        token: session.botToken,
        cursor: session.getUpdatesBuf,
        timeoutMs: waitMs,
      });
      this.#applyUpdates(session.botToken, response);
    } finally {
      this.#unlock();
    }
  }

  #applyUpdates(expectedToken: string, response: { ret?: number; errcode?: number; msgs?: WeixinMessage[]; get_updates_buf?: string }): void {
    const session = this.#read();
    if (session.botToken !== expectedToken) return;
    if (response.ret === -14 || response.errcode === -14) {
      this.#write({ ...session, pausedUntil: Date.now() + SESSION_PAUSE_MS });
      log("error", "wechat session paused");
      return;
    }
    if ((response.ret && response.ret !== 0) || (response.errcode && response.errcode !== 0)) {
      throw new ToolFlowError("upstream", "WeChat getUpdates failed");
    }
    let ignored = session.ignoredUnauthorized;
    const contextByUser = { ...session.contextByUser };
    const allowlist = this.#allowlist();
    for (const message of response.msgs ?? []) {
      const disposition = classifyMessage(message, session.boundUserId, session.ilinkBotId, allowlist);
      if (disposition === "unauthorized") {
        ignored += 1;
        continue;
      }
      if (disposition !== "accept") continue;
      const messageId = message.message_id?.trim();
      if (messageId && this.#hasSeen(messageId)) continue;
      if (message.context_token && message.from_user_id) contextByUser[message.from_user_id] = message.context_token;
      this.ctx.storage.sql.exec("INSERT INTO inbox (json, created_at) VALUES (?, ?)", JSON.stringify(message), Date.now());
      if (messageId) this.ctx.storage.sql.exec("INSERT OR REPLACE INTO seen (message_id, created_at) VALUES (?, ?)", messageId, Date.now());
    }
    this.#write({
      ...session,
      getUpdatesBuf: response.get_updates_buf?.trim() ? response.get_updates_buf : session.getUpdatesBuf,
      contextByUser,
      ignoredUnauthorized: ignored,
    });
    this.#trim("inbox", "id", INBOX_CAP);
    this.#trimSeen();
  }

  async #present(message: WeixinMessage): Promise<PublicMessage> {
    const media: PublicMedia[] = [];
    for (const item of message.item_list ?? []) {
      const presented = await this.#presentItem(item);
      if (presented) media.push(presented);
    }
    const text = messageText(message);
    const pub: PublicMessage = {
      from_user_id: message.from_user_id ?? "",
      text,
      media,
    };
    if (message.message_id) pub.message_id = message.message_id;
    if (message.create_time_ms) pub.created_at_ms = message.create_time_ms;
    return pub;
  }

  async #presentItem(item: MessageItem): Promise<PublicMedia | undefined> {
    try {
      return await this.#presentItemUnchecked(item);
    } catch {
      return {
        type: item.type === MessageItemType.IMAGE ? "image" : item.type === MessageItemType.VIDEO ? "video" : item.type === MessageItemType.VOICE ? "voice" : "file",
        error: "Could not read this attachment.",
      };
    }
  }

  async #presentItemUnchecked(item: MessageItem): Promise<PublicMedia | undefined> {
    if (item.type === MessageItemType.VOICE) {
      const transcript = item.voice_item?.text?.trim();
      return transcript
        ? { type: "voice", transcript }
        : { type: "voice", error: "Voice message had no transcript. This connector does not decode WeChat silk audio." };
    }
    if (item.type === MessageItemType.IMAGE && item.image_item) {
      return this.#downloadAttachment("image", item.image_item.media?.encrypt_query_param, item.image_item.media?.full_url, resolveMediaKey(item.image_item.aeskey, item.image_item.media?.aes_key), "image/jpeg", true);
    }
    if (item.type === MessageItemType.VIDEO && item.video_item) {
      return this.#downloadAttachment("video", item.video_item.media?.encrypt_query_param, item.video_item.media?.full_url, resolveMediaKey(undefined, item.video_item.media?.aes_key), "video/mp4", false);
    }
    if (item.type === MessageItemType.FILE && item.file_item) {
      const downloaded = await this.#downloadAttachment("file", item.file_item.media?.encrypt_query_param, item.file_item.media?.full_url, resolveMediaKey(undefined, item.file_item.media?.aes_key), "application/octet-stream", false);
      if (item.file_item.file_name) downloaded.file_name = sanitizeFileName(item.file_item.file_name);
      return downloaded;
    }
    return undefined;
  }

  async #downloadAttachment(
    type: PublicMedia["type"],
    encryptQueryParam: string | undefined,
    fullUrl: string | undefined,
    key: Buffer | undefined,
    fallbackMime: string,
    allowPlaintext: boolean,
  ): Promise<PublicMedia> {
    if (!key && !allowPlaintext) {
      return { type, error: "The attachment was encrypted and had no key, so it was not downloaded." };
    }
    try {
      const downloaded = await downloadMediaBytes({
        cdnBaseUrl: this.#cdnBase(),
        encryptQueryParam,
        fullUrl,
      });
      const bytes = key ? decryptAesEcb(downloaded, key) : downloaded;
      const mime = sniffMime(bytes, fallbackMime);
      return { type, mime_type: mime, byte_length: bytes.length, inline_base64: bytes.toString("base64") };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not download the attachment";
      return { type, error: message === "Media is too large to inline" ? "The attachment is larger than the 1 MB inline limit." : "Could not download the attachment." };
    }
  }

  async #withTyping(userId: string, work: () => Promise<void>): Promise<"shown" | "skipped"> {
    const session = this.#read();
    if (!session.botToken) return "skipped";
    let ticket: string | undefined;
    try {
      ticket = await getTypingTicket({
        config: this.#config(),
        baseUrl: session.messageBaseUrl,
        token: session.botToken,
        userId,
        contextToken: session.contextByUser[userId],
      });
      if (ticket) {
        await sendTyping({
          config: this.#config(),
          baseUrl: session.messageBaseUrl,
          token: session.botToken,
          userId,
          ticket,
          status: 1,
        });
      }
    } catch (error) {
      log("error", "wechat typing start failed", { error: error instanceof Error ? redactSecrets(error.message) : "error" });
      ticket = undefined;
    }
    try {
      await work();
    } finally {
      if (ticket && session.botToken) {
        try {
          await sendTyping({
            config: this.#config(),
            baseUrl: session.messageBaseUrl,
            token: session.botToken,
            userId,
            ticket,
            status: 2,
          });
        } catch (error) {
          log("error", "wechat typing cancel failed", { error: error instanceof Error ? redactSecrets(error.message) : "error" });
        }
      }
    }
    return ticket ? "shown" : "skipped";
  }

  #readyRecipient(requested: string | undefined): { ok: true; token: string; baseUrl: string; toUserId: string; contextToken?: string } | ToolFailure {
    const session = this.#read();
    if (!session.botToken || !session.boundUserId) {
      return failure("not_connected", "Scan the WeChat ClawBot QR code before sending.");
    }
    if (session.pausedUntil && session.pausedUntil > Date.now()) {
      return failure("session_paused", `WeChat paused this session until ${new Date(session.pausedUntil).toISOString()}.`);
    }
    try {
      const toUserId = resolveRecipient(requested, session.boundUserId, this.#allowlist());
      const contextToken = session.contextByUser[toUserId];
      return {
        ok: true,
        token: session.botToken,
        baseUrl: session.messageBaseUrl,
        toUserId,
        ...(contextToken ? { contextToken } : {}),
      };
    } catch (error) {
      return failure("forbidden_recipient", error instanceof Error ? error.message : "That recipient is not allowed");
    }
  }

  #failureFrom(error: unknown): ToolFailure {
    if (error instanceof ToolFlowError) return failure(error.code, error.message);
    return failure("upstream", error instanceof Error ? redactSecrets(error.message) : "WeChat request failed");
  }

  #config(): IlinkConfig {
    const routeTag = this.env.ILINK_ROUTE_TAG.trim();
    return routeTag ? { routeTag } : {};
  }

  #allowlist(): string[] {
    return parseAllowlist(this.env.WECHAT_USER_ALLOWLIST);
  }

  #cdnBase(): string {
    return trustedBaseOrDefault(this.env.ILINK_CDN_BASE, DEFAULT_CDN_BASE);
  }

  #default(): StoredSession {
    const apiBaseUrl = trustedBaseOrDefault(this.env.ILINK_API_BASE, DEFAULT_API_BASE);
    return {
      apiBaseUrl,
      messageBaseUrl: apiBaseUrl,
      refreshCount: 1,
      loginAttempt: 0,
      verifyPin: false,
      getUpdatesBuf: "",
      contextByUser: {},
      ignoredUnauthorized: 0,
      pollLockUntil: 0,
    };
  }

  #read(): StoredSession {
    const rows = this.ctx.storage.sql.exec<{ json: string }>("SELECT json FROM session_state WHERE id = 1").toArray();
    const raw = rows[0]?.json;
    if (!raw) return this.#default();
    try {
      const parsed = JSON.parse(raw) as Partial<StoredSession>;
      const session = { ...this.#default(), ...parsed };
      if (!session.contextByUser || typeof session.contextByUser !== "object") session.contextByUser = {};
      if (typeof session.loginAttempt !== "number" || !Number.isFinite(session.loginAttempt)) session.loginAttempt = 0;
      return session;
    } catch {
      log("error", "wechat session state was unreadable");
      return this.#default();
    }
  }

  #write(session: StoredSession): void {
    const stored: StoredSession = { ...session, contextByUser: session.contextByUser };
    delete stored.qrcode;
    if (session.qrcode) stored.qrcode = session.qrcode;
    delete stored.qrcodeImgContent;
    if (session.qrcodeImgContent) stored.qrcodeImgContent = session.qrcodeImgContent;
    delete stored.loginApiBase;
    if (session.loginApiBase) stored.loginApiBase = session.loginApiBase;
    delete stored.botToken;
    if (session.botToken) stored.botToken = session.botToken;
    delete stored.ilinkBotId;
    if (session.ilinkBotId) stored.ilinkBotId = session.ilinkBotId;
    delete stored.boundUserId;
    if (session.boundUserId) stored.boundUserId = session.boundUserId;
    delete stored.pausedUntil;
    if (session.pausedUntil) stored.pausedUntil = session.pausedUntil;
    this.ctx.storage.sql.exec(
      "INSERT INTO session_state (id, json) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json",
      JSON.stringify(stored),
    );
  }

  #tryLock(holdMs: number): boolean {
    const now = Date.now();
    const session = this.#read();
    if (session.pollLockUntil > now) return false;
    this.#write({ ...session, pollLockUntil: now + holdMs });
    return true;
  }

  #unlock(): void {
    const session = this.#read();
    if (!session.pollLockUntil) return;
    this.#write({ ...session, pollLockUntil: 0 });
  }

  #count(table: "inbox" | "seen"): number {
    const rows = this.ctx.storage.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).toArray();
    return Number(rows[0]?.n ?? 0);
  }

  #peekInbox(limit: number): Array<{ id: number; message?: WeixinMessage }> {
    const rows = this.ctx.storage.sql.exec<{ id: number; json: string }>("SELECT id, json FROM inbox ORDER BY id ASC LIMIT ?", limit).toArray();
    return rows.map((row) => {
      try {
        return { id: row.id, message: JSON.parse(row.json) as WeixinMessage };
      } catch {
        return { id: row.id };
      }
    });
  }

  #deleteInbox(id: number): void {
    this.ctx.storage.sql.exec("DELETE FROM inbox WHERE id = ?", id);
  }

  #hasSeen(messageId: string): boolean {
    const rows = this.ctx.storage.sql.exec<{ message_id: string }>("SELECT message_id FROM seen WHERE message_id = ?", messageId).toArray();
    return rows.length > 0;
  }

  #trim(table: "inbox", column: "id", cap: number): void {
    this.ctx.storage.sql.exec(
      `DELETE FROM ${table} WHERE ${column} NOT IN (SELECT ${column} FROM ${table} ORDER BY ${column} DESC LIMIT ?)`,
      cap,
    );
  }

  #trimSeen(): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM seen WHERE message_id NOT IN (SELECT message_id FROM seen ORDER BY created_at DESC LIMIT ?)",
      SEEN_CAP,
    );
  }
}

class ToolFlowError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ToolFlowError";
  }
}

function outgoingMediaItem(kind: "image" | "video" | "file", uploaded: UploadedMedia, fileName: string): MessageItem {
  const media = {
    encrypt_query_param: uploaded.downloadParam,
    aes_key: mediaAesKeyField(uploaded.aesHex),
    encrypt_type: 1,
  };
  if (kind === "image") return { type: MessageItemType.IMAGE, image_item: { media, mid_size: uploaded.cipherSize } };
  if (kind === "video") return { type: MessageItemType.VIDEO, video_item: { media, video_size: uploaded.cipherSize } };
  return { type: MessageItemType.FILE, file_item: { media, file_name: fileName, len: String(uploaded.plainSize) } };
}
