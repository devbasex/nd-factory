import { describe, expect, it } from "vitest";

import { failureText, issueTitle, notify, scopeLine, type Failure, type GhResult, type GhRun } from "../checks/src/ci-schedule.ts";

// main の定期の全体の ci の手順の単体テスト（#1824）。偽の gh だけを使い、子プロセスを起こさず GitHub に触れない

const REPO = "acme/nd-factory";
const SHA = "c".repeat(40);
const PREVIOUS = "a".repeat(40);
const FAILURE: Failure = { repo: REPO, runId: "4242", sha: SHA, branch: "main", server: "https://github.com" };

type Route = { match: (args: readonly string[]) => boolean; answer: GhResult };

/** 引数に合う答えを返す偽の gh。呼ばれた引数を `calls` に残し、合う答えが無い呼び出しは失敗にする */
function fakeGh(routes: Route[]): { gh: GhRun; calls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  const gh: GhRun = (args) => {
    calls.push(args);
    return routes.find((route) => route.match(args))?.answer ?? { status: 1, stdout: "" };
  };
  return { gh, calls };
}

const ok = (value: unknown): GhResult => ({ status: 0, stdout: JSON.stringify(value) });
const has = (part: string) => (args: readonly string[]) => args.some((arg) => arg.includes(part));
const runsOf = (...runs: { event: string; head_sha: string }[]) => ok({ workflow_runs: runs });

const JOBS: Route = {
  match: has("/actions/runs/4242/jobs"),
  answer: ok({ jobs: [{ name: "check", conclusion: "failure" }, { name: "e2e-shard (3)", conclusion: "failure" }, { name: "synth", conclusion: "success" }, { name: "e2e", conclusion: "skipped" }] }),
};
const PREVIOUS_RUNS: Route = {
  match: has("runs?branch=main&status=success"),
  answer: runsOf({ event: "pull_request", head_sha: "f".repeat(40) }, { event: "schedule", head_sha: PREVIOUS }, { event: "workflow_dispatch", head_sha: "b".repeat(40) }),
};

describe("scopeLine", () => {
  it("そのコミットで定期か手動の全体の回が成功していれば full=false で、残りのジョブを流さない", () => {
    const { gh, calls } = fakeGh([{ match: has(`head_sha=${SHA}`), answer: runsOf({ event: "workflow_dispatch", head_sha: SHA }) }]);
    expect(scopeLine(gh, REPO, SHA)).toBe("full=false");
    expect(calls).toEqual([["api", `repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${SHA}&status=success&per_page=100`]]);
  });

  it("成功した回が Pull Request か main への push だけなら、全体の回と数えず full=true", () => {
    const { gh } = fakeGh([{ match: has(`head_sha=${SHA}`), answer: runsOf({ event: "pull_request", head_sha: SHA }, { event: "push", head_sha: SHA }) }]);
    expect(scopeLine(gh, REPO, SHA)).toBe("full=true");
  });

  it("gh が失敗したら例外にする（ジョブが落ち、残りのジョブは流す側に倒れる）", () => {
    expect(() => scopeLine(fakeGh([]).gh, REPO, SHA)).toThrow("終了コード 1");
  });
});

