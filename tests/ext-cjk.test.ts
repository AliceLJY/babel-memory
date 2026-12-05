import { beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  detectLanguage,
  detectLanguageDetailed,
  detectLanguageExtendedWith,
} from "../src/detect";
import { initTokenizer, intlWithBigrams, tokenizeForFts } from "../src/tokenizer";

// Ideographs outside the BMP — CJK Extension B and later, U+20000–U+3FFFF
// ("𠮷" U+20BB7, "𩸽" U+29E3D, "𰻞" U+30EDE) — are written in UTF-16 as a
// surrogate pair. The character classes once had no `u` flag and no range
// above U+FFFF, and script ratios divided by UTF-16 code units, so these
// ideographs counted as nothing (and as two characters of nothing). A lone
// one between BMP ideographs happened to come out right ("𠮷野家的牛丼"),
// but two or more in a row stayed glued together, and one touching Latin
// letters or digits stuck to them. These tests pin the per-code-point
// behaviour on every route.

beforeAll(async () => {
  await initTokenizer();
});

const EXT_RE = /[\u{20000}-\u{3FFFF}]/u;
const BMP_HAN_RE = /[一-鿿㐀-䶿豈-﫿]/u;
const tokens = (text: string, lang: string) => tokenizeForFts(text, lang).split(/\s+/).filter(Boolean);

// th included: wordcut does not split BMP ideographs ("这个字是" stays one
// token there), but extension ideographs are cut out before it runs, so the
// properties below hold on that route too.
const ROUTES = ["zh", "ja", "ko", "th", "de", "en", "xx"];

// The four shapes the old code got wrong, plus the shapes it got right,
// so a fix cannot trade one for the other.
const CASES: [string, string][] = [
  ["two extension ideographs in a row", "𰻞𰻞面"],
  ["three extension ideographs, nothing else", "𠀋𠮷𩸽"],
  ["a long run of one extension ideograph", "𠮷𠮷𠮷𠮷𠮷𠮷"],
  ["extension ideographs between BMP ideographs", "面𠮷𠮷面"],
  ["extension ideograph glued to Latin before it", "abc𠮷野家"],
  ["extension ideograph glued to Latin after it", "𠮷abc"],
  ["extension ideograph glued to a digit before it", "3𠮷"],
  ["extension ideograph glued to a digit after it", "𠮷3号"],
  ["extension ideograph at the start of a sentence", "𠮷是一个字"],
  ["extension ideograph at the end of a sentence", "这个字是𠮷"],
  ["extension ideographs inside German prose", "Ich esse 𰻞𰻞面 gern"],
  ["a single extension ideograph between BMP ideographs (already right)", "𠮷野家的牛丼"],
];

describe("extension-area ideographs are tokenized one code point at a time", () => {
  for (const lang of ROUTES) {
    test.each(CASES)(`${lang}: %s`, (_label, text) => {
      const out = tokens(text, lang);
      // Every extension ideograph comes out as a token of its own…
      const extIn = [...text].filter((c) => EXT_RE.test(c));
      const extOut = out.filter((t) => EXT_RE.test(t));
      expect(extOut).toEqual(extIn);
      // …and nothing else is glued to it.
      for (const t of extOut) expect([...t].length).toBe(1);
      // No BMP ideograph is lost on the way (kuromoji used to drop the
      // character right after a run of two extension ideographs).
      const bmpIn = [...text].filter((c) => BMP_HAN_RE.test(c));
      const bmpOut = [...out.join("")].filter((c) => BMP_HAN_RE.test(c));
      expect(bmpOut).toEqual(bmpIn);
      // No lone surrogate half anywhere in the output.
      expect(out.join(" ")).not.toMatch(/[\uD800-\uDFFF]/u);
    });
  }

  test.each(ROUTES)("%s: Latin and digits next to an extension ideograph stay whole tokens", (lang) => {
    const word = (w: string) => (lang === "de" ? w.toLowerCase() : w);
    expect(tokens("abc𠮷野家", lang)).toContain(word("abc"));
    expect(tokens("𠮷abc", lang)).toContain(word("abc"));
    expect(tokens("3𠮷", lang)).toContain("3");
  });

  test.each(ROUTES)("%s: a one-ideograph query hits a document with an extension run", (lang) => {
    const doc = new Set(tokens("𠀋𠮷𩸽", lang));
    for (const q of tokens("𠮷", lang)) expect(doc).toContain(q);
    const doc2 = new Set(tokens("abc𠮷野家", lang));
    for (const q of tokens("𠮷", lang)) expect(doc2).toContain(q);
  });

  test("ICU bigram expansion never cuts a surrogate pair", () => {
    for (const locale of ["zh", "ja"]) {
      for (const text of ["𠀋𠮷𩸽", "𰻞𰻞面", "𠮷野家的牛丼", "𩸽を食べる"]) {
        const out = intlWithBigrams(text, locale) ?? "";
        expect(out).not.toMatch(/[\uD800-\uDFFF]/u);
      }
    }
  });
});

