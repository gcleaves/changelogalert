import net from "node:net";
import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { loadConfig } from "../src/config.js";
import { createOutbox, createSmtpMailer } from "../src/email/mailer.js";
import { linkEmail } from "../src/email/messages.js";
import { hashPassword } from "../src/security/passwords.js";
import { ipBucket } from "../src/security/rateLimit.js";
import { csrfFrom, fakeMailer, formCsrfFrom, linkIn, loggedIn, ORIGIN, testApp } from "./helpers.js";

const env = (e: Record<string, string>) => e as NodeJS.ProcessEnv;
const settle = () => new Promise((r) => setTimeout(r, 20));

test("config: SMTP settings", () => {
  assert.equal(loadConfig(env({})).smtp, null);
  const c = loadConfig(env({ SMTP_HOST: "smtp.example.com", SMTP_FROM: "Changelog Alert <cl@example.com>" })).smtp!;
  assert.deepEqual([c.port, c.tls, c.user], [587, "starttls", ""]);
  assert.deepEqual([loadConfig(env({ SMTP_HOST: "h", SMTP_PORT: "465", SMTP_FROM: "a@b.c" })).smtp!.tls, loadConfig(env({ SMTP_HOST: "h", SMTP_TLS: "tls", SMTP_FROM: "a@b.c" })).smtp!.port], ["tls", 465]);
  assert.throws(() => loadConfig(env({ SMTP_HOST: "h", SMTP_FROM: "a@b.c", SMTP_TLS: "maybe" })), /SMTP_TLS/);
  assert.throws(() => loadConfig(env({ SMTP_HOST: "h", SMTP_FROM: "a@b.c", SMTP_USER: "u" })), /SMTP_PASSWORD/);
  assert.throws(() => loadConfig(env({ SMTP_HOST: "h" })), /SMTP_FROM/);
  assert.throws(() => loadConfig(env({ SMTP_HOST: "h", SMTP_FROM: "x@y.z\r\nBcc: evil@x.test" })), /SMTP_FROM/);
  assert.throws(() => loadConfig(env({ SMTP_HOST: "h", SMTP_FROM: "a@b.c", SMTP_PORT: "99999" })), /SMTP_PORT/);
  // No password in plain text, except to a relay on this machine.
  assert.throws(() => loadConfig(env({ SMTP_HOST: "relay", SMTP_TLS: "none", SMTP_USER: "u", SMTP_PASSWORD: "p", SMTP_FROM: "a@b.c" })), /unencrypted/);
  assert.equal(loadConfig(env({ SMTP_HOST: "127.0.0.1", SMTP_TLS: "none", SMTP_USER: "u", SMTP_PASSWORD: "p", SMTP_FROM: "a@b.c" })).smtp!.tls, "none");
  assert.equal(loadConfig(env({ SMTP_HOST: "relay", SMTP_TLS: "none", SMTP_FROM: "a@b.c" })).smtp!.tls, "none");
});

test("rate limits group IPv6 addresses by /64", () => {
  assert.equal(ipBucket("203.0.113.9"), "203.0.113.9");
  assert.equal(ipBucket("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
  assert.equal(ipBucket("2001:DB8:1:2:ffff:ffff:ffff:ffff"), "2001:db8:1:2::/64");
  assert.equal(ipBucket("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipBucket("::1"), "0:0:0:0::/64");
});

test("forgot password never breaks a link someone else gave them, and has its own email budget", async () => {
  const mail = fakeMailer();
  const t = testApp({}, { mailer: mail });
  const alice = t.repos.admins.create("alice@example.com", await hashPassword("alice's old password"));
  const given = t.repos.links.create(alice, "reset", null); // e.g. from break-glass, sent out of band
  const agent = request.agent(t.app);
  const form = await agent.get("/org/login/forgot");
  await agent.post("/org/login/forgot").type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(form.text), email: "alice@example.com" });
  await settle();
  assert.equal(mail.sent.length, 1);
  assert.ok(t.repos.links.resolve(given), "the link given out of band still works");
  const own = linkIn(mail.sent[0]!.text)!.split("/").pop()!;
  assert.ok(t.repos.links.resolve(own));
  // Using either uses up both.
  const page = await agent.get(`/org/welcome/${given}`);
  assert.equal((await agent.post(`/org/welcome/${given}`).type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(page.text), password: "alice's new password" })).status, 303);
  assert.equal(t.repos.links.resolve(own), undefined);

  // Forgot-password sends can't use up the budget admins and the operator need.
  const outbox = createOutbox(fakeMailer(), 30, 10);
  const m = { to: "a@example.com", subject: "s", text: "t" };
  for (let i = 0; i < 10; i++) assert.equal((await outbox.send(1, m, "self")).ok, true);
  assert.equal(outbox.available(1, "self"), false);
  assert.equal((await outbox.send(1, m, "self")).ok, false);
  assert.equal(outbox.available(1), true);
  assert.equal((await outbox.send(1, m)).ok, true);
});

