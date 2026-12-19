import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import type { Extensions } from "../src/extensions.js";
import { BUILTIN_LABELS, chooseLocale, labelsFor, normalizeLocale, parseLanguages, pickLocale, relabel } from "../src/content/i18n.js";
import { LabelsSchema } from "../src/content/style.js";
import { renderMarkdown } from "../src/content/markdown.js";
import { exportFile, parseImport } from "../src/content/exchange.js";
import { formCsrfFrom, loggedIn, makeEntry, makeProject, ORIGIN, testApp, type TestApp } from "./helpers.js";

const APP = "https://app.example.com";
const ANON = "anonANONanonANON1234";
const EN = LabelsSchema.parse({});
const ES = BUILTIN_LABELS.es!;

const feed = (t: TestApp, key: string, body: object = {}) =>
  request(t.app).post(`/api/v1/widget/${key}/feed`).set("Origin", APP).send({ anonymousId: ANON, ...body });

/** A project in English with Spanish and Brazilian Portuguese, and one update translated into Spanish. */
function spanish(t: TestApp) {
  const p = makeProject(t);
  t.repos.projects.update(p.id, { ...p, language: "en", languages: ["es", "pt-BR"], labelTranslations: { es: { title: "Lo nuevo" } } });
  const id = t.repos.entries.create(p.id, null, {
    title: "Dark mode", summary: "Easier on the eyes", body_md: "Turn it on in **Settings**.", body_html: renderMarkdown("Turn it on in **Settings**."),
    category: "new", status: "published", published_at: Date.now() - 1000, cta_label: "Try it", cta_url: "/settings",
  });
  t.repos.entries.setTranslations(p.id, id, { es: { title: "Modo oscuro", summary: "", body_md: "Actívalo en **Ajustes**.", body_html: renderMarkdown("Actívalo en **Ajustes**."), cta_label: null } });
  const plain = makeEntry(t, p.id, { title: "Faster search", published_at: Date.now() - 2000 });
  return { p: t.repos.projects.byId(p.id)!, id, plain };
}

/* ------------------------------------------------------------- module -- */

