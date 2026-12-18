import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FullConfig } from "@playwright/test";
import { BUDGET_SCENES } from "./budget-scenes.ts";
import { RUN_FILE, type RunInfo, SCHEDULED_FILE, type Scheduled, TIMINGS_DIR, TIMINGS_FILE, type TimingRecord } from "./timings-files.ts";

// 全体の終わり（globalTeardown）と全 shard を集めるジョブが、ワーカーごとの待ち時間の記録を 1 つにまとめ、
// 手数の目標の場面と幅の組が足りなければ失敗にする。Playwright は globalTeardown を全部の spec の後に打つので、
// spec の中ではまとめた記録を確かめられない

export type MergeOptions = {
  dirs: readonly string[];
  // current は今回の実行の ID（環境変数 ND_TIMINGS_RUN）のファイルだけ、ciRun はその CI 全体の値のファイルだけを読む
  runIds: "current" | { ciRun: string };
  // all は BUDGET_SCENES× projects のすべて、scheduled はレポーターが書いた受け持った組を求める
  required: "all" | "scheduled";
  projects: readonly string[];
  // まとめた記録の書き先。既定は test-results/timings.json
  out?: string;
};

const pairKey = (project: string, scene: string) => `${project} / ${scene}`;

async function jsonFiles(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names.filter((name) => name.endsWith(".json")).map((name) => join(dir, name));
}

async function readJson<T>(file: string): Promise<T | null> {
  const text = await readFile(file, "utf8").catch(() => null);
  return text === null ? null : (JSON.parse(text) as T);
}

export async function mergeTimings(o: MergeOptions): Promise<void> {
  const current = process.env["ND_TIMINGS_RUN"];
  if (o.runIds === "current" && (current === undefined || current === "")) {
    throw new Error("今回の実行の ID（ND_TIMINGS_RUN）が無い。globalSetup の timings-setup.ts を通す");
  }
  const runIds = o.runIds;
  const mine = (v: { run: string; ciRun: string | null }) => (runIds === "current" ? v.run === current : v.ciRun === runIds.ciRun);

  const records: TimingRecord[] = [];
  const runs: RunInfo[] = [];
  const scheduled: Scheduled["pairs"] = [];
  for (const dir of o.dirs) {
    for (const file of await jsonFiles(dir)) {
      if (file.endsWith(`/${RUN_FILE}`)) {
        const run = await readJson<RunInfo>(file);
        if (run !== null && mine(run)) runs.push(run);
      } else if (file.endsWith(`/${SCHEDULED_FILE}`)) {
        // 受け持った組は、今回の実行の partial の範囲にだけ使う
        const s = await readJson<Scheduled>(file);
        if (s !== null && runIds === "current" && s.run === current) scheduled.push(...s.pairs);
      } else {
        records.push(...((await readJson<TimingRecord[]>(file)) ?? []).filter(mine));
      }
    }
  }
  const merged = records.map(({ project, scene, ms, setting, run, ciRun, shard }) => ({ project, scene, ms, setting, run, ciRun, shard }));
  await writeFile(o.out ?? TIMINGS_FILE, `${JSON.stringify(merged, null, 2)}\n`);

  const have = new Set(records.map((r) => pairKey(r.project, r.scene)));
  const want =
    o.required === "all"
      ? o.projects.flatMap((project) => BUDGET_SCENES.map((scene) => pairKey(project, scene.name)))
      : scheduled.map((pair) => pairKey(pair.project, pair.scene));
  const missing = [...new Set(want)].filter((key) => !have.has(key));
  const problems: string[] = [];
  if (missing.length > 0) problems.push(`足りない場面と幅: ${missing.join("、")}`);
  if (runIds !== "current") problems.push(...shardProblems(runs));
  if (problems.length > 0) throw new Error(`待ち時間の記録が足りない。${problems.join("。")}`);
}

// 全 shard を集めるときは、同じ CI 全体の値の run.json が 1 から総数まですべてそろうことを求める
function shardProblems(runs: readonly RunInfo[]): string[] {
  const totals = new Set(runs.flatMap((run) => (run.shard === null ? [] : [run.shard.total])));
  if (runs.length === 0 || totals.size !== 1 || runs.some((run) => run.shard === null)) {
    return ["shard の番号と総数を持つ実行の記録がそろわない"];
  }
  const total = [...totals][0] ?? 0;
  const seen = new Set(runs.map((run) => run.shard?.current));
  const lost = Array.from({ length: total }, (_, i) => i + 1).filter((n) => !seen.has(n));
  return lost.length === 0 ? [] : [`足りない shard: ${lost.map((n) => `${n}/${total}`).join("、")}`];
}

type TeardownOptions = { dir: string; out: string };

/** run.json の範囲を読み、範囲の指定の誤りを落としてから、今回の実行の記録をまとめる */
export async function teardownIn(config: Pick<FullConfig, "shard" | "projects">, o: TeardownOptions): Promise<void> {
  const run = await readJson<RunInfo>(join(o.dir, RUN_FILE));
  if (run === null) throw new Error("run.json が無い。globalSetup の timings-setup.ts を通す");
  if (run.scope === "full" && (config.shard !== null || run.shard !== null || run.filters.length > 0)) {
    throw new Error(`絞った実行は ND_TIMINGS_SCOPE=partial を付ける（${[...(config.shard === null ? [] : ["--shard"]), ...run.filters].join("・")}）`);
  }
  await mergeTimings({
    dirs: [o.dir],
    runIds: "current",
    required: run.scope === "full" ? "all" : "scheduled",
    projects: budgetProjects(config.projects),
    out: o.out,
  });
}

/** 手数の目標の場面を打つ幅の名前。metadata.budgetScenes が false の枠（スマートフォンの機種の枠）は、場面を打たないので数えない */
export function budgetProjects(projects: readonly { name?: string; metadata?: Record<string, unknown> }[]): string[] {
  return projects.flatMap((project) => (project.name === undefined || project.metadata?.["budgetScenes"] === false ? [] : [project.name]));
}

// globalTeardown の既定の書き出し。Playwright は FullConfig を渡して呼ぶ
export default async function teardown(config: FullConfig): Promise<void> {
  await teardownIn(config, { dir: TIMINGS_DIR, out: TIMINGS_FILE });
}
