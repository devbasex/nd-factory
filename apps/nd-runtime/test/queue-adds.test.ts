import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueAddResult, type QueueAddWanted } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlanFacts } from "@nd-factory/contracts/runtime-channel/queues";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { planFactsOf } from "../src/plan-facts.ts";
import { createQueueAdder } from "../src/queue-adds.ts";
import { localJobs } from "./fixtures/session-jobs.ts";

// 計画に無い自分の Issue / チケットを、NDF の計画に入れる（#2615。own-issues.md の「計画に入れる」）。コンテナの中のコマンドは偽物

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001" as QueueAddWanted["session_id"];
const ADD = "01890a5d-ac96-774b-bcce-0000000000d1";
const START = Date.parse("2026-12-26T00:00:00Z");
const MINUTE = 60_000;
const ASK = ["--output-format=json", "supervisor", "--ask=#21 を流す"];
const RUN = ["--output-format=json", "run", "21", "--detach"];
const orderOf = (names: string) => ["--output-format=json", "supervisor", `--order=${names}`];

const json = (code: number, value: unknown): CommandResult => ({ code, stdout: JSON.stringify(value), stderr: "" });
const refused = (detail: string): CommandResult => json(1, { cause: { kind: "precondition", detail } });
const wanted = (over: Partial<QueueAddWanted> = {}): QueueAddWanted => ({ session_id: SESSION, add_id: ADD, github: "acme/web", tracker: "github", number: 21, how: { kind: "plan", before: null }, github_user_ids: ["1001"], ...over });
const ONCE = { how: { kind: "run_once" as const } };

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(process.env.ND_TEST_MEMORY_DIR ?? tmpdir(), "nd-queue-adds-"));
});
afterEach(async () => await rm(dir, { recursive: true, force: true }));

/** 計画と、コンテナの中のコマンド。打った `ndf`（読むだけの --status を除く）を残す */
function world() {
  const w = {
    now: START,
    /** 計画にあるリポジトリ（無ければ null）と、順番待ち・待つものの番号 */
    plan: { queued: [11, 12], held: [] as number[], leaving: false } as { queued: number[]; held: number[]; leaving: boolean } | null,
    wishes: [] as object[],
    clone: { joined: true, redmine: false },
    viewer: 1001,
    answer: json(0, {}) as CommandResult | Error,
    flowing: [] as string[],
    calls: [] as { args: string[]; cwd: string | undefined }[],
    status: () => {
      const { plan } = w;
      const item = (result: string) => (number: number, i: number) => ({ kind: "issue", name: `#${number}`, repo: "/work/web", result, position: i + 1 });
      return {
        metrics: { repos: plan === null ? [] : [{ repo: "/work/web", queue: plan.queued, running: [], leaving: plan.leaving, outside_why: {} }], judgments: [{ repo: "/work/web", wishes: w.wishes }] },
        items: plan === null ? [] : [...plan.queued.map(item("queued")), ...plan.held.map(item("blocked"))],
      };
    },
    /** 周期の読み取りで覚えた計画 */
    known: null as PlanFacts | null,
    /** 周期の読み取りが、今の計画を読んだ */
    poll: () => {
      w.now += MINUTE;
      w.known = planFactsOf(w.status(), w.now);
    },
  };
  const ndf: CommandRunner = async (args, opts) => {
    if (args.includes("--status")) return json(0, w.status());
    w.calls.push({ args: [...args], cwd: opts?.cwd });
    if (w.answer instanceof Error) throw w.answer;
    return w.answer;
  };
  const sh: CommandRunner = async (args) =>
    args[1]?.includes("remote get-url") === true
      ? { code: 0, stdout: `/work/web\tgit@github.com:acme/web.git\t${w.clone.joined ? "joined" : ""}\t${w.clone.redmine ? JSON.stringify({ issues: { primary: "redmine", redmine: { url: "https://redmine.example.com" } } }) : ""}\n`, stderr: "" }
      : json(0, { items: w.flowing.map((name) => ({ name, result: "running" })) });
  const gh: CommandRunner = async () => json(0, { data: { viewer: { databaseId: w.viewer, login: "mika" } } });
  const place = { container_id: SESSION, run: (command: string): CommandRunner => (command === "ndf" ? ndf : command === "gh" ? gh : sh) };
  const start = () => createQueueAdder({ dir, jobs: localJobs((_id, command) => place.run(command)), isRunning: async () => true, maskOf: async () => (text) => text, planOf: () => w.known, nowMs: () => w.now, onAsked: () => undefined, onDone: () => undefined });
  let adder = start();
  /** 頼みが届いた（ハートビートのたびに毎回届く）。送る結果を返し、送り終えたものにする */
  const deliver = async (add: QueueAddWanted = wanted()) => {
    adder.accept([add]);
    await adder.idle();
    const results = [...adder.results()];
    for (const result of results) expect(queueAddResult.safeParse(result).error).toBeUndefined();
    adder.sent(results);
    return results.map(({ state, text }) => ({ state, text }));
  };
  return Object.assign(w, { deliver, restart: () => void (adder = start()), args: () => w.calls.map(({ args }) => args) });
}
const APPLIED = [{ state: "applied", text: null }];
const failedWith = (text: string) => [{ state: "failed", text: expect.stringContaining(text) }];

