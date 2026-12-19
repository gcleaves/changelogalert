/**
 * Dashboard enhancements. Loaded as a same-origin external script (the admin
 * CSP forbids inline script). Everything here is progressive: forms work
 * without it. Server-provided text is only ever set with textContent.
 */
import type { PublicWidget, Variant } from "../widget/src/types";
import { sanitizeToFragment } from "../widget/src/sanitize";

const csrf = document.querySelector<HTMLMetaElement>('meta[name="csrf-token"]')?.content ?? "";
/** The tenant's path prefix ("/acme"): every dashboard URL lives under it. */
const base = document.querySelector<HTMLMetaElement>('meta[name="base-path"]')?.content ?? "";

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as T;
}

function debounce<A extends unknown[]>(fn: (...a: A) => void, ms: number) {
  let t: number | undefined;
  return (...a: A) => { clearTimeout(t); t = window.setTimeout(() => fn(...a), ms); };
}

/** Rebuilds sanitized server HTML in the live DOM without innerHTML (see widget/src/sanitize.ts). */
function setSanitizedHtml(el: HTMLElement, html: string) {
  el.replaceChildren(sanitizeToFragment(html));
}

function localTimes() {
  document.querySelectorAll<HTMLTimeElement>("time[data-local]").forEach((t) => {
    const d = new Date(t.dateTime);
    if (!Number.isNaN(d.getTime())) {
      t.textContent = d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
      t.title = d.toISOString();
    }
  });
}

function swatches() {
  document.querySelectorAll<HTMLElement>("[data-color]").forEach((el) => {
    const c = el.dataset.color ?? "";
    if (/^#[0-9a-f]{6}$/i.test(c)) el.style.background = c;
  });
}

function slugFromName() {
  const slug = document.querySelector<HTMLInputElement>("input[data-slug-from]");
  if (!slug) return;
  const src = slug.form?.querySelector<HTMLInputElement>(`input[name="${slug.dataset.slugFrom}"]`);
  let touched = slug.value !== "";
  slug.addEventListener("input", () => { touched = true; });
  src?.addEventListener("input", () => {
    if (!touched) slug.value = src.value.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 48);
  });
}

