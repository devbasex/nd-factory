import type { MachineNdfPull } from "@nd-factory/contracts/machine-endpoint";
import { describe, expect, it } from "vitest";
import type { CommandResult } from "../src/command.ts";
import { createNdfSettingPulls } from "../src/ndf-setting-pulls.ts";

// ndf設定のリポジトリの変更を受け取り、一時のコンテナで Pull Request にして結果を返す（docs/nd-factory/detail/ndf-settings.md）。キーと値は作り物

const TEAM = "team_01890a5d-ac96-774b-bcce-0000000000e1" as const;
const ID = "nsc_01890a5d-ac96-774b-bcce-0000000000a1" as const;
const SECRET = `ghp_${"A1b2".repeat(9)}`;
const definition = (key: string, over: object = {}) => ({ kind: "setting-definition", key, type: "integer", description: key, scopes: ["pc", "repo"], class: "normal", settable: true, pending: false, maximum: 9, ...over });
const answer = (items: object[]): CommandResult => ({ code: 0, stdout: JSON.stringify({ items, metrics: { format: 1, ndf_version: "12.4.2" } }), stderr: "" });
const said = (state: string, number: number | null = null, conflicts: object[] = []): CommandResult => ({ code: 0, stdout: `warning\n${JSON.stringify({ state, number, conflicts })}\n`, stderr: "" });
const fails = (code: number, stderr = ""): CommandResult => ({ code, stdout: "", stderr });
const pull = (over: Partial<MachineNdfPull> = {}): MachineNdfPull => ({ change_id: ID, team_id: TEAM, repository: "acme/web", number: null, changes: [{ key: "sample.limit", value: "8", expected: "5" }], ...over });

const setup = (reply: CommandResult | Error) => {
  const at = { ms: 1_000_000 };
  const calls: { command: string; input: string | undefined }[] = [];
  const state = { reply };
  const pulls = createNdfSettingPulls({
    docker: async (args, opts) => {
      calls.push({ command: args.join(" "), input: opts?.input });
      if (state.reply instanceof Error) throw state.reply;
      return state.reply;
    },
    argsOf: async () => (command) => command,
    runner: async () => async (command) => (command === "schema" ? answer([definition("sample.limit"), definition("sample.hook", { class: "command" }), definition("sample.pc", { scopes: ["pc"] }), definition("sample.map", { type: "object", maximum: undefined })]) : answer([])),
    now: () => at.ms,
    onResult: () => undefined,
    onProblem: () => undefined,
  });
  const accept = (list: MachineNdfPull[], teams: string[] = [TEAM]) => pulls.accept({ enabled_team_ids: teams as (typeof TEAM)[], pulls: list });
  return { at, calls, state, pulls, accept };
};

