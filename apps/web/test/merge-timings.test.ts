// @vitest-environment node
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FullConfig, Suite, TestCase } from "@playwright/test/reporter";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import config from "../playwright.config.ts";
import { BUDGET_SCENES, deferredOf, RECORDED_SCENES, SCENE_ANNOTATION } from "../e2e/support/budget-scenes.ts";
import { assertBudget, NETWORK_4G, recordTiming } from "../e2e/support/measure.ts";
import { main } from "../e2e/support/merge-timings-cli.ts";
import teardown, { mergeTimings, teardownIn } from "../e2e/support/merge-timings.ts";
import { RUN_FILE, type RunInfo, SCHEDULED_FILE, type Shard, type TimingRecord } from "../e2e/support/timings-files.ts";
import TimingsReporter from "../e2e/support/timings-reporter.ts";
import clearTimings, { cliFilters, prepareTimings } from "../e2e/support/timings-setup.ts";

// 手数の目標の待ち時間の記録を、ワーカーごとのファイルから 1 つにまとめ、場面と幅の不足で落とす（#28 の受け入れ条件 22）。
// 作り物の記録のファイルを一時のディレクトリに置いて呼ぶ

const PROJECTS = ["phone", "tablet", "desktop"] as const;
const SCENES = BUDGET_SCENES.map((scene) => scene.name);

let root: string;
let dir: string;
let out: string;
const savedRun = process.env["ND_TIMINGS_RUN"];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "timings-"));
  dir = join(root, "timings");
  out = join(root, "timings.json");
  await mkdir(dir, { recursive: true });
  process.env["ND_TIMINGS_RUN"] = "run-now";
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  if (savedRun === undefined) delete process.env["ND_TIMINGS_RUN"];
  else process.env["ND_TIMINGS_RUN"] = savedRun;
});

type RecordOpts = { run?: string; ciRun?: string | null; shard?: Shard | null; worker?: number };

function rec(project: string, scene: string, o: RecordOpts = {}): TimingRecord {
  return {
    run: o.run ?? "run-now",
    ciRun: o.ciRun ?? null,
    shard: o.shard ?? null,
    project,
    worker: o.worker ?? 0,
    scene,
    ms: 1234,
    setting: NETWORK_4G,
  };
}

async function put(at: string, name: string, value: unknown): Promise<void> {
  await mkdir(at, { recursive: true });
  await writeFile(join(at, name), JSON.stringify(value));
}

// 幅ごとのワーカーのファイルに、場面を書く
async function putWorkers(at: string, scenes: readonly string[], o: RecordOpts = {}, projects: readonly string[] = PROJECTS) {
  for (const project of projects) {
    await put(at, `${project}-${o.worker ?? 0}.json`, scenes.map((scene) => rec(project, scene, o)));
  }
}

const runInfo = (o: Partial<RunInfo> = {}): RunInfo => ({ run: "run-now", ciRun: null, scope: "full", shard: null, filters: [], ...o });

const merge = (o: Partial<Parameters<typeof mergeTimings>[0]> = {}) =>
  mergeTimings({ dirs: [dir], runIds: "current", required: "all", projects: PROJECTS, out, ...o });

const merged = async () => JSON.parse(await readFile(out, "utf8")) as { project: string; scene: string }[];

describe("BUDGET_SCENES", () => {
  it("手数の目標の表の 10 行を、重ならない名前で持つ", () => {
    expect(SCENES).toHaveLength(10);
    expect(new Set(SCENES).size).toBe(10);
  });
});

