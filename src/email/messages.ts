import type { LinkPurpose } from "../repo/userLinks.js";
import type { MailMessage } from "./mailer.js";

/**
 * The emails the server sends. The text is fixed: only the tenant's name (set
 * by the server operator), the sender's email and the link vary, so an admin
 * can't use them to send messages of their own.
 */

/** Names go on one line, even in the body. */
const flat = (s: string) => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 120);

const FOOTER = "\n\nIf you weren't expecting this email, you can ignore it.\n\n-- \nChangelog Alert";

/** Who the link comes from: an admin of the tenant (their email), or the server operator. */
export type Sender = { admin: string } | "operator" | "self";

const from = (s: Sender) => (s === "operator" ? "The server operator" : s === "self" ? "Someone" : flat(s.admin));

/** A one-time link to set a password: an invite, or a reset. */
export function linkEmail(o: { to: string; tenant: string; purpose: LinkPurpose; url: string; sender: Sender }): MailMessage {
  o = { ...o, tenant: flat(o.tenant) };
  if (o.purpose === "invite") {
    return {
      to: o.to,
      subject: `You're invited to ${o.tenant} on Changelog Alert`,
      text: `${from(o.sender)} invited you to be an admin of ${o.tenant} on Changelog Alert, where its product updates are written and published.

Choose your password here:

${o.url}

The link works once, for 72 hours. Don't forward it: anyone with it can set your password.${FOOTER}`,
    };
  }
  const why = o.sender === "self"
    ? `Someone, hopefully you, asked to reset the password of your Changelog Alert account at ${o.tenant}.`
    : `${from(o.sender)} created a password reset link for your Changelog Alert account at ${o.tenant}.`;
  return {
    to: o.to,
    subject: `Reset your ${o.tenant} password on Changelog Alert`,
    text: `${why}

Choose a new password here:

${o.url}

The link works once, for 72 hours. Using it signs you out everywhere and revokes your API tokens. Until then, your current password keeps working.${FOOTER}`,
  };
}

/** Added as an admin of a tenant that signs in with its own provider: nothing secret, just where to sign in. */
export function addedEmail(o: { to: string; tenant: string; provider: string; url: string; sender: Sender }): MailMessage {
  o = { ...o, tenant: flat(o.tenant), provider: flat(o.provider) };
  return {
    to: o.to,
    subject: `You're an admin of ${o.tenant} on Changelog Alert`,
    text: `${from(o.sender)} added you as an admin of ${o.tenant} on Changelog Alert, where its product updates are written and published.

Sign in with ${o.provider}, using this email address:

${o.url}${FOOTER}`,
  };
}

/** A workspace in the finder's email: its address, and whether they'd join through its email domain rule. */
export interface FoundWorkspace { name: string; url: string; byDomain?: string }

/**
 * The workspaces an address can sign in to, for someone who asked on /login.
 * Their addresses aren't secret, so there's no link that works only once.
 */
export function workspacesEmail(o: { to: string; workspaces: FoundWorkspace[]; finderUrl: string }): MailMessage {
  const list = o.workspaces.map((w) => `${flat(w.name)}\n${w.url}${w.byDomain ? `\n(Anyone with a verified @${flat(w.byDomain)} address may sign in.)` : ""}`).join("\n\n");
  return {
    to: o.to,
    subject: "Your workspaces on Changelog Alert",
    text: `Someone, hopefully you, asked which Changelog Alert workspaces this email address can sign in to.

${list}

Bookmark the one you use. ${o.finderUrl} also remembers the last workspace you signed in to on each browser.${FOOTER}`,
  };
}
