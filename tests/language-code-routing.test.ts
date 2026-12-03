import { beforeAll, describe, expect, test } from "bun:test";
import { initTokenizer, tokenizeForFts } from "../src/tokenizer";

// The `language` argument of tokenizeForFts() is a free-form string: it can
// come from detectLanguageExtended() (tinyld output), from stored metadata, or
// straight from a caller. These tests pin how odd codes are routed.

beforeAll(async () => {
  await initTokenizer();
});

const MIXED = "I like 机器学习 a lot";

describe("language code routing: unknown / malformed codes", () => {
  test("unknown code with a CJK island falls into mixed-script routing (island gets segmented)", () => {
    const out = tokenizeForFts(MIXED, "xx");
    expect(out).toBe("I like 机器 学习 a lot");
  });

  test("codes are case-sensitive: 'ZH' is unknown, not Chinese — but the CJK island is still segmented", () => {
    const out = tokenizeForFts(MIXED, "ZH");
    expect(out).toBe("I like 机器 学习 a lot");
  });

  test("empty-string code behaves like an unknown code, no throw", () => {
    expect(tokenizeForFts(MIXED, "")).toBe("I like 机器 学习 a lot");
    expect(tokenizeForFts("plain text", "")).toBe("plain text");
  });

  test("mapped-but-unavailable Snowball codes (el, pl) pass text through untouched, no throw", () => {
    expect(tokenizeForFts("Ελληνικά Κείμενα", "el")).toBe("Ελληνικά Κείμενα");
    expect(tokenizeForFts("Język Polski", "pl")).toBe("Język Polski");
  });

  test("unknown code + removeStopwords: no stopword table, output identical to without", () => {
    const a = tokenizeForFts("the cat and the dog", "xx");
    const b = tokenizeForFts("the cat and the dog", "xx", { removeStopwords: true });
    expect(b).toBe(a);
  });

  // Fixed: Object.prototype keys used to leak into the lookup tables.
  // STOPWORD_TABLES[lang] and SNOWBALL_LANG_MAP[lang] were plain object
  // lookups, so "constructor", "toString", "__proto__" ... resolved to
  // inherited members instead of undefined. Both now check own keys only.
  for (const code of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    test(`removeStopwords with code '${code}' returns tokens instead of throwing`, () => {
      // was: TypeError "table.has is not a function"
      expect(() => tokenizeForFts(MIXED, code, { removeStopwords: true })).not.toThrow();
      // no stopword table for these codes → same output as without the option
      expect(tokenizeForFts(MIXED, code, { removeStopwords: true })).toBe(tokenizeForFts(MIXED, code));
    });
  }

  test("prototype-named codes get the same mixed-script routing as any other unknown code", () => {
    // was: "I like 机器学习 a lot" for 'toString' (island left glued) because
    // SNOWBALL_LANG_MAP["toString"] was truthy and routed into the Snowball
    // branch, which then fell back to passthrough.
    for (const code of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(tokenizeForFts(MIXED, code)).toBe(tokenizeForFts(MIXED, "xx"));
    }
  });
});

describe("language code routing: Latin words inside the zh route", () => {
  test("ASCII Latin words survive the zh route intact", () => {
    const tokens = tokenizeForFts("我用 TypeScript 写代码", "zh").split(" ");
    expect(tokens).toContain("TypeScript");
  });

  test.failing("SUSPECTED BUG: accented Latin words are shattered into single letters by the zh route once jieba is loaded", () => {
    // actual (jieba loaded): "我 喜欢 caf é 和 M ü ller 的 书"
    // the ICU fallback (before initTokenizer) keeps "café" / "Müller" whole,
    // so the same call gives different tokens depending on install state.
    const tokens = tokenizeForFts("我喜欢 café 和 Müller 的书", "zh").split(" ");
    expect(tokens).toContain("café");
    expect(tokens).toContain("Müller");
  });
});