function localDatetime() {
  document.querySelectorAll<HTMLInputElement>("input[data-local-datetime]").forEach((local) => {
    const hidden = local.form?.querySelector<HTMLInputElement>(`input[type="hidden"][name="${local.dataset.localDatetime}"]`);
    if (!hidden) return;
    const pad = (n: number) => String(n).padStart(2, "0");
    if (hidden.value) {
      const d = new Date(hidden.value);
      if (!Number.isNaN(d.getTime())) local.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
    local.addEventListener("change", () => {
      const d = local.value ? new Date(local.value) : null;
      hidden.value = d && !Number.isNaN(d.getTime()) ? d.toISOString() : "";
    });
  });
}

/** Write/Preview tabs on each Markdown field (an update's, and one per translation). */
function markdownEditor() {
  document.querySelectorAll<HTMLElement>(".md-editor").forEach((editor) => {
    const src = editor.querySelector<HTMLTextAreaElement>("[data-md-source]");
    const preview = editor.querySelector<HTMLElement>("[data-md-preview]");
    if (!src || !preview) return;
    const tabs = editor.querySelectorAll<HTMLButtonElement>("[data-md-tab]");
    tabs.forEach((btn) => {
      btn.addEventListener("click", async () => {
        const showPreview = btn.dataset.mdTab === "preview";
        tabs.forEach((b) => b.setAttribute("aria-selected", String(b === btn)));
        src.hidden = showPreview;
        preview.hidden = !showPreview;
        if (showPreview) {
          preview.textContent = "Rendering…";
          try {
            const { html } = await postJson<{ html: string }>(`${base}/api/markdown-preview`, { source: src.value });
            if (html.trim()) setSanitizedHtml(preview, html);
            else preview.textContent = "Nothing to preview.";
          } catch {
            preview.textContent = "Preview failed.";
          }
        }
      });
    });
  });
}

/**
 * Settings → Languages: the "Other languages" field becomes chips with the
 * languages' names, and a field to add one (from the list, or a tag typed and
 * Enter or comma). The original field stays in the form, hidden, holding the
 * tags separated by commas: the server reads that either way.
 */
function languagePicker() {
  const wrap = document.querySelector<HTMLElement>("[data-lang-picker]");
  const field = wrap?.querySelector<HTMLInputElement>('input[name="languages"]');
  if (!wrap || !field) return;
  const own = () => document.querySelector<HTMLInputElement>('input[name="language"]')?.value.trim() ?? "";
  const canonical = (s: string): string | null => {
    const t = s.trim().replace(/_/g, "-");
    if (!/^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-([A-Za-z]{2}|\d{3}))?$/.test(t)) return null;
    try { return Intl.getCanonicalLocales(t)[0] ?? null; } catch { return null; }
  };
  let names: Intl.DisplayNames | null = null;
  try { names = new Intl.DisplayNames(["en"], { type: "language" }); } catch { /* old browser: tags only */ }
  const nameOf = (tag: string) => { try { return names?.of(tag) ?? tag; } catch { return tag; } };
  const tags = field.value.split(/[\s,;]+/).map(canonical).filter((t): t is string => !!t);

  const box = document.createElement("div");
  box.className = "lang-chips";
  const list = document.createElement("ul");
  const add = document.createElement("input");
  add.id = field.id;
  field.removeAttribute("id");
  add.setAttribute("list", field.getAttribute("list") ?? "");
  add.autocomplete = "off";
  add.placeholder = "Add a language…";
  add.setAttribute("aria-describedby", "cla-lang-error");
  const error = document.createElement("div");
  error.id = "cla-lang-error";
  error.className = "lang-error";
  error.setAttribute("aria-live", "polite");
  box.append(list, add);
  field.hidden = true;
  field.after(box, error);
  box.addEventListener("click", (e) => { if (e.target === box) add.focus(); });

  const render = () => {
    field.value = tags.join(", ");
    list.replaceChildren(...tags.map((tag, i) => {
      const li = document.createElement("li");
      li.className = "lang-chip";
      li.lang = tag;
      const label = document.createElement("span");
      label.textContent = nameOf(tag);
      const code = document.createElement("code");
      code.textContent = tag;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "×";
      remove.setAttribute("aria-label", `Remove ${nameOf(tag)}`);
      remove.addEventListener("click", () => { tags.splice(i, 1); render(); add.focus(); });
      li.append(label, code, remove);
      return li;
    }));
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };

  /** A tag, or a language's name as the list shows it ("Spanish", "Spanish (es)"). */
  const resolve = (typed: string): string | null => {
    const fromList = [...document.querySelectorAll<HTMLOptionElement>(`#${add.getAttribute("list")} option`)]
      .find((o) => o.textContent?.toLowerCase() === typed.toLowerCase() || nameOf(o.value).toLowerCase() === typed.toLowerCase());
    return canonical(fromList?.value ?? typed);
  };

  /** Adds what's typed, split at commas (typed or pasted); what can't be added stays, with a message. */
  const commit = (): boolean => {
    const parts = add.value.split(/[,;]+/).map((x) => x.trim()).filter(Boolean);
    if (!parts.length) { add.value = ""; return false; }
    const left: string[] = [];
    const problems: string[] = [];
    for (const typed of parts) {
      const tag = resolve(typed);
      if (!tag) { left.push(typed); problems.push(`"${typed}" isn't a language tag, such as es, fr or pt-BR.`); continue; }
      if (tag === canonical(own())) { left.push(typed); problems.push(`${nameOf(tag)} is the language updates are written in.`); continue; }
      if (!tags.includes(tag)) tags.push(tag);
    }
    add.value = left.join(", ");
    error.textContent = problems.join(" ");
    render();
    return true;
  };

  add.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); commit(); }
    else if (e.key === "Backspace" && !add.value && tags.length) { tags.pop(); render(); }
  });
  // Picking from the list fills the field in one go: add it straight away.
  add.addEventListener("input", (e) => {
    if ((e as InputEvent).inputType === "insertReplacementText" || /[,;]/.test(add.value)) commit();
  });
  add.addEventListener("blur", () => { commit(); });
  render();
}

