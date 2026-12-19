import { z } from "zod";
import { LabelsSchema, type Labels } from "./style.js";

/**
 * Languages. A project's updates are written in its language; it can add
 * other languages, each with a translation per update and its own widget
 * texts. The widget asks for the languages its page and user prefer, and gets
 * the best one the project has.
 */

/** The most extra languages a project can have. */
export const MAX_LANGUAGES = 20;

type LabelSet = Omit<Labels, never>;
const set = (v: string[]): LabelSet => {
  const keys = Object.keys(LabelsSchema.shape) as (keyof Labels)[];
  return Object.fromEntries(keys.map((k, i) => [k, v[i]!])) as LabelSet;
};

/**
 * The widget's default texts, per language, in LabelsSchema's key order:
 * title, markAllRead, readMore, showLess, empty, newBadge, launcher, dismiss,
 * view, previous, next, allUpdates, cat_new, cat_improvement, cat_fix,
 * cat_announcement, learnMore, pinned.
 */
export const BUILTIN_LABELS: Record<string, LabelSet> = {
  en: LabelsSchema.parse({}),
  es: set(["Novedades", "Marcar todo como leído", "Leer más", "Mostrar menos", "Aún no hay novedades.", "Nuevo", "Novedades", "Descartar", "Ver", "Anterior", "Siguiente", "Todas las novedades", "Nuevo", "Mejorado", "Corregido", "Anuncio", "Más información", "Fijado"]),
  ca: set(["Novetats", "Marca-ho tot com a llegit", "Llegeix-ne més", "Mostra'n menys", "Encara no hi ha novetats.", "Nou", "Novetats", "Descarta", "Mostra", "Anterior", "Següent", "Totes les novetats", "Nou", "Millorat", "Corregit", "Anunci", "Més informació", "Fixat"]),
  fr: set(["Nouveautés", "Tout marquer comme lu", "Lire la suite", "Afficher moins", "Aucune nouveauté pour le moment.", "Nouveau", "Nouveautés", "Ignorer", "Voir", "Précédent", "Suivant", "Toutes les nouveautés", "Nouveau", "Amélioré", "Corrigé", "Annonce", "En savoir plus", "Épinglé"]),
  de: set(["Neuigkeiten", "Alle als gelesen markieren", "Weiterlesen", "Weniger anzeigen", "Noch keine Neuigkeiten.", "Neu", "Neuigkeiten", "Schließen", "Ansehen", "Zurück", "Weiter", "Alle Neuigkeiten", "Neu", "Verbessert", "Behoben", "Ankündigung", "Mehr erfahren", "Angeheftet"]),
  it: set(["Novità", "Segna tutto come letto", "Leggi di più", "Mostra meno", "Ancora nessuna novità.", "Nuovo", "Novità", "Ignora", "Visualizza", "Precedente", "Successivo", "Tutte le novità", "Nuovo", "Migliorato", "Corretto", "Annuncio", "Scopri di più", "In evidenza"]),
  pt: set(["Novidades", "Marcar tudo como lido", "Ler mais", "Mostrar menos", "Ainda não há novidades.", "Novo", "Novidades", "Dispensar", "Ver", "Anterior", "Próximo", "Todas as novidades", "Novo", "Melhorado", "Corrigido", "Anúncio", "Saiba mais", "Fixado"]),
  nl: set(["Wat is er nieuw", "Alles als gelezen markeren", "Lees meer", "Minder tonen", "Nog geen updates.", "Nieuw", "Wat is er nieuw", "Sluiten", "Bekijken", "Vorige", "Volgende", "Alle updates", "Nieuw", "Verbeterd", "Opgelost", "Aankondiging", "Meer informatie", "Vastgezet"]),
  pl: set(["Nowości", "Oznacz wszystkie jako przeczytane", "Czytaj więcej", "Pokaż mniej", "Brak nowości.", "Nowe", "Nowości", "Odrzuć", "Zobacz", "Poprzednie", "Następne", "Wszystkie nowości", "Nowe", "Ulepszone", "Naprawione", "Ogłoszenie", "Dowiedz się więcej", "Przypięte"]),
  sv: set(["Nyheter", "Markera alla som lästa", "Läs mer", "Visa mindre", "Inga nyheter än.", "Ny", "Nyheter", "Stäng", "Visa", "Föregående", "Nästa", "Alla nyheter", "Nytt", "Förbättrat", "Åtgärdat", "Meddelande", "Mer information", "Fäst"]),
  da: set(["Nyheder", "Markér alle som læst", "Læs mere", "Vis mindre", "Ingen nyheder endnu.", "Ny", "Nyheder", "Luk", "Vis", "Forrige", "Næste", "Alle nyheder", "Nyt", "Forbedret", "Rettet", "Meddelelse", "Mere information", "Fastgjort"]),
  nb: set(["Nyheter", "Merk alle som lest", "Les mer", "Vis mindre", "Ingen nyheter ennå.", "Ny", "Nyheter", "Lukk", "Vis", "Forrige", "Neste", "Alle nyheter", "Nytt", "Forbedret", "Rettet", "Kunngjøring", "Mer informasjon", "Festet"]),
  fi: set(["Uutta", "Merkitse kaikki luetuiksi", "Lue lisää", "Näytä vähemmän", "Ei vielä uutisia.", "Uusi", "Uutta", "Sulje", "Näytä", "Edellinen", "Seuraava", "Kaikki uutiset", "Uusi", "Parannettu", "Korjattu", "Tiedote", "Lisätietoja", "Kiinnitetty"]),
  cs: set(["Novinky", "Označit vše jako přečtené", "Číst dál", "Zobrazit méně", "Zatím žádné novinky.", "Nové", "Novinky", "Zavřít", "Zobrazit", "Předchozí", "Další", "Všechny novinky", "Nové", "Vylepšeno", "Opraveno", "Oznámení", "Zjistit více", "Připnuto"]),
  ja: set(["新着情報", "すべて既読にする", "続きを読む", "表示を減らす", "まだお知らせはありません。", "新着", "新着情報", "閉じる", "表示", "前へ", "次へ", "すべてのお知らせ", "新機能", "改善", "修正", "お知らせ", "詳細を見る", "固定"]),
};