describe("notify", () => {
  it("同じ題の開いた Issue が無ければ、落ちたジョブ・実行の URL・コミットの範囲を書いた Issue を起こす", () => {
    const { gh, calls } = fakeGh([
      JOBS,
      PREVIOUS_RUNS,
      { match: has("search/issues"), answer: ok({ items: [] }) },
      { match: (args) => args.includes(`repos/${REPO}/issues`), answer: ok({ number: 77 }) },
    ]);
    expect(notify(gh, FAILURE)).toBe("issue #77");
    const created = calls.find((args) => args.includes(`repos/${REPO}/issues`)) ?? [];
    expect(created).toContain(`title=${issueTitle("main")}`);
    const body = created.find((arg) => arg.startsWith("body=")) ?? "";
    expect(body).toContain("- check（failure）\n- e2e-shard (3)（failure）\n");
    expect(body).not.toContain("- synth");
    expect(body).toContain(`https://github.com/${REPO}/actions/runs/4242`);
    expect(body).toContain(`${PREVIOUS}..${SHA}（https://github.com/${REPO}/compare/${PREVIOUS}...${SHA}）`);
  });

  it("時間切れか取り消しのジョブも、名前に結論を添えて書く。成功・飛ばした・まだ終わっていないジョブは書かない", () => {
    const { gh, calls } = fakeGh([
      {
        match: has("/actions/runs/4242/jobs"),
        answer: ok({
          jobs: [
            { name: "e2e-shard (8)", conclusion: "cancelled" },
            { name: "synth", conclusion: "timed_out" },
            { name: "e2e", conclusion: "failure" },
            { name: "check", conclusion: "success" },
            { name: "leak-check", conclusion: "skipped" },
            { name: "schedule-notify", conclusion: null },
          ],
        }),
      },
      PREVIOUS_RUNS,
      { match: has("search/issues"), answer: ok({ items: [] }) },
      { match: (args) => args.includes(`repos/${REPO}/issues`), answer: ok({ number: 77 }) },
    ]);
    notify(gh, FAILURE);
    const body = calls.flat().find((arg) => arg.startsWith("body=")) ?? "";
    expect(body.split("\n").filter((line) => line.startsWith("- "))).toEqual(["- e2e-shard (8)（cancelled）", "- synth（timed_out）", "- e2e（failure）"]);
  });

  it("同じ題の開いた Issue があれば、Issue を起こさずコメントを足す", () => {
    const { gh, calls } = fakeGh([
      JOBS,
      PREVIOUS_RUNS,
      { match: has("search/issues"), answer: ok({ items: [{ number: 12, title: issueTitle("main"), author_association: "OWNER" }] }) },
      { match: has(`repos/${REPO}/issues/12/comments`), answer: ok({ id: 1 }) },
    ]);
    expect(notify(gh, FAILURE)).toBe("comment #12");
    expect(calls.some((args) => args.includes(`repos/${REPO}/issues`))).toBe(false);
  });

  it("題が部分だけ合う Issue・Pull Request・外の人が作った Issue は使い回さず、Actions が起こした Issue は使い回す", () => {
    const title = issueTitle("main");
    const { gh } = fakeGh([
      JOBS,
      PREVIOUS_RUNS,
      {
        match: has("search/issues"),
        answer: ok({
          items: [
            { number: 1, title: `${title}（古い）`, author_association: "OWNER" },
            { number: 2, title, author_association: "OWNER", pull_request: {} },
            { number: 3, title, author_association: "NONE", user: { login: "someone" } },
            { number: 4, title, author_association: "NONE", user: { login: "github-actions[bot]" } },
          ],
        }),
      },
      { match: has(`repos/${REPO}/issues/4/comments`), answer: ok({ id: 1 }) },
    ]);
    expect(notify(gh, FAILURE)).toBe("comment #4");
  });

  it("題は NDF の ndf supervisor が定期実行で落ちたチェックに使う題と同じ（同じ失敗で Issue を 2 件にしない）", () => {
    // 出典: NDF の src/ndf/domains/queue/observe.py の _note_loose の題
    expect(issueTitle("main")).toBe("デフォルトブランチ main の必須でないチェックが落ちている");
  });

  it.each([
    ["無い", runsOf(), "前に成功した全体の回が見つからない"],
    ["同じコミット", runsOf({ event: "schedule", head_sha: SHA }), "前に成功した全体の回と同じコミット"],
  ])("前に成功した全体の回が%sなら、範囲にそう書く", (_label, previous, expected) => {
    const { gh, calls } = fakeGh([
      JOBS,
      { match: has("runs?branch=main"), answer: previous },
      { match: has("search/issues"), answer: ok({ items: [] }) },
      { match: (args) => args.includes(`repos/${REPO}/issues`), answer: ok({ number: 5 }) },
    ]);
    notify(gh, FAILURE);
    expect(calls.flat().find((arg) => arg.startsWith("body="))).toContain(expected);
  });

  it("gh が失敗したら例外にし、知らせたことにしない", () => {
    expect(() => notify(fakeGh([JOBS, PREVIOUS_RUNS]).gh, FAILURE)).toThrow("終了コード 1");
  });
});

describe("failureText", () => {
  it("落ちたジョブを読めなかったときも、実行の URL を書く", () => {
    const text = failureText(FAILURE, [], "範囲");
    expect(text).toContain("落ちたジョブを読めなかった");
    expect(text).toContain("/actions/runs/4242");
  });
});
