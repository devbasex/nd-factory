import type { LaneRunItem } from "@nd-factory/contracts/machine-endpoint";
import { NDF_STATUS_RESULTS } from "@nd-factory/contracts/ndf-run";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { type MachineRow } from "@nd-factory/contracts/rows/local";
import type { LaneRow } from "@nd-factory/contracts/rows/sprints";
import { usageMonthCodec } from "@nd-factory/contracts/rows/teams";
import type { Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import type { Id } from "@nd-factory/core/ids";
import type * as ContractsData from "@nd-factory/contracts/data";
import { describe, expect, it, vi } from "vitest";
import { settleTransfers } from "../../src/modules/projects/index.ts";
import { failMachineLanes, stopTransferSprints } from "../../src/modules/sprints/index.ts";
import { hasCycle, LOST_MS, NOT_STARTED_MS, sprintStateOf, UNCLAIMED_MS } from "../../src/modules/sprints/state.ts";
import { bodyOf, machineRowNow, newEnv, register, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, HOST, human, id, INC, issue, MCH, MCH2, MEMBER, MEMBER_MCH, NO_PRJ, NO_SPRINT, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, type Result, T0, TEAM, uuid, world } from "./sprint-world.ts";

// 同時に動くレーンが 1 本までのプランを足す（今の表は上限なしの 1 行だけ）
vi.mock("@nd-factory/contracts/data", async (original) => {
  const data = await original<typeof ContractsData>();
  return { ...data, PLANS: [...data.PLANS, { ...data.PLANS[0], name: "one_lane", concurrency: 1 }] };
});

describe("始めると続けるをやめる（#632 の段 2）", () => {
  it("持ち主が始めても続けても、作らずに sprints_retired を返す", async () => {
    const w = world({ retired: true });
    expect(await w.start()).toMatchObject(refusal(409, "sprints_retired"));
    expect(w.table.rows("sprints")).toEqual([]);
    expect(w.openSprints()).toBe(0);
    const resumed = await w.call(human(OWNER), "lanes.resume", { project_id: PRJ, sprint_id: NO_SPRINT, lane_id: `lane_${uuid(0xdead)}`, version: 1 });
    expect(resumed).toMatchObject(refusal(409, "sprints_retired"));
  });
});

describe("スプリントを始める（F8）", () => {
  it("1 回の確定でリポジトリごとのレーンを作り、マシンのハートビートで割り当てて指示を渡す", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/api#3", "acme/web#7"] });
    expect(await w.sprint(id)).toMatchObject({ state: "running", place: "machine", inference: null, issues: ["acme/Web#12", "acme/api#3", "acme/Web#7"], lanes: { finished: 0, failed: 0, total: 2 }, started_by_name: "acme-dev" });
    expect(w.openSprints()).toBe(1);
    const lanes = await w.lanes(id);
    expect(lanes.map((l) => [l.repository, l.state, l.issues.map((i) => i["issue"])]).sort()).toEqual([
      ["acme/Web", "waiting", ["acme/Web#12", "acme/Web#7"]],
      ["acme/api", "waiting", ["acme/api#3"]],
    ]);
    expect(await w.heartbeat()).toMatchObject({ has_lane_instructions: true });
    const instructions = await w.instructions();
    expect(instructions).toHaveLength(2);
    expect(instructions.find((i) => i.repository === "acme/Web")).toMatchObject({ kind: "start", generation: 1, issues: [12, 7] });
    // 結果を受けるまで、同じ指示を返す
    expect(await w.instructions()).toEqual(instructions);
  });

  it("始められない理由を返し、何も作らない", async () => {
    const w = world();
    expect(await w.start({ machine_id: MEMBER_MCH })).toMatchObject(refusal(403, "not_machine_owner"));
    expect(await w.start({ machine_id: id("mch", 0xdead) })).toMatchObject(refusal(403, "not_machine_owner"));
    w.machine(MCH2, OWNER, { state: "deleted" });
    expect(await w.start({ machine_id: MCH2 })).toMatchObject(refusal(403, "not_machine_owner"));
    for (const over of [{ state: "pending" }, { lanes: undefined }, { lanes: { ...HOST, problems: ["ndf_too_old"] } }, { lanes: { ...HOST, problems: ["tmux_missing"] } }] as Partial<MachineRow>[]) {
      w.machine(MCH2, OWNER, over);
      expect(await w.start({ machine_id: MCH2 })).toMatchObject(refusal(409, "ndf_unusable"));
    }
    w.machine(MCH2, OWNER, { lanes: { ...HOST, repos: [{ repo: "acme/api", concurrency: 1 }] } });
    expect(await w.start({ machine_id: MCH2 })).toMatchObject(refusal(409, "repo_not_allowed"));
    w.machine(MCH2, OWNER, { enabled_team_ids: [OTHER_TEAM as Id<"team">] });
    expect(await w.start({ machine_id: MCH2 })).toMatchObject(refusal(409, "team_not_enabled"));
    expect(await w.start({ issues: ["acme/elsewhere#1"] })).toMatchObject(refusal(409, "repo_not_in_project"));
    expect(await w.start({ issues: ["acme/web#1", "acme/Web#1"] })).toMatchObject(refusal(400, "item_invalid"));
    expect(await w.start({}, delegation(OWNER))).toMatchObject(refusal(403, "human_only"));
    w.project(PRJ, TEAM, { transfer_in_progress: `trf_${uuid(5)}` as Id<"trf"> });
    expect(await w.start()).toMatchObject(refusal(409, "project_transfer_in_progress"));
    w.project(PRJ, TEAM, { progress_db_rotation_pending: true });
    expect(await w.start()).toMatchObject(refusal(409, "credential_rotation_in_progress"));
    expect(w.table.rows("sprints")).toEqual([]);
  });

  it("課題の題を GitHub から読んで持ち、読めない課題は題の無いまま始める", async () => {
    const issues = { "acme/Web": [issue(12, { title: "作り物の題" })], "acme/docs": "unreadable" as const, get "acme/api"(): never { throw new Error("GitHub に届かない"); } };
    const w = world({ issues });
    await w.started({ issues: ["acme/web#12", "acme/api#3", "acme/docs#4"] });
    const lanes = w.table.rows("sprints").filter((r) => String(r["sk"]).startsWith("LANE#")) as unknown as LaneRow[];
    expect(Object.fromEntries(lanes.flatMap((l) => l.issues.map((i) => [i.issue, i.title])))).toEqual({ "acme/Web#12": "作り物の題", "acme/api#3": undefined, "acme/docs#4": undefined });
  });

  it("月の上限額に届いたチームでは始めない", async () => {
    const w = world({ plan: "one_lane" });
    const team = w.table.row("teams", { pk: `TEAM#${TEAM}`, sk: "TEAM" });
    w.table.seed("teams", { ...team, monthly_cap: { amount_minor: 100, currency: "JPY" } });
    w.table.seed("teams", writeRow(usageMonthCodec, { schema_version: 1, version: 1, incarnation: INC, team_id: TEAM, month: "2026-12", used_amount_minor: 100, used_currency: "JPY" } as never));
    expect(await w.start()).toMatchObject(refusal(403, "monthly_cap_reached"));
  });

  it("前後の順が輪になるか、選んでいないリポジトリを指せば断る", async () => {
    const w = world();
    const issues = ["acme/web#1", "acme/api#2"];
    expect(await w.start({ issues, lanes: [{ repository: "acme/web", after: ["acme/api"] }, { repository: "acme/api", after: ["acme/web"] }] })).toMatchObject(refusal(400, "item_invalid"));
    expect(await w.start({ issues, lanes: [{ repository: "acme/web", after: ["acme/docs"] }] })).toMatchObject(refusal(400, "item_invalid"));
    expect(hasCycle(new Map([["a", ["b"]], ["b", ["c"]], ["c", ["a"]]]))).toBe(true);
    expect(hasCycle(new Map([["a", ["b", "c"]], ["b", ["c"]], ["c", []]]))).toBe(false);
  });

  it("同じ課題のスプリントを同時に始めると 1 つだけ通り、ほかは issue_in_progress（I7）", async () => {
    const w = world();
    const results = await Promise.all([w.start(), w.start({ issues: ["acme/Web#12", "acme/api#1"] }), w.start({ machine_id: MCH2 })]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([expect.objectContaining(refusal(409, "issue_in_progress")), expect.objectContaining(refusal(409, "issue_in_progress"))]);
    expect(w.openSprints()).toBe(1);
    expect(await w.start()).toMatchObject(refusal(409, "issue_in_progress"));
  });

  it("レーンが終われば、同じ課題でまた始められる", async () => {
    const w = world();
    const first = await w.started();
    expect(await w.call(human(OWNER), "sprints.cancel", { sprint_id: first, version: 1 })).toMatchObject({ ok: true, item: { state: "canceled" } });
    await w.started();
    expect(w.openSprints()).toBe(1);
  });
});

describe("割り当てと枠（#59）", () => {
  it("マシンの上限まで割り当て、終わったら枠を返して次を割り当てる", async () => {
    const w = world({ host: { max_lanes: 1 } });
    const first = await w.started();
    w.now.ms += 1000;
    const second = await w.started({ issues: ["acme/web#13"] });
    const laneId = await w.launch(first);
    await w.heartbeat();
    expect([(await w.lane(first)).state, (await w.lane(second)).state]).toEqual(["running", "waiting"]);
    expect([w.slots(MCH), w.slots(TEAM)]).toEqual([1, 1]);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done" }])]);
    expect([(await w.lane(first)).state, (await w.lane(second)).state]).toEqual(["finished", "assigned"]);
    expect([w.slots(MCH), w.slots(TEAM)]).toEqual([1, 1]);
  });

  it("ほかのマシンと同時に割り当てても、チームの上限を超えない", async () => {
    const w = world({ plan: "one_lane" });
    await w.started();
    await w.started({ machine_id: MCH2, issues: ["acme/web#13"] });
    await Promise.all([w.heartbeat(), w.heartbeat([], MCH2)]);
    expect(w.slots(TEAM)).toBe(1);
    expect(w.table.rows("sprints").filter((r) => r["state"] === "assigned")).toHaveLength(1);
  });

  it("返す処理が 2 回走っても、枠は減りすぎない", async () => {
    const w = world();
    const first = await w.started();
    await w.started({ issues: ["acme/api#1"] });
    const laneId = await w.launch(first);
    const done = [w.run(laneId, [{ issue: 12, result: "done" }])];
    expect(w.slots(TEAM)).toBe(2);
    await Promise.all([w.heartbeat(done), w.heartbeat(done)]);
    await w.heartbeat(done);
    expect([w.slots(MCH), w.slots(TEAM)]).toEqual([1, 1]);
    expect(w.openSprints()).toBe(1);
  });

  it("受け取られない割り当ては、ほかのマシンのハートビートでも枠を返して待ちへ戻る", async () => {
    const w = world({ plan: "one_lane" });
    const first = await w.started();
    const second = await w.started({ machine_id: MCH2, issues: ["acme/web#13"] });
    await w.heartbeat();
    w.now.ms += UNCLAIMED_MS;
    await w.heartbeat([], MCH2);
    expect([(await w.lane(first)).state, (await w.lane(second)).state]).toEqual(["waiting", "assigned"]);
    expect([w.slots(MCH), w.slots(MCH2), w.slots(TEAM)]).toEqual([0, 1, 1]);
    // 前の世代の指示の結果は、今の状態を変えない
    expect(await w.report([{ lane_id: (await w.lane(first)).lane_id as Id<"lane">, generation: 1, state: "launched" }])).toEqual(["closed"]);
  });

  it("持ち主がチームの席を失った後は割り当てない", async () => {
    const w = world();
    const id = await w.started();
    await w.db.transactWrite([{ table: "teams", op: "delete", key: { pk: `TEAM#${TEAM}`, sk: `SEAT#${OWNER}` }, condition: { kind: "exists", path: "pk" }, onConflict: "fail" }]);
    await w.heartbeat();
    expect(await w.instructions()).toEqual([]);
    // 持ち主は席が無いので、ほかのメンバーが読む
    expect(await w.lanes(id, human(MEMBER))).toMatchObject([{ state: "waiting" }]);
  });

  it("割り当ての移しの間と、リポジトリの許しが消えた間は割り当てない", async () => {
    const w = world();
    const id = await w.started();
    w.project(PRJ, TEAM, { running_sprints: 1, transfer_in_progress: `trf_${uuid(5)}` as Id<"trf"> });
    await w.heartbeat();
    expect((await w.lane(id)).state).toBe("waiting");
    w.project(PRJ, TEAM, { running_sprints: 1 });
    w.machine(MCH, OWNER, { lanes: { ...HOST, repos: [] } });
    await w.heartbeat();
    expect((await w.lane(id)).state).toBe("waiting");
    w.machine(MCH, OWNER, { enabled_team_ids: [] });
    await w.heartbeat();
    expect((await w.lane(id)).state).toBe("waiting");
    // 使用するチームを選んでいない、前の形の行（--lane-repo で許したリポジトリだけを持つ）は、そのまま流せる
    w.machine(MCH);
    await w.heartbeat();
    expect((await w.lane(id)).state).toBe("assigned");
  });
});

describe("進みを受ける（I6・I7・I13）", () => {
  it("NDF の値を課題の状態に訳し、レーンとスプリントを数え直す", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/web#13"] });
    const laneId = await w.launch(id);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "running", step: "実装", usd: 1.239 }])]);
    expect(await w.lane(id)).toMatchObject({ state: "running", phase: "実装", issues: [{ issue: "acme/Web#12", state: "running", usd: { amount_minor: 124, currency: "USD" } }, { state: "waiting" }] });
    expect(await w.sprint(id)).toMatchObject({ phase: "実装" });
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "waiting", step: "設計", pr: 80 }])]);
    expect(await w.lane(id)).toMatchObject({ state: "waiting_human", issues: [{ state: "waiting_human", pull_request: "https://github.com/acme/Web/pull/80" }, {}] });
    expect(await w.sprint(id)).toMatchObject({ state: "stopped" });
    expect((await w.read(human(OWNER), "waiting_counts.get", {})).item).toEqual({ waiting: 1, stopped: 0 });
    expect(w.slots(TEAM)).toBe(0);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done" }, { issue: 13, result: "partial", unmet: ["実機で確かめる"] }])]);
    expect(await w.lane(id)).toMatchObject({ state: "finished", issues: [{ state: "done", pull_request: "https://github.com/acme/Web/pull/80" }, { state: "partial", unmet: ["実機で確かめる"] }] });
    expect(await w.sprint(id)).toMatchObject({ state: "finished", lanes: { finished: 1, failed: 0, total: 1 }, ended_at: new Date(T0).toISOString(), end_reason: null });
    expect(w.openSprints()).toBe(0);
  });

  it("NDF が --status で返す result は、どれも訳せる", async () => {
    for (const result of NDF_STATUS_RESULTS) {
      const w = world();
      const id = await w.started();
      await w.heartbeat([w.run(await w.launch(id), [{ issue: 12, result }])]);
      expect(await w.lane(id), result).toMatchObject({ issues: [{ unreadable: null }] });
    }
  });

  it("知らない result と status_version では状態を変えず、読めないことを示す（I6）", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "running" }])]);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "paused_by_moon", reason: "done. すべて完了した" }])]);
    expect(await w.lane(id)).toMatchObject({ state: "running", issues: [{ state: "running", unreadable: "paused_by_moon" }] });
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done" }], { status_version: "2" })]);
    expect(await w.lane(id)).toMatchObject({ state: "running", status_unreadable: true, issues: [{ state: "running" }] });
    expect((await w.events(id)).map((e) => e["kind"])).toEqual(["assigned", "running", "running", "unreadable", "unreadable"]);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "running" }])]);
    expect(await w.lane(id)).toMatchObject({ status_unreadable: false, issues: [{ unreadable: null }] });
  });

  it("reason の文から状態も理由の種類も決めない（I6）", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "stopped", reason: "利用上限に届いた。ログインが切れた。done" }])]);
    expect(await w.lane(id)).toMatchObject({ state: "stopped", stop_reason: "run_stopped", issues: [{ state: "stopped", stop_reason: "run_stopped", stop_text: "利用上限に届いた。ログインが切れた。done" }] });
    // 文はマシンの持ち主本人にだけ出す
    expect((await w.lanes(id, human(MEMBER)))[0]).toMatchObject({ can_resume: false, issues: [{ stop_reason: "run_stopped", stop_text: null }] });
  });

  it("同じ進みの一覧を 2 回受けても事象は 1 件（I13）", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    const runs = [w.run(laneId, [{ issue: 12, result: "running", step: "実装", pr: 5 }])];
    const before = (await w.events(id)).length;
    await Promise.all([w.heartbeat(runs), w.heartbeat(runs)]);
    await w.heartbeat(runs);
    const events = await w.events(id);
    expect(events).toHaveLength(before + 1);
    expect(events.at(-1)).toMatchObject({ kind: "running", issue: "acme/Web#12", step: "実装", pr: 5 });
    expect(events.map((e) => e["seq"])).toEqual(events.map((_, k) => k + 1));
    // 額だけの変わりは事象にしない
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "running", step: "実装", pr: 5, usd: 3 }])]);
    expect(await w.events(id)).toHaveLength(before + 1);
    expect((await w.lane(id)).issues[0]).toMatchObject({ usd: { amount_minor: 300 } });
  });

  it("前の世代の結果と、割り当ての前に書かれた記録は、今の状態を変えない（I7）", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    const old = w.run(laneId, [{ issue: 12, result: "stopped", reason: "検査が落ちた" }]);
    await w.heartbeat([old]);
    w.now.ms += 60_000;
    const stopped = await w.lane(id);
    expect(await w.call(human(OWNER), "lanes.resume", { project_id: PRJ, sprint_id: id, lane_id: laneId, version: stopped.version })).toMatchObject({ ok: true, item: { state: "waiting" } });
    await w.launch(id);
    await w.heartbeat([{ ...old, items: [{ ...(old.items[0] as LaneRunItem), result: "done" }] }]);
    await w.heartbeat([{ ...old, generation: 2 }]);
    expect(await w.lane(id)).toMatchObject({ state: "running", issues: [{ state: "waiting" }] });
    expect(await w.report([{ lane_id: laneId as Id<"lane">, generation: 1, state: "failed", reason: "launch_failed", text: null }])).toEqual(["closed"]);
    expect((await w.lane(id)).state).toBe("running");
  });

  it("プロセスが消えたままなら、決めた時間の後に止まったとする", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    const lost = () => w.heartbeat([w.run(laneId, [{ issue: 12, result: "lost" }])]);
    await lost();
    expect((await w.lane(id)).state).toBe("running");
    w.now.ms += LOST_MS;
    await lost();
    expect(await w.lane(id)).toMatchObject({ state: "stopped", stop_reason: "run_lost" });
  });

  it("起動した後にどの課題も動き出さなければ、決めた時間の後に止まったとし、続きから流せる（#576）", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    w.now.ms += NOT_STARTED_MS - 1;
    await w.heartbeat([w.run(laneId, [])]);
    expect(await w.lane(id)).toMatchObject({ state: "running" });
    w.now.ms += 1;
    await w.heartbeat([w.run(laneId, [])]);
    expect(await w.lane(id)).toMatchObject({ state: "stopped", stop_reason: "run_not_started", can_resume: false });
    // 遅れて動き出したら、進みに従う
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "running", attach: "tmux -L acme attach" }])]);
    expect(await w.lane(id)).toMatchObject({ state: "running", issues: [{ attach: "tmux -L acme attach" }] });
    expect((await w.lanes(id, human(MEMBER)))[0]?.issues[0]).toMatchObject({ attach: null });
  });

  it.each([
    { kind: "login_missing", add: { config_dir: "/home/acme/.claude" }, reason: "login_required", shown: { stop_config_dir: "/home/acme/.claude" } },
    { kind: "usage_limit", add: { resets_at: "2026-12-14T05:00:00.000Z" }, reason: "account_limit", shown: { stop_resets_at: "2026-12-14T05:00:00.000Z" } },
    { kind: "input_wait", add: { attach: "tmux -L acme attach" }, reason: "input_wait", shown: { attach: "tmux -L acme attach" } },
    { kind: "relaunch_limit", add: {}, reason: "relaunch_limit", shown: {} },
    // 知らない種類は訳さず、NDF の理由の文を見せる
    { kind: "stopped_by_moon", add: {}, reason: "run_stopped", shown: {} },
  ])("始める前に止まった理由 $kind を、10 分を待たずに種類の値から訳す（#605）", async ({ kind, add, reason, shown }) => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "stopped", reason: "NDF の理由の文", stop: { kind, detail: "NDF の理由の文", at: new Date(w.now.ms).toISOString(), ...add } }])]);
    const none = { stop_config_dir: null, stop_resets_at: null, attach: null };
    expect(await w.lane(id)).toMatchObject({ state: "stopped", stop_reason: reason, can_resume: false, issues: [{ state: "stopped", stop_reason: reason, stop_text: "NDF の理由の文", ...none, ...shown }] });
    // 添える値は、マシンの持ち主本人にだけ出す
    expect((await w.lanes(id, human(MEMBER)))[0]).toMatchObject({ issues: [{ stop_reason: reason, stop_text: null, ...none }] });
  });

  it("前に流した記録が残る課題でも、今の指示で始める前に止まった理由を読む。前の理由は読まない（#605）", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    const iso = (ms: number) => new Date(ms).toISOString();
    const run = (at: number) => w.heartbeat([w.run(laneId, [{ issue: 12, result: "done", reason: "前の理由", updated_at: iso(w.now.ms - 3_600_000), stop: { kind: "login_missing", detail: "今の理由", at: iso(at) } }])]);
    await run(w.now.ms - 3_600_000);
    expect(await w.lane(id)).toMatchObject({ state: "running", stop_reason: null });
    await run(w.now.ms);
    expect(await w.lane(id)).toMatchObject({ state: "stopped", stop_reason: "login_required", issues: [{ state: "stopped", stop_text: "今の理由" }] });
  });

  it("プロセスが消えていても、繰り返しが諦めたと分かれば 10 分を待たない。知らない種類なら待ち、理由の文を添える（#605）", async () => {
    const w = world();
    const id = await w.started();
    const laneId = await w.launch(id);
    const lost = (kind: string) => w.heartbeat([w.run(laneId, [{ issue: 12, result: "lost", stop: { kind, detail: "NDF の理由の文", at: new Date(w.now.ms).toISOString() } }])]);
    await lost("stopped_by_moon");
    expect((await w.lane(id)).state).toBe("running");
    w.now.ms += LOST_MS;
    await lost("stopped_by_moon");
    expect(await w.lane(id)).toMatchObject({ stop_reason: "run_lost", issues: [{ stop_text: "NDF の理由の文" }] });
    const other = world();
    const otherId = await other.started();
    const otherLane = await other.launch(otherId);
    await other.heartbeat([other.run(otherLane, [{ issue: 12, result: "lost", stop: { kind: "relaunch_limit", detail: "諦めた", at: new Date(other.now.ms).toISOString() } }])]);
    expect(await other.lane(otherId)).toMatchObject({ state: "stopped", stop_reason: "relaunch_limit" });
  });

  it("起動できなければ、理由の種類と文を持って止まる", async () => {
    const w = world();
    const id = await w.started();
    await w.heartbeat();
    const [instruction] = await w.instructions();
    const result = { lane_id: (instruction as { lane_id: string }).lane_id, generation: 1, state: "failed", reason: "login_required", text: "claude のログインが要る" } as const;
    expect(await w.report([result])).toEqual(["recorded"]);
    expect(await w.report([result])).toEqual(["recorded"]);
    expect(await w.lane(id)).toMatchObject({ state: "stopped", stop_reason: "login_required", issues: [{ stop_text: "claude のログインが要る" }] });
    expect((await w.events(id)).map((e) => e["kind"])).toEqual(["assigned", "stopped"]);
    expect(w.slots(MCH)).toBe(0);
  });

  it("マシンが 600 秒つながらなくても状態を変えず、つながらない時刻を添える", async () => {
    const w = world();
    const id = await w.started();
    await w.launch(id);
    expect((await w.lane(id)).offline_since).toBeNull();
    w.now.ms += 600_001;
    expect(await w.lane(id)).toMatchObject({ state: "running", offline_since: new Date(T0).toISOString() });
  });

  it("登録を解除したマシンのレーンは machine_lost で失敗になり、後ろも取り消す", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/api#1"], lanes: [{ repository: "acme/api", after: ["acme/web"] }] });
    await w.launch(id);
    await failMachineLanes(w.db, MCH, w.now.ms, w.log);
    await failMachineLanes(w.db, MCH, w.now.ms, w.log);
    expect([(await w.lane(id)).state, (await w.lane(id, "acme/api")).state]).toEqual(["failed", "canceled"]);
    expect(await w.sprint(id)).toMatchObject({ state: "canceled", end_reason: "machine_lost", lanes: { finished: 0, failed: 1, total: 2 } });
    expect([w.slots(MCH), w.slots(TEAM), w.openSprints()]).toEqual([0, 0, 0]);
  });
});

