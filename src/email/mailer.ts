import nodemailer from "nodemailer";
import type { SmtpConfig } from "../config.js";
import { RateLimiter } from "../security/rateLimit.js";

/** A plain-text email. */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
}

/** Sends email; rejects when the server refuses it or can't be reached. */
export interface Mailer {
  /** For the startup log, e.g. "smtp.example.com:587 (starttls)". */
  describe: string;
  send(m: MailMessage): Promise<void>;
}

/** Header values (the subject) never carry line breaks or other control characters. */
const oneLine = (s: string) => s.replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, 200);

export function createSmtpMailer(c: SmtpConfig): Mailer {
  const transport = nodemailer.createTransport({
    host: c.host,
    port: c.port,
    secure: c.tls === "tls",
    // starttls: refuse to send if the server doesn't offer it, rather than fall back to plain text.
    requireTLS: c.tls === "starttls",
    ignoreTLS: c.tls === "none",
    auth: c.user ? { user: c.user, pass: c.password } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
    // Messages are built here from fixed text: never let them pull in files or URLs.
    disableFileAccess: true,
    disableUrlAccess: true,
    logger: false,
  });
  return {
    describe: `${c.host}:${c.port} (${c.tls === "none" ? "no TLS" : c.tls}), from ${c.from}`,
    async send(m) {
      await transport.sendMail({ from: c.from, to: m.to, subject: oneLine(m.subject), text: m.text });
    },
  };
}

/** What a send came to: sent, or why not (for the page that asked; never contains the message). */
export type SendResult = { ok: true } | { ok: false; error: string };

/**
 * Who a send is for: an admin or the operator sending a link ("admin"),
 * someone asking for their own reset link on the sign-in page ("self"), or
 * someone asking /login which workspaces they're in ("finder": for the whole
 * server, not one tenant, so it's sent with tenant id 0).
 */
export type SendKind = "admin" | "self" | "finder";

/**
 * Email on behalf of a tenant. Each tenant may send `perHour` messages an
 * hour, so an admin can't use the server to send mail in bulk; forgot-password
 * emails have their own, smaller budget, so strangers can't use up the one
 * admins and the operator need. The workspace finder has a server-wide budget.
 */
export interface Outbox {
  enabled: boolean;
  /** Whether a send of this kind would be within the tenant's budget now. */
  available(tenantId: number, kind?: SendKind): boolean;
  send(tenantId: number, m: MailMessage, kind?: SendKind): Promise<SendResult>;
}

export function createOutbox(mailer: Mailer | null, perHour = 30, selfPerHour = 10, finderPerHour = 20): Outbox {
  const limiters: Record<SendKind, RateLimiter> = {
    admin: new RateLimiter(perHour, 3_600_000), self: new RateLimiter(selfPerHour, 3_600_000), finder: new RateLimiter(finderPerHour, 3_600_000),
  };
  const key = (tenantId: number) => `mail:${tenantId}`;
  return {
    enabled: !!mailer,
    available: (tenantId, kind = "admin") => !!mailer && !limiters[kind].isBlocked(key(tenantId)),
    async send(tenantId, m, kind = "admin") {
      if (!mailer) return { ok: false, error: "Email isn't set up on this server." };
      const limiter = limiters[kind];
      if (limiter.isBlocked(key(tenantId))) return { ok: false, error: "This organization has sent too many emails in the last hour." };
      limiter.hit(key(tenantId));
      try {
        await mailer.send(m);
        return { ok: true };
      } catch (err) {
        // The error names the SMTP problem (connection, authentication, refused
        // recipient); it never contains the message, so the link stays out of logs.
        const e = err as { code?: string; responseCode?: number; message?: string };
        console.warn(`[email] to ${m.to} failed: ${e.code ?? ""} ${e.responseCode ?? ""} ${String(e.message ?? err).slice(0, 300)}`);
        return { ok: false, error: `The email couldn't be sent${e.code ? ` (${e.code})` : ""}.` };
      }
    },
  };
}
