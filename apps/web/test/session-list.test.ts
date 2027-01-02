import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { withGivenName } from "../src/screens/local/group-sessions.ts";
import { barFacts, byMachine, byState, containersWithoutSession, inTeam, isMoving, type ListSource, listSessions, teamChoices, teamFinder } from "../src/screens/local/session-list.ts";

// 枠の一覧・チームの切り替え・下端の帯の中身の決め方

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type ContainerRow = ListRow<"session_containers.list">;

const AT = "2026-01-02T12:00:00.000Z";
const NOW = Date.parse(AT);
const machine = (id: string, over: Partial<MachineRow> = {}) => ({ machine_id: id, name: id, state: "online", paused: false, places: [], dev_container_input: true, ...over }) as unknown as MachineRow;
const session = (id: string, over: Partial<SessionRow> = {}) =>
  ({ machine_id: "pc", container_id: "dev-0", place: { name: "dev-0" }, place_state: "running", session_id: id, agent_id: null, name: id, role: "organizer", started_at: AT, last_chunk_at: AT, status: null, state: null, ...over }) as unknown as SessionRow;
const inState = (kind: NonNullable<SessionRow["state"]>["kind"], over: Partial<SessionRow> = {}) => session(kind, { state: { kind, at: AT }, ...over });
const inContainer = (id: string, state: SessionRow["place_state"], kind: NonNullable<SessionRow["state"]>["kind"]) =>
  inState(kind, { session_id: id, container_id: `${id}-1`, place: { name: id }, place_state: state });
const listed = (sessions: SessionRow[], over: Partial<ListSource> = {}) => listSessions({ machines: [machine("pc")], sessions, now: NOW, ...over });
const idsOf = (rows: readonly { row: SessionRow }[]) => rows.map((row) => row.row.session_id);

describe("一覧の状態", () => {
  it("会話の 4 つの状態を要対応・実行中・指示待ち・停止中に分け、届いていないものは別にする", () => {
    const rows = listed([inState("ended"), session("none"), inState("waiting"), inState("working"), inState("asking")]);
    expect(byState(rows).map(({ state, sessions }) => [state, idsOf(sessions)])).toEqual([
      ["attention", ["asking"]],
      ["running", ["working"]],
      ["idle", ["waiting"]],
      ["unknown", ["none"]],
      ["stopped", ["ended"]],
    ]);
  });

  it("応答を終えても裏の作業が残る会話は実行中にし、今の状態だと確かめられる間だけ、動いている印を出す", () => {
    const behind = (over: Partial<SessionRow> = {}) => inState("waiting", { state: { kind: "waiting", at: AT, background: { count: 1, since: AT } }, ...over });
    const moving = (row: SessionRow, over: Partial<ListSource> = {}) => listed([row], over).map((r) => [r.state, isMoving(r)]);
    expect(moving(behind())).toEqual([["running", true]]);
    expect(moving(inState("waiting"))).toEqual([["idle", false]]);
    expect(moving(behind(), { machines: [machine("pc", { state: "offline" })] })).toEqual([["running", false]]);
    expect(moving(behind(), { now: NOW + 181_000 })).toEqual([["running", false]]);
    expect(moving(behind({ container_id: "dev-1", place_state: "stopped" }))).toEqual([["stopped", false]]);
  });

  it("止まったか消えたコンテナは、最後の状態によらず停止中にし、会話が終わっただけのものと分ける", () => {
    const byMachineRow = inContainer("gone", "running", "working");
    const places = [{ container_id: "gone-1", container_name: "gone", state: "removed", last_seen_at: AT, removed_at: AT }] as unknown as MachineRow["places"];
    const rows = listed([inContainer("halted", "stopped", "asking"), byMachineRow, inContainer("up", "running", "asking"), inState("ended")], { machines: [machine("pc", { places })] });
    const found = Object.fromEntries(rows.map((row) => [row.row.session_id, [row.state, row.containerStopped]]));
    expect(found).toEqual({ up: ["attention", false], halted: ["stopped", true], gone: ["stopped", true], ended: ["stopped", false] });
  });

  it("つながらないマシンの会話は停止中にせず、確かめた時刻を添える。同じ状態の中は新しい順で、サブエージェントは出さない", () => {
    const rows = listed(
      [inState("working", { session_id: "old", last_chunk_at: "2026-01-02T10:00:00.000Z" }), inState("working", { session_id: "new" }), inState("working", { session_id: "sub", agent_id: "a1" })],
      { machines: [machine("pc", { state: "offline" })] },
    );
    expect(rows.map((row) => [row.row.session_id, row.state, row.asOf])).toEqual([
      ["new", "running", AT],
      ["old", "running", AT],
    ]);
  });

  it("マシン別は名前の順に並べ、起動中の数に停止中と状態の分からないものを数えない", () => {
    const machines = [machine("z"), machine("pc"), machine("empty")];
    const rows = listed([inState("asking"), inState("ended"), session("none"), inState("waiting", { machine_id: "z" as never })], { machines });
    expect(byMachine(machines, rows).map((m) => [m.machine.name, m.active, idsOf(m.live), idsOf(m.stopped)])).toEqual([
      ["empty", 0, [], []],
      ["pc", 1, ["asking", "none"], ["ended"]],
      ["z", 1, ["waiting"], []],
    ]);
  });
});

