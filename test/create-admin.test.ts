/** The create-admin command, run as an operator runs it, on a database file. */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { shouldRevokeTokens } from "../src/cli/revokeTokens.js";
import { openDatabase } from "../src/db.js";
import { SessionRepo } from "../src/repo/admins.js";
import { ApiTokenRepo } from "../src/repo/apiTokens.js";
import { tenantRepos } from "../src/repo/index.js";
import { TenantRepo } from "../src/repo/tenants.js";
import { hashPassword, verifyPassword } from "../src/security/passwords.js";

const dir = mkdtempSync(path.join(tmpdir(), "create-admin-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const NEW_PASSWORD = "a brand new passphrase";
const HOUR = 3_600_000;
let n = 0;

function setup() {
  const file = path.join(dir, `${++n}.db`);
  const db = openDatabase(file, { defaultTenant: { slug: "org", name: "Org" } });
  const tenants = new TenantRepo(db);
  tenants.create("beta", "Beta");
  const run = (args: string[], password = NEW_PASSWORD) => promisify(execFile)(process.execPath, ["--import", "tsx", "src/cli/create-admin.ts", ...args], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, DATABASE_PATH: file, DEFAULT_TENANT_SLUG: "org", ADMIN_PASSWORD: password },
  });
  const sessions = new SessionRepo(db, HOUR, HOUR);
  const tokens = new ApiTokenRepo(db);
  /** An admin with a session, two API tokens and a reset link. */
  const person = async (slug: string, email: string) => {
    const repos = tenantRepos(db, tenants.bySlug(slug)!);
    const id = repos.admins.create(email, await hashPassword("the old passphrase"));
    const session = sessions.create(repos.tenant.id, id).id;
    const token = tokens.create(id, "CI", "write", 30).token;
    tokens.create(id, "Assistant", "draft", 30);
    const link = repos.links.create(id, "reset", null);
    return {
      id, repos,
      access: () => ({ session: !!sessions.resolve(session, repos.tenant.id), token: !!tokens.resolve(token, repos.tenant.id), tokens: tokens.countFor(id), link: !!repos.links.resolve(link) }),
    };
  };
  return { db, run, person };
}

const ALL = { session: true, token: true, tokens: 2, link: true };
const NONE = { session: false, token: false, tokens: 0, link: false };

test("create-admin: resetting a password ends that admin's sessions, API tokens and links, and nobody else's", async () => {
  const t = setup();
  const ann = await t.person("org", "ann@example.com");
  const bob = await t.person("org", "bob@example.com");
  const annInBeta = await t.person("beta", "ann@example.com");
  ann.repos.admins.setDisabled(ann.id, true);

  const { stdout } = await t.run(["Ann@example.com"]);
  assert.match(stdout, /Password reset for ann@example\.com \(tenant org\)/);
  assert.match(stdout, /signed out everywhere/);
  assert.match(stdout, /2 API tokens revoked/);

  const now = ann.repos.admins.byEmail("ann@example.com")!;
  assert.equal(await verifyPassword(NEW_PASSWORD, now.password_hash!), true);
  assert.equal(now.disabled_at, null);
  assert.deepEqual(ann.access(), NONE);
  assert.deepEqual(bob.access(), ALL);
  assert.deepEqual(annInBeta.access(), ALL);

  const event = ann.repos.audit.list().find((e) => e.action === "user.password_set")!;
  assert.match(JSON.stringify(event), /tokens_revoked/);
  t.db.close();
});

test("create-admin: --keep-tokens keeps API tokens working, and still ends sessions and links", async () => {
  const t = setup();
  const ann = await t.person("org", "ann@example.com");
  const { stdout } = await t.run(["--keep-tokens", "ann@example.com"]);
  assert.match(stdout, /signed out everywhere/);
  assert.match(stdout, /2 API tokens still work: .*CI/);
  assert.deepEqual(ann.access(), { session: false, token: true, tokens: 2, link: false });
  assert.doesNotMatch(JSON.stringify(ann.repos.audit.list()), /tokens_revoked/);
  t.db.close();
});

test("create-admin: asks about API tokens only when there are some and someone can answer", async () => {
  const names = ["CI", "Assist\u001b[2Jant"];
  const answering = (...answers: string[]) => {
    const asked: string[] = [];
    return { asked, ask: async (q: string) => { asked.push(q); return answers.shift()!; } };
  };
  for (const [answer, expected] of [["", true], ["Y", true], ["yes", true], ["n", false], [" No ", false]] as const) {
    assert.equal(await shouldRevokeTokens({ names, keep: false, ask: answering(answer).ask }), expected, `answer "${answer}"`);
  }
  const unclear = answering("what?", "n");
  assert.equal(await shouldRevokeTokens({ names, keep: false, ask: unclear.ask }), false);
  assert.equal(unclear.asked.length, 2);
  assert.match(unclear.asked[0]!, /2 API tokens: CI, Assist/);
  assert.ok(!unclear.asked[0]!.includes("\u001b"));

  const never = async () => { throw new Error("asked"); };
  assert.equal(await shouldRevokeTokens({ names: [], keep: false, ask: never }), false);
  assert.equal(await shouldRevokeTokens({ names, keep: true, ask: never }), false);
  assert.equal(await shouldRevokeTokens({ names, keep: false, ask: null }), true);
});

test("create-admin: a password that's too short changes nothing", async () => {
  const t = setup();
  const ann = await t.person("org", "ann@example.com");
  await assert.rejects(t.run(["ann@example.com"], "short"), /Password too short/);
  assert.deepEqual(ann.access(), ALL);
  t.db.close();
});

test("create-admin: creates an admin who isn't there yet", async () => {
  const t = setup();
  const { stdout } = await t.run(["--tenant", "beta", "new@example.com"]);
  assert.match(stdout, /Admin new@example\.com created in tenant beta/);
  assert.doesNotMatch(stdout, /revoked|signed out/);
  t.db.close();
});
