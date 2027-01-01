import { readFile } from "node:fs/promises";
import { OPERATIONS } from "@nd-factory/contracts/operations";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec, type MachineRow, type MachineStopMark, type MachineStopOrder, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import type { Principal } from "@nd-factory/core/auth";
import { dispatch, type DispatchDeps } from "@nd-factory/core/dispatch";
import { createLogger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { createLocalHandlers, localTargetOf } from "../../src/modules/local/index.ts";
import { createMachineHandlers, machineTargetOf } from "../../src/modules/machines/index.ts";
import { bodyOf, heartbeatBody, INCARNATION, machineRowNow, MCH, newEnv, OWNER, register, send, serverNonceOf } from "./machine-harness.ts";
import { mission } from "./world.ts";

// PC を休ませる・戻す指示を作る操作と、その受け渡し（#1769・#1923。docs/nd-factory/pc-stop.md）。操作とハートビートを同じ表の上で通す。表と接続は偽

const SES = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
const REST: MachineStopOrder = { kind: "rest", order_id: "0193a000-0000-7000-8000-000000000001", force: false };
const OTHER_ORDER = "0193a000-0000-7000-8000-000000000002";
const AT = "2026-12-11T03:00:00.000Z";

const mark = (over: Partial<MachineStopMark> = {}): MachineStopMark => ({ kind: "rest", generation: 7, stopped_at: AT, from: "front", sessions: [SES], phase: "stopped", left: [], ...over });

const OTHER: typeof OWNER = "usr_01890a5d-ac96-774b-bcce-000000000002";
const subOf = (userId: string): string => `acme-sub-${userId.slice(-1)}`;
const BOUND_AT = "2026-12-01T00:00:00.000Z";
const human = (userId = OWNER): Principal => ({ kind: "human", userId, cognitoSub: subOf(userId), sessionId: "acme-jti-1", boundAuthTime: BOUND_AT, authTime: Date.parse(BOUND_AT) / 1000 });
const PRJ = "prj_01890a5d-ac96-774b-bcce-000000000005";
const delegation = (): Principal => ({
  kind: "delegation",
  userId: OWNER,
  delegationId: "dlg_01890a5d-ac96-774b-bcce-000000000030",
  scope: { projectIds: [PRJ], operations: "run", localMachines: true },
  clientName: "acme-agent",
});

/** 休ませる指示を受けられる版の、つないでいる PC と、利用者の操作 */
async function connected(machine: Partial<MachineRow> = {}, features = "machine_stop") {
  const e = await newEnv({ machine });
  let { token, nonce } = await register(e);
  const heartbeat = async (over: Record<string, unknown> = {}) => {
    const response = await send(e, { body: heartbeatBody(over), token, nonce, features });
    expect(response.statusCode).toBe(200);
    nonce = serverNonceOf(response) || nonce;
    const replied = bodyOf(response);
    if (typeof replied["token"] === "string") token = replied["token"];
    return replied;
  };
  for (const userId of [OWNER, OTHER]) e.table.seed("users", { pk: `COGNITO#${subOf(userId)}`, sk: "COGNITO", schema_version: 1, version: 1, cognito_sub: subOf(userId), user_id: userId, bound_auth_time: BOUND_AT });
  const deps: DispatchDeps = {
    operations: OPERATIONS,
    handlers: { ...createMachineHandlers(e.deps), ...createLocalHandlers(e.localDeps) },
    scope: { seatsOf: async () => [], projectsOfTeams: async () => [], projectOfTarget: async (op) => machineTargetOf(op) ?? localTargetOf(op), laneOf: async () => [], transferTargetOf: async () => null, isHumanOnlyItem: async () => false, isMissionClosedItem: async () => true },
    auth: { cognito: null, webhookSecret: null, clock: e.deps.clock, readers: { userOfSubject: async () => null, loginState: async () => ({ binding: null, revocation: null }), cognitoIdentity: async () => null, delegation: async () => null, touchDelegation: async () => {}, machine: async () => null, mission: async () => null, connectedSession: async () => null } },
    db: e.userDb,
    clock: e.deps.clock,
    log: createLogger({ request_id: "req-1", fn: "test", endpoint: "user" }, () => {}),
  };
  let keys = 0;
  const call = async (operation: string, item: object, principal: Principal = human(), channel: "screen" | "mcp" = "screen"): Promise<Record<string, unknown>> => {
    const result = await dispatch({ endpoint: "user", channel, operation, token: null, principal, items: [item], requestId: "req-1", remainingMs: () => 10_000 }, deps);
    return (result.kind === "items" ? result.items[0] : result) as Record<string, unknown>;
  };
  const key = () => ({ idempotency_key: `0193a1b2-0000-7000-8000-${String((keys += 1)).padStart(12, "0")}` });
  const listed = async (principal?: Principal) => ((await call("machines.list", {}, principal))["items"] as Record<string, unknown>[])[0];
  return {
    e,
    heartbeat,
    row: () => machineRowNow(e),
    stop: (force = false, principal?: Principal) => call("machine_stops.create", { machine_id: MCH, force, ...key() }, principal),
    quit: (force = false, principal?: Principal) => call("machine_stops.create", { machine_id: MCH, kind: "quit", force, ...key() }, principal),
    start: (generation: number, principal?: Principal) => call("machine_starts.create", { machine_id: MCH, generation, ...key() }, principal),
    listed,
    talks: async (item: object, principal?: Principal, channel?: "screen" | "mcp") => (await call("local_sessions.list", item, principal, channel))["items"] as Record<string, unknown>[],
    view: async (principal?: Principal) => (await listed(principal))?.["stop"],
  };
}

describe("指示の受け渡し", () => {
  it("PC が受けたと返すまで毎回渡し、返したら行から消す", async () => {
    const at = await connected({ stop_wanted: { order: REST, at: AT } });
    expect((await at.heartbeat())["stop_wanted"]).toEqual(REST);
    // 前の指示を受けた知らせでは消さない
    expect((await at.heartbeat({ stop_taken: OTHER_ORDER }))["stop_wanted"]).toEqual(REST);
    expect(await at.heartbeat({ stop: mark({ phase: "stopping" }), stop_taken: REST.order_id })).not.toHaveProperty("stop_wanted");
    expect(at.row()).not.toHaveProperty("stop_wanted");
    expect(await at.heartbeat({ stop: mark() })).not.toHaveProperty("stop_wanted");
  });

  it("戻す指示は、押したときに見えていた印の世代を付けて渡す", async () => {
    const start: MachineStopOrder = { kind: "start", order_id: OTHER_ORDER, generation: 7 };
    const at = await connected({ stop_wanted: { order: start, at: AT } });
    expect((await at.heartbeat({ stop: mark() }))["stop_wanted"]).toEqual(start);
  });

  it("指示が無ければ、応答に載せない", async () => {
    const at = await connected();
    expect(await at.heartbeat()).not.toHaveProperty("stop_wanted");
  });
});

describe("印の写し", () => {
  it("止める途中の進みと並べて行に置き、進みの無い回で進みを消し、印の無い回で写しを消す", async () => {
    const at = await connected();
    const stopping = mark({ phase: "stopping" });
    const progress = { sessions: [{ session_id: SES, step: "push", git: "git push", commits: 2 }], failed: false };
    await at.heartbeat({ stop: stopping, stop_progress: progress });
    expect(at.row()).toMatchObject({ stop: { mark: stopping, progress, received_at: expect.any(String) } });
    await at.heartbeat({ stop: mark() });
    expect(at.row()).toMatchObject({ stop: { mark: mark(), progress: null } });
    await at.heartbeat();
    expect(at.row()).not.toHaveProperty("stop");
  });
});

const ACCEPTED = { ok: true, item: { machine_id: MCH } };
const refusal = (status: number, reason: string) => ({ ok: false, status, reason });
const MISMATCH = refusal(409, "state_mismatch");

describe("machine_stops.create（休ませる）", () => {
  it.each([false, true])("指示を残し（今すぐ止める: %s）、次のハートビートで PC に渡す", async (force) => {
    const at = await connected();
    await at.heartbeat();
    expect(await at.stop(force)).toEqual(ACCEPTED);
    expect((await at.heartbeat())["stop_wanted"]).toEqual({ kind: "rest", order_id: expect.any(String), force });
  });

  it("オフラインの PC にも残り、つながったときに渡る", async () => {
    const at = await connected();
    await at.heartbeat();
    at.e.clock.ms += 3_600_000;
    expect(await at.stop()).toEqual(ACCEPTED);
    at.e.clock.ms += 3_600_000;
    expect(await at.view()).toMatchObject({ wanted: { kind: "rest" } });
    expect((await at.heartbeat())["stop_wanted"]).toMatchObject({ kind: "rest", force: false });
  });

  it("まだ受けていない指示は残し直さず、今すぐ止めるへは強められるが、ふつうの休ませるへは弱めない", async () => {
    const at = await connected();
    await at.heartbeat();
    const order = () => (at.row()?.["stop_wanted"] as { order: MachineStopOrder }).order;
    await at.stop();
    const first = order();
    await at.stop();
    expect(order()).toEqual(first);
    await at.stop(true);
    const forced = order();
    expect(forced).toMatchObject({ kind: "rest", force: true });
    expect(forced.order_id).not.toBe(first.order_id);
    await at.stop();
    expect(order()).toEqual(forced);
  });

  it("まだ受けていない戻す指示は、休ませる指示に替わる", async () => {
    const at = await connected();
    await at.heartbeat({ stop: mark() });
    await at.start(7);
    await at.stop();
    expect((await at.heartbeat({ stop: mark() }))["stop_wanted"]).toMatchObject({ kind: "rest" });
  });
});

describe("machine_stops.create（nd-factory を終了する）", () => {
  const QUIT = "machine_stop,machine_quit";
  const order = (at: Awaited<ReturnType<typeof connected>>) => (at.row()?.["stop_wanted"] as { order: MachineStopOrder } | undefined)?.order;

  it.each([false, true])("指示を残し（今すぐ止める: %s）、次のハートビートで PC に渡す", async (force) => {
    const at = await connected({}, QUIT);
    await at.heartbeat();
    expect(await at.quit(force)).toEqual(ACCEPTED);
    expect(await at.view()).toMatchObject({ quit_supported: true, wanted: { kind: "quit", force } });
    expect((await at.heartbeat())["stop_wanted"]).toEqual({ kind: "quit", order_id: expect.any(String), force });
  });

  it("この種類を知らない前の版の PC には runtime_outdated を返して残さない。種類を省いた頼みは休ませる", async () => {
    const at = await connected();
    await at.heartbeat();
    expect(await at.quit()).toEqual(refusal(409, "runtime_outdated"));
    expect(at.row()).not.toHaveProperty("stop_wanted");
    expect(await at.stop()).toEqual(ACCEPTED);
    expect(order(at)).toMatchObject({ kind: "rest" });
  });

  it("指示を残した後に前の版へ戻った PC には渡さずに取り消す", async () => {
    const at = await connected({ stop_wanted: { order: { ...REST, kind: "quit" }, at: AT } });
    expect(await at.heartbeat()).not.toHaveProperty("stop_wanted");
    expect(at.row()).not.toHaveProperty("stop_wanted");
  });

  it.each<[string, readonly ("stop" | "quit")[], boolean]>([
    ["休ませるの後の終了する", ["stop", "quit"], false],
    ["終了するの後の休ませる", ["quit", "stop"], false],
    ["今すぐ止めるの後の終了する", ["stop", "quit"], true],
  ])("まだ受けていない%sは、終了するにそろえ、今すぐ止めるを弱めない", async (_name, [first, second], force) => {
    const at = await connected({}, QUIT);
    await at.heartbeat();
    await at[first!](force);
    expect(await at[second!]()).toEqual(ACCEPTED);
    expect(order(at)).toMatchObject({ kind: "quit", force });
  });

  it("まだ受けていない戻すは終了するに替わり、まだ受けていない終了するは、休止中の PC への戻すに替わる", async () => {
    const at = await connected({}, QUIT);
    await at.heartbeat({ stop: mark() });
    await at.start(7);
    await at.quit();
    expect(order(at)).toMatchObject({ kind: "quit" });
    expect(await at.start(7)).toEqual(ACCEPTED);
    expect(order(at)).toMatchObject({ kind: "start" });
  });

  it("終了し終えた PC には残さない（戻した後に届いて、また終了しないように）。止め終えられなかった PC には残す", async () => {
    const at = await connected({}, QUIT);
    await at.heartbeat({ stop: mark({ kind: "quit" }) });
    expect(await at.quit()).toEqual(ACCEPTED);
    expect(at.row()).not.toHaveProperty("stop_wanted");
    await at.heartbeat({ stop: mark({ kind: "quit", left: ["nd-relay-collector"] }) });
    await at.quit();
    expect(order(at)).toMatchObject({ kind: "quit" });
  });

  it("委任は human_only で断り、ほかの人の PC は無いものとし、MCP のツールにも出さない", async () => {
    const at = await connected({}, QUIT);
    await at.heartbeat();
    expect(await at.quit(false, delegation())).toMatchObject({ status: 403, reason: "human_only" });
    expect(await at.quit(false, human(OTHER))).toMatchObject(refusal(404, "not_found"));
    expect(at.row()).not.toHaveProperty("stop_wanted");
    const tools = JSON.parse(await readFile(new URL("../../../../packages/contracts/generated/mcp-tools.json", import.meta.url), "utf8")) as { name: string }[];
    expect(tools.map(({ name }) => name)).toContain("machines.list");
    expect(tools.map(({ name }) => name)).not.toContain("machine_stops.create");
  });
});

describe("machine_starts.create（戻す）", () => {
  it("休ませ終えた PC に、見えていた印の世代を付けて渡す。まだ受けていない同じ指示は残し直さない", async () => {
    const at = await connected();
    await at.heartbeat({ stop: mark() });
    expect(await at.start(7)).toEqual(ACCEPTED);
    const wanted = at.row()?.["stop_wanted"];
    expect(await at.start(7)).toEqual(ACCEPTED);
    expect(at.row()?.["stop_wanted"]).toEqual(wanted);
    expect((await at.heartbeat({ stop: mark() }))["stop_wanted"]).toEqual({ kind: "start", order_id: expect.any(String), generation: 7 });
  });

  it.each<[string, MachineStopMark | null, number]>([
    ["休ませていない", null, 7],
    ["止めている途中", mark({ phase: "stopping" }), 7],
    ["もう戻している途中", mark({ phase: "starting" }), 7],
    ["終了した PC", mark({ kind: "quit" }), 7],
    ["見えていた世代が古い", mark({ generation: 8 }), 7],
  ])("%s ときは受けず、指示を残さない", async (_name, stop, generation) => {
    const at = await connected();
    await at.heartbeat(stop === null ? {} : { stop });
    expect(await at.start(generation)).toEqual(MISMATCH);
    expect(at.row()).not.toHaveProperty("stop_wanted");
  });
});

describe("指示を作れる版と人", () => {
  it("指示を受けられない版の PC には、休ませるも戻すも runtime_outdated を返し、残さない", async () => {
    const at = await connected({}, "runtime_update");
    await at.heartbeat({ stop: mark() });
    expect(await at.view()).toMatchObject({ supported: false });
    expect(await at.stop()).toEqual(refusal(409, "runtime_outdated"));
    expect(await at.start(7)).toEqual(refusal(409, "runtime_outdated"));
    expect(at.row()).not.toHaveProperty("stop_wanted");
  });

  it("持ち主のミッションの証明は、休ませるも戻すも作れる", async () => {
    const at = await connected();
    await at.heartbeat({ stop: mark() });
    expect(await at.start(7, mission(OWNER))).toEqual(ACCEPTED);
    expect(await at.stop(false, mission(OWNER))).toEqual(ACCEPTED);
    expect(at.row()).toMatchObject({ stop_wanted: { order: { kind: "rest" } } });
  });

  it("委任は、実行を許し手元のマシンを選んでいても human_only で断り、ほかの人には無いものとする。どちらも指示を残さない", async () => {
    const at = await connected();
    await at.heartbeat({ stop: mark() });
    for (const [who, refused] of [[delegation(), { status: 403, reason: "human_only" }], [human(OTHER), refusal(404, "not_found")]] as const) {
      for (const force of [false, true]) expect(await at.stop(force, who)).toMatchObject(refused);
      expect(await at.start(7, who)).toMatchObject(refused);
    }
    expect(at.row()).not.toHaveProperty("stop_wanted");
  });
});

describe("machines.list の stop", () => {
  const progress = { sessions: [{ session_id: SES, step: "push", git: "git push", commits: 2 }], failed: false };

  it("休ませていない PC は、受けられる版かだけを返す", async () => {
    const at = await connected();
    await at.heartbeat();
    expect(await at.view()).toEqual({ supported: true, quit_supported: false, reported: null, wanted: null });
  });

  it("止めた時刻・止める途中の進み・PC がまだ受けていない指示を返す", async () => {
    const at = await connected();
    const stopping = mark({ phase: "stopping" });
    await at.heartbeat({ stop: stopping, stop_progress: progress });
    await at.stop(true);
    const now = new Date(at.e.clock.ms).toISOString();
    expect(await at.view()).toEqual({ supported: true, quit_supported: false, reported: { mark: stopping, progress, received_at: now }, wanted: { kind: "rest", force: true, at: now } });
    await at.heartbeat({ stop: mark() });
    await at.start(7);
    expect(await at.view()).toMatchObject({ reported: { mark: { stopped_at: AT, phase: "stopped" }, progress: null }, wanted: { kind: "start", force: false } });
  });

  it("委任に見せないセッションの ID を、止めたセッション・壊れたリポジトリ・残ったコンテナの名前・進みから除く", async () => {
    const hidden = "ses_01890a5d-ac96-774b-bcce-0000000000a2";
    const at = await connected();
    const row = { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: MCH, team_id: "team_01890a5d-ac96-774b-bcce-000000000006", repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, created_at: AT, updated_at: AT } as const;
    at.e.table.seed("local", writeRow(sessionContainerCodec, { ...row, session_id: SES, project_id: PRJ }));
    at.e.table.seed("local", writeRow(sessionContainerCodec, { ...row, session_id: hidden, project_id: "prj_01890a5d-ac96-774b-bcce-000000000009", consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-000000000008", web: true } }));
    const both = {
      stop: mark({ phase: "stopping", sessions: [SES, hidden], left: [`nd-${hidden}-docker`, `nd-${SES}`], broken: [SES, hidden].map((session_id) => ({ session_id, repositories: ["web"] })) }),
      stop_progress: { ...progress, sessions: [SES, hidden].map((session_id) => ({ ...progress.sessions[0], session_id })) },
    };
    await at.heartbeat(both);
    expect(await at.view()).toMatchObject({ reported: { mark: both.stop, progress: both.stop_progress } });
    const seen = await at.view(delegation());
    expect(seen).toMatchObject({ reported: { mark: { sessions: [SES], left: [`nd-${SES}`], broken: [{ session_id: SES, repositories: ["web"] }] }, progress: { sessions: [{ session_id: SES }] } } });
    expect(JSON.stringify(seen)).not.toContain(hidden);
  });

  it("残したばかりの指示がある間だけ、読むたびに PC を起こす", async () => {
    const at = await connected();
    await at.heartbeat();
    at.e.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, user_id: OWNER, machine_id: MCH, connection_id: "acme-connection-1", connected_at: AT, expire_at: Math.floor(at.e.clock.ms / 1000) + 7200 }));
    const posted = () => at.e.connections.posted.map(({ data }) => JSON.parse(data) as unknown);
    await at.view();
    expect(posted()).toEqual([]);
    await at.stop();
    await at.view();
    expect(posted()).toEqual([{ type: "stop" }]);
    at.e.clock.ms += 60_000;
    await at.view();
    expect(posted()).toHaveLength(1);
  });
});

describe("一覧の残りの数（#3932）", () => {
  const ready = { state: "ready", sessions: [{ session_id: SES, state: "running" }] };
  const REMAINING = "session_containers_remaining";

  it("セッションのコンテナの残りの数を、持ち主とミッションには返し、見えないプロジェクトの分を含みうる委任とほかの人には出さない", async () => {
    const at = await connected();
    await at.heartbeat({ containers: ready, [REMAINING]: 3 });
    expect(await at.listed()).toMatchObject({ machine_id: MCH, [REMAINING]: 3 });
    expect(await at.listed(mission(OWNER))).toMatchObject({ machine_id: MCH, [REMAINING]: 3 });
    const delegated = await at.listed(delegation());
    expect(delegated).toMatchObject({ machine_id: MCH });
    expect(delegated).not.toHaveProperty(REMAINING);
    expect(await at.listed(human(OTHER))).toBeUndefined();
  });

  it("載せない報告も断らずに受け、前の数を消す。一覧を読めなかった回は、前の数を残す", async () => {
    const at = await connected();
    await at.heartbeat({ containers: ready });
    expect(await at.listed()).not.toHaveProperty(REMAINING);
    await at.heartbeat({ containers: ready, [REMAINING]: 3 });
    await at.heartbeat({ containers: { state: "docker_unavailable" } });
    expect(await at.listed()).toMatchObject({ [REMAINING]: 3 });
    await at.heartbeat({ containers: ready });
    expect(await at.listed()).not.toHaveProperty(REMAINING);
  });

  it("起こすセッションの残りの数を、持ち主とミッションには返し、見えないプロジェクトの分を含みうる委任とほかの人には出さない。載せない報告では前の数を消す（#4047）", async () => {
    const at = await connected();
    const starting = mark({ phase: "starting" });
    await at.heartbeat({ stop: starting, stop_sessions_remaining: 2 });
    for (const principal of [human(), mission(OWNER)]) expect(await at.view(principal)).toMatchObject({ reported: { mark: starting, sessions_remaining: 2 } });
    const delegated = await at.view(delegation());
    expect(delegated).toMatchObject({ reported: { mark: starting } });
    expect(JSON.stringify(delegated)).not.toContain("remaining");
    expect(await at.view(human(OTHER))).toBeUndefined();
    await at.heartbeat({ stop: starting });
    expect(JSON.stringify(await at.view())).not.toContain("remaining");
  });

  it("会話の届いていない質問の残りの数は、断らずに受け、行にも応答にも出さない", async () => {
    const at = await connected();
    await at.heartbeat({ open_questions_remaining: [{ container_id: SES, session_id: "organizer-1", remaining: 5 }] });
    expect(JSON.stringify([at.row(), await at.listed()])).not.toMatch(/_remaining/);
  });
});

describe("開いている質問の残りの数（#4046）", () => {
  const REMAINING = "open_questions_remaining";
  const QUESTION = `${"a".repeat(32)}-1767398280000`;
  const TALK = { container_id: SES, session_id: "organizer-1" };
  const POINTED = { machine_id: MCH, ...TALK };
  const talk = { ...TALK, name: "acme", role: "organizer", started_at: AT, open_questions: [QUESTION], state: { kind: "asking", at: AT } };
  const cut = { sessions: [talk], [REMAINING]: [{ ...TALK, remaining: 5 }] };

  it("指して読んだ会話に残りの数を付け、同じ質問のまま次の報告に数が無ければ消す。数の無い報告も断らない", async () => {
    const at = await connected();
    await at.heartbeat(cut);
    expect(await at.talks(POINTED)).toMatchObject([{ open_questions: [QUESTION], [REMAINING]: 5 }]);
    await at.heartbeat({ sessions: [talk] });
    const [after] = await at.talks(POINTED);
    expect(after).toMatchObject({ open_questions: [QUESTION] });
    expect(after).not.toHaveProperty(REMAINING);
  });

  it("同じ質問のまま残りの数だけが変わっても書き直し、0 は切っていないものとして消す", async () => {
    const at = await connected();
    const read = async (remaining: number) => {
      await at.heartbeat({ sessions: [talk], [REMAINING]: [{ ...TALK, remaining }] });
      return (await at.talks(POINTED))[0]?.[REMAINING];
    };
    expect([await read(5), await read(4), await read(0)]).toEqual([5, 4, undefined]);
  });

  it.each(["screen", "mcp"] as const)("会話の見える持ち主と委任には返し、プロジェクトの見えない委任とほかの人には、会話も残りの数も出さない（%s）", async (channel) => {
    const at = await connected();
    const seed = (project_id: string) =>
      at.e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INCARNATION, machine_id: MCH, session_id: SES, project_id, team_id: "team_01890a5d-ac96-774b-bcce-000000000006", repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, generation: 1, instruction: null, confirmed: null, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-000000000008", web: true }, created_at: AT, updated_at: AT } as never));
    seed(PRJ);
    await at.heartbeat(cut);
    for (const who of [human(), delegation()]) expect(await at.talks(POINTED, who, channel)).toMatchObject([{ [REMAINING]: 5 }]);
    expect(await at.talks(POINTED, human(OTHER), channel)).toEqual([]);
    seed("prj_01890a5d-ac96-774b-bcce-000000000009");
    for (const item of [POINTED, {}]) expect(await at.talks(item, delegation(), channel)).toEqual([]);
    expect(await at.talks(POINTED, human(), channel)).toMatchObject([{ [REMAINING]: 5 }]);
  });
});
