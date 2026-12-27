import { writeRow } from "@nd-factory/contracts/row-codec";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import type { Principal } from "@nd-factory/core/auth";
import { createClock } from "@nd-factory/core/clock";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { stopTransferSessions } from "../../src/modules/local/project-sessions.ts";
import { settleTransfers } from "../../src/modules/projects/index.ts";
import { delegation, human, id, INC, MCH, MEMBER, MEMBER_MCH, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, SES, TEAM, uuid, world } from "./world.ts";

// プロジェクトの割り当てを移す・プロジェクトを永久にアーカイブする。動いているセッションを止める流れまでを、偽の表の上で動かす

describe("割り当てを移す・プロジェクトを永久にアーカイブする（F6・#285）", () => {
  const PROJECT_KEY = { pk: `PROJECT#${PRJ}`, sk: "PROJECT" };
  // 移す人は、移す先のチームにも席を持つ。受け入れるのは移す先の持ち主（OUTSIDER）
  function transferWorld() {
    const w = world();
    w.seat(OTHER_TEAM, OWNER, "member");
    w.machine(MCH, OWNER, { containers: "ready" });
    w.machine(MEMBER_MCH, MEMBER, { containers: "ready" });
    const project = async (principal = human(OWNER)) => (await w.read(principal, "projects.get", { project_id: PRJ })).item;
    const version = () => Number(w.table.row("projects", PROJECT_KEY)?.["version"]);
    const move = (principal = human(OWNER), over: object = {}) => w.call(principal, "project_transfers.create", { project_id: PRJ, to_team_id: OTHER_TEAM, version: version(), ...over });
    const moved = async () => (await move()).item["transfer_id"] as string;
    const incoming = async (principal = human(OUTSIDER)) => (await w.read(principal, "project_transfers.list", { team_id: OTHER_TEAM })).items;
    const accept = (transfer_id: string, principal = human(OUTSIDER), over: object = {}) => w.read(principal, "project_transfers.accept", { transfer_id, team_id: OTHER_TEAM, version: version(), ...over });
    const withdraw = (transfer_id: string, principal = human(OWNER)) => w.read(principal, "project_transfers.delete", { transfer_id, project_id: PRJ, version: version() });
    const archive = (principal = human(OWNER)) => w.read(principal, "projects.archive", { project_id: PRJ, version: version() });
    const settle = (outOfTime = false) => settleTransfers({ db: w.db, clock: createClock(() => w.now.ms), log: w.log }, () => outOfTime);
    const assignments = () => w.table.rows("projects").filter((r) => String(r["sk"]).startsWith("ASSIGN#"));
    // セッションのコンテナの今の状態と、残っている指示
    const container = () => {
      const { state, instruction } = w.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${SES}` }) ?? {};
      return { state, instruction };
    };
    const start = (principal = human(OWNER)) => w.call(principal, "session_containers.create", { project_id: PRJ, machine_id: principal.kind === "human" && principal.userId === MEMBER ? MEMBER_MCH : MCH, repository: "acme/web" });
    return { ...w, container, start, projectView: project, version, move, moved, incoming, accept, withdraw, archive, settle, assignments };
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

  it("受け取る側のチームに同じメインのプロジェクトがあれば、受け入れを断って移しを残し、無くなれば受け入れる（#775）", async () => {
    const w = transferWorld();
    const repository = { schema_version: 1, version: 1, incarnation: INC, repo_id: id("repo", 9), project_id: OTHER_PRJ, github_repo: "ACME/web", installation_id: 1001, primary: true, added_at: "2026-12-01T00:00:00.000Z" } as const;
    w.table.seed("projects", writeRow(repositoryCodec, repository));
    const transferId = await w.moved();
    expect(await w.accept(transferId)).toMatchObject(refusal(409, "primary_repository_taken"));
    expect(await w.projectView()).toMatchObject({ team_id: TEAM, transfer: { state: "waiting" } });
    expect(await w.read(human(OUTSIDER), "projects.archive", { project_id: OTHER_PRJ, version: 1 })).toMatchObject({ ok: true });
    expect(await w.accept(transferId)).toMatchObject({ ok: true });
    expect(w.table.rows("projects")).toContainEqual(expect.objectContaining({ pk: `TEAM#${OTHER_TEAM}`, sk: "PRIMARY#acme/web", project_id: PRJ }));
  });

  it("移す確定で、動いているセッションに止める指示を出し、止まるまで受け入れを 409 で拒む", async () => {
    const w = transferWorld();
    w.session();
    // ほかのプロジェクトのセッションと、もう止まっているセッションは変えない
    w.session({ session_id: `ses_${uuid(0x52)}`, project_id: OTHER_PRJ });
    w.session({ session_id: `ses_${uuid(0x53)}`, state: "stopped" });
    const others = () => w.table.rows("local").filter((r) => [`ses_${uuid(0x52)}`, `ses_${uuid(0x53)}`].includes(String(r["session_id"])));
    const before = others();
    expect(await w.projectView()).toMatchObject({ running_sessions: 1 });
    const transferId = await w.moved();
    expect(w.container()).toEqual({ state: "stopping", instruction: "stop" });
    expect(others()).toEqual(before);
    expect(await w.projectView()).toMatchObject({ running_sessions: 1, transfer: { state: "stopping" } });
    expect(await w.incoming()).toMatchObject([{ state: "stopping" }]);
    expect(await w.accept(transferId)).toMatchObject(refusal(409, "state_mismatch"));

    w.session({ state: "stopped" });
    expect(await w.projectView()).toMatchObject({ running_sessions: 0, transfer: { state: "waiting" } });
    expect(await w.accept(transferId)).toMatchObject({ ok: true });
  });

  it("確定の直後に止められなかったセッションと、止めるのに失敗したセッションは、定期の処理が止める", async () => {
    const w = transferWorld();
    w.session();
    const query = w.table.db.query.bind(w.table.db);
    w.db.query = async (name, ...rest) => {
      if (name === "local" && w.table.row("projects", PROJECT_KEY)?.["transfer_in_progress"] !== undefined) throw new Error("届かない");
      return query(name, ...rest);
    };
    // 直後の停止が落ちても、移しは確定したまま残る
    expect(await w.move()).toMatchObject({ ok: true });
    w.db.query = query;
    expect(w.container()).toEqual({ state: "running", instruction: null });
    await w.settle(true);
    expect(w.container()).toEqual({ state: "running", instruction: null });
    await w.settle();
    expect(w.container()).toEqual({ state: "stopping", instruction: "stop" });
    w.session({ state: "failed", step: "stop", problem: { code: "container_failed", text: "" } } as never);
    expect(await w.incoming()).toMatchObject([{ state: "stopping" }]);
    await w.settle();
    expect(w.container()).toEqual({ state: "stopping", instruction: "stop" });
  });

  it("移しの ID が今のものと違う停止は、何も止めない", async () => {
    const w = transferWorld();
    w.session();
    await stopTransferSessions(w.db, { project_id: PRJ, transfer_id: `trf_${uuid(5)}` }, new Date(w.now.ms).toISOString());
    expect(w.container()).toEqual({ state: "running", instruction: null });
  });

  it("I3: 委任と手元のマシンの主体では、移す・受け入れる・取り下げる・永久にアーカイブするが 403 になる", async () => {
    const w = transferWorld();
    const transferId = await w.moved();
    const before = w.table.rows("projects");
    const scoped = (userId: Id<"usr">): Principal => ({ ...delegation(userId), scope: { projectIds: [PRJ, OTHER_PRJ], operations: "manage" } }) as Principal;
    const machine: Principal = { kind: "machine", userId: OWNER, machineId: `mch_${uuid(8)}` as Id<"mch"> };
    for (const [principal, reason] of [[scoped(OWNER), "human_only"], [scoped(OUTSIDER), "human_only"], [machine, "scope_insufficient"]] as const) {
      for (const act of [() => w.move(principal), () => w.accept(transferId, principal), () => w.withdraw(transferId, principal), () => w.archive(principal)]) {
        expect(await act()).toMatchObject({ status: 403, reason });
      }
    }
    expect(w.table.rows("projects")).toEqual(before);
    // 持ち主の委任にも、受け入れの前のプロジェクトの名前を見せない
    expect(await w.incoming(scoped(OUTSIDER))).toEqual([]);
  });

  it("移している間は、新しいセッションも、次の移しも、アーカイブも始められない", async () => {
    const w = transferWorld();
    await w.moved();
    for (const act of [w.start, w.move, w.archive]) expect(await act()).toMatchObject(refusal(409, "project_transfer_in_progress"));
  });

  it("移せないチームと古い版は断り、何も書かない", async () => {
    const w = transferWorld();
    expect(await w.move(human(OWNER), { to_team_id: TEAM })).toMatchObject(refusal(400, "item_invalid"));
    expect(await w.move(human(OWNER), { to_team_id: id("team", 0xdead) })).toMatchObject(refusal(404, "not_found"));
    expect(await w.move(human(OWNER), { version: 9 })).toMatchObject(refusal(409, "version_mismatch"));
    expect(await w.move(human(MEMBER))).toMatchObject(refusal(403, "role_insufficient"));
    expect(w.table.row("projects", PROJECT_KEY)?.["transfer_in_progress"]).toBeUndefined();
  });

  it.each([
    ["廃した進行テーブルの DB の列を持つ前の形", { progress_db_state: "ready", progress_db_name: "acme", progress_db_role: "acme", progress_db_prep_id: "prep-1", progress_db_rotation_seq: 1, progress_db_rotation_pending: true, progress_db_rotation_attempts: 2, progress_db_secret: "acme", progress_db_secret_version: "v1" }],
    ["廃した進行テーブルの DB の列が無い形", {}],
  ])("%sのプロジェクトの行も、読めて、移せて、永久にアーカイブできる（#2732）", async (_, columns) => {
    const seeded = () => {
      const w = transferWorld();
      const row = Object.entries(w.table.row("projects", PROJECT_KEY)!).filter(([column]) => !column.startsWith("progress_db_"));
      w.table.seed("projects", { ...Object.fromEntries(row), ...columns } as never);
      return w;
    };
    const w = seeded();
    expect(await w.projectView()).toMatchObject({ project_id: PRJ, name: "acme-web", team_id: TEAM });
    expect(await w.move()).toMatchObject({ ok: true });
    expect(await seeded().archive()).toMatchObject({ ok: true });
  });

  it("取り下げると、止め終えていれば印がすぐ消え、まだなら止め終えた後に定期の処理が消す", async () => {
    const w = transferWorld();
    const first = await w.moved();
    expect(await w.withdraw(first)).toMatchObject({ ok: true });
    expect(await w.projectView()).toMatchObject({ team_id: TEAM, transfer: null });

    w.session();
    const second = await w.moved();
    expect(await w.withdraw(second)).toMatchObject({ ok: true });
    expect(await w.projectView()).toMatchObject({ transfer: { state: "withdrawn" } });
    expect(await w.incoming()).toEqual([]);
    expect(await w.accept(second)).toMatchObject(refusal(404, "not_found"));
    expect(await w.withdraw(second)).toMatchObject(refusal(409, "state_mismatch"));
    await w.settle();
    expect(await w.start()).toMatchObject(refusal(409, "project_transfer_in_progress"));
    w.session({ state: "stopped" });
    await w.settle();
    expect(await w.projectView()).toMatchObject({ transfer: null });
    expect(await w.start()).toMatchObject({ ok: true });
  });

  it("移しが終わった直後に確定する前のチームの要求は、404 になり何も始めない", async () => {
    const w = transferWorld();
    w.seat(OTHER_TEAM, OUTSIDER, "owner");
    const write = w.table.db.transactWrite.bind(w.table.db);
    let moved = false;
    w.db.transactWrite = async (items) => {
      if (!moved && items.some((i) => i.table === "local")) {
        moved = true;
        w.project(PRJ, OTHER_TEAM, { version: 2 });
      }
      return write(items);
    };
    expect(await w.start(human(MEMBER))).toMatchObject(refusal(404, "not_found"));
    expect(w.table.rows("local").filter((r) => String(r["sk"]).startsWith("CONTAINER#"))).toEqual([]);
  });

  it("動いているセッションがあればアーカイブせず、永久にアーカイブしたプロジェクトはどのチームからも見えない", async () => {
    const w = transferWorld();
    for (const state of ["preparing", "running", "stopping"] as const) {
      w.session({ state });
      expect(await w.archive()).toMatchObject(refusal(409, "sessions_not_stopped"));
      expect(w.container()).toMatchObject({ state });
    }
    w.session({ state: "stopped" });
    expect(await w.archive(human(MEMBER))).toMatchObject(refusal(403, "role_insufficient"));
    expect(await w.archive()).toMatchObject({ ok: true, item: { project_id: PRJ } });
    for (const principal of [human(OWNER), human(MEMBER), human(OUTSIDER), delegation(OWNER)]) {
      expect(await w.read(principal, "projects.get", { project_id: PRJ })).toMatchObject(refusal(404, "not_found"));
      expect((await w.read(principal, "projects.list", {})).items.map((p) => p["project_id"])).not.toContain(PRJ);
    }
    expect(await w.start()).toMatchObject(refusal(404, "not_found"));
    expect(w.assignments()).toEqual([expect.objectContaining({ confirmed_by: OWNER })]);
    expect(w.assignments()[0]?.["team_id"]).toBeUndefined();
  });

  it("数えた後に始まったセッションがあれば、アーカイブしない", async () => {
    const w = transferWorld();
    const version = w.version();
    const write = w.table.db.transactWrite.bind(w.table.db);
    let started = false;
    w.db.transactWrite = async (items) => {
      if (!started && items.some((i) => i.key.sk?.startsWith("ASSIGN#"))) {
        started = true;
        expect(await w.start()).toMatchObject({ ok: true });
      }
      return write(items);
    };
    expect(await w.read(human(OWNER), "projects.archive", { project_id: PRJ, version })).toMatchObject(refusal(409, "version_mismatch"));
    expect(await w.projectView()).toMatchObject({ team_id: TEAM, running_sessions: 1 });
  });
});
