import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { createGuardedFetch, GuardedFetchError, isPublicAddress } from "../src/security/guardedFetch.js";
import { createSecretBox, SecretBoxError } from "../src/security/secretBox.js";
import { claimMatches, parseSettingsForm } from "../src/security/tenantOidc.js";

/* ------------------------------------------------------- secret box -- */

test("secret box: round trip, bound to its place, tamper-evident", () => {
  const box = createSecretBox(randomBytes(32));
  const sealed = box.encrypt("client-secret", "tenant:1:oidc-secret");
  assert.match(sealed, /^v1\.[0-9a-f]{8}\.[\w-]+\.[\w-]+$/);
  assert.ok(!sealed.includes("client-secret"));
  assert.equal(box.decrypt(sealed, "tenant:1:oidc-secret"), "client-secret");
  // Copied into another tenant's row, it doesn't decrypt.
  assert.throws(() => box.decrypt(sealed, "tenant:2:oidc-secret"), SecretBoxError);
  const parts = sealed.split(".");
  const body = Buffer.from(parts[3]!, "base64url");
  body[0]! ^= 1;
  assert.throws(() => box.decrypt([...parts.slice(0, 3), body.toString("base64url")].join("."), "tenant:1:oidc-secret"), SecretBoxError);
  // Same plaintext, different ciphertext each time.
  assert.notEqual(box.encrypt("client-secret", "tenant:1:oidc-secret"), sealed);
});

test("secret box: an old key still decrypts after rotation; an unknown key says so", () => {
  const oldKey = randomBytes(32);
  const sealed = createSecretBox(oldKey).encrypt("s", "c");
  const rotated = createSecretBox(randomBytes(32), [oldKey]);
  assert.equal(rotated.decrypt(sealed, "c"), "s");
  assert.equal(rotated.isStale(sealed), true);
  assert.equal(rotated.isStale(rotated.encrypt("s", "c")), false);
  assert.throws(() => createSecretBox(randomBytes(32)).decrypt(sealed, "c"), /key this server doesn't have/);
});

test("config: ENCRYPTION_KEY must be 32 base64 bytes", () => {
  assert.throws(() => loadConfig({ ENCRYPTION_KEY: "short" } as NodeJS.ProcessEnv), /32 random bytes/);
  assert.throws(() => loadConfig({ ENCRYPTION_KEY_PREVIOUS: randomBytes(32).toString("base64") } as NodeJS.ProcessEnv), /without ENCRYPTION_KEY/);
  const c = loadConfig({ ENCRYPTION_KEY: randomBytes(32).toString("base64") } as NodeJS.ProcessEnv);
  assert.equal(c.encryptionKeys?.current.length, 32);
  assert.equal(c.tenantOidcAllowPrivate, false);
});

test("config: TENANT_OIDC_ALLOW_PRIVATE is refused on an https server", () => {
  assert.throws(() => loadConfig({ TENANT_OIDC_ALLOW_PRIVATE: "true", PUBLIC_URL: "https://changelog.example.com" } as NodeJS.ProcessEnv), /development only/);
  assert.equal(loadConfig({ TENANT_OIDC_ALLOW_PRIVATE: "true" } as NodeJS.ProcessEnv).tenantOidcAllowPrivate, true);
});

/* --------------------------------------------------- guarded fetch -- */

test("guarded fetch: classifies addresses", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
    "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "::ffff:127.0.0.1", "::ffff:8.8.8.8", "::7f00:1", "64:ff9b::a00:1", "2001:db8::1", "not-an-ip"]) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2a00:1450:4001:80b::200e"]) {
    assert.equal(isPublicAddress(ip), true, ip);
  }
});

test("guarded fetch: refuses http and internal addresses, by name or number", async () => {
  const guarded = createGuardedFetch();
  for (const url of [
    "http://example.com/", "https://127.0.0.1/", "https://[::1]/", "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.1/", "https://[::ffff:7f00:1]/", "https://localhost/", "https://user:pw@example.com/",
  ]) {
    await assert.rejects(guarded(url), GuardedFetchError, url);
  }
});