test("languages: tags are checked and written one way; the best available language is picked", () => {
  assert.equal(normalizeLocale("pt-br"), "pt-BR");
  assert.equal(normalizeLocale("pt_BR"), "pt-BR");
  assert.equal(normalizeLocale("zh-hant-tw"), "zh-Hant-TW");
  for (const bad of ["", "e", "english", "en-US-x-private", "en;q=0.8", "<b>", 42]) assert.equal(normalizeLocale(bad), null, String(bad));

  const have = ["en", "es", "pt-BR"];
  assert.equal(pickLocale(["es-MX"], have), "es", "same language, other region");
  assert.equal(pickLocale(["pt"], have), "pt-BR", "the language asked without a region");
  assert.equal(pickLocale(["fr", "es"], have), "es", "the first one available");
  assert.equal(pickLocale(["fr", "nope!"], have), null);
  assert.equal(chooseLocale({ language: "en", languages: ["es"] }, ["fr"]), "en", "none: the project's own");

  const l = { language: "en", languages: ["es", "sw"], labels: { ...EN, title: "Updates" }, labelTranslations: { es: { title: "Lo nuevo", empty: "" } } };
  assert.deepEqual(labelsFor(l, "en"), l.labels);
  assert.deepEqual(labelsFor(l, "es"), { ...ES, title: "Lo nuevo" }, "built in, with the changed ones; an empty one stays built in");
  assert.deepEqual(labelsFor(l, "sw"), l.labels, "no built-in texts: the project's own");
  assert.deepEqual(labelsFor(l, "fr"), l.labels, "not one of its languages");

  assert.deepEqual(relabel({ ...EN, title: "Updates" }, "en", "es"), { ...ES, title: "Updates" }, "texts left at the defaults follow the language");

  const parsed = parseLanguages("EN", ["es", "", "es", "en", "pt-br", "klingon"]);
  assert.deepEqual([parsed.language, parsed.languages], ["en", ["es", "pt-BR"]]);
  assert.match(parsed.errors.join(), /"klingon" isn't a language tag/);
  assert.match(parseLanguages("en", Array.from({ length: 21 }, (_, i) => `a${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`)).errors.join(), /at most 20/);
});

/* ------------------------------------------------------------- widget -- */

test("languages: the feed is in the language asked for, else the user's, the page's or the browser's, else the project's", async () => {
  const t = testApp();
  const { p, id, plain } = spanish(t);

  let res = await feed(t, p.publicKey, { locales: ["fr-FR", "es-ES", "en"] });
  assert.equal(res.status, 200);
  assert.equal(res.body.locale, "es");
  assert.deepEqual(res.body.labels, { ...ES, title: "Lo nuevo" });
  const tr = res.body.entries.find((e: { id: number }) => e.id === id);
  assert.equal(tr.title, "Modo oscuro");
  assert.equal(tr.summary, "Easier on the eyes", "an empty translated summary shows the original's");
  assert.match(tr.body_html, /Ajustes/);
  assert.deepEqual(tr.cta, { label: "", url: "/settings" }, "no translated button text: the language's default");
  assert.equal(res.body.entries.find((e: { id: number }) => e.id === plain).title, "Faster search", "no translation: as written");

  // The app's locale option beats the user's attribute, which beats the page.
  res = await feed(t, p.publicKey, { locale: "en", attributes: { locale: "es" }, locales: ["es"] });
  assert.equal(res.body.locale, "en");
  assert.equal(res.body.entries.find((e: { id: number }) => e.id === id).title, "Dark mode");
  res = await feed(t, p.publicKey, { attributes: { locale: "es" }, locales: ["en"] });
  assert.equal(res.body.locale, "es");
  res = await feed(t, p.publicKey, { locales: ["pt"] });
  assert.equal(res.body.locale, "pt-BR");
  assert.equal(res.body.labels.title, BUILTIN_LABELS.pt!.title);
  assert.equal(res.body.entries.find((e: { id: number }) => e.id === id).title, "Dark mode", "pt-BR has no translation of it");
  res = await feed(t, p.publicKey, { locales: ["de"] });
  assert.deepEqual([res.body.locale, res.body.labels.title], ["en", EN.title]);
  res = await feed(t, p.publicKey);
  assert.equal(res.body.locale, "en", "older widgets send no languages");

  assert.equal((await feed(t, p.publicKey, { locale: "x".repeat(36) })).status, 400);
  assert.equal((await feed(t, p.publicKey, { locales: Array(11).fill("es") })).status, 400);

  // A language taken off the project stops showing; its translations are kept.
  t.repos.projects.update(p.id, { ...p, languages: ["pt-BR"] });
  res = await feed(t, p.publicKey, { locale: "es" });
  assert.equal(res.body.locale, "en");
  assert.equal(res.body.entries.find((e: { id: number }) => e.id === id).title, "Dark mode");
  assert.equal(t.repos.entries.translations(p.id, id).es!.title, "Modo oscuro");
});

test("languages: a collection's labels follow its style project; each update follows its own project's languages", async () => {
  const t = testApp();
  const { p, id } = spanish(t);
  const other = makeProject(t);
  const otherEntry = makeEntry(t, other.id, { title: "API keys" });
  const cid = t.repos.collections.create("All", "all");
  t.repos.collections.update(cid, { name: "All", slug: "all", requireIdentity: false, allowedOrigins: [APP], styleProjectId: p.id, publicPage: false, projectIds: [p.id, other.id] });
  const res = await feed(t, t.repos.collections.byId(cid)!.publicKey, { locale: "es" });
  assert.equal(res.body.locale, "es");
  assert.equal(res.body.labels.title, "Lo nuevo");
  assert.equal(res.body.entries.find((e: { id: number }) => e.id === id).title, "Modo oscuro");
  assert.equal(res.body.entries.find((e: { id: number }) => e.id === otherEntry).title, "API keys");
});

/* ---------------------------------------------------------- dashboard -- */

test("languages: settings save the languages and only the texts changed from the built-in ones; switching language moves default texts", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const p = makeProject(t);
  const page = (await agent.get(`/org/projects/${p.id}/settings`)).text;
  assert.match(page, /id="languages"/);
  const csrf = formCsrfFrom(page);
  const labels = Object.fromEntries(Object.entries(EN).map(([k, v]) => [`labels.${k}`, v]));
  const save = (extra: object) => agent.post(`/org/projects/${p.id}/settings`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: csrf, name: "Acme", slug: p.slug, allowedOrigins: APP, ...labels, ...extra });

  let res = await save({ language: "en", languages: "es, fr, klingon" });
  assert.equal(res.status, 400);
  assert.match(res.text, /klingon/);
  assert.equal((await save({ language: "en", languages: "es, pt-br" })).status, 303);
  let saved = t.repos.projects.byId(p.id)!;
  assert.deepEqual([saved.language, saved.languages], ["en", ["es", "pt-BR"]]);

  // Each language gets its texts, with the built-in ones as placeholders.
  const again = (await agent.get(`/org/projects/${p.id}/settings`)).text;
  assert.match(again, /name="labelsFor\.es\.title" maxlength="60" value="" placeholder="Novedades"/);
  assert.match(again, /data-preview-locale/);
  assert.equal((await save({ language: "en", languages: "es, pt-BR", "labelsFor.es.title": "Lo nuevo", "labelsFor.es.empty": ES.empty, "labelsFor.fr.title": "ignored" })).status, 303);
  saved = t.repos.projects.byId(p.id)!;
  assert.deepEqual(saved.labelTranslations, { es: { title: "Lo nuevo" } }, "the same as built in isn't stored; other languages' fields are ignored");

  // A form without the language fields keeps them.
  assert.equal((await save({})).status, 303);
  saved = t.repos.projects.byId(p.id)!;
  assert.deepEqual([saved.language, saved.languages, saved.labelTranslations], ["en", ["es", "pt-BR"], { es: { title: "Lo nuevo" } }]);

  // Written in Spanish from now on: default texts switch to Spanish, a changed one stays.
  assert.equal((await save({ language: "es", languages: "en", "labels.title": "Updates" })).status, 303);
  saved = t.repos.projects.byId(p.id)!;
  assert.deepEqual([saved.language, saved.languages], ["es", ["en"]]);
  assert.deepEqual(saved.labels, { ...ES, title: "Updates" });
  assert.deepEqual(saved.labelTranslations, {}, "Spanish texts went with Spanish as an other language");
  assert.ok(t.repos.audit.list(50).some((e) => e.action === "project.languages_changed"));
});

