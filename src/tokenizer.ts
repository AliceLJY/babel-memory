import type { Language } from "./detect";
import { isTinyldLoaded, loadTinyld } from "./detect";
import { getStopwords } from "./stopwords";

// ── Lazy-loaded tokenizer state ──────────────────────────────────────
let jiebaReady = false;
let cutForSearch: ((text: string, hmm?: boolean | null) => string[]) | null =
  null;

let kuromojiTokenizer: { tokenize: (t: string) => { surface_form: string }[] } | null = null;
let kuromojiReady = false;

let wordcutReady = false;
let wordcutModule: { cut: (t: string) => string } | null = null;
let wordcutLoadAttempted = false;

type SnowballStemmer = { stem: (w: string) => string };
const snowballStemmers = new Map<string, SnowballStemmer>();
let snowballFactory: ((lang: string) => SnowballStemmer) | null = null;
let snowballAvailableAlgorithms: string[] | null = null;

// Track one-time warnings so we don't spam the console
const warnedPackages = new Set<string>();
function warnOnce(pkg: string, msg: string) {
  if (!warnedPackages.has(pkg)) {
    warnedPackages.add(pkg);
    console.warn(`[babel-memory] ${msg}`);
  }
}

// ── Snowball language mapping ────────────────────────────────────────
// Maps ISO 639-1 codes to Snowball algorithm names
const SNOWBALL_LANG_MAP: Record<string, string> = {
  ar: "arabic",
  da: "danish",
  de: "german",
  el: "greek", // not available in snowball-stemmers, will fallback
  es: "spanish",
  fi: "finnish",
  fr: "french",
  hu: "hungarian",
  it: "italian",
  nl: "dutch",
  no: "norwegian",
  pl: "polish", // not available in snowball-stemmers, will fallback
  pt: "portuguese",
  ro: "romanian",
  ru: "russian",
  sv: "swedish",
  tr: "turkish",
  cs: "czech",
};

// Language codes are free-form caller input; only own keys count, so
// "toString" / "constructor" / "__proto__" are unknown codes, not
// inherited members that look truthy.
function snowballAlgorithmFor(lang: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(SNOWBALL_LANG_MAP, lang)
    ? SNOWBALL_LANG_MAP[lang]
    : undefined;
}

// ── Unicode character ranges ─────────────────────────────────────────
// Ideograph classes include planes 2–3 (U+20000–U+3FFFF: Extension B and
// later plus the Compatibility Ideographs Supplement — every assigned
// character there is a CJK ideograph, e.g. "𠮷"). Those sit outside the
// BMP, so every class that lists them needs the `u` flag: without it a
// regex sees two surrogate halves and matches neither.
const CJK_CHAR_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u{20000}-\u{3FFFF}]/u;
const JA_CHAR_RE = /[\u3040-\u309F\u30A0-\u30FF]/;
const KO_CHAR_RE = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/;

// \u2500\u2500 Intl.Segmenter middle fallback tier \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
// Built into Node 16+ / Bun / Deno / modern browsers (ICU dictionaries).
// Sits between the optional high-quality tokenizers and the char-split
// last resort: zero-dependency installs still get word-level tokens.
const intlSegmenters = new Map<string, Intl.Segmenter>();

/**
 * Word-segment text using the runtime's built-in ICU dictionaries.
 * Returns null when Intl.Segmenter is unavailable or produces no
 * word-like tokens, so callers can fall through to the next strategy.
 */
export function segmentWithIntl(text: string, locale: string): string | null {
  if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function") {
    return null;
  }
  try {
    let seg = intlSegmenters.get(locale);
    if (!seg) {
      seg = new Intl.Segmenter(locale, { granularity: "word" });
      intlSegmenters.set(locale, seg);
    }
    const out: string[] = [];
    for (const s of seg.segment(text)) {
      // isWordLike alone drops digit runs in some locales (ICU marks
      // "2026" non-word-like under zh) — keep any segment containing
      // a letter or digit; only punctuation/whitespace gets filtered.
      if (s.isWordLike || /[\p{L}\p{N}]/u.test(s.segment)) {
        out.push(s.segment);
      }
    }
    return out.length > 0 ? out.join(" ") : null;
  } catch {
    return null;
  }
}

// Tokens made entirely of CJK ideographs / kana
const CJK_TOKEN_RE = /^[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u{20000}-\u{3FFFF}\u3040-\u309F\u30A0-\u30FF]+$/u;