describe("続きから流す（F13）", () => {
  it("同じレーンで終わっていない番号だけの指示を作り、履歴と費用は 1 本につながる", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/web#13", "acme/web#14"] });
    const laneId = await w.launch(id);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done", usd: 2 }, { issue: 13, result: "stopped", step: "実装", usd: 1 }])]);
    const stopped = await w.lane(id);
    expect(stopped).toMatchObject({ state: "stopped", can_resume: false });
    const resume = (over: object = {}, principal = human(OWNER)) => w.call(principal, "lanes.resume", { project_id: PRJ, sprint_id: id, lane_id: laneId, version: stopped.version, ...over });
    expect(await resume({}, human(MEMBER))).toMatchObject(refusal(403, "not_machine_owner"));
    expect(await resume({ version: 1 })).toMatchObject(refusal(409, "version_mismatch"));
    expect(await resume()).toMatchObject({ ok: true, item: { lane_id: laneId, state: "waiting" } });
    expect(await resume({ version: (await w.lane(id)).version })).toMatchObject(refusal(409, "state_mismatch"));
    await w.heartbeat();
    expect(await w.instructions()).toEqual([{ lane_id: laneId, generation: 2, kind: "resume", repository: "acme/Web", issues: [13, 14] }]);
    expect((await w.lanes(id)).map((l) => l.issues.map((i) => [i["state"], (i["usd"] as { amount_minor: number } | null)?.amount_minor]))).toEqual([[["done", 200], ["waiting", 100], ["waiting", undefined]]]);
    expect((await w.events(id)).map((e) => e["kind"])).toEqual(["assigned", "running", "done", "stopped", "resumed", "assigned"]);
    expect((await w.read(human(OWNER), "sprints.list", {})).items).toHaveLength(1);
  });
});

