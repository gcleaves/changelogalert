/**
 * User segmentation: who an update is for.
 *
 * The host app sends attributes about its user (plan, role, locale…) with
 * each widget request. An update with an audience is shown only to users
 * whose attributes match its rules; one without is shown to everyone.
 * Attributes are checked on each request and never stored.
 */

export type AttrValue = string | number | boolean | string[];
export type Attributes = Record<string, AttrValue>;

export const OPS = ["is", "is_not", "one_of", "not_one_of", "contains", "not_contains", "gt", "gte", "lt", "lte", "exists", "missing"] as const;
export type Op = (typeof OPS)[number];

export interface Rule { attr: string; op: Op; value?: string | string[] }
export interface Audience { match: "all" | "any"; rules: Rule[] }

export const AUDIENCE_LIMITS = {
  rules: 10, values: 50, value: 200,
  attributes: 20, attrValue: 200, attrList: 20, attributesJson: 2000,
};

/** Attribute names: a letter or _, then letters, digits, _ . or -. */
export const ATTR_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/;

/** How each operator is written in the editor, longest first so "is not" wins over "is". */
const WRITTEN: [string, Op][] = [
  ["not one of", "not_one_of"], ["one of", "one_of"], ["does not contain", "not_contains"], ["contains", "contains"],
  ["is not", "is_not"], ["is missing", "missing"], ["is", "is"], [">=", "gte"], ["<=", "lte"], [">", "gt"], ["<", "lt"],
  ["exists", "exists"], ["missing", "missing"],
];
const SPELLING: Record<Op, string> = {
  is: "is", is_not: "is not", one_of: "one of", not_one_of: "not one of", contains: "contains", not_contains: "does not contain",
  gt: ">", gte: ">=", lt: "<", lte: "<=", exists: "exists", missing: "missing",
};
const NO_VALUE = new Set<Op>(["exists", "missing"]);
const LIST = new Set<Op>(["one_of", "not_one_of"]);
const ORDER = new Set<Op>(["gt", "gte", "lt", "lte"]);

/* ------------------------------------------------------------ rules -- */

/** Checks one rule, from the editor or an AI assistant; returns a problem or the clean rule. */
function cleanRule(attr: string, op: Op, raw: unknown, where: string): Rule | string {
  if (!ATTR_NAME.test(attr)) return `${where}: “${attr.slice(0, 40)}” isn't a valid attribute name (letters, digits, _ . -; starting with a letter or _).`;
  if (NO_VALUE.has(op)) return { attr, op };
  const scalar = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : typeof v === "boolean" ? String(v) : null);
  if (LIST.has(op)) {
    const list = (Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : [raw]).map(scalar);
    if (list.some((v) => v === null)) return `${where}: values must be text, numbers or true/false.`;
    const values = [...new Set((list as string[]).filter(Boolean))];
    if (values.length === 0) return `${where}: give at least one value.`;
    if (values.length > AUDIENCE_LIMITS.values) return `${where}: at most ${AUDIENCE_LIMITS.values} values.`;
    if (values.some((v) => v.length > AUDIENCE_LIMITS.value)) return `${where}: each value is at most ${AUDIENCE_LIMITS.value} characters.`;
    return { attr, op, value: values };
  }
  const value = scalar(raw);
  if (value === null || value === "") return `${where}: give a value.`;
  if (value.length > AUDIENCE_LIMITS.value) return `${where}: the value is at most ${AUDIENCE_LIMITS.value} characters.`;
  if (ORDER.has(op) && orderKey(value) === null) return `${where}: compare with a number or a date (2026-01-31).`;
  return { attr, op, value };
}

/**
 * The editor's rules: one per line, like `plan is pro`, `role one of admin, owner`,
 * `seats >= 10`, `beta exists`. Empty text means everyone.
 */
