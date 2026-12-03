import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

  // Fixed: jieba only treats [A-Za-z0-9] as word characters, so it used to
  // cut every accented letter out on its own: "我 喜欢 caf é 和 M ü ller 的 书".
  // Latin words containing a non-ASCII letter or mark are now kept whole.
  test("accented Latin words stay whole in the zh route once jieba is loaded", () => {
    const tokens = tokenizeForFts("我喜欢 café 和 Müller 的书", "zh").split(" ");
    expect(tokens).toContain("café");
    expect(tokens).toContain("Müller");
    expect(tokens).not.toContain("é");
    expect(tokens).not.toContain("ü");
  });

  test("combining marks, ß, digits and word-internal apostrophes stay inside the word", () => {
    // "q\u0303" has no precomposed form, so NFKC leaves the combining tilde
    const tokens = tokenizeForFts("我在 l'été 见到 q\u0303 和 Straße 与 Müller2", "zh").split(" ");
    for (const w of ["l'été", "q\u0303", "Straße", "Müller2"]) expect(tokens).toContain(w);
  });

  test("pure-ASCII Latin is still segmented by jieba exactly as before", () => {
    // these never reach the new path: no non-ASCII letter or mark
    expect(tokenizeForFts("学习C++和C#很难", "zh")).toBe("学习 C++ 和 C# 很难");
    expect(tokenizeForFts("node.js 和 Vue3 项目", "zh")).toBe("node . js 和 Vue3 项目");
  });

  test("a curly apostrophe alone does not lift an ASCII word: same word tokens as the straight form", () => {
    // Only a non-ASCII letter or mark lifts a word out of jieba; "’" is
    // punctuation. Straight-apostrophe outputs are pinned to the pre-fix
    // (c0a3766) results; the curly forms differ only in the "’" token itself.
    const words = (s: string) => s.split(" ").filter((t) => /[\p{L}\p{N}]/u.test(t));
    const pairs = [
      ["我觉得 it’s fine", "我觉得 it's fine", "我 觉得 it ' s fine"],
      ["她说 don’t worry 没事", "她说 don't worry 没事", "她 说 don ' t worry 没事"],
      ["it’s a curly apostrophe and don’t forget", "it's a curly apostrophe and don't forget", "it ' s a curly apostrophe and don ' t forget"],
    ];
    for (const [curly, straight, baseline] of pairs) {
      expect(tokenizeForFts(straight, "zh")).toBe(baseline);
      expect(words(tokenizeForFts(curly, "zh"))).toEqual(words(baseline));
    }
  });
});

describe("accented Latin words: same tokens with and without jieba", () => {
  const SRC = resolve(import.meta.dir, "../src/index.ts");
  const dir = mkdtempSync(join(tmpdir(), "babel-memory-latin-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // A fresh process that never calls initTokenizer() takes the same code
  // path as an install without jieba-wasm (ICU tier).
  function tokenizeWithoutJieba(inputs: string[]): string[] {
    const file = join(dir, "case.ts");
    writeFileSync(
      file,
      `import * as bm from ${JSON.stringify(SRC)};\n` +
        `const out = ${JSON.stringify(inputs)}.map((s) => bm.tokenizeForFts(s, "zh"));\n` +
        `process.stdout.write("\\n@@" + JSON.stringify({ loaded: bm.getLoadedTokenizers(), out }));\n`
    );
    const proc = Bun.spawnSync([process.execPath, file], { stdout: "pipe", stderr: "pipe" });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    const stdout = proc.stdout.toString();
    const parsed = JSON.parse(stdout.slice(stdout.lastIndexOf("@@") + 2));
    expect(parsed.loaded).toEqual([]);
    return parsed.out;
  }

  const LATIN_WORD = /[\p{Script=Latin}\p{M}0-9]+(?:['’][\p{Script=Latin}\p{M}0-9]+)*/u;
  const accentedWords = (out: string) =>
    out.split(" ").filter((t) => LATIN_WORD.test(t) && /[^\x00-\x7F]/.test(t));

  test("every accented Latin word comes out identical in both install states", () => {
    const inputs = [
      "我喜欢 café 和 Müller 的书",
      "我在 Zürich 工作",
      "São Paulo 很大",
      "Ångström 单位",
      "naïve 贝叶斯",
      "señor 说你好",
      "Straße 和 STRASSE",
      "我在 l'été 去巴黎",
      "用Zürich工作",
    ];
    const without = tokenizeWithoutJieba(inputs);
    inputs.forEach((s, i) => {
      const withJieba = tokenizeForFts(s, "zh");
      expect(accentedWords(withJieba)).toEqual(accentedWords(without[i]));
      expect(accentedWords(withJieba).length).toBeGreaterThan(0);
    });
  });
});
