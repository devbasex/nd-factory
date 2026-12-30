import { DEPLOY_GATE_REASON, DEPLOY_INTERVAL_MINUTES } from "@nd-factory/contracts/deploy-batching";
import { describe, expect, it } from "vitest";
import { deployGateCode, GATE_PIPELINE_ENV, GATE_STAGE_ENV } from "../lib/deploy-gate.ts";

// まとめの関数の単体テスト。Lambda へ載せるものと同じ文字列を評価し、時計と SDK だけを作り物に差し替える。
// 作り物のパイプラインは、入口が閉じている間に来た実行を新しいものに置き換え、開くと待っていた 1 つを通す（SUPERSEDED の動き）

const PIPELINE = "acme-test-pipeline";
const GATE = "SessionImageCheck";
const MINUTE = 60_000;

type Call = { name: string; input: Record<string, unknown> };
type Action = { stageName: string; pipelineExecutionId: string; startTime: Date };

function world(intervalMinutes = DEPLOY_INTERVAL_MINUTES) {
  let now = Date.parse("2026-12-30T00:00:00Z");
  const start = now;
  const actions: Action[] = [];
  let transition: { enabled: boolean; disabledReason?: string; lastChangedAt?: Date } = { enabled: true };
  let waiting: string | undefined;
  let latest: string | undefined;
  /** まとめの入口を通って始まった反映と、始まった時刻（分） */
  const deployed: [string, number][] = [];
  const logs: string[] = [];

  const act = (stageName: string, id: string) => actions.push({ stageName, pipelineExecutionId: id, startTime: new Date(now) });
  const enter = () => {
    if (!transition.enabled || waiting === undefined) return;
    latest = waiting;
    waiting = undefined;
    act(GATE, latest);
    deployed.push([latest, (now - start) / MINUTE]);
  };
  const answer = ({ name, input }: Call): unknown => {
    if (name === "GetPipelineStateCommand")
      return {
        stageStates: [
          { stageName: "Source" },
          {
            stageName: GATE,
            inboundTransitionState: transition,
            ...(waiting === undefined ? {} : { inboundExecution: { pipelineExecutionId: waiting } }),
            ...(latest === undefined ? {} : { latestExecution: { pipelineExecutionId: latest, status: "Succeeded" } }),
          },
        ],
      };
    if (name === "ListActionExecutionsCommand") return { actionExecutionDetails: actions.filter((a) => a.pipelineExecutionId === (input.filter as { pipelineExecutionId: string }).pipelineExecutionId).reverse() };
    expect(input).toMatchObject({ pipelineName: PIPELINE, stageName: GATE, transitionType: "Inbound" });
    const enabled = name === "EnableStageTransitionCommand";
    transition = { enabled, ...(enabled ? {} : { disabledReason: String(input.reason) }), lastChangedAt: new Date(now) };
    enter();
    return {};
  };

  const sdk = new Proxy<Record<string, unknown>>(
    { CodePipelineClient: class { send = async (c: Call) => answer(c); } },
    { get: (known, name: string) => known[name] ?? 
        class {
          name = name;
          input: Record<string, unknown>;
          constructor(input: Record<string, unknown>) {
            this.input = input;
          }
        } },
  );
  const exports: { handler?: (event?: unknown) => Promise<Record<string, unknown>> } = {};
  new Function("require", "exports", "process", "Date", "console", deployGateCode(intervalMinutes))(
    () => sdk,
    exports,
    { env: { [GATE_PIPELINE_ENV]: PIPELINE, [GATE_STAGE_ENV]: GATE } },
    { now: () => now },
    { log: (line: string) => logs.push(line) },
  );
  const handler = exports.handler!;
  /** 関数を起こす。入口が開いて次の段が始まったら、その知らせでも続けて起こす */
  const run = async (event: unknown) => {
    const before = deployed.length;
    const result = await handler(event);
    if (deployed.length > before) await handler({ detail: { stage: GATE, state: "STARTED" } });
    return result;
  };
  return {
    deployed,
    logs,
    run,
    /** 反映の要るマージが入る。前に待っていた実行は置き換わる */
    merge: async (id: string, notify = true) => {
      act("Source", id);
      waiting = id;
      const before = deployed.length;
      enter();
      if (deployed.length > before && notify) await handler({ detail: { stage: GATE, state: "STARTED" } });
    },
    /** 1 分ごとの起動をしながら時間を進める */
    pass: async (minutes: number) => {
      for (let i = 0; i < minutes; i += 1) {
        now += MINUTE;
        await run({});
      }
    },
    retry: () => act(GATE, latest!),
    hold: (reason: string) => (transition = { enabled: false, disabledReason: reason, lastChangedAt: new Date(now) }),
    open: () => transition.enabled,
  };
}

