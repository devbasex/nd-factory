import type { HeartbeatQueue, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { connectionCodec, type MachineRow } from "@nd-factory/contracts/rows/local";
import type { Id } from "@nd-factory/core/ids";
import { describe, expect, it } from "vitest";
import { containersHeartbeat, queuesHeartbeat, sessionInstructions, sessionReportsCreate } from "../../src/modules/local/containers.ts";
import { localLimitsOf, machineView } from "../../src/modules/machines/limits.ts";
import { bodyOf, fakeConnections, heartbeatBody, newEnv, send, serverNonceOf } from "./machine-harness.ts";
import { delegation, human, INC, MCH, MCH2, MEMBER, MEMBER_MCH, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, T0, TEAM, uuid, world } from "./world.ts";

// セッションのコンテナの操作と、マシンとの受け渡し（machines.md の「セッションのコンテナ」）

const NOT_FOUND = refusal(404, "not_found");
const OWNED = { machineId: MCH, userId: OWNER };
const UNSAVED = { changes: 2, commits: 1, stashes: 0, unknown: false };

const setup = (options: Parameters<typeof world>[0] = {}) => {
  const w = world(options);
  w.machine(MCH, OWNER, { containers: "ready" });
  w.machine(MEMBER_MCH, MEMBER, { containers: "ready" });
  const create = (item: object = {}, principal = human(OWNER)) => w.call(principal, "session_containers.create", { project_id: PRJ, machine_id: MCH, repository: "acme/web", ...item });
  const created = async (): Promise<string> => {
    const result = await create();
    expect(result).toMatchObject({ ok: true, item: { state: "preparing" } });
    return result.item["session_id"] as string;
  };
  const change = (kind: "stop" | "resume" | "delete", session_id: string, item: object = {}, principal = human(OWNER)) => w.call(principal, `session_containers.${kind}`, { machine_id: MCH, session_id, ...item }, false);
  const list = async (principal = human(OWNER)) => (await w.read(principal, "session_containers.list", {})).items;
  const machineRow = () => w.table.row("local", { pk: `USER#${OWNER}`, sk: `MACHINE#${MCH}` }) as unknown as MachineRow;
  const handed = (withTeams = true, withSecrets = true) => sessionInstructions(w.db, machineRow(), { withTeams, withSecrets, withConsultations: true, nowMs: w.now.ms });
  const instructions = async () => (await handed(false)).instructions;
  const use = (team_id: string, value: "on" | "off_keep" | "off_stop", principal = human(OWNER)) => w.call(principal, "machine_teams.update", { machine_id: MCH, team_id, use: value }, false);
  // 今の指示を受けた世代で知らせる
  const report = async (session_id: string, over: object) => {
    const generation = (await instructions()).find((i) => i.session_id === session_id)?.generation ?? 1;
    return sessionReportsCreate(w.db, MCH, [{ session_id, generation, ...over } as SessionReport], w.now.ms);
  };
  const running = async (): Promise<string> => {
    const session = await created();
    expect(await report(session, { kind: "running" })).toEqual(["recorded"]);
    return session;
  };
  return { ...w, create, created, change, list, machineRow, handed, instructions, use, report, running };
};

describe("始める・停止・再開・削除", () => {
  it("始めると指示が残り、段階が一覧に出て、終わると動いている状態になる", async () => {
    const at = setup();
    const session = await at.created();
    expect(await at.instructions()).toEqual([{ session_id: session, generation: 1, kind: "start", repository: "acme/Web", branch: null, confirmed: null }]);
    await at.report(session, { kind: "step", step: "repository" });
    expect(await at.list()).toMatchObject([{ session_id: session, state: "preparing", step: "repository", repository: "acme/Web" }]);
    await at.report(session, { kind: "running" });
    expect(await at.list()).toMatchObject([{ state: "running", step: null }]);
    expect(await at.instructions()).toEqual([]);
  });

  it("付けた名前と、マシンが知らせたリポジトリの値を一覧に返す。再開で知らせが無ければ前の値を残す", async () => {
    const at = setup();
    const named = (await at.create({ name: "ログインの改善" })).item["session_id"] as string;
    expect(await at.list()).toMatchObject([{ name: "ログインの改善", repository_facts: null }]);
    const facts = { ndf: false, branches: ["main", "feature/login"] };
    await at.report(named, { kind: "running", repository: facts });
    expect(await at.list()).toMatchObject([{ repository_facts: facts }]);
    await at.change("stop", named);
    await at.report(named, { kind: "stopped" });
    await at.change("resume", named);
    await at.report(named, { kind: "running" });
    expect(await at.list()).toMatchObject([{ name: "ログインの改善", repository_facts: facts }]);
  });

  it("止めて、再開する。同じ指示の 2 回目は何も書かない", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.change("stop", session)).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect(await at.change("stop", session)).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect(await at.instructions()).toMatchObject([{ kind: "stop", generation: 2 }]);
    expect(await at.change("resume", session)).toEqual(refusal(409, "state_mismatch"));
    await at.report(session, { kind: "stopped" });
    expect(await at.change("resume", session)).toMatchObject({ ok: true, item: { state: "resuming" } });
    expect(await at.change("resume", session)).toMatchObject({ ok: true, item: { state: "resuming" } });
    expect(await at.instructions()).toMatchObject([{ kind: "start", generation: 3 }]);
  });

  it("同じ冪等キーで 2 回始めても、セッションは 1 つ", async () => {
    const at = setup();
    const item = { project_id: PRJ, machine_id: MCH, repository: "acme/web", idempotency_key: uuid(0x77) };
    const first = await at.call(human(OWNER), "session_containers.create", item, false);
    const second = await at.call(human(OWNER), "session_containers.create", item, false);
    expect(second.item).toEqual(first.item);
    expect(await at.list()).toHaveLength(1);
  });

  it("失敗は、どの段階で・なぜを残し、直した後に再開できる", async () => {
    const at = setup();
    const session = await at.created();
    await at.report(session, { kind: "failed", step: "access", problem: { code: "github_login_required", text: "gh auth login" } });
    expect(await at.list()).toMatchObject([{ state: "failed", step: "access", problem: { code: "github_login_required", text: "gh auth login" } }]);
    expect(await at.change("resume", session)).toMatchObject({ ok: true });
    expect(await at.list()).toMatchObject([{ state: "resuming", step: "image", problem: null }]);
  });

  it("前の世代の指示の知らせと、指示と合わない知らせは捨てる", async () => {
    const at = setup();
    const session = await at.created();
    await at.change("stop", session);
    const old = { session_id: session as Id<"ses">, generation: 1, kind: "running" } as const;
    expect(await sessionReportsCreate(at.db, MCH, [old], T0)).toEqual(["closed"]);
    expect(await at.report(session, { kind: "deleted" })).toEqual(["closed"]);
    expect(await at.list()).toMatchObject([{ state: "stopping" }]);
  });

  it("未保存の変更を知らされたら消さず、人が確かめた中身を添えた削除だけを渡す。消し終えたら行も消す", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("delete", session);
    expect(await at.instructions()).toMatchObject([{ kind: "delete", confirmed: null }]);
    await at.report(session, { kind: "unsaved", state: "running", unsaved: UNSAVED });
    expect(await at.list()).toMatchObject([{ state: "running", unsaved: UNSAVED }]);
    expect(await at.instructions()).toEqual([]);
    await at.change("delete", session, { confirmed: UNSAVED });
    expect(await at.instructions()).toMatchObject([{ kind: "delete", confirmed: UNSAVED }]);
    expect(await at.report(session, { kind: "deleted" })).toEqual(["recorded"]);
    expect(await at.list()).toEqual([]);
  });

  it("残したばかりの指示は、一覧を読んだときにそのマシンへ知らせる", async () => {
    const connections = fakeConnections();
    const at = setup({ connections });
    at.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: new Date(T0).toISOString(), expire_at: 1_900_000_000 }));
    await at.created();
    await at.list();
    expect(connections.posted).toEqual([{ connectionId: "conn-1", data: JSON.stringify({ type: "session" }) }]);
    at.now.ms += 11_000;
    await at.list();
    expect(connections.posted).toHaveLength(1);
  });
});

