import readline from "node:readline/promises";
import { hashPassword, MIN_PASSWORD_LENGTH } from "../security/passwords.js";
import { openTenant } from "./tenant.js";

// npm run create-admin -- [--tenant <slug>] [email]
const { repos, args } = openTenant();

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const email = (args[0] ?? (await rl.question("Email: "))).trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD ?? (await rl.question(`Password (min ${MIN_PASSWORD_LENGTH} chars): `));
rl.close();

if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new Error("Invalid email");
if (password.length < MIN_PASSWORD_LENGTH) throw new Error("Password too short");

const repo = repos.admins;
const existing = repo.byEmail(email);
if (existing) {
  // Break-glass: also re-enables a disabled admin.
  repo.setPassword(existing.id, await hashPassword(password));
  repo.setDisabled(existing.id, false);
  repos.audit.record("cli", "user.password_set", { user: existing.id, email, via: "cli" });
  console.log(`Password reset for ${email} (tenant ${repos.tenant.slug})`);
} else {
  const id = repo.create(email, await hashPassword(password));
  repos.audit.record("cli", "user.created", { user: id, email, via: "cli" });
  console.log(`Admin ${email} created in tenant ${repos.tenant.slug}: sign in at /${repos.tenant.slug}/login`);
}
