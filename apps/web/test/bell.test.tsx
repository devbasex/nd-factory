import { afterEach, describe, expect, it } from "vitest";
import type { ListRow } from "../src/app/operations.ts";
import { Bell } from "../src/screens/frame/bell.tsx";
import { type BellItem, bellItems, type BellSource, blocksConversation, withAttention } from "../src/screens/frame/bell-items.ts";
import { withGivenName } from "../src/screens/local/group-sessions.ts";
import { byState, listSessions, teamChoices } from "../src/screens/local/session-list.ts";
import { click, render, unmountAll } from "./support/render.tsx";

// ヘッダーのベル: 自分の対応を待つもの（承認・質問・再ログイン）の決め方と描き方

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type ApprovalRow = ListRow<"approvals.list">;
type ContainerRow = ListRow<"session_containers.list">;

afterEach(unmountAll);

const AT = "2026-01-02T12:00:00.000Z";
const NOW = Date.parse(AT);
const PC = "mch_00000000-0000-4000-8000-000000000001";
const OTHER_PC = "mch_00000000-0000-4000-8000-000000000002";
const machine = (id: string, name: string, input = true) => ({ machine_id: id, name, state: "online", paused: false, places: [], dev_container_input: input }) as unknown as MachineRow;
const session = (id: string, kind: NonNullable<SessionRow["state"]>["kind"], over: Partial<SessionRow> = {}) =>
  ({
    machine_id: PC,
    container_id: "dev-0",
    place: { name: "dev-0" },
    place_state: "running",
    session_id: id,
    agent_id: null,
    name: id,
    role: "organizer",
    started_at: AT,
    last_chunk_at: AT,
    status: { schema: 1, workspace: { repository: "acme/web" } },
    state: { kind, at: AT },
    ...over,
  }) as unknown as SessionRow;
const approval = (id: string, over: Partial<ApprovalRow> = {}) =>
  ({
    approval_id: id,
    gate: "design",
    project_id: "prj_a",
    organizer_id: null,
    organizer_title: null,
    issues: [],
    title: `題 ${id}`,
    state: "waiting",
    waiting_since: "2026-01-02T10:00:00.000Z",
    version: 1,
    place: { machine_id: PC, container_id: "dev-0", repository: "acme/web" },
    ...over,
  }) as unknown as ApprovalRow;
const container = (id: string, over: Partial<ContainerRow> = {}) =>
  ({
    machine_id: PC,
    session_id: id,
    project_id: "prj_a",
    repository: "acme/api",
    branch: null,
    state: "failed",
    step: "claude",
    problem: { code: "claude_login_required", text: "claude login" },
    unsaved: null,
    created_at: AT,
    updated_at: "2026-01-02T09:00:00.000Z",
    ...over,
  }) as unknown as ContainerRow;

const TEAMS = [{ team_id: "team_a" }];
const PROJECTS = [
  { project_id: "prj_a", team_id: "team_a" },
  // 席を失ったチームのプロジェクト
  { project_id: "prj_x", team_id: "team_x" },
];
const MACHINES = [machine(PC, "acme-pc")];

function sourceOf(sessions: SessionRow[], over: Partial<BellSource> = {}): BellSource {
  return { rows: listSessions({ machines: MACHINES, sessions, now: NOW }), machines: MACHINES, containers: [], failures: [], asking: [], settled: [], approvals: [], teams: TEAMS, projects: PROJECTS, now: NOW, ...over };
}