describe("取り消しと、スプリントの終わりの決まり（#87）", () => {
  it("動いていないレーンを取り消し、動いているレーンは止まったと届くまで取り消しの途中にする。途中しか無ければ lane_running", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/api#1", "acme/docs#2"], lanes: [{ repository: "acme/api", after: ["acme/web"] }, { repository: "acme/docs", after: ["acme/api"] }] });
    const laneId = await w.launch(id);
    const cancel = async (version?: number) => w.call(human(OWNER), "sprints.cancel", { sprint_id: id, version: version ?? ((await w.sprint(id))["version"] as number) });
    expect(await cancel(99)).toMatchObject(refusal(409, "version_mismatch"));
    expect(await cancel()).toMatchObject({ ok: true, item: { state: "running" } });
    expect((await w.lanes(id)).map((l) => [l.state, l.canceling]).sort()).toEqual([["canceled", false], ["canceled", false], ["running", true]]);
    expect(await cancel()).toMatchObject(refusal(409, "lane_running"));
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done" }])]);
    expect(await w.sprint(id)).toMatchObject({ state: "finished" });
    expect(await cancel()).toMatchObject(refusal(409, "state_mismatch"));
  });

  // 2 件を流しているスプリントを取り消したところ
  async function cancelingLane() {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/web#13"] });
    const laneId = await w.launch(id);
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "running" }, { issue: 13, result: "running" }])]);
    expect(await w.call(human(OWNER), "sprints.cancel", { sprint_id: id, version: (await w.sprint(id))["version"] })).toMatchObject({ ok: true, item: { state: "running" } });
    const stopped = (items: Parameters<typeof w.run>[1], generation = 1) => w.report([{ ...w.run(laneId, items), state: "stopped", generation }]);
    return { w, id, laneId, stopped };
  }

  it("動いているレーンには止める指示を出し、止まったと届いてから取り消しにする。止まる前に終わった課題は終わったまま残す（#576）", async () => {
    const { w, id, laneId, stopped } = await cancelingLane();
    expect(await w.heartbeat()).toMatchObject({ has_lane_instructions: true });
    const instruction = { kind: "stop", lane_id: laneId, generation: 1, repository: "acme/Web", issues: [12, 13] };
    expect(await w.instructions()).toEqual([instruction]);
    // 止まったと届くまでは、同じ指示を返し、取り消しの途中と示す。進みだけでは確定しない
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "running" }, { issue: 13, result: "stopped_by_user" }])]);
    expect(await w.instructions()).toEqual([instruction]);
    expect(await w.lane(id)).toMatchObject({ state: "running", canceling: true, can_resume: false });
    // 前の世代の知らせでは変えない（I7）
    expect(await stopped([], 9)).toEqual(["closed"]);
    expect(await stopped([{ issue: 12, result: "done", pr: 80 }, { issue: 13, result: "stopped_by_user" }])).toEqual(["recorded"]);
    expect(await w.lane(id)).toMatchObject({ state: "canceled", canceling: false, issues: [{ state: "done" }, { state: "dropped" }] });
    expect(await w.sprint(id)).toMatchObject({ state: "canceled", end_reason: "canceled" });
    expect(w.slots(TEAM)).toBe(0);
    expect(await w.heartbeat()).toEqual({});
    await w.started({ issues: ["acme/web#13"] });
  });

  it("止める前にどの課題も終わっていれば、レーンは完了になる（#576）", async () => {
    const { w, id, stopped } = await cancelingLane();
    expect(await stopped([{ issue: 12, result: "done" }, { issue: 13, result: "partial", unmet: ["実機で確かめる"] }])).toEqual(["recorded"]);
    expect(await w.sprint(id)).toMatchObject({ state: "finished", end_reason: null });
  });

  it("止まったと届く前のレーンは、止まっていても続きから流せない（#576）", async () => {
    const { w, id, laneId } = await cancelingLane();
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "stopped_by_user" }])]);
    await w.heartbeat([w.run(laneId, [{ issue: 13, result: "stopped_by_user" }])]);
    const lane = await w.lane(id);
    expect(lane).toMatchObject({ state: "stopped", stop_reason: "stopped_by_user", canceling: true, can_resume: false });
    expect(await w.call(human(OWNER), "lanes.resume", { project_id: PRJ, sprint_id: id, lane_id: laneId, version: lane.version })).toMatchObject(refusal(409, "state_mismatch"));
  });

  it("前のレーンを取り消すと、後ろのレーンを末端まで取り消す", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/api#1", "acme/docs#2"], lanes: [{ repository: "acme/api", after: ["acme/web"] }, { repository: "acme/docs", after: ["acme/api"] }] });
    expect(await w.call(human(OWNER), "sprints.cancel", { sprint_id: id, version: 1 })).toMatchObject({ ok: true, item: { state: "canceled" } });
    expect((await w.lanes(id)).map((l) => l.state)).toEqual(["canceled", "canceled", "canceled"]);
    expect((await w.sprint(id))["end_reason"]).toBe("canceled");
    expect(w.openSprints()).toBe(0);
  });

  it("前のレーンがすべて完了してから、後ろのレーンを割り当てる", async () => {
    const w = world();
    const id = await w.started({ issues: ["acme/web#12", "acme/api#1"], lanes: [{ repository: "acme/api", after: ["acme/web"] }] });
    const laneId = await w.launch(id);
    await w.heartbeat();
    expect((await w.lane(id, "acme/api")).state).toBe("waiting");
    await w.heartbeat([w.run(laneId, [{ issue: 12, result: "done" }])]);
    expect((await w.lane(id, "acme/api")).state).toBe("assigned");
  });

  const lane = (lane_id: string, state: LaneRow["state"], after: string[] = []) => [lane_id, { lane_id, state, after } as unknown as LaneRow] as const;
  it.each([
    ["動いているレーンがある", [lane("a", "running"), lane("b", "stopped")], "running"],
    ["始められる待ちがある", [lane("a", "stopped"), lane("b", "waiting")], "running"],
    ["前のレーンが動いている待ち", [lane("a", "assigned"), lane("b", "waiting", ["a"])], "running"],
    ["止まったレーンと、その後ろの待ちだけ", [lane("a", "stopped"), lane("b", "waiting", ["a"]), lane("c", "waiting", ["b"])], "stopped"],
    ["人を待つレーンだけが残る", [lane("a", "finished"), lane("b", "waiting_human")], "stopped"],
    ["すべて終わり、完了がある", [lane("a", "finished"), lane("b", "failed"), lane("c", "canceled")], "finished"],
    ["すべて終わり、完了が無い", [lane("a", "failed"), lane("b", "canceled")], "canceled"],
  ] as const)("スプリントの状態の表: %s → %s", (_name, lanes, expected) => {
    expect(sprintStateOf(new Map(lanes))).toBe(expected);
  });
});