describe("セッションのコンテナの状態", () => {
  const SES = "ses_1";
  const held = (state: ContainerRow["state"], problem: ContainerRow["problem"] = null) => [{ machine_id: "pc", session_id: SES, project_id: "prj_a", repository: "acme/web", branch: "run/7", name: null, state, step: null, problem, unsaved: null, created_at: AT, updated_at: AT }] as unknown as ContainerRow[];
  const talk = (kind: NonNullable<SessionRow["state"]>["kind"], over: Partial<SessionRow> = {}) => inState(kind, { session_id: "talk", container_id: SES, place_state: "running", ...over });
  const stateOf = (sessions: SessionRow[], state: ContainerRow["state"], running = false, problem: ContainerRow["problem"] = null) =>
    Object.fromEntries(listed(sessions, { containers: held(state, problem), queueRunning: new Set(running ? [`pc/${SES}`] : []) }).map((row) => [row.row.session_id, row.state]));

  it("キューに実行中の Issue があるセッションは、会話が待っていても終わっていても実行中にする。人を待つものは要対応のままにする", () => {
    expect(stateOf([talk("waiting")], "running")).toEqual({ talk: "idle" });
    expect(stateOf([talk("waiting")], "running", true)).toEqual({ talk: "running" });
    expect(stateOf([talk("ended")], "running", true)).toEqual({ talk: "running" });
    expect(stateOf([talk("asking")], "running", true)).toEqual({ talk: "attention" });
    // 止まったコンテナのキューは動いていない
    expect(stateOf([talk("waiting")], "stopped", true)).toEqual({ talk: "stopped" });
  });

  it("停止中はコンテナの状態だけで決め、会話の届いた場所の値を見ない。準備の途中は実行中にする", () => {
    expect(stateOf([talk("working")], "stopped")).toEqual({ talk: "stopped" });
    expect(stateOf([talk("waiting", { place_state: "stopped" })], "running")).toEqual({ talk: "idle" });
    expect(stateOf([talk("ended", { place_state: "stopped" })], "resuming")).toEqual({ talk: "running" });
  });

  it("失敗したコンテナは停止中と分け、止めるのに失敗したものと始めるのに失敗したものを見分ける（#1602）", () => {
    expect(stateOf([talk("working")], "failed", false, { code: "stop_failed", text: "" })).toEqual({ talk: "stopFailed" });
    expect(stateOf([talk("working")], "failed", false, { code: "container_failed", text: "" })).toEqual({ talk: "startFailed" });
    expect(stateOf([talk("working")], "failed")).toEqual({ talk: "startFailed" });
    // 失敗したセッションは、起動中の数に数えず、停止中のまとまりにも入れない
    const rows = listed([talk("working")], { machines: [machine("pc")], containers: held("failed", { code: "stop_failed", text: "" }) });
    expect(byMachine([machine("pc")], rows).map((m) => [m.active, idsOf(m.live), idsOf(m.stopped)])).toEqual([[0, ["talk"], []]]);
  });

  it.each(["failed", "stopped"] as const)("ストレージが空くのを待つセッション（%s）は、失敗とも停止中とも分けて開始待ちにする。上限で断られたものと、欄の無い行は今までどおりにする（#4265）", (state) => {
    const before = stateOf([talk("working")], state);
    const withProblem = (over: object) => stateOf([talk("working")], state, false, { code: "storage_low", text: "", ...over });
    for (const resumes of [true, false]) expect(withProblem({ waiting: { resumes } })).toEqual({ talk: "startWaiting" });
    expect(withProblem({ capacity: { now: 95, limit: 90, unit: "GB", reduce: "remove" } })).toEqual(before);
    expect(withProblem({})).toEqual(before);
  });

  it("同じコンテナで始め直した会話では、最後に始まったものだけにコンテナとキューの動きを当てる", () => {
    const past = talk("ended", { session_id: "past", started_at: "2026-01-01T00:00:00.000Z" });
    expect(stateOf([past, talk("waiting")], "running", true)).toEqual({ talk: "running", past: "stopped" });
  });

  it("後から始まって終わった会話が残っていても、動いている会話を今の会話にし、計画が動く間は実行中、終わった会話は停止中にする（#1462）", () => {
    const live = talk("waiting", { session_id: "live", started_at: "2026-01-02T11:00:00.000Z" });
    const trial = talk("ended", { session_id: "trial", started_at: "2026-01-02T11:30:00.000Z" });
    expect(stateOf([live, trial], "running", true)).toEqual({ live: "running", trial: "stopped" });
    expect(stateOf([trial, live], "running")).toEqual({ live: "idle", trial: "stopped" });
    expect(listed([live, trial], { containers: held("running") }).map((row) => [row.row.session_id, row.isCurrent])).toEqual([
      ["live", true],
      ["trial", false],
    ]);
    // 状態の届いていない会話（前の版の nd ランタイム）は、終わったと分からないので終わっていない方に数える
    const old = talk("ended", { session_id: "old", started_at: "2026-01-02T11:30:00.000Z" });
    expect(stateOf([session("unknown", { container_id: SES, started_at: "2026-01-02T11:00:00.000Z" }), old], "running", true)).toEqual({ unknown: "running", old: "stopped" });
  });

  it("すべて終わった会話だけのコンテナと、中継が切り替えた会話は、今までどおり 1 行で出る（#1462）", () => {
    const first = talk("ended", { session_id: "first", started_at: "2026-01-02T10:00:00.000Z" });
    const last = talk("ended", { session_id: "last", started_at: "2026-01-02T11:00:00.000Z" });
    const ended = listed([first, last], { containers: held("running"), queueRunning: new Set([`pc/${SES}`]) });
    expect(ended.filter((row) => row.isCurrent).map((row) => [row.row.session_id, row.state])).toEqual([["last", "running"]]);
    // 切り替える前の会話の終わりがまだ届いていなくても、1 本の会話の 1 行が今の会話になる
    const before = talk("working", { session_id: "before", started_at: "2026-01-02T10:00:00.000Z" });
    const after = talk("ended", { session_id: "after", started_at: "2026-01-02T11:00:00.000Z", continues: "before" });
    const relayed = listed([before, after], { containers: held("running"), queueRunning: new Set([`pc/${SES}`]) });
    expect(relayed.map((row) => [row.row.session_id, row.earlier.map((e) => e.session_id), row.isCurrent, row.state])).toEqual([["after", ["before"], true, "running"]]);
  });

  it("会話のまだ無いセッションは、準備の途中なら実行中、失敗なら始めるのに失敗した行にし、会話ができたら出さない", () => {
    const bare = (state: ContainerRow["state"], sessions: SessionRow[] = []) => containersWithoutSession({ machines: [machine("pc")], sessions, containers: held(state) });
    expect(bare("preparing").map((row) => [row.row.container_id, row.row.session_id, row.name, row.branch, row.state])).toEqual([[SES, SES, "acme/web", "run/7", "running"]]);
    expect(bare("failed")[0]!.state).toBe("startFailed");
    // フロントで名前を付けていれば、会話ができる前からその名前で出す
    const named = held("preparing").map((c) => ({ ...c, name: "ログインの改善" }));
    expect(containersWithoutSession({ machines: [machine("pc")], sessions: [], containers: named }).map((row) => row.name)).toEqual(["ログインの改善"]);
    expect(bare("running", [talk("waiting")])).toEqual([]);
  });
});