describe("ベルに並べるもの", () => {
  it("承認・質問・失敗・再ログインを、待ち始めた古い順に並べ、それぞれの場所を開く", () => {
    const items = bellItems(
      sourceOf([session("work", "working"), session("ask", "asking", { container_id: "dev-1", place: { name: "dev-1" } })], {
        approvals: [approval("apr_1")],
        containers: [container("ses_1"), container("ses_2", { problem: { code: "clone_failed", text: "" } })],
      }),
    )!;
    expect(items.map((item) => [item.kind, item.title, item.session, item.machine, item.since, item.to])).toEqual([
      ["login", null, "acme/api", "acme-pc", "2026-01-02T09:00:00.000Z", `/m/${PC}/c/ses_1/sessions/ses_1`],
      ["approval", "題 apr_1", "work", "acme-pc", "2026-01-02T10:00:00.000Z", `/m/${PC}/c/dev-0/sessions/work?panel=approval&id=apr_1`],
      ["question", null, "ask", "acme-pc", null, `/m/${PC}/c/dev-1/sessions/ask`],
    ]);
  });

  it("人が変えたセッションの名前を、自動のタイトルより先に出す。承認待ちの一覧も同じ項目を使う（#989）", () => {
    const SES = "ses_00000000-0000-4000-8000-0000000000e1";
    const asked = session("ask", "asking", { container_id: SES, place: { name: "web" }, title: "自動のタイトル" } as never);
    const named = [container(SES, { state: "running", step: null, problem: null, name: "ログインの改善" } as never)];
    const shown = (containers: ContainerRow[]) =>
      bellItems(sourceOf([withGivenName(asked, containers)], { containers, approvals: [approval("apr_1", { place: { machine_id: PC, container_id: SES, repository: "acme/web" } } as never)] }))!.map((item) => [item.kind, item.session]);
    expect(shown(named)).toEqual([["approval", "ログインの改善"], ["question", "ログインの改善"]]);
    // 自動に戻すと、nd ランタイムのタイトルに戻る
    expect(shown([{ ...named[0]!, name: null }])).toEqual([["approval", "自動のタイトル"], ["question", "自動のタイトル"]]);
  });

  it("端末の許可とブラウザーでの承認を並べ、期限の切れた承認と `ndf run` の会話の印は並べない（#763）", () => {
    const waiting = (id: string, over: object, role = "organizer") => session(id, "waiting", { role, state: { kind: "waiting", at: AT, ...over } } as never);
    const login = (expires_at: string) => ({ browser_approval: { command: "gh auth refresh", url: "https://github.com/login/device", code: "ABCD-1234", expires_at } });
    const source = sourceOf([
      waiting("menu", { terminal_waiting: true }),
      waiting("login", login("2026-01-02T12:10:00.000Z")),
      waiting("expired", login("2026-01-02T11:59:00.000Z")),
      waiting("run", { terminal_waiting: true, ...login("2026-01-02T12:10:00.000Z") }, "conductor"),
    ]);
    const items = bellItems(source)!;
    expect(items.map((item) => [item.kind, item.session, item.title]).sort()).toEqual([
      ["browser", "login", "gh auth refresh"],
      ["permission", "menu", null],
    ]);
    const rows = withAttention(source.rows, items);
    expect(rows.filter((row) => row.state === "attention").map((row) => row.row.session_id).sort()).toEqual(["login", "menu"]);
  });

  it("待ち始めた時刻は、ハートビートが届いても動かず、待ちの長い順に並ぶ。時刻の無い会話は null にして最後に並べる（#829）", () => {
    const question = (iso: string) => `${"0123456789abcdef".repeat(2)}-${Date.parse(iso)}`;
    const [asked, started, found] = ["2026-01-02T10:40:00.000Z", "2026-01-02T11:00:00.000Z", "2026-01-02T11:30:00.000Z"];
    const login = { command: "gh auth refresh", url: "https://github.com/login/device", code: "ABCD-1234", expires_at: "2026-01-02T13:00:00.000Z" };
    const itemsAt = (at: string) =>
      bellItems(
        sourceOf([
          session("old", "waiting", { state: { kind: "waiting", at, terminal_waiting: true, browser_approval: login } }),
          session("menu", "waiting", { state: { kind: "waiting", at, terminal_waiting: true, terminal_waiting_since: found } }),
          session("login", "waiting", { state: { kind: "waiting", at, browser_approval: { ...login, since: started } } }),
          session("ask", "asking", { state: { kind: "asking", at }, open_questions: [question("2026-01-02T11:50:00.000Z"), question(asked)] }),
        ]),
      )!.map((item) => [item.session, item.kind, item.since]);
    const expected = [
      ["ask", "question", asked],
      ["login", "browser", started],
      ["menu", "permission", found],
      ["old", "permission", null],
      ["old", "browser", null],
    ];
    expect(itemsAt("2026-01-02T11:59:00.000Z")).toEqual(expected);
    expect(itemsAt("2026-01-02T12:00:00.000Z")).toEqual(expected);
  });

  it("`ndf ask` の質問は依頼の行 1 つにし、会話の標準の質問とは重ねない。会話を止めるのは標準の質問・許可・ブラウザーでの承認だけ（#763）", () => {
    const items = bellItems(
      sourceOf([session("asked", "asking", { container_id: "dev-1", place: { name: "dev" } } as never), session("std", "asking", { open_questions: ["q_1"] } as never)], {
        approvals: [approval("apr_ask", { gate: "ask", place: { machine_id: PC, container_id: "dev-1", repository: "acme/web" } } as never)],
      }),
    )!;
    expect(items.map((item) => [item.kind, item.session, item.about.type, blocksConversation(item)])).toEqual([
      ["question", "asked", "approval", false],
      ["question", "std", "question", true],
    ]);
  });

  it("キューで失敗した Issue を、そのセッションの会話に結び付けて並べる（#763）", () => {
    const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" } } as never);
    const failure = { machine_id: PC, session_id: "ses_1", repo: "acme/web", name: "#7", title: "絞り込み", issue: 7, reason: "テストが落ちた", interrupted: null, step: null, since: AT, run: { updatedAt: AT, stepId: null, reason: "テストが落ちた" }, item: null } as BellSource["failures"][number];
    const [item, ...rest] = bellItems(sourceOf([own], { failures: [failure], containers: [container("ses_1", { state: "running", problem: null })] }))!;
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ kind: "failure", session: "web", about: { type: "failure", reason: "テストが落ちた" } });
    expect(item?.to).toContain("panel=run");
  });

  it("一覧から削除した実行を並べず、もう一度動いて止まる（最終更新が進む）とまた並べる。ほかのリポジトリの実行は操作できない（#865）", () => {
    const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" } } as never);
    const failure = { machine_id: PC, session_id: "ses_1", repo: "web", name: "#7", title: null, issue: 7, reason: null, interrupted: "lost", step: "検査", since: AT, run: { updatedAt: AT, stepId: "check", reason: null }, item: null, continueProblem: "tmux" } as BellSource["failures"][number];
    const items = (failures: BellSource["failures"], until: string | null) =>
      bellItems(sourceOf([own], { failures, containers: [container("ses_1", { repository: "acme/web", state: "running", problem: null, dismissed_runs: until === null ? [] : [{ issue: 7, until }] })] }))!.map((item) => item.about);
    expect(items([failure], null)).toEqual([{ type: "interrupted", cause: "lost", continueProblem: "tmux", run: { issue: 7, updatedAt: AT, step: "検査", stepId: "check", reason: null }, item: null }]);
    expect(items([failure], AT)).toEqual([]);
    expect(items([{ ...failure, issue: 8, name: "#8" }], AT)).toHaveLength(1);
    expect(items([{ ...failure, run: { ...failure.run!, updatedAt: "2026-01-02T12:30:00.000Z" } }], AT)).toHaveLength(1);
    expect(items([{ ...failure, repo: "other" }], AT)).toMatchObject([{ run: null }]);
  });

  it("実行の無いリリースの失敗は、失敗した時刻を持ち、対処済みにするとベルから外れる。理由の違う新しい失敗は、また並ぶ（#974）", () => {
    const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" } } as never);
    const failed = "2026-01-02T09:30:00.000Z";
    const release = {
      machine_id: PC, session_id: "ses_1", repo: "web", name: "patch", title: null, issue: null, reason: "本番のブランチを戻す PR が衝突した", interrupted: null, step: null, since: failed, run: null,
      item: { repo: "web", name: "patch", reason: "本番のブランチを戻す PR が衝突した" }, continueProblem: null,
    } as BellSource["failures"][number];
    const items = (failures: BellSource["failures"], dismissed: { repo: string; name: string; reason: string | null }[]) =>
      bellItems(sourceOf([own], { failures, containers: [container("ses_1", { repository: "acme/web", state: "running", problem: null, dismissed_items: dismissed })] }))!;
    expect(items([release], [])).toMatchObject([{ kind: "failure", since: failed, about: { type: "failure", run: null, item: { repo: "web", name: "patch" } } }]);
    const done = [{ repo: "web", name: "patch", reason: "本番のブランチを戻す PR が衝突した" }];
    expect(items([release], done)).toEqual([]);
    const next = { ...release, reason: "検査が落ちた", item: { repo: "web", name: "patch", reason: "検査が落ちた" } };
    expect(items([next], done)).toHaveLength(1);
  });

  it("止まったコンテナの中断した実行も並べるが、会話の一覧の行は停止中のままにする（#865）", () => {
    const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" }, place_state: "stopped" } as never);
    const failure = { machine_id: PC, session_id: "ses_1", repo: "web", name: "#7", title: null, issue: 7, reason: null, interrupted: "stop", step: null, since: AT, run: { updatedAt: AT, stepId: null, reason: null }, item: null } as BellSource["failures"][number];
    const source = sourceOf([own], { failures: [failure], containers: [container("ses_1", { repository: "acme/web", state: "stopped", problem: null })] });
    const items = bellItems(source)!;
    expect(items).toMatchObject([{ kind: "interrupted", session: "web" }]);
    expect(withAttention(source.rows, items)).toEqual(source.rows);
  });

  it("会話の残っていない承認は、通知と同じく承認資料だけの画面を開く", () => {
    const [item] = bellItems(sourceOf([], { approvals: [approval("apr_1")] }))!;
    expect(item?.to).toBe("/p/prj_a/approvals/apr_1");
    expect(item?.sessionKey).toBeNull();
  });

  it("答えた承認と、ほかの人のマシンの承認は並べない", () => {
    const items = bellItems(
      sourceOf([session("work", "working")], {
        approvals: [approval("apr_done", { state: "answered" } as never), approval("apr_other", { place: { machine_id: OTHER_PC, container_id: "dev-0", repository: "acme/web" } }), approval("apr_none", { place: null })],
      }),
    );
    expect(items).toEqual([]);
  });

  it("承認かチームが読めていなければ null にし、0 件と見せない", () => {
    expect(bellItems(sourceOf([session("ask", "asking")], { approvals: null }))).toBeNull();
    expect(bellItems(sourceOf([session("ask", "asking")], { teams: null }))).toBeNull();
  });
});

