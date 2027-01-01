import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import type { NdfAuths } from "../src/screens/me-ndf-auths.tsx";
import { attentionOf } from "../src/screens/settings/attention.ts";
import { currentStep, type FirstSessionFacts, firstSession, type SetupFacts, setupActive, setupProgress } from "../src/screens/setup/setup-steps.ts";

// サインイン直後のセットアップ（#630）。ステップの状態を今の状態から決める・GitHub の承認待ちで進める所と進めない所・
// 一度終えた後に欠けたものを「要対応」で出す

type Machine = ListRow<"machines.list">;
const machine = (over: Partial<Machine> = {}) =>
  ({ machine_id: "mch_a", name: "acme-pc", state: "online", runtime_outdated: false, paused: false, last_heartbeat_at: null, ...over }) as Machine;
const OWNER = { team_id: "team_a", name: "acme", my_role: "owner" as const };
const MEMBER = { team_id: "team_b", name: "globex", my_role: "member" as const };
const READY_AUTHS: NdfAuths = {
  machine_id: "mch_a",
  statuses: [
    { kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null },
    { kind: "claude", name: "main", state: "ready", usage_percent: 10, resets_at: null },
  ],
  reported_at: "2026-01-03T00:00:00.000Z",
  running_sessions: 0,
  unused: [],
  logins: [],
};

const facts = (over: Partial<SetupFacts> = {}): SetupFacts => ({ teams: [], installations: [], machines: [], auths: new Map(), sessions: 0, homePassed: false, repositoryPassed: false, beginner: null, start: null, ...over });
const states = (f: SetupFacts) => setupProgress(f)?.steps.map((s) => [s.id, s.state, s.blockedBy ?? null]);

describe("ステップの状態", () => {
  it("最初の 1 人は 6 つのステップで、何も無ければチームの作成・ndf-home の作成・マシンの登録から進められる", () => {
    expect(states(facts())).toEqual([
      ["team", "open", null],
      ["home", "open", null],
      ["github", "blocked", "team"],
      ["machine", "open", null],
      ["auth", "blocked", "machine"],
      ["session", "blocked", "team"],
    ]);
    expect(setupProgress(facts())?.remaining).toBe(6);
  });

  it("ndf-home の作成は、この端末で「GitHub で作る」か「あとで作る」を押すと済み、ほかのステップを待たせない", () => {
    expect(states(facts({ homePassed: true }))?.[1]).toEqual(["home", "done", null]);
    expect(setupProgress(facts({ homePassed: true }))?.remaining).toBe(5);
    const ready = facts({ teams: [OWNER], installations: [{ team_id: "team_a", state: "active" }], machines: [machine()], auths: new Map([["mch_a", READY_AUTHS]]) });
    expect(states(ready)?.at(-1)).toEqual(["session", "open", null]);
  });

  it("GitHub の承認待ち（導入がまだ無い）の間も、マシンの登録と NDF の認証へは進め、最初のセッションは GitHub を待つ", () => {
    const waiting = facts({ teams: [OWNER], installations: [], machines: [machine()], homePassed: true });
    expect(states(waiting)).toEqual([
      ["team", "done", null],
      ["home", "done", null],
      ["github", "open", null],
      ["machine", "done", null],
      ["auth", "open", null],
      ["session", "blocked", "github"],
    ]);
    const authed = facts({ teams: [OWNER], installations: [], machines: [machine()], auths: new Map([["mch_a", READY_AUTHS]]), homePassed: true });
    expect(states(authed)?.at(-1)).toEqual(["session", "blocked", "github"]);
    expect(setupProgress(authed)?.remaining).toBe(2);
  });

  it("止まった導入は済んだと数えない。ほかのチームの導入も数えない", () => {
    expect(states(facts({ teams: [OWNER], installations: [{ team_id: "team_a", state: "suspended" }] }))?.[2]).toEqual(["github", "open", null]);
    expect(states(facts({ teams: [OWNER], installations: [{ team_id: "team_x", state: "active" }] }))?.[2]).toEqual(["github", "open", null]);
  });

  it("要件がそろうと最初のセッションへ進め、セッションがあれば残りは 0", () => {
    const ready = facts({ teams: [OWNER], installations: [{ team_id: "team_a", state: "active" }], machines: [machine()], auths: new Map([["mch_a", READY_AUTHS]]), homePassed: true });
    expect(setupProgress(ready)?.steps.find((s) => s.state === "open")?.id).toBe("session");
    expect(setupProgress({ ...ready, sessions: 1 })?.remaining).toBe(0);
  });

  it("動作環境の欠けたマシンだけなら、マシンの登録は済んでおらず、NDF の認証も進めない", () => {
    expect(states(facts({ teams: [OWNER], machines: [machine({ state: "suspended" })], auths: new Map([["mch_a", READY_AUTHS]]) }))?.slice(3, 5)).toEqual([
      ["machine", "open", null],
      ["auth", "blocked", "machine"],
    ]);
  });

  it("必須の認証の片方だけでは、NDF の認証は済んでいない", () => {
    const githubOnly: NdfAuths = { ...READY_AUTHS, statuses: READY_AUTHS.statuses.slice(0, 1) };
    expect(states(facts({ teams: [OWNER], machines: [machine()], auths: new Map([["mch_a", githubOnly]]) }))?.[4]).toEqual(["auth", "open", null]);
  });

  it("招待された人は、チームの作成と GitHub との接続を出さず、参加したチームを見せる", () => {
    const progress = setupProgress(facts({ teams: [MEMBER] }));
    expect(progress?.path).toBe("invited");
    expect(progress?.joined).toEqual(["globex"]);
    expect(progress?.steps.map((s) => [s.id, s.state, s.blockedBy ?? null])).toEqual([
      ["join", "done", null],
      ["machine", "open", null],
      ["auth", "blocked", "machine"],
      ["session", "blocked", "machine"],
    ]);
    expect(progress?.remaining).toBe(3);
  });

  it("チーム・マシン・セッションのどれかを読めていなければ、分からないまま案内しない", () => {
    expect(setupProgress(facts({ teams: null }))).toBeNull();
    expect(setupProgress(facts({ machines: null }))).toBeNull();
    expect(setupProgress(facts({ sessions: null }))).toBeNull();
  });
});

