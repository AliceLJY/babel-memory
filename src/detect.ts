export type Language = "zh" | "ja" | "ko" | "th" | "ar" | "hi" | "ru" | "en";

// Unicode ranges for script detection
const HIRAGANA_RE = /[\u3040-\u309F]/g;
// Includes halfwidth katakana (U+FF66–FF9F): tokenizeForFts() NFKC-folds
// them into regular katakana, so detection must count them as kana too.
const KATAKANA_RE = /[\u30A0-\u30FF\uFF66-\uFF9F]/g;
const HANGUL_RE = /[\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F]/g;
// Ideographs: the URO, Extension A, Compatibility Ideographs, and planes 2–3
// (U+20000–U+3FFFF: Extension B and later plus the Compatibility Ideographs
// Supplement — every assigned character there is a CJK ideograph). The `u`
// flag makes a plane-2/3 ideograph one match instead of two surrogate halves
// that match nothing.
const CJK_UNIFIED_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u{20000}-\u{3FFFF}]/gu;
const THAI_RE = /[\u0E00-\u0E7F]/g;
const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF]/g;
const DEVANAGARI_RE = /[\u0900-\u097F]/g;
const CYRILLIC_RE = /[\u0400-\u04FF]/g;
const LATIN_RE = /[A-Za-z\u00C0-\u024F]/g;

interface ScriptCounts {
  total: number;
  ja: number; // hiragana + katakana
  ko: number;
  cjk: number;
  th: number;
  ar: number;
  hi: number;
  ru: number;
  latin: number;
}

// Code points, not UTF-16 code units: a plane-2 ideograph is one character.
function codePointLength(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // Skip the low half of a well-formed surrogate pair.
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) i++;
    }
    n++;
  }
  return n;
}

function countScripts(text: string): ScriptCounts {
  const stripped = text.replace(/[\s\p{P}\p{S}\d]/gu, "");
  return {
    total: codePointLength(stripped),
    ja:
      (text.match(HIRAGANA_RE) || []).length +
      (text.match(KATAKANA_RE) || []).length,
    ko: (text.match(HANGUL_RE) || []).length,
    cjk: (text.match(CJK_UNIFIED_RE) || []).length,
    th: (text.match(THAI_RE) || []).length,
    ar: (text.match(ARABIC_RE) || []).length,
    hi: (text.match(DEVANAGARI_RE) || []).length,
    ru: (text.match(CYRILLIC_RE) || []).length,
    latin: (text.match(LATIN_RE) || []).length,
  };
}

function primaryLanguage(c: ScriptCounts): Language {
  const total = c.total;
  if (total === 0) return "en";
  // Detection order: unique scripts first, most specific to least
  if (c.ja / total > 0.1) return "ja";
  if (c.ko / total > 0.1) return "ko";
  if (c.th / total > 0.1) return "th";
  if (c.ar / total > 0.1) return "ar";
  if (c.hi / total > 0.1) return "hi";
  if (c.ru / total > 0.1) return "ru";
  if (c.cjk / total > 0.15) return "zh";
  return "en";
}

export function detectLanguage(text: string): Language {
  if (!text || text.trim().length === 0) return "en";
  return primaryLanguage(countScripts(text));
}

// ── Optional tinyld upgrade for Latin-script languages ───────────────
// Script-ratio detection cannot tell German from French from English —
// they all share the Latin alphabet and land on "en". When the optional
// tinyld package is installed, detectLanguageExtended() refines those.
let tinyldDetect: ((text: string) => string) | null = null;
let tinyldWarned = false;

/** Diagnostic: whether the optional tinyld detector is loaded. */
export function isTinyldLoaded(): boolean {
  return tinyldDetect !== null;
}

/**
 * Load the optional tinyld language detector. Called by initTokenizer();
 * safe to call directly and idempotent. Returns true when available.
 */
export async function loadTinyld(): Promise<boolean> {
  if (tinyldDetect) return true;
  try {
    const mod = await import("tinyld");
    tinyldDetect = mod.detect;
    return true;
  } catch {
    if (!tinyldWarned) {
      tinyldWarned = true;
      console.warn(
        "[babel-memory] tinyld not available, Latin-script languages (de/fr/es/...) will detect as 'en'"
      );
    }
    return false;
  }
}

