import { RUNTIME_FEATURES } from "@nd-factory/contracts/machine-endpoint";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec, machineCountCodec, type MachineRow, type MachineStopMark, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createMachineHandlers, machineTargetOf } from "../../src/modules/machines/index.ts";
import { isResting } from "../../src/modules/machines/machine-stops.ts";
import { bodyOf, heartbeatBody, INCARNATION, machineRowNow, MCH, newEnv, NOW, OWNER, register, send, serverNonceOf } from "./machine-harness.ts";

// つながっている PC の切り離しの受け渡し（#2815。docs/nd-factory/detail/pc-stops.md）。利用者の操作と PC の要求を同じ表の上で通す。表と接続は偽

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const AT = new Date(NOW).toISOString();
const BOUND_AT = "2026-12-01T00:00:00.000Z";
const ME: Principal = { kind: "human", userId: OWNER, cognitoSub: "acme-sub", sessionId: "acme-jti-1", boundAuthTime: BOUND_AT, authTime: Date.parse(BOUND_AT) / 1000 };
const PRJ = "prj_01890a5d-ac96-774b-bcce-000000000005";
const AGENT: Principal = { kind: "delegation", userId: OWNER, delegationId: "dlg_01890a5d-ac96-774b-bcce-000000000030", scope: { projectIds: [PRJ], operations: "run", localMachines: true }, clientName: "acme-agent" };
const FEATURES = "machine_stop,machine_detach";
const MARK: MachineStopMark = { kind: "rest", generation: 7, stopped_at: AT, from: "front", sessions: [SES], phase: "stopped", left: [] };

const SESSION_ROW = { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: MCH, session_id: SES, project_id: "prj_01890a5d-ac96-774b-bcce-000000000009", team_id: "team_01890a5d-ac96-774b-bcce-000000000006", repository: "acme/web", branch: null, state: "stopped", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT } as const;

const COUNTED = { changes: 2, commits: 1, stashes: 0, digest: "a".repeat(64) };
const REPO = { change_id: "1".repeat(64), session_id: SES, repository: "acme/web", kind: "repo", path: "web", choices: ["push", "export", "discard"], unknown: false, ...COUNTED };
const FILES = { ...REPO, change_id: "2".repeat(64), kind: "files", path: "", choices: ["export", "discard"], commits: 0 };
const answerTo = ({ change_id, changes, commits, stashes, digest }: typeof REPO, choice: string) => ({ change_id, choice, changes, commits, stashes, digest });
const ANSWERS = [answerTo(REPO, "push"), answerTo(FILES, "export")];

