import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { loadConfig } from "../src/config.js";
import { rolesFrom } from "../src/security/oidc.js";
import { tenantCommand, TenantCommandError } from "../src/cli/tenants.js";
import { startFakeKeycloak, type FakeUser } from "./fake-keycloak.js";
import { ORIGIN, testApp } from "./helpers.js";

let kc: Awaited<ReturnType<typeof startFakeKeycloak>>;
before(async () => { kc = await startFakeKeycloak(); });
after(async () => { await kc.close(); });

/* ------------------------------------------------------- roles claim -- */

test("roles: Keycloak's client roles by default, or the claim OIDC_ROLES_CLAIM names (a list, one value, nested or dotted)", () => {
  const kcClaims = { resource_access: { changelog: { roles: ["changelog-admin"] }, other: { roles: ["x"] } }, groups: ["g"] };
  assert.deepEqual(rolesFrom({ rolesClaim: null, clientId: "changelog" }, [kcClaims]), ["changelog-admin"]);
  assert.deepEqual(rolesFrom({ rolesClaim: "groups", clientId: "changelog" }, [kcClaims, { groups: ["g", "h"] }]), ["g", "h"]);
  assert.deepEqual(rolesFrom({ rolesClaim: "role", clientId: "c" }, [{ role: "admin" }]), ["admin"]);
  assert.deepEqual(rolesFrom({ rolesClaim: "realm_access.roles", clientId: "c" }, [{ realm_access: { roles: ["a", 3] } }]), ["a"]);
  assert.deepEqual(rolesFrom({ rolesClaim: "https://acme.test/roles", clientId: "c" }, [{ "https://acme.test/roles": ["r"] }]), ["r"]);
  assert.deepEqual(rolesFrom({ rolesClaim: "roles", clientId: "c" }, [{}]), []);

  assert.throws(() => loadConfig({ OIDC_ISSUER_URL: "https://id.example.com", OIDC_CLIENT_ID: "c", OIDC_ROLES_CLAIM: "has space" } as NodeJS.ProcessEnv), /OIDC_ROLES_CLAIM/);
  const cfg = loadConfig({ OIDC_ISSUER_URL: "https://id.example.com", OIDC_CLIENT_ID: "c", OIDC_ROLES_CLAIM: "groups" } as NodeJS.ProcessEnv);
  assert.equal(cfg.oidc?.displayName, "single sign-on");
});

const env = (extra: Record<string, string> = {}) => ({
  OIDC_ISSUER_URL: kc.issuer, OIDC_CLIENT_ID: kc.clientId, OIDC_CLIENT_SECRET: kc.clientSecret,
  OIDC_ROLES_CLAIM: "groups", OIDC_OPERATOR_ROLE: "platform-operators", OIDC_DISPLAY_NAME: "Okta", ...extra,
});

test("roles: with OIDC_ROLES_CLAIM, the dashboard and the operator console go by that claim, not Keycloak's client roles", async () => {
  const t = testApp(env());
  const signIn = async (path: string, user: FakeUser) => {
    const agent = request.agent(t.app);
    const start = await agent.get(path);
    assert.equal(start.status, 303, start.text);
    const back = await agent.get(kc.authorize(start.headers.location!, user));
    return { agent, back };
  };

  // Dashboard: the admin role in the groups claim.
  const ok = await signIn("/org/login/oidc", { sub: "u-a", email: "a@acme.test", email_verified: true, idClaims: { groups: ["changelog-admin"] } });
  assert.equal(ok.back.status, 200, ok.back.text);
  assert.equal((await ok.agent.get("/org/projects")).status, 200);
  // A Keycloak client role doesn't count any more.
  const kcOnly = await signIn("/org/login/oidc", { sub: "u-b", email: "b@acme.test", accessRoles: { changelog: ["changelog-admin"] } });
  assert.equal(kcOnly.back.status, 403);
  assert.match(kcOnly.back.text, /Ask an administrator for the &quot;changelog-admin&quot; role\.|Ask an administrator for the "changelog-admin" role\./);
  assert.doesNotMatch(kcOnly.back.text, /in Keycloak/);

  // Operator console.
  assert.match((await request(t.app).get("/platform")).text, /Sign in with Okta/);
  const op = await signIn("/platform/login", { sub: "u-op", email: "op@acme.test", email_verified: true, idClaims: { groups: ["platform-operators"] } });
  const home = op.back.status === 200 && /url=\/platform"/.test(op.back.text) ? await op.agent.get("/platform") : op.back;
  assert.equal(home.status, 200);
  assert.match(home.text, /New tenant/);
  const notOp = await signIn("/platform/login", { sub: "u-a", email: "a@acme.test", idClaims: { groups: ["changelog-admin"] } });
  assert.equal(notOp.back.status, 403);
  assert.doesNotMatch(notOp.back.text, /in Keycloak/);
});