test("email off: links are shown, and there's no forgot-password", async () => {
  const t = testApp();
  const { agent, csrf } = await loggedIn(t);
  const res = await agent.post("/org/admins").type("form").set("Origin", ORIGIN).send({ _csrf: csrf, email: "new@example.com", send_email: "1" });
  assert.equal(res.status, 201);
  assert.ok(linkIn(res.text));
  assert.doesNotMatch(res.text, /name="send_email"/);
  assert.doesNotMatch((await request(t.app).get("/org/login")).text, /Forgot your password/);
  assert.equal((await request(t.app).get("/org/login/forgot")).status, 404);
});

test("invites and reset links by email, or shown when asked or when sending fails", async () => {
  const mail = fakeMailer();
  const t = testApp({}, { mailer: mail });
  const { agent, csrf } = await loggedIn(t, "admin@example.com");
  const page = await agent.get("/org/admins");
  assert.match(page.text, /name="send_email" value="1" checked/);

  // Emailed: the link is in the email, not on the page, and it works.
  const res = await agent.post("/org/admins").type("form").set("Origin", ORIGIN).send({ _csrf: csrf, email: "new@example.com", send_email: "1" });
  assert.equal(res.status, 201);
  assert.match(res.text, /Invite link emailed to new@example.com/);
  assert.equal(linkIn(res.text), undefined);
  assert.equal(mail.sent.length, 1);
  const invite = mail.sent[0]!;
  assert.equal(invite.to, "new@example.com");
  assert.match(invite.subject, /invited to Org/i);
  assert.match(invite.text, /admin@example\.com invited you/);
  const url = linkIn(invite.text)!;
  assert.ok(url.startsWith(`${ORIGIN}/org/welcome/`));
  assert.equal((await request(t.app).get(new URL(url).pathname)).status, 200);
  const invited = t.repos.admins.byEmail("new@example.com")!;
  assert.ok(t.repos.audit.list(10).some((e) => e.action === "user.invited" && e.detail.emailed === true));

  // Not ticked: shown, nothing sent.
  const shown = await agent.post("/org/admins").type("form").set("Origin", ORIGIN).send({ _csrf: csrfFrom(res.text), email: "other@example.com" });
  assert.ok(linkIn(shown.text));
  assert.equal(mail.sent.length, 1);

  // A reset link for an admin with a password, by email.
  const pw = t.repos.admins.create("pw@example.com", await hashPassword("a long password here"));
  const reset = await agent.post(`/org/admins/${pw}/link`).type("form").set("Origin", ORIGIN).send({ _csrf: csrfFrom(shown.text), send_email: "1" });
  assert.match(reset.text, /Password reset link emailed to pw@example.com/);
  assert.match(mail.sent[1]!.text, /admin@example\.com created a password reset link/);
  assert.match(mail.sent[1]!.text, /signs you out everywhere/);

  // Sending fails: the link is shown instead, with why.
  mail.fail = true;
  const failed = await agent.post(`/org/admins/${invited.id}/link`).type("form").set("Origin", ORIGIN).send({ _csrf: csrfFrom(reset.text), send_email: "1" });
  assert.equal(failed.status, 201);
  assert.match(failed.text, /couldn&#39;t be sent \(ECONNECTION\)|couldn't be sent \(ECONNECTION\)/);
  assert.ok(linkIn(failed.text));
});

test("forgot password: same answer for everyone, a link only for enabled admins with a password", async () => {
  const mail = fakeMailer();
  const t = testApp({}, { mailer: mail });
  t.repos.admins.create("alice@example.com", await hashPassword("alice's old password"));
  const bob = t.repos.admins.create("bob@example.com", await hashPassword("bob's old password"));
  t.repos.admins.setDisabled(bob, true);
  t.repos.admins.createInvited("carol@example.com", "");

  const login = await request(t.app).get("/org/login");
  assert.match(login.text, /href="\/org\/login\/forgot"/);
  const agent = request.agent(t.app);
  const ask = async (email: string) => {
    const form = await agent.get("/org/login/forgot");
    const res = await agent.post("/org/login/forgot").type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(form.text), email });
    await settle();
    return res;
  };
  const answers = [];
  for (const email of ["nobody@example.com", "bob@example.com", "carol@example.com", "alice@example.com"]) {
    const res = await ask(email);
    assert.equal(res.status, 200);
    answers.push(res.text.replace(email, "EMAIL").replace(/name="_csrf" value="[^"]+"|content="[^"]+" name="csrf-token"|name="csrf-token" content="[^"]+"/g, ""));
  }
  assert.equal(new Set(answers).size, 1, "the page doesn't tell who's an admin");
  assert.deepEqual(mail.sent.map((m) => m.to), ["alice@example.com"]);
  assert.match(mail.sent[0]!.text, /hopefully you/);

  // The link resets the password, signing in.
  const url = linkIn(mail.sent[0]!.text)!;
  const welcome = await agent.get(new URL(url).pathname);
  const set = await agent.post(new URL(url).pathname).type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(welcome.text), password: "alice's new password" });
  assert.equal(set.status, 303);
  assert.ok(t.repos.audit.list(20).some((e) => e.action === "user.link_created" && e.detail.via === "forgot" && e.detail.emailed === true));

  // Five requests from one address, then a pause.
  assert.equal((await ask("alice@example.com")).status, 200);
  assert.equal((await ask("alice@example.com")).status, 429);
});