describe("読み出し（F7・F9）", () => {
  it("割り当ての外の主体には、どの読み出しも存在しないときと同じ応答を返す（I2）", async () => {
    const w = world();
    const id = await w.started();
    await w.heartbeat();
    const cases = [
      ["sprints.get", { sprint_id: id }, { sprint_id: NO_SPRINT }],
      ["sprints.list", { project_ids: [PRJ] }, { project_ids: [NO_PRJ] }],
      ["lanes.list", { project_ids: [PRJ], sprint_id: id }, { project_ids: [NO_PRJ], sprint_id: NO_SPRINT }],
      ["progress_events.list", { project_ids: [PRJ], sprint_id: id }, { project_ids: [NO_PRJ], sprint_id: NO_SPRINT }],
      ["issue_candidates.list", { project_id: PRJ }, { project_id: NO_PRJ }],
    ] as const;
    for (const [operation, real, none] of cases) {
      const answer = await w.read(human(OUTSIDER), operation, real);
      expect(answer, operation).toMatchObject({ ok: false, status: 404 });
      expect(answer, operation).toEqual(await w.read(human(OUTSIDER), operation, none));
    }
    // 自分のプロジェクトの ID を添えても、ほかのプロジェクトのスプリントの中身は出ない
    expect((await w.read(human(OUTSIDER), "lanes.list", { project_ids: [OTHER_PRJ], sprint_id: id })).items).toEqual([]);
    expect((await w.read(human(OUTSIDER), "progress_events.list", { project_ids: [OTHER_PRJ], sprint_id: id })).items).toEqual([]);
    expect((await w.read(human(OUTSIDER), "sprints.list", {})).items).toEqual([]);
    expect((await w.read(human(OUTSIDER), "waiting_counts.get", {})).item).toEqual({ waiting: 0, stopped: 0 });
    expect(await w.call(human(OUTSIDER), "sprints.cancel", { sprint_id: id, version: 1 })).toMatchObject({ status: 404 });
  });

  it("一覧と事象を、新しい順にカーソルで分けて返す", async () => {
    const w = world();
    const ids: string[] = [];
    for (let n = 1; n <= 3; n += 1) {
      ids.unshift(await w.started({ issues: [`acme/web#${n}`] }));
      w.now.ms += 1000;
    }
    const first = await w.read(human(MEMBER), "sprints.list", { limit: 2 });
    expect(first.items.map((s) => s["sprint_id"])).toEqual(ids.slice(0, 2));
    const rest = await w.read(human(MEMBER), "sprints.list", { limit: 2, cursor: first.next_cursor });
    expect([rest.items.map((s) => s["sprint_id"]), rest.next_cursor]).toEqual([ids.slice(2), null]);
    expect((await w.read(human(MEMBER), "sprints.list", { states: ["finished"] })).items).toEqual([]);

    const id = ids[2] as string;
    await w.launch(id);
    const page = { project_ids: [PRJ], sprint_id: id, limit: 1 };
    const newest = await w.read(human(OWNER), "progress_events.list", page);
    expect(newest).toMatchObject({ items: [{ seq: 2, kind: "running" }], next_cursor: "2" });
    expect(await w.read(human(OWNER), "progress_events.list", { ...page, cursor: "2" })).toMatchObject({ items: [{ seq: 1, kind: "assigned" }], next_cursor: null });
  });
});