describe("script ratios count code points, and extension ideographs count as ideographs", () => {
  test("a text made only of extension ideographs is Chinese", () => {
    expect(detectLanguage("𠀋𠮷𩸽")).toBe("zh");
    expect(detectLanguageDetailed("𠀋𠮷𩸽").scripts.cjk).toBe(1);
  });

  test("one extension ideograph is one character in the ratio, not two", () => {
    // 𠮷 + a b c = 4 code points, 1 of them an ideograph.
    expect(detectLanguageDetailed("𠮷abc").scripts.cjk).toBe(0.25);
    expect(detectLanguageDetailed("𠮷abc").scripts.latin).toBe(0.75);
    // 𰻞 𰻞 面 = 3 code points, all ideographs.
    expect(detectLanguageDetailed("𰻞𰻞面").scripts.cjk).toBe(1);
  });

  test("a BMP-only text gets exactly the same ratios as before", () => {
    const d = detectLanguageDetailed("我在用 TypeScript 写代码");
    // 我在用写代码 = 6 ideographs, TypeScript = 10 letters.
    expect(d.scripts.cjk).toBe(6 / 16);
    expect(d.scripts.latin).toBe(10 / 16);
  });

  test("an extension island inside Latin prose is a counted non-Latin island", () => {
    // Stand-in detector: "zh" for the whole text, "de" for the Latin part.
    const stub = (t: string) => (/[\u{20000}-\u{3FFFF}]|面/u.test(t) ? "zh" : "de");
    const text = "Ich esse heute wirklich sehr gerne 𰻞𰻞面";
    expect(detectLanguage(text)).toBe("en");
    expect(detectLanguageExtendedWith(text, stub)).toBe("de");
    const extOnly = "Ich esse heute wirklich sehr gerne 𰻞𰻞";
    expect(detectLanguageExtendedWith(extOnly, stub)).toBe("de");
  });

  test("isMixed sees an extension island inside English text", () => {
    expect(detectLanguageDetailed("I really like eating 𩸽 for dinner").isMixed).toBe(true);
  });
});

// The classes that are meant to match ideographs now also cover planes 2
// and 3; the classes for other scripts still match nothing outside the BMP.
const SRC = resolve(import.meta.dir, "../src");
function regexFromSource(file: string, name: string): RegExp {
  const text = readFileSync(join(SRC, file), "utf8");
  const m = text.match(new RegExp(`const ${name}\\s*=\\s*\\n?\\s*\\/(.+)\\/([a-z]*);`));
  if (!m) throw new Error(`${name} not found in ${file}`);
  return new RegExp(m[1], m[2].replace("g", ""));
}

describe("character classes above U+FFFF", () => {
  const HAN_CLASSES: [string, string][] = [
    ["detect.ts", "CJK_UNIFIED_RE"],
    ["detect.ts", "COUNTED_NON_LATIN_RE"],
    ["detect.ts", "HAN_RE"],
    ["tokenizer.ts", "CJK_CHAR_RE"],
    ["tokenizer.ts", "CJK_TOKEN_RE"],
    ["tokenizer.ts", "SCRIPT_RUN_SPLIT_RE"],
    ["tokenizer.ts", "NONLATIN_RUN_PROBE_RE"],
  ];
  // First and last code point of every block in planes 2 and 3 that holds
  // ideographs, plus the plane edges.
  const IN = [0x20000, 0x2a6df, 0x2a700, 0x2b73f, 0x2b740, 0x2b81f, 0x2b820, 0x2ceaf, 0x2ceb0, 0x2ebe0, 0x2f800, 0x2fa1d, 0x30000, 0x3134a, 0x31350, 0x323af, 0x3fffd];
  const OUT = [0x1f600, 0x1f1e8, 0x1d400, 0x10000, 0x1ffff, 0x40000, 0xe0001];

  test.each(HAN_CLASSES)("%s %s matches planes 2–3 and nothing else above the BMP", (file, name) => {
    const re = regexFromSource(file, name);
    for (const cp of IN) {
      const s = String.fromCodePoint(cp);
      expect({ cp: cp.toString(16), hit: re.test(s) }).toEqual({ cp: cp.toString(16), hit: true });
    }
    for (const cp of OUT) {
      const s = String.fromCodePoint(cp);
      expect({ cp: cp.toString(16), hit: re.test(s) }).toEqual({ cp: cp.toString(16), hit: false });
    }
  });

  test.each([
    ["detect.ts", "HIRAGANA_RE"],
    ["detect.ts", "KATAKANA_RE"],
    ["detect.ts", "HANGUL_RE"],
    ["tokenizer.ts", "RUN_HAS_KANA_RE"],
    ["tokenizer.ts", "RUN_IS_HANGUL_RE"],
  ])("%s %s still matches no extension ideograph", (file, name) => {
    const re = regexFromSource(file, name);
    for (const cp of IN) expect(re.test(String.fromCodePoint(cp))).toBe(false);
  });
});