describe("断る指示", () => {
  it("ほかの人のマシンと、ほかの人のセッションへの指示を断る。一覧にも出さない", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.create({}, human(MEMBER))).toEqual(NOT_FOUND);
    for (const kind of ["stop", "resume", "delete"] as const) expect(await at.change(kind, session, {}, human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.list(human(MEMBER))).toEqual([]);
    expect(await at.list()).toMatchObject([{ state: "running" }]);
  });

  it("委任は始められず、自分のマシンを範囲に選んでいなければ読めない", async () => {
    const at = setup();
    await at.created();
    expect(await at.create({}, delegation(OWNER) as never)).not.toMatchObject({ ok: true });
    expect(await at.list(delegation(OWNER) as never)).toEqual([]);
  });

  it("持ち主が席を持たないチームのプロジェクトと、プロジェクトに登録していないリポジトリを断る", async () => {
    const at = setup();
    expect(await at.create({ project_id: OTHER_PRJ })).toEqual(NOT_FOUND);
    expect(await at.create({ repository: "acme/elsewhere" })).toEqual(refusal(409, "repo_not_in_project"));
    expect(await at.create({ project_id: OTHER_PRJ, machine_id: MCH }, human(OUTSIDER))).toEqual(NOT_FOUND);
  });

  it("席を外れた後は、止めたセッションを再開できない。停止と削除はできる", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("stop", session);
    await at.report(session, { kind: "stopped" });
    at.project(PRJ, OTHER_TEAM_ID);
    expect(await at.change("resume", session)).toEqual(NOT_FOUND);
    expect(await at.change("delete", session)).toMatchObject({ ok: true });
  });

  it("Docker を使えないか、つながっていないマシンでは始められない", async () => {
    const at = setup();
    expect(await at.create({ machine_id: MCH2 })).toEqual(refusal(409, "containers_unavailable"));
    at.machine(MCH2, OWNER, { containers: "docker_too_old" });
    expect(await at.create({ machine_id: MCH2 })).toEqual(refusal(409, "containers_unavailable"));
    at.now.ms += 11 * 60_000;
    expect(await at.create()).toEqual(refusal(409, "containers_unavailable"));
  });
});

