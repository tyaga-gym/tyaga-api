// Zero-dependency Telegram Bot API client for Cloudflare Workers (Web Fetch + Web Crypto).
// Handles: constant-time webhook secret check, Mini App initData HMAC-SHA256 validation,
// ephemeral media downloads (ArrayBuffer only, never persisted), 429 retry_after, 403 block callback.

import { logEvent } from "./logger";

export interface TelegramInlineButton {
  text: string;
  callback_data?: string;
  web_app?: { url: string };
  url?: string;
}

export interface TelegramReplyMarkup {
  inline_keyboard: TelegramInlineButton[][];
}

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramVoice {
  file_id: string;
  duration: number;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  date: number;
  chat: { id: number; type: string };
  from?: TelegramUser;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  voice?: TelegramVoice;
  reply_to_message?: { message_id: number; from?: TelegramUser; text?: string };
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface SendMessageResult {
  ok: boolean;
  messageId?: number;
  blocked?: boolean;
  status?: number;
}

const textEncoder = new TextEncoder();

async function sha256Bytes(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", textEncoder.encode(value)));
}

/** Constant-time SHA-256 digest comparison for X-Telegram-Bot-Api-Secret-Token. */
export async function verifyWebhookSecret(
  headerValue: string | null,
  expectedSecret: string | undefined,
): Promise<boolean> {
  if (!headerValue || !expectedSecret) return false;
  const a = await sha256Bytes(headerValue);
  const b = await sha256Bytes(expectedSecret);
  let diff = 0;
  for (let i = 0; i < 32; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function bytesToHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Validates Telegram Mini App `initData` query string using HMAC-SHA256 ("WebAppData"). */
export async function verifyMiniAppInitData(
  initData: string,
  botToken: string,
  maxAgeSec = 86_400,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<
  | { valid: true; telegramUserId: number; username?: string; firstName?: string }
  | { valid: false; reason: string }
> {
  if (!initData || !botToken) return { valid: false, reason: "missing_params" };
  // Reject duplicate keys in raw initData query string (parameter smuggling guard)
  const seenKeys = new Set<string>();
  for (const part of initData.split("&")) {
    if (!part) continue;
    const eqIdx = part.indexOf("=");
    const rawKey = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
    const decodedKey = decodeURIComponent(rawKey);
    if (seenKeys.has(decodedKey)) return { valid: false, reason: "duplicate_key" };
    seenKeys.add(decodedKey);
  }
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash || !/^[a-f0-9]{64}$/i.test(hash)) return { valid: false, reason: "missing_hash" };

  const authDate = Number(params.get("auth_date") ?? "0");
  if (!Number.isFinite(authDate) || authDate <= 0 || nowSec - authDate > maxAgeSec || authDate - nowSec > 300) {
    return { valid: false, reason: "expired" };
  }

  const pairs: string[] = [];
  for (const [k, v] of params.entries()) {
    if (k !== "hash") pairs.push(`${k}=${v}`);
  }
  pairs.sort();
  const dataCheckString = pairs.join("\n");

  const secretKeyMat = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode("WebAppData"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const secretKeyBytes = await crypto.subtle.sign("HMAC", secretKeyMat, textEncoder.encode(botToken));
  const checkKey = await crypto.subtle.importKey(
    "raw",
    secretKeyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = bytesToHex(await crypto.subtle.sign("HMAC", checkKey, textEncoder.encode(dataCheckString)));

  let diff = sig.length ^ hash.length;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ hash.toLowerCase().charCodeAt(i);
  if (diff !== 0) return { valid: false, reason: "bad_signature" };

  const userJson = params.get("user");
  if (!userJson) return { valid: false, reason: "missing_user" };
  try {
    const parsed = JSON.parse(userJson) as { id?: number; username?: string; first_name?: string };
    if (typeof parsed.id !== "number" || !Number.isInteger(parsed.id) || parsed.id <= 0) {
      return { valid: false, reason: "invalid_user" };
    }
    return {
      valid: true,
      telegramUserId: parsed.id,
      username: parsed.username,
      firstName: parsed.first_name,
    };
  } catch {
    return { valid: false, reason: "bad_user_json" };
  }
}

export function escapeTelegramHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export class TelegramClient {
  private readonly baseUrl: string;
  private readonly fileBaseUrl: string;
  private readonly doFetch: typeof fetch;

  constructor(
    private readonly token: string,
    private readonly onBotBlocked?: (chatId: number) => Promise<void> | void,
    fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  ) {
    this.baseUrl = `https://api.telegram.org/bot${token}`;
    this.fileBaseUrl = `https://api.telegram.org/file/bot${token}`;
    this.doFetch = (input, init) =>
      fetchImpl === globalThis.fetch ? globalThis.fetch(input, init) : fetchImpl(input, init);
  }

  private async callApi<T>(
    method: string,
    body: Record<string, unknown>,
    chatIdForBlock?: number,
  ): Promise<{ ok: boolean; result?: T; blocked?: boolean; status: number }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const fn = this.doFetch;
      const res = await fn(`${this.baseUrl}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status === 403 && chatIdForBlock !== undefined) {
        await this.onBotBlocked?.(chatIdForBlock);
        return { ok: false, blocked: true, status: 403 };
      }
      if (res.status === 429 && attempt === 0) {
        const payload = (await res.json().catch(() => ({}))) as { parameters?: { retry_after?: number } };
        const waitMs = Math.min(3000, Math.max(250, (payload.parameters?.retry_after ?? 1) * 1000));
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      const data = (await res.json().catch(() => ({ ok: false }))) as {
        ok?: boolean;
        result?: T;
        description?: string;
      };
      if (!res.ok || !data.ok) {
        logEvent({
          level: "warn",
          event: "telegram_api_error",
          meta: {
            method,
            status: res.status,
            description: (data.description ?? "unknown").slice(0, 180),
          },
        });
      }
      return { ok: Boolean(res.ok && data.ok), result: data.result, status: res.status };
    }
    return { ok: false, status: 429 };
  }

  async sendMessage(
    chatId: number,
    htmlText: string,
    replyMarkup?: TelegramReplyMarkup,
    replyToMessageId?: number,
  ): Promise<SendMessageResult> {
    let res = await this.callApi<{ message_id: number }>(
      "sendMessage",
      {
        chat_id: chatId,
        text: htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
      },
      chatId,
    );
    if (!res.ok && res.status === 400) {
      const plain = htmlText
        .replace(/<[^>]+>/g, "")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&amp;", "&");
      res = await this.callApi<{ message_id: number }>(
        "sendMessage",
        {
          chat_id: chatId,
          text: plain,
          disable_web_page_preview: true,
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          ...(replyToMessageId ? { reply_to_message_id: replyToMessageId } : {}),
        },
        chatId,
      );
    }
    return {
      ok: res.ok,
      messageId: res.result?.message_id,
      blocked: res.blocked,
      status: res.status,
    };
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    htmlText: string,
    replyMarkup?: TelegramReplyMarkup,
  ): Promise<SendMessageResult> {
    const res = await this.callApi<{ message_id: number }>(
      "editMessageText",
      {
        chat_id: chatId,
        message_id: messageId,
        text: htmlText,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      },
      chatId,
    );
    return {
      ok: res.ok,
      messageId: res.result?.message_id ?? messageId,
      blocked: res.blocked,
      status: res.status,
    };
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean> {
    const res = await this.callApi("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text ? { text: text.slice(0, 180) } : {}),
    });
    return res.ok;
  }

  async sendChatAction(chatId: number, action: "typing" | "upload_photo" | "record_voice"): Promise<void> {
    await this.callApi("sendChatAction", { chat_id: chatId, action }, chatId).catch(() => {});
  }

  /** Ephemeral in-memory download (max 20 MB Telegram limit, default cap 8 MB for Workers RAM safety). */
  async getFileBytes(fileId: string, maxBytes = 8 * 1024 * 1024): Promise<ArrayBuffer | null> {
    const info = await this.callApi<{ file_path?: string; file_size?: number }>("getFile", { file_id: fileId });
    if (!info.ok || !info.result?.file_path) return null;
    if ((info.result.file_size ?? 0) > maxBytes) return null;
    const fn = this.doFetch;
    const res = await fn(`${this.fileBaseUrl}/${info.result.file_path}`);
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    if (buf.byteLength > maxBytes) return null;
    return buf;
  }
}