function confirmForms() {
  document.querySelectorAll<HTMLFormElement>("form[data-confirm]").forEach((f) => {
    f.addEventListener("submit", (e) => { if (!confirm(f.dataset.confirm ?? "Are you sure?")) e.preventDefault(); });
  });
}

/**
 * Updates list: tick updates (shift-click for a range), then one action for
 * all of them. Actions stay disabled until something is ticked.
 */
function bulkActions() {
  document.querySelectorAll<HTMLFormElement>("form[data-bulk]").forEach((form) => {
    const items = [...form.querySelectorAll<HTMLInputElement>("[data-bulk-item]")];
    const all = form.querySelector<HTMLInputElement>("[data-bulk-all]");
    const count = form.querySelector<HTMLElement>("[data-bulk-count]");
    const buttons = form.querySelectorAll<HTMLButtonElement>("[data-bulk-action]");
    const hint = count?.textContent ?? "";
    const plural = (n: number) => `${n} ${n === 1 ? "update" : "updates"}`;
    const sync = () => {
      const n = items.filter((i) => i.checked).length;
      if (count) count.textContent = n ? `${plural(n)} selected` : hint;
      buttons.forEach((b) => { b.disabled = n === 0; });
      if (all) { all.checked = n > 0 && n === items.length; all.indeterminate = n > 0 && n < items.length; }
    };
    let last: HTMLInputElement | null = null;
    items.forEach((item) => item.addEventListener("click", (e) => {
      if (e.shiftKey && last && last !== item) {
        const [a, b] = [items.indexOf(last), items.indexOf(item)].sort((x, y) => x - y);
        for (const i of items.slice(a, b + 1)) i.checked = item.checked;
      }
      last = item;
      sync();
    }));
    all?.addEventListener("change", () => { items.forEach((i) => { i.checked = all.checked; }); sync(); });
    form.addEventListener("submit", (e) => {
      const ask = e.submitter?.dataset.bulkConfirm;
      const n = items.filter((i) => i.checked).length;
      if (ask && !confirm(ask.replace("{n}", plural(n)))) e.preventDefault();
    });
    // One "ids" field: the server's form parser takes at most 1,000 fields.
    form.addEventListener("formdata", (e) => {
      const ids = e.formData.getAll("ids");
      e.formData.delete("ids");
      e.formData.set("ids", ids.join(","));
    });
    sync();
  });
}

/**
 * Theme colours that can follow another (New pill → accent, unread ring →
 * background, …): while the box is ticked, the picker shows the other colour.
 * Picking a colour gives the field its own and unticks the box.
 */
function followingColors() {
  for (const picker of document.querySelectorAll<HTMLInputElement>("[data-follow-color]")) {
    const box = document.querySelector<HTMLInputElement>(`[data-follow-box="${picker.dataset.followColor}"]`);
    const from = document.querySelector<HTMLInputElement>(`input[name="${picker.dataset.followFrom}"]`);
    if (!box || !from) continue;
    const follow = () => { if (box.checked) picker.value = from.value; };
    box.addEventListener("change", follow);
    from.addEventListener("input", follow);
    // Runs before the form's own listener, so the preview sees the box unticked.
    picker.addEventListener("input", () => { box.checked = false; });
    follow();
  }
}

/**
 * Import page: reads the chosen export file in the browser, says what it
 * holds, then sends it with the options. The server checks it again in full.
 */