describe("createNdfSettingPulls", () => {
  it("変更をまとめて 1 回で渡し、番号を返す。送り終えるまで、同じ変更を二重に打たない", async () => {
    const s = setup(said("open", 42));
    await s.accept([pull()]);
    await s.accept([pull()]);
    expect(s.calls).toEqual([{ command: "settings-pull acme/web nd-factory/ndf-settings-0000000000a1", input: JSON.stringify({ changes: pull().changes }) }]);
    const results = s.pulls.results();
    expect(results).toEqual([{ change_id: ID, state: "open", number: 42, conflicts: [], problem: null, text: "" }]);
    s.pulls.sent(results);
    expect(s.pulls.results()).toEqual([]);
  });

  it(".ndf/ の用意は、定義を読まずに settings-prepare で打つ。失敗の理由の秘密の形は伏せる", async () => {
    const s = setup(said("open", 42));
    await s.accept([pull({ changes: [], prepare: true })]);
    expect(s.calls.map((c) => c.command)).toEqual(["settings-prepare acme/web nd-factory/ndf-prepare-0000000000a1"]);
    expect(s.pulls.results()).toMatchObject([{ change_id: ID, state: "open", number: 42 }]);
    const refused = setup(fails(21, `測れない ${SECRET}`));
    await refused.accept([pull({ changes: [], prepare: true })]);
    expect(refused.pulls.results()).toMatchObject([{ state: "failed", problem: "setting_refused" }]);
    expect(JSON.stringify(refused.pulls.results())).not.toContain(SECRET);
  });

  it("番号のある変更は、状態だけを読む。読めなければ結果を出さない", async () => {
    const s = setup(said("merged", 42));
    await s.accept([pull({ number: 42, changes: [] })]);
    expect(s.calls[0]?.command).toBe("settings-pull-state acme/web 42");
    expect(s.pulls.results()).toMatchObject([{ state: "merged", number: 42 }]);
    const unread = setup(fails(1, "network"));
    await unread.accept([pull({ number: 42, changes: [] })]);
    expect(unread.pulls.results()).toEqual([]);
  });

  it("宛て先の値が違えば今の値を返す。秘密の形は伏せる", async () => {
    const s = setup(said("conflict", null, [{ key: "sample.limit", current: "7" }, { key: "sample.pc", current: JSON.stringify(SECRET) }]));
    await s.accept([pull()]);
    expect(s.pulls.results()).toMatchObject([{ state: "conflict", conflicts: [{ key: "sample.limit", current: "7" }, { key: "sample.pc" }] }]);
    expect(JSON.stringify(s.pulls.results())).not.toContain(SECRET);
  });

  it("プロジェクトの Dockerfile の変更を、ndf設定の変更と一緒に渡す。宛て先の中身が違えば、その中身を返す", async () => {
    const dockerfile = { content: "FROM ${ND_SESSION_IMAGE}\nRUN apt-get install -y graphviz\n", expected: null };
    const current = "FROM ${ND_SESSION_IMAGE}\n";
    const s = setup({ code: 0, stdout: JSON.stringify({ state: "conflict", number: null, conflicts: [], dockerfile_conflict: { current } }), stderr: "" });
    await s.accept([pull({ changes: [], dockerfile })]);
    expect(s.calls).toEqual([{ command: "settings-pull acme/web nd-factory/ndf-settings-0000000000a1", input: JSON.stringify({ changes: [], dockerfile }) }]);
    expect(s.pulls.results()).toEqual([{ change_id: ID, state: "conflict", number: null, conflicts: [], dockerfile_conflict: { current }, problem: null, text: "" }]);
  });

  it.each([
    ["共通のイメージでない FROM の Dockerfile", pull({ changes: [], dockerfile: { content: "FROM alpine\n", expected: null } }), [TEAM], "setting_refused"],
    ["使用しないチーム", pull(), [], "repo_not_allowed"],
    ["実行を決めるキー", pull({ changes: [{ key: "sample.hook", value: "1", expected: null }] }), [TEAM], "setting_refused"],
    ["リポジトリに置けないキー", pull({ changes: [{ key: "sample.pc", value: "1", expected: null }] }), [TEAM], "setting_refused"],
    ["値がオブジェクトのキー", pull({ changes: [{ key: "sample.map", value: '{"acme/api":{}}', expected: null }] }), [TEAM], "setting_refused"],
    ["範囲の外の値", pull({ changes: [{ key: "sample.limit", value: "10", expected: null }] }), [TEAM], "setting_refused"],
  ])("サーバーから届いても、%sの変更は打たない", async (_name, given, teams, problem) => {
    const s = setup(said("open", 42));
    await s.accept([given], teams);
    expect([s.calls, s.pulls.results()]).toMatchObject([[], [{ state: "failed", problem }]]);
  });

  it.each([
    [10, "github_login_required"],
    [11, "repo_not_writable"],
    [12, "clone_failed"],
    [20, "push_refused"],
    [21, "setting_refused"],
    [22, "pull_request_failed"],
    [1, "pull_request_failed"],
  ])("終了コード %d は %s として、理由を伏せて返す", async (code, problem) => {
    const s = setup(fails(code, "断られた\n"));
    await s.accept([pull()]);
    expect(s.pulls.results()).toMatchObject([{ state: "failed", problem, text: "断られた" }]);
    const secret = setup(fails(code, `断られた ${SECRET}`));
    await secret.accept([pull()]);
    expect(JSON.stringify(secret.pulls.results())).not.toContain(SECRET);
  });

  it.each([[fails(19)], [fails(125)], [new Error("ETIMEDOUT")]])("今だけ打てなければ結果を出さず、1 分たって渡し直されたら試し直す", async (reply) => {
    const s = setup(reply);
    await s.accept([pull()]);
    await s.accept([pull()]);
    expect([s.calls.length, s.pulls.results()]).toEqual([1, []]);
    s.at.ms += 60_000;
    s.state.reply = said("open", 42);
    await s.accept([pull()]);
    expect(s.pulls.results()).toMatchObject([{ state: "open" }]);
  });
});
