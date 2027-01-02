import { createHash } from "node:crypto";
import type { HeartbeatQueue, SessionReport } from "@nd-factory/contracts/machine-endpoint";
import { settledDisconnections } from "@nd-factory/contracts/triage-window";
import { writeRow } from "@nd-factory/contracts/row-codec";
import { repositoryCodec } from "@nd-factory/contracts/rows/projects";
import { connectionCodec, localSessionCodec, type MachineRow, type MachineStopMark, sessionContainerCodec } from "@nd-factory/contracts/rows/local";
import type { Id } from "@nd-factory/core/ids";
import { createLogger, type Logger } from "@nd-factory/core/log";
import { describe, expect, it } from "vitest";
import { grantedDb } from "../../../../packages/core/test/fakes/granted-db.ts";
import { createApprovalMachineRoutes } from "../../src/modules/decisions/index.ts";
import { containersHeartbeat, freedResumes, queueOrderResults, queueOrdersWanted, queuesHeartbeat, restedResumes, sessionDocumentPlaces, sessionInstructions, sessionNumberLists, sessionProjects, sessionReportsCreate, sessionsResume } from "../../src/modules/local/containers.ts";
import { createLocalMachineRoutes } from "../../src/modules/local/index.ts";
import { readInputs } from "../../src/modules/local/inputs.ts";
import { markQueueViewed, queueRunViewed } from "../../src/modules/local/queue-views.ts";
import { localLimitsOf, machineView } from "../../src/modules/machines/limits.ts";
import { createMachineHandler } from "../../src/modules/machines/endpoint.ts";
import { machineAuditItem } from "../../src/modules/machines/machine-auth.ts";
import { bodyOf, fakeConnections, heartbeatBody, machineRowNow, MCH as ENDPOINT_MCH, newEnv, send, serverNonceOf } from "./machine-harness.ts";
import { splitBranches } from "./machine-split.ts";
import { delegation, human, INC, MCH, MCH2, MEMBER, MEMBER_MCH, mission, OTHER_PRJ, OTHER_TEAM, OUTSIDER, OWNER, PRJ, refusal, SES, T0, TEAM, uuid, world } from "./world.ts";

// セッションのコンテナの操作と、マシンとの受け渡し（session-containers.md の「セッションのコンテナ」）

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
  const handed = (withTeams = true, withSecrets = true) => sessionInstructions(w.db, machineRow(), { withTeams, withSecrets, withConsultations: true, withRuns: true, withClis: false, nowMs: w.now.ms });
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
  it("休ませている PC と、休ませる指示をまだ受けていない PC では、始める・再開・再起動を machine_stopped で断り、停止はできる（#1769）", async () => {
    const at = setup();
    const [running, stopped] = [await at.running(), await at.running()];
    await at.change("stop", stopped);
    await at.report(stopped, { kind: "stopped" });
    const mark: MachineStopMark = { kind: "rest", generation: 3, stopped_at: "2026-12-21T03:30:00.000Z", from: "front", sessions: [], phase: "stopped", left: [] };
    const stop = (over: Partial<MachineStopMark>) => ({ stop: { mark: { ...mark, ...over }, progress: null, received_at: "2026-12-21T03:30:00.000Z" } });
    const resting: Partial<MachineRow>[] = [stop({}), stop({ phase: "stopping" }), { stop_wanted: { order: { kind: "rest", order_id: uuid(7), force: false }, at: "2026-12-21T03:30:00.000Z" } }];
    for (const over of resting) {
      // つながっていなくても、休ませていることを理由にする
      at.machine(MCH, OWNER, { containers: "ready", last_heartbeat_at: "2026-01-01T00:00:00.000Z", ...over });
      expect(await at.create()).toEqual(refusal(409, "machine_stopped"));
      expect(await at.change("resume", stopped)).toEqual(refusal(409, "machine_stopped"));
      expect(await at.call(human(OWNER), "session_containers.restart", { machine_id: MCH, session_id: running }, false)).toEqual(refusal(409, "machine_stopped"));
    }
    expect(await at.change("stop", running)).toMatchObject({ ok: true });
    // 戻している途中は、もう休ませていない
    at.machine(MCH, OWNER, { containers: "ready", ...stop({ phase: "starting" }) });
    expect(await at.create()).toMatchObject({ ok: true });
  });

  it("始めた人を行に書く", async () => {
    const at = setup();
    const session = await at.created();
    expect(at.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${session}` })).toMatchObject({ started_by: OWNER });
  });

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

  it("対話の言語を渡せる nd ランタイムには、始めるときと再開するときの start に持ち主の対話の言語を載せる（#1208）", async () => {
    const at = setup();
    // マシンの API の関数の権限の中で読む（#1265。表 users の権限が抜けると、始める指示の取得が 503 になった）
    const withLanguages = async () => (await sessionInstructions(grantedDb(at.db), at.machineRow(), { withTeams: true, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, withLanguages: true, nowMs: at.now.ms })).instructions;
    const session = await at.created();
    // 選んでいなければフロントの表示の言語（既定の ja）。前の版の nd ランタイムには載せない
    expect(await withLanguages()).toMatchObject([{ kind: "start", language: "ja" }]);
    expect((await at.instructions())[0]).not.toHaveProperty("language");
    await at.report(session, { kind: "running" });
    // 動いている間にフロントで選び直した（users.update が書く行）
    at.table.seed("users", { ...at.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" }), conversation_language: "en" });
    await at.change("stop", session);
    expect((await withLanguages())[0]).toMatchObject({ kind: "stop" });
    expect((await withLanguages())[0]).not.toHaveProperty("language");
    await at.report(session, { kind: "stopped" });
    await at.change("resume", session);
    expect(await withLanguages()).toMatchObject([{ kind: "start", language: "en" }]);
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

  describe("ブランチの一覧を分けた形（#3574）", () => {
    const facts = { ndf: true, branches: ["main", "feature/login"], github_login: "acme-user" };
    const branchesRow = (at: ReturnType<typeof setup>, session_id: string) => at.table.row("local", { pk: `MACHINE#${MCH}`, sk: `BRANCHES#${session_id}` });
    // 前の形のセッションと、分けた形のセッション
    const both = async () => {
      const at = setup();
      const sessions = [await at.created(), await at.created()] as const;
      for (const session of sessions) await at.report(session, { kind: "running", repository: facts });
      splitBranches(at.table, MCH, sessions[1]);
      const queried: unknown[] = [];
      const { query } = at.db;
      Object.assign(at.db, { query: (...args: Parameters<typeof query>) => (queried.push(args[1].sort?.op === "begins_with" ? args[1].sort.value : null), query(...args)) });
      const factsOf = async (item: object) => {
        queried.length = 0;
        const { items } = await at.read(human(OWNER), "session_containers.list", item);
        const rows = items as { session_id: string; repository_facts: unknown }[];
        return { facts: sessions.map((id) => rows.find((row) => row.session_id === id)?.repository_facts), isApartRead: queried.includes("BRANCHES#"), isContainersRead: queried.includes("CONTAINER#") };
      };
      return { at, sessions, factsOf };
    };

    it("頼むと、どちらの形のセッションでも同じ一覧を返す", async () => {
      const { factsOf } = await both();
      expect(await factsOf({ branches: true })).toEqual({ facts: [facts, facts], isApartRead: true, isContainersRead: true });
    });

    it("頼まなければ、前の形の応答は変わらず、分けた行を読まない", async () => {
      const { factsOf } = await both();
      expect(await factsOf({})).toEqual({ facts: [facts, { ...facts, branches: [] }], isApartRead: false, isContainersRead: true });
    });

    it("分けたセッションの再開で届いた一覧は、分けた行へ書き、コンテナの行へ戻さない", async () => {
      const { at, sessions, factsOf } = await both();
      const [whole, apart] = sessions;
      const next = { ...facts, branches: ["main", "feature/search"] };
      for (const session of sessions) {
        await at.change("stop", session);
        await at.report(session, { kind: "stopped" });
        await at.change("resume", session);
        await at.report(session, { kind: "running", repository: next });
      }
      expect((await factsOf({ branches: true })).facts).toEqual([next, next]);
      expect(at.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${apart}` })?.["repository_facts"]).toEqual({ ndf: true, github_login: "acme-user" });
      expect(branchesRow(at, whole)).toBeUndefined();
    });

    it("セッションを削除すると、分けた行も消える", async () => {
      const { at, sessions } = await both();
      expect(branchesRow(at, sessions[1])).toBeDefined();
      await at.change("delete", sessions[1], { confirmed: UNSAVED });
      await at.report(sessions[1], { kind: "deleted" });
      expect(branchesRow(at, sessions[1])).toBeUndefined();
    });
  });

  it("プロジェクトのイメージを用意できず共通のイメージで始めた理由を一覧に返し、次に用意できて始めたら消す（#1576）", async () => {
    const at = setup();
    const session = await at.created();
    const problem = { code: "build_failed", text: "E: Unable to locate package postgresql-client" };
    await at.report(session, { kind: "running", project_image: problem });
    expect(await at.list()).toMatchObject([{ state: "running", project_image: problem }]);
    await at.change("stop", session);
    await at.report(session, { kind: "stopped" });
    // 止めている間は、最後に始めたときの理由を残す
    expect(await at.list()).toMatchObject([{ state: "stopped", project_image: problem }]);
    await at.change("resume", session);
    await at.report(session, { kind: "running" });
    expect((await at.list())[0]).not.toHaveProperty("project_image");
  });

  it("サイドカーを起こせず Docker の無いまま始めた理由を一覧に返し、次に起こせて始めたら消す（#2837）", async () => {
    const at = setup();
    const session = await at.created();
    await at.report(session, { kind: "running", docker_problem: "newuidmap: Operation not permitted" });
    expect(await at.list()).toMatchObject([{ state: "running", docker_problem: "newuidmap: Operation not permitted" }]);
    await at.change("stop", session);
    await at.report(session, { kind: "stopped" });
    await at.change("resume", session);
    await at.report(session, { kind: "running" });
    expect((await at.list())[0]).not.toHaveProperty("docker_problem");
  });

  it("止めて、再開する。同じ指示の 2 回目は何も書かない", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.change("stop", session)).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect(await at.change("stop", session)).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect(await at.instructions()).toMatchObject([{ kind: "stop", generation: 2 }]);
    await at.report(session, { kind: "stopped" });
    expect((await at.list())[0]).not.toHaveProperty("resumed_at");
    const resumed_at = new Date(at.now.ms).toISOString();
    expect(await at.change("resume", session)).toMatchObject({ ok: true, item: { state: "resuming" } });
    // フロントが、再開より前に届いたキューを見分ける（#932）
    expect(await at.list()).toMatchObject([{ state: "resuming", resumed_at }]);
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

  it("停止したときに残っていた未保存の変更を一覧で返し、再開すると消す（#991）", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("stop", session);
    await at.report(session, { kind: "stopped", unsaved: UNSAVED });
    expect(await at.list()).toMatchObject([{ state: "stopped", unsaved: UNSAVED }]);
    await at.change("resume", session);
    expect(await at.list()).toMatchObject([{ state: "resuming", unsaved: null }]);
  });

  it("止める前の支度で済まなかったもの（push できなかったブランチ・区切れなかった実行）を一覧で返し、次の指示で消す（#1494）", async () => {
    const at = setup();
    const session = await at.running();
    const left = { unpushed: [{ repository: "web", branch: "feature/login", reason: "rejected" as const }], runs: [12] };
    await at.change("stop", session);
    await at.report(session, { kind: "stopped", left });
    expect(await at.list()).toMatchObject([{ state: "stopped", stop_left: left }]);
    await at.change("resume", session);
    expect((await at.list())[0]).not.toHaveProperty("stop_left");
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

  it("現状固定（#1413）: 指示を残してから 10 秒未満は読むたびに知らせ、10 秒ちょうどからは知らせない", async () => {
    const connections = fakeConnections();
    const at = setup({ connections });
    at.table.seed("local", writeRow(connectionCodec, { schema_version: 1, version: 1, incarnation: INC, user_id: OWNER, machine_id: MCH, connection_id: "conn-1", connected_at: new Date(T0).toISOString(), expire_at: 1_900_000_000 }));
    await at.created();
    at.now.ms += 9_999;
    await at.list();
    expect(connections.posted).toHaveLength(1);
    at.now.ms += 1;
    await at.list();
    expect(connections.posted).toHaveLength(1);
  });
});

describe("再起動（#1494）", () => {
  // nd ランタイムの知らせ。エンドポイントと同じく持ち主を添える（再開の照らしに使う）
  const reportAs = async (at: ReturnType<typeof setup>, session_id: string, over: object, log?: Logger) => {
    const generation = (await at.instructions()).find((i) => i.session_id === session_id)?.generation ?? 1;
    const notice = { userId: OWNER, clock: at.clock, audit: (targetIds: Readonly<Record<string, unknown>>) => machineAuditItem(at, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "local_inputs.create", status: 200, reasons: [], outcome: "ok", targetIds }) };
    return sessionReportsCreate(at.db, MCH, [{ session_id, generation, ...over } as SessionReport], at.now.ms, undefined, notice, log);
  };
  const restart = (at: ReturnType<typeof setup>, session_id: string, principal = human(OWNER)) => at.call(principal, "session_containers.restart", { machine_id: MCH, session_id }, false);

  it.each([["人が押した", human(OWNER), false], ["AI が頼んだ", mission(OWNER) as never, true]] as const)("%s再起動の再開がストレージの空くのを待つとき、空いたら続けるかは頼んだ側で決まる（#4254）", async (_name, principal, isStarted) => {
    const at = setup();
    const session = await at.running();
    expect(await restart(at, session, principal)).toMatchObject({ ok: true });
    await reportAs(at, session, { kind: "stopped" });
    await reportAs(at, session, { kind: "failed", step: "image", problem: { code: "storage_low", text: "", waiting: true } });
    expect(await at.list()).toMatchObject([{ problem: { waiting: { resumes: isStarted } } }]);
    expect(await freedResumes({}, { db: at.db, clock: at.clock }, OWNED)).toBe(isStarted);
  });

  it("再起動の止める指示にだけ、印を知る nd ランタイムへ restart を付ける（#2948）", async () => {
    const at = setup();
    const session = await at.running();
    const handed = async (withRestarts?: boolean) =>
      (await sessionInstructions(at.db, at.machineRow(), { withTeams: false, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, ...(withRestarts === undefined ? {} : { withRestarts }), nowMs: at.now.ms })).instructions;
    await restart(at, session);
    expect(await handed(true)).toMatchObject([{ kind: "stop", restart: true }]);
    expect((await handed())[0]).not.toHaveProperty("restart");
    // 再起動を取りやめて止めるだけにしたら、付けない
    await at.change("stop", session);
    expect((await handed(true))[0]).not.toHaveProperty("restart");
  });

  it("1 回の操作で止めて、止まった知らせを受けたら API が再開を指示する。フロントを読まなくても進み、同じ指示の 2 回目は何も書かない", async () => {
    const at = setup();
    const session = await at.running();
    expect(await restart(at, session)).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect(await restart(at, session)).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect(await at.list()).toMatchObject([{ state: "stopping", restarting: true }]);
    // nd ランタイムが起き直しても、終わっていない指示は同じ形でもう一度渡る
    expect(await at.instructions()).toMatchObject([{ kind: "stop", generation: 2 }]);
    expect(await at.instructions()).toMatchObject([{ kind: "stop", generation: 2 }]);
    expect(await reportAs(at, session, { kind: "stopped" })).toEqual(["recorded"]);
    expect(await at.instructions()).toMatchObject([{ kind: "start", generation: 3 }]);
    const [row] = await at.list();
    expect(row).toMatchObject({ state: "resuming", step: "image", problem: null, resumed_at: new Date(at.now.ms).toISOString() });
    expect(row).not.toHaveProperty("restarting");
    await reportAs(at, session, { kind: "running" });
    expect(await at.list()).toMatchObject([{ state: "running" }]);
  });

  it("止める支度の段階の知らせが続いても再起動の途中のままで、止まった知らせを受けたら再開を指示する（#2097）", async () => {
    const at = setup();
    const session = await at.running();
    await restart(at, session);
    for (const step of ["settle", "handoff", "push", "stop"]) {
      expect(await reportAs(at, session, { kind: "step", step })).toEqual(["recorded"]);
      expect(await at.list()).toMatchObject([{ state: "stopping", step, restarting: true }]);
    }
    await reportAs(at, session, { kind: "stopped" });
    expect(await at.instructions()).toMatchObject([{ kind: "start", generation: 3 }]);
    expect(await at.list()).toMatchObject([{ state: "resuming", step: "image", problem: null }]);
    expect((await at.list())[0]).not.toHaveProperty("restarting");
  });

  it("支度の段階の知らせの後に停止を押しても、再起動を取りやめた理由を残す（#2097）", async () => {
    const at = setup();
    const session = await at.running();
    await restart(at, session);
    await reportAs(at, session, { kind: "step", step: "settle" });
    await at.change("stop", session);
    await reportAs(at, session, { kind: "stopped" });
    expect(await at.list()).toMatchObject([{ state: "stopped", problem: { code: "restart_cancelled" } }]);
    expect(await at.instructions()).toEqual([]);
  });

  it("再起動で止めたときの支度の残りは、再開した後も一覧に残す（#1494）", async () => {
    const at = setup();
    const session = await at.running();
    const left = { unpushed: [{ repository: "web", branch: "main", reason: "protected" as const }], runs: [] };
    await restart(at, session);
    await reportAs(at, session, { kind: "stopped", left });
    await reportAs(at, session, { kind: "running" });
    expect(await at.list()).toMatchObject([{ state: "running", stop_left: left }]);
  });

  it("再起動の途中で停止か削除を押すと、止まった後に再開しない", async () => {
    const at = setup();
    const stopped = await at.running();
    await restart(at, stopped);
    expect(await at.change("stop", stopped)).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect(await at.list()).toMatchObject([{ state: "stopping" }]);
    expect((await at.list())[0]).not.toHaveProperty("restarting");
    await reportAs(at, stopped, { kind: "stopped" });
    expect(await at.list()).toMatchObject([{ state: "stopped", problem: { code: "restart_cancelled" } }]);
    expect(await at.instructions()).toEqual([]);
    // 「再開」で起動し、取りやめた理由は消える
    await at.change("resume", stopped);
    expect(await at.list()).toMatchObject([{ state: "resuming", problem: null }]);
    await reportAs(at, stopped, { kind: "running" });
    // 再起動でない停止には、理由を残さない
    await at.change("stop", stopped);
    await reportAs(at, stopped, { kind: "stopped" });
    expect(await at.list()).toMatchObject([{ state: "stopped", problem: null }]);

    const deleted = await at.running();
    await restart(at, deleted);
    expect(await at.change("delete", deleted)).toMatchObject({ ok: true, item: { state: "deleting" } });
    expect(at.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${deleted}` })).not.toHaveProperty("restart_at");
  });

  it("再起動を取りやめた後に強制停止へ切り替えても、取りやめた理由を残す（#1908）", async () => {
    const at = setup();
    const session = await at.running();
    await restart(at, session);
    await at.change("stop", session);
    await at.change("stop", session, { force: true });
    await reportAs(at, session, { kind: "stopped" });
    expect(await at.list()).toMatchObject([{ state: "stopped", problem: { code: "restart_cancelled" } }]);
  });

  type At = ReturnType<typeof setup>;
  it.each([
    ["取りやめ", async (at: At, id: string) => void (await at.change("stop", id)), { kind: "stopped" }, { reason: "restart_cancelled" }],
    ["止める指示の失敗", async () => undefined, { kind: "failed", step: "stop", problem: { code: "stop_failed", text: "docker stop" } }, { reason: "stop_failed" }],
    ["再開の断り", async (at: At) => void (await at.use(TEAM, "off_keep")), { kind: "stopped" }, { reason: "resume_refused", detail: "team_not_enabled" }],
  ])("再起動が再開まで進まずに終わったら、理由をログに残す: %s（#1908）", async (_name, meanwhile, ending, expected) => {
    const lines: string[] = [];
    const at = setup();
    const session = await at.running();
    await restart(at, session);
    await meanwhile(at, session);
    await reportAs(at, session, ending, createLogger({ request_id: "req-1", fn: "api", endpoint: "machine" }, (line) => lines.push(line)));
    const { machine_id, session_id, level, force, reason, detail } = JSON.parse(lines[0] ?? "{}");
    expect({ count: lines.length, machine_id, session_id, level, force, reason, detail }).toEqual({ count: 1, machine_id: MCH, session_id: session, level: "warn", force: false, detail: undefined, ...expected });
    // コマンドの出力は載せない
    expect(lines.join()).not.toContain("docker stop");
  });

  it("再開まで進んだ再起動と、再起動でない停止では、ログに残さない（#1908）", async () => {
    const lines: string[] = [];
    const log = createLogger({ request_id: "req-1", fn: "api", endpoint: "machine" }, (line) => lines.push(line));
    const at = setup();
    const session = await at.running();
    await restart(at, session);
    await reportAs(at, session, { kind: "step", step: "settle" }, log);
    await reportAs(at, session, { kind: "stopped" }, log);
    await reportAs(at, session, { kind: "running" }, log);
    await at.change("stop", session);
    await reportAs(at, session, { kind: "stopped" }, log);
    expect(lines).toEqual([]);
  });

  it("止める段で失敗したら、再開せずに失敗の段階と理由を残す", async () => {
    const at = setup();
    const session = await at.running();
    await restart(at, session);
    await reportAs(at, session, { kind: "failed", step: "stop", problem: { code: "stop_failed", text: "docker stop" } });
    expect(await at.list()).toMatchObject([{ state: "failed", step: "stop", problem: { code: "stop_failed" } }]);
    expect((await at.list())[0]).not.toHaveProperty("restarting");
    expect(await at.instructions()).toEqual([]);
  });

  it("止めた後に再開を断られたら、停止中のまま理由を残す。「再開」で続けられる", async () => {
    const at = setup();
    const session = await at.running();
    await restart(at, session);
    // 止めている間に、このマシンでチームを使わなくした
    await at.use(TEAM, "off_keep");
    await reportAs(at, session, { kind: "stopped" });
    expect(await at.list()).toMatchObject([{ state: "stopped", problem: { code: "resume_refused", text: "team_not_enabled" } }]);
    expect(await at.instructions()).toEqual([]);
    await at.use(TEAM, "on");
    expect(await at.change("resume", session)).toMatchObject({ ok: true, item: { state: "resuming" } });
    expect(await at.list()).toMatchObject([{ state: "resuming", problem: null }]);
  });

  it("止める前に分かる断りは、止めずに断る。動いていないセッションは受けない", async () => {
    const at = setup();
    const session = await at.running();
    await at.use(TEAM, "off_keep");
    expect(await restart(at, session)).toEqual(refusal(409, "team_not_enabled"));
    expect(await at.list()).toMatchObject([{ state: "running" }]);
    await at.use(TEAM, "on");
    await at.change("stop", session);
    await reportAs(at, session, { kind: "stopped" });
    expect(await restart(at, session)).toEqual(refusal(409, "state_mismatch"));
  });

  it("持ち主のほか、委任（AI のエージェント）とほかの人からの再起動は断る", async () => {
    const at = setup();
    const session = await at.running();
    expect(await restart(at, session, delegation(OWNER) as never)).toMatchObject({ status: 403 });
    expect(await restart(at, session, human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.list()).toMatchObject([{ state: "running" }]);
  });
});