// ビギナーモード（#1708、beginner-mode.md の「セットアップ」）
describe("ビギナーモードのステップ", () => {
  const NONE = { account: false };
  const CONNECTED = [{ team_id: "team_a", state: "active" as const }];

  it("最初の 1 人は、ndf-home の代わりに GitHub のアカウントと最初のリポジトリを、App のインストールより先に進める", () => {
    expect(states(facts({ beginner: NONE }))).toEqual([
      ["team", "open", null],
      ["account", "open", null],
      ["repository", "blocked", "account"],
      ["github", "blocked", "team"],
      ["machine", "open", null],
      ["auth", "blocked", "machine"],
      ["session", "blocked", "team"],
    ]);
  });

  it("アカウントとリポジトリは本人の印で済み、接続が済めば印が無くても済んだと決まる", () => {
    const stateOf = (over: Partial<SetupFacts>) => states(facts({ teams: [OWNER], ...over }))?.slice(1, 4).map((s) => s?.[1]);
    expect(stateOf({ beginner: { account: true } })).toEqual(["done", "open", "blocked"]);
    expect(stateOf({ beginner: { account: true }, repositoryPassed: true })).toEqual(["done", "done", "open"]);
    expect(stateOf({ beginner: NONE, installations: CONNECTED })).toEqual(["done", "done", "done"]);
  });

  it("招待された人には、アカウント・マシン・NDF の認証・最初のセッションだけを出し、GitHub の認証が済めばアカウントも済む", () => {
    const invited = facts({ teams: [MEMBER], beginner: NONE });
    expect(setupProgress(invited)?.steps.map((s) => s.id)).toEqual(["account", "machine", "auth", "session"]);
    expect(setupProgress(invited)?.joined).toEqual(["globex"]);
    const githubOnly: NdfAuths = { ...READY_AUTHS, statuses: READY_AUTHS.statuses.slice(0, 1) };
    expect(states({ ...invited, machines: [machine()], auths: new Map([["mch_a", githubOnly]]) })?.map((s) => s[1])).toEqual(["done", "done", "open", "blocked"]);
  });

  it("開くのは 1 つだけで、GitHub の承認を待つ間は、進められる後のステップを選べる。待ちのステップは選べない", () => {
    const steps = setupProgress(facts({ teams: [OWNER], beginner: { account: true }, repositoryPassed: true }))!.steps;
    expect(currentStep(steps, null)).toBe("github");
    expect(currentStep(steps, "machine")).toBe("machine");
    expect(currentStep(steps, "session")).toBe("github");
    expect(currentStep([{ id: "session", state: "done" }], null)).toBeNull();
  });
});

describe("セットアップの途中か", () => {
  it("セッションが無く、終えた印も無ければ途中", () => {
    expect(setupActive(0, false)).toBe(true);
  });
  it("セッションがあれば途中でない", () => {
    expect(setupActive(2, false)).toBe(false);
  });
  it("印とセッションを読み終わる前は、途中と言わない", () => {
    expect(setupActive(0, undefined)).toBe(false);
    expect(setupActive(null, false)).toBe(false);
  });
  it("一度終えた後にマシンを外すと、セットアップへ戻さず、設定の「要対応」で出す", () => {
    // セッションはマシンと一緒に消える
    expect(setupActive(0, true)).toBe(false);
    expect(attentionOf({ teams: [OWNER], machines: [] }).map((a) => [a.tab, a.item])).toEqual([["machines", "register"]]);
  });
});