const OTHER_TEAM_ID = `team_${uuid(2)}` as Id<"team">;

describe("使用するチーム", () => {
  const lostSeat = (at: ReturnType<typeof setup>) => at.db.transactWrite([{ table: "teams", op: "delete", key: { pk: `TEAM#${TEAM}`, sk: `SEAT#${OWNER}` }, condition: { kind: "exists", path: "pk" }, onConflict: "fail" }]);

  it("選ぶまでは、所属するすべてのチームを使用する。1 つをオフにしても、ほかのチームはオンのまま", async () => {
    const at = setup();
    at.seat(OTHER_TEAM, OWNER, "member");
    expect(at.machineRow().enabled_team_ids).toBeUndefined();
    expect(await at.create()).toMatchObject({ ok: true });
    expect(await at.use(TEAM, "off_keep")).toMatchObject({ ok: true, item: { enabled_team_ids: [OTHER_TEAM] } });
    expect(at.machineRow().enabled_team_ids).toEqual([OTHER_TEAM]);
  });

  it("オフにしたチームのプロジェクトでは、始められず、再開もできない。オンに戻すと始められる", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("stop", session);
    await at.report(session, { kind: "stopped" });
    await at.use(TEAM, "off_keep");
    expect(await at.create()).toEqual(refusal(409, "team_not_enabled"));
    expect(await at.change("resume", session)).toEqual(refusal(409, "team_not_enabled"));
    expect(await at.change("delete", session)).toMatchObject({ ok: true });
    await at.use(TEAM, "on");
    expect(await at.create()).toMatchObject({ ok: true });
  });

  it("オフにするとき、動いているセッションを続けるか止めるかを選べる", async () => {
    const at = setup();
    const [first, second] = [await at.running(), await at.created()];
    await at.use(TEAM, "off_keep");
    expect(await at.list()).toMatchObject([{ session_id: first, state: "running" }, { session_id: second, state: "preparing" }]);
    await at.use(TEAM, "off_stop");
    expect((await at.list()).map((s) => s["state"])).toEqual(["stopping", "stopping"]);
    expect((await at.handed()).instructions).toMatchObject([{ session_id: first, kind: "stop" }, { session_id: second, kind: "stop" }]);
  });

  it("選び方を省いた操作・席の無いチーム・ほかの人のマシン・委任を断る", async () => {
    const at = setup();
    expect(await at.call(human(OWNER), "machine_teams.update", { machine_id: MCH, team_id: TEAM }, false)).toMatchObject({ ok: false, status: 400 });
    expect(await at.use(OTHER_TEAM, "on")).toEqual(NOT_FOUND);
    expect(await at.use(TEAM, "off_stop", human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.use(TEAM, "off_stop", delegation(OWNER) as never)).toMatchObject({ status: 403 });
    expect(at.machineRow().enabled_team_ids).toBeUndefined();
  });

  it("渡す指示に、使用するチームを添える。席を失うかオフにした後は外れ、判定できない前の版には start を渡さない", async () => {
    for (const leave of [lostSeat, (at: ReturnType<typeof setup>) => at.use(TEAM, "off_keep")]) {
      const at = setup();
      const session = await at.created();
      expect(await at.handed()).toMatchObject({ instructions: [{ session_id: session, kind: "start", team_id: TEAM }], enabled_team_ids: [TEAM] });
      await leave(at);
      expect(await at.handed()).toMatchObject({ instructions: [{ session_id: session, kind: "start" }], enabled_team_ids: [] });
      expect(await at.instructions()).toEqual([]);
      // 片付けは渡す
      await at.change("stop", session);
      expect(await at.instructions()).toMatchObject([{ kind: "stop" }]);
    }
  });

  it("席を失った後は、始める指示を断る", async () => {
    const at = setup();
    await lostSeat(at);
    expect(await at.create()).toEqual(NOT_FOUND);
  });
});

