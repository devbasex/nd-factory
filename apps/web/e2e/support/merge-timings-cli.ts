import { pathToFileURL } from "node:url";
import config from "../../playwright.config.ts";
import { mergeTimings } from "./merge-timings.ts";

// 全 shard を集めるジョブの入口。各 shard の成果物（test-results/timings/）を取り込んだディレクトリを受け、
// 同じ CI 全体の値の記録をまとめ、BUDGET_SCENES × 3 つの幅と、すべての shard がそろうことを確かめる。
// 使い方: node e2e/support/merge-timings-cli.ts --all --ci-run <値> --dir <ディレクトリ>… [--out <まとめた記録の書き先>]

const USAGE = "使い方: merge-timings-cli --all --ci-run <値> --dir <ディレクトリ>… [--out <ファイル>]";

type Args = { ciRun: string; dirs: string[]; out?: string };

function parse(argv: readonly string[]): Args | string {
  let all = false;
  let ciRun: string | undefined;
  let out: string | undefined;
  const dirs: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--all") all = true;
    else if (arg === "--ci-run") ciRun = argv[++i];
    else if (arg === "--out") out = argv[++i];
    else if (arg === "--dir") {
      // --dir の後ろは、次の選択肢までをすべてディレクトリとして受ける
      while (i + 1 < argv.length && !(argv[i + 1] ?? "").startsWith("--")) dirs.push(argv[++i] ?? "");
    } else return `知らない引数: ${arg}`;
  }
  if (!all) return "--all が無い";
  if (ciRun === undefined || ciRun === "") return "--ci-run の値が無い";
  if (dirs.length === 0) return "--dir が無い";
  return out === undefined ? { ciRun, dirs } : { ciRun, dirs, out };
}

export async function main(argv: readonly string[]): Promise<number> {
  const args = parse(argv);
  if (typeof args === "string") {
    console.error(`${args}。${USAGE}`);
    return 2;
  }
  const projects = (config.projects ?? []).flatMap((project) => (project.name === undefined ? [] : [project.name]));
  try {
    await mergeTimings({ dirs: args.dirs, runIds: { ciRun: args.ciRun }, required: "all", projects, ...(args.out === undefined ? {} : { out: args.out }) });
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
