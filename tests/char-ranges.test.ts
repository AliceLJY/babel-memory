import { beforeAll, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { detectLanguageExtendedWith } from "../src/detect";
import { getLoadedTokenizers, initTokenizer, intlWithBigrams, tokenizeForFts } from "../src/tokenizer";

// Several character classes once spelled the start of the CJK Compatibility
// Ideographs block (U+F900) as a literal "豈". U+F900 is a compatibility
// character whose canonical form is U+8C48, so once the file went through
// NFC the range silently became U+8C48–U+FAFF: Yi, Hangul syllables, private
// use, and the UTF-16 surrogate halves of every emoji counted as ideographs.
// These tests pin every character class that used literal endpoints to the
// exact set it is meant to match, and forbid literal endpoints from coming
// back.

const SRC = resolve(import.meta.dir, "../src");

/** Rebuild a `const NAME = /…/flags;` regex from the source text as written. */
function regexFromSource(file: string, name: string): RegExp {
  const text = readFileSync(join(SRC, file), "utf8");
  const m = text.match(new RegExp(`const ${name}\\s*=\\s*\\n?\\s*\\/(.+)\\/([a-z]*);`));
  if (!m) throw new Error(`${name} not found in ${file}`);
  return new RegExp(m[1], m[2].replace("g", ""));
}

type Range = [number, number];
const R = {
  hiragana: [0x3040, 0x309f] as Range,
  katakana: [0x30a0, 0x30ff] as Range,
  halfKana: [0xff66, 0xff9f] as Range,
  hangulSyl: [0xac00, 0xd7af] as Range,
  jamo: [0x1100, 0x11ff] as Range,
  compatJamo: [0x3130, 0x318f] as Range,
  han: [0x4e00, 0x9fff] as Range,
  extA: [0x3400, 0x4dbf] as Range,
  compat: [0xf900, 0xfaff] as Range,
  thai: [0x0e00, 0x0e7f] as Range,
  arabic: [0x0600, 0x06ff] as Range,
  arabicSup: [0x0750, 0x077f] as Range,
  arabicExtA: [0x08a0, 0x08ff] as Range,
  devanagari: [0x0900, 0x097f] as Range,
  cyrillic: [0x0400, 0x04ff] as Range,
};
const HAN: Range[] = [R.han, R.extA, R.compat];
const KANA: Range[] = [R.hiragana, R.katakana];
const HANGUL: Range[] = [R.hangulSyl, R.jamo, R.compatJamo];

// Every character class that was written with literal endpoints, and the
// exact BMP code units it must match. Only the four classes that carried the
// "豈" (U+8C48) start changed meaning; the rest are spelled differently but
// match the same set as before.
const SPECS: { file: string; name: string; ranges: Range[]; anchored?: boolean }[] = [
  { file: "detect.ts", name: "HIRAGANA_RE", ranges: [R.hiragana] },
  { file: "detect.ts", name: "KATAKANA_RE", ranges: [R.katakana, R.halfKana] },
  { file: "detect.ts", name: "HANGUL_RE", ranges: HANGUL },
  { file: "detect.ts", name: "CJK_UNIFIED_RE", ranges: HAN },
  { file: "detect.ts", name: "THAI_RE", ranges: [R.thai] },
  { file: "detect.ts", name: "ARABIC_RE", ranges: [R.arabic, R.arabicSup, R.arabicExtA] },
  { file: "detect.ts", name: "DEVANAGARI_RE", ranges: [R.devanagari] },
  { file: "detect.ts", name: "CYRILLIC_RE", ranges: [R.cyrillic] },
  {
    file: "detect.ts",
    name: "LATIN_RE",
    ranges: [[0x41, 0x5a], [0x61, 0x7a], [0x00c0, 0x024f]],
  },
  {
    file: "detect.ts",
    name: "COUNTED_NON_LATIN_RE",
    ranges: [
      ...KANA, R.halfKana, ...HANGUL, ...HAN, R.thai,
      R.arabic, R.arabicSup, R.arabicExtA, R.devanagari, R.cyrillic,
    ],
  },
  { file: "detect.ts", name: "HAN_RE", ranges: HAN },
  { file: "tokenizer.ts", name: "CJK_CHAR_RE", ranges: HAN },
  { file: "tokenizer.ts", name: "CJK_TOKEN_RE", ranges: [...HAN, ...KANA], anchored: true },
  {
    file: "tokenizer.ts",
    name: "SCRIPT_RUN_SPLIT_RE",
    ranges: [...HAN, ...KANA, ...HANGUL, R.thai],
  },
  {
    file: "tokenizer.ts",
    name: "NONLATIN_RUN_PROBE_RE",
    ranges: [...HAN, ...KANA, ...HANGUL, R.thai],
  },
  { file: "tokenizer.ts", name: "RUN_HAS_KANA_RE", ranges: KANA },
  { file: "tokenizer.ts", name: "RUN_IS_HANGUL_RE", ranges: HANGUL, anchored: true },
  { file: "tokenizer.ts", name: "RUN_IS_THAI_RE", ranges: [R.thai], anchored: true },
];

const inRanges = (cp: number, ranges: Range[]) => ranges.some(([a, b]) => cp >= a && cp <= b);
const hex = (cp: number) => "U+" + cp.toString(16).toUpperCase().padStart(4, "0");

describe("character classes match exactly their intended code points", () => {
  for (const spec of SPECS) {
    test(`${spec.file} ${spec.name}`, () => {
      const re = regexFromSource(spec.file, spec.name);
      const wrong: string[] = [];
      for (let cp = 0; cp <= 0xffff; cp++) {
        if (re.test(String.fromCharCode(cp)) !== inRanges(cp, spec.ranges)) wrong.push(hex(cp));
      }
      // Report the first few mismatches so a failure says where it is.
      expect(wrong.slice(0, 5)).toEqual([]);
      expect(wrong.length).toBe(0);
    });
  }

  test("emoji are never matched through their UTF-16 surrogate halves", () => {
    for (const spec of SPECS) {
      const re = regexFromSource(spec.file, spec.name);
      for (const s of ["😀", "👍🏽", "🇨🇳", "\uD83D", "\uDE00"]) {
        expect({ name: spec.name, s, hit: re.test(s) }).toEqual({ name: spec.name, s, hit: false });
      }
    }
  });
});

describe("no character-class range is written with a literal non-ASCII endpoint", () => {
  test("every range endpoint outside ASCII in src/ is a \\u escape", () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (p.endsWith(".ts")) {
          readFileSync(p, "utf8").split("\n").forEach((line, i) => {
            if (line.trim().startsWith("//") || line.trim().startsWith("*")) return;
            for (const m of line.matchAll(/([^\\\][])-([^\][])/gu)) {
              if (/[^\x00-\x7F]/.test(m[1] + m[2])) offenders.push(`${p}:${i + 1} ${m[0]}`);
            }
          });
        }
      }
    };
    walk(SRC);
    expect(offenders).toEqual([]);
  });
});

