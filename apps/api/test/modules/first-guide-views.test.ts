import type { DefaultBranchFacts } from "@nd-factory/contracts/machine-endpoint";
import type { RepositoryFacts } from "@nd-factory/contracts/rows/local";
import { firstGuideProgress } from "@nd-factory/core/first-guide";
import type { Principal } from "@nd-factory/core/auth";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import type { GithubApp } from "../../src/modules/projects/github-app.ts";
import { queuesHeartbeat, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { defaultBranchesWanted, defaultBranchReadsCreate } from "../../src/modules/local/first-guide-views.ts";
import { human, MCH, MEMBER, OWNER, PRJ, world } from "./world.ts";

// 最初の 1 件の案内を開いている会話がある間だけ、既定のブランチの承認の範囲を読ませる（#4014）

const ME = human(OWNER);
// 手元のマシンを範囲に持つ委任
const AGENT: Principal = { kind: "delegation", userId: OWNER, delegationId: "dlg_01890a5d-ac96-774b-bcce-000000000030", scope: { projectIds: [PRJ], operations: "manage", localMachines: true }, clientName: "acme-agent" };
const BRANCHES = ["main", "feature/login"];
const DECIDED = { ndf: true, phase: "early", approval_elsewhere: false } as const;

async function setup({ features = ["default_branch_read"], ndf = false } = {}) {
  const w = world({ github: { contents: async () => ({ query: async () => ({ visibility: "PRIVATE" }) }) } as unknown as GithubApp });
  w.machine(MCH, OWNER, { containers: "ready", runtime_version: "2026.1231.1", runtime_features: features });
  const created = await w.call(ME, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web" });
  const session = created.item["session_id"] as Id<"ses">;
  // マシンの API の関数に許した表と操作だけを使う
  const db = grantedDb(w.db);
  const started = async () => await sessionReportsCreate(db, MCH, [{ session_id: session, generation: 1, kind: "running", repository: { ndf, branches: BRANCHES } }], w.now.ms);
  expect(await started()).toEqual(["recorded"]);
  const open = async (who: Principal = ME, session_id: string = session) => (await w.read(who, "first_guides.get", { viewing: { machine_id: MCH, session_id } })).item["reads_default_branch"];
  const wanted = async () => await defaultBranchesWanted(db, { machine_id: MCH, user_id: OWNER }, w.now.ms);
  const report = async (facts: DefaultBranchFacts | null) => await defaultBranchReadsCreate(db, MCH, [{ session_id: session, facts }], w.now.ms);
  const facts = async () => {
    const listed = (await w.read(ME, "session_containers.list", { branches: true })) as unknown as { items: { repository_facts: RepositoryFacts | null }[] };
    return listed.items[0]?.repository_facts ?? null;
  };
  const states = async (readsDefaultBranch = true) => firstGuideProgress({ facts: await facts(), readsDefaultBranch, taskFinishedAt: null, resultSeenAt: null }).states;
  const update = async (item: object) => await w.read(ME, "first_guides.update", item);
  const finishTask = async () => {
    const run = { repo: "web", github: "acme/web", issue: 12, title: "作業", result: "done", step: null, steps: null, reason: null, pr: null, usd: 0, started_at: new Date(w.now.ms).toISOString(), updated_at: new Date(w.now.ms).toISOString() };
    await queuesHeartbeat(db, MCH, [{ session_id: session, queue: { status_version: "1", state: "running", concurrency: 2, running: 0, items: [], runs: [run] } }] as unknown as Parameters<typeof queuesHeartbeat>[2], w.now.ms);
  };
  return { ...w, session, open, wanted, report, facts, states, update, finishTask };
}

describe("読む対象のセッション", () => {
  it("案内を開いた会話がある間だけ頼み、開き直さなければ 75 秒でやめる", async () => {
    const { now, open, session, wanted } = await setup();
    expect(await wanted()).toEqual([]);
    expect(await open()).toBe(true);
    expect(await wanted()).toEqual([{ session_id: session, repository: "acme/Web" }]);
    now.ms += 75_001;
    expect(await wanted()).toEqual([]);
  });

  it("viewing の無い読み出しでは頼まない", async () => {
    const { read, wanted } = await setup();
    expect((await read(ME, "first_guides.get", {})).item).toMatchObject({ guide: { closed: false }, reads_default_branch: null });
    expect(await wanted()).toEqual([]);
  });

  it("案内を閉じたら、開いた印が残っていても頼まない", async () => {
    const { open, update, wanted } = await setup();
    await open();
    await update({ closed: true });
    expect(await wanted()).toEqual([]);
    await open();
    expect(await wanted()).toEqual([]);
  });

  it("4 つの段が済んだ後は頼まない", async () => {
    const { finishTask, open, report, update, wanted } = await setup();
    await open();
    await report(DECIDED);
    await finishTask();
    expect(await wanted()).toHaveLength(1);
    await update({ seen: true });
    expect(await wanted()).toEqual([]);
  });

  it("委任した AI の読み出しと、読めない前の nd ランタイムでは頼まない", async () => {
    const { open, wanted } = await setup();
    await open(AGENT);
    expect(await wanted()).toEqual([]);
    const old = await setup({ features: [] });
    expect(await old.open()).toBe(false);
    expect(await old.wanted()).toEqual([]);
  });

  it("ほかの人のセッションと、無いセッションには、無いときと同じに答える", async () => {
    const { open, wanted } = await setup();
    expect(await open(human(MEMBER))).toBeNull();
    expect(await open(ME, "ses_01890a5d-ac96-774b-bcce-000000000099")).toBeNull();
    expect(await wanted()).toEqual([]);
  });
});

describe("読んだ結果", () => {
  it("足すのは承認の範囲の値だけで、ブランチの一覧は変えない", async () => {
    const { facts, report } = await setup();
    await report({ ndf: true, approval_elsewhere: false, phase_recommended: "initial" });
    expect(await facts()).toEqual({ ndf: true, branches: BRANCHES, approval_elsewhere: false, phase_recommended: "initial" });
    await report(DECIDED);
    expect(await facts()).toEqual({ ...DECIDED, branches: BRANCHES });
  });

  it("セッションを始めた後に設定がマージされたら、次の読み取りの後は「済み」になる", async () => {
    const { report, states } = await setup({ ndf: false });
    expect((await states()).setup).toBe("unknown");
    await report({ ndf: false, approval_elsewhere: false });
    expect(await states()).toMatchObject({ setup: "todo", approval: "todo" });
    await report(DECIDED);
    expect(await states()).toMatchObject({ setup: "done", approval: "done" });
  });

  it.each([true, false])("読めなかったら前に読めた値を消し、始めたときの .ndf/ の有無（%s）によらず「分からない」になる", async (ndf) => {
    const { facts, report, states } = await setup({ ndf });
    await report(null);
    expect(await states()).toMatchObject({ setup: "unknown", approval: "unknown" });
    await report(DECIDED);
    await report(null);
    expect(Object.keys((await facts()) ?? {}).sort()).toEqual(["branches", "ndf"]);
    expect(await states()).toMatchObject({ setup: "unknown", approval: "unknown" });
  });

  it("変わらない値では、行を書き直さない", async () => {
    const { now, report, table } = await setup();
    await report(DECIDED);
    const before = table.rows("local");
    now.ms += 60_000;
    await report(DECIDED);
    expect(table.rows("local")).toEqual(before);
  });
});