test("forgot password: at most three emails an hour per address, and none for tenants off passwords", async () => {
  const mail = fakeMailer();
  const t = testApp({}, { mailer: mail });
  t.repos.admins.create("alice@example.com", await hashPassword("alice's old password"));
  for (let i = 0; i < 4; i++) {
    const agent = request.agent(t.app);
    const form = await agent.get("/org/login/forgot");
    await agent.post("/org/login/forgot").type("form").set("Origin", ORIGIN).send({ _csrf: formCsrfFrom(form.text), email: "alice@example.com" });
  }
  await settle();
  assert.equal(mail.sent.length, 3);

  // A tenant on the server's Keycloak has no passwords (without PASSWORD_LOGIN): no forgot-password.
  const kc = testApp({ OIDC_ISSUER_URL: "https://auth.example.com/realms/x", OIDC_CLIENT_ID: "c", OIDC_CLIENT_SECRET: "s" }, { mailer: fakeMailer() });
  assert.equal((await request(kc.app).get("/org/login/forgot")).status, 404);
});

test("outbox: each tenant may send 30 emails an hour", async () => {
  const mail = fakeMailer();
  const outbox = createOutbox(mail, 30);
  const m = { to: "a@example.com", subject: "s", text: "t" };
  for (let i = 0; i < 30; i++) assert.deepEqual(await outbox.send(1, m), { ok: true });
  const over = await outbox.send(1, m);
  assert.equal(over.ok, false);
  assert.deepEqual(await outbox.send(2, m), { ok: true }, "other tenants aren't affected");
  assert.equal(mail.sent.length, 31);
  assert.equal((await createOutbox(null).send(1, m)).ok, false);
});