test("languages: the update form saves, edits and removes translations; a translation needs a title", async () => {
  const t = testApp();
  const { agent } = await loggedIn(t);
  const p = makeProject(t);
  let form = (await agent.get(`/org/projects/${p.id}/entries/new`)).text;
  assert.match(form, /To translate updates, add languages/);
  t.repos.projects.update(p.id, { ...p, languages: ["es", "fr"] });

  form = (await agent.get(`/org/projects/${p.id}/entries/new`)).text;
  assert.match(form, /name="tr\.es\.title"/);
  assert.match(form, /name="tr\.fr\.body_md"/);
  assert.match(form, /placeholder="Más información"/, "the language's default button text");
  const csrf = formCsrfFrom(form);
  const save = (extra: object, id = "") => agent.post(`/org/projects/${p.id}/entries${id}`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: csrf, title: "Dark mode", summary: "Easier on the eyes", body_md: "On.", category: "new", action: "publish", ...extra });

  let res = await save({ "tr.es.summary": "Más cómodo para la vista" });
  assert.equal(res.status, 400);
  assert.match(res.text, /Spanish \(es\): Title is required/);
  assert.match(res.text, /Más cómodo para la vista/, "what was typed comes back");

  res = await save({ "tr.es.title": "Modo oscuro", "tr.es.body_md": "<script>x</script> **Sí**", "tr.fr.title": "", "tr.fr.summary": "" });
  assert.equal(res.status, 303);
  const id = Number(/entries\/(\d+)/.exec(res.headers.location!)![1]);
  let ts = t.repos.entries.translations(p.id, id);
  assert.deepEqual(Object.keys(ts), ["es"]);
  assert.equal(ts.es!.title, "Modo oscuro");
  assert.doesNotMatch(ts.es!.body_html, /<script/);
  assert.match(ts.es!.body_html, /<strong>Sí<\/strong>/);

  const edit = (await agent.get(`/org/projects/${p.id}/entries/${id}`)).text;
  assert.match(edit, /name="tr\.es\.title" maxlength="140" value="Modo oscuro"/);
  const list = (await agent.get(`/org/projects/${p.id}`)).text;
  assert.match(list, /not in: fr/);

  assert.equal((await save({ "tr.fr.title": "Mode sombre" }, `/${id}`)).status, 303);
  ts = t.repos.entries.translations(p.id, id);
  assert.deepEqual(Object.keys(ts), ["fr"], "emptied: removed");
});