/* --------------------------------------------------- tenant command -- */

test("tenant command: create with an invite link, list, rename, disable, enable and delete, all audited", async () => {
  const t = testApp();
  const config = loadConfig({ PUBLIC_URL: ORIGIN, DATABASE_PATH: ":memory:", DEFAULT_TENANT_SLUG: "org" } as NodeJS.ProcessEnv);
  const run = (...args: string[]) => tenantCommand(t.db, config, args);

  const created = run("create", "acme", "Boss@Acme.test", "Acme", "Inc");
  assert.match(created[0]!, /^Tenant acme created/);
  const link = created[2]!;
  assert.match(link, new RegExp(`^${ORIGIN}/acme/welcome/[A-Za-z0-9_-]{43}$`));
  const welcome = await request(t.app).get(new URL(link).pathname);
  assert.equal(welcome.status, 200);
  assert.match(welcome.text, /boss@acme.test/);
  const acme = t.tenants.bySlug("acme")!;
  assert.equal(acme.name, "Acme Inc");

  assert.throws(() => run("create", "acme", "x@acme.test"), /already uses/);
  assert.throws(() => run("create", "Bad Slug!", "x@acme.test"), TenantCommandError);
  assert.throws(() => run("create", "other", "not-an-email"), /first admin's email/);
  assert.throws(() => run("nonsense"), /Usage/);

  const list = run("list");
  assert.ok(list.some((l) => l.startsWith("org\t") && l.endsWith("default")));
  assert.ok(list.some((l) => l.startsWith("acme\tAcme Inc\t1 admin, 0 projects")));

  assert.match(run("rename", "acme", "acme-co")[0]!, /now acme-co/);
  assert.equal((await request(t.app).get("/acme/login")).status, 302); // the old address redirects
  assert.throws(() => run("rename", "org", "elsewhere"), /DEFAULT_TENANT_SLUG/);

  assert.match(run("disable", "acme-co")[0]!, /disabled/);
  assert.equal((await request(t.app).get("/acme-co/login")).status, 404);
  assert.match(run("disable", "acme-co")[0]!, /already disabled/);
  assert.match(run("enable", "acme-co")[0]!, /enabled again/);
  assert.equal((await request(t.app).get("/acme-co/login")).status, 200);

  assert.throws(() => run("delete", "acme-co"), /--confirm acme-co/);
  assert.throws(() => run("delete", "org", "--confirm", "org"), /can't be deleted/);
  assert.match(run("delete", "acme-co", "--confirm", "acme-co")[0]!, /deleted/);
  assert.equal(t.tenants.bySlug("acme-co"), undefined);

  const actions = (t.db.prepare("SELECT actor, action FROM audit_log WHERE actor = 'cli' ORDER BY id").all() as { action: string }[]).map((r) => r.action);
  assert.deepEqual(actions, ["tenant.created", "tenant.renamed", "tenant.disabled", "tenant.enabled", "tenant.deleted"]);
});

test("tenant command: refused in single-tenant mode", () => {
  const t = testApp({ SINGLE_TENANT: "true" });
  const config = loadConfig({ PUBLIC_URL: ORIGIN, DATABASE_PATH: ":memory:", DEFAULT_TENANT_SLUG: "org", SINGLE_TENANT: "true" } as NodeJS.ProcessEnv);
  assert.throws(() => tenantCommand(t.db, config, ["create", "acme", "a@acme.test"]), /SINGLE_TENANT/);
});