/** A minimal SMTP server without TLS or authentication: records the envelope and the data. */
async function smtpSink() {
  const got: { rcpt: string[]; data: string }[] = [];
  const server = net.createServer((sock) => {
    let buf = "";
    let inData = false;
    let cur = { rcpt: [] as string[], data: "" };
    sock.write("220 sink ESMTP\r\n");
    sock.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buf.indexOf("\r\n.\r\n");
          if (end < 0) return;
          cur.data = buf.slice(0, end);
          buf = buf.slice(end + 5);
          inData = false;
          got.push(cur);
          cur = { rcpt: [], data: "" };
          sock.write("250 queued\r\n");
          continue;
        }
        const nl = buf.indexOf("\r\n");
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const cmd = line.slice(0, 4).toUpperCase();
        if (cmd === "EHLO" || cmd === "HELO") sock.write("250-sink\r\n250 8BITMIME\r\n");
        else if (cmd === "MAIL") sock.write("250 ok\r\n");
        else if (cmd === "RCPT") { cur.rcpt.push(line); sock.write("250 ok\r\n"); }
        else if (cmd === "DATA") { inData = true; sock.write("354 go\r\n"); }
        else if (cmd === "QUIT") { sock.end("221 bye\r\n"); return; }
        else sock.write("250 ok\r\n");
      }
    });
    sock.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as net.AddressInfo).port;
  return { got, port, close: () => new Promise((r) => server.close(r)) };
}

test("SMTP: sends plain text to one recipient, keeps headers on one line, and refuses to skip STARTTLS", async () => {
  const sink = await smtpSink();
  try {
    const base = { host: "127.0.0.1", port: sink.port, user: "", password: "", from: "Changelog Alert <cl@example.test>" };
    const plain = createSmtpMailer({ ...base, tls: "none" });
    // A tenant name can't add headers or recipients.
    const msg = linkEmail({ to: "new@example.test", tenant: "Acme\r\nBcc: evil@example.test", purpose: "invite", url: "https://changelog.example.com/acme/welcome/x", sender: "operator" });
    await plain.send(msg);
    assert.equal(sink.got.length, 1);
    const { rcpt, data } = sink.got[0]!;
    assert.deepEqual(rcpt, ["RCPT TO:<new@example.test>"]);
    const [headers, body] = [data.slice(0, data.indexOf("\r\n\r\n")), data.slice(data.indexOf("\r\n\r\n"))];
    assert.doesNotMatch(headers, /^Bcc:/im);
    assert.match(headers, /^Subject: .*Acme Bcc: evil@example\.test.*$/m);
    assert.doesNotMatch(body, /^Bcc:/im);
    assert.match(data, /^Content-Type: text\/plain/m);
    assert.match(data, /The server operator invited you/);

    // starttls is required, never silently skipped.
    await assert.rejects(createSmtpMailer({ ...base, tls: "starttls" }).send(msg));
    assert.equal(sink.got.length, 1);
  } finally {
    await sink.close();
  }
});

/** Tenants for the workspace finder: org and beta use passwords; gamma uses its own provider with a domain rule. */
async function finderTenants() {
  const mail = fakeMailer();
  const t = testApp({}, { mailer: mail });
  const hash = await hashPassword("a long enough password");
  t.repos.admins.create("alice@example.com", hash);
  const beta = t.reposFor(t.tenants.byId(t.tenants.create("beta", "Beta Corp"))!);
  beta.admins.create("Alice@Example.com", hash);
  beta.admins.createInvited("carol@other.test", "Carol"); // a pending invite: its email is the way in
  const gammaId = t.tenants.create("gamma", "Gamma");
  t.db.prepare("UPDATE tenants SET auth_mode = 'oidc', oidc = ? WHERE id = ?").run(JSON.stringify({
    preset: "generic", issuer: "https://idp.example.net", clientId: "cl", label: "SSO", domains: ["example.com"], claim: null, hostedDomain: null,
  }), gammaId);
  const delta = t.reposFor(t.tenants.byId(t.tenants.create("delta", "Delta"))!);
  delta.admins.create("alice@example.com", hash);
  t.tenants.setDisabled(delta.tenant.id, true);
  return { t, mail };
}

const askFinder = (t: ReturnType<typeof testApp>, email: string) =>
  request(t.app).post("/login").type("form").set("Origin", ORIGIN).send({ email });