async function connected(o: { machine?: Partial<MachineRow>; features?: string } = {}) {
  const e = await newEnv({ machine: o.machine });
  let { token, nonce } = await register(e);
  let features = o.features ?? FEATURES;
  e.table.seed("local", writeRow(machineCountCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, active: 1 }));
  e.table.seed("users", { pk: "COGNITO#acme-sub", sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: "acme-sub", user_id: OWNER, bound_auth_time: BOUND_AT });
  /** PC の要求 */
  const machine = async (path: string, body: object) => {
    const response = await send(e, { path: `/v1/machine/${path}`, body, token, nonce, features });
    nonce = serverNonceOf(response) || nonce;
    const replied = bodyOf(response);
    if (typeof replied["token"] === "string") token = replied["token"];
    return { status: response.statusCode, body: replied };
  };
  const heartbeat = async (over: Record<string, unknown> = {}) => {
    const { status, body } = await machine("heartbeats/create", heartbeatBody(over));
    expect(status).toBe(200);
    return body;
  };
  const deps = {
    operations: OPERATIONS,
    handlers: createMachineHandlers({ ...e.deps, flags: { isOn: async () => true } }),
    scope: { seatsOf: async () => [], projectsOfTeams: async () => [], projectOfTarget: async (op) => machineTargetOf(op), laneOf: async () => [], transferTargetOf: async () => null, isHumanOnlyItem: async () => false, isMissionClosedItem: async () => true },
    auth: {} as DispatchDeps["auth"],
    db: e.userDb,
    clock: e.deps.clock,
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
  } satisfies DispatchDeps;
  let keys = 0;
  const call = async (operation: string, item: object, principal = ME): Promise<Record<string, unknown>> => {
    const result = await dispatch({ endpoint: "user", channel: "screen", operation, token: null, principal, items: [item], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    return (result.kind === "items" ? result.items[0] : result) as Record<string, unknown>;
  };
  const key = () => ({ idempotency_key: `0193a1b2-0000-7000-8000-${String((keys += 1)).padStart(12, "0")}` });
  const row = () => machineRowNow(e) as unknown as MachineRow;
  const detach = (more: object) => call("machine_detaches.create", { machine_id: MCH, removal_kind: "no_longer_used", ...more, ...key() });
  const detachId = () => row().detach!.detach_id;
  const at = {
    e,
    machine,
    heartbeat,
    row,
    detachId,
    downgrade: () => (features = "machine_stop"),
    begin: () => detach({ connected: { step: "start" } }),
    answer: (answers: readonly object[] = ANSWERS, detach_id = detachId()) => detach({ connected: { step: "answer", detach_id, answers } }),
    detachOffline: () => detach({}),
    report: async (body: object) => (await machine("detach_changes/update", { detach_id: row().detach?.detach_id, ...body })).body["result"],
    list: (changes: readonly object[] = [REPO, FILES], problem: string | null = null) => at.report({ phase: "choosing", changes, problem }),
    quit: () => call("machine_stops.create", { machine_id: MCH, kind: "quit", force: false, ...key() }),
    back: () => call("machine_starts.create", { machine_id: MCH, generation: MARK.generation, ...key() }),
    view: async (principal = ME) => ((await call("machines.list", {}, principal))["items"] as Record<string, unknown>[])[0]?.["detach"] as { supported: boolean; progress: Record<string, unknown> | null },
    changesRow: () => e.table.row("local", { pk: `MACHINE#${MCH}`, sk: "DETACH_CHANGES" }),
  };
  await heartbeat();
  return at;
}

/** 止め終えて、一覧を送った PC */
async function choosing() {
  const at = await connected();
  await at.begin();
  await at.heartbeat({ stop: MARK });
  expect(await at.list()).toBe("recorded");
  return at;
}

const OK = { ok: true, item: { machine_id: MCH, secret_names: [] } };
const refused = (reason: string) => ({ ok: false, status: 409, reason });

describe("始める", () => {
  it("登録を残したまま、PC に止める指示を渡し続け、始める操作を断る", async () => {
    const at = await connected();
    expect(await at.begin()).toEqual(OK);
    expect(at.row()).toMatchObject({ state: "online", detach: { phase: "stopping", removal_kind: "no_longer_used" } });
    expect(isResting(at.row())).toBe(true);
    // 印を書く前の回にも、書いた後の回にも渡す。PC が起き直しても続けられる
    for (const over of [{}, { stop: { ...MARK, phase: "stopping" } }, { stop: MARK }]) expect((await at.heartbeat(over))["detach_wanted"]).toEqual({ detach_id: at.detachId(), answers: null });
  });

  it("止めている途中にもう一度始めても、同じ切り離しを続ける", async () => {
    const at = await connected();
    await at.begin();
    const first = at.detachId();
    expect(await at.begin()).toEqual(OK);
    expect(at.detachId()).toBe(first);
  });

  it("今の nd ランタイムが知らせる機能で、つながっている PC の切り離しを始められる（#3001）", async () => {
    const at = await connected({ features: RUNTIME_FEATURES.join(",") });
    expect(await at.begin()).toMatchObject({ ok: true });
    expect(at.row().detach?.phase).toBe("stopping");
  });

  it("切り離しを知らせない PC は 409 runtime_outdated で断り、何も変えない", async () => {
    const at = await connected({ features: "machine_stop" });
    const before = at.row();
    expect(await at.begin()).toEqual(refused("runtime_outdated"));
    expect(at.row()).toEqual(before);
    expect(await at.view()).toEqual({ supported: false, progress: null });
    // オフラインになれば、前の版でもできる、サーバーの側だけでの切り離しは通る
    at.e.clock.ms += 601_000;
    expect(await at.detachOffline()).toEqual(OK);
  });

  it("その間にオフラインになった PC は、登録を解除せずに断る", async () => {
    const at = await choosing();
    at.e.clock.ms += 601_000;
    expect(await at.begin()).toEqual(refused("machine_offline"));
    expect(await at.answer()).toEqual(refused("machine_offline"));
    expect(at.row().state).toBe("online");
    // サーバーの側だけでの切り離しは、今までどおり行える
    expect(await at.detachOffline()).toEqual(OK);
    expect(at.row().state).toBe("deleted");
  });

  it("machines.list を読むと、残したばかりの指示がある PC を起こす", async () => {
    const at = await connected();
    at.e.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, machine_id: MCH, connection_id: "acme-connection-1", connected_at: AT, expire_at: Math.floor(NOW / 1000) + 3600 }));
    await at.begin();
    await at.view();
    expect(at.e.connections.posted.map(({ data }) => JSON.parse(data))).toEqual([{ type: "stop" }]);
  });
});

