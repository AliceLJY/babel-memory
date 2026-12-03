import { beforeAll, describe, expect, test } from "bun:test";
import {
  detectLanguage,
  detectLanguageDetailed,
  detectLanguageExtended,
  detectLanguageExtendedWith,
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

  // Fixed: detectLanguage() → "en" (ideographs 4/69 < 0.15), then tinyld saw
  // the ideographs and answered "zh"; the German text then went through jieba
  // and lost German stemming. tinyld can no longer return a script-decided
  // code for text the ratio rules classified as "en". This holds by
  // construction, whatever a given tinyld version answers for this sentence.
  test("Latin-dominant text with a small CJK island is never refined into a script-decided code", () => {
    const s = "Wir haben gestern das neue Modell für 机器学习 mit vielen Daten trainiert und getestet";
    expect(detectLanguage(s)).toBe("en");
    expect(["zh", "ja", "ko", "th", "ar", "hi", "ru"]).not.toContain(detectLanguageExtended(s));
  });
});

// The refinement rule, tested with stand-in detectors and inputs whose script
// ratios are fixed by construction — no dependence on what tinyld answers for
// any particular sentence.
describe("detectLanguageExtended refinement rule (stand-in detector)", () => {
  const SCRIPT_DECIDED = ["zh", "ja", "ko", "th", "ar", "hi", "ru"];
  const calls: string[] = [];
  // Worst case: answers "zh" whenever it sees a single ideograph, "ja" for
  // kana, "ko" for Hangul, else "de".
  const greedy = (t: string) => {
    calls.push(t);
    if (/[一-鿿]/.test(t)) return "zh";
    if (/[぀-ヿ]/.test(t)) return "ja";
    if (/[가-힯]/.test(t)) return "ko";
    return "de";
  };
  // n Latin letters as words of up to 5 letters: spaces don't count in the
  // ratio, and the refinement only trusts a Latin part of ≥ 4 words / ≥ 20
  // letters, so the constructed samples must be prose-like, not one long run.
  const latin = (n: number) =>
    Array.from({ length: Math.ceil(n / 5) }, (_, i) => "a".repeat(Math.min(5, n - i * 5))).join(" ");

  test("ideographs below and exactly at 0.15 → Latin answer from the Latin remainder", () => {
    for (const [han, lat] of [[1, 39], [2, 38], [6, 34]] as const) {
      const s = `${latin(lat)} ${"中".repeat(han)}`; // han/(han+lat) ≤ 0.15
      expect(detectLanguage(s)).toBe("en");
      calls.length = 0;
      expect(detectLanguageExtendedWith(s, greedy)).toBe("de");
      // second call saw the text with the ideographs blanked out
      expect(calls).toHaveLength(2);
      expect(calls[1]).not.toMatch(/[一-鿿]/);
    }
  });

  test("ideographs just above 0.15 → zh from the ratio rules, detector never asked", () => {
    const s = `${latin(16)} ${"中".repeat(3)}`; // 3/19
    calls.length = 0;
    expect(detectLanguageExtendedWith(s, greedy)).toBe("zh");
    expect(calls).toHaveLength(0);
  });

  test("kana and Hangul at exactly 0.1 → Latin answer, just above → ja / ko", () => {
    expect(detectLanguageExtendedWith(`${latin(27)} あああ`, greedy)).toBe("de");
    expect(detectLanguageExtendedWith(`${latin(26)} あああ`, greedy)).toBe("ja");
    expect(detectLanguageExtendedWith(`${latin(27)} 한한한`, greedy)).toBe("de");
    expect(detectLanguageExtendedWith(`${latin(26)} 한한한`, greedy)).toBe("ko");
  });

  test("a detector that insists on a script-decided code even for the Latin remainder → en", () => {
    for (const code of SCRIPT_DECIDED) {
      expect(detectLanguageExtendedWith(`${latin(39)} 中`, () => code)).toBe("en");
      // pure Latin text: nothing to strip, so the contradiction falls back too
      expect(detectLanguageExtendedWith(latin(20), () => code)).toBe("en");
    }
  });

  test("non-script-decided answers pass through unchanged (incl. other scripts like el)", () => {
    expect(detectLanguageExtendedWith(latin(20), () => "fr")).toBe("fr");
    expect(detectLanguageExtendedWith("Ελληνικά κείμενα", () => "el")).toBe("el");
  });

  test("empty answer or a throwing detector → en", () => {
    expect(detectLanguageExtendedWith(latin(20), () => "")).toBe("en");
    expect(
      detectLanguageExtendedWith(latin(20), () => {
        throw new Error("boom");
      })
    ).toBe("en");
  });
});

// The refinement only overrides the detector for Latin-dominant prose. URLs,
// file paths, e-mail addresses and code identifiers don't say what language a
// sentence is in, and a detector's answer for a 2–3 word Latin remainder is
// noise. In those cases the pre-#5 answer (detector on the whole text) stands.
describe("detectLanguageExtended refinement: non-prose Latin and short remainders", () => {
  const greedy = (t: string) => {
    if (/[一-鿿]/.test(t)) return "zh";
    if (/[぀-ヿ]/.test(t)) return "ja";
    if (/[가-힯]/.test(t)) return "ko";
    return "pt";
  };
  // what c0a3766 returned: ratio rules, else the detector on the whole text
  const preFix = (t: string, d: (t: string) => string) => {
    const base = detectLanguage(t);
    return base !== "en" ? base : d(t) || "en";
  };

  test("Chinese sentences around a URL, path, e-mail, command or identifier keep the earlier answer", () => {
    for (const s of [
      "文件在 /Users/someone/project/src/tokenizer.ts 里",
      "请看 https://github.com/AliceLJY/babel-memory/pull/5/files#diff-tokenizer 这个",
      "参考 docs.python.org/3/library/asyncio-task.html 这页",
      "运行 npm install --save-dev typescript@latest 就好",
      "看 getUserProfileByIdentifier 和 parse_json_value 的返回",
      "发到 someone.name+tag@example.org 就行",
    ]) {
      expect(detectLanguage(s)).toBe("en"); // reaches the refinement step
      expect(detectLanguageExtendedWith(s, greedy)).toBe(preFix(s, greedy));
      expect(detectLanguageExtendedWith(s, greedy)).toBe("zh");
    }
  });

  test("a few English words plus a few ideographs keep the earlier answer", () => {
    for (const s of [
      "React component 东京",
      "transformer architecture 我",
      "approach is reasonable 我觉得",
      "ok ok ok ok ok ok ok 好", // 7 words but only 14 letters
    ]) {
      expect(detectLanguage(s)).toBe("en");
      expect(detectLanguageExtendedWith(s, greedy)).toBe(preFix(s, greedy));
    }
  });

  test("a short Latin remainder without ideographs → en", () => {
    const s = "hello world タ"; // kana 1/11
    expect(detectLanguage(s)).toBe("en");
    expect(detectLanguageExtendedWith(s, greedy)).toBe("en");
  });

  test("Latin-dominant prose still gets the Latin answer, a URL in it notwithstanding", () => {
    const s = "Wir haben gestern das Modell 机器学习 auf https://example.com/x trainiert und getestet";
    expect(detectLanguage(s)).toBe("en");
    expect(detectLanguageExtendedWith(s, greedy)).toBe("pt");
  });
});