describe("mergeTimings", () => {
  it("3 つの幅のワーカーのファイルを 1 つにまとめ、10 場面がどの幅にもあれば通る", async () => {
    // 1 つの幅を 2 つのワーカーに分けて書く
    await putWorkers(dir, SCENES.slice(0, 6), { worker: 0 });
    await putWorkers(dir, SCENES.slice(6), { worker: 1 });
    await merge();
    const rows = await merged();
    expect(rows).toHaveLength(30);
    for (const project of PROJECTS) {
      expect(new Set(rows.filter((r) => r.project === project).map((r) => r.scene))).toEqual(new Set(SCENES));
    }
  });

  it("ワーカーが 1 つでも通る", async () => {
    await putWorkers(dir, SCENES);
    await expect(merge()).resolves.toBeUndefined();
  });

  it("記録が無いと、まとめた記録を書いた後に例外を投げる", async () => {
    await expect(merge()).rejects.toThrow("足りない場面と幅");
    expect(await merged()).toEqual([]);
  });

  it("full で場面が 1 つ欠けると、欠けた場面と幅を出して例外を投げる", async () => {
    await putWorkers(dir, SCENES);
    await put(dir, "desktop-0.json", SCENES.slice(1).map((scene) => rec("desktop", scene)));
    await expect(merge()).rejects.toThrow(`desktop / ${SCENES[0]}`);
  });

  it("full では、受け持った組から注記を 1 つ消して 29 組になっても、30 組を求めて例外を投げる", async () => {
    const pairs = PROJECTS.flatMap((project) => SCENES.map((scene) => ({ project, scene }))).slice(1);
    await put(dir, SCHEDULED_FILE, { run: "run-now", pairs });
    await putWorkers(dir, SCENES);
    await put(dir, "phone-0.json", SCENES.slice(1).map((scene) => rec("phone", scene)));
    await expect(merge({ required: "all" })).rejects.toThrow(`phone / ${SCENES[0]}`);
  });

  it("前の実行の ID のファイルを数えない", async () => {
    await putWorkers(dir, SCENES, { run: "run-before" });
    await expect(merge()).rejects.toThrow("足りない場面と幅");
    expect(await merged()).toEqual([]);
  });

  it("partial は、受け持った組（--shard=1/2 の分）だけの記録がそろえば通る", async () => {
    const mine = SCENES.slice(0, 5);
    await put(dir, SCHEDULED_FILE, { run: "run-now", pairs: PROJECTS.flatMap((project) => mine.map((scene) => ({ project, scene }))) });
    await putWorkers(dir, mine);
    await expect(merge({ required: "scheduled" })).resolves.toBeUndefined();
  });

  it("partial は、1 つの幅だけの打ち直しで、その幅の記録がそろえば通る", async () => {
    await put(dir, SCHEDULED_FILE, { run: "run-now", pairs: SCENES.map((scene) => ({ project: "tablet", scene })) });
    await putWorkers(dir, SCENES, {}, ["tablet"]);
    await expect(merge({ required: "scheduled" })).resolves.toBeUndefined();
  });

  it("partial でも、受け持った組の記録が欠けると例外を投げる", async () => {
    await put(dir, SCHEDULED_FILE, { run: "run-now", pairs: [{ project: "phone", scene: SCENES[0] }] });
    await expect(merge({ required: "scheduled" })).rejects.toThrow(`phone / ${SCENES[0]}`);
  });

  it("今回の実行の ID が無ければ例外を投げる", async () => {
    delete process.env["ND_TIMINGS_RUN"];
    await expect(merge()).rejects.toThrow("ND_TIMINGS_RUN");
  });
});

describe("teardown", () => {
  const fullConfig = (shard: Shard | null = null) => ({ shard, projects: PROJECTS.map((name) => ({ name })) }) as unknown as FullConfig;

  it("playwright.config.ts の globalSetup と globalTeardown が、FullConfig を受ける既定の書き出しを指す", async () => {
    expect(config.globalSetup).toEqual(["../../tools/test/support/temp-root.ts", "./e2e/support/timings-setup.ts"]);
    expect(config.globalTeardown).toBe("./e2e/support/merge-timings.ts");
    expect(typeof teardown).toBe("function");
    expect(teardown.length).toBe(1);
    expect(typeof clearTimings).toBe("function");
    expect(clearTimings.length).toBe(1);
    expect(JSON.stringify(config.reporter)).toContain("./e2e/support/timings-reporter.ts");
  });

  it("full の範囲で 30 組がそろえば通り、まとめた記録を書く", async () => {
    await put(dir, RUN_FILE, runInfo());
    await putWorkers(dir, SCENES);
    await teardownIn(fullConfig(), { dir, out });
    expect(await merged()).toHaveLength(30);
  });

  it("full のまま config.shard があると、範囲の指定の誤りとして例外を投げる", async () => {
    await put(dir, RUN_FILE, runInfo({ shard: { current: 1, total: 2 } }));
    await putWorkers(dir, SCENES);
    await expect(teardownIn(fullConfig({ current: 1, total: 2 }), { dir, out })).rejects.toThrow("絞った実行は ND_TIMINGS_SCOPE=partial を付ける");
  });

  it("full のまま CLI の絞りがあると例外を投げる", async () => {
    await put(dir, RUN_FILE, runInfo({ filters: ["--project"] }));
    await putWorkers(dir, SCENES);
    await expect(teardownIn(fullConfig(), { dir, out })).rejects.toThrow("--project");
  });

  it("partial の範囲では、受け持った組だけを確かめる", async () => {
    await put(dir, RUN_FILE, runInfo({ scope: "partial", shard: { current: 1, total: 2 } }));
    await put(dir, SCHEDULED_FILE, { run: "run-now", pairs: [] });
    await expect(teardownIn(fullConfig({ current: 1, total: 2 }), { dir, out })).resolves.toBeUndefined();
  });

  it("run.json が無ければ例外を投げる", async () => {
    await expect(teardownIn(fullConfig(), { dir, out })).rejects.toThrow("run.json");
  });
});