describe("チームでの絞り込み", () => {
  const TEAMS = [{ team_id: "team_b", name: "beta" }, { team_id: "team_a", name: "acme" }];
  const PROJECTS = [
    { project_id: "prj_a", team_id: "team_a" },
    { project_id: "prj_b", team_id: "team_b" },
    // 席の無いチームのプロジェクト
    { project_id: "prj_x", team_id: "team_x" },
  ];
  const REPOSITORIES = [
    { project_id: "prj_a", github_repo: "acme/web" },
    { project_id: "prj_a", github_repo: "acme/shared" },
    { project_id: "prj_b", github_repo: "beta/api" },
    { project_id: "prj_b", github_repo: "beta/shared" },
    { project_id: "prj_x", github_repo: "other/secret" },
  ];
  const teamOf = teamFinder(TEAMS, PROJECTS, REPOSITORIES);
  const of = (id: string, repository?: string) => inState("asking", { session_id: id, status: repository === undefined ? null : ({ schema: 1, workspace: { repository } } as never) });

  it("リポジトリの名前が、席のあるチーム 1 つにだけ当たるときに結び付ける", () => {
    expect(["web", "acme/web", "Web", "api"].map(teamOf)).toEqual(["team_a", "team_a", "team_a", "team_b"]);
    // 2 つのチームに同じ名前がある・持ち主が違う・知らない・届いていない・席が無い
    expect(["shared", "other/web", "unknown", "", undefined, "secret"].map(teamOf)).toEqual([null, null, null, null, null, null]);
    expect(teamOf("beta/shared")).toBe("team_b");
  });

  it("同じチームの 2 つのプロジェクトに同じリポジトリがあっても、そのチームに結び付ける（#775）", () => {
    const shared = teamFinder(TEAMS, [...PROJECTS, { project_id: "prj_a2", team_id: "team_a" }], [...REPOSITORIES, { project_id: "prj_a2", github_repo: "acme/web" }]);
    expect(["web", "acme/web"].map(shared)).toEqual(["team_a", "team_a"]);
  });

  it("チームで絞るとそのチームのものだけを出し、チームの分からない会話は「すべてのチーム」のときだけ出す", () => {
    const rows = listed([of("web", "web"), of("api", "api"), of("shared", "shared"), of("none")], { teamOf });
    expect(idsOf(inTeam(rows, "team_a"))).toEqual(["web"]);
    expect(idsOf(inTeam(rows, "team_b"))).toEqual(["api"]);
    expect(idsOf(inTeam(rows, null))).toEqual(["web", "api", "shared", "none"]);
  });

  it("席の無いチームは、切り替えにも件数にも出さず、その会話は「チームの分からない会話」にする（受け入れ条件 5）", () => {
    const rows = listed([of("web", "web"), of("secret", "secret")], { teamOf });
    expect(teamChoices(TEAMS, rows)).toEqual([
      { teamId: "team_a", name: "acme", attention: 1 },
      { teamId: "team_b", name: "beta", attention: 0 },
    ]);
    expect(rows.map((row) => row.teamId)).toEqual(["team_a", null]);
  });
});

