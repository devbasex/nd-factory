import { describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import type { NdfAuths } from "../src/screens/me-ndf-auths.tsx";
import { attentionOf } from "../src/screens/settings/attention.ts";
import { type SetupFacts, setupActive, setupProgress } from "../src/screens/setup/setup-steps.ts";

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

const facts = (over: Partial<SetupFacts> = {}): SetupFacts => ({ teams: [], installations: [], machines: [], auths: new Map(), sessions: 0, ...over });
const states = (f: SetupFacts) => setupProgress(f)?.steps.map((s) => [s.id, s.state, s.blockedBy ?? null]);

describe("ステップの状態", () => {
  it("最初の 1 人は 5 つのステップで、何も無ければチームの作成とマシンの登録から進められる", () => {
    expect(states(facts())).toEqual([
      ["team", "open", null],
      ["github", "blocked", "team"],
      ["machine", "open", null],
      ["auth", "blocked", "machine"],
      ["session", "blocked", "team"],
    ]);
    expect(setupProgress(facts())?.remaining).toBe(5);
  });

  it("GitHub の承認待ち（導入がまだ無い）の間も、マシンの登録と NDF の認証へは進め、最初のセッションは GitHub を待つ", () => {
    const waiting = facts({ teams: [OWNER], installations: [], machines: [machine()] });
    expect(states(waiting)).toEqual([
      ["team", "done", null],
      ["github", "open", null],
      ["machine", "done", null],
      ["auth", "open", null],
      ["session", "blocked", "github"],
    ]);
    const authed = facts({ teams: [OWNER], installations: [], machines: [machine()], auths: new Map([["mch_a", READY_AUTHS]]) });
    expect(states(authed)?.at(-1)).toEqual(["session", "blocked", "github"]);
    expect(setupProgress(authed)?.remaining).toBe(2);
  });

  it("止まった導入は済んだと数えない。ほかのチームの導入も数えない", () => {
    expect(states(facts({ teams: [OWNER], installations: [{ team_id: "team_a", state: "suspended" }] }))?.[1]).toEqual(["github", "open", null]);
    expect(states(facts({ teams: [OWNER], installations: [{ team_id: "team_x", state: "active" }] }))?.[1]).toEqual(["github", "open", null]);
  });

  it("要件がそろうと最初のセッションへ進め、セッションがあれば残りは 0", () => {
    const ready = facts({ teams: [OWNER], installations: [{ team_id: "team_a", state: "active" }], machines: [machine()], auths: new Map([["mch_a", READY_AUTHS]]) });
    expect(setupProgress(ready)?.steps.find((s) => s.state === "open")?.id).toBe("session");
    expect(setupProgress({ ...ready, sessions: 1 })?.remaining).toBe(0);
  });

  it("動作環境の欠けたマシンだけなら、マシンの登録は済んでおらず、NDF の認証も進めない", () => {
    expect(states(facts({ teams: [OWNER], machines: [machine({ state: "suspended" })], auths: new Map([["mch_a", READY_AUTHS]]) }))?.slice(2, 4)).toEqual([
      ["machine", "open", null],
      ["auth", "blocked", "machine"],
    ]);
  });

  it("必須の認証の片方だけでは、NDF の認証は済んでいない", () => {
    const githubOnly: NdfAuths = { ...READY_AUTHS, statuses: READY_AUTHS.statuses.slice(0, 1) };
    expect(states(facts({ teams: [OWNER], machines: [machine()], auths: new Map([["mch_a", githubOnly]]) }))?.[3]).toEqual(["auth", "open", null]);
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
