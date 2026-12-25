import readline from "node:readline/promises";
import { loadConfig } from "../config.js";
import { transaction } from "../db.js";
import { SessionRepo } from "../repo/admins.js";
import { ApiTokenRepo } from "../repo/apiTokens.js";
import { hashPassword, MIN_PASSWORD_LENGTH } from "../security/passwords.js";
import { shouldRevokeTokens, tokensNote } from "./revokeTokens.js";
import { openTenant } from "./tenant.js";

// npm run create-admin -- [--tenant <slug>] [--keep-tokens] [email]
const { db, repos, args: given } = openTenant();
const keepTokens = given.includes("--keep-tokens");
const args = given.filter((a) => a !== "--keep-tokens");

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const email = (args[0] ?? (await rl.question("Email: "))).trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD ?? (await rl.question(`Password (min ${MIN_PASSWORD_LENGTH} chars): `));

if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error("Invalid email");
if (password.length < MIN_PASSWORD_LENGTH) throw new Error("Password too short");

const repo = repos.admins;
const existing = repo.byEmail(email);
if (existing) {
  // Break-glass: also re-enables a disabled admin. The old password may be
  // known to someone else, so everything signed in with it ends. API tokens
  // aren't tied to the password: ask. All or nothing.
  const { sessionIdleMs, sessionMaxMs } = loadConfig();
  const apiTokens = new ApiTokenRepo(db);
  const now = Date.now();
  const names = apiTokens.listFor(existing.id).filter((t) => t.expires_at > now).map((t) => t.name);
  const revoke = await shouldRevokeTokens({ names, keep: keepTokens, ask: process.stdin.isTTY ? (q) => rl.question(q) : null });
  const hash = await hashPassword(password);
  transaction(db, () => {
    repo.setPassword(existing.id, hash);
    repo.setDisabled(existing.id, false);
    repos.links.revokeFor(existing.id);
    new SessionRepo(db, sessionIdleMs, sessionMaxMs).destroyAllFor(existing.id);
    const tokens = revoke ? apiTokens.revokeAllFor(existing.id) : 0;
    repos.audit.record("cli", "user.password_set", { user: existing.id, email, via: "cli", ...(tokens ? { tokens_revoked: tokens } : {}) });
  });
  console.log(`Password reset for ${email} (tenant ${repos.tenant.slug}). They were signed out everywhere.`);
  const note = tokensNote(names, revoke);
  if (note) console.log(note);
} else {
  const id = repo.create(email, await hashPassword(password));
  repos.audit.record("cli", "user.created", { user: id, email, via: "cli" });
  console.log(`Admin ${email} created in tenant ${repos.tenant.slug}: sign in at /${repos.tenant.slug}/login`);
}
rl.close();
