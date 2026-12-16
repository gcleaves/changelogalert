/**
 * Auto-escaping HTML templates. Every interpolated value is escaped unless it
 * is already a SafeHtml produced by `html` itself, so forgetting to escape is
 * not possible. Templates must always quote attribute values.
 */
export class SafeHtml {
  constructor(readonly value: string) {}
  toString(): string { return this.value; }
}

const ESC: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;", "`": "&#96;" };

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"'`]/g, (c) => ESC[c]!);
}

type Value = SafeHtml | string | number | boolean | null | undefined | Value[];

function render(v: Value): string {
  if (v === null || v === undefined || v === false) return "";
  if (v instanceof SafeHtml) return v.value;
  if (Array.isArray(v)) return v.map(render).join("");
  return escapeHtml(String(v));
}

export function html(strings: TemplateStringsArray, ...values: Value[]): SafeHtml {
  let out = strings[0]!;
  values.forEach((v, i) => { out += render(v) + strings[i + 1]!; });
  return new SafeHtml(out);
}

/**
 * Marks a string as trusted HTML. Only for markup this codebase generated
 * (e.g. entry HTML that went through the sanitizer). Never for raw input.
 */
export function trustedHtml(value: string): SafeHtml {
  return new SafeHtml(value);
}
