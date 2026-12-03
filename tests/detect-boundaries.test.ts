import { beforeAll, describe, expect, test } from "bun:test";
import {
  detectLanguage,
  detectLanguageDetailed,
  detectLanguageExtended,
  loadTinyld,
} from "../src/detect";

// detectLanguage() decides which tokenizer every memory goes through, so the
// ratio thresholds are the single most consequential numbers in the package.
// These tests pin the exact boundaries and the denominator definition.

describe("detectLanguage threshold boundaries", () => {
  test("kana ratio exactly 0.1 is NOT Japanese (strict >)", () => {
    expect(detectLanguage("あ" + "a".repeat(9))).toBe("en"); // 1/10
  });

  test("kana ratio just above 0.1 is Japanese", () => {
    expect(detectLanguage("あ" + "a".repeat(8))).toBe("ja"); // 1/9
  });

  test("hangul ratio exactly 0.1 is NOT Korean, just above is", () => {
    expect(detectLanguage("한" + "a".repeat(9))).toBe("en");
    expect(detectLanguage("한" + "a".repeat(8))).toBe("ko");
  });

  test("ideograph ratio exactly 0.15 is NOT Chinese (strict >)", () => {
    expect(detectLanguage("中文字" + "a".repeat(17))).toBe("en"); // 3/20
  });

  test("ideograph ratio just above 0.15 is Chinese", () => {
    expect(detectLanguage("中文字" + "a".repeat(16))).toBe("zh"); // 3/19
  });

  test("digits, whitespace, punctuation and symbols are excluded from the denominator", () => {
    // one ideograph surrounded only by non-letters → 1/1 → zh
    expect(detectLanguage("中 1234567890 !!! ??? $$$ ～")).toBe("zh");
  });

  test("kana is checked before ideographs: kanji-heavy text with a little kana is ja, not zh", () => {
    // 8 kanji + 1 kana: kana ratio 1/9 > 0.1 (cjk 8/9 would otherwise win)
    expect(detectLanguage("東京都庁新宿区西の")).toBe("ja");
  });

  // Fixed: tokenizeForFts NFKC-folds halfwidth kana (U+FF66–FF9F), but
  // detectLanguage used to count only U+30A0–30FF, so pure halfwidth input → "en".
  test("halfwidth katakana is recognized as Japanese", () => {
    expect(detectLanguage("ｶﾀｶﾅﾃｷｽﾄ")).toBe("ja");
  });

  test("halfwidth katakana gives the same language as its NFKC-folded fullwidth form", () => {
    // includes the boundary pair around the 0.1 kana threshold
    for (const s of ["ｶﾀｶﾅﾃｷｽﾄ", "ﾃﾞｰﾀﾍﾞｰｽ is fast", "ｱ" + "a".repeat(8), "ｱ" + "a".repeat(9)]) {
      expect(detectLanguage(s)).toBe(detectLanguage(s.normalize("NFKC")));
    }
    // without voiced marks (ﾞ ﾟ fold two chars into one) the ratio is identical
    const s = "ｶﾀｶﾅ" + "abcdef";
    expect(detectLanguageDetailed(s).scripts.ja).toBeCloseTo(
      detectLanguageDetailed(s.normalize("NFKC")).scripts.ja,
      10
    );
  });

  test("the halfwidth middle dot (U+FF65) is punctuation, not kana", () => {
    expect(detectLanguage("･" + "a".repeat(5))).toBe("en");
  });
});

describe("detectLanguageDetailed isMixed boundaries", () => {
  test("segmented-script island at exactly 0.02 flags mixed (>=)", () => {
    const d = detectLanguageDetailed("中" + "a".repeat(49)); // 1/50
    expect(d.language).toBe("en");
    expect(d.scripts.cjk).toBeCloseTo(0.02, 10);
    expect(d.isMixed).toBe(true);
  });

  test("segmented-script island just under 0.02 is not mixed", () => {
    const d = detectLanguageDetailed("中" + "a".repeat(50)); // 1/51
    expect(d.isMixed).toBe(false);
  });

  test("spaced-script (latin) secondary needs 0.15: just under is not mixed, at 0.15 is", () => {
    // 20 letters total; language must stay zh, so keep cjk > 0.15
    const under = detectLanguageDetailed("中".repeat(18) + "ab"); // latin 2/20 = 0.10
    expect(under.language).toBe("zh");
    expect(under.isMixed).toBe(false);
    const at = detectLanguageDetailed("中".repeat(17) + "abc"); // latin 3/20 = 0.15
    expect(at.language).toBe("zh");
    expect(at.isMixed).toBe(true);
  });

  test("own scripts never count as foreign: kanji inside Japanese is not 'mixed'", () => {
    const d = detectLanguageDetailed("東京タワーはとても高いです");
    expect(d.language).toBe("ja");
    expect(d.isMixed).toBe(false);
  });

  test("punctuation-only input returns a full ratio map of zeros", () => {
    const d = detectLanguageDetailed("!!!");
    expect(Object.keys(d.scripts).sort()).toEqual(
      ["ar", "cjk", "hi", "ja", "ko", "latin", "ru", "th"]
    );
    expect(Object.values(d.scripts).every((v) => v === 0)).toBe(true);
  });

  // Fixed: "!!!" returned all eight keys at 0 but "" returned {} — a caller
  // reading d.scripts.cjk got undefined only for the empty string.
  test("empty and whitespace-only input return the documented key set at 0", () => {
    for (const input of ["", "   ", "\n\t"]) {
      const d = detectLanguageDetailed(input);
      expect(d.language).toBe("en");
      expect(d.isMixed).toBe(false);
      expect(Object.keys(d.scripts).sort()).toEqual(
        ["ar", "cjk", "hi", "ja", "ko", "latin", "ru", "th"]
      );
      expect(Object.values(d.scripts).every((v) => v === 0)).toBe(true);
    }
  });
});

describe("detectLanguageExtended contract", () => {
  beforeAll(async () => {
    await loadTinyld();
  });

  test("non-Latin scripts never reach tinyld", () => {
    expect(detectLanguageExtended("机器学习很有趣")).toBe("zh");
    expect(detectLanguageExtended("Привет, как дела у тебя сегодня")).toBe("ru");
  });

  test("Latin-script German refines to de", () => {
    expect(detectLanguageExtended("Das ist ein guter Tag")).toBe("de");
  });

  test.failing("SUSPECTED BUG: Latin-dominant text with a small CJK island is refined into a CJK code by tinyld", () => {
    // detectLanguage() → "en" (ideographs 4/42 < 0.15), then tinyld sees the
    // ideographs and answers "zh"; the text then goes through jieba, which
    // shatters "für" into "f ü r" and loses German stemming.
    const s = "Wir haben gestern das neue Modell für 机器学习 mit vielen Daten trainiert und getestet";
    expect(detectLanguage(s)).toBe("en");
    expect(["zh", "ja", "ko"]).not.toContain(detectLanguageExtended(s));
  });
});
