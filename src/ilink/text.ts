import { TEXT_CHUNK_CHARS } from "./constants.ts";

/** WeChat does not render Markdown. Keep the words and the URLs. */
export function toWechatPlainText(input: string): string {
  let text = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, (_match, code: string) => `${code.replace(/\s+$/, "")}\n`);
  text = text.replace(/`([^`]+)`/g, "$1");
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_match, alt: string, url: string) => (alt.trim() ? `${alt.trim()} (${url})` : url));
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, url: string) => (label.trim() === url ? url : `${label.trim()} (${url})`));
  text = text.replace(/^#{1,6}\s+/gm, "");
  text = text.replace(/(\*\*|__)([\s\S]*?)\1/g, "$2");
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?]|$)/g, "$1$2");
  text = text.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?]|$)/g, "$1$2");
  text = text.replace(/~~([\s\S]*?)~~/g, "$1");
  text = text.replace(/^>\s?/gm, "");
  text = text.replace(/^(?:-{3,}|\*{3,}|_{3,})\s*$/gm, "");
  text = text.replace(/<(https?:\/\/[^>\s]+)>/gi, "$1");
  text = text.replace(/<mailto:([^>\s]+)>/gi, "$1");
  text = text.replace(/[ \t]+\n/g, "\n");
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

/**
 * Split a plain-text reply into bubbles the WeChat client can show.
 * The iLink protocol document does not publish a maximum, so this stays
 * under the historical ~2048-character WeChat text bubble.
 */
export function splitWechatText(text: string, maxChars = TEXT_CHUNK_CHARS): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  const budget = Math.max(240, maxChars - 16);
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > budget) {
    let cut = rest.lastIndexOf("\n\n", budget);
    if (cut < budget * 0.5) cut = rest.lastIndexOf("\n", budget);
    if (cut < budget * 0.5) cut = rest.lastIndexOf(" ", budget);
    if (cut < budget * 0.4) cut = budget;
    const piece = rest.slice(0, cut).trim();
    if (piece) chunks.push(piece);
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  if (chunks.length <= 1) return chunks;
  return chunks.map((part, index) => `(${index + 1}/${chunks.length})\n${part}`);
}