describe("下端の帯の値", () => {
  const limits = (label: string | undefined, five: number, at: string, seven?: number) =>
    ({ schema: 1, updated_at: at, rate_limits: { five_hour_used_percentage: five, ...(seven === undefined ? {} : { seven_day_used_percentage: seven }) }, ...(label === undefined ? {} : { account_label: label }) }) as never;
  const facts = (sessions: SessionRow[], machines = [machine("pc")]) =>
    barFacts({ machines, rows: listed(sessions, { machines }), now: NOW });

  it("起動中の数は、今つながっているマシンだけを出す。つながらないマシンの数を 0 と見せない", () => {
    const machines = [machine("pc"), machine("down", { state: "offline" }), machine("held", { paused: true })];
    expect(facts([inState("working"), inState("ended")], machines).machines).toEqual([{ id: "pc", name: "pc", active: 1 }]);
  });

  it("使用率は、アカウントごとに最も新しいものを出し、5 分を過ぎたものは出さない", () => {
    const at = (seconds: number) => new Date(NOW - seconds * 1000).toISOString();
    const found = facts([
      session("a", { status: limits("main", 10, at(200)) }),
      session("b", { status: limits("main", 42, at(10), 61) }),
      session("c", { status: limits("sub", 90, at(301)) }),
      session("d", { status: limits(undefined, 5, at(0)) }),
    ]);
    expect(found.accounts).toEqual([
      { label: "main", fiveHour: 42, sevenDay: 61 },
      { label: null, fiveHour: 5, sevenDay: null },
    ]);
  });
});