describe("一覧と答え", () => {
  it("止め終えた PC の一覧と進みを machines.list で返す", async () => {
    const at = await choosing();
    expect(await at.view()).toEqual({ supported: true, progress: { detach_id: at.detachId(), phase: "choosing", problem: null, at: expect.any(String), changes: [REPO, FILES] } });
  });

  it("全部の答えがそろい、確かめた数が同じなら、答えを PC へ渡す", async () => {
    const at = await choosing();
    // 並びは問わない
    expect(await at.answer([...ANSWERS].reverse())).toEqual(OK);
    expect((await at.view()).progress).toMatchObject({ phase: "answered" });
    expect((await at.heartbeat({ stop: MARK }))["detach_wanted"]).toEqual({ detach_id: at.detachId(), answers: [...ANSWERS].reverse() });
    expect(await at.report({ phase: "saving" })).toBe("recorded");
    expect((await at.view()).progress).toMatchObject({ phase: "saving", changes: [REPO, FILES] });
    // 取りかかった後に PC が起き直しても、同じ答えを受け取れる
    expect((await at.heartbeat({ stop: MARK }))["detach_wanted"]).toMatchObject({ answers: [...ANSWERS].reverse() });
  });

  it("残っている変更が無ければ、空の答えで進む", async () => {
    const at = await choosing();
    await at.list([]);
    expect(await at.answer([])).toEqual(OK);
    expect((await at.heartbeat({ stop: MARK }))["detach_wanted"]).toEqual({ detach_id: at.detachId(), answers: [] });
  });

  it("答えが一覧とそろわなければ断り、PC へ渡さない", async () => {
    const at = await choosing();
    const cases: readonly (readonly [string, readonly object[]])[] = [
      ["答えが 1 つも無い", []],
      ["1 つ欠けている", ANSWERS.slice(0, 1)],
      ["同じものに 2 つ答え、1 つ欠けている", [ANSWERS[0]!, ANSWERS[0]!]],
      ["一覧に無いものへの答えがある", [...ANSWERS, { ...ANSWERS[0]!, change_id: "3".repeat(64) }]],
      ["未コミットの数が違う", [{ ...ANSWERS[0]!, changes: 3 }, ANSWERS[1]!]],
      ["未 push の数が違う", [{ ...ANSWERS[0]!, commits: 0 }, ANSWERS[1]!]],
      ["stash の数が違う", [{ ...ANSWERS[0]!, stashes: 1 }, ANSWERS[1]!]],
      ["数は同じで中身が違う", [{ ...ANSWERS[0]!, digest: "c".repeat(64) }, ANSWERS[1]!]],
      ["選べない残し方を選んでいる", [ANSWERS[0]!, answerTo(FILES, "push")]],
    ];
    // 断った答えは何も変えないので、同じ PC へ続けて送る
    for (const [label, answers] of cases) {
      expect(await at.answer(answers), label).toEqual(refused("detach_changes_mismatch"));
      expect(at.row().detach, label).toMatchObject({ phase: "choosing" });
    }
    expect((await at.heartbeat({ stop: MARK }))["detach_wanted"]).toEqual({ detach_id: at.detachId(), answers: null });
  });

  it("PC が一覧を送り直したら前の答えを捨て、前の一覧への答えを断る", async () => {
    const at = await choosing();
    await at.answer();
    const changed = { ...REPO, changes: 5 };
    expect(await at.list([changed, FILES], "changed")).toBe("recorded");
    expect((await at.view()).progress).toMatchObject({ phase: "choosing", problem: "changed", changes: [changed, FILES] });
    expect((await at.heartbeat({ stop: MARK }))["detach_wanted"]).toMatchObject({ answers: null });
    expect(await at.report({ phase: "saving" })).toBe("refused");
    expect(await at.answer()).toEqual(refused("detach_changes_mismatch"));
  });

  it("一覧を作れなかったら理由を残して指示を止め、始め直せる", async () => {
    const at = await connected();
    await at.begin();
    const first = at.detachId();
    expect(await at.report({ phase: "failed", problem: "docker_unavailable" })).toBe("recorded");
    expect((await at.view()).progress).toMatchObject({ phase: "failed", problem: "docker_unavailable", changes: null });
    expect(await at.heartbeat({ stop: MARK })).not.toHaveProperty("detach_wanted");
    expect(await at.begin()).toEqual(OK);
    expect(at.row().detach).toMatchObject({ phase: "stopping", problem: null });
    expect(at.detachId()).not.toBe(first);
    // 前の切り離しへの答えと知らせは受けない
    expect(await at.answer([], first)).toEqual(refused("state_mismatch"));
    expect(await at.report({ detach_id: first, phase: "saving" })).toBe("refused");
  });

  it("変更が多すぎて断られたら、今の値・上限・減らし方を返し、前の版の nd ランタイムの知らせでは理由だけを返す", async () => {
    const at = await connected();
    await at.begin();
    const capacity = { now: 201, limit: 200, unit: "items", reduce: "remove" };
    expect(await at.report({ phase: "failed", problem: "too_many_changes", capacity })).toBe("recorded");
    expect((await at.view()).progress).toMatchObject({ phase: "failed", problem: "too_many_changes", capacity });
    expect(await at.report({ phase: "failed", problem: "too_many_changes" })).toBe("recorded");
    expect((await at.view()).progress).toMatchObject({ phase: "failed", problem: "too_many_changes" });
    expect((await at.view()).progress).not.toHaveProperty("capacity");
  });

  it("委任には、見せないセッションの変更を返さない", async () => {
    const at = await choosing();
    at.e.table.seed("local", writeRow(sessionContainerCodec, { ...SESSION_ROW, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: true } }));
    expect((await at.view(AGENT)).progress).toMatchObject({ changes: [] });
    expect((await at.view()).progress).toMatchObject({ changes: [REPO, FILES] });
  });
});