export function parseAudienceText(text: string, match: "all" | "any"): { audience: Audience | null; errors: string[] } {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (lines.length === 0) return { audience: null, errors: [] };
  const errors: string[] = [];
  if (lines.length > AUDIENCE_LIMITS.rules) errors.push(`Audience: at most ${AUDIENCE_LIMITS.rules} rules.`);
  const rules: Rule[] = [];
  lines.slice(0, AUDIENCE_LIMITS.rules).forEach((line, i) => {
    const where = `Audience rule ${i + 1}`;
    const m = /^(\S+)\s+(.*)$/.exec(line);
    const rest = m?.[2] ?? "";
    const found = m && WRITTEN.find(([w]) => rest.toLowerCase() === w || rest.toLowerCase().startsWith(`${w} `) || (/^[<>]/.test(w) && rest.startsWith(w)));
    if (!m || !found) return void errors.push(`${where}: write it as “attribute is value”; see the examples below the box.`);
    const [written, op] = found;
    const value = rest.slice(written.length).trim();
    if (NO_VALUE.has(op) && value) return void errors.push(`${where}: “${written}” takes no value.`);
    const r = cleanRule(m[1]!, op, value, where);
    if (typeof r === "string") errors.push(r); else rules.push(r);
  });
  return { audience: errors.length ? null : { match, rules }, errors };
}

/** Back to the editor's text, one rule per line. */
export function audienceText(a: Audience | null): string {
  if (!a) return "";
  return a.rules.map((r) => {
    const v = Array.isArray(r.value) ? r.value.join(", ") : r.value ?? "";
    return `${r.attr} ${SPELLING[r.op]}${NO_VALUE.has(r.op) ? "" : ` ${v}`}`;
  }).join("\n");
}

/** A short description for lists: "plan is pro and role one of admin, owner". */
export function audienceSummary(a: Audience | null): string {
  return a ? audienceText(a).split("\n").join(a.match === "all" ? " and " : " or ") : "Everyone";
}

/** Structured rules from an AI assistant or an import file. */
export function parseAudience(input: unknown): { audience: Audience | null; errors: string[] } {
  if (input === null || input === undefined) return { audience: null, errors: [] };
  const o = input as { match?: unknown; rules?: unknown };
  if (typeof o !== "object" || !Array.isArray(o.rules)) return { audience: null, errors: ["Audience: expected { match, rules: [...] }."] };
  if (o.match !== undefined && o.match !== "all" && o.match !== "any") return { audience: null, errors: ["Audience: match is “all” or “any”."] };
  if (o.rules.length === 0) return { audience: null, errors: [] };
  if (o.rules.length > AUDIENCE_LIMITS.rules) return { audience: null, errors: [`Audience: at most ${AUDIENCE_LIMITS.rules} rules.`] };
  const errors: string[] = [];
  const rules: Rule[] = [];
  o.rules.forEach((raw, i) => {
    const where = `Audience rule ${i + 1}`;
    const r = raw as { attribute?: unknown; attr?: unknown; op?: unknown; value?: unknown };
    const attr = typeof r?.attribute === "string" ? r.attribute : typeof r?.attr === "string" ? r.attr : "";
    if (!(OPS as readonly unknown[]).includes(r?.op)) return void errors.push(`${where}: op is one of ${OPS.join(", ")}.`);
    const c = cleanRule(attr, r.op as Op, r.value, where);
    if (typeof c === "string") errors.push(c); else rules.push(c);
  });
  return { audience: errors.length ? null : { match: o.match === "any" ? "any" : "all", rules }, errors };
}

/** For storage: null when it's for everyone. */
export function audienceJson(a: Audience | null): string | null {
  return a && a.rules.length ? JSON.stringify(a) : null;
}

/** From storage; anything unreadable is treated as matching no one, never as everyone. */
export function readAudience(json: string | null): Audience | null | "invalid" {
  if (json === null) return null;
  try {
    const { audience, errors } = parseAudience(JSON.parse(json));
    return errors.length || !audience ? "invalid" : audience;
  } catch {
    return "invalid";
  }
}

/** The shape AI assistants see and send: `attribute` rather than `attr`. */
export function audienceForApi(a: Audience | null) {
  return a ? { match: a.match, rules: a.rules.map((r) => ({ attribute: r.attr, op: r.op, ...(r.value === undefined ? {} : { value: r.value }) })) } : null;
}