/**
 * ICU segmentation + bigram expansion for zh/ja.
 * ICU emits whole compounds ("東京タワー"), which breaks BM25 partial
 * matches (query "タワー" ≠ token "東京タワー"). Appending bigrams for
 * CJK tokens of length >= 3 restores recall — the same approach
 * lunr-languages uses, and the multi-granularity philosophy of jieba's
 * cut_for_search. Index side and query side stay symmetric.
 */
export function intlWithBigrams(text: string, locale: string): string | null {
  const segmented = segmentWithIntl(text, locale);
  if (segmented === null) return null;
  const out: string[] = [];
  for (const token of segmented.split(" ")) {
    out.push(token);
    if (!CJK_TOKEN_RE.test(token)) continue;
    // Count and pair code points, not UTF-16 units: "𠮷野家" is three
    // characters, and a bigram must never split a surrogate pair.
    const chars = Array.from(token);
    if (chars.length >= 3) {
      for (let i = 0; i < chars.length - 1; i++) {
        out.push(chars[i] + chars[i + 1]);
      }
    }
  }
  return out.join(" ");
}

// ── Lazy loaders ─────────────────────────────────────────────────────

async function loadJieba(): Promise<boolean> {
  if (jiebaReady) return true;
  try {
    const mod = await import("jieba-wasm");
    cutForSearch = mod.cut_for_search;
    jiebaReady = true;
    return true;
  } catch {
    warnOnce("jieba-wasm", "jieba-wasm not available, Chinese will use character-level fallback");
    return false;
  }
}

async function loadKuromoji(): Promise<boolean> {
  if (kuromojiReady) return true;
  try {
    const mod = await import("@sglkc/kuromoji");
    const kuromoji = mod.default || mod;
    const path = await import("path");
    const dictPath = path.join(
      require.resolve("@sglkc/kuromoji"),
      "..",
      "..",
      "dict"
    );

    return new Promise<boolean>((resolve) => {
      kuromoji.builder({ dicPath: dictPath }).build(
        (err: Error | null, tokenizer: typeof kuromojiTokenizer) => {
          if (err || !tokenizer) {
            warnOnce("@sglkc/kuromoji", `kuromoji build failed: ${err?.message || "unknown error"}`);
            resolve(false);
            return;
          }
          kuromojiTokenizer = tokenizer;
          kuromojiReady = true;
          resolve(true);
        }
      );
    });
  } catch {
    warnOnce("@sglkc/kuromoji", "kuromoji not available, Japanese will use character-level fallback");
    return false;
  }
}

function tryLoadWordcut(): boolean {
  if (wordcutReady) return true;
  if (wordcutLoadAttempted) return false;
  wordcutLoadAttempted = true;
  try {
    // wordcut is CJS-only, use require
    const mod = require("wordcut");
    mod.init();
    wordcutModule = mod;
    wordcutReady = true;
    return true;
  } catch {
    return false;
  }
}

async function loadWordcut(): Promise<boolean> {
  return tryLoadWordcut();
}

async function loadSnowball(): Promise<boolean> {
  if (snowballFactory) return true;
  try {
    const mod = await import("snowball-stemmers");
    snowballFactory = mod.newStemmer;
    snowballAvailableAlgorithms = mod.algorithms();
    return true;
  } catch {
    warnOnce("snowball-stemmers", "snowball-stemmers not available, European languages will use passthrough");
    return false;
  }
}

function getSnowballStemmer(lang: string): SnowballStemmer | null {
  const algoName = snowballAlgorithmFor(lang);
  if (!algoName) return null;

  // Check cache
  const cached = snowballStemmers.get(algoName);
  if (cached) return cached;

  if (!snowballFactory) {
    // Try synchronous load as fallback
    try {
      const mod = require("snowball-stemmers");
      snowballFactory = mod.newStemmer;
      snowballAvailableAlgorithms = mod.algorithms();
    } catch {
      return null;
    }
  }

  // Check if algorithm is available
  if (snowballAvailableAlgorithms && !snowballAvailableAlgorithms.includes(algoName)) {
    return null;
  }

  try {
    const stemmer = snowballFactory!(algoName);
    snowballStemmers.set(algoName, stemmer);
    return stemmer;
  } catch {
    return null;
  }
}

// ── Public API ───────────────────────────────────────────────────────