test("languages: a plan can refuse adding languages; ones already added stay", async () => {
  const ext: Extensions = { limit: (_t, what) => (what === "languages" ? "Upgrade to add languages." : undefined) };
  const t = testApp({}, { extensions: ext });
  const { agent, csrf } = await loggedIn(t);
  const p = makeProject(t);
  const save = (languages: string) => agent.post(`/org/projects/${p.id}/settings`).type("form").set("Origin", ORIGIN)
    .send({ _csrf: csrf, name: "Acme", slug: p.slug, allowedOrigins: APP, language: "en", languages });
  const res = await save("es");
  assert.equal(res.status, 400);
  assert.match(res.text, /Upgrade to add languages/);
  t.repos.projects.update(p.id, { ...t.repos.projects.byId(p.id)!, languages: ["es", "fr"] });
  assert.equal((await save("es, fr")).status, 303);
  assert.equal((await save("es")).status, 303, "removing one is fine");
});

/* -------------------------------------------------------- public page -- */

test("languages: the public page and RSS in each language, with links between them", async () => {
  const t = testApp();
  const { p, id } = spanish(t);
  t.repos.projects.update(p.id, { ...p, publicPage: true });
  const base = `/org/changelog/${p.slug}`;

  let res = await request(t.app).get(base);
  assert.match(res.text, /<html lang="en">/);
  assert.match(res.text, /Dark mode/);
  assert.match(res.text, /hreflang="es" href="[^"]+\?lang=es"/);
  assert.match(res.text, /hreflang="x-default"/);
  assert.match(res.text, />español</);

  res = await request(t.app).get(`${base}?lang=es`);
  assert.equal(res.status, 200);
  assert.match(res.text, /<html lang="es">/);
  assert.match(res.text, /<h1>Lo nuevo: Acme<\/h1>/);
  assert.match(res.text, /Modo oscuro/);
  assert.match(res.text, /Faster search/, "untranslated: as written");
  assert.match(res.text, new RegExp(`href="[^"]*${base}/${id}\\?lang=es"`), "links stay in the language");
  assert.match(res.text, /aria-current="true">español</);

  const entry = await request(t.app).get(`${base}/${id}?lang=es`);
  assert.match(entry.text, /<h1>Modo oscuro<\/h1>/);
  assert.match(entry.text, /← Todas las novedades/);

  for (const [q, to] of [["?lang=en", base], ["?lang=ES", `${base}?lang=es`], ["?lang=de", base], ["?lang=pt-br", `${base}?lang=pt-BR`], ["?lang=%3Cx%3E", base]] as const) {
    res = await request(t.app).get(`${base}${q}`);
    assert.equal(res.status, 301, q);
    assert.equal(new URL(res.headers.location!).pathname + new URL(res.headers.location!).search, to, q);
  }
  res = await request(t.app).get(`${base}/${id}?lang=fr`);
  assert.equal(new URL(res.headers.location!).pathname, `${base}/${id}`);

  const rss = await request(t.app).get(`${base}/rss.xml?lang=es`);
  assert.match(rss.text, /<language>es<\/language>/);
  assert.match(rss.text, /<title>Modo oscuro<\/title>/);
  assert.match(rss.text, /\/\d+\?lang=es<\/link>/);
  assert.match((await request(t.app).get(`${base}/rss.xml`)).text, /<language>en<\/language>/);
});

/* --------------------------------------------------------- export/import -- */

