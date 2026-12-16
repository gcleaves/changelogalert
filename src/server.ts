import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import { loadExtensions } from "./extensions.js";

const config = loadConfig();
const db = openDatabase(config.databasePath, { defaultTenant: config.defaultTenant ?? undefined });
const extensions = await loadExtensions({ db, config });
const { app, setup, tenants, primaryTenant, prefixOf, mailer } = createApp(config, db, { extensions });

const server = app.listen(config.port, () => {
  console.log(`Changelog Alert listening on ${config.publicUrl}`);
  if (extensions) console.log("Extensions: loaded from extensions/");
  const root = config.singleTenant ? primaryTenant() : undefined;
  if (root) {
    const others = tenants.count() - 1;
    console.log(`Single-tenant (SINGLE_TENANT): serving tenant "${root.slug}" at ${config.publicUrl}/; no operator console${others ? `; ${others} other tenant${others === 1 ? " is" : "s are"} kept but not reachable` : ""}`);
  }
  if (config.oidc) {
    console.log(`Keycloak sign-in: ${config.oidc.issuerUrl} (client "${config.oidc.clientId}", role "${config.oidc.adminRole}")`);
    const kcTenant = primaryTenant();
    console.log(kcTenant
      ? `  for tenant "${kcTenant.slug}" only; redirect URI: ${config.publicUrl}${prefixOf(kcTenant)}/login/oidc/callback`
      : "  not in use: set DEFAULT_TENANT_SLUG to the tenant whose admins sign in with it");
    if (config.passwordLogin) console.log("  password sign-in is also on (PASSWORD_LOGIN=true)");
  }
  const mcpAuth = [config.mcp.apiTokens ? "API tokens" : "", config.mcp.oauthClients.length ? `Keycloak clients ${config.mcp.oauthClients.join(", ")}` : ""].filter(Boolean);
  console.log(`MCP ${root ? `endpoint: ${config.publicUrl}/mcp` : `endpoints: ${config.publicUrl}/<tenant>/mcp`} (${mcpAuth.length ? mcpAuth.join(" + ") : "no sign-in method enabled"})`);
  console.log(mailer ? `Email: ${mailer.describe}` : "Email: off (SMTP_HOST not set): invite and reset links are shown to copy");
  const list = tenants.list();
  if (!root) console.log(`Tenants: ${list.map((t) => `${config.publicUrl}/${t.slug}/${t.disabled_at ? " (disabled)" : ""}`).join(", ")}`);
  if (config.dashboardChangelog) {
    const dc = config.dashboardChangelog;
    console.log(`Dashboard "What's new" shows project "${dc.tenant ?? primaryTenant()?.slug ?? "?"}/${dc.project}"`);
  }
  const setupTenant = setup.tenantId !== null ? tenants.byId(setup.tenantId) : undefined;
  if (setup.token && setupTenant) {
    console.log(`\nNo admin exists yet. Open ${config.publicUrl}${prefixOf(setupTenant)}/setup and use this one-time setup token:\n\n    ${setup.token}\n`);
  }
});

const shutdown = () => server.close(() => { db.close(); process.exit(0); });
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