describe("同時実行の上限（#628）", () => {
  const view = (at: ReturnType<typeof setup>) => machineView(at.machineRow(), localLimitsOf({}), at.now.ms);
  const limit = (at: ReturnType<typeof setup>, item: object, principal = human(OWNER)) => at.call(principal, "machine_concurrency.update", { machine_id: MCH, ...item }, false);

  it("2 段の上限を保存して一覧に出す。マシン全体を空にすると既定に戻す", async () => {
    const at = setup();
    expect(view(at)).toMatchObject({ container_concurrency: null, machine_concurrency: null });
    expect(await limit(at, { container: 3, machine: 12 })).toEqual({ ok: true, item: { machine_id: MCH, container_concurrency: 3, machine_concurrency: 12 } });
    expect(view(at)).toMatchObject({ container_concurrency: 3, machine_concurrency: 12 });
    expect(await limit(at, { container: 4, machine: null })).toMatchObject({ ok: true, item: { container_concurrency: 4, machine_concurrency: null } });
    expect(view(at)).toMatchObject({ container_concurrency: 4, machine_concurrency: null });
    expect(at.machineRow().machine_concurrency).toBeUndefined();
  });

  it("1 より小さい値・ほかの人のマシン・委任を断る", async () => {
    const at = setup();
    expect(await limit(at, { container: 0, machine: null })).toMatchObject({ ok: false, status: 400 });
    expect(await limit(at, { container: 3, machine: 0 })).toMatchObject({ ok: false, status: 400 });
    expect(await limit(at, { container: 3, machine: null }, human(MEMBER))).toEqual(NOT_FOUND);
    expect(await limit(at, { container: 3, machine: null }, delegation(OWNER) as never)).toMatchObject({ status: 403 });
    expect(at.machineRow().container_concurrency).toBeUndefined();
  });
});