describe("U+A000–U+F8FF non-ideographs are no longer treated as ideographs", () => {
  beforeAll(async () => {
    await initTokenizer();
  });

  test("Hangul syllables form their own run, not part of a CJK run", () => {
    const split = regexFromSource("tokenizer.ts", "SCRIPT_RUN_SPLIT_RE");
    expect("机器학습".split(split).filter(Boolean)).toEqual(["机器", "학습"]);
  });

  test("ICU bigram expansion applies to ideographs, not to Hangul or Yi", () => {
    // U+9EBB 麻, U+8863 衣: inside the always-valid U+8C48–U+9FFF stretch
    expect(intlWithBigrams("高橋麻衣子", "ja")!.split(" ")).toContain("麻衣");
    expect(intlWithBigrams("프로젝트", "ko")).toBe("프로젝트");
    expect(intlWithBigrams("ꀀꀁꀂ", "zh")).toBe("ꀀꀁꀂ");
  });

  test("Yi and private-use characters inside en text stay passthrough", () => {
    expect(tokenizeForFts("helloꀀworld", "en")).toBe("helloꀀworld");
    expect(tokenizeForFts("ticket  done", "en")).toBe("ticket  done");
  });

  // Stand-in detector: claims "zh" for the whole text, "de" for the Latin
  // remainder. Reaching the second call means the text was found to hold a
  // counted non-Latin character; otherwise the rule answers "en" at once.
  const stub = (t: string) => (t.includes("gerne ") && !t.trim().endsWith("gerne") ? "zh" : "de");
  const BASE = "Ich mag das wirklich sehr gerne ";

  test.each([
    ["U+9AD8 高", "高"],
    ["U+9FA5 龥", "龥"],
    ["U+F900 compatibility ideograph", "豈"],
    ["U+FA11 compatibility ideograph", "﨑"],
  ])("%s still counts as an ideograph island", (_label, ch) => {
    expect(detectLanguageExtendedWith(BASE + ch, stub)).toBe("de");
  });

  test.each([
    ["U+A000 Yi", "ꀀ"],
    ["U+A4D0 Lisu", "ꓐ"],
    ["U+A960 Hangul Jamo Extended-A", "ꥠ"],
    ["U+D7B0 Hangul Jamo Extended-B", "ힰ"],
    ["U+E000 private use", ""],
    ["U+F8FF private use", ""],
    ["emoji", "😀"],
  ])("%s does not count as an ideograph island", (_label, ch) => {
    expect(detectLanguageExtendedWith(BASE + ch, stub)).toBe("en");
  });
});