describe("課題の候補（#568・#255）", () => {
  const many = Array.from({ length: 190 }, (_, k) => issue(k + 1, { milestone: k % 50 === 0 ? "v1" : null }));
  const all = async (w: ReturnType<typeof world>, item: object) => {
    const rows: Record<string, unknown>[] = [];
    let cursor: string | null = null;
    do {
      const page: Result = await w.read(human(OWNER), "issue_candidates.list", { project_id: PRJ, ...item, ...(cursor === null ? {} : { cursor }) });
      expect(page).toMatchObject({ ok: true });
      rows.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor !== null);
    return rows;
  };

  it("190 件あるリポジトリもカーソルで最後まで読め、リポジトリとマイルストーンで絞れる", async () => {
    const w = world({ issues: { "acme/Web": many, "acme/api": [issue(1)], "acme/docs": "unreadable" } });
    expect(await all(w, {})).toHaveLength(191);
    expect(await all(w, { repository: "acme/web" })).toHaveLength(190);
    const marked = await all(w, { milestone: "v1" });
    expect(marked.map((r) => r["issue"])).toEqual(["acme/Web#1", "acme/Web#51", "acme/Web#101", "acme/Web#151"]);
    expect((await all(w, { query: "#190" })).map((r) => r["number"])).toEqual([190]);
  });

  it("番号で指した課題を返し、指せないときは理由を分ける", async () => {
    const w = world({ issues: { "acme/Web": many, "acme/docs": "unreadable" } });
    const one = (ref: string) => w.read(human(OWNER), "issue_candidates.list", { project_id: PRJ, issue: ref });
    expect((await one("acme/web#188")).items).toMatchObject([{ issue: "acme/Web#188", author: "acme-dev" }]);
    expect(await one("acme/elsewhere#1")).toMatchObject(refusal(409, "repo_not_in_project"));
    expect(await one("acme/docs#1")).toMatchObject(refusal(409, "issues_unreadable"));
    expect(await one("acme/web#999")).toMatchObject(refusal(409, "issue_not_open"));
  });

  it("どのリポジトリの課題も読めなければ issues_unreadable", async () => {
    const w = world({ issues: { "acme/Web": "unreadable", "acme/api": "unreadable", "acme/docs": "unreadable" } });
    expect(await w.read(human(OWNER), "issue_candidates.list", { project_id: PRJ })).toMatchObject(refusal(409, "issues_unreadable"));
  });
});

