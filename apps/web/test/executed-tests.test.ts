// @vitest-environment node
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../e2e/support/executed-tests-cli.ts";
import { problemsOf, readReport, reconcileExecuted, type ReportedTest, type ShardReport } from "../e2e/support/executed-tests.ts";

// 全体の一覧とシャードの報告を、テストの組（幅・spec のファイル・describe から題まで）の単位で突き合わせる（#310 の受け入れ条件 5・6）。
// 報告は、テストの中で組む作り物の値を使う

type Spec = { title: string; file: string; tests: { projectName: string; status: string; results: { duration: number }[] }[] };
type Suite = { title: string; specs: Spec[]; suites?: Suite[] };

const spec = (title: string, projects: readonly string[], ran = true, status = "expected"): Spec => ({
  title,
  file: "a.spec.ts",
  tests: projects.map((projectName) => ({ projectName, status, results: ran ? [{ duration: 10 }] : [] })),
});
const report = (...suites: Suite[]) => ({ suites });
const file = (...specs: Spec[]): Suite => ({ title: "a.spec.ts", specs: [], suites: [{ title: "画面", specs }] });

const WIDTHS = ["phone", "tablet", "desktop"];
const listed = readReport(report(file(spec("一", WIDTHS, false), spec("二", WIDTHS, false))));
const shardOf = (name: string, ...specs: Spec[]): ShardReport => ({ name, tests: readReport(report(file(...specs))) });

describe("readReport", () => {
  it("幅 3 つ × 題で組になり、describe の入れ子の題が順に並ぶ", () => {
    expect(listed).toHaveLength(6);
    expect(listed[0]?.key).toBe(JSON.stringify(["phone", "a.spec.ts", "画面", "一"]));
    expect(listed[0]?.label).toBe("phone / a.spec.ts / 画面 / 一");
  });

  it("結果が 1 件のスキップは ran が真、結果が 0 件は偽。秒は結果の合計", () => {
    const [skipped] = readReport(report(file(spec("一", ["phone"], true, "skipped"))));
    expect(skipped).toMatchObject({ ran: true, ms: 10, status: "skipped" });
    expect(listed[0]?.ran).toBe(false);
  });

  it("鍵の無い suite を許し、形の違う報告は例外にする", () => {
    expect(readReport({ suites: [{ title: "x.spec.ts", specs: [] }] })).toEqual([]);
    expect(() => readReport({})).toThrow();
    expect(() => readReport(report({ title: "f", specs: [{ title: "t", file: "f", tests: [{ status: "expected", results: [] }] }] } as never))).toThrow();
  });
});