describe("会話の名前", () => {
  const containers = [{ machine_id: "pc", session_id: "ses_1", name: "ログインの改善" }, { machine_id: "pc", session_id: "ses_2", name: null }] as unknown as ListRow<"session_containers.list">[];
  const nameOf = (row: SessionRow, names?: ReadonlyMap<string, string>) => {
    const [found] = listed([withGivenName(row, containers)], names === undefined ? {} : { names });
    return [found?.name, found?.folder];
  };

  it("セッションの名前・作業フォルダの名前・最後の人の発言・起動の時刻の順に使い、使わなかったフォルダの名前を残す", () => {
    const at = { container_id: "ses_1", name: "acme-web" };
    const said = new Map([["pc/ses_2/a", "見本: 最後の発言"]]);
    expect(nameOf(session("a", at))).toEqual(["ログインの改善", "acme-web"]);
    expect(nameOf(session("a", { ...at, container_id: "ses_2" }), said)).toEqual(["acme-web", null]);
    expect(nameOf(session("a", { ...at, container_id: "ses_2", name: "" }), said)).toEqual(["見本: 最後の発言", null]);
    expect(nameOf(session("a", { ...at, container_id: "ses_2", name: "" }))).toEqual([AT, null]);
  });

  it("会話の状況が変わっても、セッションの名前は変わらない（#1328）", () => {
    const working = session("a", { container_id: "ses_1", name: "acme-web", state: { kind: "working", at: AT } });
    const waiting = session("a", { container_id: "ses_1", name: "acme-web", state: { kind: "waiting", at: AT }, last_chunk_at: AT });
    const said = new Map([["pc/ses_1/a", "見本: 別の話題の発言"]]);
    expect(nameOf(working)[0]).toBe("ログインの改善");
    expect(nameOf(waiting, said)[0]).toBe("ログインの改善");
  });

  it("フロントで付けた名前は、コンテナの中の `ndf run` の会話には使わない", () => {
    expect(nameOf(session("run", { container_id: "ses_1", role: "conductor" }))).toEqual(["run", null]);
  });
});