describe("満杯で Docker が止まる前に動いていたセッションの再開（#1762）", () => {
  type At = ReturnType<typeof setup>;
  // マシンの API の関数の権限の中で頼む
  const ask = (at: At, ...ids: string[]) => sessionsResume({}, { db: grantedDb(at.db), clock: at.clock }, OWNED, ids);
  /** 指示の無いまま、コンテナが止まったと知らされる */
  const fall = (at: At, session: string) => containersHeartbeat(at.db, OWNED, [{ session_id: session as Id<"ses">, state: "stopped" }], at.now.ms);
  const fallen = async (at: At): Promise<string> => {
    const session = await at.running();
    await fall(at, session);
    return session;
  };

  it("頼まれたセッションに始める指示を出す。2 回目の頼みは、済んだと返すだけで指示を増やさない", async () => {
    const at = setup();
    const session = await fallen(at);
    expect(await ask(at, session)).toEqual({ settled: [session], started: true });
    expect(await at.instructions()).toMatchObject([{ session_id: session, kind: "start", generation: 2 }]);
    expect(await at.list()).toMatchObject([{ state: "resuming", problem: null }]);
    expect(await ask(at, session)).toEqual({ settled: [session], started: false });
    expect(await at.instructions()).toMatchObject([{ kind: "start", generation: 2 }]);
  });

  it("休ませる指示と並んだら、済んだと返さず、断った理由も残さない（戻すときに再開する。#1769）", async () => {
    const at = setup();
    const session = await fallen(at);
    at.machine(MCH, OWNER, { containers: "ready", stop_wanted: { order: { kind: "rest", order_id: uuid(7), force: false }, at: "2026-12-21T03:30:00.000Z" } });
    expect(await ask(at, session)).toEqual({ settled: [], started: false });
    expect(await at.list()).toMatchObject([{ state: "stopped", problem: null }]);
  });

  it("人が止めたセッションは再開しない。止まった後に人が再開して止め直したものも同じ", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("stop", session);
    expect(await ask(at, session)).toEqual({ settled: [session], started: false });
    await at.report(session, { kind: "stopped" });
    expect(await ask(at, session)).toEqual({ settled: [session], started: false });
    await at.change("resume", session);
    await at.report(session, { kind: "running" });
    await fall(at, session);
    await at.change("resume", session);
    await at.change("stop", session);
    await at.report(session, { kind: "stopped" });
    expect(await ask(at, session)).toEqual({ settled: [session], started: false });
    expect(await at.list()).toMatchObject([{ state: "stopped" }]);
  });

  it("止まったコンテナがまた動いていると知らされたら、止まった印を消し、再開の指示を出さない", async () => {
    const at = setup();
    const session = await fallen(at);
    await containersHeartbeat(at.db, OWNED, [{ session_id: session as Id<"ses">, state: "running" }], at.now.ms);
    expect(at.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${session}` })).not.toHaveProperty("fell_at");
    await ask(at, session);
    expect(await at.instructions()).toEqual([]);
  });

  it("再開の照らしで断ったら、停止中のまま理由を残し、頼みは済んだと返す。人は「再開」で続けられる", async () => {
    const at = setup();
    const session = await fallen(at);
    await at.use(TEAM, "off_keep");
    expect(await ask(at, session)).toEqual({ settled: [session], started: false });
    expect(await at.list()).toMatchObject([{ state: "stopped", problem: { code: "resume_refused", text: "team_not_enabled" } }]);
    expect(await at.instructions()).toEqual([]);
    await at.use(TEAM, "on");
    // 断った後は、頼まれても自動では再開しない
    expect(await ask(at, session)).toEqual({ settled: [session], started: false });
    expect(await at.change("resume", session)).toMatchObject({ ok: true, item: { state: "resuming" } });
  });

  it("止まったことをまだ行に合わせていない間と、コンテナを使えない間は、済んだと返さず次に頼み直させる", async () => {
    const at = setup();
    const session = await at.running();
    expect(await ask(at, session)).toEqual({ settled: [], started: false });
    await fall(at, session);
    at.machine(MCH, OWNER, { containers: "storage_reserving" });
    expect(await ask(at, session)).toEqual({ settled: [], started: false });
    expect(await at.list()).toMatchObject([{ state: "stopped", problem: null }]);
    at.machine(MCH, OWNER, { containers: "ready" });
    expect(await ask(at, session)).toEqual({ settled: [session], started: true });
  });

  it("HTTP の経路で、同じハートビートで止まったことを合わせてから再開し、指示があることと済んだものを返す", async () => {
    const at = setup();
    const session = await at.running();
    const e = await newEnv();
    for (const table of ["teams", "projects"] as const) for (const row of at.table.rows(table)) e.table.seed(table, row);
    const key = { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${session}` };
    e.table.seed("local", at.table.row("local", key) as never);
    const body = bodyOf(await send(e, { body: heartbeatBody({ containers: { state: "ready", sessions: [{ session_id: session, state: "stopped" }] }, resume_sessions: [session] }, e.key) }));
    expect(body).toMatchObject({ has_session_instructions: true, resumes_settled: [session] });
    expect(e.table.row("local", key)).toMatchObject({ state: "resuming", instruction: "start", generation: 2 });
  });
});

