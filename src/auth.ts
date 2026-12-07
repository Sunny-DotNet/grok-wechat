/** Compare bearer tokens without leaking the secret through a short-circuit on the raw bytes. */
export async function bearerMatches(authorizationHeader: string | null, secret: string | undefined): Promise<boolean> {
  if (!secret) return false;
  const match = /^Bearer\s+(\S+)$/i.exec(authorizationHeader?.trim() ?? "");
  const provided = match?.[1] ?? "";
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(secret)),
  ]);
  const a = new Uint8Array(left);
  const b = new Uint8Array(right);
  let diff = provided.length === 0 ? 1 : 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