describe("long inputs stay fast", () => {
  const LIMIT_MS = 1000;
  const timed = (fn: () => unknown) => {
    const t0 = performance.now();
    fn();
    return performance.now() - t0;
  };

  const EXT = "𠮷".repeat(200_000);
  test.each(["zh", "ja", "ko", "th", "de", "en", "xx"])(
    "200,000 extension ideographs in a row: %s route returns within 1 s",
    (lang) => {
      let out = "";
      const ms = timed(() => (out = tokenizeForFts(EXT, lang)));
      expect(ms).toBeLessThan(LIMIT_MS);
      expect(out.length).toBeGreaterThan(0);
    },
    20_000
  );

  test("200,000 extension ideographs in a row: the three detectors return within 1 s", () => {
    expect(timed(() => detectLanguage(EXT))).toBeLessThan(LIMIT_MS);
    expect(timed(() => detectLanguageDetailed(EXT))).toBeLessThan(LIMIT_MS);
    expect(timed(() => detectLanguageExtendedWith(EXT, () => "zh"))).toBeLessThan(LIMIT_MS);
  });

  // The emoji-removal pass runs before routing; a pictograph at the front
  // makes it run over the whole space run. ja is pinned separately below.
  const SPACES = " ".repeat(200_000);
  for (const lead of ["", "😀", "❤", "★"]) {
    test.each(["zh", "ko", "th", "de", "en", "xx"])(
      `${lead ? lead + " then " : ""}200,000 spaces: %s route returns within 1 s`,
      (lang) => {
        let out = "";
        const ms = timed(() => (out = tokenizeForFts(`${lead}x${SPACES}x`, lang)));
        expect(ms).toBeLessThan(LIMIT_MS);
        expect(out.replace(/\s+/g, " ").trim().toLowerCase()).toBe("x x");
      },
      20_000
    );
  }

  test("200,000 spaces: the three detectors return within 1 s", () => {
    const text = `x${SPACES}x`;
    expect(timed(() => detectLanguage(text))).toBeLessThan(LIMIT_MS);
    expect(timed(() => detectLanguageDetailed(text))).toBeLessThan(LIMIT_MS);
    expect(timed(() => detectLanguageExtendedWith(text, () => "en"))).toBeLessThan(LIMIT_MS);
  });

  // kuromoji itself is quadratic on a long run of one unknown character
  // class (8,000 spaces take about a second; 50,000 ran out of memory in a
  // 16 GB container). Not part of this change; pinned so it is not lost.
  test.failing("SUSPECTED BUG: ja route (kuromoji) is quadratic on a long run of spaces", () => {
    const ms = timed(() => tokenizeForFts(`x${" ".repeat(8_000)}x`, "ja"));
    expect(ms).toBeLessThan(250);
  }, 20_000);
});

// Review follow-ups (PR #7). Three regressions a cold read found after the
// first version of this change, each pinned with the input that showed it.
describe("long documents with extension ideographs", () => {
  // `out.push(...tokens)` passes every token as a call argument; a long
  // document overflowed the engine's argument limit with a RangeError as
  // soon as it held one extension ideograph (ja: fine on main, threw here).
  // The zh route threw on main too, with or without an extension ideograph.
  test.each([
    ["ja", "今日は天気がいいですね。".repeat(140_000) + "𠮷"],
    ["zh", "今天天气很好我们去公园散步。".repeat(120_000) + "𠮷"],
    ["zh", "今天天气很好我们去公园散步。".repeat(120_000)],
    ["th", "สวัสดีครับ ".repeat(160_000) + "𠮷"],
  ])("%s route: a very long document does not throw", (lang, text) => {
    let out = "";
    expect(() => {
      out = tokenizeForFts(text, lang);
    }).not.toThrow();
    expect(out.length).toBeGreaterThan(text.length / 2);
    if (text.endsWith("𠮷")) expect(out.endsWith("𠮷")).toBe(true);
  }, 30_000);

  // The per-character fallback kept a whitespace-only buffer and re-trimmed
  // it at every ideograph: "字 字 字 …" was quadratic. Extension ideographs
  // reached that path on the ko route once they counted as ideographs
  // (200,000 × "𠮷 ": 21 ms on main, 6.5 s before this fix).
  test("ko route: ideograph + space repeated 200,000 times returns within 1 s", () => {
    const text = "𠮷 ".repeat(200_000);
    const t0 = performance.now();
    const out = tokenizeForFts(text, "ko");
    const ms = performance.now() - t0;
    expect(out.split(" ").length).toBe(200_000);
    expect(ms).toBeLessThan(1000);
  });

  test("ko route: 50,000 space-separated Hangul words return within 1 s", () => {
    const t0 = performance.now();
    const out = tokenizeForFts("한국어 ".repeat(50_000), "ko");
    const ms = performance.now() - t0;
    expect(out.startsWith("한 국 어 한 국 어")).toBe(true);
    expect(ms).toBeLessThan(1000);
  });

  // Resetting the buffer must not change what comes out.
  test("per-character fallback: whitespace between ideographs is still dropped, Latin words still kept whole", () => {
    expect(tokenizeForFts("가  나\t다", "ko")).toBe("가 나 다");
    expect(tokenizeForFts("가 abc  나 de 다", "ko")).toBe("가 abc 나 de 다");
    expect(tokenizeForFts("  가 x", "ko")).toBe("가 x");
  });
});