describe("ストレージの空くのを待つ開始と再開（#4254）", () => {
  type At = ReturnType<typeof setup>;
  const AGENT = mission(OWNER);
  const CAPACITY = { now: 447.7, limit: 435, unit: "GB", reduce: "remove" };
  const held = (at: At, session: string, over: object = { waiting: true }) => at.report(session, { kind: "failed", step: "image", problem: { code: "storage_low", text: "", ...over } });
  /** 空いたと分かったハートビート */
  const freed = (at: At) => freedResumes({}, { db: grantedDb(at.db), clock: at.clock }, OWNED);
  const made = async (at: At, principal?: ReturnType<typeof human>): Promise<string> => (await at.create({}, principal)).item["session_id"] as string;
  const resumed = async (at: At, principal?: ReturnType<typeof human>): Promise<string> => {
    const session = await at.running();
    await at.change("stop", session);
    await at.report(session, { kind: "stopped" });
    await at.change("resume", session, {}, principal);
    return session;
  };

  it.each([["開始", made], ["再開", resumed]])("人が押した%sは、空いても始めず、もう一度押すと通る", async (_name, ask) => {
    const at = setup();
    const session = await ask(at);
    await held(at, session);
    expect(await at.list()).toMatchObject([{ problem: { code: "storage_low", waiting: { resumes: false } } }]);
    expect(await freed(at)).toBe(false);
    expect(await at.instructions()).toEqual([]);
    expect(await at.change("resume", session)).toMatchObject({ ok: true });
    expect(await at.instructions()).toMatchObject([{ session_id: session, kind: "start" }]);
    expect(await at.list()).toMatchObject([{ state: "resuming", problem: null }]);
  });

  it.each([["開始", made], ["再開", resumed]])("AI が頼んだ%sは、頼み直さなくても、空いたら始める", async (_name, ask) => {
    const at = setup();
    const session = await ask(at, AGENT as never);
    await held(at, session);
    expect(await at.list()).toMatchObject([{ problem: { waiting: { resumes: true } } }]);
    expect(await freed(at)).toBe(true);
    expect(await at.instructions()).toMatchObject([{ session_id: session, kind: "start" }]);
    // 始めた後は、もう一度頼まない。また上限に達したら、また待つ
    expect(await freed(at)).toBe(false);
    await held(at, session);
    expect(await freed(at)).toBe(true);
  });

  it("仕組みが頼んだ再開（休ませた PC を戻した後）も、空いたら始める", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("stop", session);
    await at.report(session, { kind: "stopped" });
    expect(await restedResumes(at.db, at.machineRow(), { sessions: [session as Id<"ses">] }, at.now.ms)).toBe(true);
    await held(at, session);
    expect(await freed(at)).toBe(true);
  });

  it("AI の頼みが待っている間に人が再開を押しても、その頼みは残る。停止を押すと取りやめる", async () => {
    const at = setup();
    const session = await made(at, AGENT as never);
    await held(at, session);
    await at.change("resume", session);
    await held(at, session);
    expect(await at.list()).toMatchObject([{ problem: { waiting: { resumes: true } } }]);
    await at.change("stop", session);
    await at.report(session, { kind: "stopped" });
    expect(await freed(at)).toBe(false);
    expect(await at.list()).toMatchObject([{ state: "stopped", problem: null }]);
  });

  it("待っても通らない上限なら、今の値・上限・減らし方を残し、空いても始めない。前の版の知らせは理由だけを残す", async () => {
    for (const over of [{ capacity: CAPACITY }, {}]) {
      const at = setup();
      await held(at, await made(at, AGENT as never), over);
      expect((await at.list())[0]).toMatchObject({ state: "failed", problem: { code: "storage_low", text: "" } });
      expect((await at.list())[0]!["problem"]).toEqual({ code: "storage_low", text: "", ...over });
      expect(await freed(at)).toBe(false);
    }
  });

  it("続けるときの照らしで断ったら、理由を残して待つのをやめる。コンテナを使えない間は待ち続ける", async () => {
    const at = setup();
    const session = await made(at, AGENT as never);
    await held(at, session);
    at.machine(MCH, OWNER, { containers: "storage_reserving" });
    expect(await freed(at)).toBe(false);
    expect(await at.list()).toMatchObject([{ problem: { waiting: { resumes: true } } }]);
    at.machine(MCH, OWNER, { containers: "ready" });
    await at.use(TEAM, "off_keep");
    expect(await freed(at)).toBe(false);
    expect(await at.list()).toMatchObject([{ problem: { code: "resume_refused", text: "team_not_enabled" } }]);
  });

  it.each([
    ["停止の段階", "stop", "ready", false],
    ["予備タンクの確保の途中", "normal", "storage_reserving", false],
    ["空いた", "throttle", "ready", true],
  ] as const)("HTTP の経路で、%sのハートビートを受けたときに続けるかを決める", async (_name, stage, state, isStarted) => {
    const at = setup();
    await held(at, await made(at, AGENT as never));
    const e = await newEnv();
    for (const table of ["teams", "projects"] as const) for (const row of at.table.rows(table)) e.table.seed(table, row);
    const [row] = at.table.rows("local").filter(({ sk }) => String(sk).startsWith("CONTAINER#"));
    e.table.seed("local", row as never);
    const storage = { stage, reasons: [], kind: "other", free_bytes: 1, total_bytes: 2, forecast_seconds: null, top: [], measured_at: "2026-12-21T03:30:00.000Z" };
    const body = bodyOf(await send(e, { body: heartbeatBody({ containers: { state, sessions: [] }, storage }, e.key) }));
    expect(body["has_session_instructions"] === true).toBe(isStarted);
    expect(e.table.row("local", { pk: row!["pk"], sk: row!["sk"] } as never)).toMatchObject({ instruction: isStarted ? "start" : null });
  });
});

describe("強制再起動・強制停止・強制削除（#1494）", () => {
  const forces = (at: ReturnType<typeof setup>, withForces = true) => sessionInstructions(at.db, at.machineRow(), { withTeams: false, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, withForces, nowMs: at.now.ms });

  it("強制停止は stop に印を付けて渡し、受けられない前の版には付けない。強制でない指示を出すと印を消す", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.change("stop", session, { force: true })).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect((await forces(at)).instructions).toMatchObject([{ kind: "stop", force: true }]);
    expect((await forces(at, false)).instructions[0]).not.toHaveProperty("force");
    await at.report(session, { kind: "stopped" });
    expect(await at.change("resume", session)).toMatchObject({ ok: true });
    expect((await forces(at)).instructions[0]).not.toHaveProperty("force");
    expect(at.table.row("local", { pk: `MACHINE#${MCH}`, sk: `CONTAINER#${session}` })).not.toHaveProperty("force");
  });

  it("強制再起動は強制で止め、止まった知らせの後は同じ会話のまま再開を指示する", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.call(human(OWNER), "session_containers.restart", { machine_id: MCH, session_id: session, force: true }, false)).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect((await forces(at)).instructions).toMatchObject([{ kind: "stop", force: true }]);
    const notice = { userId: OWNER, clock: at.clock, audit: (targetIds: Readonly<Record<string, unknown>>) => machineAuditItem(at, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "local_inputs.create", status: 200, reasons: [], outcome: "ok", targetIds }) };
    await sessionReportsCreate(at.db, MCH, [{ session_id: session, generation: 2, kind: "stopped" } as SessionReport], at.now.ms, undefined, notice);
    const [start] = (await forces(at)).instructions;
    expect(start).toMatchObject({ kind: "start", generation: 3 });
    expect(start).not.toHaveProperty("force");
  });

  it("強制削除も、失われるものの確かめを通らなければ消さない。確かめた数を添えて強制で送り直すと消す", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.change("delete", session, { force: true })).toMatchObject({ ok: true, item: { state: "deleting" } });
    expect((await forces(at)).instructions).toMatchObject([{ kind: "delete", force: true, confirmed: null }]);
    await at.report(session, { kind: "unsaved", state: "running", unsaved: UNSAVED });
    expect(await at.list()).toMatchObject([{ state: "running", unsaved: UNSAVED }]);
    expect(await at.change("delete", session, { force: true, confirmed: UNSAVED })).toMatchObject({ ok: true, item: { state: "deleting" } });
    expect((await forces(at)).instructions).toMatchObject([{ kind: "delete", force: true, confirmed: UNSAVED }]);
    // 同じ確かめの 2 回目は何も書かず、強制でない削除に替えると新しい指示にする
    const generation = (await forces(at)).instructions[0]?.generation;
    await at.change("delete", session, { force: true, confirmed: UNSAVED });
    expect((await forces(at)).instructions[0]?.generation).toBe(generation);
    await at.change("delete", session, { confirmed: UNSAVED });
    expect((await forces(at)).instructions[0]).not.toHaveProperty("force");
    await at.report(session, { kind: "deleted" });
    expect(await at.list()).toEqual([]);
  });

  it("委任（AI のエージェント）からの強制停止は断る", async () => {
    const at = setup();
    const session = await at.running();
    expect(await at.change("stop", session, { force: true }, delegation(OWNER) as never)).toMatchObject({ status: 403 });
    expect(await at.list()).toMatchObject([{ state: "running" }]);
  });
});

