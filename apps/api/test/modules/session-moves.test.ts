import { sessionCarryClaimResponse, type SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { localSessionCodec, machineCountCodec, type MachineRow, sessionCarryCodec, sessionCarryExpireAt, sessionContainerCodec, SESSION_CONTAINERS_MAX, type SessionContainerRow } from "@nd-factory/contracts/rows/local";
import { globalFlagCodec } from "@nd-factory/contracts/rows/saas";
import { writeAtomically } from "@nd-factory/core/conditional-write";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { containersHeartbeat, freedResumes, sessionInstructions, sessionNumberLists, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { purgeLeftConsultations } from "../../src/modules/local/consultations.ts";
import { claimSession } from "../../src/modules/local/session-moves.ts";
import { bodyOf, MCH as ENDPOINT_MCH, newEnv, NOW, register, send } from "./machine-harness.ts";
import { splitBranches } from "./machine-split.ts";
import { delegation, human, INC, MCH, MCH2, MEMBER, MEMBER_MCH, mission, OWNER, PRJ, refusal, refusalAtLimit, SES, TEAM, uuid, world } from "./world.ts";

// 停止中のセッションを別の PC で再開する（#2256。docs/nd-factory/session-move.md の「2 台で動かさない守り」）。MCH が元の PC、MCH2 が移す先

const AT = "2026-12-01T00:00:00.000Z";
const MCH3 = "mch_01890a5d-ac96-774b-bcce-00000000a003" as Id<"mch">;
const session = SES as Id<"ses">;
type Who = Parameters<ReturnType<typeof world>["call"]>[0];

const setup = ({ isOn = true, row = {}, logSink = () => {} }: { isOn?: boolean; row?: Partial<SessionContainerRow>; logSink?: (line: string) => void } = {}) => {
  const w = world({ logSink });
  w.table.seed("saas", writeRow(globalFlagCodec, { schema_version: 1, version: 1, incarnation: INC, name: "session_move", on: isOn, updated_at: AT }));
  for (const machine of [MCH, MCH2, MCH3]) w.machine(machine, OWNER, { containers: "ready", runtime_features: ["session_move"] });
  w.machine(MEMBER_MCH, MEMBER, { containers: "ready", runtime_features: ["session_move"] });
  w.session({ state: "stopped", generation: 4, short_id: 7, name: "ログインの改善", started_by: OWNER, ...row });
  const now = () => new Date(w.now.ms).toISOString();
  // machine の PC が、ほかの 2 台を宛先にして作ったコピー
  const copy = (machine: Id<"mch">, generation: number) =>
    w.table.seed("local", writeRow(sessionCarryCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: machine, session_id: session, generation, first_bytes: 100, rest_bytes: null, omitted: 0, recipients: [MCH, MCH2, MCH3].filter((id) => id !== machine), created_at: now(), purge_pending: "1", expire_at: sessionCarryExpireAt({ created_at: now() }) }));
  copy(MCH, 4);
  const change = (kind: string, machine_id: Id<"mch">, item: object = {}, who: Who = human(OWNER)) => w.call(who, `session_containers.${kind}`, { machine_id, session_id: SES, ...item }, false);
  const move = (to_machine_id: Id<"mch"> = MCH2, from: Id<"mch"> = MCH, who?: Who) => change("resume", from, { to_machine_id }, who);
  const rowOf = (machine: Id<"mch">) => w.table.row("local", { pk: `MACHINE#${machine}`, sk: `CONTAINER#${SES}` }) as unknown as SessionContainerRow | undefined;
  const machineRow = (machine: Id<"mch">) => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${machine}` }) as unknown as MachineRow;
  const instructions = async (machine: Id<"mch">, withMoves = true) => (await sessionInstructions(w.db, machineRow(machine), { withTeams: true, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, withForces: true, withMoves, nowMs: w.now.ms })).instructions;
  // 起こしてよいかを聞く。書き込みは、マシンの API と同じく 1 回のトランザクションで確定させる
  const claim = async (machine: Id<"mch">, generation = rowOf(machine)?.generation ?? 0) => {
    const claimed = await claimSession(w.db, machine, { session_id: session, generation }, now());
    if (claimed === null) return null;
    return claimed.writes.length === 0 || (await writeAtomically(w.db, claimed.writes)).ok ? claimed.result : "conflict";
  };
  const report = (machine: Id<"mch">, over: object) => sessionReportsCreate(w.db, machine, [{ session_id: session, generation: rowOf(machine)?.generation, ...over } as SessionReport], w.now.ms);
  const heartbeat = (machine: Id<"mch">, state?: "running" | "stopped") => containersHeartbeat(w.db, { machineId: machine, userId: OWNER }, state === undefined ? [] : [{ session_id: session, state }], w.now.ms);
  // 移した先で動いた後
  const moved = async () => {
    expect(await move()).toMatchObject({ ok: true });
    expect(await claim(MCH2)).toBe("granted");
    expect(await report(MCH2, { kind: "running" })).toEqual(["recorded"]);
  };
  return { ...w, copy, change, move, rowOf, instructions, claim, report, heartbeat, moved };
};

describe("移す先を選んだ再開", () => {
  it("移す先に残る移動済みの行を起こすと、その状態の変化もログに残る（#2886）", async () => {
    const lines: string[] = [];
    const at = setup({ logSink: (line) => lines.push(line) });
    await at.moved();
    await at.change("stop", MCH2);
    await at.report(MCH2, { kind: "stopped" });
    at.copy(MCH2, at.rowOf(MCH2)?.generation ?? 0);
    lines.length = 0;
    expect(await at.move(MCH, MCH2)).toMatchObject({ ok: true });
    expect(lines.map((line) => JSON.parse(line)).filter((line) => "state_from" in line)).toMatchObject([{ operation: "session_containers.resume", state_from: "moved", state_to: "resuming" }]);
  });

  it("移す先に始める指示を出し、元の行は停止中のまま印だけを付ける。同じ指示の 2 回目は何も書かない", async () => {
    const at = setup();
    expect(await at.move()).toEqual({ ok: true, item: { session_id: SES, state: "resuming" } });
    expect(at.rowOf(MCH)).toMatchObject({ state: "stopped", instruction: null, moving_to: MCH2 });
    expect(at.rowOf(MCH2)).toMatchObject({ state: "resuming", moved_from: MCH, generation: 5, short_id: 7, name: "ログインの改善", started_by: OWNER, project_id: PRJ, team_id: TEAM });
    expect(await at.instructions(MCH2)).toMatchObject([{ session_id: SES, generation: 5, kind: "start", carry: true }]);
    expect(await at.instructions(MCH)).toEqual([]);
    const before = at.rowOf(MCH2);
    expect(await at.move()).toEqual({ ok: true, item: { session_id: SES, state: "resuming" } });
    expect(at.rowOf(MCH2)).toEqual(before);
  });

  it("ミッションから始めたセッションは、移した先でも元のミッションを持つ（#3764）", async () => {
    const mission_session_id = `ses_${uuid(0x71)}` as Id<"ses">;
    const at = setup({ row: { mission_session_id } });
    await at.moved();
    expect(at.rowOf(MCH2)).toMatchObject({ mission_session_id });
  });

  it("コネクタに使うチームを選んだミッションのセッションは、移した先でも同じチームを持つ（#4196）", async () => {
    const at = setup({ row: { connector_team_id: TEAM } });
    await at.moved();
    expect(at.rowOf(MCH2)).toMatchObject({ connector_team_id: TEAM });
  });

  it("ブランチの一覧を分けたセッションでは、移す先にも一覧を写す（#3574）", async () => {
    const branches = ["main", "feature/login"];
    const at = setup({ row: { repository_facts: { ndf: true, branches } } });
    splitBranches(at.table, MCH, SES);
    expect(await at.move()).toMatchObject({ ok: true });
    const listed = await at.read(human(OWNER), "session_containers.list", { machine_id: MCH2, branches: true });
    expect(listed.items).toMatchObject([{ machine_id: MCH2, repository_facts: { ndf: true, branches } }]);
  });

  it("ほかの人の PC とセッションは 404、委任は 403 で、何も書かない", async () => {
    const at = setup();
    const before = at.table.rows("local");
    const missing = refusal(404, "not_found");
    expect(await at.move(MEMBER_MCH)).toEqual(missing);
    expect(await at.move(`mch_${uuid(0x77)}` as Id<"mch">)).toEqual(missing);
    expect(await at.move(MEMBER_MCH, MCH, human(MEMBER))).toEqual(missing);
    expect(await at.move(MCH2, MCH, human(MEMBER))).toEqual(missing);
    expect(await at.move(MCH2, MCH, delegation(OWNER) as never)).toMatchObject({ status: 403, reason: "human_only" });
    expect(at.table.rows("local")).toEqual(before);
  });

  it("フィーチャートグルが Off の間は移す先を受けず、選ばない再開は今と同じに通る", async () => {
    const at = setup({ isOn: false });
    const before = at.table.rows("local");
    expect(await at.move()).toEqual(refusal(404, "feature_disabled"));
    expect(at.table.rows("local")).toEqual(before);
    expect(await at.change("resume", MCH)).toEqual({ ok: true, item: { session_id: SES, state: "resuming" } });
    expect(await at.instructions(MCH)).toMatchObject([{ kind: "start", generation: 5 }]);
  });

  it.each<[string, Partial<SessionContainerRow>]>([
    ["動いている", { state: "running" }],
    ["終わっていない指示がある", { state: "stopping", instruction: "stop" }],
    ["失敗している", { state: "failed" }],
  ])("停止中でないセッションは移せない: %s", async (_name, row) => {
    const at = setup({ row });
    expect(await at.move()).toEqual(refusal(409, "state_mismatch"));
    expect(at.rowOf(MCH2)).toBeUndefined();
  });

  it("コピーを受け取れない nd ランタイムの PC と、使えない PC には移せない", async () => {
    const at = setup();
    at.machine(MCH2, OWNER, { containers: "ready" });
    expect(await at.move()).toEqual(refusal(409, "runtime_outdated"));
    at.machine(MCH2, OWNER, { containers: "ready", runtime_features: ["session_move"], paused: true });
    expect(await at.move()).toEqual(refusal(409, "containers_unavailable"));
    expect(at.rowOf(MCH)).not.toHaveProperty("moving_to");
  });

  // 現状固定: 移す先と元の行の状態ごとの断り方と、写す組
  it("移す先が満杯なら断る。前に移してきた行が残っていれば、満杯でも移せる", async () => {
    const at = setup();
    for (let n = 1; n < SESSION_CONTAINERS_MAX; n += 1) at.session({ machine_id: MCH2, session_id: `ses_${uuid(0x100 + n)}` as Id<"ses"> });
    at.session({ machine_id: MCH2, session_id: `ses_${uuid(0x100)}` as Id<"ses"> });
    expect(await at.move()).toEqual(refusalAtLimit("session_containers_full", { now: SESSION_CONTAINERS_MAX, limit: SESSION_CONTAINERS_MAX, unit: "items", reduce: "remove" }));
    at.session({ machine_id: MCH2, state: "moved" });
    expect(await at.move()).toMatchObject({ ok: true });
  });

  it.each<[string, Partial<SessionContainerRow>]>([
    ["動いている", { state: "stopped" }],
    ["停止の指示が残る移動済みの", { state: "moved", instruction: "stop" }],
  ])("移す先に%s行があれば断る", async (_name, row) => {
    const at = setup();
    at.session({ machine_id: MCH2, ...row });
    expect(await at.move()).toEqual(refusal(409, "state_mismatch"));
  });

  it("指示が残る停止中の行と、移す準備の先になっている行は移せない", async () => {
    const instructed = setup({ row: { instruction: "stop" } });
    expect(await instructed.move()).toEqual(refusal(409, "state_mismatch"));
    const at = setup({ row: { moving_to: MCH2 } });
    at.session({ machine_id: MCH2, state: "stopped", moved_from: MCH, generation: 5 });
    at.copy(MCH2, 5);
    expect(await at.move(MCH3, MCH2)).toEqual(refusal(409, "state_mismatch"));
  });

  it.each([
    ["シークレット", "secret_ids", [`sec_${uuid(0x77)}`]],
    ["クラウド", "clouds", ["aws"]],
  ])("渡す%sは、選ばなければ今の組を写して照らし、選べばそれを使う", async (_name, key, now) => {
    const at = setup({ row: { [key]: now } });
    expect(await at.move()).toEqual(refusal(409, "state_mismatch"));
    expect(await at.change("resume", MCH, { to_machine_id: MCH2, [key]: [] })).toMatchObject({ ok: true });
    const other = setup();
    expect(await other.change("resume", MCH, { to_machine_id: MCH2, [key]: now })).toEqual(refusal(409, "state_mismatch"));
  });

  it("移す準備の間は、ほかの PC へ移すことも、どちらの行を消すこともできない", async () => {
    const at = setup();
    await at.move();
    expect(await at.move(MCH3)).toEqual(refusal(409, "state_mismatch"));
    expect(await at.move(MCH3, MCH2)).toEqual(refusal(409, "state_mismatch"));
    for (const machine of [MCH, MCH2]) expect(await at.change("delete", machine)).toEqual(refusal(409, "state_mismatch"));
  });
});

describe("起こしてよいかの確かめ", () => {
  it("移す先だけが通り、元の行は同時に移動済みになる。元の PC には、始める・再起動・続きの実行の指示を出さない", async () => {
    const at = setup();
    await at.move();
    expect(at.rowOf(MCH)).toMatchObject({ state: "stopped" });
    expect(await at.claim(MCH2)).toBe("granted");
    expect(at.rowOf(MCH)).toMatchObject({ state: "moved", moved_to: MCH2, instruction: null });
    expect(at.rowOf(MCH)).not.toHaveProperty("moving_to");
    // 起こしてよいと確かめた後は、戻し直させない
    expect((await at.instructions(MCH2))[0]).not.toHaveProperty("carry");
    // 応答が届かずに聞き直した回も通る
    expect(await at.claim(MCH2)).toBe("granted");
    expect(await at.claim(MCH)).toBe("closed");

    for (const kind of ["resume", "restart"]) expect(await at.change(kind, MCH)).toEqual(refusal(409, "state_mismatch"));
    expect(await at.call(human(OWNER), "session_runs.continue", { machine_id: MCH, session_id: SES, issue: 12, updated_at: AT }, false)).toEqual(refusal(409, "state_mismatch"));
    expect(await at.change("stop", MCH)).toMatchObject({ ok: true, item: { state: "moved" } });
    expect(await at.instructions(MCH)).toEqual([]);
  });

  it("2 台が同時に聞いても、1 台だけが通る", async () => {
    // 移す先が聞くのと、元の PC で再開した後に元の PC が聞くのが並ぶ
    const at = setup();
    await at.move();
    const target = await claimSession(at.db, MCH2, { session_id: session, generation: 5 }, AT);
    expect(target?.result).toBe("granted");
    expect(await at.change("resume", MCH)).toMatchObject({ ok: true, item: { state: "resuming" } });
    expect(await at.claim(MCH)).toBe("granted");
    // 先に読んでいた移す先の書き込みは、元の行が変わったので外れる
    expect(await writeAtomically(at.db, target?.writes ?? [])).toMatchObject({ ok: false });
    expect(await at.claim(MCH2, 5)).toBe("closed");
    expect(at.rowOf(MCH)).toMatchObject({ state: "resuming" });

    const other = setup();
    await other.move();
    expect(await Promise.all([other.claim(MCH2), other.claim(MCH), other.claim(MCH3)])).toEqual(["granted", "closed", null]);
  });

  it("前の世代の始める指示と、始める指示の無いセッションは通さない。移していないセッションの始める指示は通す", async () => {
    const at = setup({ row: { state: "resuming", instruction: "start" } });
    expect(await at.claim(MCH, 3)).toBe("closed");
    expect(await at.claim(MCH, 4)).toBe("granted");
    expect(await at.report(MCH, { kind: "running" })).toEqual(["recorded"]);
    expect(await at.claim(MCH, 4)).toBe("closed");
  });

  it("確かめずに動いたという知らせは受けず、確かめられない nd ランタイムには始める指示を渡さない", async () => {
    const at = setup();
    await at.move();
    expect(await at.report(MCH2, { kind: "running" })).toEqual(["closed"]);
    expect(at.rowOf(MCH2)).toMatchObject({ state: "resuming" });
    expect(await at.instructions(MCH2, false)).toEqual([]);
    await at.claim(MCH2);
    expect(await at.report(MCH2, { kind: "running" })).toEqual(["recorded"]);
  });

  it("元の PC へ戻せる。移動済みの行を置き換え、世代はその PC の前の指示より新しくする", async () => {
    const at = setup();
    await at.moved();
    await at.change("stop", MCH2);
    await at.report(MCH2, { kind: "stopped" });
    const generation = at.rowOf(MCH2)?.generation ?? 0;
    at.copy(MCH2, generation);
    expect(await at.move(MCH, MCH2)).toMatchObject({ ok: true });
    expect(at.rowOf(MCH)).toMatchObject({ state: "resuming", moved_from: MCH2, generation: generation + 1 });
    expect(at.rowOf(MCH)).not.toHaveProperty("moved_to");
    expect(await at.claim(MCH)).toBe("granted");
    expect(at.rowOf(MCH2)).toMatchObject({ state: "moved", moved_to: MCH });
  });
});

describe("取りやめと失敗", () => {
  it("元の PC で再開すると取りやめになり、元の PC だけが始まる", async () => {
    const at = setup();
    await at.move();
    expect(await at.change("resume", MCH)).toMatchObject({ ok: true, item: { state: "resuming" } });
    expect(at.rowOf(MCH)).not.toHaveProperty("moving_to");
    expect(await at.instructions(MCH)).toMatchObject([{ kind: "start", generation: 5 }]);
    expect(await at.instructions(MCH2)).toEqual([]);
    expect(await at.claim(MCH2)).toBe("closed");
    expect(await at.change("resume", MCH2)).toEqual(refusal(409, "state_mismatch"));
  });

  it.each([["移す先", MCH2], ["元", MCH]])("%sの行で停止を押すと、元の行が停止中に戻り、もう一度移せる", async (_name, machine) => {
    const at = setup();
    await at.move();
    expect(await at.change("stop", machine)).toMatchObject({ ok: true });
    expect(at.rowOf(MCH)).toMatchObject({ state: "stopped", instruction: null });
    expect(at.rowOf(MCH)).not.toHaveProperty("moving_to");
    expect(await at.claim(MCH2)).toBe("closed");
    expect(await at.move()).toMatchObject({ ok: true });
    expect(at.rowOf(MCH2)).toMatchObject({ state: "resuming", generation: 6 });
    expect(await at.claim(MCH2)).toBe("granted");
  });

  it("移す先のストレージが空くのを待つとき、AI の頼みは移す先が空いたら移し直し、人が押したものは始めない（#4254）", async () => {
    for (const [who, isStarted] of [[mission(OWNER) as never, true], [human(OWNER), false]] as const) {
      const at = setup();
      const freed = () => freedResumes({}, { db: at.db, clock: at.clock }, { machineId: MCH2, userId: OWNER });
      expect(await at.move(MCH2, MCH, who)).toMatchObject({ ok: true });
      await at.report(MCH2, { kind: "failed", step: "image", problem: { code: "storage_low", text: "", waiting: true } });
      expect(at.rowOf(MCH)).toMatchObject({ state: "stopped", problem: { waiting: { resumes: isStarted } } });
      expect(await freed()).toBe(isStarted);
      expect(at.rowOf(MCH2)).toMatchObject({ state: isStarted ? "resuming" : "moved" });
      expect(await at.instructions(MCH2)).toHaveLength(isStarted ? 1 : 0);
    }
  });

  it("移す先が空く前に元の PC で再開したか、取りやめたら、移し直さない（#4254）", async () => {
    for (const kind of ["resume", "stop"]) {
      const at = setup();
      await at.move(MCH2, MCH, mission(OWNER) as never);
      await at.report(MCH2, { kind: "failed", step: "image", problem: { code: "storage_low", text: "", waiting: true } });
      expect(await at.change(kind, MCH)).toMatchObject({ ok: true });
      expect(await freedResumes({}, { db: at.db, clock: at.clock }, { machineId: MCH2, userId: OWNER })).toBe(false);
      expect(at.rowOf(MCH2)).toMatchObject({ state: "moved", problem: null });
    }
  });

  it("移す先の準備が失敗すると、元の行は理由を持って停止中に戻り、元の PC で再開できる", async () => {
    const at = setup();
    await at.move();
    expect(await at.report(MCH2, { kind: "failed", step: "access", problem: { code: "repo_not_writable", text: "" } })).toEqual(["recorded"]);
    expect(at.rowOf(MCH)).toMatchObject({ state: "stopped", problem: { code: "repo_not_writable" } });
    expect(at.rowOf(MCH)).not.toHaveProperty("moving_to");
    expect(at.rowOf(MCH2)).toMatchObject({ state: "moved", moved_to: MCH, step: "access", problem: { code: "repo_not_writable" } });
    expect(await at.change("resume", MCH)).toMatchObject({ ok: true, item: { state: "resuming" } });
  });

  it("失敗の後にもう一度移すと、元の行から前の失敗の理由を消す。取りやめても戻さない", async () => {
    const at = setup();
    await at.move();
    await at.report(MCH2, { kind: "failed", step: "access", problem: { code: "repo_not_writable", text: "" } });
    expect(await at.move()).toMatchObject({ ok: true });
    expect(at.rowOf(MCH)).toMatchObject({ moving_to: MCH2, problem: null });
    await at.change("stop", MCH);
    expect(at.rowOf(MCH)).toMatchObject({ state: "stopped", problem: null });
  });

  it("移す準備の間に元の PC でコンテナが動いたら、取りやめる", async () => {
    const at = setup();
    await at.move();
    await at.heartbeat(MCH, "running");
    expect(at.rowOf(MCH)).toMatchObject({ state: "running" });
    expect(at.rowOf(MCH)).not.toHaveProperty("moving_to");
    expect(await at.claim(MCH2)).toBe("closed");
  });
});

describe("移動済みの行", () => {
  it("動いているコンテナがあれば強制の停止を指示し、止まっても移動済みのままにする", async () => {
    const at = setup();
    await at.moved();
    expect(await at.heartbeat(MCH, "stopped")).toBe(false);
    expect(await at.instructions(MCH)).toEqual([]);

    expect(await at.heartbeat(MCH, "running")).toBe(true);
    expect(await at.instructions(MCH)).toMatchObject([{ session_id: SES, kind: "stop", force: true }]);
    expect(at.rowOf(MCH)).toMatchObject({ state: "moved" });
    expect(await at.report(MCH, { kind: "stopped" })).toEqual(["recorded"]);
    expect(at.rowOf(MCH)).toMatchObject({ state: "moved", instruction: null });
    expect(at.rowOf(MCH2)).toMatchObject({ state: "running" });
  });

  it("削除が未保存の変更で止まっても、移動済みのままで再開できない", async () => {
    const at = setup();
    await at.moved();
    at.session({ ...at.rowOf(MCH), carry_settled: true });
    expect(await at.change("delete", MCH)).toMatchObject({ ok: true, item: { state: "deleting" } });
    await at.report(MCH, { kind: "unsaved", state: "stopped", unsaved: { changes: 1, commits: 0, stashes: 0, unknown: false } });
    expect(at.rowOf(MCH)).toMatchObject({ state: "moved", unsaved: { changes: 1 } });
    expect(await at.change("resume", MCH)).toEqual(refusal(409, "state_mismatch"));
  });

  describe("相談の、元の PC に残る会話", () => {
    // 範囲に自分の手元のマシンを選び、相談のプロジェクトを名指ししていない委任
    const agent = { ...delegation(OWNER), scope: { projectIds: [], operations: "read", localMachines: true } } as ReturnType<typeof delegation>;
    const consultation = { theme_id: `thm_${uuid(0x91)}` as never, web: false };
    // machines の順に移してきた相談。最後の PC で停止している
    const consulted = (machines: readonly Id<"mch">[]) => {
      const at = setup();
      machines.forEach((machine_id, k) => {
        const [from, to] = [machines[k - 1], machines[k + 1]];
        at.session({ consultation, machine_id, state: to === undefined ? "stopped" : "moved", ...(to === undefined ? {} : { moved_to: to, carry_settled: true }), ...(from === undefined ? {} : { moved_from: from }) });
        at.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id, container_id: SES, session_id: "organizer-1", name: "main", role: "organizer", started_at: AT, files: {}, next_seq: 1, expire_at: 2_000_000_000 }));
      });
      const remove = async (machine: Id<"mch">) => {
        expect(await at.change("delete", machine)).toMatchObject({ ok: true });
        const deleted = { session_id: session, generation: at.rowOf(machine)?.generation, kind: "deleted" } as SessionReport;
        expect(await sessionReportsCreate(at.db, machine, [deleted], at.now.ms, undefined, { userId: OWNER, clock: at.clock, audit: () => [] as never })).toEqual(["recorded"]);
        expect(at.rowOf(machine)).toBeUndefined();
      };
      const talks = () => machines.filter((machine) => at.table.rows("local").some((row) => row["pk"] === `MACHINE#${machine}` && row["container_id"] === SES));
      const messages = (who: Who, machine: Id<"mch">) => at.call(who, "local_messages.list", { machine_id: machine, container_id: SES, session_id: "organizer-1" }, false);
      const listed = async (who: Who, item: object) => (await at.call(who, "local_sessions.list", item, false)).items.map((row) => row["machine_id"]);
      const expectHidden = async (machine: Id<"mch">) => {
        expect(await messages(agent, machine)).toEqual(refusal(404, "not_found"));
        expect(await listed(agent, { machine_id: machine })).toEqual([]);
        expect(await listed(agent, {})).toEqual([]);
      };
      const unregister = async (machine: Id<"mch">) => {
        at.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, active: 3 }));
        expect(await at.call(human(OWNER), "machines.delete", { machine_id: machine, removal_kind: "no_longer_used" })).toMatchObject({ ok: true });
      };
      return { ...at, remove, unregister, talks, messages, listed, expectHidden };
    };

    it("元の PC の分を消しても、続いている会話の前の分として本人にだけ見せ、移した先も消すと、どちらの会話も消す", async () => {
      const at = consulted([MCH, MCH2]);
      await at.remove(MCH);
      expect(at.talks()).toEqual([MCH, MCH2]);
      await at.expectHidden(MCH);
      expect(await at.messages(human(OWNER), MCH)).toMatchObject({ ok: true });
      expect(await at.listed(human(OWNER), { machine_id: MCH })).toEqual([MCH]);
      await at.remove(MCH2);
      expect(at.talks()).toEqual([]);
    });

    it.each([
      ["古い PC から", [MCH, MCH2]],
      ["間の PC から", [MCH2, MCH]],
    ])("2 回移した相談の元の分を、%s消しても、続いている会話は消えない。最後に全部の PC の会話を消す", async (_name, order) => {
      const at = consulted([MCH, MCH2, MCH3]);
      for (const machine of order) {
        await at.remove(machine);
        expect(at.talks()).toEqual([MCH, MCH2, MCH3]);
        await at.expectHidden(machine);
      }
      await at.remove(MCH3);
      expect(at.talks()).toEqual([]);
    });

    it("移した先を先に消すと、元の PC に行が残っていても会話を消す", async () => {
      const at = consulted([MCH, MCH2]);
      await at.remove(MCH2);
      expect(at.talks()).toEqual([]);
      await at.remove(MCH);
    });

    it("元の PC の分を消した後に移した先の PC の登録を解除しても、委任に見せず、定期ジョブが残した会話を消す", async () => {
      const at = consulted([MCH, MCH2]);
      await at.remove(MCH);
      await at.unregister(MCH2);
      await at.expectHidden(MCH);
      await purgeLeftConsultations(at.db, MCH2);
      expect(at.talks()).toEqual([MCH2]);
    });

    it("元の PC に行が残っている間は、移した先の PC の登録を解除しても会話を残す", async () => {
      const at = consulted([MCH, MCH2]);
      await at.unregister(MCH2);
      await purgeLeftConsultations(at.db, MCH2);
      expect(at.talks()).toEqual([MCH, MCH2]);
      await at.expectHidden(MCH);
    });
  });

  it("nd ランタイムに渡す短いセッション ID の一覧に、移動済みと移す準備中の元の行を載せない", async () => {
    const at = setup();
    const other = `ses_${uuid(0x55)}` as Id<"ses">;
    at.session({ machine_id: MCH3, session_id: other, short_id: 9 });
    const listed = async () => (await sessionNumberLists(at.db, { machineId: MCH3, userId: OWNER }))[0]?.numbers.sessions.map(({ short_id, state }) => [short_id, state]);
    expect(await listed()).toEqual([[7, "stopped"]]);
    await at.move();
    expect(await listed()).toEqual([[7, "resuming"]]);
    await at.claim(MCH2);
    expect(await listed()).toEqual([[7, "resuming"]]);
  });
});