describe("取りやめる", () => {
  it("フロントで戻すと、答えた後でも取りやめ、PC の取りかかりを断る", async () => {
    const at = await choosing();
    await at.answer();
    const detach_id = at.detachId();
    expect(await at.back()).toMatchObject({ ok: true });
    expect(at.row().detach).toBeUndefined();
    expect(at.changesRow()).toBeUndefined();
    expect(await at.report({ detach_id, phase: "saving" })).toBe("refused");
  });

  it("切り離しを始めると、まだ受けていない「終了する」を取り消し、途中の「終了する」を断る（#3195）", async () => {
    const at = await connected({ features: `${FEATURES},machine_quit` });
    expect(await at.quit()).toMatchObject({ ok: true });
    expect(at.row().stop_wanted).toBeDefined();
    expect(await at.begin()).toEqual(OK);
    expect(at.row().stop_wanted).toBeUndefined();
    expect(await at.quit()).toEqual(refused("state_mismatch"));
    expect(at.row().stop_wanted).toBeUndefined();
  });

  it("PC が残し始めた後は、戻す・始め直す・答え直すを断る", async () => {
    const at = await choosing();
    await at.answer();
    await at.report({ phase: "saving" });
    for (const press of [at.back, at.begin, at.answer]) expect(await press()).toEqual(refused("state_mismatch"));
  });

  it.each([
    ["戻している途中の印", { stop: { ...MARK, phase: "starting" } }],
    ["印の無いハートビート", {}],
  ])("PC で戻したら（%s）取りやめる", async (_label, over) => {
    const at = await choosing();
    expect(await at.heartbeat(over)).not.toHaveProperty("detach_wanted");
    expect(at.row().detach).toBeUndefined();
    expect(at.changesRow()).toBeUndefined();
  });

  it("切り離しを知らせない版に戻った PC では取りやめ、始める操作を断り続けない", async () => {
    const at = await connected();
    await at.begin();
    at.downgrade();
    await at.heartbeat();
    expect(isResting(at.row())).toBe(false);
  });
});

describe("PC からの登録の解除", () => {
  it("machines.delete と同じ行を書き、後の要求を 401 machine_deleted で断る", async () => {
    const at = await choosing();
    await at.answer();
    await at.report({ phase: "saving" });
    expect(await at.machine("registrations/delete", {})).toMatchObject({ status: 200, body: { result: "deleted" } });
    expect(at.row()).toMatchObject({ state: "deleted", removal_kind: "no_longer_used", deleted_at: expect.any(String) });
    expect(at.e.table.row("local", { pk: `MACHINE#${MCH}`, sk: "PURGE" })).toMatchObject({ purge_pending: "1" });
    expect(at.e.table.row("local", { pk: `USER#${OWNER}`, sk: "MACHINE_COUNT" })).toMatchObject({ active: 0 });
    expect(await at.machine("registrations/delete", {})).toMatchObject({ status: 401, body: { reason: "machine_deleted" } });
  });

  it("端末の detach から、切り離しの指示が無くても頼める", async () => {
    const at = await connected({ features: "machine_stop" });
    expect(await at.machine("registrations/delete", {})).toMatchObject({ status: 200 });
    expect(at.row()).toMatchObject({ state: "deleted", removal_kind: "no_longer_used" });
  });
});