describe("実行の場所（F17 の手元のマシンの部分）", () => {
  it("持ち主だけが手元のマシンに変えられ、ホステッドは断る", async () => {
    const w = world();
    const item = { team_id: TEAM, place: "machine", inference: "managed", version: 1 };
    expect(await w.call(human(OWNER), "execution_settings.update", { ...item, place: "hosted" }, false)).toMatchObject(refusal(403, "place_not_allowed"));
    expect(await w.call(human(MEMBER), "execution_settings.update", item, false)).toMatchObject({ ok: false, status: 403 });
    expect(await w.call(human(OWNER), "execution_settings.update", item, false)).toMatchObject({ ok: true, item: { version: 2 } });
    expect(await w.call(human(OWNER), "execution_settings.update", item, false)).toMatchObject(refusal(409, "version_mismatch"));
    expect((await w.read(human(MEMBER), "execution_settings.get", { team_id: TEAM })).item).toMatchObject({ place: "machine", version: 2 });
  });
});

describe("エンドポイント machine の上のレーンのやりとり", () => {
  it("ハートビートで流せるリポジトリを知らせ、指示を受け取り、起動の結果を返す", async () => {
    const e = await newEnv();
    const first = await register(e, { lanes: HOST });
    expect(machineRowNow(e)?.["lanes"]).toEqual(HOST);
    expect(bodyOf(first.response)).not.toHaveProperty("lanes");
    const list = await send(e, { path: "/v1/machine/lane_instructions/list", body: {}, token: first.token, nonce: first.nonce });
    expect([list.statusCode, bodyOf(list)]).toEqual([200, expect.objectContaining({ instructions: [] })]);
    const results = [{ lane_id: `lane_${uuid(7)}`, generation: 1, state: "launched" }];
    const reported = await send(e, { path: "/v1/machine/lane_instruction_results/create", body: { results }, token: first.token, nonce: serverNonceOf(list) });
    expect([reported.statusCode, bodyOf(reported)]).toEqual([200, expect.objectContaining({ results: ["closed"] })]);
    const broken = await send(e, { path: "/v1/machine/lane_instruction_results/create", body: { results: [] }, token: first.token, nonce: serverNonceOf(reported) });
    expect(broken.statusCode).toBe(400);
  });
});