// Codes detectLanguage() itself decides from script ratios. Reaching the
// tinyld step means detectLanguage() already measured every one of these
// scripts below its own threshold (kana/Hangul/Thai/Arabic/Devanagari/
// Cyrillic > 0.1, ideographs > 0.15) and answered "en". tinyld, however,
// weighs a single CJK island heavily: "Wir haben gestern das Modell
// 机器学习 trainiert" (ideographs ≈ 11%) comes back as "zh", and the German
// text then goes through jieba instead of the German stemmer. So tinyld may
// only pick among the Latin-script (and other non-counted-script) languages;
// it cannot overturn a script decision the ratio rules already made.
const SCRIPT_DECIDED_CODES = new Set<string>(["zh", "ja", "ko", "th", "ar", "hi", "ru"]);

// Every character class countScripts() counts, except Latin.
const COUNTED_NON_LATIN_RE =
  /[\u3040-\u309F\u30A0-\u30FF\uFF66-\uFF9F\uAC00-\uD7AF\u1100-\u11FF\u3130-\u318F\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u{20000}-\u{3FFFF}\u0E00-\u0E7F\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\u0900-\u097F\u0400-\u04FF]+/gu;

// Latin-looking runs that are not prose: URLs, file paths, e-mail addresses,
// file names / dotted chains ("tokenizer.ts", "docs.python.org"), and code
// identifiers (snake_case, camelCase). They inflate the Latin share without
// saying anything about the sentence's language ("文件在 /Users/x/y.ts 里" is
// Chinese), so the refinement ignores them. Detection-only: tokenization
// still sees the original text.
const ASCII_RUN_RE = /[\x21-\x7E]+/g;
const NON_PROSE_RUN_RE = /:\/\/|[\/\\@_]|[A-Za-z0-9]\.[A-Za-z0-9]|[a-z][A-Z]/;
const HAN_RE = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u{20000}-\u{3FFFF}]/u;
const LETTER_RUN_RE = /\p{L}+/gu;

// Minimum Latin remainder (after dropping non-prose runs and the non-Latin
// islands) before the detector's answer on it is trusted. tinyld is a
// character n-gram model: on 2–3 words or a handful of letters it answers
// almost at random ("React component" → fr, "transformer architecture" →
// fr), which would swap a sensible answer for noise. 4 words / 20 letters is
// roughly one short clause.
const MIN_REMAINDER_WORDS = 4;
const MIN_REMAINDER_LETTERS = 20;

function stripNonProse(text: string): string {
  return text.replace(ASCII_RUN_RE, (run) => (NON_PROSE_RUN_RE.test(run) ? " " : run));
}

function safeDetect(detect: (text: string) => string, text: string): string {
  try {
    return detect(text) || "";
  } catch {
    return "";
  }
}

/**
 * detectLanguageExtended() with the refining detector passed in. Kept
 * separate so the rule can be tested with a stand-in detector instead of
 * depending on what one tinyld version answers for one sentence.
 *
 * Rule (only reached when detectLanguage() says "en"):
 * 1. Ask the detector about the whole text. A code outside
 *    SCRIPT_DECIDED_CODES is returned as-is.
 * 2. A script-decided code is only overridden for Latin-dominant prose:
 *    - with no counted non-Latin character at all → "en";
 *    - with URLs / paths / e-mails / identifiers set aside, if the ratio
 *      rules no longer say "en" (it was a Chinese sentence around a link),
 *      the detector's answer stands;
 *    - if the remaining Latin part (non-Latin runs blanked out) is shorter
 *      than MIN_REMAINDER_WORDS / MIN_REMAINDER_LETTERS: the detector's
 *      answer stands when the text has ideographs, otherwise "en";
 *    - otherwise the detector is asked again about that Latin part; a code
 *      outside SCRIPT_DECIDED_CODES is returned, else "en".
 * 3. Empty answer or a throwing detector → "en".
 */
