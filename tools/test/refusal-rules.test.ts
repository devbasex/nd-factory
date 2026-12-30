import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { type Ledger, ledgerForm, readLedger, reportOf, type RuleName, ruleFindings, scopedFiles } from "../checks/src/refusal-rules.ts";

// 通す・止めるの決まりに反する作りが新しく入ったら落ちる検査（docs/nd-factory/refusal-rules.md の「新しく入ったら落ちる検査」）

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const PATH = "apps/nd-runtime/src/sample.ts";
const EMPTY: Ledger = { known: { unread: {}, redact: {}, cut: {}, premise: {} }, allowed: [] };

const known = (rule: RuleName, count: number): Ledger => ({ ...EMPTY, known: { ...EMPTY.known, [rule]: { [PATH]: count } } });
const check = (text: string, ledger: Ledger = EMPTY) => ruleFindings([{ path: PATH, text }], ledger);

const BAD: readonly (readonly [RuleName, string])[] = [
  ["unread", "const names = await readdir(dir).catch(() => []);"],
  ["unread", "const names = await readdir(dir).catch(() => [] as string[]);"],
  ["unread", "const alive = await isAlive(dir).catch(() => false);"],
  ["unread", "const rows = (await read(dir).catch(() => null)) ?? [];"],
  ["unread", 'try {\n  return await list(dir);\n} catch (error) {\n  // 読めない\n  log.warn("failed", { error });\n  return [];\n}'],
  ["unread", "try { return await has(dir); } catch { return false; }"],
  ["redact", "const what = redact(row.what) as string;"],
  ["redact", "if (isSecretKey(name)) return null;"],
  ["cut", "return rows.slice(0, PLACES_MAX);"],
  ["cut", "return rows.slice(0, LIMITS.maxResults);"],
  ["premise", "// 計画は PC に 1 つである"],
  ["premise", "/** 計画を持つのは、マシンに 1 つだけ */"],
];

const GOOD: readonly (readonly [string, string])[] = [
  ["無いと確かめたときだけ空にする", 'try {\n  return await list(dir);\n} catch (error) {\n  if (codeOf(error) === "ENOENT") return [];\n  throw error;\n}'],
  ["読めないことを null で伝える", "const names = await readdir(dir).catch(() => null);"],
  ["形だけで伏せる", "const what = redactShapes(row.what);"],
  ["残りの数を返す", "return { rows: rows.slice(0, PLACES_MAX), remaining: Math.max(0, rows.length - PLACES_MAX) };"],
  ["文を切る", "return reason.slice(0, REASON_MAX);"],
  ["1 つずつ配る", "// コンテナに 1 つずつ順に渡す"],
  ["コメントの中のコード", "// redact(row) は使わない"],
];

describe("決まりに反する作りの当て方", () => {
  it.each(BAD)("見本の悪いコードを 1 つ足すと落ちる: %s: %s", (rule, text) => {
    expect(check(text)).toEqual([expect.objectContaining({ rule, path: PATH, expected: 0 })]);
  });

  it.each(GOOD)("正しい書き方では落ちない: %s", (_label, text) => {
    expect(check(text)).toEqual([]);
  });
});

describe("覚えた数との照らし合わせ", () => {
  const ONE = "const what = redact(row.what);";

  it("覚えた数のとおりなら落ちず、同じファイルに 1 つ増えると落ちる", () => {
    expect(check(ONE, known("redact", 1))).toEqual([]);
    expect(check(`${ONE}\n${ONE}`, known("redact", 1))).toEqual([{ rule: "redact", path: PATH, lines: [1, 2], expected: 1 }]);
  });

  it("直して減ったら、覚えた数も減らすまで落ちる。ファイルを消したときも同じ", () => {
    expect(check(ONE, known("redact", 2))).toHaveLength(1);
    expect(check("", known("redact", 1))).toHaveLength(1);
    expect(ruleFindings([], known("redact", 1))).toHaveLength(1);
  });

  it("理由を書いて許した分は、覚えた数に足す", () => {
    const allowed = [{ rule: "redact" as const, path: PATH, count: 1, reason: "動作の記録に書く" }];
    expect(check(`${ONE}\n${ONE}`, { ...known("redact", 1), allowed })).toEqual([]);
  });

  it("理由の無い許しは、一覧として読めない", () => {
    const allowed = [{ rule: "redact", path: PATH, count: 1, reason: " " }];
    expect(ledgerForm.safeParse({ ...EMPTY, allowed }).success).toBe(false);
  });
});

describe("落ちたときの文", () => {
  it.each(BAD)("決まりの場所と、直し方と、許す一覧への足し方を出す: %s: %s", (_rule, text) => {
    const report = reportOf(check(text));
    for (const part of ["docs/nd-factory/refusal-rules.md#決まり", `${PATH}: `, "直し方: ", "allowed"]) expect(report).toContain(part);
  });

  it("減ったときは、覚えた数を減らす場所を出す", () => {
    expect(reportOf(check("", known("cut", 1)))).toMatch(/直し方: .*tools\/checks\/refusal-rules\.json の known\.cut/);
  });
});

it("今のリポジトリは、覚えた数のとおり", () => {
  const files = scopedFiles(ROOT);
  expect(files.length).toBeGreaterThan(0);
  const findings = ruleFindings(files, readLedger(ROOT));
  expect(findings, reportOf(findings)).toEqual([]);
});

it("必須の check がまとめる check-static が、検査を条件なしで打つ", () => {
  const { jobs } = parse(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")) as {
    jobs: { "check-static": { steps: { run?: string; if?: string }[] }; check: { needs: string[] } };
  };
  const step = jobs["check-static"].steps.find(({ run }) => run === "node tools/checks/src/refusal-rules.ts");
  expect([step !== undefined, step?.if]).toEqual([true, undefined]);
  expect(jobs.check.needs).toContain("check-static");
});