test("workspace finder email: lists where the address can sign in, the same answer for everyone", async () => {
  const { t, mail } = await finderTenants();
  const form = await request(t.app).get("/login");
  assert.match(form.text, /<form method="post" action="\/login"/);
  assert.match(form.text, /Email me my workspaces/);

  const asked = await askFinder(t, " ALICE@example.com ");
  assert.equal(asked.status, 200);
  assert.match(asked.text, /If alice@example\.com can sign in to any workspaces, we've emailed it a list/);
  await settle();
  assert.equal(mail.sent.length, 1);
  const m = mail.sent[0]!;
  assert.equal(m.to, "alice@example.com");
  assert.equal(m.subject, "Your workspaces on Changelog Alert");
  // Admin in org and beta (any case), joins gamma by domain; never the disabled delta.
  assert.match(m.text, /Beta Corp\nhttp:\/\/localhost:4000\/beta\//);
  assert.match(m.text, /Gamma\nhttp:\/\/localhost:4000\/gamma\/\n\(Anyone with a verified @example\.com address may sign in\.\)/);
  assert.match(m.text, /http:\/\/localhost:4000\/org\//);
  assert.doesNotMatch(m.text, /delta|Delta/);
  assert.match(m.text, /http:\/\/localhost:4000\/login/);

  // An address with no workspace (or only a pending invite) gets no email, and the same page.
  const nobody = await askFinder(t, "nobody@nowhere.test");
  const carol = await askFinder(t, "carol@other.test");
  await settle();
  assert.equal(mail.sent.length, 1);
  assert.equal(nobody.status, 200);
  assert.equal(carol.status, 200);
  const strip = (s: string, e: string) => s.replaceAll(e, "EMAIL");
  assert.equal(strip(nobody.text, "nobody@nowhere.test"), strip(asked.text, "alice@example.com"));
});

test("workspace finder email: conservative limits, and only from our own pages", async () => {
  const { t, mail } = await finderTenants();
  // Only our own form: no Origin, another origin, or another site.
  assert.equal((await request(t.app).post("/login").type("form").send({ email: "alice@example.com" })).status, 403);
  assert.equal((await request(t.app).post("/login").type("form").set("Origin", "https://evil.example").send({ email: "alice@example.com" })).status, 403);
  assert.equal((await request(t.app).post("/login").type("form").set("Origin", ORIGIN).set("Sec-Fetch-Site", "cross-site").send({ email: "alice@example.com" })).status, 403);
  const bad = await askFinder(t, "not an email");
  assert.equal(bad.status, 400);
  assert.match(bad.text, /Enter your email address/);
  assert.match(bad.text, /<details class="by-email" open>/);

  // One email per address an hour, silently: the page says the same.
  assert.equal((await askFinder(t, "alice@example.com")).status, 200);
  assert.equal((await askFinder(t, "alice@example.com")).status, 200);
  await settle();
  assert.equal(mail.sent.length, 1);
  // Three asks per network an hour; then a 429 with Retry-After.
  assert.equal((await askFinder(t, "nobody@nowhere.test")).status, 200);
  const limited = await askFinder(t, "alice@example.com");
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers["retry-after"]) > 0);
  assert.match(limited.text, /Too many requests/);
});

test("workspace finder email: off without email, and a server-wide budget", async () => {
  const t = testApp({}, { mailer: null });
  assert.doesNotMatch((await request(t.app).get("/login")).text, /Email me|method="post"/);
  assert.equal((await request(t.app).post("/login").type("form").set("Origin", ORIGIN).send({ email: "a@example.com" })).status, 404);

  const mail = fakeMailer();
  const outbox = createOutbox(mail, 30, 10, 2);
  for (let i = 0; i < 2; i++) assert.equal((await outbox.send(0, { to: "a@example.com", subject: "s", text: "t" }, "finder")).ok, true);
  assert.equal(outbox.available(0, "finder"), false);
  // Tenants' own budgets are separate.
  assert.equal(outbox.available(0, "self"), true);
  assert.equal(outbox.available(0), true);
});