describe("まとめの入口", () => {
  it("1 時間の間に続けて入った複数のマージが、1 回の反映にまとまる", async () => {
    const w = world();
    await w.merge("a");
    for (const id of ["b", "c", "d"]) {
      await w.pass(10);
      await w.merge(id);
    }
    await w.pass(120);
    expect(w.deployed).toEqual([["a", 0], ["d", 60]]);
  });

  it("前の反映を始めてから 1 時間たっていれば、次のマージですぐ始まる", async () => {
    const w = world();
    await w.merge("a");
    await w.pass(75);
    await w.merge("b");
    expect(w.deployed).toEqual([["a", 0], ["b", 75]]);
  });

  it("1 時間たっていなければ、新しいマージが無くても、1 時間たった時点で始まる", async () => {
    const w = world();
    await w.merge("a");
    await w.pass(5);
    await w.merge("b");
    await w.pass(54);
    expect(w.deployed).toEqual([["a", 0]]);
    await w.pass(1);
    expect(w.deployed).toEqual([["a", 0], ["b", 60]]);
  });

  it("段が始まった知らせが届かなくても、次の 1 分ごとの起動で閉じる", async () => {
    const w = world();
    await w.merge("a", false);
    expect(w.open()).toBe(true);
    await w.pass(1);
    expect(w.open()).toBe(false);
  });

  it("間隔の値だけを変えると、始まる時刻が変わる", async () => {
    const w = world(20);
    await w.merge("a");
    await w.merge("b");
    await w.pass(30);
    expect(w.deployed).toEqual([["a", 0], ["b", 20]]);
  });

  it("同じ実行のやり直しは、間隔を数え直さない", async () => {
    const w = world();
    await w.merge("a");
    await w.pass(30);
    w.retry();
    await w.merge("b");
    await w.pass(30);
    expect(w.deployed).toEqual([["a", 0], ["b", 60]]);
  });

  it("閉じるときの理由は、AWS が許す文字だけで書く", () => {
    expect(DEPLOY_GATE_REASON).toMatch(/^[a-zA-Z0-9!@ ().*?-]{1,300}$/);
  });
});

describe("急ぎの反映", () => {
  const now = { deployNow: { reason: "反映を止めた不具合の直し" } };

  it("待っている最新の反映を待たずに始め、理由をログに残し、次のまとめをそこから数える", async () => {
    const w = world();
    await w.merge("a");
    await w.merge("b");
    await w.merge("c");
    await w.pass(10);
    expect(await w.run(now)).toEqual({ opened: true });
    await w.merge("d");
    expect(w.logs.map((line) => JSON.parse(line))).toEqual([{ event: "deploy_now", reason: now.deployNow.reason, execution: "c" }]);
    await w.pass(70);
    expect(w.deployed).toEqual([["a", 0], ["c", 10], ["d", 70]]);
  });

  it.each([{}, { reason: "" }, { reason: "  " }])("理由が無ければ断る（%j）", async (deployNow) => {
    const w = world();
    await w.merge("a");
    await w.merge("b");
    expect(await w.run({ deployNow })).toEqual({ opened: false, why: "no_reason" });
    expect(w.deployed).toHaveLength(1);
  });

  it("待っている反映が無ければ開けない", async () => {
    const w = world();
    await w.merge("a");
    expect(await w.run(now)).toEqual({ opened: false, why: "nothing_waiting" });
    expect(w.open()).toBe(false);
  });
});

it("人が止めた入口は、1 時間たっても、急ぎの反映を打っても開かない", async () => {
  const w = world();
  await w.merge("a");
  w.hold("stopped by operator");
  await w.merge("b");
  await w.pass(120);
  expect(await w.run({ deployNow: { reason: "急ぐ" } })).toEqual({ opened: false, why: "held" });
  expect(w.open()).toBe(false);
  expect(w.deployed).toEqual([["a", 0]]);
});