describe("ハートビート", () => {
  it("指示の終わったセッションを、マシンに実際にあるコンテナへ合わせる", async () => {
    const at = setup();
    const session = (await at.running()) as Id<"ses">;
    expect(await containersHeartbeat(at.db, OWNED, [{ session_id: session, state: "stopped" }], T0)).toBe(false);
    expect(await at.list()).toMatchObject([{ state: "stopped" }]);
    await containersHeartbeat(at.db, OWNED, undefined, T0);
    expect(await at.list()).toMatchObject([{ state: "stopped" }]);
    await containersHeartbeat(at.db, OWNED, [], T0);
    expect(await at.list()).toMatchObject([{ state: "failed", problem: { code: "container_missing" } }]);
  });

  it("指示の途中のセッションは変えず、指示があることを返す", async () => {
    const at = setup();
    await at.created();
    expect(await containersHeartbeat(at.db, OWNED, [], T0)).toBe(true);
    expect(await at.list()).toMatchObject([{ state: "preparing" }]);
  });

  it("持ち主が席を失ったチームのセッションを止め、ほかのチームのセッションは止めない", async () => {
    const at = setup();
    const session = await at.running();
    at.session({ session_id: `ses_${uuid(0x99)}` as Id<"ses">, team_id: OTHER_TEAM, project_id: OTHER_PRJ });
    at.seat(OTHER_TEAM, OWNER, "member");
    expect(await containersHeartbeat(at.db, OWNED, undefined, T0)).toBe(false);
    await at.unseat(TEAM, OWNER);
    expect(await containersHeartbeat(at.db, OWNED, undefined, T0)).toBe(true);
    expect(await at.instructions()).toMatchObject([{ session_id: session, kind: "stop", generation: 2 }]);
  });

  it("HTTP の経路で、マシンの状態を書き、指示を受け、知らせを返す", async () => {
    const e = await newEnv();
    const heartbeat = await send(e, { body: heartbeatBody({ containers: { state: "ready", sessions: [], free_memory_bytes: 4096 } }, e.key) });
    expect(heartbeat.statusCode).toBe(200);
    // 空いているメモリも残し、新しいセッションのマシンを勧める順に使う（#627）
    const row = e.table.rows("local").find((r) => String(r["sk"]).startsWith("MACHINE#"));
    expect(row).toMatchObject({ containers: "ready", free_memory_bytes: 4096 });
    expect(machineView(row as never, localLimitsOf({}), T0)).toMatchObject({ containers: "ready", free_memory_bytes: 4096 });
    const token = bodyOf(heartbeat)["token"] as string;
    const listed = await send(e, { path: "/v1/machine/session_instructions/list", body: {}, token, nonce: serverNonceOf(heartbeat) });
    expect([listed.statusCode, bodyOf(listed)["instructions"]]).toEqual([200, []]);
    const reported = await send(e, { path: "/v1/machine/session_reports/create", body: { reports: [{ session_id: `ses_${uuid(1)}`, generation: 1, kind: "running" }] }, token, nonce: serverNonceOf(listed) });
    expect([reported.statusCode, bodyOf(reported)["results"]]).toEqual([200, ["closed"]]);
  });
});

describe("セッションのキュー", () => {
  const queueOf = (name: string): HeartbeatQueue["queue"] => ({
    status_version: "1",
    state: "running",
    concurrency: 2,
    running: 1,
    items: [{ kind: "issue", repo: "web", name, result: "running", reason: null, title: null, position: null, waits: null }],
    runs: [],
  });
  const read = (at: ReturnType<typeof setup>, session_id: string, principal = human(OWNER)) => at.read(principal, "session_queues.list", { machine_id: MCH, session_id });

  it("セッションごとに書き、読むと指したセッションのキューだけを返す", async () => {
    const at = setup();
    const a = (await at.running()) as Id<"ses">;
    const b = (await at.running()) as Id<"ses">;
    await queuesHeartbeat(at.db, MCH, [{ session_id: a, queue: queueOf("#1") }, { session_id: b, queue: queueOf("#2") }], at.now.ms);
    expect((await read(at, a)).items).toEqual([{ machine_id: MCH, session_id: a, queue: queueOf("#1"), received_at: new Date(at.now.ms).toISOString() }]);
    expect((await read(at, b)).items).toMatchObject([{ session_id: b, queue: { items: [{ name: "#2" }] } }]);
  });

  it("行の無いセッションのキューは捨て、持ち主でない人には返さない", async () => {
    const at = setup();
    const a = (await at.running()) as Id<"ses">;
    const unknown = `ses_${uuid(0x99)}` as Id<"ses">;
    await queuesHeartbeat(at.db, MCH, [{ session_id: unknown, queue: queueOf("#1") }, { session_id: a, queue: queueOf("#3") }], at.now.ms);
    expect((await read(at, unknown)).items).toEqual([]);
    expect((await read(at, a, human(MEMBER))).items).toEqual([]);
    expect((await read(at, a)).items).toHaveLength(1);
  });

  it("セッションを削除すると、キューも消える", async () => {
    const at = setup();
    const a = (await at.running()) as Id<"ses">;
    await queuesHeartbeat(at.db, MCH, [{ session_id: a, queue: queueOf("#1") }], at.now.ms);
    await at.change("delete", a);
    expect(await at.report(a, { kind: "deleted" })).toEqual(["recorded"]);
    expect((await read(at, a)).items).toEqual([]);
  });
});
