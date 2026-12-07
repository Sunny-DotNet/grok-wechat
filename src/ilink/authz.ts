export function parseAllowlist(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  for (const part of raw.split(/[,\n]/)) {
    const id = part.trim();
    if (id) seen.add(id);
  }
  return [...seen];
}

/**
 * The account that scanned the QR is always authorized.
 * WECHAT_USER_ALLOWLIST adds more iLink user ids. It does not remove the bound user.
 */
export function isAuthorizedUser(
  userId: string | undefined,
  boundUserId: string | undefined,
  allowlist: readonly string[],
): boolean {
  if (!userId) return false;
  if (boundUserId && userId === boundUserId) return true;
  return allowlist.includes(userId);
}

export function resolveRecipient(
  requested: string | undefined,
  boundUserId: string | undefined,
  allowlist: readonly string[],
): string {
  const target = requested?.trim() || boundUserId;
  if (!target) {
    throw new Error("Not connected. Scan the WeChat ClawBot QR code first.");
  }
  if (!isAuthorizedUser(target, boundUserId, allowlist)) {
    throw new Error("Refusing to message anyone except the bound WeChat user or the configured allowlist.");
  }
  return target;
}
