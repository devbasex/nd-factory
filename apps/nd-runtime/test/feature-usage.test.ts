import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FeatureUsageReport } from "@nd-factory/contracts/rows/saas";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createCommandRunner, type CommandRunner } from "../src/command.ts";
import { type FeatureUsageOutcome, ndFeatureUsageCommand, readOutcomeOf } from "../src/feature-usage.ts";
import type { Io } from "../src/io.ts";
import type { Harness } from "./fixtures/run-harness.ts";
import ndfSchema from "./fixtures/ndf-unused-features.schema.json" with { type: "json" };
import { createStridedHarness } from "./fixtures/strided-harness.ts";

// 機能の使われ方をセッションの中で読み、NDF の見張りが読むファイルに書く（docs/nd-factory/feature-usage.md の「セッションの中で読む」）。
// 見本のスキーマ（fixtures/ndf-unused-features.schema.json）は、NDF 12.18.0 と 12.19.0 の契約の写し

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const DAYS = Array.from({ length: 16 }, (_, i) => new Date(Date.UTC(2026, 0, 16 - i)).toISOString().slice(0, 10));
const [LAST, , , , , , , , , , , , , , OLD] = DAYS as [string, ...string[]];
const REPORT: FeatureUsageReport = {
  counted_days: DAYS,
  judged_days: 14,
  low_below: 10,
  features: [
    { kind: "flag", name: "local_browser", status: "low", uses: 7, days: [{ day: LAST, uses: 7, people: 3 }, { day: OLD as string, uses: 41, people: 5 }] },
    { kind: "flag", name: "element_pick", status: "recent", uses: 0, days: [] },
    { kind: "operation", name: "secrets.create", status: "low", uses: 0, days: [] },
    { kind: "operation", name: "local_inputs.create", status: "used", uses: 58, days: [{ day: LAST, uses: 58, people: 3 }] },
    { kind: "operation", name: "teams.delete", status: "not_judged", uses: 1, days: [{ day: LAST, uses: 1, people: 1 }] },
  ],
};

let root: string;
let relayRoot: string;
let file: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "nd-runtime-feature-usage-")));
  relayRoot = join(root, "relay");
  file = join(root, "unused-features.json");
  await mkdir(join(root, ".config", "nd-relay"), { recursive: true });
  await writeFile(join(root, ".config", "nd-relay", "container-id"), SESSION);
  await mkdir(join(relayRoot, SESSION), { recursive: true });
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const requestsDir = () => join(relayRoot, SESSION, "feature-usage");