let server: http.Server;
let base: string;
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/redirect") return void res.writeHead(302, { location: "http://169.254.169.254/" }).end();
    if (req.url === "/big") { res.writeHead(200); res.write(Buffer.alloc(600_000)); res.end(Buffer.alloc(600_000)); return; }
    if (req.url === "/slow") return void setTimeout(() => res.end("late"), 1000);
    if (req.url === "/999") return void res.writeHead(999).end("odd");
    if (req.url === "/205") return void res.writeHead(205).end();
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ method: req.method, body, type: req.headers["content-type"] })));
  }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((r) => server.close(() => r())));

test("guarded fetch: doesn't follow redirects, caps size and time, sends form bodies", async () => {
  // allowPrivate only so these tests can use a local server.
  const guarded = createGuardedFetch({ allowPrivate: true, timeoutMs: 200 });
  const redirect = await guarded(`${base}/redirect`);
  assert.equal(redirect.status, 302);
  assert.equal(redirect.headers.get("location"), "http://169.254.169.254/");
  await assert.rejects(guarded(`${base}/big`), /larger than/);
  await assert.rejects(guarded(`${base}/slow`), /didn't answer/);
  // Statuses a Response can't have are errors, never a crash.
  assert.equal((await guarded(`${base}/999`)).status, 502);
  assert.equal((await guarded(`${base}/205`)).status, 205);
  const posted = await guarded(`${base}/echo`, { method: "POST", body: new URLSearchParams({ a: "1", b: "x y" }) });
  assert.deepEqual(await posted.json(), { method: "POST", body: "a=1&b=x+y", type: "application/x-www-form-urlencoded;charset=UTF-8" });
});

/* ------------------------------------------------ settings and rules -- */

test("tenant OIDC settings: presets, validation and claim matching", () => {
  const google = parseSettingsForm({ preset: "google", client_id: "abc.apps.googleusercontent.com", client_secret: "x", hosted_domain: "Acme.TEST", domains: "@acme.test, acme.test" }, false);
  assert.ok(google.ok);
  assert.equal(google.settings.issuer, "https://accounts.google.com");
  assert.equal(google.settings.hostedDomain, "acme.test");
  assert.deepEqual(google.settings.domains, ["acme.test"]);
  assert.equal(google.settings.label, "Google");

  const entra = parseSettingsForm({ preset: "entra", entra_tenant: "3F2504E0-4F89-11D3-9A0C-0305E82C3301", client_id: "id" }, false);
  assert.ok(entra.ok);
  assert.equal(entra.settings.issuer, "https://login.microsoftonline.com/3f2504e0-4f89-11d3-9a0c-0305e82c3301/v2.0");
  assert.equal(entra.secret, null);
  const common = parseSettingsForm({ preset: "entra", entra_tenant: "common", client_id: "id" }, false);
  assert.ok(!common.ok);

  const http = parseSettingsForm({ preset: "keycloak", issuer: "http://kc.internal/realms/x", client_id: "id" }, false);
  assert.ok(!http.ok && http.errors.some((e) => /https/.test(e)));
  assert.ok(parseSettingsForm({ preset: "keycloak", issuer: "http://kc.internal/realms/x", client_id: "id" }, true).ok);
  const query = parseSettingsForm({ preset: "generic", issuer: "https://idp.example.com/?x=1", client_id: "id" }, false);
  assert.ok(!query.ok);
  const badClaim = parseSettingsForm({ preset: "google", client_id: "id", claim_path: "a b", claim_value: "" }, false);
  assert.ok(!badClaim.ok && badClaim.errors.length === 2);
  assert.ok(!parseSettingsForm({ preset: "google", client_id: "id", claim_required: "on" }, false).ok);
  assert.ok(!parseSettingsForm({ preset: "google", client_id: "id", domains: "not a domain" }, false).ok);

  const sources = [{ groups: ["a", "changelog"], "https://x.test/roles": "admin", resource_access: { app: { roles: ["r1"] } } }];
  assert.equal(claimMatches(sources, { path: "groups", value: "changelog" }), true);
  assert.equal(claimMatches(sources, { path: "groups", value: "other" }), false);
  assert.equal(claimMatches(sources, { path: "https://x.test/roles", value: "admin" }), true);
  assert.equal(claimMatches(sources, { path: "resource_access.app.roles", value: "r1" }), true);
  assert.equal(claimMatches(sources, { path: "missing", value: "x" }), undefined);
  // Never walks into the prototype chain.
  assert.equal(claimMatches(sources, { path: "groups.constructor.name", value: "Array" }), undefined);
  assert.equal(claimMatches(sources, { path: "__proto__", value: "[object Object]" }), undefined);
});