// NOTE: 現状固定（#801 のリファクタリングの前に、ベルの行の鍵と結び付く一覧の行、重ねて読んだ承認、結び付かない失敗と再ログインを固定する）。根拠は仕様でなく今の出力
describe("ベルの行の鍵と結び付け（現状固定）", () => {
  const failure = (over: Partial<BellSource["failures"][number]> = {}) =>
    ({ machine_id: PC, session_id: "dev-0", repo: "acme/web", name: "#7", title: null, issue: 7, reason: "落ちた", interrupted: null, step: null, since: "2026-01-02T11:00:00.000Z", run: { updatedAt: "2026-01-02T11:00:00.000Z", stepId: null, reason: "落ちた" }, item: null, ...over }) as BellSource["failures"][number];

  it("重ねて読んだ承認は 1 つにし、会話の無い失敗とほかの人のマシンの再ログインは並べない。鍵と結び付く一覧の行を持つ", () => {
    const items = bellItems(
      sourceOf([session("work", "working"), session("ask", "asking")], {
        approvals: [approval("apr_1"), approval("apr_1")],
        failures: [failure(), failure({ session_id: "ses_9" }), failure({ machine_id: OTHER_PC })],
        containers: [container("ses_1"), container("ses_2", { machine_id: OTHER_PC }), container("ses_3", { state: "running" })],
      }),
    )!;
    expect(items.map((item) => [item.kind, item.key, item.sessionKey])).toEqual([
      ["login", `login:${PC}/ses_1`, null],
      ["approval", "approval:apr_1", `${PC}/dev-0/ask`],
      ["failure", `failure:${PC}/dev-0/acme/web#7`, `${PC}/dev-0/ask`],
      ["question", `question:${PC}/dev-0/ask`, `${PC}/dev-0/ask`],
    ]);
  });
});