/** コマンドを打つ。`outcome` があれば、nd ランタイムの代わりに結果を書き戻す */
async function command(args: string[], outcome?: FeatureUsageOutcome) {
  const [out, err]: [string[], string[]] = [[], []];
  const io = { home: root, out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as unknown as Io;
  const sleep = async () => {
    if (outcome === undefined) return;
    for (const name of (await readdir(requestsDir())).filter((one) => one.endsWith(".request"))) await writeFile(join(requestsDir(), name.replace(/\.request$/, ".result")), JSON.stringify(outcome));
  };
  const code = await ndFeatureUsageCommand(args, io, { relayRoot, pollMs: 1, waitMs: 5, sleep });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("コンテナの中の nd-feature-usage", () => {
  it("操作とトグルごとに、日ごとの回数と人の数を出す", async () => {
    const { code, out } = await command([], readOutcomeOf(REPORT));
    expect(code).toBe(0);
    expect(out).toContain(`少ない\tトグル\tlocal_browser\t14 日で 7 回\t${LAST}: 7 回・3 人`);
    expect(out).toContain(`使われている\t操作\tlocal_inputs.create\t14 日で 58 回\t${LAST}: 58 回・3 人`);
    expect(out).toContain("出してから日が浅い\tトグル\telement_pick");
    expect(out).toContain("判定しない\t操作\tteams.delete");
    expect(await readdir(root)).not.toContain("unused-features.json");
  });

  it("使われ方が少ないと判定された機能だけを、NDF の見張りが読む形で名前で書き、回数と人の数は書かない", async () => {
    expect((await command([file], readOutcomeOf(REPORT))).code).toBe(0);
    const written = JSON.parse(await readFile(file, "utf8")) as unknown;
    expect(z.fromJSONSchema(ndfSchema as Parameters<typeof z.fromJSONSchema>[0]).safeParse(written).error).toBeUndefined();
    expect(written).toEqual({ counted_at: "2026-01-17T00:00:00.000Z", unused: 2, total: 3, days: 14, names: ["local_browser", "secrets.create"] });
  });

  const UNREADABLE: [string, FeatureUsageOutcome | undefined][] = [
    ["権限が無い", { result: "failed", status: 404 }],
    ["サーバーが受けない", { result: "failed", status: 500 }],
    ["つながらない", undefined],
    ["まだ 1 日も数えていない", readOutcomeOf({ ...REPORT, counted_days: [], features: [] })],
  ];
  it.each(UNREADABLE)("%sときは、前に書いたファイルを変えず、無ければ作らない", async (_name, outcome) => {
    expect(await command([file], outcome)).toMatchObject({ code: 1, out: "", err: expect.stringContaining("ファイルは変えていません") });
    await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(file, "前の中身");
    expect((await command([file], outcome)).code).toBe(1);
    expect(await readFile(file, "utf8")).toBe("前の中身");
  });

  it("書けない場所なら、終了コード 1 で返す", async () => {
    expect((await command([join(root, "missing", "unused.json")], readOutcomeOf(REPORT))).code).toBe(1);
  });

  it.each([[["a.json", "b.json"]], [["--help"]]])("引数の誤りは、使い方を出して終了コード 2 で返す: %j", async (args) => {
    expect(await command(args)).toMatchObject({ code: 2, err: expect.stringContaining("使い方") });
  });
});

describe("runCommand: 機能の使われ方", () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.cleanup();
    h = undefined;
  });

  /** セッションが 1 つ動いている docker。共有の場所のパスを渡された sh だけ、一時のディレクトリへ向けて本物を打つ */
  const docker: CommandRunner = async (args, opts) => {
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "version") return ok("29.0.0");
    if (args[0] === "ps") return ok(args.some((arg) => arg.includes("consult-branch")) ? "" : `${SESSION} running`);
    const at = args.indexOf("sh");
    if (args[0] === "exec" && at > 0 && args.some((arg) => arg.startsWith("/nd-relay/"))) return await createCommandRunner("sh", process.env)(args.slice(at + 1).map((arg) => arg.replace(/^\/nd-relay(?=\/)/, relayRoot)), opts);
    return { code: 1, stdout: "", stderr: "" };
  };

  it.each([
    ["読めた", { status: 200, body: { ...REPORT, request_interval_seconds: 2 } }, readOutcomeOf(REPORT)],
    ["SaaS オーナーの PC でない", { status: 404, body: { reason: "not_found" } }, { result: "failed", status: 404, reason: "not_found" }],
  ])("頼みを API へ送り、結果をコンテナへ書き戻す: %s", async (_name, answer, written) => {
    h = await createStridedHarness();
    h.server.fixed.set("feature_usage/get", answer);
    const request_id = "01890a5d-ac96-474b-8cce-000000000001";
    await mkdir(requestsDir(), { recursive: true });
    await writeFile(join(requestsDir(), `${request_id}.request`), JSON.stringify({ request_id }));
    h.start({ sessionDocker: docker });
    await h.runUntil(() => h!.io.err.some((line) => line.includes("feature_usage_read")));
    expect(JSON.parse(await readFile(join(requestsDir(), `${request_id}.result`), "utf8"))).toEqual(written);
    // 数と機能の名前はログに残さない
    expect(h.io.err.join("\n")).not.toContain("local_browser");
  });
});

it("判定に使う日より前の数は、コンテナへ渡さない", () => {
  expect(JSON.stringify(readOutcomeOf(REPORT))).not.toContain(OLD);
});