/**
 * A language tag in canonical form ("pt-br" → "pt-BR"), or null. Only a
 * language, optionally with a script and a region: no extensions or variants.
 */
export function normalizeLocale(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const s = input.trim().replace(/_/g, "-");
  if (!/^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-([A-Za-z]{2}|\d{3}))?$/.test(s)) return null;
  try {
    const [c] = Intl.getCanonicalLocales(s);
    return c ?? null;
  } catch {
    return null;
  }
}

const base = (tag: string) => tag.split("-")[0]!.toLowerCase();

/**
 * The first of `requested` (in order of preference) that `available` has:
 * the same tag, or the same language ("pt-BR" asks, "pt" is there; "pt"
 * asks, "pt-BR" is there). Null if none is.
 */
export function pickLocale(requested: readonly string[], available: readonly string[]): string | null {
  for (const raw of requested) {
    const want = normalizeLocale(raw);
    if (!want) continue;
    const exact = available.find((a) => a.toLowerCase() === want.toLowerCase());
    if (exact) return exact;
    const same = available.find((a) => a.toLowerCase() === base(want)) ?? available.find((a) => base(a) === base(want));
    if (same) return same;
  }
  return null;
}

/** The built-in texts for a language ("pt-BR" uses "pt"), or undefined if there are none. */
export function builtinLabels(tag: string): Labels | undefined {
  return BUILTIN_LABELS[tag] ?? BUILTIN_LABELS[base(tag)];
}

/** A project's (or a collection's style project's) languages and texts. */
export interface Localization {
  /** The language its updates are written in. */
  language: string;
  /** Other languages it has translations for. */
  languages: string[];
  /** Its widget texts in its own language. */
  labels: Labels;
  /** Texts changed per other language; the rest are the built-in ones. */
  labelTranslations: Record<string, Partial<Labels>>;
}