describe("割り当てを移す・閉じる（F6・#285）", () => {
  const PROJECT_KEY = { pk: `PROJECT#${PRJ}`, sk: "PROJECT" };
  // 移す人は、移す先のチームにも席を持つ。受け入れるのは移す先の持ち主（OUTSIDER）
  function transferWorld() {
    const w = world();
    w.seat(OTHER_TEAM, OWNER, "member");
    const project = async (principal = human(OWNER)) => (await w.read(principal, "projects.get", { project_id: PRJ })).item;
    const version = () => Number(w.table.row("projects", PROJECT_KEY)?.["version"]);
    const move = (principal = human(OWNER), over: object = {}) => w.call(principal, "project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: version(), ...over });
    const moved = async () => (await move()).item["transfer_id"] as string;
    const incoming = async (principal = human(OUTSIDER)) => (await w.read(principal, "project_transfers.list", { team_id: OTHER_TEAM })).items;
    const accept = (transfer_id: string, principal = human(OUTSIDER), over: object = {}) => w.read(principal, "project_transfers.accept", { transfer_id, team_id: OTHER_TEAM, version: version(), ...over });
    const withdraw = (transfer_id: string, principal = human(OWNER)) => w.read(principal, "project_transfers.delete", { transfer_id, project_id: PRJ, version: version() });
    const close = (principal = human(OWNER)) => w.read(principal, "projects.close", { project_id: PRJ, version: version() });
    const settle = (outOfTime = false) => settleTransfers({ db: w.db, clock: createClock(() => w.now.ms), log: w.log, stopSprints: stopTransferSprints }, () => outOfTime);
    const assignments = () => w.table.rows("projects").filter((r) => String(r["sk"]).startsWith("ASSIGN#"));
    return { ...w, projectView: project, version, move, moved, incoming, accept, withdraw, close, settle, assignments };
  }

  it("S7-3: 移す先の持ち主が受け入れると、移す前のチームから見えなくなり、移す先から見える", async () => {
    const w = transferWorld();
    const transferId = await w.moved();
    expect(await w.projectView(human(MEMBER))).toMatchObject({ team_id: TEAM, transfer: { transfer_id: transferId, to_team_id: OTHER_TEAM, to_team_name: "acme", state: "waiting" } });
    // 受け入れの前は、移す先の持ち主の本人だけが名前を読める
    expect(await w.incoming()).toEqual([expect.objectContaining({ transfer_id: transferId, project_name: "acme-web", from_team_id: TEAM, state: "waiting", version: 2 })]);
    expect(await w.incoming(human(OWNER))).toEqual([]);
    expect(await w.read(human(OUTSIDER), "projects.get", { project_id: PRJ })).toMatchObject(refusal(404, "not_found"));
    expect(await w.accept(transferId, human(OWNER))).toMatchObject(refusal(403, "role_insufficient"));
    expect(await w.accept(transferId, human(OUTSIDER), { version: 1 })).toMatchObject(refusal(409, "version_mismatch"));

    expect(await w.accept(transferId)).toMatchObject({ ok: true, item: { transfer_id: transferId, project_id: PRJ } });
    expect(await w.read(human(MEMBER), "projects.get", { project_id: PRJ })).toMatchObject(refusal(404, "not_found"));
    expect((await w.read(human(MEMBER), "projects.list", {})).items).toEqual([]);
    expect(await w.projectView(human(OUTSIDER))).toMatchObject({ team_id: OTHER_TEAM, transfer: null });
    const [assignment] = w.assignments();
    expect(assignment).toMatchObject({ team_id: OTHER_TEAM, confirmed_by: OWNER, accepted_by: OUTSIDER });
    expect(w.table.row("projects", PROJECT_KEY)).toMatchObject({ current_team_id: OTHER_TEAM, current_assign_id: assignment?.["assign_id"] });
    expect(Object.keys(w.table.row("projects", PROJECT_KEY) ?? {}).filter((k) => k.startsWith("transfer"))).toEqual([]);
    expect(await w.incoming()).toEqual([]);
    expect(await w.accept(transferId)).toMatchObject(refusal(404, "not_found"));
  });

  it("移す確定で待ちのレーンを取り消し、動いているレーンが終わるまで受け入れを 409 で拒む", async () => {
    const w = transferWorld();
    const waiting = await w.started({ issues: ["acme/docs#9"], machine_id: MCH2 });
    const running = await w.started({ issues: ["acme/web#12", "acme/api#3"], lanes: [{ repository: "acme/api", after: ["acme/web"] }] });
    const lane = await w.launch(running);
    const transferId = await w.moved();
    expect(await w.sprint(waiting)).toMatchObject({ state: "canceled", end_reason: "project_transferred" });
    expect((await w.lanes(running)).map((l) => [l.repository, l.state]).sort()).toEqual([["acme/Web", "running"], ["acme/api", "canceled"]]);
    expect(await w.projectView()).toMatchObject({ unfinished_sprints: 1, transfer: { state: "stopping" } });
    expect(await w.incoming()).toMatchObject([{ state: "stopping" }]);
    expect(await w.accept(transferId)).toMatchObject(refusal(409, "state_mismatch"));

    // 動いているレーンにも止める指示を出し、止まったと届いたら終わる（#576）
    expect(await w.instructions()).toEqual([expect.objectContaining({ kind: "stop", lane_id: lane, issues: [12] })]);
    expect(await w.report([{ ...w.run(lane, [{ issue: 12, result: "stopped_by_user" }]), state: "stopped" }])).toEqual(["recorded"]);
    expect(await w.sprint(running)).toMatchObject({ state: "canceled", end_reason: "project_transferred" });
    expect(await w.projectView()).toMatchObject({ unfinished_sprints: 0, transfer: { state: "waiting" } });
    expect(await w.accept(transferId)).toMatchObject({ ok: true });
  });

  it("移した後に止まったか人を待ったレーンと、確定の直後に止められなかったレーンは、定期の処理が取り消す", async () => {
    const w = transferWorld();
    const id = await w.started();
    const lane = await w.launch(id);
    const transferId = await w.moved();
    await w.heartbeat([w.run(lane, [{ issue: 12, result: "waiting" }])]);
    await w.settle(true);
    expect(await w.lane(id)).toMatchObject({ state: "waiting_human" });
    await w.settle();
    expect(await w.lane(id)).toMatchObject({ state: "canceled" });
    expect(await w.accept(transferId)).toMatchObject({ ok: true });
    await w.settle();
    expect(await w.projectView(human(OUTSIDER))).toMatchObject({ team_id: OTHER_TEAM });

    // 直後の停止が落ちても、移しは確定したまま残る
    const broken = transferWorld();
    const left = await broken.started();
    const query = broken.table.db.query.bind(broken.table.db);
    broken.db.query = async (name, ...rest) => {
      if (name === "sprints" && broken.table.row("projects", PROJECT_KEY)?.["transfer_in_progress"] !== undefined) throw new Error("届かない");
      return query(name, ...rest);
    };
    expect(await broken.move()).toMatchObject({ ok: true });
    broken.db.query = query;
    expect(await broken.lane(left)).toMatchObject({ state: "waiting" });
    await broken.settle();
    expect(await broken.lane(left)).toMatchObject({ state: "canceled" });
  });

  it("移しの ID が今のものと違う停止は、何も止めない", async () => {
    const w = transferWorld();
    const id = await w.started();
    await stopTransferSprints(w.db, { project_id: PRJ, transfer_id: `trf_${uuid(5)}` }, new Date(w.now.ms).toISOString());
    expect(await w.lane(id)).toMatchObject({ state: "waiting" });
  });

  it("I3: 委任とレーンの主体では、移す・受け入れる・取り下げる・閉じるが 403 になる", async () => {
    const w = transferWorld();
    const transferId = await w.moved();
    const before = w.table.rows("projects");
    const scoped = (userId: Id<"usr">): Principal => ({ ...delegation(userId), scope: { projectIds: [PRJ, OTHER_PRJ], operations: "manage" } }) as Principal;
    const runner: Principal = { kind: "runner", laneId: `lane_${uuid(8)}` as Id<"lane">, projectId: PRJ, generation: 1 };
    for (const [principal, reason] of [[scoped(OWNER), "human_only"], [scoped(OUTSIDER), "human_only"], [runner, "scope_insufficient"]] as const) {
      for (const act of [() => w.move(principal), () => w.accept(transferId, principal), () => w.withdraw(transferId, principal), () => w.close(principal)]) {
        expect(await act()).toMatchObject({ status: 403, reason });
      }
    }
    expect(w.table.rows("projects")).toEqual(before);
    // 持ち主の委任にも、受け入れの前のプロジェクトの名前を見せない
    expect(await w.incoming(scoped(OUTSIDER))).toEqual([]);
  });

  it("受け入れは、止め終えていることを割り当ての差し替えと同じ書き込みの条件で照らす", async () => {
    const w = transferWorld();
    const transferId = await w.moved();
    const write = w.table.db.transactWrite.bind(w.table.db);
    w.db.transactWrite = async (items) => {
      // 判定の後に、版を変えずに数だけが変わっても止まる
      if (items.some((i) => i.key.sk?.startsWith("ASSIGN#"))) w.table.seed("projects", { ...w.table.row("projects", PROJECT_KEY), running_sprints: 1 } as never);
      return write(items);
    };
    expect(await w.accept(transferId)).toMatchObject({ ok: false, status: 409 });
    expect(w.table.row("projects", PROJECT_KEY)).toMatchObject({ current_team_id: TEAM, transfer_in_progress: transferId });
    expect(w.assignments()).toEqual([]);
  });

  it("移している間は、新しいスプリントも、続きも、次の移しも、閉じることも始められない", async () => {
    const w = transferWorld();
    await w.launch(await w.started());
    await w.moved();
    for (const act of [() => w.start({ issues: ["acme/api#1"] }), w.move, w.close]) expect(await act()).toMatchObject(refusal(409, "project_transfer_in_progress"));
  });

  it("移せないチームと古い版は断り、何も書かない", async () => {
    const w = transferWorld();
    expect(await w.move(human(OWNER), { to_team_id: TEAM })).toMatchObject(refusal(400, "item_invalid"));
    expect(await w.move(human(OWNER), { to_team_id: id("team", 0xdead) })).toMatchObject(refusal(404, "not_found"));
    expect(await w.move(human(OWNER), { version: 9 })).toMatchObject(refusal(409, "version_mismatch"));
    expect(await w.move(human(MEMBER))).toMatchObject(refusal(403, "role_insufficient"));
    w.project(PRJ, TEAM, { progress_db_rotation_pending: true });
    expect(await w.move()).toMatchObject(refusal(409, "credential_rotation_in_progress"));
    expect(w.table.row("projects", PROJECT_KEY)?.["transfer_in_progress"]).toBeUndefined();
  });

  it("取り下げると、止め終えていれば印がすぐ消え、まだなら止め終えた後に定期の処理が消す", async () => {
    const w = transferWorld();
    const first = await w.moved();
    expect(await w.withdraw(first)).toMatchObject({ ok: true });
    expect(await w.projectView()).toMatchObject({ team_id: TEAM, transfer: null });

    const lane = await w.launch(await w.started());
    const second = await w.moved();
    expect(await w.withdraw(second)).toMatchObject({ ok: true });
    expect(await w.projectView()).toMatchObject({ transfer: { state: "withdrawn" } });
    expect(await w.incoming()).toEqual([]);
    expect(await w.accept(second)).toMatchObject(refusal(404, "not_found"));
    expect(await w.withdraw(second)).toMatchObject(refusal(409, "state_mismatch"));
    await w.settle();
    expect(await w.start({ issues: ["acme/api#1"] })).toMatchObject(refusal(409, "project_transfer_in_progress"));
    await w.heartbeat([w.run(lane, [{ issue: 12, result: "done" }])]);
    await w.settle();
    expect(await w.projectView()).toMatchObject({ transfer: null });
    expect(await w.start({ issues: ["acme/api#1"] })).toMatchObject({ ok: true });
  });

  it("移しが終わった直後に確定する前のチームの要求は、404 になり何も始めない", async () => {
    const w = transferWorld();
    w.seat(OTHER_TEAM, OUTSIDER, "owner");
    const write = w.table.db.transactWrite.bind(w.table.db);
    let moved = false;
    w.db.transactWrite = async (items) => {
      if (!moved && items.some((i) => i.table === "sprints")) {
        moved = true;
        w.project(PRJ, OTHER_TEAM, { version: 2 });
      }
      return write(items);
    };
    expect(await w.start({ machine_id: MEMBER_MCH }, human(MEMBER))).toMatchObject(refusal(404, "not_found"));
    expect(w.table.rows("sprints")).toEqual([]);
  });

  it("終わっていないスプリントがあれば閉じず、閉じたプロジェクトはどのチームからも見えない", async () => {
    const w = transferWorld();
    const sprintId = await w.started();
    expect(await w.close()).toMatchObject(refusal(409, "sprints_not_finished"));
    expect(await w.lane(sprintId)).toMatchObject({ state: "waiting" });
    expect(await w.call(human(OWNER), "sprints.cancel", { sprint_id: sprintId, version: 1 })).toMatchObject({ ok: true });
    expect(await w.close(human(MEMBER))).toMatchObject(refusal(403, "role_insufficient"));
    expect(await w.close()).toMatchObject({ ok: true, item: { project_id: PRJ } });
    for (const principal of [human(OWNER), human(MEMBER), human(OUTSIDER), delegation(OWNER)]) {
      expect(await w.read(principal, "projects.get", { project_id: PRJ })).toMatchObject(refusal(404, "not_found"));
      expect(await w.read(principal, "sprints.get", { sprint_id: sprintId })).toMatchObject(refusal(404, "not_found"));
      expect((await w.read(principal, "projects.list", {})).items.map((p) => p["project_id"])).not.toContain(PRJ);
    }
    expect(await w.start()).toMatchObject(refusal(404, "not_found"));
    expect(w.assignments()).toEqual([expect.objectContaining({ confirmed_by: OWNER })]);
    expect(w.assignments()[0]?.["team_id"]).toBeUndefined();
  });
});