describe("prepareTimings と cliFilters", () => {
  it("前の記録を消し、実行の ID を環境変数に置き、範囲と shard と絞りを run.json に書く", async () => {
    await put(dir, "phone-0.json", [rec("phone", SCENES[0] ?? "")]);
    await writeFile(out, "[]");
    const env: NodeJS.ProcessEnv = { ND_TIMINGS_SCOPE: "partial", ND_TIMINGS_CI_RUN: "ci-1" };
    const info = await prepareTimings({ shard: { current: 2, total: 3 } }, { dir, out, env, argv: ["node", "playwright", "test", "--project=phone"] });
    expect(env["ND_TIMINGS_RUN"]).toBe(info.run);
    expect(info).toMatchObject({ ciRun: "ci-1", scope: "partial", shard: { current: 2, total: 3 }, filters: ["--project"] });
    expect(JSON.parse(await readFile(join(dir, RUN_FILE), "utf8"))).toEqual(info);
    await expect(readFile(join(dir, "phone-0.json"))).rejects.toThrow();
    await expect(readFile(out)).rejects.toThrow();
  });

  it("ND_TIMINGS_SCOPE が無ければ full、知らない値なら例外を投げる", async () => {
    expect((await prepareTimings({ shard: null }, { dir, out, env: {}, argv: [] })).scope).toBe("full");
    await expect(prepareTimings({ shard: null }, { dir, out, env: { ND_TIMINGS_SCOPE: "some" }, argv: [] })).rejects.toThrow("ND_TIMINGS_SCOPE");
  });

  it.each([
    [["node", "playwright", "test"], []],
    [["node", "playwright", "test", "--shard=1/2", "--workers", "2"], []],
    [["node", "playwright", "test", "--last-failed"], ["--last-failed"]],
    [["node", "playwright", "test", "--project", "phone"], ["--project"]],
    [["node", "playwright", "test", "-g", "承認"], ["-g"]],
    [["node", "playwright", "test", "--grep-invert=承認"], ["--grep-invert"]],
    [["node", "playwright", "test", "e2e/budget.spec.ts"], ["files"]],
  ])("CLI の絞りを拾う（%j）", (argv, want) => {
    expect(cliFilters(argv)).toEqual(want);
  });
});

describe("merge-timings-cli の main", () => {
  const shardDir = (n: number) => join(root, "shards", String(n));

  async function putShard(n: number, total: number, scenes: readonly string[], ciRun = "ci-1") {
    const shard = { current: n, total };
    await put(shardDir(n), RUN_FILE, runInfo({ run: `run-${n}`, ciRun, scope: "partial", shard }));
    await putWorkers(shardDir(n), scenes, { run: `run-${n}`, ciRun, shard });
  }

  it("同じ CI 全体の値を持つ 2 つの shard の成果物から 30 組をそろえる", async () => {
    await putShard(1, 2, SCENES.slice(0, 4));
    await putShard(2, 2, SCENES.slice(4));
    expect(await main(["--all", "--ci-run", "ci-1", "--dir", shardDir(1), shardDir(2), "--out", out])).toBe(0);
    expect(await merged()).toHaveLength(30);
  });

  it("shard が 1 つ欠けると失敗する", async () => {
    await putShard(1, 2, SCENES);
    expect(await main(["--all", "--ci-run", "ci-1", "--dir", shardDir(1), "--out", out])).toBe(1);
  });

  it("別の CI 全体の値の記録だけがあると失敗する", async () => {
    await putShard(1, 2, SCENES.slice(0, 4), "ci-other");
    await putShard(2, 2, SCENES.slice(4), "ci-other");
    expect(await main(["--all", "--ci-run", "ci-1", "--dir", shardDir(1), shardDir(2), "--out", out])).toBe(1);
  });

  it("--all か --ci-run が無ければ使い方の誤りで終える", async () => {
    expect(await main(["--ci-run", "ci-1", "--dir", dir])).toBe(2);
    expect(await main(["--all", "--dir", dir])).toBe(2);
  });
});