describe("席を失ったチーム", () => {
  it("席の無いチームの承認・コンテナの再ログイン・コンテナの会話の質問は出さない", () => {
    const lostSession = session("lost", "asking", { container_id: "ses_lost", place: { name: "lost" } } as never);
    const items = bellItems(
      sourceOf([lostSession, session("mine", "asking")], {
        approvals: [approval("apr_lost", { project_id: "prj_x" }), approval("apr_gone", { project_id: "prj_unknown" })],
        containers: [container("ses_lost", { project_id: "prj_x", state: "running", problem: null }), container("ses_x", { project_id: "prj_x" })],
      }),
    )!;
    expect(items.map((item) => item.key)).toEqual([`question:${PC}/dev-0/mine`]);
  });

  it("席を失ったチームの問いは、一覧でも要対応に数えない", () => {
    const lostSession = session("lost", "asking", { container_id: "ses_lost", place: { name: "lost" } } as never);
    const source = sourceOf([lostSession], { containers: [container("ses_lost", { project_id: "prj_x", state: "running", problem: null })] });
    const rows = withAttention(source.rows, bellItems(source));
    expect(rows.map((row) => [row.row.session_id, row.state])).toEqual([["lost", "idle"]]);
  });
});

describe("画面から答えられない開発コンテナ（#952）", () => {
  const everything = (id: string, containerId: string) =>
    session(id, "asking", {
      container_id: containerId,
      place: { name: containerId },
      open_questions: ["q_1"],
      state: { kind: "asking", at: AT, terminal_waiting: true, browser_approval: { command: "gh auth refresh", url: "https://github.com/login/device", code: "ABCD-1234", expires_at: "2026-01-02T12:10:00.000Z" } },
    } as never);
  const failure = (containerId: string) =>
    ({ machine_id: PC, session_id: containerId, repo: "acme/web", name: "#7", title: null, issue: 7, reason: "落ちた", interrupted: null, step: null, since: AT }) as BellSource["failures"][number];
  const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e952";
  // 同じ PC の、同じものを待つ会話 1 つの、ベルの種類と一覧の状態
  const seen = (containerId: string, input: boolean | undefined, over: Partial<BellSource> = {}) => {
    const machines = [{ ...machine(PC, "acme-pc"), dev_container_input: input } as MachineRow];
    const rows = listSessions({ machines, sessions: [everything("one", containerId)], now: NOW });
    const place = { machine_id: PC, container_id: containerId, repository: "acme/web" };
    const items = bellItems(
      sourceOf([], {
        rows,
        machines,
        approvals: [approval("apr_1", { place }), approval("apr_ask", { gate: "ask", place } as never)],
        failures: [failure(containerId)],
        containers: containerId === SES ? [container(SES, { repository: "acme/web", state: "running", problem: null })] : [],
        ...over,
      }),
    );
    return { kinds: items?.map((item) => item.kind).sort() ?? null, state: withAttention(rows, items)[0]?.state };
  };
  const ALL = ["approval", "browser", "failure", "permission", "question", "question"];

  it.each([false, undefined])("許していない（%s）と、質問・承認・許可・失敗のどれがあっても 0 件で、一覧はアイドルになる", (input) => {
    expect(seen("dev-0", input)).toEqual({ kinds: [], state: "idle" });
  });

  it("許すと入り、やめると外れる", () => {
    expect([true, false, true].map((input) => seen("dev-0", input))).toEqual([
      { kinds: ALL, state: "attention" },
      { kinds: [], state: "idle" },
      { kinds: ALL, state: "attention" },
    ]);
  });

  it("セッションのコンテナの会話は、許しによらず数える", () => {
    expect(seen(SES, false)).toEqual({ kinds: ALL, state: "attention" });
    expect(seen(SES, false)).toEqual(seen(SES, true));
  });

  it("承認を読めていない間も、一覧の要対応に出さない", () => {
    expect(seen("dev-0", false, { approvals: null })).toEqual({ kinds: null, state: "idle" });
  });
});