export interface InitOptions {
  /**
   * Only load tokenizers for these language codes (e.g. ["zh", "de"]).
   * Saves startup time and memory — kuromoji alone costs ~1-2s dictionary
   * build and ~17MB RSS. Omit to load everything that's installed.
   */
  languages?: string[];
}

/**
 * Initialize available tokenizers in parallel.
 * Non-fatal if any fail -- each will fall back gracefully.
 * Safe to call multiple times (idempotent).
 */
export async function initTokenizer(opts?: InitOptions): Promise<void> {
  const langs = opts?.languages ? new Set(opts.languages) : null;
  // tinyld is always loaded when present: it's the lightweight detector
  // upgrade, not a per-language tokenizer.
  const tasks: Promise<boolean>[] = [loadTinyld()];
  if (!langs || langs.has("zh")) tasks.push(loadJieba());
  if (!langs || langs.has("ja")) tasks.push(loadKuromoji());
  if (!langs || langs.has("th")) tasks.push(loadWordcut());
  if (!langs || [...langs].some((l) => snowballAlgorithmFor(l))) {
    tasks.push(loadSnowball());
  }
  await Promise.allSettled(tasks);
}

/**
 * Diagnostic: which optional packs are actually loaded right now.
 * Useful for verifying deployment configuration.
 */
export function getLoadedTokenizers(): string[] {
  const out: string[] = [];
  if (jiebaReady) out.push("jieba");
  if (kuromojiReady) out.push("kuromoji");
  if (wordcutReady) out.push("wordcut");
  if (snowballFactory) out.push("snowball");
  if (isTinyldLoaded()) out.push("tinyld");
  return out;
}

export interface TokenizeOptions {
  /** Strip high-frequency function words (zh/ja/en tables built in). Default false. */
  removeStopwords?: boolean;
}

/**
 * Pre-tokenize text for BM25 FTS indexing.
 *
 * Emoji and pictographic symbols (❤ ★ ✓, with or without U+FE0F) are
 * dropped first, on every route (they are symbols, not words).
 * Input is then NFKC-normalized (fullwidth→ASCII, halfwidth kana→fullwidth),
 * then routed by language:
 * - zh: jieba search-mode segmentation (fallback: ICU+bigrams, then char split)
 * - ja: kuromoji segmentation (fallback: ICU+bigrams, then char split)
 * - ko: character-level split (agglutinative: syllables keep BM25 recall stable)
 * - th: wordcut segmentation (fallback: ICU word segmentation)
 * - Snowball languages: word-level stemming
 * - en / unknown: passthrough; embedded CJK/Hangul/Thai runs get segmented
 *
 * IMPORTANT: apply the same call to both the indexed text AND the query —
 * tokenization only matches when both sides agree.
 */
export function tokenizeForFts(
  text: string,
  language: Language | string,
  opts?: TokenizeOptions
): string {
  if (!text) return "";

  // Emoji go first (see dropEmoji), before NFKC can turn an enclosed
  // ideograph emoji ("🈁", "㊗️") into ordinary letters. Then Unicode
  // normalization: fold fullwidth Latin/digits, halfwidth kana,
  // compatibility forms — the same folding ES/Lucene ICU analyzers do
  // before tokenization.
  text = dropEmoji(text).normalize("NFKC");
  if (!text) return "";

  const result = routeTokenize(text, language);
  if (!opts?.removeStopwords) return result;

  const table = getStopwords(typeof language === "string" ? language : String(language));
  if (!table) return result;
  // Split on any whitespace: the en / unknown route is passthrough, so a
  // newline or tab can still sit between words ("the\ncat") here.
  return result
    .split(/\s+/)
    .filter((t) => t && !table.has(t.toLowerCase()) && !table.has(t))
    .join(" ");
}

