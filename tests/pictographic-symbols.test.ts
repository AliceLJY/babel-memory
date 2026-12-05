import { beforeAll, describe, expect, test } from "bun:test";
import { getLoadedTokenizers, initTokenizer, tokenizeForFts } from "../src/tokenizer";

// Pictographic symbols that are text-style by default — ❤ ☀ (emoji
// candidates without emoji presentation) and ★ (not an emoji at all) —
// used to come out differently on every route: the stemmer and ICU tiers
// dropped them, jieba, kuromoji, the Korean syllable split and passthrough
// kept them; with U+FE0F ❤️ ☀️ were dropped everywhere while ★️ was not,
// and the stemmer route kept the lone U+FE0F as a token. They are now
// dropped on every route, with or without a variation selector, exactly
// like emoji. See README "Emoji, symbols and extension-area ideographs".

beforeAll(async () => {
  await initTokenizer();
});

const ROUTES = ["zh", "ja", "ko", "th", "de", "en", "xx"];
const VARIANTS: [string, string][] = [];
for (const s of ["❤", "☀", "★"]) {
  VARIANTS.push([`${s} without U+FE0F`, s]);
  VARIANTS.push([`${s} with U+FE0F`, `${s}️`]);
}
const LEFTOVER_RE = /[❤☀★︎️]/u;

describe("text-style pictographic symbols are dropped on every route", () => {
  test("the full set of optional tokenizers is loaded (the routes differ only then)", () => {
    expect(getLoadedTokenizers()).toEqual(
      expect.arrayContaining(["jieba", "kuromoji", "wordcut", "snowball"])
    );
  });

  for (const lang of ROUTES) {
    test.each(VARIANTS)(`${lang}: %s`, (_label, sym) => {
      for (const [withSym, without] of [
        [`我${sym}你`, "我 你"],
        [`I ${sym} you`, "I you"],
        [`猫${sym}好き`, "猫 好き"],
      ]) {
        const out = tokenizeForFts(withSym, lang);
        expect(out).toBe(tokenizeForFts(without, lang));
        expect(out).not.toMatch(LEFTOVER_RE);
      }
    });
  }

  test.each(ROUTES)("%s: with and without U+FE0F / U+FE0E give the same tokens", (lang) => {
    for (const s of ["❤", "☀", "★", "♪", "✓", "☺", "▶"]) {
      const plain = tokenizeForFts(`今天${s}很好 today ${s} fine`, lang);
      expect(tokenizeForFts(`今天${s}️很好 today ${s}️ fine`, lang)).toBe(plain);
      expect(tokenizeForFts(`今天${s}︎很好 today ${s}︎ fine`, lang)).toBe(plain);
    }
  });

  test.each(ROUTES)("%s: index and query agree when only one side has the symbol", (lang) => {
    const doc = new Set(tokenizeForFts("我❤你们", lang).split(" "));
    for (const t of tokenizeForFts("我❤️你们", lang).split(" ")) expect(doc).toContain(t);
  });

  test.each(ROUTES)("%s: a symbol-only input tokenizes to empty", (lang) => {
    expect(tokenizeForFts(" ❤ ☀️ ★ ", lang)).toBe("");
  });
});

describe("what is not a pictographic symbol is left alone", () => {
  // Pure ASCII never changes, and symbols that carry letters or units
  // after NFKC (℃ → °C, ㎏ → kg, Ⓐ → A, ① → 1, № → No) keep doing so.
  test.each(ROUTES)("%s: ASCII symbols, units, circled letters and digits are unchanged by the drop", (lang) => {
    expect(tokenizeForFts("10㎏", lang)).toContain("10");
    expect(tokenizeForFts("10㎏", lang).toLowerCase()).toContain("kg");
    expect(tokenizeForFts("Ⓐ①", lang).toLowerCase()).toMatch(/a/);
  });

  test("en passthrough keeps every non-pictographic symbol it kept before", () => {
    expect(tokenizeForFts("25°C, 10㎏, №5, ½ cup, ├── src", "en")).toBe("25°C, 10kg, No5, 1⁄2 cup, ├── src");
    expect(tokenizeForFts("C++ & C# 100% $5 = 5$", "en")).toBe("C++ & C# 100% $5 = 5$");
  });
});

// Review follow-ups (PR #7): the symbols the README names, and the edge of
// the rule. © ® ™ are Extended_Pictographic and go with ❤ ☀ ★ (™ would
// otherwise become "TM" under NFKC and glue itself to the word before it).
// Plain arrows and math operators are gc=Sm, not pictographic: this step
// leaves them to the route's tokenizer.
describe("named symbols and the edge of the rule", () => {
  test.each(ROUTES)("%s route: © ® ™ are dropped and do not glue to the word", (lang) => {
    const out = tokenizeForFts("Claude™ Code® © 2026", lang);
    expect(out).not.toMatch(/[©®™]/u);
    // The de route stems ("claud"), so compare case-insensitively by prefix.
    const toks = out.toLowerCase().split(/\s+/);
    expect(toks.some((t) => t.startsWith("claud"))).toBe(true);
    expect(toks.some((t) => /^claud\w*tm$/.test(t))).toBe(false);
    expect(toks).toContain("2026");
  });

  test("passthrough route keeps plain arrows and math operators, drops pictographic arrows", () => {
    expect(tokenizeForFts("a → b ← c", "en")).toBe("a → b ← c");
    expect(tokenizeForFts("x ± 1 ∑ y", "en")).toBe("x ± 1 ∑ y");
    expect(tokenizeForFts("a ↔ b ↩ c", "en")).toBe("a b c");
  });

  test("symbols NFKC turns into letters or units are kept; ASCII is never touched", () => {
    expect(tokenizeForFts("25℃ №5 ① Ⓐ", "en")).toBe("25°C No5 1 A");
    expect(tokenizeForFts("C# and C* 3 * 4", "en")).toBe("C# and C* 3 * 4");
  });
});
