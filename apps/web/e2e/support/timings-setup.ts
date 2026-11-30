import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FullConfig } from "@playwright/test";
import { RUN_FILE, type RunInfo, TIMINGS_DIR, TIMINGS_FILE, type TimingsScope } from "./timings-files.ts";

// 全体の始め（globalSetup）。前の実行の待ち時間の記録を消し、今回の実行の ID を環境変数に置き、
// 確かめる範囲（ND_TIMINGS_SCOPE）・shard・CLI の絞りを run.json に書く

// 値を 1 つ取る Playwright の CLI の選択肢。値をファイルの指定と読み違えないために飛ばす
const TAKES_VALUE = new Set([
  "-c",
  "--config",
  "--project",
  "-g",
  "--grep",
  "--grep-invert",
  "--reporter",
  "-j",
  "--workers",
  "--shard",
  "--timeout",
  "--global-timeout",
  "--retries",
  "--repeat-each",
  "--max-failures",
  "--output",
  "--trace",
  "--tsconfig",
  "--browser",
  "--test-list",
  "--test-list-invert",
  "--update-source-method",
]);

const FILTERS = new Set(["--last-failed", "--project", "-g", "--grep", "--grep-invert", "--test-list", "--test-list-invert", "--only-changed"]);

/** CLI の引数（process.argv）から、打つテストを絞る指定を拾う。ファイルの指定は "files" で返す */
export function cliFilters(argv: readonly string[]): string[] {
  const at = argv.indexOf("test");
  const args = at < 0 ? [] : argv.slice(at + 1);
  const found = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") continue;
    if (!arg.startsWith("-")) {
      found.add("files");
      continue;
    }
    const name = arg.split("=")[0] ?? arg;
    if (FILTERS.has(name)) found.add(name);
    if (TAKES_VALUE.has(name) && !arg.includes("=")) i += 1;
  }
  return [...found];
}

function scopeOf(value: string | undefined): TimingsScope {
  if (value === undefined || value === "" || value === "full") return "full";
  if (value === "partial") return "partial";
  throw new Error(`ND_TIMINGS_SCOPE は full か partial にする: ${value}`);
}

type PrepareOptions = { dir: string; out: string; env: NodeJS.ProcessEnv; argv: readonly string[] };

/** 記録の置き場を作り直し、run.json を書いて返す。今回の実行の ID は env.ND_TIMINGS_RUN に置く */
export async function prepareTimings(config: Pick<FullConfig, "shard">, o: PrepareOptions): Promise<RunInfo> {
  const scope = scopeOf(o.env["ND_TIMINGS_SCOPE"]);
  await rm(o.dir, { recursive: true, force: true });
  await rm(o.out, { force: true });
  await mkdir(o.dir, { recursive: true });
  const ciRun = o.env["ND_TIMINGS_CI_RUN"];
  const info: RunInfo = {
    run: randomUUID(),
    ciRun: ciRun === undefined || ciRun === "" ? null : ciRun,
    scope,
    shard: config.shard,
    filters: cliFilters(o.argv),
  };
  o.env["ND_TIMINGS_RUN"] = info.run;
  await writeFile(join(o.dir, RUN_FILE), `${JSON.stringify(info, null, 2)}\n`);
  return info;
}

// globalSetup は全部のワーカーより先に、同じプロセスで打たれる。ここで置いた環境変数はワーカーへ渡る
export default async function clearTimings(config: FullConfig): Promise<void> {
  await prepareTimings(config, { dir: TIMINGS_DIR, out: TIMINGS_FILE, env: process.env, argv: process.argv });
}