describe("マシンの経路 session_carries/claim", () => {
  const seed = (e: Awaited<ReturnType<typeof newEnv>>, over: Partial<SessionContainerRow>) =>
    e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: ENDPOINT_MCH, session_id: session, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "resuming", step: "claude", problem: null, unsaved: null, generation: 5, instruction: "start", confirmed: null, created_at: AT, updated_at: AT, ...over }));
  // 登録のハートビートは席の無い持ち主のセッションを止めるので、行はその後に置く
  const post = async (e: Awaited<ReturnType<typeof newEnv>>, rows: () => void = () => {}) => {
    const { token, nonce } = await register(e);
    rows();
    return send(e, { path: "/v1/machine/session_carries/claim", body: { session_id: SES, generation: 5 }, token, nonce });
  };
  const source = (e: Awaited<ReturnType<typeof newEnv>>) => e.table.row("local", { pk: `MACHINE#${MCH3}`, sk: `CONTAINER#${SES}` });

  it("通すと、要求の照合・記録と同じ確定で元の行を移動済みにする", async () => {
    const e = await newEnv();
    const response = await post(e, () => {
      seed(e, { moved_from: MCH3 });
      seed(e, { machine_id: MCH3, state: "stopped", step: null, instruction: null, generation: 4, moving_to: ENDPOINT_MCH });
    });
    expect([response.statusCode, sessionCarryClaimResponse.parse(bodyOf(response)).result]).toEqual([200, "granted"]);
    expect(source(e)).toMatchObject({ state: "moved", moved_to: ENDPOINT_MCH, updated_at: new Date(NOW).toISOString() });
    expect(e.table.rows("audit").filter((r) => r["operation"] === "machine.session_carries.claim")).toMatchObject([{ result: { outcome: "ok", status: 200, reasons: [] } }]);
  });

  it("取りやめた後は closed を返して元の行を変えず、このマシンに無いセッションは 404 にする", async () => {
    const e = await newEnv();
    const response = await post(e, () => {
      seed(e, { moved_from: MCH3 });
      seed(e, { machine_id: MCH3, state: "stopped", step: null, instruction: null, generation: 4 });
    });
    expect([response.statusCode, bodyOf(response)["result"]]).toEqual([200, "closed"]);
    expect(source(e)).toMatchObject({ state: "stopped", version: 1 });
    expect((await post(await newEnv())).statusCode).toBe(404);
  });
});