// ── Emoji ────────────────────────────────────────────────────────────
// Emoji are symbols, not words, and are dropped on every route before any
// tokenizer sees them, so the answer never depends on which tokenizer the
// language code (or the installed packages) picked. Without this, a
// tokenizer that emits words (Snowball, ICU) dropped them while jieba,
// kuromoji, the Korean syllable split and passthrough kept them.
// Text-style pictographic symbols go with them, with or without a
// variation selector: "❤" and "❤️" are the same symbol and used to come out
// differently depending on the route and on whether U+FE0F was typed.
// One match = an emoji-presentation character, any Extended_Pictographic
// character (text-default ones too: ❤ ☀ © ™ ‼), a pictographic symbol
// (gc=So) from Arrows, Misc Technical, Geometric Shapes, Misc Symbols,
// Dingbats or Misc Symbols and Arrows (★ ♪ ✓ ▶ ↩), a regional-indicator
// flag letter, or a keycap ("1️⃣"), plus the skin-tone modifiers, variation
// selectors (U+FE0E and U+FE0F), tag characters and ZWJ-joined pictographs
// that belong to it. Left alone on purpose: enclosed alphanumerics (Ⓐ ①,
// which NFKC turns into letters and digits), box drawing (├──), letterlike
// symbols (℃ №), math operators and the plain arrows that are gc=Sm (→ ← ⇒ ∑),
// currency, ° and every ASCII character,
// so pure-ASCII text is never touched.
const EMOJI_SEQ =
  "(?:\\p{Emoji_Presentation}|\\p{Extended_Pictographic}|(?=\\p{So})[\\u2190-\\u23FF\\u25A0-\\u27BF\\u2B00-\\u2BFF]|\\p{Regional_Indicator}|[#*0-9]\\uFE0F?\\u20E3)" +
  "(?:\\p{Emoji_Modifier}|[\\uFE0E\\uFE0F]|\\u20E3|[\\u{E0020}-\\u{E007F}]|\\u200D(?:\\p{Emoji_Presentation}|\\p{Extended_Pictographic})[\\uFE0E\\uFE0F]?)*";
const EMOJI_PROBE_RE = new RegExp(EMOJI_SEQ, "u");
// A run of emoji and the spaces/tabs around it collapse to one space, so
// "mag 😀 sehr" becomes "mag sehr" on passthrough routes too.
// The lookbehind lets a match start only at the first character of a
// space/tab run: without it every position inside a long run is retried
// and the replace is quadratic in the run length.
const EMOJI_WITH_SPACES_RE = new RegExp(
  `(?<![ \\t])[ \\t]*(?:${EMOJI_SEQ})(?:[ \\t]*(?:${EMOJI_SEQ}))*[ \\t]*`,
  "gu"
);

function dropEmoji(text: string): string {
  if (!EMOJI_PROBE_RE.test(text)) return text;
  return text.replace(EMOJI_WITH_SPACES_RE, " ").trim();
}

function routeTokenize(text: string, language: Language | string): string {
  // Chinese
  if (language === "zh") {
    return tokenizeChinese(text);
  }

  // Japanese
  if (language === "ja") {
    return tokenizeJapanese(text);
  }

  // Korean: deliberately syllable-level. Korean is agglutinative
  // ("프로젝트는" = 프로젝트 + topic particle), so word-level tokens fail
  // BM25 partial matches; syllable split keeps recall stable.
  if (language === "ko") {
    return tokenizeCjkChars(text, KO_CHAR_RE, CJK_CHAR_RE);
  }

  // Thai
  if (language === "th") {
    return tokenizeThai(text);
  }

  // Snowball-supported languages
  if (snowballAlgorithmFor(language)) {
    return tokenizeSnowball(text, language);
  }

  // English and unknown: if the text embeds CJK/Hangul/Thai runs
  // (CN/EN mixed tech chat is the norm in AI conversations), segment
  // those runs instead of letting them pass through unsegmented.
  if (NONLATIN_RUN_PROBE_RE.test(text)) {
    return tokenizeMixedScript(text);
  }
  return text;
}

// ── Mixed-script routing ─────────────────────────────────────────────
// Latin-heavy text gets classified "en" by ratio thresholds, but AI
// conversation logs constantly embed CJK islands ("I fixed 机器学习模型
// yesterday"). Split the text into same-script runs and give each run
// its proper tokenizer; Latin parts stay as-is.

// One capture group with three alternations: CJK+kana run | Hangul run | Thai run.
// Kana and kanji stay in ONE run so Japanese words aren't torn apart.
const SCRIPT_RUN_SPLIT_RE =
  /([\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u{20000}-\u{3FFFF}\u3040-\u309F\u30A0-\u30FF]+|[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]+|[\u0E00-\u0E7F]+)/gu;
const NONLATIN_RUN_PROBE_RE =
  /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u{20000}-\u{3FFFF}\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\u0E00-\u0E7F]/u;
