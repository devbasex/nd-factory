import { queueOrderResult, type QueueOrderWanted } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it } from "vitest";
import type { CommandResult, CommandRunner } from "../src/command.ts";
import { createQueueOrderRunner } from "../src/queue-orders.ts";
import { localJobs } from "./fixtures/session-jobs.ts";

// フロントで決めた順番待ちの並び順を、コンテナの中の `ndf supervisor --order` へ渡す（#1580）

const SESSION = "ses_01890a5d-ac96-774b-bcce-000000000001";
const ORDER = "01890a5d-ac96-774b-bcce-0000000000d1";
/** コンテナの中のサブリポジトリのクローンの場所 */
const SUB_CLONE = "/work/plugins";

const json = (code: number, value: unknown): CommandResult => ({ code, stdout: JSON.stringify(value), stderr: "" });
const wanted = (over: Partial<QueueOrderWanted> = {}): QueueOrderWanted => ({ session_id: SESSION, order_id: ORDER, repo: "web", github: "acme/web", names: ["#13", "#11", "#12"], ...over });

/** コンテナの中の偽の ndf。打った引数と場所を残し、answer の結果を返す（既定は成功） */
function fakeContainer(answer: CommandResult = json(0, { status: "ok", items: [], metrics: {} })) {
  const calls: { args: string[]; cwd: string | undefined }[] = [];
  const ndf: CommandRunner = async (args, opts) => {
    calls.push({ args: [...args], cwd: opts?.cwd });
    return answer;
  };
  // 主リポジトリは /work/web の acme/web、サブリポジトリは /work/plugins の acme/plugins
  const git: CommandRunner = async (_args, opts) => ({ code: 0, stdout: opts?.cwd === SUB_CLONE ? "git@github.com:acme/plugins.git\n" : "git@github.com:acme/web.git\n", stderr: "" });
  const run = (command: string): CommandRunner => (command === "git" ? git : command === "sh" ? async () => ({ code: 0, stdout: "web", stderr: "" }) : ndf);
  return { calls, run };
}

async function process(container: ReturnType<typeof fakeContainer> | null, ...orders: QueueOrderWanted[]) {
  const runner = createQueueOrderRunner({ jobs: localJobs((_id, command) => container!.run(command)), isRunning: async (id) => container !== null && id === SESSION, onDone: () => undefined });
  runner.accept(orders);
  await runner.idle();
  const results = [...runner.results()];
  for (const result of results) expect(queueOrderResult.safeParse(result).error).toBeUndefined();
  runner.sent(results);
  expect(runner.results()).toEqual([]);
  return { runner, results };
}

describe("順番待ちの並び順を NDF の計画へ渡す", () => {
  it("リポジトリのクローンで、フロントが決めた順の名前を `ndf supervisor --order` に渡し、受けたと返す", async () => {
    const container = fakeContainer();
    const { results } = await process(container, wanted());
    expect(container.calls).toEqual([{ args: ["--output-format=json", "supervisor", "--order=#13,#11,#12"], cwd: "/work/web" }]);
    expect(results).toEqual([{ session_id: SESSION, order_id: ORDER, state: "applied", text: null }]);
  });

  it("サブリポジトリの並び順は、そのリポジトリのクローンで打つ", async () => {
    const container = fakeContainer();
    await process(container, wanted({ repo: "plugins", github: "acme/plugins", names: ["#5", "#4"] }));
    expect(container.calls).toEqual([{ args: ["--output-format=json", "supervisor", "--order=#5,#4"], cwd: SUB_CLONE }]);
  });

  it("同じ指示は 2 回打たない", async () => {
    const container = fakeContainer();
    const { runner } = await process(container, wanted(), wanted());
    runner.accept([wanted()]);
    await runner.idle();
    expect(container.calls).toHaveLength(1);
    expect(runner.results()).toEqual([]);
  });

  it("NDF が断れば、その理由を添えて渡せなかったと返す", async () => {
    const container = fakeContainer(json(1, { status: "error", summary: "計画が無い", cause: { kind: "precondition", detail: "ndf supervisor が動いていない" } }));
    const { results } = await process(container, wanted());
    expect(results).toEqual([{ session_id: SESSION, order_id: ORDER, state: "failed", text: "ndf supervisor が動いていない" }]);
  });

  it("並び順を受けない前の NDF（知らない引数で終了コード 2）と、止まったコンテナと、クローンの無いリポジトリでは、渡せなかったと返す", async () => {
    const old = await process(fakeContainer(json(2, { status: "error", summary: "unrecognized arguments: --order" })), wanted());
    expect(old.results).toMatchObject([{ state: "failed", text: "このセッションの NDF は並び順を受けない" }]);
    const stopped = await process(null, wanted());
    expect(stopped.results).toMatchObject([{ state: "failed", text: "セッションのコンテナが動いていない" }]);
    const container = fakeContainer();
    const missing = await process(container, wanted({ repo: "docs", github: "acme/docs" }));
    expect(missing.results).toMatchObject([{ state: "failed", text: "コンテナに origin が acme/docs のクローンが無い" }]);
    expect(container.calls).toEqual([]);
  });
});

// NOTE: 現状固定（#1822 のリファクタリングの前に、指示を順に打つ仕組みの振る舞いを固定する）
describe("指示を順に打つ仕組み（現状固定）", () => {
  it("思わぬ失敗は打たなかったものとし、結果を残さず、次に受け取ったときに打ち直す。終わるたびに onDone を呼ぶ", async () => {
    const container = fakeContainer();
    let done = 0;
    let broken = true;
    const runner = createQueueOrderRunner({
      jobs: localJobs((_id, command) => container.run(command)),
      isRunning: async (id) => {
        if (broken) throw new Error("読めない");
        return id === SESSION;
      },
      onDone: () => void (done += 1),
    });
    runner.accept([wanted()]);
    await runner.idle();
    expect(runner.results()).toEqual([]);
    expect(done).toBe(1);
    broken = false;
    runner.accept([wanted()]);
    await runner.idle();
    expect(runner.results()).toEqual([{ session_id: SESSION, order_id: ORDER, state: "applied", text: null }]);
    expect(done).toBe(2);
  });

  it("止める合図の後は打たず、onDone だけを呼ぶ", async () => {
    const container = fakeContainer();
    const stop = new AbortController();
    stop.abort();
    let done = 0;
    const runner = createQueueOrderRunner({ jobs: localJobs((_id, command) => container.run(command)), isRunning: async () => true, signal: stop.signal, onDone: () => void (done += 1) });
    runner.accept([wanted()]);
    await runner.idle();
    expect(container.calls).toEqual([]);
    expect(runner.results()).toEqual([]);
    expect(done).toBe(1);
  });

  it("送っていない結果は sent で受けたものだけを消す", async () => {
    const container = fakeContainer();
    const runner = createQueueOrderRunner({ jobs: localJobs((_id, command) => container.run(command)), isRunning: async () => true, onDone: () => undefined });
    runner.accept([wanted(), wanted({ order_id: "01890a5d-ac96-774b-bcce-0000000000d2" })]);
    await runner.idle();
    const [first, second] = runner.results();
    runner.sent([first!]);
    expect(runner.results()).toEqual([second]);
  });
});