describe("計画に入れる", () => {
  it("リポジトリのクローンで番号を名指しして要望を 1 回だけ送り、計画に現れるまで待ち、落とした位置へ動かしてから受けたと返す", async () => {
    const w = world();
    const add = wanted({ how: { kind: "plan", before: "#12" } });
    expect(await w.deliver(add)).toEqual([]);
    expect(w.calls).toEqual([{ args: ASK, cwd: "/work/web" }]);
    w.poll();
    expect(await w.deliver(add)).toEqual([]);
    w.plan = { queued: [21, 11, 12], held: [], leaving: false };
    w.poll();
    expect(await w.deliver(add)).toEqual(APPLIED);
    expect(w.args()).toEqual([ASK, orderOf("#11,#21,#12")]);
  });

  it.each([
    ["末尾に落としたら末尾", null, "#11,#12,#21"],
    ["すぐ後ろの項目が順番待ちから消えていれば先頭", "#99", null],
  ])("%sに置く", async (_name, before, order) => {
    const w = world();
    const add = wanted({ how: { kind: "plan", before } });
    await w.deliver(add);
    w.plan = { queued: [21, 11, 12], held: [], leaving: false };
    w.poll();
    expect(await w.deliver(add)).toEqual(APPLIED);
    // もう先頭にあれば、並べ替えを打たない
    expect(w.args()).toEqual([ASK, ...(order === null ? [] : [orderOf(order)])]);
  });

  it("着手の条件を待つ所に入ったら、並び順を打たずに受けたと返す", async () => {
    const w = world();
    await w.deliver();
    w.plan = { queued: [11, 12], held: [21], leaving: false };
    w.poll();
    expect(await w.deliver()).toEqual(APPLIED);
    expect(w.args()).toEqual([ASK]);
  });

  it("送ったときに NDF が断れば、その理由を返す。判断の後に断れば、判断の理由を返す", async () => {
    const closed = world();
    closed.answer = refused("#21 は閉じている");
    expect(await closed.deliver()).toEqual(failedWith("#21 は閉じている"));
    const judged = world();
    const add = wanted({ add_id: "01890a5d-ac96-774b-bcce-0000000000d2" });
    // 前に同じ番号を頼んで断られた記録は、今の頼みの結果にしない
    judged.wishes = [{ text: "#21 を流す", at: new Date(START - MINUTE).toISOString(), result: "refused", reasons: ["前の理由"] }];
    await judged.deliver(add);
    judged.poll();
    expect(await judged.deliver(add)).toEqual([]);
    judged.wishes.push({ text: "#21 を流す", at: new Date(START).toISOString(), result: "refused", reasons: ["#21 は開いた blocked by が残る"] });
    judged.poll();
    expect(await judged.deliver(add)).toEqual(failedWith("blocked by が残る"));
  });

  it("nd ランタイムを起動し直しても、サーバーが結果を書けずにもう一度届いても、同じ頼みを 2 回打たない", async () => {
    const w = world();
    await w.deliver();
    w.restart();
    expect(await w.deliver()).toEqual([]);
    w.plan = { queued: [11, 12, 21], held: [], leaving: false };
    w.poll();
    expect(await w.deliver()).toEqual(APPLIED);
    w.restart();
    expect(await w.deliver()).toEqual(APPLIED);
    expect(w.args()).toEqual([ASK]);
  });

  it("送ったかが分からない（時間切れ）ときも打ち直さず、1 時間たっても計画に現れなければ、そのことを返す", async () => {
    const w = world();
    w.answer = Object.assign(new Error("時間切れ"), { code: "ETIMEDOUT" });
    expect(await w.deliver()).toEqual([]);
    w.now += 59 * MINUTE;
    expect(await w.deliver()).toEqual([]);
    w.poll();
    expect(await w.deliver()).toEqual(failedWith("計画に現れない"));
    expect(w.args()).toEqual([ASK]);
  });

  it("頼む間に計画に入っていれば、要望を送らずに位置だけを決める", async () => {
    const w = world();
    w.plan = { queued: [21, 11], held: [], leaving: false };
    expect(await w.deliver()).toEqual(APPLIED);
    expect(w.args()).toEqual([orderOf("#11,#21")]);
  });

  it("Redmine で管理するリポジトリのチケットも、同じ形で入れる", async () => {
    const w = world();
    w.clone.redmine = true;
    const add = wanted({ tracker: "redmine" });
    expect(await w.deliver(add)).toEqual([]);
    w.plan = { queued: [11, 12, 21], held: [], leaving: false };
    w.poll();
    expect(await w.deliver(add)).toEqual(APPLIED);
    expect(w.args()).toEqual([ASK]);
  });

  it.each<[string, (w: ReturnType<typeof world>) => void, Partial<QueueAddWanted>, string]>([
    ["つないだアカウントと違う", (w) => (w.viewer = 2002), {}, "アカウント"],
    ["チケットの管理先が替わった", (w) => (w.clone.redmine = true), {}, "管理先"],
    ["リポジトリが計画から外れた", (w) => (w.plan = null), {}, "外れている"],
    ["リポジトリを計画から外している途中", (w) => (w.plan = { queued: [], held: [], leaving: true }), {}, "外れている"],
    ["リポジトリが計画に入ったことが無い", (w) => { w.plan = null; w.clone.joined = false; }, {}, "計画に無い"],
    ["1 件だけ実行する頼みなのに、リポジトリが計画にある", () => undefined, ONCE, "計画にある"],
    ["クローンが無い", () => undefined, { github: "acme/docs" }, "クローンが無い"],
  ])("%sときは、NDF へ何も打たずに断る", async (_name, change, over, text) => {
    const w = world();
    change(w);
    expect(await w.deliver(wanted(over))).toEqual(failedWith(text));
    expect(w.calls).toEqual([]);
  });
});