describe("支度の進みと切り替え（#1494）", () => {
  const forces = async (at: ReturnType<typeof setup>) => (await sessionInstructions(at.db, at.machineRow(), { withTeams: false, withSecrets: true, withConsultations: true, withRuns: true, withClis: false, withForces: true, nowMs: at.now.ms })).instructions;
  const restart = (at: ReturnType<typeof setup>, session_id: string, item: object = {}) => at.call(human(OWNER), "session_containers.restart", { machine_id: MCH, session_id, ...item }, false);

  it("止める支度の段階を一覧に出す。強制でなければ一覧に強制の印は無い", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("stop", session);
    await at.report(session, { kind: "step", step: "settle" });
    expect(await at.list()).toMatchObject([{ state: "stopping", step: "settle" }]);
    expect((await at.list())[0]).not.toHaveProperty("force");
    await at.report(session, { kind: "step", step: "push" });
    expect(await at.list()).toMatchObject([{ state: "stopping", step: "push" }]);
  });

  it("支度の途中に強制停止を押すと、新しい世代の強制の停止に切り替える。2 回目は何も書かない", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("stop", session);
    expect(await forces(at)).toMatchObject([{ kind: "stop", generation: 2 }]);
    expect((await forces(at))[0]).not.toHaveProperty("force");
    expect(await at.change("stop", session, { force: true })).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect(await forces(at)).toMatchObject([{ kind: "stop", generation: 3, force: true }]);
    expect(await at.list()).toMatchObject([{ state: "stopping", force: true }]);
    await at.change("stop", session, { force: true });
    expect(await forces(at)).toMatchObject([{ generation: 3 }]);
    // 前の世代（支度をしていた停止）の知らせは受けない
    expect(await sessionReportsCreate(at.db, MCH, [{ session_id: session, generation: 2, kind: "stopped" } as SessionReport], at.now.ms)).toEqual(["closed"]);
    expect(await at.report(session, { kind: "stopped" })).toEqual(["recorded"]);
    expect(await at.list()).toMatchObject([{ state: "stopped" }]);
    expect((await at.list())[0]).not.toHaveProperty("force");
  });

  it("再起動の支度の途中に強制再起動を押すと、再開の印を残したまま強制に切り替える", async () => {
    const at = setup();
    const session = await at.running();
    await restart(at, session);
    expect(await restart(at, session, { force: true })).toMatchObject({ ok: true, item: { state: "stopping" } });
    expect(await forces(at)).toMatchObject([{ kind: "stop", generation: 3, force: true }]);
    expect(await at.list()).toMatchObject([{ state: "stopping", restarting: true, force: true }]);
  });

  it("削除の支度の途中に強制削除を押すと、確かめを受けた数のまま強制に切り替える", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("delete", session, { confirmed: UNSAVED });
    expect(await at.change("delete", session, { force: true })).toMatchObject({ ok: true, item: { state: "deleting" } });
    expect(await forces(at)).toMatchObject([{ kind: "delete", generation: 3, force: true, confirmed: UNSAVED }]);
  });

  it("支度の途中に「再開」を押すと取りやめ、今渡している組のまま始める指示に替える。再起動の途中でも、止めた後に再開を重ねない", async () => {
    const at = setup();
    const session = await at.running();
    await restart(at, session);
    expect(await at.change("resume", session)).toMatchObject({ ok: true, item: { state: "resuming" } });
    expect(await forces(at)).toMatchObject([{ kind: "start", generation: 3 }]);
    expect((await at.list())[0]).not.toHaveProperty("restarting");
    expect(await at.report(session, { kind: "running" })).toEqual(["recorded"]);
    expect(await at.list()).toMatchObject([{ state: "running" }]);
  });

  it("取りやめも、再開と同じ照らしを通す。使えなくなったチームのセッションは止めたままにする", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("stop", session);
    await at.use(TEAM, "off_keep");
    expect(await at.change("resume", session)).toEqual(refusal(409, "team_not_enabled"));
    expect(await at.list()).toMatchObject([{ state: "stopping" }]);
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
    expect(await at.list()).toEqual([]);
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

describe("短いセッション ID と名前の変更（#989）", () => {
  const rename = (at: ReturnType<typeof setup>, session_id: string, name: string | null, principal = human(OWNER)) => at.call(principal, "session_containers.rename", { machine_id: MCH, session_id, name }, false);
  const shortIds = async (at: ReturnType<typeof setup>) => Object.fromEntries((await at.list()).map((row) => [row["session_id"], row["short_id"]]));

  it("始めたときに持ち主ごとの連番を 1 つ付け、停止・再開・名前の変更では変えない", async () => {
    const at = setup();
    const first = await at.running();
    const second = await at.created();
    expect(await shortIds(at)).toEqual({ [first]: 1, [second]: 2 });
    await at.change("stop", first);
    await at.report(first, { kind: "stopped" });
    await rename(at, first, "ログインの改善");
    await at.change("resume", first);
    await at.report(first, { kind: "running" });
    expect(await shortIds(at)).toEqual({ [first]: 1, [second]: 2 });
  });

  it("削除したセッションの番号を、次のセッションに使い回さない", async () => {
    const at = setup();
    const gone = await at.running();
    await at.change("delete", gone);
    await at.report(gone, { kind: "deleted" });
    expect(await at.list()).toEqual([]);
    const next = await at.created();
    expect(await shortIds(at)).toEqual({ [next]: 2 });
  });

  it("番号の無い前からのセッションには、ハートビートで作った順に付け、その後に始めたものと重ねない", async () => {
    const at = setup();
    const older = `ses_${uuid(0x91)}` as Id<"ses">;
    const newer = `ses_${uuid(0x92)}` as Id<"ses">;
    at.session({ session_id: newer, created_at: "2026-01-02T00:00:00.000Z" });
    at.session({ session_id: older, created_at: "2026-01-01T00:00:00.000Z" });
    expect(await shortIds(at)).toEqual({ [older]: null, [newer]: null });
    await containersHeartbeat(at.db, OWNED, undefined, T0);
    expect(await shortIds(at)).toEqual({ [older]: 1, [newer]: 2 });
    await containersHeartbeat(at.db, OWNED, undefined, T0);
    const started = await at.created();
    expect(await shortIds(at)).toEqual({ [older]: 1, [newer]: 2, [started]: 3 });
  });

  it("名前を変えると一覧に出る。名前は外せず（null は形の誤り）、同じ名前の 2 回目は何も書かない（#1328）", async () => {
    const at = setup();
    const session = (await at.create({ name: "最初の名前" })).item["session_id"] as string;
    expect(await rename(at, session, "ログインの改善")).toMatchObject({ ok: true, item: { session_id: session, state: "preparing" } });
    expect(await at.list()).toMatchObject([{ name: "ログインの改善" }]);
    const version = (await at.list())[0]?.["updated_at"];
    expect(await rename(at, session, "ログインの改善")).toMatchObject({ ok: true });
    expect((await at.list())[0]?.["updated_at"]).toBe(version);
    expect(await rename(at, session, null)).toMatchObject({ ok: false, status: 400 });
    expect(await at.list()).toMatchObject([{ name: "ログインの改善" }]);
    // マシンへの指示は増やさない
    expect(await at.instructions()).toMatchObject([{ kind: "start", generation: 1 }]);
  });

  it("止めたセッションと、マシンがつながっていないセッションも変えられる。削除の途中は断る", async () => {
    const at = setup();
    const session = await at.running();
    await at.change("stop", session);
    await at.report(session, { kind: "stopped" });
    at.now.ms += 11 * 60_000;
    expect(await rename(at, session, "止めたもの")).toMatchObject({ ok: true, item: { state: "stopped" } });
    expect(await at.list()).toMatchObject([{ name: "止めたもの", state: "stopped" }]);
    await at.change("delete", session);
    expect(await rename(at, session, "消すもの")).toEqual(refusal(409, "state_mismatch"));
  });

  it("持ち主本人だけができる。ほかの人には無いときと同じに返し、委任は断る", async () => {
    const at = setup();
    const session = await at.created();
    expect(await rename(at, session, "ほかの人", human(MEMBER))).toEqual(NOT_FOUND);
    expect(await rename(at, session, "委任", delegation(OWNER) as never)).toMatchObject({ status: 403 });
    expect(await at.list()).toMatchObject([{ name: "Web 2026-12-10 03:04" }]);
  });
});

describe("始めたときの名前（#1328）", () => {
  const conversation = (at: ReturnType<typeof setup>, session_id: string, started_at: string, title?: string) =>
    at.table.seed("local", {
      ...writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: session_id, session_id: `organizer-${Date.parse(started_at) / 1000}`, name: "acme-web", role: "organizer", started_at, files: {}, next_seq: 1, expire_at: Math.floor(T0 / 1000) + 86_400 }),
      // 前の版の nd ランタイムが書いた会話のタイトル（もう形に無い）
      ...(title === undefined ? {} : { title }),
    });
  const names = async (at: ReturnType<typeof setup>) => Object.fromEntries((await at.list()).map((row) => [row["session_id"], row["name"]]));

  it("名前を決めずに始めると、リポジトリの名前と始めた時刻（持ち主の時刻帯）を名前にし、決めて始めたらその名前のままにする", async () => {
    const at = setup();
    at.table.seed("users", { ...at.table.row("users", { pk: `USER#${OWNER}`, sk: "USER" }), time_zone: "Asia/Tokyo" });
    const unnamed = await at.created();
    const named = (await at.create({ name: "ログインの改善" })).item["session_id"] as string;
    expect(await names(at)).toEqual({ [unnamed]: "Web 2026-12-10 12:04", [named]: "ログインの改善" });
  });

  it("会話の状況が変わっても、セッションの名前は変わらない", async () => {
    const at = setup();
    const session = await at.running();
    const before = await names(at);
    await at.report(session, { kind: "running", repository: { ndf: true, branches: ["main"] } });
    at.now.ms += 60 * 60_000;
    await containersHeartbeat(at.db, OWNED, [{ session_id: session as Id<"ses">, state: "running" }], at.now.ms);
    expect(await names(at)).toEqual(before);
  });

  it("名前の無い前からのセッションには、ハートビートで、前の版の会話のタイトルを人が決めた名前としてそのまま付け、無ければ始めたときの名前を付ける。付けた後は変えない", async () => {
    const at = setup();
    const titled = `ses_${uuid(0x93)}` as Id<"ses">;
    const untitled = `ses_${uuid(0x94)}` as Id<"ses">;
    at.session({ session_id: titled, short_id: 1 });
    at.session({ session_id: untitled, short_id: 2, created_at: "2026-12-01T09:30:00.000Z" });
    conversation(at, titled, "2026-12-01T00:00:00.000Z", "前の会話のタイトル");
    conversation(at, titled, "2026-12-02T00:00:00.000Z", `  ${"検".repeat(80)}  `);
    conversation(at, untitled, "2026-12-02T00:00:00.000Z");
    expect(await names(at)).toEqual({ [titled]: null, [untitled]: null });
    await containersHeartbeat(at.db, OWNED, undefined, T0);
    // 新しい会話のタイトルを、名前の長さまでで使う
    expect(await names(at)).toEqual({ [titled]: "検".repeat(64), [untitled]: "Web 2026-12-01 09:30" });
    conversation(at, untitled, "2026-12-03T00:00:00.000Z", "後から届いたタイトル");
    await containersHeartbeat(at.db, OWNED, undefined, T0);
    expect(await names(at)).toEqual({ [titled]: "検".repeat(64), [untitled]: "Web 2026-12-01 09:30" });
  });
});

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

  it("待機モードに入った時刻を行に残して一覧に出し、戻ったと知らされたら外す。知らせない前の版では前の値を残す。止まったセッションと、次の指示の後には出さない（#1568）", async () => {
    const at = setup();
    const session = (await at.running()) as Id<"ses">;
    const AT = "2026-12-21T01:00:00.000Z";
    await containersHeartbeat(at.db, OWNED, [{ session_id: session, state: "running", standby_at: AT }], T0);
    expect(await at.list()).toMatchObject([{ state: "running", standby_at: AT }]);
    await containersHeartbeat(at.db, OWNED, [{ session_id: session, state: "running" }], T0);
    expect(await at.list()).toMatchObject([{ standby_at: AT }]);
    await containersHeartbeat(at.db, OWNED, [{ session_id: session, state: "running", standby_at: null }], T0);
    expect((await at.list())[0]).not.toHaveProperty("standby_at");

    // 待機モードのまま止めると出さず、再開の指示で印を消す
    await containersHeartbeat(at.db, OWNED, [{ session_id: session, state: "running", standby_at: AT }], T0);
    await at.change("stop", session);
    await at.report(session, { kind: "stopped" });
    expect((await at.list())[0]).not.toHaveProperty("standby_at");
    await at.change("resume", session);
    await at.report(session, { kind: "running" });
    expect((await at.list())[0]).not.toHaveProperty("standby_at");
  });

  // 失敗の行を実際のコンテナに合わせる（#1602）。停止の docker stop が失敗し、コンテナと会話が動いたまま残ったセッション
  const stopFailed = async (at: ReturnType<typeof setup>, conversation: { readonly startedAt: string; readonly ended?: true } | null): Promise<Id<"ses">> => {
    const session = (await at.running()) as Id<"ses">;
    if (conversation !== null) {
      const { startedAt, ended } = conversation;
      at.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: session, session_id: "organizer-1", name: "", role: "organizer", started_at: startedAt, files: {}, next_seq: 1, ...(ended === true ? { state: { kind: "ended" as const, at: startedAt } } : {}), expire_at: Math.floor(T0 / 1000) + 86_400 }));
    }
    await at.change("stop", session);
    await at.report(session, { kind: "failed", step: "stop", problem: { code: "stop_failed", text: "docker stop" } });
    expect(await at.list()).toMatchObject([{ state: "failed", problem: { code: "stop_failed" } }]);
    return session;
  };
  const started = new Date(T0 + 1000).toISOString();

  it("失敗の行のコンテナが動いていて会話も動いていれば、動いている扱いに戻し、失敗の理由は知らせとして残す", async () => {
    const at = setup();
    const session = await stopFailed(at, { startedAt: started });
    expect(await containersHeartbeat(at.db, OWNED, [{ session_id: session, state: "running" }], T0)).toBe(false);
    expect(await at.list()).toMatchObject([{ state: "running", problem: { code: "stop_failed" } }]);
    // 戻った後は、もう一度止められる
    expect(await at.change("stop", session)).toMatchObject({ ok: true, item: { state: "stopping" } });
  });

  it("失敗の行のコンテナが止まっているか消えていれば、動いている扱いにしない", async () => {
    const at = setup();
    const session = await stopFailed(at, { startedAt: started });
    await containersHeartbeat(at.db, OWNED, [{ session_id: session, state: "stopped" }], T0);
    expect(await at.list()).toMatchObject([{ state: "failed", problem: { code: "stop_failed" } }]);
    await containersHeartbeat(at.db, OWNED, [], T0);
    expect(await at.list()).toMatchObject([{ state: "failed", problem: { code: "stop_failed" } }]);
  });

  it("失敗の行のコンテナが動いていても、会話が無いか終わったか、始める前の会話なら失敗のままにする", async () => {
    for (const conversation of [null, { startedAt: started, ended: true as const }, { startedAt: new Date(T0 - 1000).toISOString() }]) {
      const at = setup();
      const session = await stopFailed(at, conversation);
      await containersHeartbeat(at.db, OWNED, [{ session_id: session, state: "running" }], T0);
      expect(await at.list()).toMatchObject([{ state: "failed" }]);
    }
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

  it("始めるか動いているセッションに、プロジェクトの共有文書の置き場を返す。決めていなければ null（#862）", async () => {
    const at = setup();
    const session = await at.created();
    const places = () => sessionDocumentPlaces(at.db, OWNED, "https://nd.example.com");
    const place = { web_origin: "https://nd.example.com", team_id: TEAM, project_id: PRJ };
    expect(await places()).toEqual([{ session_id: session, place: { ...place, github_repo: null } }]);
    at.project(PRJ, TEAM, { shared_documents: { github_repo: "acme/shared", installation_id: 1001 } });
    expect(await places()).toEqual([{ session_id: session, place: { ...place, github_repo: "acme/shared" } }]);
  });

  it.each<[string, (at: ReturnType<typeof setup>) => unknown]>([
    ["相談のセッション", (at) => at.session({ consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false } as never })],
    ["止まっているセッション", (at) => at.session({ state: "stopped" })],
    ["持ち主の席が無いチーム", (at) => at.session({ project_id: OTHER_PRJ, team_id: OTHER_TEAM })],
    ["ほかのチームへ移ったプロジェクト", (at) => at.session({ project_id: OTHER_PRJ, team_id: TEAM })],
  ])("共有文書の置き場を返さない: %s（#862）", async (_name, seed) => {
    const at = setup();
    for (const [project, team] of [[PRJ, TEAM], [OTHER_PRJ, OTHER_TEAM]] as const) at.project(project, team, { shared_documents: { github_repo: "acme/shared", installation_id: 1001 } });
    seed(at);
    expect(await sessionDocumentPlaces(at.db, OWNED, "https://nd.example.com")).toEqual([]);
  });

  it("動いているセッションに、値を含まないプロジェクトの設定の写しを返す。シークレットとクラウドは、そのセッションに渡すものだけ（#1143）", async () => {
    const at = setup({ encrypt: async (value) => ({ ciphertext: new Uint8Array(Buffer.from(value)) }) });
    const secret = async (name: string, value: string, over: object = { description: "社内のレジストリ" }) => (await at.call(human(OWNER), "secrets.create", { holder: "project", project_id: PRJ, name, kind: "env", delivery: "ask", value, ...over })).item["secret_id"] as never;
    const given = await secret("ACME_TOKEN", "acme-secret-value-1");
    const slack = await secret("SLACK_BOT_TOKEN", "acme-secret-value-3", { tool: "slack" });
    await secret("ACME_OTHER", "acme-secret-value-2");
    at.session({ secret_ids: [given, slack], clouds: ["aws"] });
    const projects = await sessionProjects(at.db, OWNED);
    expect(projects).toEqual([
      {
        session_id: SES,
        project: {
          name: "acme-web",
          consultation: false,
          repositories: [
            { github_repo: "acme/Web", primary: true },
            { github_repo: "acme/api", primary: false },
            { github_repo: "acme/docs", primary: false },
          ],
          secrets: [
            { name: "ACME_TOKEN", kind: "env", description: "社内のレジストリ" },
            { name: "SLACK_BOT_TOKEN", kind: "env", description: null, label: "Slack の Bot User OAuth Token" },
          ],
          clouds: ["aws"],
        },
      },
    ]);
    expect(JSON.stringify(projects)).not.toContain("acme-secret-value");
  });

  it("リポジトリを写しの上限で切ったときだけ、載せなかった残りの数を付ける（#4026）", async () => {
    const at = setup();
    at.session();
    const add = (from: number, to: number) => {
      for (let n = from; n <= to; n += 1)
        at.table.seed("projects", writeRow(repositoryCodec, { schema_version: 1, version: 1, incarnation: INC, repo_id: `repo_${uuid(0x9000 + n)}`, project_id: PRJ, github_repo: `acme/sub-${n}`, installation_id: 1001, primary: false, added_at: new Date(T0 + n).toISOString() }));
    };
    const project = async () => (await sessionProjects(at.db, OWNED))[0]!.project;
    // 始めから 3 つあるので、97 を足すと上限ちょうどになる
    add(1, 97);
    expect((await project()).repositories).toHaveLength(100);
    expect(await project()).not.toHaveProperty("repositories_remaining");
    add(98, 100);
    expect((await project()).repositories).toHaveLength(100);
    expect(await project()).toMatchObject({ repositories_remaining: 3 });
  });

  it("相談のセッションにも写しを返し、相談であることを載せる（#1143）", async () => {
    const at = setup();
    at.session({ consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false } as never });
    expect(await sessionProjects(at.db, OWNED)).toMatchObject([{ session_id: SES, project: { consultation: true, secrets: [], clouds: [] } }]);
  });

  it.each<[string, (at: ReturnType<typeof setup>) => unknown]>([
    ["止まっているセッション", (at) => at.session({ state: "stopped" })],
    ["持ち主の席が無いチーム", (at) => at.session({ project_id: OTHER_PRJ, team_id: OTHER_TEAM })],
    [
      "ほかのチームへ移ったプロジェクト",
      (at) => {
        at.project(PRJ, OTHER_TEAM);
        at.session();
      },
    ],
  ])("設定の写しを返さない: %s（#1143）", async (_name, seed) => {
    const at = setup();
    seed(at);
    expect(await sessionProjects(at.db, OWNED)).toEqual([]);
  });

  it("動いているセッションに、自分の短いセッション ID と、同じチームの持ち主のセッション（ほかのマシンの分も）を新しい番号から返す（#989）", async () => {
    const at = setup();
    const own = await at.running();
    const renamed = await at.running();
    await at.change("stop", renamed);
    await at.report(renamed, { kind: "stopped" });
    await at.call(human(OWNER), "session_containers.rename", { machine_id: MCH, session_id: renamed, name: "ログインの改善" }, false);
    at.session({ session_id: `ses_${uuid(0x81)}` as Id<"ses">, machine_id: MCH2, short_id: 7, branch: "fix/login", state: "stopped" });
    expect(await sessionNumberLists(at.db, OWNED)).toEqual([
      {
        session_id: own,
        numbers: {
          short_id: 1,
          sessions: [
            { short_id: 7, name: null, repository: "acme/Web", branch: "fix/login", state: "stopped" },
            { short_id: 2, name: "ログインの改善", repository: "acme/Web", branch: null, state: "stopped" },
          ],
        },
      },
    ]);
  });

  it.each<[string, (at: ReturnType<typeof setup>) => unknown]>([
    ["ほかの人のセッション", (at) => at.session({ session_id: `ses_${uuid(0x82)}` as Id<"ses">, machine_id: MEMBER_MCH, short_id: 5 })],
    ["ほかのチームのセッション", (at) => (at.seat(OTHER_TEAM, OWNER, "member"), at.session({ session_id: `ses_${uuid(0x83)}` as Id<"ses">, project_id: OTHER_PRJ, team_id: OTHER_TEAM, state: "stopped", short_id: 5 }))],
    ["相談のセッション", (at) => at.session({ session_id: `ses_${uuid(0x84)}` as Id<"ses">, consultation: { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false } as never, state: "stopped", short_id: 5 })],
    ["削除の途中のセッション", (at) => at.session({ session_id: `ses_${uuid(0x85)}` as Id<"ses">, state: "deleting", short_id: 5 })],
  ])("短いセッション ID の一覧に載せない: %s（#989）", async (_name, seed) => {
    const at = setup();
    const own = await at.running();
    seed(at);
    expect(await sessionNumberLists(at.db, OWNED)).toEqual([{ session_id: own, numbers: { short_id: 1, sessions: [] } }]);
  });

  it("セッションの一覧を上限で切ったときだけ、残りの数を付ける。見せないセッションは残りの数に入れない（#4026）", async () => {
    const at = setup();
    const mission = { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false, mission: true } as never;
    at.session({ session_id: `ses_${uuid(0x90)}` as Id<"ses">, consultation: mission, short_id: 1 });
    const add = (from: number, to: number, over: object = {}) => {
      for (let n = from; n <= to; n += 1) at.session({ session_id: `ses_${uuid(0xa000 + n)}` as Id<"ses">, machine_id: MCH2, state: "stopped", short_id: n, ...over });
    };
    const numbers = async () => (await sessionNumberLists(at.db, OWNED))[0]!.numbers;
    add(2, 101);
    // 席の無いチームの分
    add(201, 205, { project_id: OTHER_PRJ, team_id: OTHER_TEAM });
    expect((await numbers()).sessions).toHaveLength(100);
    expect(await numbers()).not.toHaveProperty("sessions_remaining");
    add(102, 103);
    expect((await numbers()).sessions).toHaveLength(100);
    expect(await numbers()).toMatchObject({ sessions_remaining: 2 });
  });

  it("ミッションのセッションには、持ち主の席のあるすべてのチームのセッションを載せ、開発のセッションと相談には、同じ組のほかにミッションのセッションだけを載せる（#2080・#2426）", async () => {
    const at = setup();
    const MINE = `ses_${uuid(0x87)}` as Id<"ses">;
    const CONSULT = `ses_${uuid(0x88)}` as Id<"ses">;
    const DEV = `ses_${uuid(0x89)}` as Id<"ses">;
    const consultation = { theme_id: "thm_01890a5d-ac96-774b-bcce-0000000000c1", web: false };
    at.session({ session_id: MINE, consultation: { ...consultation, mission: true } as never, short_id: 1 });
    at.session({ session_id: CONSULT, consultation: consultation as never, short_id: 2 });
    at.session({ session_id: DEV, short_id: 3 });
    at.session({ session_id: `ses_${uuid(0x8a)}` as Id<"ses">, machine_id: MCH2, short_id: 4, state: "stopped" });
    at.session({ session_id: `ses_${uuid(0x8b)}` as Id<"ses">, machine_id: MEMBER_MCH, short_id: 5 });
    at.session({ session_id: `ses_${uuid(0x8c)}` as Id<"ses">, state: "deleting", short_id: 6 });
    // 席の無いチームのものは、止まっていても載せない
    at.session({ session_id: `ses_${uuid(0x8d)}` as Id<"ses">, project_id: OTHER_PRJ, team_id: OTHER_TEAM, state: "stopped", short_id: 7 });
    const listed = async () => Object.fromEntries((await sessionNumberLists(at.db, OWNED)).map(({ session_id, numbers }) => [session_id, numbers.sessions.map(({ short_id, state }) => [short_id, state])]));
    expect(await listed()).toEqual({ [MINE]: [[4, "stopped"], [3, "running"], [2, "running"]], [CONSULT]: [[1, "running"]], [DEV]: [[4, "stopped"], [1, "running"]] });
    // 席の無いチームのミッションは、開発のセッションにも載せない
    at.session({ session_id: `ses_${uuid(0x8e)}` as Id<"ses">, project_id: OTHER_PRJ, team_id: OTHER_TEAM, consultation: { ...consultation, mission: true } as never, state: "stopped", short_id: 8 });
    expect((await listed())[DEV]).toEqual([[4, "stopped"], [1, "running"]]);
    at.seat(OTHER_TEAM, OWNER, "member");
    expect(await listed()).toEqual({ [MINE]: [[8, "stopped"], [7, "stopped"], [4, "stopped"], [3, "running"], [2, "running"]], [CONSULT]: [[8, "stopped"], [1, "running"]], [DEV]: [[8, "stopped"], [4, "stopped"], [1, "running"]] });
  });

  it("止まっているセッションと、持ち主の席が無いチームのセッションには、短いセッション ID の一覧を返さない（#989）", async () => {
    const at = setup();
    at.session({ state: "stopped", short_id: 1 });
    at.session({ session_id: `ses_${uuid(0x86)}` as Id<"ses">, project_id: OTHER_PRJ, team_id: OTHER_TEAM, short_id: 2 });
    expect(await sessionNumberLists(at.db, OWNED)).toEqual([]);
  });

  describe("休ませた PC を戻す（#1721）", () => {
    // PC の stop で止めたセッション（指示は無く、ハートビートで止まったと行に当てた）
    const rested = async (at: ReturnType<typeof setup>): Promise<Id<"ses">> => {
      const session = (await at.running()) as Id<"ses">;
      await containersHeartbeat(at.db, OWNED, [{ session_id: session, state: "stopped" }], T0);
      return session;
    };

    it("印の止めたセッションだけに再開を指示し、休ませる前から止まっていたものは起こさない", async () => {
      const at = setup();
      const wasRunning = await rested(at);
      const wasStopped = (await at.running()) as Id<"ses">;
      await at.change("stop", wasStopped);
      await at.report(wasStopped, { kind: "stopped" });

      expect(await restedResumes(at.db, at.machineRow(), { sessions: [wasRunning] }, at.now.ms)).toBe(true);

      expect(await at.instructions()).toEqual([expect.objectContaining({ session_id: wasRunning, kind: "start" })]);
      const states = Object.fromEntries((await at.list()).map((row) => [row["session_id"], row["state"]]));
      expect(states).toEqual({ [wasRunning]: "resuming", [wasStopped]: "stopped" });
    });

    it("同じ印を 2 回受けても、指示を重ねない。休ませる間に人が削除したものは起こさない", async () => {
      const at = setup();
      const session = await rested(at);
      await restedResumes(at.db, at.machineRow(), { sessions: [session] }, at.now.ms);
      const once = await at.instructions();

      expect(await restedResumes(at.db, at.machineRow(), { sessions: [session, `ses_${uuid(0x77)}`] }, at.now.ms)).toBe(false);
      expect(await at.instructions()).toEqual(once);
    });

    it("休ませる間に席を失ったセッションは起こさず、停止中のまま理由を残す", async () => {
      const at = setup();
      const session = await rested(at);
      await at.unseat(TEAM, OWNER);

      expect(await restedResumes(at.db, at.machineRow(), { sessions: [session] }, at.now.ms)).toBe(false);
      expect(await at.list()).toMatchObject([{ state: "stopped", problem: { code: "resume_refused" } }]);
    });

    it("壊れたリポジトリのあるセッションは起こさず、停止中のままリポジトリの名前を理由に残す。起こせるものは起こす（#1770）", async () => {
      const at = setup();
      const broken = (await at.running()) as Id<"ses">;
      const sound = (await at.running()) as Id<"ses">;
      await containersHeartbeat(at.db, OWNED, [{ session_id: broken, state: "stopped" }, { session_id: sound, state: "stopped" }], T0);

      expect(await restedResumes(at.db, at.machineRow(), { sessions: [sound], broken: [{ session_id: broken, repositories: ["web", "web/tools"] }] }, at.now.ms)).toBe(true);

      const rows = Object.fromEntries((await at.list()).map((row) => [row["session_id"], row]));
      expect(rows[broken]).toMatchObject({ state: "stopped", problem: { code: "repository_broken", text: "web\nweb/tools" } });
      expect(rows[sound]).toMatchObject({ state: "resuming" });
    });

    it.each([
      ["どちらの上限にも当たらなければ、残りの数を残さない", ["web", "web/tools"], undefined, 2, undefined],
      ["nd ランタイムが件数の上限で切った数を、そのまま残す", ["web", "web/tools"], 3, 2, 3],
      // 200 文字の名前は、改行を入れて 1,000 文字に 4 件まで入る
      ["文の長さの上限で出せなかったリポジトリも、残りの数に足す", Array.from({ length: 16 }, (_, i) => String(i).padStart(200, "a")), 3, 4, 15],
    ])("壊れたリポジトリの理由に、名前を途中で切らずに載せる。%s（#4047）", async (_name, repositories, unsent, shown, remaining) => {
      const at = setup();
      const broken = await rested(at);
      await restedResumes(at.db, at.machineRow(), { sessions: [], broken: [{ session_id: broken, repositories }], broken_remaining: unsent === undefined ? undefined : [{ session_id: broken, remaining: unsent }] }, at.now.ms);

      const problem = { code: "repository_broken", text: repositories.slice(0, shown).join("\n"), ...(remaining === undefined ? {} : { repositories_remaining: remaining }) };
      expect((await at.list())[0]?.["problem"]).toEqual(problem);
    });

    it("壊れたリポジトリの残りの数を、セッションの見える委任には返し、見えない委任とほかの人には、セッションごと返さない（#4047）", async () => {
      const at = setup();
      const shown = await rested(at);
      // 仕事のリポジトリのセッションは、そのプロジェクトを選んでいない委任に見せない
      const hidden = `ses_${uuid(0x91)}` as Id<"ses">;
      at.session({ session_id: hidden, project_id: OTHER_PRJ, consultation: { theme_id: `thm_${uuid(0x92)}`, web: true } as never, state: "stopped" });
      const both = [shown, hidden];
      await restedResumes(at.db, at.machineRow(), { sessions: [], broken: both.map((session_id) => ({ session_id, repositories: ["web"] })), broken_remaining: both.map((session_id) => ({ session_id, remaining: 3 })) }, at.now.ms);

      const seen = async (principal: ReturnType<typeof human>) => Object.fromEntries((await at.list(principal)).map((row) => [row["session_id"], (row["problem"] as { repositories_remaining?: number }).repositories_remaining]));
      const agent = { ...delegation(OWNER), scope: { projectIds: [PRJ], operations: "manage", localMachines: true } } as never;
      expect(await seen(human(OWNER))).toEqual({ [shown]: 3, [hidden]: 3 });
      expect(await seen(agent)).toEqual({ [shown]: 3 });
      expect(await seen(human(MEMBER))).toEqual({});
    });

    it("HTTP の経路で、写しの外で届いた壊れたリポジトリの残りの数を、セッションに残す理由へ渡す（#4047）", async () => {
      const e = await newEnv();
      const routes = createLocalMachineRoutes(e.localDeps);
      const marks: unknown[] = [];
      const handler = createMachineHandler(e.deps, { ...routes, restedResumes: async (_db, _machine, mark) => (marks.push(mark), false) }, createApprovalMachineRoutes({ github: null }));
      const session_id = `ses_${uuid(1)}`;
      const stop = { kind: "rest", generation: 4, stopped_at: new Date(T0).toISOString(), from: "os", sessions: [], phase: "starting", left: [], broken: [{ session_id, repositories: ["web"] }] };
      const broken_repositories_remaining = [{ session_id, remaining: 4 }];
      const response = await send({ ...e, handler }, { body: heartbeatBody({ stop, broken_repositories_remaining, containers: { state: "ready", sessions: [] } }, e.key) });
      expect(response.statusCode).toBe(200);
      expect(marks).toEqual([{ ...stop, broken_remaining: broken_repositories_remaining }]);
    });

    it("HTTP の経路で、戻している途中の印を Docker の状態とともに受けたら世代を返し、Docker を読めない回と休ませている間は返さない", async () => {
      const e = await newEnv();
      const stop = (phase: "stopped" | "starting") => ({ kind: "rest", generation: 4, stopped_at: new Date(T0).toISOString(), from: "pc", sessions: [], phase, left: [] });
      const first = await send(e, { body: heartbeatBody({ stop: stop("starting") }, e.key) });
      expect(first.statusCode).toBe(200);
      expect(bodyOf(first)["stop_seen"]).toBeUndefined();
      const second = await send(e, { body: heartbeatBody({ stop: stop("stopped"), containers: { state: "ready", sessions: [] } }), token: bodyOf(first)["token"] as string, nonce: serverNonceOf(first) });
      expect(bodyOf(second)["stop_seen"]).toBeUndefined();
      // 予備タンクを確かめる前に再開を指示すると断られて止まったままになるので、確かめ終わる回まで受けない
      const reserving = await send(e, { body: heartbeatBody({ stop: stop("starting"), containers: { state: "storage_reserving", sessions: [] } }), token: bodyOf(second)["token"] as string, nonce: serverNonceOf(second) });
      expect([reserving.statusCode, bodyOf(reserving)["stop_seen"]]).toEqual([200, undefined]);
      const third = await send(e, { body: heartbeatBody({ stop: stop("starting"), containers: { state: "ready", sessions: [] } }), token: bodyOf(reserving)["token"] as string, nonce: serverNonceOf(reserving) });
      expect([third.statusCode, bodyOf(third)["stop_seen"]]).toEqual([200, 4]);
    });
  });

  it("HTTP の経路で、マシンの状態を書き、指示を受け、知らせを返す", async () => {
    const e = await newEnv();
    const heartbeat = await send(e, { body: heartbeatBody({ containers: { state: "ready", sessions: [], free_memory_bytes: 4096 } }, e.key) });
    expect(heartbeat.statusCode).toBe(200);
    expect(bodyOf(heartbeat)["shared_document_places"]).toEqual([]);
    expect(bodyOf(heartbeat)["session_numbers"]).toEqual([]);
    // 空いているメモリも残し、新しいセッションのマシンを勧める順に使う（#627）
    const row = machineRowNow(e);
    expect(row).toMatchObject({ containers: "ready", free_memory_bytes: 4096 });
    expect(machineView(row as never, localLimitsOf({}), T0)).toMatchObject({ containers: "ready", free_memory_bytes: 4096 });
    const token = bodyOf(heartbeat)["token"] as string;
    const listed = await send(e, { path: "/v1/machine/session_instructions/list", body: {}, token, nonce: serverNonceOf(heartbeat) });
    expect([listed.statusCode, bodyOf(listed)["instructions"]]).toEqual([200, []]);
    const reported = await send(e, { path: "/v1/machine/session_reports/create", body: { reports: [{ session_id: `ses_${uuid(1)}`, generation: 1, kind: "running" }] }, token, nonce: serverNonceOf(listed) });
    expect([reported.statusCode, bodyOf(reported)["results"]]).toEqual([200, ["closed"]]);
  });

  it("HTTP の経路でも、再起動が再開まで進まずに終わった理由が、要求の ID の付いたログに残る（#1908）", async () => {
    const lines: string[] = [];
    const e = await newEnv();
    const at = { ...e, handler: createMachineHandler({ ...e.deps, logFor: (context) => createLogger(context, (line) => lines.push(line)) }, createLocalMachineRoutes(e.localDeps), createApprovalMachineRoutes({ github: null })) };
    const session_id = `ses_${uuid(1)}` as const;
    const time = new Date(T0).toISOString();
    e.table.seed("local", writeRow(sessionContainerCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: ENDPOINT_MCH, session_id, project_id: PRJ, team_id: TEAM, repository: "acme/web", branch: null, state: "stopping", step: "stop", problem: { code: "restart_cancelled", text: "" }, unsaved: null, generation: 2, instruction: "stop", confirmed: null, created_at: time, updated_at: time } as never));
    const heartbeat = await send(at, { body: heartbeatBody({}, e.key) });
    const reported = await send(at, { path: "/v1/machine/session_reports/create", body: { reports: [{ session_id, generation: 2, kind: "stopped" }] }, token: bodyOf(heartbeat)["token"] as string, nonce: serverNonceOf(heartbeat) });
    expect([reported.statusCode, bodyOf(reported)["results"]]).toEqual([200, ["recorded"]]);
    expect(lines.map((line) => JSON.parse(line)).filter((line) => line.reason !== undefined)).toMatchObject([{ request_id: expect.any(String), endpoint: "machine", session_id, reason: "restart_cancelled" }]);
    // 知らせで状態が変わったことを、操作の名前と変わる前と後だけで残す（#2886）
    const changes = lines.filter((line) => line.includes("state_from"));
    expect(changes.map((line) => JSON.parse(line))).toMatchObject([{ operation: "machine.session_reports.create", state_from: "stopping", state_to: "stopped" }]);
    expect(changes.join("\n")).not.toMatch(/(ses|mch|usr)_/);
    // 読む・書くと結果は、終わりの行が持つ
    expect(lines.map((line) => JSON.parse(line)).filter((line) => line.read_units !== undefined)).toMatchObject([{ operation: "machine.heartbeats.create" }, { operation: "machine.session_reports.create", access: "write", outcome: "ok" }]);
  });

  it("人の操作で状態が変わると、操作の名前と変わる前と後の行が残り、状態の変わらない書き込みでは残らない（#2886）", async () => {
    const lines: string[] = [];
    const at = setup({ logSink: (line) => lines.push(line) });
    const session = await at.running();
    const changes = () => lines.filter((line) => line.includes("state_from"));
    expect(await at.call(human(OWNER), "session_containers.rename", { machine_id: MCH, session_id: session, name: "acme" }, false)).toMatchObject({ ok: true });
    expect(changes()).toEqual([]);
    expect(await at.change("stop", session)).toMatchObject({ ok: true });
    expect(changes().map((line) => JSON.parse(line))).toMatchObject([{ operation: "session_containers.stop", state_from: "running", state_to: "stopping" }]);
    expect(changes().join("\n")).not.toMatch(/(ses|mch|usr)_/);
    // 断った要求では残らない
    expect(await at.change("stop", `ses_${uuid(999)}`)).toMatchObject({ ok: false });
    expect(changes()).toHaveLength(1);
  });

  it("PC 本体のストレージの空きを測れていないことを machines.list に出し、測れるようになって載らなくなったら消す（#1902）", async () => {
    const e = await newEnv();
    const shown = () => machineView(e.table.rows("local").find((r) => String(r["sk"]).startsWith("MACHINE#")) as never, localLimitsOf({}), T0).storage_unmeasured;
    const first = await send(e, { body: heartbeatBody({ paused: true, storage_unmeasured: true }, e.key) });
    expect([first.statusCode, shown()]).toEqual([200, true]);
    const next = await send(e, { body: heartbeatBody({}), token: bodyOf(first)["token"] as string, nonce: serverNonceOf(first) });
    expect([next.statusCode, shown()]).toEqual([200, false]);
  });

  it("同梱の Node.js へ移れていない理由を machines.list に出し、移れて載らなくなったら消す（#2114）", async () => {
    const e = await newEnv();
    const shown = () => machineView(e.table.rows("local").find((r) => String(r["sk"]).startsWith("MACHINE#")) as never, localLimitsOf({}), T0).node_switch_problem;
    const first = await send(e, { body: heartbeatBody({ paused: true, node_switch_problem: "rolled_back" }, e.key) });
    expect([first.statusCode, shown()]).toEqual([200, "rolled_back"]);
    const next = await send(e, { body: heartbeatBody({}), token: bodyOf(first)["token"] as string, nonce: serverNonceOf(first) });
    expect([next.statusCode, shown()]).toEqual([200, null]);
  });

  it("起動の設定を自分で管理している PC の、Node.js を替える先を machines.list に出し、載らなくなったら消す（#2202）", async () => {
    const e = await newEnv();
    const shown = () => machineView(e.table.rows("local").find((r) => String(r["sk"]).startsWith("MACHINE#")) as never, localLimitsOf({}), T0).own_service;
    const own = { node_path: "/home/acme/.local/state/nd-runtime/node/current/bin/node" };
    const first = await send(e, { body: heartbeatBody({ paused: true, node_switch_problem: "service_missing", own_service: own }, e.key) });
    expect([first.statusCode, shown()]).toEqual([200, own]);
    const next = await send(e, { body: heartbeatBody({}), token: bodyOf(first)["token"] as string, nonce: serverNonceOf(first) });
    expect([next.statusCode, shown()]).toEqual([200, null]);
  });

  it("PC 本体のストレージの段階と空きを、一時停止の間も受けてマシンの行に残し、載せない前の版の nd ランタイムからは前の値を保つ（disk-space.md）", async () => {
    const e = await newEnv();
    const storage = { stage: "attention", reasons: ["free"], kind: "docker_desktop_mac", free_bytes: 55_000_000_000, total_bytes: 460_000_000_000, vdisk_bytes: 200_000_000_000, forecast_seconds: null, top: [{ name: "docker:Build Cache", bytes: 15_460_000_000 }], measured_at: "2026-12-21T00:00:00.000Z" };
    const first = await send(e, { body: heartbeatBody({ paused: true, storage }, e.key) });
    expect(first.statusCode).toBe(200);
    const machineRow = () => machineRowNow(e);
    expect(machineRow()?.["storage"]).toEqual(storage);
    const older = await send(e, { body: heartbeatBody({}), token: bodyOf(first)["token"] as string, nonce: serverNonceOf(first) });
    expect(older.statusCode).toBe(200);
    expect(machineRow()?.["storage"]).toEqual(storage);
    // 形の外の段階は、ハートビートごと断る（nd ランタイムは形を確かめてから載せる）
    const bad = await send(e, { body: heartbeatBody({ storage: { ...storage, stage: "full" } }), token: bodyOf(older)["token"] as string, nonce: serverNonceOf(older) });
    expect(bad.statusCode).toBe(400);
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
    const received = new Date(at.now.ms).toISOString();
    const stamped = { ...queueOf("#1"), items: queueOf("#1").items.map((item) => ({ ...item, since: received })) };
    expect((await read(at, a)).items).toEqual([{ machine_id: MCH, session_id: a, queue: stamped, received_at: received, asked: [] }]);
    expect((await read(at, b)).items).toMatchObject([{ session_id: b, queue: { items: [{ name: "#2" }] } }]);
  });

  it("サブリポジトリの理由を最後に届いた値に替え、項目を送らない前の版の nd ランタイムのキューも受ける（#3684）", async () => {
    const at = setup();
    const a = (await at.running()) as Id<"ses">;
    const problem = (repository: string) => ({ repository, code: "clone_failed" as const, at: "2026-01-01T00:00:00.000Z" });
    const after = async (more: Partial<HeartbeatQueue["queue"]>) => {
      await queuesHeartbeat(at.db, MCH, [{ session_id: a, queue: { ...queueOf("#1"), ...more } }], at.now.ms);
      return (await read(at, a)).items[0]!["queue"] as HeartbeatQueue["queue"];
    };
    expect((await after({ sub_problems: [problem("acme/docs"), problem("acme/api")] })).sub_problems).toEqual([problem("acme/docs"), problem("acme/api")]);
    expect((await after({ sub_problems: [problem("acme/api")] })).sub_problems).toEqual([problem("acme/api")]);
    const old = await after({});
    expect(old).not.toHaveProperty("sub_problems");
    expect(old.items).toMatchObject([{ name: "#1" }]);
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

  it("項目には、今の結果と理由で初めて届いた時刻を付ける。同じ項目が届き続ける間は動かさず、理由が変わると新しい時刻にする（#974）", async () => {
    const at = setup();
    const a = (await at.running()) as Id<"ses">;
    const release = (reason: string): HeartbeatQueue["queue"] => ({ ...queueOf("#1"), items: [{ kind: "release", repo: "web", name: "patch", result: "stuck", reason, title: null, position: null, waits: null }] });
    const since = async () => ((await read(at, a)).items[0]!["queue"] as { items: { since?: string }[] }).items[0]!.since;
    const first = new Date(at.now.ms).toISOString();
    await queuesHeartbeat(at.db, MCH, [{ session_id: a, queue: release("PR が衝突した") }], at.now.ms);
    at.now.ms += 3_600_000;
    await queuesHeartbeat(at.db, MCH, [{ session_id: a, queue: release("PR が衝突した") }], at.now.ms);
    expect(await since()).toBe(first);
    await queuesHeartbeat(at.db, MCH, [{ session_id: a, queue: release("検査が落ちた") }], at.now.ms);
    expect(await since()).toBe(new Date(at.now.ms).toISOString());
  });

  it("題の無い新しい値が届いても、前に届いた題を消さない。計画から消えて実行だけになっても引き継ぐ（#2277）", async () => {
    const at = setup();
    const a = (await at.running()) as Id<"ses">;
    const run = (issue: number, title: string | null) => ({ repo: "web", issue, title, result: "done", step: null, reason: null, pr: null, usd: 0, started_at: null, updated_at: "2026-01-02T00:00:00.000Z", steps: null });
    const item = (name: string, title: string | null) => ({ ...queueOf(name).items[0]!, title });
    const send = async (queue: Partial<HeartbeatQueue["queue"]>) => {
      await queuesHeartbeat(at.db, MCH, [{ session_id: a, queue: { ...queueOf("#1"), items: [], ...queue } }], at.now.ms);
      const stored = (await read(at, a)).items[0]!["queue"] as HeartbeatQueue["queue"];
      return [stored.items.map((i) => i.title), stored.runs.map((r) => r.title)];
    };
    await send({ items: [item("#1", "計画の題")], runs: [run(2, "実行の題")] });
    expect(await send({ runs: [run(1, null), run(2, null), run(3, null)] })).toEqual([[], ["計画の題", "実行の題", null]]);
    // 新しい題が届けば、それに替える
    expect(await send({ items: [item("#1", null), item("#2", "直した題")] })).toEqual([["計画の題", "直した題"], []]);
    // 管理先が Redmine と分かった行には、前に GitHub から読んだ題を引き継がない（#2357）。チケットの題は引き継ぐ
    const tracker = { kind: "redmine" as const, url: "https://redmine.example.com" };
    expect(await send({ items: [{ ...item("#1", null), tracker }], runs: [{ ...run(2, null), tracker }] })).toEqual([[null], [null]]);
    await send({ items: [{ ...item("#1", "チケット 1"), tracker }], runs: [{ ...run(2, "チケット 2"), tracker }] });
    expect(await send({ runs: [{ ...run(1, null), tracker }, { ...run(2, null), tracker: { ...tracker, url: null } }] })).toEqual([[], ["チケット 1", "チケット 2"]]);
  });

  // 現状固定テスト（#1384 のリファクタリング）: 本人のマシンの 1 つのセッションを引けないときは、無いときと同じに空を返す
  it("マシンを削除していれば、空を返す", async () => {
    const at = setup();
    const a = (await at.running()) as Id<"ses">;
    await queuesHeartbeat(at.db, MCH, [{ session_id: a, queue: queueOf("#1") }], at.now.ms);
    expect((await read(at, a)).items).toHaveLength(1);
    at.machine(MCH, OWNER, { containers: "ready", state: "deleted" });
    expect((await read(at, a)).items).toEqual([]);
  });

  describe("詳細を開いた実行（#1371）", () => {
    const RUN = { repo: "web", issue: 40 };
    const readOpened = (at: ReturnType<typeof setup>, session_id: string, principal = human(OWNER)) => at.read(principal, "session_queues.list", { machine_id: MCH, session_id, run: RUN });

    it("持ち主が詳細を開いて読むと、開いている間だけその実行を返し、読まなくなると返さない", async () => {
      const at = setup();
      const a = (await at.running()) as Id<"ses">;
      const viewed = () => queueRunViewed(at.db, MCH, at.now.ms);
      await read(at, a);
      expect(await viewed()).toBeNull();
      await readOpened(at, a);
      expect(await viewed()).toEqual({ session_id: a, ...RUN });
      at.now.ms += 30_000;
      await readOpened(at, a);
      at.now.ms += 50_000;
      expect(await viewed()).toEqual({ session_id: a, ...RUN });
      at.now.ms += 11_000;
      expect(await viewed()).toBeNull();
    });

    it("委任と、持ち主でない人の読み出しでは頼まない", async () => {
      const at = setup();
      const a = (await at.running()) as Id<"ses">;
      await readOpened(at, a, delegation(OWNER));
      await readOpened(at, a, human(MEMBER));
      expect(await queueRunViewed(at.db, MCH, at.now.ms)).toBeNull();
    });

    it("HTTP の経路で、ハートビートの応答に開いている実行を載せる", async () => {
      const session_id = `ses_${uuid(0x77)}`;
      const unopened = await newEnv();
      expect(bodyOf(await send(unopened, { body: heartbeatBody({}, unopened.key) }))["queue_run_viewed"]).toBeUndefined();
      const e = await newEnv();
      await markQueueViewed(e.userDb, ENDPOINT_MCH, session_id, RUN, e.clock.ms);
      const heartbeat = await send(e, { body: heartbeatBody({}, e.key) });
      expect(heartbeat.statusCode).toBe(200);
      expect(bodyOf(heartbeat)["queue_run_viewed"]).toEqual({ session_id, ...RUN });
    });

    it("HTTP の経路で、順番待ちの並び順の結果を載せたハートビートを受ける（#1580）", async () => {
      const e = await newEnv();
      const results = [{ session_id: `ses_${uuid(0x77)}`, order_id: uuid(0x78), state: "failed", text: "計画が無い" }];
      expect((await send(e, { body: heartbeatBody({ queue_order_results: results }, e.key) })).statusCode).toBe(200);
    });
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

describe("止まった実行の対処（#865）", () => {
  const AT = "2026-01-01T00:00:00.000Z";
  const runOf = (over: Partial<HeartbeatQueue["queue"]["runs"][number]> = {}) => ({ repo: "-", issue: 567, result: "lost", step: "merge", reason: null, pr: 9, usd: 1, started_at: null, updated_at: AT, steps: null, ...over });
  const stopped = async (options: { over?: Parameters<typeof runOf>[0]; version?: string } = {}) => {
    const at = setup();
    at.machine(MCH, OWNER, { containers: "ready", runtime_version: options.version ?? "0.12.0" });
    const session = (await at.running()) as Id<"ses">;
    const send = (over: Parameters<typeof runOf>[0] = {}) => queuesHeartbeat(at.db, MCH, [{ session_id: session, queue: { status_version: "1", state: null, concurrency: null, running: null, items: [], runs: [runOf(over)] } }], at.now.ms);
    await send(options.over);
    const act = (verb: "continue" | "dismiss", item: object = {}, principal = human(OWNER)) => at.call(principal, `session_runs.${verb}`, { machine_id: MCH, session_id: session, issue: 567, updated_at: AT, ...item }, false);
    const row = async () => (await at.list())[0] as Record<string, unknown>;
    return { ...at, session, send, act, row };
  };

  it("続きを流す指示を 1 つだけ残し、始まったことを一覧に返す。セッションは動いたままにする", async () => {
    const at = await stopped();
    expect(await at.act("continue")).toMatchObject({ ok: true, item: { state: "running" } });
    expect(await at.act("continue")).toMatchObject({ ok: true });
    expect(await at.instructions()).toEqual([{ session_id: at.session, generation: 2, kind: "run", repository: "acme/Web", branch: null, confirmed: null, issue: 567 }]);
    expect(await at.row()).toMatchObject({ state: "running", continued_run: { issue: 567, run_updated_at: AT, run_step: "merge", run_reason: null, state: "starting" } });
    // 扱えない前の版の nd ランタイムには渡さない
    expect((await sessionInstructions(at.db, at.machineRow(), { withTeams: false, withSecrets: true, withConsultations: true, withRuns: false, withClis: false, nowMs: at.now.ms })).instructions).toEqual([]);
    expect(await at.report(at.session, { kind: "run_started" })).toEqual(["recorded"]);
    expect(await at.row()).toMatchObject({ state: "running", step: null, continued_run: { state: "started", problem: null } });
    expect(await at.instructions()).toEqual([]);
  });

  it("始められなければ理由を残し、セッションは動いたままで、やり直せる。途中で停止を指示しても失敗として残る", async () => {
    const at = await stopped();
    await at.act("continue");
    await at.report(at.session, { kind: "failed", step: "run", problem: { code: "run_not_started", text: "tmux" } });
    expect(await at.row()).toMatchObject({ state: "running", continued_run: { state: "failed", problem: { code: "run_not_started", text: "tmux" } } });
    expect(await at.act("continue")).toMatchObject({ ok: true });
    await at.change("stop", at.session);
    expect(await at.row()).toMatchObject({ state: "stopping", continued_run: { state: "failed" } });
  });

  it.each([
    ["フロントが見た後に動いた実行", {}, { updated_at: "2026-01-01T00:00:01.000Z" }],
    ["止まっていない実行", { result: "running" }, {}],
    ["ほかのリポジトリの実行", { repo: "other" }, {}],
    ["無い実行", {}, { issue: 1 }],
  ])("%sは、続きを流さず、外しもしない", async (_name, over, item) => {
    const at = await stopped({ over });
    expect(await at.act("continue", item)).toEqual(refusal(409, "state_mismatch"));
    expect(await at.act("dismiss", item)).toEqual(refusal(409, "state_mismatch"));
  });

  it.each(["running", "queued"])("止まっているセッションでは、最後に %s と届いた実行の続きを流さない。外した時刻まで隠すので、止まる間に進んだ最終更新が後から届いても戻らない", async (result) => {
    const at = await stopped({ over: { result } });
    await at.change("stop", at.session);
    await at.report(at.session, { kind: "stopped" });
    expect(await at.act("continue")).toEqual(refusal(409, "state_mismatch"));
    expect(await at.act("dismiss")).toMatchObject({ ok: true });
    expect(await at.row()).toMatchObject({ dismissed_runs: [{ issue: 567, until: new Date(at.now.ms).toISOString() }] });
  });

  it("古い版の nd ランタイムのマシンでは、更新を求める", async () => {
    expect(await (await stopped({ version: "0.11.0" })).act("continue")).toEqual(refusal(409, "runtime_outdated"));
  });

  it("外した実行を持ち主の一覧に返し、キューの記録は変えない。もう一度止まって外すと、新しい最終更新に替わる", async () => {
    const at = await stopped();
    const queue = () => at.read(human(OWNER), "session_queues.list", { machine_id: MCH, session_id: at.session });
    const before = await queue();
    expect(await at.act("dismiss")).toMatchObject({ ok: true });
    expect(await at.act("dismiss")).toMatchObject({ ok: true });
    expect(await at.row()).toMatchObject({ state: "running", dismissed_runs: [{ issue: 567, until: AT }] });
    expect(await queue()).toEqual(before);
    expect(await at.instructions()).toEqual([]);
    const later = "2026-01-01T01:00:00.000Z";
    await at.send({ updated_at: later });
    await at.act("dismiss", { updated_at: later });
    expect(await at.row()).toMatchObject({ dismissed_runs: [{ issue: 567, until: later }] });
  });

  it("続きを流す・外すは、持ち主本人だけができる。ほかの人には無いときと同じに返し、委任は断る", async () => {
    const at = await stopped();
    for (const verb of ["continue", "dismiss"] as const) {
      expect(await at.act(verb, {}, human(MEMBER))).toEqual(NOT_FOUND);
      expect(await at.act(verb, {}, delegation(OWNER) as never)).toMatchObject({ status: 403 });
    }
    expect(await at.row()).toMatchObject({ continued_run: null, dismissed_runs: [] });
  });
});

/** NDF 12.4.4 のリリースが、本番のブランチを開発のブランチへ戻せずに止まったときの理由の形（src/ndf/domains/run/release.py の _sync_back）。値は作り物 */
const NDF_RELEASE_REASON =
  'リリースに失敗した: main を develop へ戻せない（https://github.com/acme/plugins/pull/10。直して同じコマンドを実行し直すと続きから進む）: PR をマージできない: gh: 405 merge conflicts (HTTP 405)\n{"message":"405 merge conflicts","documentation_url":"https://docs.github.com/rest/pulls/pulls#merge-a-pull-request","status":"405"}';

describe("実行の無い止まった項目を対処済みにする（#974）", () => {
  const REASON = "本番のブランチを戻す PR が衝突した";
  const releaseOf = (reason: string) => ({ kind: "release", repo: "web", name: "patch", result: "stuck", reason, title: null, position: null, waits: null });
  const failed = async () => {
    const at = setup();
    const session = (await at.running()) as Id<"ses">;
    const send = (reason: string) => queuesHeartbeat(at.db, MCH, [{ session_id: session, queue: { status_version: "1", state: "running", concurrency: null, running: null, items: [releaseOf(reason)], runs: [] } }], at.now.ms);
    await send(REASON);
    const dismiss = (item: object = {}, principal = human(OWNER)) => at.call(principal, "session_queue_items.dismiss", { machine_id: MCH, session_id: session, repo: "web", name: "patch", reason: REASON, ...item }, false);
    const row = async () => (await at.list())[0] as Record<string, unknown>;
    return { ...at, session, send, dismiss, row };
  };

  it("項目と理由を持ち主の一覧に返し、同じ項目の 2 回目は何も変えない。理由が変わって外し直すと、新しい理由に替わる", async () => {
    const at = await failed();
    expect(await at.row()).toMatchObject({ dismissed_items: [] });
    expect(await at.dismiss()).toMatchObject({ ok: true, item: { state: "running" } });
    expect(await at.dismiss()).toMatchObject({ ok: true });
    expect(await at.row()).toMatchObject({ state: "running", dismissed_items: [{ repo: "web", name: "patch", reason: REASON }] });
    expect(await at.instructions()).toEqual([]);
    await at.send("検査が落ちた");
    await at.dismiss({ reason: "検査が落ちた" });
    expect(await at.row()).toMatchObject({ dismissed_items: [{ repo: "web", name: "patch", reason: "検査が落ちた" }] });
  });

  it.each([
    ["フロントが見た後に理由が変わった項目", { reason: "検査が落ちた" }],
    ["無い項目", { name: "minor" }],
  ])("%sは外さない", async (_name, item) => {
    const at = await failed();
    expect(await at.dismiss(item)).toEqual(refusal(409, "state_mismatch"));
    expect(await at.row()).toMatchObject({ dismissed_items: [] });
  });

  it("NDF 12.4.4 の、別のリポジトリのリリースの失敗（PR の URL と 405 の JSON を含む複数行の理由）を、同じ名前の質問と並んでいても対処済みにできる（#1042）", async () => {
    const at = await failed();
    // NDF の `ndf supervisor --status` は、リリースの質問（asking）と失敗したリリース（stuck）を、同じリポジトリ・同じ種別の名前で並べる
    const reason = NDF_RELEASE_REASON;
    const asking = { kind: "release", repo: "plugins", name: "patch", result: "asking", reason: "patch を出すか", title: null, position: null, waits: null };
    const stuck = { kind: "release", repo: "plugins", name: "patch", result: "stuck", reason, title: null, position: null, waits: null };
    await queuesHeartbeat(at.db, MCH, [{ session_id: at.session, queue: { status_version: "1", state: "running", concurrency: null, running: null, items: [asking, stuck], runs: [] } }], at.now.ms);
    expect(await at.dismiss({ repo: "plugins", name: "patch", reason })).toMatchObject({ ok: true });
    expect(await at.row()).toMatchObject({ dismissed_items: [{ repo: "plugins", name: "patch", reason }] });
  });

  it("持ち主本人だけができる。ほかの人には無いときと同じに返し、委任は断る", async () => {
    const at = await failed();
    expect(await at.dismiss({}, human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.dismiss({}, delegation(OWNER) as never)).toMatchObject({ status: 403 });
    expect(await at.row()).toMatchObject({ dismissed_items: [] });
  });
});

describe("順番待ちの並び順を変える（#1580）", () => {
  const queuedOf = (name: string, position: number, over: object = {}) => ({ kind: "issue", repo: "web", github: "acme/web", name, result: "queued", reason: null, title: null, position, waits: [{ kind: "slot", issues: [] }], ...over });
  const QUEUED = [queuedOf("#11", 1), queuedOf("#12", 2), queuedOf("#13", 3)];
  const waiting = async (order: boolean | null = true, items: object[] = QUEUED) => {
    const at = setup();
    const session = (await at.running()) as Id<"ses">;
    const send = (list: object[], takes: boolean | null = order) =>
      queuesHeartbeat(at.db, MCH, [{ session_id: session, queue: { status_version: "1", state: "running", concurrency: 2, running: 0, items: list, runs: [], ...(takes === true ? { order: true } : {}) } as HeartbeatQueue["queue"] }], at.now.ms);
    await send(items);
    const update = (names: string[], item: object = {}, principal = human(OWNER)) => at.call(principal, "session_queue_order.update", { machine_id: MCH, session_id: session, repo: "web", names, ...item }, false);
    const row = async () => (await at.list())[0] as Record<string, unknown>;
    return { ...at, session, send, update, row };
  };

  it("指示を残して一覧に返し、次のハートビートの応答で nd ランタイムへ渡す。結果を受けたら渡さず、一覧に結果を出す", async () => {
    const at = await waiting();
    const result = await at.update(["#13", "#11", "#12"]);
    expect(result).toMatchObject({ ok: true, item: { session_id: at.session } });
    const orderId = result.item["order_id"] as string;
    expect(await at.row()).toMatchObject({ state: "running", queue_order: { order_id: orderId, repo: "web", github: "acme/web", names: ["#13", "#11", "#12"], state: "pending", problem: null } });
    // セッションのコンテナの指示は使わない（停止・再開と並んでも止めない）
    expect(await at.instructions()).toEqual([]);
    expect(await queueOrdersWanted(at.db, MCH)).toEqual([{ session_id: at.session, order_id: orderId, repo: "web", github: "acme/web", names: ["#13", "#11", "#12"] }]);
    // 同じ順の 2 回目は、同じ指示を返す
    expect((await at.update(["#13", "#11", "#12"])).item["order_id"]).toBe(orderId);
    await queueOrderResults(at.db, MCH, [{ session_id: at.session, order_id: orderId, state: "applied", text: null }], at.now.ms);
    expect(await at.row()).toMatchObject({ queue_order: { order_id: orderId, state: "applied" } });
    expect(await queueOrdersWanted(at.db, MCH)).toEqual([]);
  });

  it("渡せなかった結果は、理由を伏せてから一覧に出す。前の指示の結果は、後から別の順を指示していれば捨てる", async () => {
    const at = await waiting();
    const first = (await at.update(["#12", "#11", "#13"])).item["order_id"] as string;
    const second = (await at.update(["#13", "#12", "#11"])).item["order_id"] as string;
    expect(second).not.toBe(first);
    await queueOrderResults(at.db, MCH, [{ session_id: at.session, order_id: first, state: "applied", text: null }], at.now.ms);
    expect(await at.row()).toMatchObject({ queue_order: { order_id: second, state: "pending" } });
    const secret = `ghp_${"A1b2".repeat(9)}`;
    await queueOrderResults(at.db, MCH, [{ session_id: at.session, order_id: second, state: "failed", text: `計画が止まっている\ntoken=${secret}` }], at.now.ms);
    const order = (await at.row())["queue_order"] as { state: string; problem: string };
    expect(order.state).toBe("failed");
    expect(order.problem).toContain("計画が止まっている");
    expect(order.problem).not.toContain(secret);
  });

  it.each([
    ["見せた後に順番待ちの項目が変わった", ["#11", "#12"], refusal(409, "state_mismatch")],
    ["同じ項目を 2 度並べた", ["#11", "#11", "#12"], refusal(409, "state_mismatch")],
  ])("%sときは断る", async (_name, names, refused) => {
    const at = await waiting();
    expect(await at.update(names)).toEqual(refused);
    expect(await at.row()).not.toHaveProperty("queue_order");
  });

  it("並び順を受けない前の NDF と、GitHub の owner/name の分からない項目では、order_unavailable で断る", async () => {
    const old = await waiting(null);
    expect(await old.update(["#13", "#11", "#12"])).toEqual(refusal(409, "order_unavailable"));
    const unknown = await waiting(true, [queuedOf("#11", 1, { github: undefined }), queuedOf("#12", 2, { github: undefined })]);
    expect(await unknown.update(["#12", "#11"])).toEqual(refusal(409, "order_unavailable"));
  });

  it("止まったセッションと、つながっていないマシンでは断る", async () => {
    const at = await waiting();
    await at.change("stop", at.session);
    expect(await at.update(["#13", "#11", "#12"])).toEqual(refusal(409, "state_mismatch"));
    const offline = await waiting();
    offline.now.ms += 60 * 60_000;
    expect(await offline.update(["#13", "#11", "#12"])).toEqual(refusal(409, "containers_unavailable"));
  });

  it("持ち主本人だけができる。ほかの人には無いときと同じに返し、委任は断る", async () => {
    const at = await waiting();
    expect(await at.update(["#13", "#11", "#12"], {}, human(MEMBER))).toEqual(NOT_FOUND);
    expect(await at.update(["#13", "#11", "#12"], {}, delegation(OWNER) as never)).toMatchObject({ status: 403 });
    expect(await at.row()).not.toHaveProperty("queue_order");
  });
});

describe("キューの失敗を会話へ自動で頼む（#1084・#1330・#1507・#1656）", () => {
  // レフェリーが同じ止まりを 2 回捌いても直らずに上げた項目の理由（devbasex/ai-plugins#6488 の `ndf supervisor --status` の形）
  const REASON = "止まりが直らない（build: 検査が 3 回落ちた）: レフェリーが 2 回捌いても同じ止まりが直らなかった";
  const stoppedRun = (over: Partial<HeartbeatQueue["queue"]["runs"][number]>): HeartbeatQueue["queue"]["runs"][number] => ({
    repo: "web",
    issue: 102,
    result: "stopped",
    step: "build",
    reason: "AI が何も変えなかった",
    pr: null,
    usd: 0,
    started_at: null,
    updated_at: new Date(T0).toISOString(),
    steps: null,
    settled: false,
    ...over,
  });
  // 上げた止まりの項目と、その実行（Issue と PR の状態を読めて、済んでいないと分かったもの）
  const stuck = (reason: string, over: Partial<HeartbeatQueue["queue"]["items"][number]> = {}, run: Partial<HeartbeatQueue["queue"]["runs"][number]> = {}): HeartbeatQueue["queue"] => ({
    status_version: "1",
    state: "running",
    concurrency: null,
    running: null,
    items: [{ kind: "issue", repo: "web", name: "#102", result: "escalated", reason, title: "一覧の並び順を直す", position: null, waits: null, ...over }],
    runs: [stoppedRun(run)],
  });
  const asking = async (options: { conversation?: boolean; butler?: boolean; container?: "running" | "stopped" } = {}) => {
    const w = world();
    w.session({ state: options.container ?? "running" });
    if (options.conversation !== false) {
      w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: new Date(T0).toISOString(), files: {}, next_seq: 1, expire_at: Math.floor(T0 / 1000) + 86_400 }));
    }
    if (options.butler === true) {
      w.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "butler-1", name: "", role: "butler", started_at: new Date(T0).toISOString(), files: {}, next_seq: 1, expire_at: Math.floor(T0 / 1000) + 86_400 }));
    }
    // つながったままにするときは、最後のハートビートを先の時刻にする（切断は無い）
    w.machine(MCH, OWNER, { last_heartbeat_at: new Date(T0 + 86_400_000).toISOString() });
    const disconnections = () => settledDisconnections(w.table.rows("local").find((r) => r["sk"] === `MACHINE#${MCH}`) as never, w.now.ms);
    const audit = (targetIds: Readonly<Record<string, unknown>>) => machineAuditItem(w, { userId: OWNER, machineId: MCH, requestId: "req-1", operation: "local_inputs.create", status: 200, reasons: [], outcome: "ok", targetIds });
    const send = (queue: HeartbeatQueue["queue"]) => queuesHeartbeat(w.db, MCH, [{ session_id: SES, queue }], w.now.ms, { clock: w.clock, audit, disconnections: disconnections() });
    // キューの変わらないハートビート。段の期限を過ぎていれば、キューを読んで次の段へ頼む
    const beat = () => queuesHeartbeat(w.db, MCH, [], w.now.ms, { clock: w.clock, audit, disconnections: disconnections() });
    const asks = async () => (await readInputs(w.db, MCH, w.now.ms)).map(({ container_id, session_id, question_id, answers, origin, state }) => ({ container_id, session_id, question_id, answers, origin, state }));
    const audits = () => w.table.rows("audit").filter((row) => row["operation"] === "local_inputs.create");
    const listed = async () => (await w.read(human(OWNER), "session_queues.list", { machine_id: MCH, session_id: SES })).items[0]!["asked"];
    return { ...w, send, beat, asks, audits, listed };
  };
  const text = (reason: string, digest = digestOf("#102", reason)) => `${ask(reason)}\nフロントにはまだ出していません。人の判断か作業が必要なときだけ、次のコマンドで人へ回してください。20 分のうちに直らなければ、そのまま人へ出ます。\n- nd-approvals escalate-failure ${digest} --reason <人へ回す理由> --todo <人がすること>`;
  const digestOf = (name: string, reason: string | null) => createHash("sha256").update(JSON.stringify(["web", name, reason])).digest("hex");
  const ask = (reason: string) => `「web#102 一覧の並び順を直す」が止まっています。\n理由: ${reason}\n記録: web の ndf run --status\n原因を調べて、人に問わずにオーガナイザーの権限で解決してください。取り返しのつかない操作（本番の資源の削除・本番へのマージなど）だけは、先に確認してください。`;

  it("上げた止まりが届くと、人の操作なしで、そのセッションの会話へ「会話に対処を頼む」と同じ文を 1 回だけ作り、操作の記録に 1 行残す。届き続けても頼み直さない", async () => {
    const at = await asking();
    await at.send(stuck(REASON));
    at.now.ms += 60_000;
    await at.send(stuck(REASON));
    expect(await at.asks()).toEqual([{ container_id: SES, session_id: "organizer-1", question_id: null, answers: [text(REASON)], origin: "ask_conversation", state: "pending" }]);
    expect(at.audits()).toHaveLength(1);
    expect(at.audits()[0]).toMatchObject({ channel: "machine", operation: "local_inputs.create" });
    expect(await at.listed()).toEqual([{ repo: "web", name: "#102", reason: REASON, asks: [{ at: new Date(T0).toISOString(), by: "organizer" }] }]);
    // 失敗は通知の行も作らない
    expect(at.table.rows("notices")).toEqual([]);
  });

  it("後から始まって終わった会話が残っていても、動いている会話へ頼む（#1462）", async () => {
    const at = await asking();
    const later = new Date(T0 + 60_000).toISOString();
    at.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "trial-1", name: "", role: "organizer", started_at: later, files: {}, next_seq: 1, state: { kind: "ended", at: later }, expire_at: Math.floor(T0 / 1000) + 86_400 }));
    await at.send(stuck(REASON));
    expect((await at.asks()).map((input) => input.session_id)).toEqual(["organizer-1"]);
  });

  it("理由が変われば、新しい失敗として 1 回頼む", async () => {
    const at = await asking();
    await at.send(stuck(REASON));
    const other = "止まりが直らない（pr: PR が衝突した）: レフェリーが 2 回捌いても同じ止まりが直らなかった";
    await at.send(stuck(other));
    expect((await at.asks()).map((input) => input.answers[0])).toEqual([text(REASON), text(other)]);
  });

  it.each([
    ["会話が無い", { conversation: false }],
    ["セッションが止まっている", { container: "stopped" as const }],
  ])("%sときは頼まず、頼んだ失敗にもしない（フロントはセッションごとに再開を案内する）", async (_name, options) => {
    const at = await asking(options);
    await at.send(stuck(REASON));
    expect(await at.asks()).toEqual([]);
    expect(at.audits()).toEqual([]);
    expect(await at.listed()).toEqual([]);
  });

  it.each([
    ["人が手を打てない止まり（先に終わるべき Issue を待つ）", stuck(REASON, { waits: [{ kind: "blocked_by", issues: [] }] })],
    ["失敗でない項目", stuck(REASON, { result: "running" }, { result: "running", settled: undefined })],
    ["レフェリーが捌いている止まり", stuck("検査が 3 回落ちた", { result: "stuck" })],
    ["止まった直後の、計画に載っていない実行", { ...stuck(REASON), items: [] }],
    // nd ランタイムの再起動の直後など、Issue と PR の状態をまだ読めていない止まり（#1307）
    ["Issue の状態をまだ読めていない、上げた止まり", stuck(REASON, {}, { settled: undefined })],
    ["Issue が閉じた、上げた止まり", stuck(REASON, {}, { settled: true })],
  ])("%sは頼まない", async (_name, queue) => {
    const at = await asking();
    await at.send(queue);
    expect(await at.asks()).toEqual([]);
  });

  it("上げた止まりには、記録のあるリポジトリの GitHub の owner/name を添えて頼む（#1307）", async () => {
    const at = await asking();
    await at.send(stuck(REASON, {}, { github: "acme/web" }));
    expect((await at.asks()).map((input) => input.answers[0])).toEqual([text(REASON).replace("記録: web の", "記録: acme/web の")]);
  });

  // 計画に載っていない止まった実行だけのキュー
  const stray = (over: Partial<HeartbeatQueue["queue"]["runs"][number]> = {}): HeartbeatQueue["queue"] => ({ ...stuck(REASON, {}, over), items: [] });
  const release = (reason: string): HeartbeatQueue["queue"] => ({ ...stuck(reason, { kind: "release", name: "patch", result: "stuck", title: null }), runs: [] });
  const row = async (at: Awaited<ReturnType<typeof asking>>) => (await at.read(human(OWNER), "session_queues.list", { machine_id: MCH, session_id: SES })).items[0] as Record<string, unknown>;
  const targets = async (at: Awaited<ReturnType<typeof asking>>) => (await at.asks()).map((input) => input.session_id);

  it("リリースの失敗はバトラーへ、レフェリーが直せずに上げた止まりはオーガナイザーへ頼む。バトラーがいなければオーガナイザーへ頼む", async () => {
    const at = await asking({ butler: true });
    await at.send(release("衝突した"));
    expect(await targets(at)).toEqual(["butler-1"]);
    expect((await at.asks())[0]!.answers[0]).toContain("10 分のうちに直らなければ");
    expect(await row(at)).toMatchObject({ triager: "butler", asked: [{ name: "patch", asks: [{ by: "butler" }] }], escalated: [] });
    const gaveUp = await asking({ butler: true });
    await gaveUp.send(stuck(REASON));
    expect(await targets(gaveUp)).toEqual(["organizer-1"]);
    const alone = await asking();
    await alone.send(release("衝突した"));
    expect(await targets(alone)).toEqual(["organizer-1"]);
  });

  it("捌ける会話が無いセッションでは、捌く者がいないと返す（フロントはすぐ人に出す）", async () => {
    const at = await asking({ conversation: false });
    await at.send(release("衝突した"));
    expect(await row(at)).toMatchObject({ triager: null, asked: [] });
  });

  it("計画に載っていない止まった実行は、少し待っても載らなければ頼む。後で載ってレフェリーが直せずに上げても、同じ会話へ頼む（1 つの失敗を 2 つの会話へ頼まない）", async () => {
    const at = await asking({ butler: true });
    await at.send(stray());
    expect(await targets(at)).toEqual([]);
    const first = ((await row(at))["queue"] as HeartbeatQueue["queue"]).runs[0]!.since;
    at.now.ms += 3 * 60_000;
    await at.send(stray());
    await at.send(stray());
    expect(await targets(at)).toEqual(["butler-1"]);
    // 初めて届いた時刻は、同じ止まりの間は変わらない
    expect(((await row(at))["queue"] as HeartbeatQueue["queue"]).runs[0]!.since).toBe(first);
    await at.send(stuck("検査が落ちた", { result: "stuck" }));
    expect(await targets(at)).toEqual(["butler-1"]);
    await at.send(stuck(REASON));
    expect(await targets(at)).toEqual(["butler-1", "butler-1"]);
  });

  it("捌く者が人へ回すと、わけと人がすることを伏せ字を通して残し、キューの行に添える。バトラーが回したらオーガナイザーへ知らせ、返した者を記録に残す", async () => {
    const at = await asking({ butler: true });
    await at.send(release("衝突した"));
    const secret = `ghp_${"a".repeat(36)}`;
    const item = { action: "escalate-failure" as const, request_id: uuid(0x91), container_id: SES, digest: digestOf("patch", "衝突した"), reason: `鍵は ${secret}`, todo: "権限を付ける" };
    at.now.ms += 60_000;
    expect(await at.triages([item])).toEqual([{ result: "recorded", question_id: null }]);
    const found = (await row(at))["escalated"] as Record<string, unknown>[];
    expect(found).toMatchObject([{ repo: "web", name: "patch", reason: "衝突した", todo: "権限を付ける", at: new Date(at.now.ms).toISOString() }]);
    expect(String(found[0]!["why"])).not.toContain(secret);
    expect(await targets(at)).toEqual(["butler-1", "organizer-1"]);
    expect((await at.asks())[1]!.answers[0]).toContain("人へ出した");
    const audits = at.table.rows("audit").filter((r) => r["operation"] === "machine.approval_triages.create");
    expect(audits.map((r) => (r["actor"] as Record<string, unknown>)["conversation_role"])).toEqual(["butler"]);
    // 理由が変われば別の失敗なので、印を返さない
    await at.send(release("検査が落ちた"));
    expect(await row(at)).toMatchObject({ escalated: [] });
  });

  it("今のキューに無い失敗と、ほかのマシンの失敗は、人へ回せない", async () => {
    const at = await asking({ butler: true });
    await at.send(release("衝突した"));
    const item = { action: "escalate-failure" as const, request_id: uuid(0x92), container_id: SES, digest: digestOf("patch", "別の理由"), reason: "わけ", todo: "すること" };
    expect(await at.triages([item])).toEqual([{ result: "refused", status: 404, reason: "not_found" }]);
    expect(await at.triages([{ ...item, digest: digestOf("patch", "衝突した") }], MEMBER_MCH, MEMBER)).toEqual([{ result: "refused", status: 404, reason: "not_found" }]);
  });

  const MINUTE = 60_000;
  const answers = async (at: Awaited<ReturnType<typeof asking>>) => (await at.asks()).map((input) => [input.session_id, input.answers[0]!.split("\n")[0]]);

  it("期限を過ぎただけの失敗は人に出さず、キューが変わらなくても、ハートビートで同じ会話へ頼み直す（#1656）", async () => {
    const at = await asking();
    await at.send(stuck(REASON));
    at.now.ms += 20 * MINUTE - 1;
    await at.beat();
    expect(await at.asks()).toHaveLength(1);
    at.now.ms += 1;
    await at.beat();
    await at.beat();
    expect(await answers(at)).toEqual([
      ["organizer-1", ask(REASON).split("\n")[0]],
      ["organizer-1", "20 分前に頼みましたが、まだ直っていません。"],
    ]);
    expect((await at.asks())[1]!.answers[0]).toBe(`20 分前に頼みましたが、まだ直っていません。\n${text(REASON)}`);
    expect(await row(at)).toMatchObject({ escalated: [] });
    expect(at.table.rows("notices")).toEqual([]);
  });

  it("PC の接続が切れている間は、頼んだ失敗の期限も進めず、1 時間切れていたら、捌けなかった印を付けて人に出す（#3606）", async () => {
    const at = await asking({ butler: true });
    at.machine(MCH, OWNER, { last_heartbeat_at: new Date(T0).toISOString() });
    await at.send(release("衝突した"));
    at.now.ms += 19 * MINUTE;
    expect(await row(at)).toMatchObject({ disconnections: [{ from: new Date(T0 + 1.5 * MINUTE).toISOString(), to: null }] });
    await at.beat();
    expect(await at.asks()).toHaveLength(1);
    expect(await row(at)).toMatchObject({ escalated: [] });
    at.now.ms = T0 + 61.5 * MINUTE;
    await at.beat();
    expect(await at.asks()).toHaveLength(1);
    const escalated = (await row(at))["escalated"];
    expect(escalated).toEqual([expect.objectContaining({ name: "patch", why: "衝突した", kind: "disconnected", asks: [{ at: new Date(T0).toISOString(), by: "butler" }] })]);
  });

  it("バトラーへ頼んだ失敗は、頼み直し・オーガナイザーへ上げる（バトラーへ手を止める知らせ）の後、それでも捌かれなければ、捌けなかった印と経過を添えて人に出す（#1656）", async () => {
    const at = await asking({ butler: true });
    await at.send(release("衝突した"));
    at.now.ms += 10 * MINUTE;
    await at.beat();
    at.now.ms += 10 * MINUTE;
    await at.beat();
    expect(await answers(at)).toEqual([
      ["butler-1", "「webpatch」が止まっています。"],
      ["butler-1", "10 分前に頼みましたが、まだ直っていません。"],
      ["organizer-1", `${new Date(T0).toISOString()} にバトラーへ、${new Date(T0 + 10 * MINUTE).toISOString()} にバトラーへ頼みましたが、まだ直っていないので、オーガナイザーへ上げます。`],
      ["butler-1", "「webpatch」の失敗はオーガナイザーへ移しました。手を止めてください。"],
    ]);
    expect(await row(at)).toMatchObject({ escalated: [] });
    at.now.ms += 20 * MINUTE - 1;
    await at.beat();
    expect(await row(at)).toMatchObject({ escalated: [] });
    at.now.ms += 1;
    await at.beat();
    const asks = [
      { at: new Date(T0).toISOString(), by: "butler" },
      { at: new Date(T0 + 10 * MINUTE).toISOString(), by: "butler" },
      { at: new Date(T0 + 20 * MINUTE).toISOString(), by: "organizer" },
    ];
    expect((await row(at))["escalated"]).toEqual([{ repo: "web", name: "patch", reason: "衝突した", why: "衝突した", todo: "失敗の理由と実行の詳細を読み、続きから実行するか、一覧から削除してください", at: new Date(at.now.ms).toISOString(), kind: "unhandled", asks }]);
    // 人に出した後は、もう頼まない
    at.now.ms += 60 * MINUTE;
    await at.beat();
    expect(await at.asks()).toHaveLength(4);
    expect(at.table.rows("notices")).toEqual([]);
  });

  it("レフェリーが捌いている止まりは、20 分を過ぎたら人に出さず、会話へ頼む（#1656）", async () => {
    const at = await asking();
    await at.send(stuck("検査が落ちた", { result: "stuck" }));
    at.now.ms += 20 * MINUTE - 1;
    await at.beat();
    expect(await at.asks()).toEqual([]);
    at.now.ms += 1;
    await at.beat();
    expect(await answers(at)).toEqual([["organizer-1", ask("検査が落ちた").split("\n")[0]]]);
  });

  it("捌く会話が無い間は頼まず、会話ができたらハートビートで初めの段から頼む（#1656）", async () => {
    const at = await asking({ conversation: false });
    await at.send(release("衝突した"));
    await at.beat();
    expect(await at.asks()).toEqual([]);
    at.table.seed("local", writeRow(localSessionCodec, { schema_version: 1, version: 1, incarnation: INC, machine_id: MCH, container_id: SES, session_id: "organizer-1", name: "", role: "organizer", started_at: new Date(at.now.ms).toISOString(), files: {}, next_seq: 1, expire_at: Math.floor(T0 / 1000) + 86_400 }));
    at.now.ms += MINUTE;
    await at.beat();
    expect(await answers(at)).toEqual([["organizer-1", "「webpatch」が止まっています。"]]);
  });

  it("取り下げた文は、頼んだ失敗にしない", async () => {
    const at = await asking();
    await at.send(stuck(REASON));
    const [input] = await readInputs(at.db, MCH, at.now.ms);
    expect(await at.call(human(OWNER), "local_inputs.withdraw", { machine_id: MCH, input_id: input!.input_id }, false)).toMatchObject({ ok: true });
    expect(await at.listed()).toEqual([]);
  });
});

describe("ハートビートで届くキューの、読み書きを省く所", () => {
  it("キューが届かず、頼む口も無ければ、コンテナの行も読まない", async () => {
    const at = setup();
    const reads = new Proxy(at.db, { get: () => { throw new Error("読んだ"); } });
    await expect(queuesHeartbeat(reads, MCH, [], at.now.ms)).resolves.toBeUndefined();
  });

  it("項目も止まった実行も無く、題のそろったキューも、そのまま書く", async () => {
    const at = setup();
    const a = (await at.running()) as Id<"ses">;
    const empty = { status_version: "1", state: "running", concurrency: 2, running: 0, items: [], runs: [] } satisfies HeartbeatQueue["queue"];
    await queuesHeartbeat(at.db, MCH, [{ session_id: a, queue: empty }], at.now.ms);
    expect((await at.read(human(OWNER), "session_queues.list", { machine_id: MCH, session_id: a })).items).toMatchObject([{ session_id: a, queue: empty }]);
  });
});