// 始まりの選択で、並びとステップの状態がどう変わるか（#3953）
describe("始まりを選んだときのステップ", () => {
  const ids = (over: Partial<SetupFacts>) => setupProgress(facts(over))?.steps.map((s) => s.id);

  it("「新しく作る」は最初のリポジトリのステップを GitHub との接続の前に足し、済むまで接続を待たせる。「今ある」は今の手順のまま", () => {
    expect(ids({ start: "new" })).toEqual(["team", "home", "repository", "github", "machine", "auth", "session"]);
    expect(ids({ start: "existing" })).toEqual(ids({}));
    const github = (over: Partial<SetupFacts>) => states(facts({ teams: [OWNER], start: "new", ...over }))?.find(([id]) => id === "github");
    expect(github({})).toEqual(["github", "blocked", "repository"]);
    expect(github({ repositoryPassed: true })).toEqual(["github", "open", null]);
  });

  it("参加したチームだけがある人は、選ぶまではそのチームで始め、選ぶと自分のチームを作る所から始める。参加したチームの名前は残る", () => {
    expect(ids({ teams: [MEMBER] })).toEqual(["join", "machine", "auth", "session"]);
    const own = setupProgress(facts({ teams: [MEMBER], start: "existing" }))!;
    expect(own.steps[0]).toEqual({ id: "team", state: "open" });
    expect(own.joined).toEqual(["globex"]);
  });
});

// 最初のセッションを 1 手で始める（#1542。fewer-actions.md の「セットアップ」の 14）
describe("最初のセッションの始め方", () => {
  const first = (over: Partial<FirstSessionFacts> = {}) =>
    firstSession({ projects: [], repositories: [], owned: ["team_a"], available: ["acme/web"], chosen: null, created: null, made: null, ...over });
  const PROJECT = { project_id: "prj_a", team_id: "team_b", name: "globex-web" };

  it("新しく作ったリポジトリは、前からあるプロジェクトで始めずに、そのプロジェクトを作って始める", () => {
    const repositories = [{ project_id: "prj_a", github_repo: "acme/web", primary: true }];
    const given = { projects: [PROJECT], repositories, available: ["acme/web", "acme/my-first-app"] };
    expect(first({ ...given, made: "acme/my-first-app" })).toMatchObject({ kind: "create", projectName: "my-first-app", repository: "acme/my-first-app" });
    // まだ使えるようになっていなければ、前からあるものを出す
    expect(first({ ...given, made: "acme/not-yet" })).toMatchObject({ kind: "start", projectId: "prj_a" });
  });

  it("プロジェクトが無ければ、結んだリポジトリの名前でプロジェクトを作って始める", () => {
    expect(first()).toEqual({ kind: "create", teamId: "team_a", projectName: "web", repository: "acme/web", candidates: ["acme/web"] });
  });

  it("リポジトリが 2 つ以上なら、選んだものをメインにする。候補に無い選択は先頭に戻す", () => {
    expect(first({ available: ["acme/web", "acme/api"], chosen: "acme/api" })).toMatchObject({ kind: "create", projectName: "api", repository: "acme/api" });
    expect(first({ available: ["acme/web", "acme/api"], chosen: "acme/gone" })).toMatchObject({ kind: "create", repository: "acme/web" });
  });

  it("セットアップで作ったプロジェクトがあれば、開始に失敗した後も作り直さず、それで始める", () => {
    const created = { projectId: "prj_new", teamId: "team_a", projectName: "web", repository: "acme/web" };
    expect(first({ created })).toEqual({ kind: "start", projectId: "prj_new", projectName: "web", repository: "acme/web" });
  });

  it("見られるプロジェクトがあれば（招待された人など）、作らずにメインのリポジトリで始める", () => {
    const repositories = [
      { project_id: "prj_a", github_repo: "globex/docs", primary: false },
      { project_id: "prj_a", github_repo: "globex/web", primary: true },
    ];
    expect(first({ owned: [], available: [], projects: [PROJECT], repositories })).toEqual({ kind: "start", projectId: "prj_a", projectName: "globex-web", repository: "globex/web" });
  });

  it("招待された人のチームにプロジェクトが無いか、持ち主に結んだリポジトリが無ければ、始められるものが無い", () => {
    expect(first({ owned: [], available: [] })).toEqual({ kind: "none" });
    expect(first({ available: [] })).toEqual({ kind: "none" });
  });
});