describe("計画から外したリポジトリの Issue を 1 件だけ実行する", () => {
  it("`ndf run <番号>` だけを打ち、計画へは何も送らない", async () => {
    const w = world();
    w.plan = null;
    expect(await w.deliver(wanted(ONCE))).toEqual(APPLIED);
    expect(w.calls).toEqual([{ args: RUN, cwd: "/work/web" }]);
  });

  it("NDF が断れば、その理由を返す", async () => {
    const w = world();
    w.plan = null;
    w.answer = refused("#21 は別のマシンが流している");
    expect(await w.deliver(wanted(ONCE))).toEqual(failedWith("別のマシン"));
  });

  it.each([
    ["流れていれば、受けたと返す", ["#21"], APPLIED],
    ["流れていなければ、確かめられないと返す", [], failedWith("確かめられない")],
  ])("始めたかが分からないときは、打ち直さずに流れているかを見る。%s", async (_name, flowing, expected) => {
    const w = world();
    w.plan = null;
    w.answer = Object.assign(new Error("時間切れ"), { code: "ETIMEDOUT" });
    expect(await w.deliver(wanted(ONCE))).toEqual([]);
    w.flowing = flowing;
    expect(await w.deliver(wanted(ONCE))).toEqual(expected);
    expect(w.args()).toEqual([RUN]);
  });
});
