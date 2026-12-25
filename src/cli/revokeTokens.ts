const plural = (n: number) => (n === 1 ? "1 API token" : `${n} API tokens`);
/** Admins choose token names: keep control characters out of the operator's terminal. */
const list = (names: string[]) => names.map((n) => n.replace(/\p{C}/gu, "")).join(", ");

/**
 * Whether a password reset also revokes the person's API tokens. Asks when
 * someone is there to answer (`ask`), as the Account page does. A script can't
 * answer, so there they're revoked unless it says --keep-tokens.
 */
export async function shouldRevokeTokens(o: { names: string[]; keep: boolean; ask: ((question: string) => Promise<string>) | null }): Promise<boolean> {
  if (!o.names.length || o.keep) return false;
  if (!o.ask) return true;
  for (;;) {
    const answer = (await o.ask(`They have ${plural(o.names.length)}: ${list(o.names)}\nRevoke ${o.names.length === 1 ? "it" : "them"} too? Whatever uses ${o.names.length === 1 ? "it" : "them"}, such as CI or an AI assistant, will need a new one. [Y/n] `)).trim().toLowerCase();
    if (["", "y", "yes"].includes(answer)) return true;
    if (["n", "no"].includes(answer)) return false;
  }
}

/** What happened to the tokens, for the command's output; nothing if there were none. */
export function tokensNote(names: string[], revoked: boolean): string | undefined {
  if (!names.length) return undefined;
  const one = names.length === 1;
  return revoked
    ? `${plural(names.length)} revoked: whatever used ${one ? "it" : "them"} needs a new one.`
    : `${plural(names.length)} still ${one ? "works" : "work"}: ${list(names)}`;
}