describe("一覧の要対応との食い違い", () => {
  it("ベルに並ぶものの会話と、一覧の要対応の会話が一致し、チームの切り替えの件数も同じ値から出る", () => {
    const sessions = [
      session("ask", "asking"),
      // 実行中でも、承認を待っていれば要対応
      session("approve", "working", { container_id: "dev-1", place: { name: "dev" } } as never),
      session("idle", "waiting", { status: { schema: 1, workspace: { repository: "acme/docs" } } as never }),
    ];
    const source = sourceOf(sessions, {
      approvals: [approval("apr_1", { place: { machine_id: PC, container_id: "dev-1", repository: "acme/web" } }), approval("apr_2", { place: { machine_id: PC, container_id: "dev-1", repository: "acme/web" } })],
    });
    const items = bellItems(source)!;
    const rows = withAttention(source.rows, items);
    const attention = byState(rows).find((group) => group.state === "attention")?.sessions ?? [];
    expect(new Set(items.map((item) => item.sessionKey))).toEqual(new Set(attention.map((row) => row.key)));
    expect(attention.map((row) => row.row.session_id)).toEqual(["approve", "ask"].sort((a, b) => sessions.findIndex((s) => s.session_id === a) - sessions.findIndex((s) => s.session_id === b)));
    expect(items).toHaveLength(3);
    // 要対応は一覧の先頭に並ぶ
    expect(rows.slice(0, 2).every((row) => row.state === "attention")).toBe(true);
    const teamOf = new Map([[rows[0]!.key, "team_a"]]);
    const choices = teamChoices([{ team_id: "team_a", name: "acme" }], rows.map((row) => ({ ...row, teamId: teamOf.get(row.key) ?? "team_a" })));
    expect(choices[0]?.attention).toBe(attention.length);
  });

  it("読めていない間は、一覧の状態を変えない", () => {
    const rows = listSessions({ machines: MACHINES, sessions: [session("ask", "asking"), session("work", "working")], now: NOW });
    expect(withAttention(rows, null)).toBe(rows);
  });
});