describe("emoji are dropped on every route", () => {
  beforeAll(async () => {
    await initTokenizer();
  });

  test("the stemmer route drops emoji (the case that surfaced the range bug)", () => {
    expect(getLoadedTokenizers()).toContain("snowball");
    expect(tokenizeForFts("Ich mag 😀 sehr", "de")).toBe("ich mag sehr");
    expect(tokenizeForFts("Ich mag sehr😀gerne", "de")).toBe("ich mag sehr gern");
  });

  const CASES: [string, string, string][] = [
    ["zh", "我喜欢😀苹果", "我喜欢 苹果"],
    ["ja", "猫が好き😀です", "猫が好き です"],
    ["ko", "고양이😀좋아", "고양이 좋아"],
    ["th", "แมว😀ชอบ", "แมว ชอบ"],
    ["de", "Ich mag 👍🏽 sehr", "Ich mag sehr"],
    ["fr", "J'aime 🇫🇷 Paris", "J'aime Paris"],
    ["es", "Me gusta 👨‍👩‍👧 mucho", "Me gusta mucho"],
    ["ru", "Мне 1️⃣ нравится", "Мне нравится"],
    ["en", "I like😀it a lot ㊗️", "I like it a lot"],
    ["xx", "I fixed 机器学习🚀 today", "I fixed 机器学习 today"],
  ];

  test.each(CASES)("%s: same tokens as the text with the emoji replaced by a space", (lang, withEmoji, without) => {
    const out = tokenizeForFts(withEmoji, lang);
    expect(out).toBe(tokenizeForFts(without, lang));
    expect(out).not.toMatch(/\p{Extended_Pictographic}|️|⃣/u);
  });

  test("emoji-only input tokenizes to empty on every route", () => {
    for (const lang of ["zh", "ja", "ko", "th", "de", "en", "xx"]) {
      expect(tokenizeForFts(" 😀 🚀 ", lang)).toBe("");
    }
  });

  test("index and query sides agree when only one side has an emoji", () => {
    const doc = tokenizeForFts("今天的苹果很好吃😋", "zh").split(" ");
    for (const t of tokenizeForFts("苹果 🍎", "zh").split(" ")) expect(doc).toContain(t);
  });
});

describe("emoji removal stays linear on long whitespace runs", () => {
  test("an emoji plus a long space run not touching it tokenizes quickly", () => {
    const text = "😀x" + " ".repeat(50_000) + "x";
    const t0 = performance.now();
    const out = tokenizeForFts(text, "xx");
    const ms = performance.now() - t0;
    expect(out.startsWith("x")).toBe(true);
    expect(ms).toBeLessThan(500);
  });
});

describe("ZWJ sequences that start with a text-style pictograph are dropped whole", () => {
  beforeAll(async () => {
    await initTokenizer();
  });

  // Minimally-qualified forms: the first pictograph has no U+FE0F.
  const SEQS = [
    "\u{1F3F3}‍\u{1F308}", // rainbow flag
    "❤‍\u{1F525}", // heart on fire
    "\u{1F441}‍\u{1F5E8}", // eye in speech bubble
    "\u{1F575}‍♂️", // man detective
    "⛓‍\u{1F4A5}", // broken chain
  ];

  test.each(SEQS)("%s leaves no pictograph or joiner behind", (seq) => {
    for (const lang of ["zh", "ja", "ko", "de", "en", "xx"]) {
      const out = tokenizeForFts(`前${seq}后`, lang);
      expect(out).toBe(tokenizeForFts("前 后", lang));
      expect(out).not.toMatch(/\p{Extended_Pictographic}|‍|️/u);
    }
  });
});