describe("TimingsReporter", () => {
  it("場面の注記を持つテストを、場面と幅の組で今回の実行の ID と一緒に書き出す", async () => {
    const test = (project: string, annotations: TestCase["annotations"]) =>
      ({ annotations, parent: { project: () => ({ name: project }) } }) as unknown as TestCase;
    const suite = {
      allTests: () => [
        test("phone", [{ type: SCENE_ANNOTATION, description: SCENES[0] }]),
        test("desktop", [{ type: SCENE_ANNOTATION, description: SCENES[1] }]),
        test("desktop", [{ type: "issue", description: "x" }]),
      ],
    } as unknown as Suite;
    new TimingsReporter({ dir }).onBegin({} as FullConfig, suite);
    expect(JSON.parse(await readFile(join(dir, SCHEDULED_FILE), "utf8"))).toEqual({
      run: "run-now",
      pairs: [
        { scene: SCENES[0], project: "phone" },
        { scene: SCENES[1], project: "desktop" },
      ],
    });
  });
});

describe("recordTiming と assertBudget", () => {
  const info = { project: { name: "phone" }, workerIndex: 3 } as Parameters<typeof recordTiming>[3];

  it("幅とワーカーごとのファイルに、実行の ID・CI 全体の値・shard の番号と一緒に足す", async () => {
    await put(dir, RUN_FILE, runInfo({ ciRun: "ci-1", shard: { current: 1, total: 2 } }));
    await recordTiming("S2 いま", 10, NETWORK_4G, info, dir);
    await recordTiming("S3 承認", 20, NETWORK_4G, info, dir);
    const rows = JSON.parse(await readFile(join(dir, "phone-3.json"), "utf8")) as TimingRecord[];
    expect(rows).toEqual([
      rec("phone", "S2 いま", { ciRun: "ci-1", shard: { current: 1, total: 2 }, worker: 3 }),
      rec("phone", "S3 承認", { ciRun: "ci-1", shard: { current: 1, total: 2 }, worker: 3 }),
    ].map((row, i) => ({ ...row, ms: [10, 20][i] })));
  });

  it("絞りが決めた値でなければ記録せずに落とす", async () => {
    await put(dir, RUN_FILE, runInfo());
    await expect(recordTiming("絞りなし", 10, undefined, info, dir)).rejects.toThrow("回線の絞り");
    await expect(readFile(join(dir, "phone-3.json"))).rejects.toThrow();
  });

  it("上限を超えると、場面と手数とページの数を出して落とす", () => {
    const count = { actions: 2, pages: 2 };
    expect(() => assertBudget("場面", count, { actions: 2, pages: 2 })).not.toThrow();
    expect(() => assertBudget("場面", count, { actions: 1, pages: 2 })).toThrow("手数 2/1");
    expect(() => assertBudget("場面", count, { actions: 2, pages: 1 })).toThrow("ページ 2/1");
  });
});

describe("後の課題まで満たせない場面", () => {
  const DEFERRED = BUDGET_SCENES.filter((scene) => deferredOf(scene) !== null).map((scene) => scene.name);

  it("S2 いま だけを、予算を表のまま持って記録の確かめから外す", () => {
    expect(DEFERRED).toEqual(["S2 いま"]);
    expect(RECORDED_SCENES.map((scene) => scene.name)).toEqual(SCENES.filter((name) => !DEFERRED.includes(name)));
    expect(BUDGET_SCENES.find((scene) => scene.name === "S2 いま")?.budget).toEqual({ actions: 0, pages: 1 });
  });

  it("full では、外した場面の記録が無くても、残りの場面がどの幅にもあれば通る", async () => {
    await putWorkers(dir, SCENES.filter((name) => !DEFERRED.includes(name)));
    await expect(merge()).resolves.toBeUndefined();
  });
});
