/** A QR poll may finish after logout or a newer login. Only the matching attempt may write. */
export function loginIsCurrent(
  session: { loginAttempt: number; qrcode?: string },
  attempt: number,
  qrcode: string,
): boolean {
  return session.loginAttempt === attempt && session.qrcode === qrcode;
}
