import { createSignIn } from "../security/signIn.js";
import { openTenant } from "./tenant.js";

/*
 * Break-glass for a tenant whose sign-in provider is broken or misconfigured:
 *   npm run sign-in-method -- [--tenant <slug>] password   email and password
 *   npm run sign-in-method -- [--tenant <slug>] default    the server's default
 * Everyone in the tenant is signed out. After "password", give yourself a
 * password with create-admin, then create invite links for the others.
 */
const { db, repos, args } = openTenant();
const choice = args[0];
if (choice !== "password" && choice !== "default") {
  console.error("Usage: sign-in-method [--tenant <slug>] password|default");
  process.exit(2);
}

const signIn = createSignIn({ db, box: null, serverOidc: null, serverPasswordLogin: false, primaryTenantId: () => undefined, fetch });
const tenant = repos.tenant;
const from = tenant.auth_mode ?? "default";
if (choice === "password") signIn.usePasswords(tenant, null, null);
else signIn.useServerDefault(tenant);
repos.audit.record("cli", "signin.changed", { from, to: choice, via: "cli" });

console.log(`Tenant ${tenant.slug} now signs in with ${choice === "password" ? "email and password" : "the server's default"}. Everyone was signed out.`);
if (choice === "password") {
  console.log(`Set your own password with: create-admin --tenant ${tenant.slug} <your email>`);
}