/* ------------------------------------------------------- evaluation -- */

/** Numbers compare as numbers; ISO dates (2026-01-31, optionally with a time) as dates. */
function orderKey(v: string | number): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = v.trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (/^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(s)) {
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

const norm = (v: string | number | boolean) => String(v).trim().toLowerCase();

function equal(attr: string | number | boolean, value: string): boolean {
  if (typeof attr === "number") return orderKey(value) === attr;
  return norm(attr) === norm(value);
}

function matches(rule: Rule, attrs: Attributes): boolean {
  const has = Object.hasOwn(attrs, rule.attr);
  if (rule.op === "exists") return has;
  if (rule.op === "missing") return !has;
  // Every other rule needs the attribute: a user who doesn't send it isn't in the audience.
  if (!has) return false;
  const a = attrs[rule.attr]!;
  const items: (string | number | boolean)[] = Array.isArray(a) ? a : [a];
  const v = rule.value;
  switch (rule.op) {
    case "is": return items.some((x) => equal(x, v as string));
    case "is_not": return !items.some((x) => equal(x, v as string));
    case "one_of": return items.some((x) => (v as string[]).some((y) => equal(x, y)));
    case "not_one_of": return !items.some((x) => (v as string[]).some((y) => equal(x, y)));
    case "contains": return Array.isArray(a) ? items.some((x) => equal(x, v as string)) : norm(a).includes(norm(v as string));
    case "not_contains": return Array.isArray(a) ? !items.some((x) => equal(x, v as string)) : !norm(a).includes(norm(v as string));
    default: {
      if (Array.isArray(a) || typeof a === "boolean") return false;
      const x = orderKey(a);
      const y = orderKey(v as string);
      if (x === null || y === null) return false;
      return rule.op === "gt" ? x > y : rule.op === "gte" ? x >= y : rule.op === "lt" ? x < y : x <= y;
    }
  }
}

/** Whether a user with these attributes is in the audience. Everyone is in no audience. */
export function inAudience(a: Audience | null | "invalid", attrs: Attributes): boolean {
  if (a === null) return true;
  if (a === "invalid") return false;
  return a.match === "all" ? a.rules.every((r) => matches(r, attrs)) : a.rules.some((r) => matches(r, attrs));
}

/* ------------------------------------------------------- attributes -- */

/**
 * Attributes from a widget request: an object, or the JSON text of one (which
 * the host's server can sign). Returns null with a reason when it's not usable.
 */
export function parseAttributes(input: unknown): { ok: true; attributes: Attributes } | { ok: false; error: string } {
  let o: unknown = input;
  if (typeof input === "string") {
    if (input.length > AUDIENCE_LIMITS.attributesJson) return { ok: false, error: "attributes_too_large" };
    try { o = JSON.parse(input); } catch { return { ok: false, error: "invalid_attributes" }; }
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return { ok: false, error: "invalid_attributes" };
  const entries = Object.entries(o as Record<string, unknown>);
  if (entries.length > AUDIENCE_LIMITS.attributes) return { ok: false, error: "too_many_attributes" };
  const out: Attributes = Object.create(null) as Attributes;
  for (const [k, v] of entries) {
    if (!ATTR_NAME.test(k)) return { ok: false, error: "invalid_attributes" };
    if (v === null || v === undefined) continue;
    if (typeof v === "string") {
      if (v.length > AUDIENCE_LIMITS.attrValue) return { ok: false, error: "invalid_attributes" };
      out[k] = v;
    } else if (typeof v === "number") {
      if (!Number.isFinite(v)) return { ok: false, error: "invalid_attributes" };
      out[k] = v;
    } else if (typeof v === "boolean") {
      out[k] = v;
    } else if (Array.isArray(v)) {
      if (v.length > AUDIENCE_LIMITS.attrList || v.some((x) => typeof x !== "string" || x.length > AUDIENCE_LIMITS.attrValue)) {
        return { ok: false, error: "invalid_attributes" };
      }
      out[k] = v as string[];
    } else {
      return { ok: false, error: "invalid_attributes" };
    }
  }
  return { ok: true, attributes: out };
}