/**
 * The widget texts for one of the project's languages: its own language's are
 * the saved ones; another's are the built-in ones (or, for a language with
 * none, the project's own) with the admin's changes.
 */
export function labelsFor(l: Localization, locale: string): Labels {
  if (locale === l.language || !l.languages.includes(locale)) return l.labels;
  return { ...(builtinLabels(locale) ?? l.labels), ...stripEmpty(l.labelTranslations[locale] ?? {}) };
}

const stripEmpty = (o: Partial<Labels>): Partial<Labels> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === "string" && v.trim() !== "")) as Partial<Labels>;

/** Which of a project's languages to use for these preferences: the best match, else its own. */
export function chooseLocale(l: Pick<Localization, "language" | "languages">, requested: readonly string[]): string {
  return pickLocale(requested, [l.language, ...l.languages]) ?? l.language;
}

/** Some widget texts, with no defaults for the rest (LabelsSchema.partial() would fill them in). */
export const LabelTextsSchema = z.object(
  Object.fromEntries(Object.keys(LabelsSchema.shape).map((k) => [k, z.string().trim().max(60).optional()])) as Record<keyof Labels, z.ZodOptional<z.ZodString>>,
);

/** Changed texts per language, as stored: only known keys, trimmed, none empty. */
export const LabelOverridesSchema = z.record(z.string(), z.record(z.string(), z.unknown())).transform((all, ctx) => {
  const out: Record<string, Partial<Labels>> = {};
  for (const [tag, values] of Object.entries(all)) {
    const locale = normalizeLocale(tag);
    if (!locale) { ctx.addIssue({ code: "custom", message: `"${tag}" isn't a language tag` }); continue; }
    const partial = LabelTextsSchema.safeParse(values);
    if (!partial.success) {
      for (const i of partial.error.issues) ctx.addIssue({ code: "custom", message: `${locale}.${i.path.join(".")}: ${i.message}` });
      continue;
    }
    const kept = stripEmpty(partial.data as Partial<Labels>);
    if (Object.keys(kept).length) out[locale] = kept;
  }
  return out;
});

/**
 * Checks a project's language and its other languages: valid tags, no
 * repeats, not its own language among the others, at most MAX_LANGUAGES.
 */
export function parseLanguages(language: unknown, languages: unknown[]): { language: string; languages: string[]; errors: string[] } {
  const errors: string[] = [];
  const own = normalizeLocale(language);
  if (!own) errors.push(`"${String(language ?? "")}" isn't a language tag, such as en, es or pt-BR.`);
  const out: string[] = [];
  for (const raw of languages) {
    const s = String(raw ?? "").trim();
    if (!s) continue;
    const tag = normalizeLocale(s);
    if (!tag) { errors.push(`"${s}" isn't a language tag, such as en, es or pt-BR.`); continue; }
    if (tag === own || out.includes(tag)) continue;
    out.push(tag);
  }
  if (out.length > MAX_LANGUAGES) errors.push(`A project can have at most ${MAX_LANGUAGES} other languages.`);
  return { language: own ?? "en", languages: out, errors };
}

/** "Spanish (es)": a language's name in English, for the dashboard. */
export function languageName(tag: string): string {
  try {
    const name = new Intl.DisplayNames(["en"], { type: "language" }).of(tag);
    return name && name !== tag ? `${name} (${tag})` : tag;
  } catch {
    return tag;
  }
}

/** "español": a language's name in itself, for public pages. */
export function nativeLanguageName(tag: string): string {
  try {
    return new Intl.DisplayNames([tag], { type: "language" }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}

/**
 * When a project's own language changes, texts still at the old language's
 * built-in values move to the new language's: an admin who never changed
 * "What's new" gets "Novedades" on switching to Spanish.
 */
export function relabel(labels: Labels, from: string, to: string): Labels {
  const old = builtinLabels(from);
  const next = builtinLabels(to);
  if (!old || !next || from === to) return labels;
  return Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, v === old[k as keyof Labels] ? next[k as keyof Labels] : v])) as Labels;
}