describe("reconcileExecuted / problemsOf", () => {
  const full = (): ShardReport[] => [
    shardOf("s1", spec("一", ["phone", "tablet"]), spec("二", ["phone"])),
    shardOf("s2", spec("一", ["desktop"]), spec("二", ["tablet", "desktop"])),
  ];

  it("過不足が無ければ一致で、シャードごとの件数と秒と内訳が合う", () => {
    const result = reconcileExecuted(listed, full());
    expect(result).toMatchObject({ total: 6, missing: [], duplicated: [], unknown: [] });
    expect(result.shards).toEqual([{ name: "s1", count: 3, ms: 30 }, { name: "s2", count: 3, ms: 30 }]);
    expect(result.statuses).toEqual({ expected: 6 });
    expect(problemsOf(result)).toEqual([]);
  });

  it("1 件抜いて別の 1 件を重ねると（合計は同じ）、抜けと重複の両方に出る", () => {
    const swapped = [shardOf("s1", spec("一", ["phone", "tablet"]), spec("二", ["phone", "phone"])), shardOf("s2", spec("一", ["desktop"]), spec("二", ["desktop"]))];
    const result = reconcileExecuted(listed, swapped);
    expect(result.missing).toEqual(["tablet / a.spec.ts / 画面 / 二"]);
    expect(result.duplicated).toEqual(["phone / a.spec.ts / 画面 / 二"]);
    expect(problemsOf(result)).toHaveLength(2);
  });

  it("幅だけが違う組と describe だけが違う組は、別の組とみなす", () => {
    const widthOnly = reconcileExecuted(listed, [shardOf("s", spec("一", ["phone"]))]);
    expect(widthOnly.missing).toHaveLength(5);
    const other: ShardReport = { name: "d", tests: readReport(report({ title: "a.spec.ts", specs: [], suites: [{ title: "別", specs: [spec("一", ["phone"])] }] })) };
    expect(reconcileExecuted(listed, [other]).unknown).toEqual(["phone / a.spec.ts / 別 / 一"]);
  });

  it("スキップしたテストは実行に数え、再試行で結果が 2 件でも 1 件と数える", () => {
    const retried = spec("一", ["phone"]);
    retried.tests[0]?.results.push({ duration: 5 });
    const result = reconcileExecuted(listed, [shardOf("s", retried, spec("一", ["tablet", "desktop"], true, "skipped"), spec("二", WIDTHS))]);
    expect(result.shards[0]).toEqual({ name: "s", count: 6, ms: 65 });
    expect(result.statuses).toEqual({ expected: 4, skipped: 2 });
    expect(problemsOf(result)).toEqual([]);
  });

  it("一覧の中の重なりと、同じシャードの中の重なりも重複に数える", () => {
    const dup = [...listed, listed[0] as ReportedTest];
    expect(reconcileExecuted(dup, full()).duplicated).toEqual(["phone / a.spec.ts / 画面 / 一"]);
  });

  it("全体が 0 件なら、シャードも 0 件でも失敗にする", () => {
    expect(problemsOf(reconcileExecuted([], []))).toEqual(["全体の一覧が 0 件"]);
  });

  it("4 つの条件を同時に満たすと、4 つの文が返る", () => {
    const result = reconcileExecuted([], [shardOf("s", spec("一", ["phone", "phone"]))]);
    expect(problemsOf(result).join("\n")).toContain("全体の一覧が 0 件");
    expect(problemsOf(result).join("\n")).toContain("重複したテスト 1 件:");
    expect(problemsOf(result).join("\n")).toContain("全体の一覧に無いテスト 1 件:");
    const some = reconcileExecuted(listed, []);
    expect(problemsOf(some)[0]).toMatch(/^実行されなかったテスト 6 件:/);
  });
});

describe("main", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "executed-"));
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });
  const put = async (name: string, value: unknown) => {
    const path = join(dir, name);
    await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
    return path;
  };
  const listFile = () => put("list.json", report(file(spec("一", WIDTHS, false))));

  it("一致なら 0、抜けがあれば 1", async () => {
    const list = await listFile();
    const all = await put("r1.json", report(file(spec("一", WIDTHS))));
    expect(await main(["--list", list, "--report", all])).toBe(0);
    const part = await put("r2.json", report(file(spec("一", ["phone"]))));
    expect(await main(["--list", list, "--report", part])).toBe(1);
  });

  it("引数の誤り・読めないファイル・JSON でない・形の違いは 2", async () => {
    const list = await listFile();
    const bad = await put("bad.json", "{");
    const shape = await put("shape.json", {});
    expect(await main(["--list", list])).toBe(2);
    expect(await main(["--report", list])).toBe(2);
    expect(await main(["--list", list, "--list", list, "--report", list])).toBe(2);
    expect(await main(["--list", list, "--report", join(dir, "none.json")])).toBe(2);
    expect(await main(["--list", list, "--report", bad])).toBe(2);
    expect(await main(["--list", list, "--report", shape])).toBe(2);
    expect(await main(["--list", list, "--report", list, "--zzz"])).toBe(2);
  });

  it("全体が 0 件なら 1", async () => {
    const empty = await put("empty.json", { suites: [] });
    expect(await main(["--list", empty, "--report", empty])).toBe(1);
  });
});