export function detectLanguageExtendedWith(
  text: string,
  detect: (text: string) => string
): string {
  const base = detectLanguage(text);
  if (base !== "en") return base;
  const first = safeDetect(detect, text);
  if (!first) return "en";
  if (!SCRIPT_DECIDED_CODES.has(first)) return first;
  if (text.replace(COUNTED_NON_LATIN_RE, " ") === text) return "en";
  const prose = stripNonProse(text);
  if (detectLanguage(prose) !== "en") return first;
  const latinOnly = prose.replace(COUNTED_NON_LATIN_RE, " ");
  const words = latinOnly.match(LETTER_RUN_RE) ?? [];
  const letters = words.reduce((n, w) => n + w.length, 0);
  if (words.length < MIN_REMAINDER_WORDS || letters < MIN_REMAINDER_LETTERS) {
    return HAN_RE.test(text) ? first : "en";
  }
  const second = safeDetect(detect, latinOnly);
  return second && !SCRIPT_DECIDED_CODES.has(second) ? second : "en";
}

/**
 * Like detectLanguage, but refines Latin-script text into specific
 * language codes (de, fr, es, ...) when tinyld is installed. Non-Latin
 * scripts are resolved by Unicode analysis and never touch tinyld. For
 * Latin-dominant prose the script analysis classified as "en", tinyld
 * cannot return one of the script-decided codes (zh, ja, ko, th, ar, hi,
 * ru): a German sentence with a short 机器学习 island stays German. A
 * Chinese sentence around a URL or file path, or a few English words plus
 * a few ideographs, keeps tinyld's whole-text answer.
 * Without tinyld this behaves exactly like detectLanguage().
 *
 * Returns ISO 639-1 codes as plain strings — feed them straight into
 * tokenizeForFts(), which understands all Snowball codes.
 */
export function detectLanguageExtended(text: string): string {
  if (!tinyldDetect) return detectLanguage(text);
  return detectLanguageExtendedWith(text, tinyldDetect);
}

export interface LanguageDetail {
  /** Primary language, same value detectLanguage() returns */
  language: Language;
  /** Per-script character ratios (0-1), keys: ja, ko, cjk, th, ar, hi, ru, latin */
  scripts: Record<string, number>;
  /** True when a significant secondary script is present (e.g. CN/EN tech chat) */
  isMixed: boolean;
}

// Scripts that "belong" to a primary language and don't count as foreign.
// Japanese normally contains kanji (cjk); Korean may contain hanja.
const OWN_SCRIPTS: Record<Language, string[]> = {
  ja: ["ja", "cjk"],
  ko: ["ko", "cjk"],
  zh: ["cjk"],
  th: ["th"],
  ar: ["ar"],
  hi: ["hi"],
  ru: ["ru"],
  en: ["latin"],
};

// Spaced scripts (latin, cyrillic-like) only count as "mixed" above this
// ratio — a few English terms inside Chinese text is normal, not a problem.
const MIXED_THRESHOLD_SPACED = 0.15;
// Scripts that NEED segmentation (no word boundaries) count as mixed from a
// much lower ratio: even a 3% Chinese island inside English text is
// unsearchable if it passes through unsegmented. A 0.15 bar here made
// isMixed blind to exactly the texts the mixed routing exists for.
const MIXED_THRESHOLD_SEGMENTED = 0.02;
const SEGMENTED_SCRIPTS = new Set(["cjk", "ja", "ko", "th"]);

/**
 * Like detectLanguage, but also reports per-script ratios and whether the
 * text significantly mixes scripts. Useful for AI conversation logs where
 * CN/EN (or JA/EN) mixing is the norm rather than the exception.
 */
export function detectLanguageDetailed(text: string): LanguageDetail {
  // Empty / whitespace-only input goes through the same path as any other
  // text with no letters ("!!!"): every documented key is present at 0.
  // (It used to return scripts: {}, so d.scripts.cjk was undefined only here.)
  const c = countScripts(text || "");
  const language = primaryLanguage(c);
  const total = c.total || 1;
  const scripts: Record<string, number> = {
    ja: c.ja / total,
    ko: c.ko / total,
    cjk: c.cjk / total,
    th: c.th / total,
    ar: c.ar / total,
    hi: c.hi / total,
    ru: c.ru / total,
    latin: c.latin / total,
  };
  const own = new Set(OWN_SCRIPTS[language]);
  const isMixed = Object.entries(scripts).some(([key, ratio]) => {
    if (own.has(key)) return false;
    const bar = SEGMENTED_SCRIPTS.has(key)
      ? MIXED_THRESHOLD_SEGMENTED
      : MIXED_THRESHOLD_SPACED;
    return ratio >= bar;
  });
  return { language, scripts, isMixed };
}