const item = (n: number, over: Partial<BellItem> = {}): BellItem => ({
  kind: "approval",
  key: `approval:${n}`,
  title: `題 ${n}`,
  session: "web",
  machine: "acme-pc",
  since: AT,
  to: `/m/${PC}/c/dev-0/sessions/web?panel=approval&id=apr_${n}`,
  sessionKey: `${PC}/dev-0/web`,
  place: { machine_id: PC, container_id: "dev-0", session_id: "web" },
  about: { type: "approval", approvalId: `apr_${n}`, projectId: "prj_a", gate: "design", issues: [], version: 1 },
  ...over,
});

describe("ベルの描き方", () => {
  const button = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-nav="notices"]')!;
  const description = (host: HTMLElement) => document.getElementById(button(host).getAttribute("aria-describedby") ?? "")?.textContent ?? null;

  it("件数は 0 と読めないときは出さず、99 を超えると 99+ にし、数は名前でなく説明で読み上げる", () => {
    const zero = render(<Bell items={[]} />).host;
    expect(zero.querySelector("[data-count]")).toBeNull();
    expect(description(zero)).toBeNull();
    const unread = render(<Bell items={null} />).host;
    expect(unread.querySelector("[data-count]")).toBeNull();
    expect(description(unread)).toBe("読み込めていません");
    const many = render(<Bell items={Array.from({ length: 100 }, (_, n) => item(n))} />).host;
    expect(many.querySelector("[data-count]")?.textContent).toBe("99+");
    const three = render(<Bell items={[item(1), item(2), item(3)]} />).host;
    expect(button(three).querySelector(".nd-visually-hidden")?.textContent).toBe("通知");
    expect(description(three)).toContain("3 件");
  });

  it("押すと一覧を開き、何を・どのセッションで・いつからかと開く場所を出す。読めていない間はありませんと出さない", () => {
    const { host } = render(<Bell items={[item(1), item(2, { kind: "login", title: null, session: "acme/api", to: `/m/${PC}/c/ses_1/sessions/ses_1`, sessionKey: null })]} />);
    expect(host.querySelector("[data-bell-item]")).toBeNull();
    click(button(host));
    const links = [...host.querySelectorAll("[data-bell-item]")];
    expect(links.map((link) => [link.getAttribute("data-bell-item"), link.getAttribute("href")])).toEqual([
      ["approval", `/m/${PC}/c/dev-0/sessions/web?panel=approval&id=apr_1`],
      ["login", `/m/${PC}/c/ses_1/sessions/ses_1`],
    ]);
    expect(links[0]?.textContent).toContain("承認");
    expect(links[0]?.textContent).toContain("題 1");
    expect(links[0]?.textContent).toContain("web ・ acme-pc");
    expect(links[0]?.querySelector("time")?.getAttribute("datetime")).toBe(AT);
    expect(links[1]?.textContent).toContain("再ログイン");

    const unread = render(<Bell items={null} open />).host;
    expect(unread.querySelector('[data-bell="unread"]')).not.toBeNull();
    expect(unread.querySelector('[data-bell="empty"]')).toBeNull();
    expect(render(<Bell items={[]} open />).host.querySelector('[data-bell="empty"]')).not.toBeNull();
  });
});

