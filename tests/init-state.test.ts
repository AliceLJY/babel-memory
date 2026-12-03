import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Tokenizer state is module-level and shared by every test file in this
// process (other files call initTokenizer()). To observe the state machine
// from a clean start, each case runs in a fresh child process that imports
// src/ directly. No network, only a temp dir for the script files.

const SRC = resolve(import.meta.dir, "../src/index.ts");
const dir = mkdtempSync(join(tmpdir(), "babel-memory-state-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function runFresh(body: string): any {
  const file = join(dir, `case-${n++}.ts`);
  writeFileSync(
    file,
    `import * as bm from ${JSON.stringify(SRC)};\n` +
      `console.warn = () => {};\n` +
      `const out = await (async () => { ${body} })();\n` +
      `process.stdout.write("\\n@@" + JSON.stringify(out));\n`
  );
  const proc = Bun.spawnSync([process.execPath, file], { stdout: "pipe", stderr: "pipe" });
  const stdout = proc.stdout.toString();
  if (proc.exitCode !== 0) {
    throw new Error(`child failed (${proc.exitCode}): ${proc.stderr.toString()}`);
  }
  return JSON.parse(stdout.slice(stdout.lastIndexOf("@@") + 2));
}

describe("tokenizer state transitions (fresh process each)", () => {
  test("nothing is loaded before initTokenizer()", () => {
    expect(runFresh(`return bm.getLoadedTokenizers();`)).toEqual([]);
  });

  test("initTokenizer({languages:['de']}) loads only the stemmer pack (+ tinyld), not jieba/kuromoji", () => {
    const loaded = runFresh(`await bm.initTokenizer({ languages: ["de"] }); return bm.getLoadedTokenizers();`);
    expect(loaded).toContain("snowball");
    expect(loaded).toContain("tinyld");
    expect(loaded).not.toContain("jieba");
    expect(loaded).not.toContain("kuromoji");
  });

  test("initTokenizer({languages: []}) loads only tinyld", () => {
    expect(runFresh(`await bm.initTokenizer({ languages: [] }); return bm.getLoadedTokenizers();`)).toEqual(["tinyld"]);
  });

  test("concurrent and repeated init calls are idempotent: no duplicates, same result", () => {
    const loaded = runFresh(`
      await Promise.all([bm.initTokenizer(), bm.initTokenizer(), bm.initTokenizer({ languages: ["zh"] })]);
      await bm.initTokenizer();
      return bm.getLoadedTokenizers();`);
    expect(loaded).toEqual(["jieba", "kuromoji", "wordcut", "snowball", "tinyld"]);
  });

  test("before init, zh tokenization uses the ICU+bigram tier; after init it switches to jieba", () => {
    // Documents the index/query hazard: text indexed before initTokenizer()
    // and queried after it is tokenized by two different strategies.
    const r = runFresh(`
      const s = "机器学习在自然语言处理中的应用";
      const before = bm.tokenizeForFts(s, "zh");
      const icu = bm.intlWithBigrams(s, "zh");
      await bm.initTokenizer();
      const after = bm.tokenizeForFts(s, "zh");
      return { before, icu, after };`);
    expect(r.before).toBe(r.icu);
    expect(r.after).not.toBe(r.before);
    expect(r.after.split(" ")).toContain("自然语言"); // jieba search-mode compound
  });

  test("Snowball and wordcut load lazily on first use without initTokenizer()", () => {
    const r = runFresh(`
      const de = bm.tokenizeForFts("Häuser", "de");
      const th = bm.tokenizeForFts("สวัสดีครับ", "th");
      return { de, th, loaded: bm.getLoadedTokenizers() };`);
    expect(r.de).toBe("haus");
    expect(r.th).toBe("สวัสดี ครับ");
    expect(r.loaded).toContain("snowball");
    expect(r.loaded).toContain("wordcut");
    expect(r.loaded).not.toContain("jieba");
  });

  test("detectLanguageExtended degrades to detectLanguage until tinyld is loaded", () => {
    const r = runFresh(`
      const s = "Das ist ein guter Tag";
      const before = bm.detectLanguageExtended(s);
      await bm.loadTinyld();
      return { before, after: bm.detectLanguageExtended(s) };`);
    expect(r).toEqual({ before: "en", after: "de" });
  });
});