test("languages: translations go into an export and come back on import", () => {
  const t = testApp();
  const { p, id } = spanish(t);
  const file = exportFile(p, t.repos.entries.listForAdmin(p.id), Date.now(), (e) => t.repos.entries.translations(p.id, e));
  const exported = file.updates.find((u) => u.title === "Dark mode")!;
  assert.deepEqual(exported.translations, { es: { title: "Modo oscuro", summary: "", body_markdown: "Actívalo en **Ajustes**." } });
  assert.equal(file.updates.find((u) => u.title === "Faster search")!.translations, undefined);

  const { updates, errors } = parseImport(JSON.parse(JSON.stringify(file)));
  assert.deepEqual(errors, []);
  const target = makeProject(t);
  t.repos.entries.importMany(target.id, null, updates.map((u) => ({ ...u, body_html: renderMarkdown(u.body_md) })));
  const back = t.repos.entries.listForAdmin(target.id).find((e) => e.title === "Dark mode")!;
  assert.equal(t.repos.entries.translations(target.id, back.id).es!.title, "Modo oscuro");
  assert.notEqual(back.id, id);

  const bad = parseImport({ ...file, updates: [{ ...exported, translations: { "not a tag": { title: "x" }, fr: { summary: "Sans titre" } } }] });
  assert.match(bad.errors.join("\n"), /"not a tag" isn't a language tag/);
  assert.match(bad.errors.join("\n"), /French \(fr\): Title is required/);
});

/* ----------------------------------------------------------------- MCP -- */

function mcpTool(t: TestApp) {
  const admin = t.repos.admins.byId(t.repos.admins.create("ai@example.com", "unused"))!;
  const { token } = t.repos.apiTokens.create(admin.id, "test", "write", 30);
  let n = 0;
  return async (name: string, args: Record<string, unknown> = {}) => {
    const r = await request(t.app).post("/org/mcp").set("Accept", "application/json, text/event-stream").set("Authorization", `Bearer ${token}`)
      .send({ jsonrpc: "2.0", id: ++n, method: "tools/call", params: { name, arguments: args } });
    assert.equal(r.status, 200, r.text);
    const res = r.body.result as { isError?: boolean; content: { text: string }[] };
    return { isError: !!res.isError, text: res.content[0]!.text, json: res.isError ? undefined : JSON.parse(res.content[0]!.text) };
  };
}

test("languages: AI assistants set a project's languages and write, edit and remove translations", async () => {
  const t = testApp();
  const p = makeProject(t);
  const tool = mcpTool(t);

  let r = await tool("create_change", { project: p.slug, title: "Dark mode", translations: { es: { title: "Modo oscuro" } } });
  assert.ok(r.isError);
  assert.match(r.text, /has no language "es"/);
  assert.equal(t.repos.entries.listForAdmin(p.id).length, 0, "nothing stored");

  r = await tool("update_project", { project: p.slug, languages: ["es", "pt-br"], label_translations: { es: { title: "Lo nuevo" }, fr: { title: "x" } } });
  assert.ok(r.isError);
  assert.match(r.text, /fr isn't one of the project's languages/);
  r = await tool("update_project", { project: p.slug, languages: ["es", "pt-br"], label_translations: { es: { title: "Lo nuevo" } } });
  assert.deepEqual([r.json.language, r.json.languages, r.json.label_translations], ["en", ["es", "pt-BR"], { es: { title: "Lo nuevo" } }]);

  r = await tool("create_change", { project: p.slug, title: "Dark mode", body_markdown: "On.", translations: { es: { title: "Modo oscuro", body_markdown: "Activado." } } });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(r.json.translations, { es: { title: "Modo oscuro", summary: "", body_markdown: "Activado." } });
  assert.deepEqual(r.json.missing_translations, ["pt-BR"]);
  const id = r.json.id as number;

  r = await tool("update_change", { project: p.slug, change_id: id, translations: { es: { summary: "Para la noche" }, "pt-BR": { title: "Modo escuro" } } });
  assert.equal(r.json.translations.es.title, "Modo oscuro", "fields left out are kept");
  assert.equal(r.json.translations.es.summary, "Para la noche");
  assert.equal(r.json.missing_translations, undefined);
  r = await tool("update_change", { project: p.slug, change_id: id, translations: { es: { title: "" } } });
  assert.ok(r.isError);
  assert.match(r.text, /Spanish \(es\): Title is required/);
  r = await tool("update_change", { project: p.slug, change_id: id, translations: { "pt-BR": null } });
  assert.deepEqual(Object.keys(r.json.translations), ["es"]);

  r = await tool("list_changes", { project: p.slug });
  assert.deepEqual(r.json.changes[0].missing_translations, ["pt-BR"]);

  r = await tool("update_project", { project: p.slug, label_translations: { es: { title: "" } } });
  assert.equal(r.json.label_translations, undefined, "an empty text goes back to the built-in one");
});
