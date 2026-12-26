import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { problemsOf, readReport, reconcileExecuted, type Reconciliation, type ReportedTest } from "./executed-tests.ts";

// まとめのジョブの入口。全体の一覧（playwright test --list --reporter=json）と、シャードごとの報告を突き合わせる。
// 使い方: node e2e/support/executed-tests-cli.ts --list <一覧の JSON> --report <報告の JSON>…
// 終了コード: 0 一致、1 抜け・重複・一覧に無いテスト・どの枠でも飛ばしたテスト・全体が 0 件、2 引数の誤り・読めない・形の違い

const USAGE = "使い方: executed-tests-cli --list <一覧の JSON> --report <報告の JSON>…";

type Args = { list: string; reports: string[] };

function parse(argv: readonly string[]): Args | string {
  let list: string | undefined;
  const reports: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--list") {
      if (list !== undefined) return "--list が 2 回ある";
      list = argv[++i];
      if (list === undefined || list.startsWith("--")) return "--list の値が無い";
    } else if (arg === "--report") {
      while (i + 1 < argv.length && !(argv[i + 1] ?? "").startsWith("--")) reports.push(argv[++i] ?? "");
    } else return `知らない引数: ${arg}`;
  }
  if (list === undefined) return "--list が無い";
  if (reports.length === 0) return "--report が無い";
  return { list, reports };
}

async function loadReport(file: string): Promise<ReportedTest[]> {
  try {
    return readReport(JSON.parse(await readFile(file, "utf8")));
  } catch (cause) {
    throw new Error(`${file} を読めない: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

function summaryLines(result: Reconciliation): string[] {
  const statuses = Object.entries(result.statuses).map(([status, count]) => `${status} ${count}`).join("・");
  return [
    `全体の件数: ${result.total}`,
    `内訳: ${statuses === "" ? "無し" : statuses}`,
    ...result.shards.map((shard) => `${shard.name}: ${shard.count} 件・${(shard.ms / 1000).toFixed(1)} 秒`),
  ];
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = parse(argv);
  if (typeof args === "string") {
    console.error(`${args}。${USAGE}`);
    return 2;
  }
  let result: Reconciliation;
  try {
    const listed = await loadReport(args.list);
    const shards = await Promise.all(args.reports.map(async (name) => ({ name, tests: await loadReport(name) })));
    result = reconcileExecuted(listed, shards);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 2;
  }
  console.log(summaryLines(result).join("\n"));
  const problems = problemsOf(result);
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    return 1;
  }
  return 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
