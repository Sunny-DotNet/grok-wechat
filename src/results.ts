export interface ToolFailure {
  ok: false;
  error: string;
  message: string;
}

export interface PublicMedia {
  type: "image" | "voice" | "file" | "video";
  file_name?: string;
  mime_type?: string;
  byte_length?: number;
  transcript?: string;
  inline_base64?: string;
  error?: string;
}

export interface PublicMessage {
  message_id?: string;
  from_user_id: string;
  text: string;
  created_at_ms?: number;
  media: PublicMedia[];
}

export interface SessionView {
  ok: true;
  connected: boolean;
  bound_user_id?: string;
  ilink_bot_id?: string;
  allowlist: string[];
  login_in_progress: boolean;
  queued_messages: number;
  ignored_unauthorized: number;
  paused_until?: string;
}

export interface LoginStartResult {
  ok: true;
  qrcode_img_content: string;
  qr_svg: string;
  message: string;
}

export interface LoginPollOk {
  ok: true;
  status: string;
  connected: boolean;
  needs_pin?: boolean;
  pin_rejected?: boolean;
  already_connected?: boolean;
  qrcode_img_content?: string;
  qr_svg?: string;
  bound_user_id?: string;
  ilink_bot_id?: string;
  message: string;
}

export interface SendTextResult {
  ok: true;
  to_user_id: string;
  parts: number;
  message_ids: string[];
  typing: "shown" | "skipped";
  context: "present" | "missing";
  plain_preview: string;
}

export interface SendMediaResult {
  ok: true;
  to_user_id: string;
  media_type: "image" | "video" | "file";
  message_ids: string[];
  typing: "shown" | "skipped";
  context: "present" | "missing";
  file_name: string;
}

export interface ReceiveResult {
  ok: true;
  messages: PublicMessage[];
  ignored_unauthorized: number;
}

export interface TypingResult {
  ok: true;
  to_user_id: string;
  status: "typing" | "cancel";
}

export interface LogoutResult {
  ok: true;
  message: string;
}

export function failure(error: string, message: string): ToolFailure {
  return { ok: false, error, message };
}
