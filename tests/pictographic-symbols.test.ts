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