describe("キューが承認を待つもの（#983）", () => {
  const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" } } as never);
  const containers = [container("ses_1", { repository: "acme/web", state: "running", problem: null })];
  const asking = (over: Partial<BellSource["asking"][number]> = {}) =>
    ({ machine_id: PC, session_id: "ses_1", repo: "web", name: "#7", title: "絞り込み", issue: 7, reason: "本番へのマージを承認するか", since: AT, ...over }) as BellSource["asking"][number];
  const merge = (id: string, over: Partial<ApprovalRow> = {}) => approval(id, { gate: "merge", issues: ["acme/web#7"], place: { machine_id: PC, container_id: "ses_1", repository: "acme/web" }, ...over });
  const itemsOf = (over: Partial<BellSource>) => bellItems(sourceOf([own], { containers, ...over }))!;

  it("承認の依頼の無い Issue とリリースの承認待ちを、承認として並べ、会話を要対応にする", () => {
    const release = asking({ name: "minor", title: null, issue: null, reason: "minor で出すか", since: null });
    const source = sourceOf([own], { containers, asking: [asking(), release] });
    const items = bellItems(source)!;
    expect(items.map((item) => [item.kind, item.title, item.session, item.about])).toEqual([
      ["approval", "web#7 絞り込み", "web", { type: "queue", reason: "本番へのマージを承認するか", release: false }],
      ["approval", "web minor", "web", { type: "queue", reason: "minor で出すか", release: true }],
    ]);
    expect(items.map((item) => new URLSearchParams(item.to.split("?")[1]).get("panel"))).toEqual(["run", "queue"]);
    expect(withAttention(source.rows, items).map((row) => row.state)).toEqual(["attention"]);
  });

  it("同じ Issue かリリースの承認の依頼があれば、依頼の行 1 つだけにする", () => {
    const release = asking({ name: "minor", title: null, issue: null });
    const items = itemsOf({ asking: [asking(), release], approvals: [merge("apr_merge"), merge("apr_release", { gate: "release", issues: [] })] });
    expect(items.map((item) => [item.key, item.about.type])).toEqual([
      ["approval:apr_merge", "approval"],
      ["approval:apr_release", "approval"],
    ]);
  });

  it("ほかのコンテナの依頼とは重ねず、別のものとして数える", () => {
    const items = itemsOf({ asking: [asking()], approvals: [merge("apr_other", { place: { machine_id: PC, container_id: "ses_2", repository: "acme/web" } })] });
    expect(items.map((item) => item.about.type).sort()).toEqual(["approval", "queue"]);
  });

  it("答えたか取り下げられた依頼は、キューの行が変わる前でも出さず、キューの承認待ちが無くなれば消える", () => {
    expect(itemsOf({ asking: [asking()], settled: [merge("apr_merge")] })).toEqual([]);
    expect(itemsOf({ asking: [] })).toEqual([]);
  });

  it("会話の無いコンテナと、ほかの人のマシンのものは出さない", () => {
    expect(itemsOf({ asking: [asking({ session_id: "ses_9" }), asking({ machine_id: OTHER_PC })] })).toEqual([]);
  });
});