const RUN_HAS_KANA_RE = /[\u3040-\u309F\u30A0-\u30FF]/;
const RUN_IS_HANGUL_RE = /^[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]+$/;
const RUN_IS_THAI_RE = /^[\u0E00-\u0E7F]+$/;
const SNOWBALL_WORD_RE = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu;

function tokenizeMixedScript(text: string): string {
  const parts = text.split(SCRIPT_RUN_SPLIT_RE);
  const out: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    if (RUN_IS_HANGUL_RE.test(part)) {
      out.push(tokenizeCjkChars(part, KO_CHAR_RE, CJK_CHAR_RE));
    } else if (RUN_IS_THAI_RE.test(part)) {
      out.push(tokenizeThai(part));
    } else if (CJK_CHAR_RE.test(part) || RUN_HAS_KANA_RE.test(part)) {
      // kana present → Japanese strategy; pure ideographs → Chinese
      out.push(
        RUN_HAS_KANA_RE.test(part) ? tokenizeJapanese(part) : tokenizeChinese(part)
      );
    } else {
      const trimmed = part.trim();
      if (trimmed) out.push(trimmed);
    }
  }
  return out.join(" ").replace(/\s+/g, " ").trim();
}

// ── Internal tokenizers ──────────────────────────────────────────────

// A Latin word: Latin letters, combining marks and ASCII digits, with
// word-internal apostrophes ("l'été"). jieba only treats [A-Za-z0-9] as
// word characters, so it cuts every non-ASCII letter out on its own
// ("café" → "caf é", "Müller" → "M ü ller"), while the ICU and char-split
// tiers keep the word whole. Words that contain a non-ASCII letter or mark
// are therefore lifted out before jieba runs; pure-ASCII words still go
// through jieba unchanged (it already keeps "TypeScript", "Vue3" whole).
// Only a non-ASCII letter or mark counts: a curly apostrophe is punctuation,
// so "it’s" goes to jieba exactly like "it's" (same word tokens).
const LATIN_WORD_RE =
  /[\p{Script=Latin}\p{M}0-9]+(?:['’][\p{Script=Latin}\p{M}0-9]+)*/gu;
const NON_ASCII_LETTER_RE = /(?![\x00-\x7F])[\p{L}\p{M}]/u;
const HAS_LATIN_LETTER_RE = /\p{Script=Latin}/u;

// One plane-2/3 ideograph (U+20000–U+3FFFF), captured so split() keeps it.
// jieba and kuromoji have no dictionary entries for these characters and
// handle them inconsistently: jieba glues a run of them into one token
// ("𠀋𠮷𩸽") or to a neighbour, and kuromoji can drop the ideograph after
// one ("𰻞𰻞面" → "𰻞𰻞"). They are cut out before either tokenizer runs and
// each becomes its own token, which is also what the ICU tier does.
const EXT_IDEOGRAPH_SPLIT_RE = /([\u{20000}-\u{3FFFF}])/u;
const EXT_IDEOGRAPH_PROBE_RE = /[\u{20000}-\u{3FFFF}]/u;

// Append without spread: `out.push(...tokens)` passes every token as a call
// argument, and a long document (hundreds of thousands of tokens) overflows
// the engine's argument limit with a RangeError.
function pushAll(out: string[], tokens: string[]): void {
  for (let i = 0; i < tokens.length; i++) out.push(tokens[i]);
}

function aroundExtIdeographs(text: string, cut: (chunk: string) => string[]): string[] {
  if (!EXT_IDEOGRAPH_PROBE_RE.test(text)) return cut(text);
  const out: string[] = [];
  text.split(EXT_IDEOGRAPH_SPLIT_RE).forEach((part, i) => {
    if (!part) return;
    if (i % 2 === 1) out.push(part);
    else pushAll(out, cut(part));
  });
  return out;
}

function tokenizeChinese(text: string): string {
  if (!cutForSearch || !jiebaReady) {
    return intlWithBigrams(text, "zh") ?? tokenizeCjkChars(text, CJK_CHAR_RE);
  }
  const cut = cutForSearch;
  const jieba = (chunk: string) => aroundExtIdeographs(chunk, (c) => cut(c, true));
  const out: string[] = [];
  let last = 0;
  for (const m of text.matchAll(LATIN_WORD_RE)) {
    const word = m[0];
    if (!NON_ASCII_LETTER_RE.test(word) || !HAS_LATIN_LETTER_RE.test(word)) continue;
    const start = m.index ?? 0;
    if (start > last) pushAll(out, jieba(text.slice(last, start)));
    out.push(word);
    last = start + word.length;
  }
  if (last < text.length) pushAll(out, jieba(text.slice(last)));
  return out.join(" ").replace(/\s+/g, " ").trim();
}

function tokenizeJapanese(text: string): string {
  if (!kuromojiTokenizer || !kuromojiReady) {
    // Fallback: ICU word segmentation (+bigrams), then per-character split
    return intlWithBigrams(text, "ja") ?? tokenizeCjkChars(text, JA_CHAR_RE, CJK_CHAR_RE);
  }
  const kuromoji = kuromojiTokenizer;
  return aroundExtIdeographs(text, (chunk) =>
    kuromoji.tokenize(chunk).map((t) => t.surface_form)
  )
    .filter((s) => s.trim().length > 0)
    .join(" ");
}

function tokenizeThai(text: string): string {
  if (!tryLoadWordcut()) {
    // Fallback: ICU word segmentation beats passthrough (Thai has no
    // spaces, so passthrough means one giant token = zero BM25 matches).
    // wordcut remains an explicit quality upgrade, so its absence is expected.
    const segmented = segmentWithIntl(text, "th");
    if (segmented !== null) return segmented;
    warnOnce("wordcut", "wordcut and Intl.Segmenter are unavailable, Thai will use passthrough");
    return text;
  }
  // wordcut returns pipe-separated string. Extension ideographs are cut
  // out first, as for jieba and kuromoji (see aroundExtIdeographs).
  const wordcut = wordcutModule!;
  return aroundExtIdeographs(text, (chunk) => wordcut.cut(chunk).split("|"))
    .map((s: string) => s.trim())
    .filter((s: string) => s.length > 0)
    .join(" ");
}

function tokenizeSnowball(text: string, lang: string): string {
  const stemmer = getSnowballStemmer(lang);
  if (!stemmer) {
    // Fallback: passthrough, but embedded CJK/Hangul/Thai runs still get
    // segmented, exactly as on the en / unknown route.
    return NONLATIN_RUN_PROBE_RE.test(text) ? tokenizeMixedScript(text) : text;
  }
  if (!NONLATIN_RUN_PROBE_RE.test(text)) return stemWords(text, lang, stemmer);
  // A CJK/Hangul/Thai island inside German/French/... text ("das Modell
  // 机器学习 trainiert") has no spaces to split on, so it used to survive as
  // one token and a query for "机器" could never hit it. Split into
  // same-script runs: islands get their own tokenizer, the rest is stemmed.
  // With one capture group, split() puts the captured runs at odd indices.
  const parts = text.split(SCRIPT_RUN_SPLIT_RE);
  const out: string[] = [];
  parts.forEach((part, i) => {
    if (!part) return;
    const tokens = i % 2 === 1 ? tokenizeMixedScript(part) : stemWords(part, lang, stemmer);
    if (tokens) out.push(tokens);
  });
  return out.join(" ");
}

function stemWords(text: string, lang: string, stemmer: SnowballStemmer): string {
  // Snowball expects individual normalized words. Splitting only on
  // whitespace leaves punctuation attached ("word,"), which many
  // algorithms return unchanged. Locale-aware lowercasing also keeps
  // index and query tokens symmetric for uppercase German/Russian text.
  const words = text.match(SNOWBALL_WORD_RE) ?? [];
  return words
    .map((word) => {
      const normalized = word.toLocaleLowerCase(lang);
      try {
        return stemmer.stem(normalized);
      } catch {
        return normalized;
      }
    })
    .filter((w) => w.length > 0)
    .join(" ");
}

function tokenizeCjkChars(text: string, ...charPatterns: RegExp[]): string {
  const result: string[] = [];
  let latinBuffer = "";

  for (const char of text) {
    const isCjk = charPatterns.some((re) => re.test(char));
    if (isCjk) {
      // Always reset the buffer, also when it holds only whitespace: a
      // whitespace-only buffer that is kept grows with every space and gets
      // re-trimmed at every ideograph, which is quadratic on "字 字 字 …".
      const pending = latinBuffer.trim();
      if (pending) result.push(pending);
      latinBuffer = "";
      result.push(char);
    } else {
      latinBuffer += char;
    }
  }
  if (latinBuffer.trim()) result.push(latinBuffer.trim());

  return result.join(" ");
}
