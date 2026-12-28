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
const file = (...specs: Spec[]): Suite => ({ title: "a.spec.ts", specs: [], suites: [{ title: "フロント", specs }] });

const WIDTHS = ["phone", "tablet", "desktop"];
const listed = readReport(report(file(spec("一", WIDTHS, false), spec("二", WIDTHS, false))));
const shardOf = (name: string, ...specs: Spec[]): ShardReport => ({ name, tests: readReport(report(file(...specs))) });

describe("readReport", () => {
  it("幅 3 つ × 題で組になり、describe の入れ子の題が順に並ぶ", () => {
    expect(listed).toHaveLength(6);
    expect(listed[0]?.key).toBe(JSON.stringify(["phone", "a.spec.ts", "フロント", "一"]));
    expect(listed[0]?.label).toBe("phone / a.spec.ts / フロント / 一");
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
    expect(result.missing).toEqual(["tablet / a.spec.ts / フロント / 二"]);
    expect(result.duplicated).toEqual(["phone / a.spec.ts / フロント / 二"]);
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
    expect(reconcileExecuted(dup, full()).duplicated).toEqual(["phone / a.spec.ts / フロント / 一"]);
  });

  it("どの枠でも飛ばしたテストは失敗にし、1 つの枠で動いたものと、API がまだ無いので飛ばすものは失敗にしない", () => {
    const skipped = (title: string, projects: readonly string[], reason: string): Spec => {
      const made = spec(title, projects, true, "skipped");
      return { ...made, tests: made.tests.map((test) => ({ ...test, annotations: [{ type: "skip", description: reason }] })) };
    };
    const narrowOnly = skipped("一", ["desktop"], "スマートフォンの幅だけで見る");
    const neverRan = (...specs: Spec[]) => reconcileExecuted([], [shardOf("s1", narrowOnly), shardOf("s2", ...specs)]).neverRan;
    expect(neverRan()).toEqual(["a.spec.ts / フロント / 一"]);
    expect(neverRan(spec("一", ["phone"]))).toEqual([]);
    expect(neverRan(spec("一", ["phone"]), skipped("二", WIDTHS, "サーバーの側ができるまで出さない（#11）"))).toEqual([]);
    expect(problemsOf(reconcileExecuted(listed.slice(0, 1), [shardOf("s", skipped("一", ["phone"], "PC の幅だけで見る"))]))).toEqual([
      expect.stringMatching(/^どの枠でも飛ばしたテスト.* 1 件:\n {2}a\.spec\.ts \/ フロント \/ 一$/),
    ]);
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

describe("reconcileExecuted のシャードの走査と集計", () => {
  // ReportedTest を直に組み、走査と集計（件数・秒・内訳・ラベル・順序）の振る舞いを固定する
  const t = (key: string, over: Partial<ReportedTest> = {}): ReportedTest => ({ key, label: `L:${key}`, test: key, waitsForServer: false, ran: true, ms: 1, status: "expected", ...over });

  it("ran が偽のテストは内訳には数えるが、件数・秒・実行には数えない", () => {
    const result = reconcileExecuted([t("a"), t("b")], [{ name: "s", tests: [t("a", { ms: 7 }), t("b", { ran: false, ms: 100, status: "skipped" })] }]);
    expect(result.shards).toEqual([{ name: "s", count: 1, ms: 7 }]);
    expect(result.statuses).toEqual({ expected: 1, skipped: 1 });
    expect(result.missing).toEqual(["L:b"]);
  });

  it("シャードは渡した順に並び、空のシャードと同じ名前のシャードもそのまま 1 行ずつ出る", () => {
    const result = reconcileExecuted([t("a"), t("b")], [
      { name: "z", tests: [t("b", { ms: 3 })] },
      { name: "empty", tests: [] },
      { name: "z", tests: [t("a", { ms: 4 })] },
    ]);
    expect(result.shards).toEqual([
      { name: "z", count: 1, ms: 3 },
      { name: "empty", count: 0, ms: 0 },
      { name: "z", count: 1, ms: 4 },
    ]);
    expect(result.duplicated).toEqual([]);
  });

  it("シャードが無ければ shards は空、statuses は空のオブジェクト", () => {
    const result = reconcileExecuted([t("a")], []);
    expect(result).toEqual({ total: 1, missing: ["L:a"], duplicated: [], unknown: [], neverRan: [], shards: [], statuses: {} });
  });

  it("内訳は 4 種のステータスを最初に出た順のキーで数える", () => {
    const tests = [t("a", { status: "flaky" }), t("b", { status: "unexpected" }), t("c", { status: "flaky", ran: false }), t("d", { status: "skipped" }), t("e")];
    const result = reconcileExecuted([], [{ name: "s", tests }]);
    expect(result.statuses).toEqual({ flaky: 2, unexpected: 1, skipped: 1, expected: 1 });
    expect(Object.keys(result.statuses)).toEqual(["flaky", "unexpected", "skipped", "expected"]);
  });

  it("別々のシャードで同じ組が走ると重複に出る", () => {
    const result = reconcileExecuted([t("a")], [{ name: "s1", tests: [t("a")] }, { name: "s2", tests: [t("a")] }]);
    expect(result.duplicated).toEqual(["L:a"]);
    expect(result.missing).toEqual([]);
  });

  it("ラベルは一覧のものを優先し、一覧に無い組は最初に出たシャードのラベルを使う", () => {
    const result = reconcileExecuted([t("a", { label: "一覧" }), t("a", { label: "一覧2" })], [
      { name: "s1", tests: [t("a", { label: "シャード" }), t("x", { label: "最初" })] },
      { name: "s2", tests: [t("x", { label: "後" })] },
    ]);
    // 一覧の中では後のラベルで上書きされる
    expect(result.duplicated).toEqual(["一覧2", "最初"]);
    expect(result.unknown).toEqual(["最初"]);
  });

  it("ran が偽の組はラベルの登録に使わず、後のシャードで走った時のラベルが出る", () => {
    const result = reconcileExecuted([], [
      { name: "s1", tests: [t("x", { ran: false, label: "未実行" })] },
      { name: "s2", tests: [t("x", { label: "実行" })] },
    ]);
    expect(result.unknown).toEqual(["実行"]);
    expect(result.duplicated).toEqual([]);
  });

  it("missing は一覧の順、unknown は実行の順、duplicated は一覧のキーの後に実行だけのキーの順", () => {
    const listedTests = [t("c"), t("a"), t("b"), t("a"), t("d")];
    const result = reconcileExecuted(listedTests, [
      { name: "s1", tests: [t("z"), t("b"), t("z")] },
      { name: "s2", tests: [t("y"), t("b"), t("y")] },
    ]);
    expect(result.total).toBe(5);
    expect(result.missing).toEqual(["L:c", "L:a", "L:d"]);
    expect(result.unknown).toEqual(["L:z", "L:y"]);
    expect(result.duplicated).toEqual(["L:a", "L:b", "L:z", "L:y"]);
    expect(result.shards).toEqual([{ name: "s1", count: 3, ms: 3 }, { name: "s2", count: 3, ms: 3 }]);
    expect(result.statuses).toEqual({ expected: 6 });
  });

  it("入力の配列を書き換えない", () => {
    const listedTests = [t("a")];
    const shards: ShardReport[] = [{ name: "s", tests: [t("a"), t("b", { ran: false })] }];
    const before = JSON.stringify({ listedTests, shards });
    reconcileExecuted(listedTests, shards);
    expect(JSON.stringify({ listedTests, shards })).toBe(before);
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
