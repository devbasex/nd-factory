import { z } from "zod";

// 全体の一覧とシャードの報告（どちらも Playwright の JSON の報告）を、テストの組の単位で突き合わせる。
// テストの組は、幅（プロジェクトの名前）・spec のファイル・describe から題までの並びで 1 つに決まる。行番号は使わない。
// zod だけに依存し、ファイルも終了コードも持たない（読み込みと終了コードは executed-tests-cli.ts）

const TEST = z.object({
  projectName: z.string(),
  status: z.enum(["expected", "unexpected", "flaky", "skipped"]),
  results: z.array(z.object({ duration: z.number() })),
  annotations: z.array(z.object({ type: z.string(), description: z.string().optional() })).optional(),
});
const SPEC = z.object({ title: z.string(), file: z.string(), tests: z.array(TEST) });
const REPORT = z.object({ suites: z.array(z.lazy(() => SUITE)) });
type ReportSuite = { title: string; specs?: z.infer<typeof SPEC>[]; suites?: ReportSuite[] };
const SUITE: z.ZodType<ReportSuite> = z.object({
  title: z.string(),
  specs: z.array(SPEC).optional(),
  suites: z.array(z.lazy(() => SUITE)).optional(),
});

/** test.skip の理由の始まり。API がまだ無い操作のテストは、どの枠でも飛ばしてよい */
const WAITS_FOR_SERVER = "サーバーの側ができるまで出さない";

export type ReportedTest = {
  key: string;
  label: string;
  // 幅を除いたテストの名前
  test: string;
  waitsForServer: boolean;
  ran: boolean;
  ms: number;
  status: "expected" | "unexpected" | "flaky" | "skipped";
};
export type ShardReport = { name: string; tests: readonly ReportedTest[] };
export type Reconciliation = {
  total: number;
  missing: string[];
  duplicated: string[];
  unknown: string[];
  // どの枠でも test.skip で飛ばしたテスト
  neverRan: string[];
  shards: { name: string; count: number; ms: number }[];
  statuses: Record<string, number>;
};

function collectTests(suite: ReportSuite, describes: readonly string[]): ReportedTest[] {
  const found: ReportedTest[] = [];
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests) {
      const parts = [test.projectName, spec.file, ...describes, spec.title];
      found.push({
        key: JSON.stringify(parts),
        label: parts.join(" / "),
        test: parts.slice(1).join(" / "),
        waitsForServer: (test.annotations ?? []).some(({ type, description }) => type === "skip" && description?.startsWith(WAITS_FOR_SERVER) === true),
        ran: test.results.length > 0,
        ms: test.results.reduce((sum, result) => sum + result.duration, 0),
        status: test.status,
      });
    }
  }
  for (const child of suite.suites ?? []) found.push(...collectTests(child, [...describes, child.title]));
  return found;
}

// 最上位の suite の題はファイルの名前なので、題の並びに入れない
export function readReport(report: unknown): ReportedTest[] {
  const parsed = REPORT.parse(report);
  return parsed.suites.flatMap((suite) => collectTests(suite, []));
}

// シャードを走査し、シャードごとの件数・時間、ステータスの件数、実行されたテストの回数を集計する。
// labels には、まだ名前の無い鍵へシャード側の名前を足す
function tallyShards(
  shards: readonly ShardReport[],
  labels: Map<string, string>,
): { executed: Map<string, number>; statuses: Record<string, number>; summaries: Reconciliation["shards"] } {
  const executed = new Map<string, number>();
  const statuses: Record<string, number> = {};
  const summaries = shards.map((shard) => {
    let count = 0;
    let ms = 0;
    for (const test of shard.tests) {
      statuses[test.status] = (statuses[test.status] ?? 0) + 1;
      if (!test.ran) continue;
      count += 1;
      ms += test.ms;
      labels.set(test.key, labels.get(test.key) ?? test.label);
      executed.set(test.key, (executed.get(test.key) ?? 0) + 1);
    }
    return { name: shard.name, count, ms };
  });
  return { executed, statuses, summaries };
}

// 鍵の数を 1 足す
function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

// どの枠でも飛ばしたテスト。幅の test.skip が、その幅の枠で打つ spec の一覧（playwright.config.ts の NARROW_SPECS）と食い違うと出る
function neverRanTests(shards: readonly ShardReport[]): string[] {
  const tests = shards.flatMap((shard) => shard.tests).filter((test) => test.ran);
  const done = new Set(tests.filter((test) => test.status !== "skipped" || test.waitsForServer).map((test) => test.test));
  return [...new Set(tests.map((test) => test.test))].filter((name) => !done.has(name));
}

export function reconcileExecuted(listed: readonly ReportedTest[], shards: readonly ShardReport[]): Reconciliation {
  const labels = new Map<string, string>();
  const inList = new Map<string, number>();
  for (const test of listed) {
    labels.set(test.key, test.label);
    increment(inList, test.key);
  }
  const { executed, statuses, summaries } = tallyShards(shards, labels);
  const label = (key: string) => labels.get(key) ?? key;
  const missing = [...inList.keys()].filter((key) => !executed.has(key)).map(label);
  const unknown = [...executed.keys()].filter((key) => !inList.has(key)).map(label);
  const duplicated = [...new Set([...inList.keys(), ...executed.keys()])]
    .filter((key) => (inList.get(key) ?? 0) > 1 || (executed.get(key) ?? 0) > 1)
    .map(label);
  return { total: listed.length, missing, duplicated, unknown, neverRan: neverRanTests(shards), shards: summaries, statuses };
}

export function problemsOf(result: Reconciliation): string[] {
  const problems: string[] = [];
  if (result.total === 0) problems.push("全体の一覧が 0 件");
  const group = (head: string, labels: readonly string[]) => {
    if (labels.length > 0) problems.push([`${head} ${labels.length} 件:`, ...labels.map((l) => `  ${l}`)].join("\n"));
  };
  group("実行されなかったテスト", result.missing);
  group("重複したテスト", result.duplicated);
  group("全体の一覧に無いテスト", result.unknown);
  group("どの枠でも飛ばしたテスト（playwright.config.ts の NARROW_SPECS に spec を足す）", result.neverRan);
  return problems;
}
