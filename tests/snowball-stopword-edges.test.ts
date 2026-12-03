import { beforeAll, describe, expect, test } from "bun:test";
import { initTokenizer, tokenizeForFts } from "../src/tokenizer";

beforeAll(async () => {
  await initTokenizer();
});

const toks = (s: string, lang: string) => tokenizeForFts(s, lang).split(" ");

// Snowball languages: index and query go through the same call, so the
// tokens must be identical regardless of case, punctuation and inflection.
describe("Snowball normalization symmetry", () => {
  test("case and trailing punctuation do not change the token (de)", () => {
    expect(tokenizeForFts("Häuser HÄUSER häuser,", "de")).toBe("haus haus haus");
  });

  test("Turkish dotted/dotless I lowercase with the tr locale (IŞIK ≡ ışık)", () => {
    // locale-insensitive toLowerCase() would turn "IŞIK" into "işık"
    const upper = tokenizeForFts("IŞIK", "tr");
    const lower = tokenizeForFts("ışık", "tr");
    expect(upper).toBe(lower);
    expect(tokenizeForFts("İSTANBUL", "tr")).toBe(tokenizeForFts("istanbul", "tr"));
  });

  test("elision apostrophes stay inside one word (fr)", () => {
    const out = toks("l'homme aujourd’hui", "fr");
    expect(out).toHaveLength(2);
    expect(out[1]).toBe("aujourd’hui");
  });

  test("punctuation-only input yields an empty string, not punctuation tokens", () => {
    expect(tokenizeForFts("!!! ... ,,,", "de")).toBe("");
  });

  test("digits survive stemming as their own tokens", () => {
    expect(toks("Version 2026 veröffentlicht", "de")).toContain("2026");
  });

  test("Cyrillic text routed by code ru lowercases before stemming", () => {
    expect(tokenizeForFts("МАШИННОЕ", "ru")).toBe(tokenizeForFts("машинное", "ru"));
  });

  test.failing("SUSPECTED BUG: a CJK island inside Snowball-language text is not segmented", () => {
    // en/unknown codes segment embedded CJK runs; Snowball codes do not,
    // so "机器学习" stays one token and a query for "机器" cannot hit it.
    const out = toks("Wir haben gestern das Modell 机器学习 trainiert", "de");
    expect(out).toContain("机器");
    expect(out).not.toContain("机器学习");
  });
});

describe("stopword removal edges", () => {
  test("case-insensitive for en: 'The' and 'THE' are both removed", () => {
    const out = toks("The cat and THE dog", "en");
    expect(tokenizeForFts("The cat and THE dog", "en", { removeStopwords: true })).toBe("cat dog");
    expect(out).toContain("The"); // default keeps them
  });

  test("runs of spaces collapse instead of leaving empty tokens", () => {
    expect(tokenizeForFts("the   cat", "en", { removeStopwords: true })).toBe("cat");
  });

  test("all-stopword input returns an empty string", () => {
    expect(tokenizeForFts("the and of", "en", { removeStopwords: true })).toBe("");
  });

  test("languages without a table (ko) are returned unchanged", () => {
    expect(tokenizeForFts("프로젝트", "ko", { removeStopwords: true })).toBe("프 로 젝 트");
  });

  // Fixed: en is passthrough and the filter used to split on " " only, so
  // "the\ncat" was one token and survived intact.
  test("en stopwords separated by newline or tab are removed", () => {
    const out = tokenizeForFts("the\ncat and\tthe dog", "en", { removeStopwords: true });
    expect(out.split(/\s+/)).not.toContain("the");
    expect(out.split(/\s+/)).not.toContain("and");
    expect(out).toBe("cat dog");
  });

  test("with removeStopwords, any whitespace run in the output becomes one space", () => {
    expect(tokenizeForFts("cat\r\n\u00a0dog\u3000bird", "en", { removeStopwords: true })).toBe("cat dog bird");
  });
});