function importForm() {
  const form = document.querySelector<HTMLFormElement>("form[data-import]");
  if (!form) return;
  const input = form.querySelector<HTMLInputElement>("[data-import-file]")!;
  const summary = form.querySelector<HTMLElement>("[data-import-summary]")!;
  const errorsBox = form.querySelector<HTMLElement>("[data-import-errors]")!;
  const submit = form.querySelector<HTMLButtonElement>("[data-import-submit]")!;
  const checked = (name: string) => form.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.checked ?? true;
  let file: unknown = null;
  let count = 0;

  const showErrors = (lines: string[]) => {
    const ul = document.createElement("ul");
    for (const line of lines) { const li = document.createElement("li"); li.textContent = line; ul.appendChild(li); }
    errorsBox.replaceChildren(ul);
    errorsBox.hidden = lines.length === 0;
  };

  input.addEventListener("change", async () => {
    file = null;
    submit.disabled = true;
    summary.textContent = "";
    showErrors([]);
    const f = input.files?.[0];
    if (!f) return;
    if (f.size > 10 * 1024 * 1024) return showErrors(["The file is larger than 10 MB."]);
    try {
      const data = JSON.parse(await f.text()) as { updates?: unknown; project?: { name?: unknown } };
      if (!Array.isArray(data?.updates)) throw new Error("not an export");
      file = data;
      count = data.updates.length;
      const from = typeof data.project?.name === "string" ? ` from "${data.project.name}"` : "";
      summary.textContent = `The file holds ${count} ${count === 1 ? "update" : "updates"}${from}.`;
      submit.disabled = count === 0;
    } catch {
      showErrors(["This isn't a Changelog Alert export file."]);
    }
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!file) return;
    if (!checked("as_drafts") && !confirm(`Import ${count} ${count === 1 ? "update" : "updates"} with their own status? Published ones go live at once and show as new to every user.`)) return;
    submit.disabled = true;
    showErrors([]);
    try {
      const res = await fetch(form.action, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body: JSON.stringify({ file, as_drafts: checked("as_drafts"), skip_duplicates: checked("skip_duplicates") }),
      });
      const out = (await res.json().catch(() => ({}))) as { redirect?: string; errors?: string[]; more?: number };
      if (res.ok && out.redirect) { window.location.href = out.redirect; return; }
      const lines = out.errors ?? [res.status === 413 ? "The file is too large to import." : `Import failed (HTTP ${res.status}).`];
      showErrors(out.more ? [...lines, `…and ${out.more} more.`] : lines);
    } catch {
      showErrors(["Import failed: the server couldn't be reached."]);
    }
    submit.disabled = false;
  });
}

/** Sign-in settings: show only the fields for the chosen provider. */
function presetFields() {
  document.querySelectorAll<HTMLFormElement>("form[data-preset-form]").forEach((form) => {
    const select = form.querySelector<HTMLSelectElement>('select[name="preset"]');
    if (!select) return;
    const sync = () => form.querySelectorAll<HTMLElement>("[data-presets]").forEach((el) => {
      el.hidden = !(el.dataset.presets ?? "").split(" ").includes(select.value);
    });
    select.addEventListener("change", sync);
    sync();
  });
}

function copyButtons() {
  const flash = (btn: HTMLButtonElement) => {
    const label = btn.textContent;
    btn.textContent = "Copied";
    setTimeout(() => { btn.textContent = label; }, 1200);
  };
  document.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const el = document.querySelector(btn.dataset.copy ?? "");
      if (el) { await navigator.clipboard.writeText(el.textContent ?? ""); flash(btn); }
    });
  });
  // Each Reveal / Copy button acts on the secret in its own row.
  document.querySelectorAll<HTMLElement>("[data-secret]").forEach((secret) => {
    const row = secret.parentElement;
    row?.querySelector<HTMLButtonElement>("[data-reveal]")?.addEventListener("click", (e) => {
      const btn = e.currentTarget as HTMLButtonElement;
      const shown = btn.dataset.shown === "1";
      secret.textContent = shown ? "••••••••••••••••••••" : secret.dataset.secret ?? "";
      btn.dataset.shown = shown ? "0" : "1";
      btn.textContent = shown ? "Reveal" : "Hide";
    });
    row?.querySelector<HTMLButtonElement>("[data-copy-secret]")?.addEventListener("click", async (e) => {
      await navigator.clipboard.writeText(secret.dataset.secret ?? "");
      flash(e.currentTarget as HTMLButtonElement);
    });
  });
}

/* ------------------------------------------------- settings live preview -- */

