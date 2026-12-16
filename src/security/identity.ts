import { hmacSha256Hex, safeEqual } from "./tokens.js";

/**
 * Identity verification, like Intercom's "user hash": the host application's
 * *server* computes HMAC-SHA256(userId, identitySecret) and passes it to the
 * widget with the user id. Without the secret nobody can claim another user's
 * id, so read state can't be spoofed or enumerated.
 */
export function userHash(secret: string, userId: string): string {
  return hmacSha256Hex(secret, userId);
}

export function verifyUserHash(secret: string, userId: string, hash: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(hash)) return false;
  return safeEqual(userHash(secret, userId), hash.toLowerCase());
}

/**
 * Signed attributes, for user segmentation: the host's server signs the exact
 * JSON text it passes to the widget, together with the user id, so a user
 * can't change their plan or role to see updates meant for others.
 * HMAC-SHA256(identitySecret, userId + "\n" + attributesJson).
 */
export function attributesHash(secret: string, userId: string, attributesJson: string): string {
  return hmacSha256Hex(secret, `${userId}\n${attributesJson}`);
}

export function verifyAttributesHash(secret: string, userId: string, attributesJson: string, hash: string): boolean {
  if (!/^[a-f0-9]{64}$/i.test(hash)) return false;
  return safeEqual(attributesHash(secret, userId, attributesJson), hash.toLowerCase());
}