function settingsPreview() {
  const form = document.querySelector<HTMLFormElement>("#settings-form");
  const stage = document.querySelector<HTMLElement>("[data-preview-stage]");
  const target = stage?.querySelector<HTMLElement>("[data-preview-target]");
  const trigger = document.querySelector<HTMLButtonElement>("#cla-preview-trigger");
  const select = document.querySelector<HTMLSelectElement>("[data-preview-variant]");
  const localeSelect = document.querySelector<HTMLSelectElement>("[data-preview-locale]");
  const cssEditor = document.querySelector<HTMLTextAreaElement>("[data-css-editor]");
  const cssErrors = document.querySelector<HTMLElement>("[data-css-errors]");
  if (!form || !stage || !target || !select) return;

  const readGroup = (prefix: string) => {
    const out: Record<string, string | number> = {};
    form.querySelectorAll<HTMLInputElement | HTMLSelectElement>(`[name^="${prefix}."]`).forEach((el) => {
      const key = el.name.slice(prefix.length + 1);
      out[key] = el.type === "number" ? Number(el.value) : el.value;
    });
    return out;
  };

  let widget: PublicWidget | null = null;
  let cssOk = true;

  const mount = () => {
    widget?.destroy();
    target.replaceChildren();
    const variant = select.value as Variant;
    if (trigger) trigger.hidden = variant !== "badge";
    const api = window.ChangelogAlert as unknown as { init?: (o: object) => PublicWidget | null } | undefined;
    if (!api?.init) return;
    widget = api.init({
      project: stage.dataset.projectKey,
      variant,
      target: variant === "inline" ? target : variant === "badge" ? "#cla-preview-trigger" : undefined,
      preview: { feedUrl: `${base}/api/preview/${stage.dataset.projectId}/feed` },
      locale: localeSelect?.value,
      onReady: (w: PublicWidget) => apply(w),
    });
  };

  const apply = (w = widget) => {
    if (!w) return;
    const theme = readGroup("theme");
    for (const box of form.querySelectorAll<HTMLInputElement>("[data-follow-box]")) if (box.checked) theme[box.value] = "";
    w.setTheme(theme as never);
    // The texts of the language previewed: the project's own, or another's (an empty field shows its grey default).
    const other = localeSelect && localeSelect.selectedIndex > 0 ? localeSelect.value : null;
    if (other) {
      const texts: Record<string, string> = {};
      form.querySelectorAll<HTMLInputElement>(`[name^="labelsFor.${CSS.escape(other)}."]`).forEach((el) => {
        texts[el.name.slice(`labelsFor.${other}.`.length)] = el.value || el.placeholder;
      });
      w.setLabels(texts as never);
    } else {
      w.setLabels(readGroup("labels") as never);
    }
    if (cssOk && cssEditor) w.setCustomCss(cssEditor.value);
  };

  const checkCss = debounce(async () => {
    if (!cssEditor || !cssErrors) return;
    try {
      const r = await postJson<{ ok: boolean; errors?: string[] }>(`${base}/api/css-check`, { css: cssEditor.value });
      cssOk = r.ok;
      cssErrors.hidden = r.ok;
      const ul = document.createElement("ul");
      for (const e of r.errors ?? []) { const li = document.createElement("li"); li.textContent = e; ul.appendChild(li); }
      cssErrors.replaceChildren(ul);
      if (r.ok) apply();
    } catch { /* ignore */ }
  }, 300);

  form.addEventListener("input", (e) => {
    if (e.target === cssEditor) checkCss(); else apply();
  });
  form.addEventListener("change", (e) => {
    const t = e.target as HTMLElement;
    if (t instanceof HTMLSelectElement && t.name === "theme.position") mount(); else apply();
  });
  select.addEventListener("change", mount);
  localeSelect?.addEventListener("change", mount);
  if (window.ChangelogAlert) mount(); else window.addEventListener("load", mount, { once: true });
}

function init() {
  localTimes();
  swatches();
  slugFromName();
  localDatetime();
  markdownEditor();
  languagePicker();
  confirmForms();
  bulkActions();
  importForm();
  copyButtons();
  presetFields();
  followingColors();
  settingsPreview();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
