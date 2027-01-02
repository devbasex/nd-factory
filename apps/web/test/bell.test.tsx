import { askFixText, failureTitle } from "@nd-factory/contracts/queue-failures";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ja } from "../src/i18n/messages.generated.ts";
import type { ListRow } from "../src/app/operations.ts";
import { type BellItem, bellItems, type BellSource, blocksConversation, withAttention } from "../src/screens/frame/bell-items.ts";
import { withGivenName } from "../src/screens/local/group-sessions.ts";
import { failuresOf, type QueueRow, queueView } from "../src/screens/local/queue-view.ts";
import { byState, listSessions, teamChoices } from "../src/screens/local/session-list.ts";
import { WaitingLink } from "../src/screens/frame/waiting-link.tsx";
import { click, render, unmountAll } from "./support/render.tsx";

// 自分の対応を待つもの（承認・質問・再ログイン）の決め方と、「承認待ち・問い合わせ」の入口の描き方

type MachineRow = ListRow<"machines.list">;
type SessionRow = ListRow<"local_sessions.list">;
type ApprovalRow = ListRow<"approvals.list">;
type ContainerRow = ListRow<"session_containers.list">;

afterEach(unmountAll);

const AT = "2026-01-02T12:00:00.000Z";
const NOW = Date.parse(AT);
// 失敗を捌く期限（最長 20 分）を過ぎた時刻
const LATE = NOW + 60 * 60_000;
/** 捌く者が人へ回した印（#1507）。印のある失敗だけが人に出る（#1656） */
const markOf = (repo: string, name: string, reason: string | null) => ({ repo, name, reason, why: "人の判断が要る", todo: "権限を付ける", at: AT });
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
// 標準の質問（AskUserQuestion）が開いている会話
const questioning = (id: string, over: Partial<SessionRow> = {}) => session(id, "asking", { open_questions: ["q_1"], ...over } as never);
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
    answerable: true,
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

/** NDF 12.4.4 のリリースが、本番のブランチを開発のブランチへ戻せずに止まったときの理由の形（src/ndf/domains/run/release.py の _sync_back）。値は作り物 */
const NDF_RELEASE_REASON =
  'リリースに失敗した: main を develop へ戻せない（https://github.com/acme/plugins/pull/10。直して同じコマンドを実行し直すと続きから進む）: PR をマージできない: gh: 405 merge conflicts (HTTP 405)\n{"message":"405 merge conflicts","documentation_url":"https://docs.github.com/rest/pulls/pulls#merge-a-pull-request","status":"405"}';

const TEAMS = [{ team_id: "team_a" }];
const PROJECTS = [
  { project_id: "prj_a", team_id: "team_a" },
  // 席を失ったチームのプロジェクト
  { project_id: "prj_x", team_id: "team_x" },
];
const MACHINES = [machine(PC, "acme-pc")];

function sourceOf(sessions: SessionRow[], over: Partial<BellSource> = {}): BellSource {
  return { rows: listSessions({ machines: MACHINES, sessions, now: NOW }), machines: MACHINES, containers: [], failures: [], approvals: [], confirmations: [], authRequests: [], teams: TEAMS, projects: PROJECTS, now: NOW, ...over };
}

describe("ベルに並べるもの", () => {
  it("承認・質問・失敗・再ログインを、待ち始めた古い順に並べ、それぞれの場所を開く", () => {
    const items = bellItems(
      sourceOf([session("work", "working"), questioning("ask", { container_id: "dev-1", place: { name: "dev-1" } } as never)], {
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

  it("セッションの名前を出す。承認待ちの一覧も同じ項目を使う（#989）", () => {
    const SES = "ses_00000000-0000-4000-8000-0000000000e1";
    const asked = questioning("ask", { container_id: SES, place: { name: "web" } } as never);
    const named = [container(SES, { state: "running", step: null, problem: null, name: "ログインの改善" } as never)];
    const shown = (containers: ContainerRow[]) =>
      bellItems(sourceOf([withGivenName(asked, containers)], { containers, approvals: [approval("apr_1", { place: { machine_id: PC, container_id: SES, repository: "acme/web" } } as never)] }))!.map((item) => [item.kind, item.session]);
    expect(shown(named)).toEqual([["approval", "ログインの改善"], ["question", "ログインの改善"]]);
  });

  it("コネクタの書き込みの確認を、頼んだセッションの名前と一緒に並べ、期限の切れたものは並べない。会話が一覧に無くても出す（#3454）", () => {
    const SES = "ses_00000000-0000-4000-8000-0000000000e1";
    const confirmation = (id: string, session_id: string, expires_at = "2026-01-02T12:05:00.000Z") => ({ confirmation_id: id, connector: "notion", connection_id: "cnn_1", account_group: "default", session_id, tool: "notion-update-page", created_at: "2026-01-02T11:55:00.000Z", expires_at }) as never;
    const source = sourceOf([session("work", "waiting", { container_id: SES, place: { name: "web" } } as never)], {
      containers: [container(SES, { state: "running", step: null, problem: null, name: "ログインの改善" } as never)],
      confirmations: [confirmation("cnf_1", SES), confirmation("cnf_2", "ses_gone"), confirmation("cnf_3", SES, AT)],
    });
    const items = bellItems(source)!;
    expect(items.map((item) => [item.kind, item.machine, item.place?.session_id, item.since, item.to])).toEqual([
      ["connector", "acme-pc", "work", "2026-01-02T11:55:00.000Z", "/approvals?item=connector%3Acnf_1"],
      ["connector", null, undefined, "2026-01-02T11:55:00.000Z", "/approvals?item=connector%3Acnf_2"],
    ]);
    // 答えを待つ間も会話は続けられるが、一覧では要対応にする
    expect(items.some(blocksConversation)).toBe(false);
    expect(withAttention(source.rows, items)[0]!.state).toBe("attention");
  });

  it("コネクタの認証の依頼は、待つセッションが 2 つあっても 1 件にし、どちらの会話も要対応にする。会話が一覧に無くても出す（#4299）", () => {
    const [ONE, TWO] = ["ses_00000000-0000-4000-8000-0000000000e1", "ses_00000000-0000-4000-8000-0000000000e2"];
    const request = (id: string, ...sessions: string[]) => ({ request_id: id, connector: "notion", team_id: "team_a", connection_id: null, host: null, waiting: sessions.map((session_id) => ({ session_id, asked_at: AT })), created_at: "2026-01-02T11:55:00.000Z" }) as never;
    const running = (id: string) => container(id, { state: "running", step: null, problem: null } as never);
    const source = sourceOf([session("work", "waiting", { container_id: ONE, place: { name: "web" } } as never), session("more", "waiting", { container_id: TWO, place: { name: "web" } } as never)], {
      containers: [running(ONE), running(TWO)],
      authRequests: [request("car_1", ONE, TWO), request("car_2", "ses_gone")],
    });
    const items = bellItems(source)!;
    expect(items.map((item) => [item.kind, item.machine, item.since, item.to, item.about.type === "auth" ? item.about.sessions.map(({ name }) => name) : null])).toEqual([
      ["auth", "acme-pc", "2026-01-02T11:55:00.000Z", "/approvals?item=auth%3Acar_1", ["work", "more"]],
      ["auth", null, "2026-01-02T11:55:00.000Z", "/approvals?item=auth%3Acar_2", [null]],
    ]);
    // 認証の要らない作業は続けられるので、会話を止めるものにはしない
    expect(items.some(blocksConversation)).toBe(false);
    expect(withAttention(source.rows, items).map(({ state }) => state)).toEqual(["attention", "attention"]);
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

  it("端末での選択は、届いた画面の種類を持つ。種類を送らない版の nd ランタイムの会話では other にする（#2504）", () => {
    const state = { kind: "waiting" as const, at: AT, terminal_waiting: true as const };
    const items = bellItems(sourceOf([session("old", "waiting", { state }), session("new", "waiting", { state: { ...state, terminal_waiting_kind: "account" } })]))!;
    expect(new Map(items.map((item) => [item.session, item.about]))).toEqual(new Map([["old", { type: "permission", choice: "other" }], ["new", { type: "permission", choice: "account" }]]));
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

  it("`ndf ask` の検証依頼は「検証依頼」の行 1 つにし、手順のパネルを開く。会話の質問の状態とは重ねず、会話も止めない（#1007）", () => {
    const at = { machine_id: PC, container_id: "dev-1", repository: "acme/web" };
    const items = bellItems(
      sourceOf([session("asked", "asking", { container_id: "dev-1", place: { name: "dev" } } as never)], {
        approvals: [approval("apr_verify", { gate: "verify", issues: ["acme/web#123"], estimate: "約 5 分", place: at } as never)],
      }),
    )!;
    expect(items.map((item) => [item.kind, item.about.type, blocksConversation(item), item.to.includes("panel=verification&id=apr_verify")])).toEqual([["verification", "approval", false, true]]);
    expect(items[0]?.about).toMatchObject({ gate: "verify", estimate: "約 5 分" });
  });

  it.each(["ask", "verify"] as const)("`ndf ask` の依頼（%s）に答えた後、答えがコンテナに届くまで会話が asking のままでも、行を出さず要対応にもしない（#1343）", (gate) => {
    const at = { machine_id: PC, container_id: "dev-1", repository: "acme/web" };
    const asked = session("asked", "asking", { container_id: "dev-1", place: { name: "dev" } } as never);
    const answered = approval("apr_1", { gate, state: "answered", waiting_since: null, place: at } as never);
    // 答えた依頼は待つ一覧から外れる
    const source = sourceOf([asked], { approvals: [] });
    const items = bellItems(source)!;
    expect(items).toEqual([]);
    expect(withAttention(source.rows, items).map((row) => [row.row.session_id, row.state])).toEqual([["asked", "idle"]]);
    // 前の一覧の写しに答えた依頼が残っていても同じ
    expect(bellItems(sourceOf([asked], { approvals: [answered] }))).toEqual([]);
  });

  it("標準の質問が開いている会話は、`ndf ask` の依頼を待つ会話でも、質問の行を出して要対応にする（#1343）", () => {
    const source = sourceOf([questioning("std", { container_id: "dev-1", place: { name: "dev" } } as never)], {
      approvals: [approval("apr_ask", { gate: "ask", place: { machine_id: PC, container_id: "dev-1", repository: "acme/web" } } as never)],
    });
    const items = bellItems(source)!;
    expect(items.map((item) => [item.kind, item.about.type, blocksConversation(item)])).toEqual([
      ["question", "approval", false],
      ["question", "question", true],
    ]);
    expect(items[1]?.about).toEqual({ type: "question", openQuestions: ["q_1"] });
    expect(withAttention(source.rows, items).map((row) => [row.row.session_id, row.state])).toEqual([["std", "attention"]]);
  });

  it("目安（estimate）を持たない前の版の行も並べ、目安は無いものとする（#1007）", () => {
    const [item] = bellItems(sourceOf([session("work", "working")], { approvals: [approval("apr_old", { gate: "verify" } as never)] }))!;
    expect(item).toMatchObject({ kind: "verification", about: { estimate: null } });
  });

  it("キューで失敗した Issue を、そのセッションの会話に結び付けて並べる（#763）", () => {
    const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" } } as never);
    const failure = { machine_id: PC, session_id: "ses_1", repo: "acme/web", name: "#7", title: "絞り込み", issue: 7, reason: "テストが落ちた", interrupted: null, step: null, since: AT, run: { updatedAt: AT, stepId: null, reason: "テストが落ちた" }, item: null, continueProblem: null, waits: [], settled: false } as BellSource["failures"][number];
    const [item, ...rest] = bellItems(sourceOf([own], { failures: [failure], containers: [container("ses_1", { state: "running", problem: null })] }))!;
    expect(rest).toEqual([]);
    expect(item).toMatchObject({ kind: "failure", session: "web", about: { type: "failure", reason: "テストが落ちた" } });
    expect(item?.to).toContain("panel=run");
  });

  it("一覧から削除した実行を並べず、もう一度動いて止まる（最終更新が進む）とまた並べる。ほかのリポジトリの実行は操作できない（#865）", () => {
    const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" } } as never);
    const failure = { machine_id: PC, session_id: "ses_1", repo: "web", name: "#7", title: null, issue: 7, reason: null, interrupted: "lost", step: "検査", since: AT, run: { updatedAt: AT, stepId: "check", reason: null }, item: null, continueProblem: "tmux", waits: [], settled: false } as BellSource["failures"][number];
    const items = (failures: BellSource["failures"], until: string | null) =>
      bellItems(sourceOf([own], { failures, containers: [container("ses_1", { repository: "acme/web", state: "running", problem: null, dismissed_runs: until === null ? [] : [{ issue: 7, until }] })] }))!.map((item) => item.about);
    expect(items([failure], null)).toEqual([{ type: "interrupted", cause: "lost", continueProblem: "tmux", run: { issue: 7, updatedAt: AT, step: "検査", stepId: "check", reason: null }, item: null, recordAt: "web" }]);
    expect(items([failure], AT)).toEqual([]);
    // 記録のあるリポジトリは、GitHub の owner/name が届いていればそれを、無ければディレクトリの名前を添える（#1307）
    expect(items([{ ...failure, github: "acme/web" }], null)).toMatchObject([{ recordAt: "acme/web" }]);
    expect(items([{ ...failure, issue: 8, name: "#8" }], AT)).toHaveLength(1);
    expect(items([{ ...failure, run: { ...failure.run!, updatedAt: "2026-01-02T12:30:00.000Z" } }], AT)).toHaveLength(1);
    expect(items([{ ...failure, repo: "other" }], AT)).toMatchObject([{ run: null }]);
  });

  it("実行の無いリリースの失敗は、失敗した時刻を持ち、対処済みにするとベルから外れる。理由の違う新しい失敗は、また並ぶ（#974）", () => {
    const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" } } as never);
    const failed = "2026-01-02T09:30:00.000Z";
    const release = {
      machine_id: PC, session_id: "ses_1", repo: "web", name: "patch", title: null, issue: null, reason: "本番のブランチを戻す PR が衝突した", interrupted: null, step: null, since: failed, run: null,
      item: { repo: "web", name: "patch", reason: "本番のブランチを戻す PR が衝突した" }, continueProblem: null, waits: [], settled: false,
    } as BellSource["failures"][number];
    const items = (failures: BellSource["failures"], dismissed: { repo: string; name: string; reason: string | null }[]) =>
      bellItems(sourceOf([own], { failures, containers: [container("ses_1", { repository: "acme/web", state: "running", problem: null, dismissed_items: dismissed })] }))!;
    expect(items([release], [])).toMatchObject([{ kind: "failure", since: failed, about: { type: "failure", run: null, item: { repo: "web", name: "patch" } } }]);
    const done = [{ repo: "web", name: "patch", reason: "本番のブランチを戻す PR が衝突した" }];
    expect(items([release], done)).toEqual([]);
    const next = { ...release, reason: "検査が落ちた", item: { repo: "web", name: "patch", reason: "検査が落ちた" } };
    expect(items([next], done)).toHaveLength(1);
  });

  it("NDF 12.4.4 の、別のリポジトリのリリースの失敗を、届いたキューから並べ、送った項目で対処済みにするとベルから外れる。計画が問うている同じ名前の行は、ベルに出さない（#1042・#1432）", () => {
    const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" } } as never);
    // `ndf supervisor --status` のリリースの質問（asking）と失敗したリリース（stuck）。どちらもリポジトリと版の種別の名前を持ち、Issue を持たない
    const item = (result: string, reason: string) => ({ kind: "release", repo: "plugins", name: "patch", result, reason, title: null, position: null, waits: null, since: "2026-01-02T09:30:00.000Z" });
    const queue = { status_version: "1", state: "running", concurrency: null, running: null, items: [item("asking", "patch を出すか"), item("stuck", NDF_RELEASE_REASON)], runs: [] };
    const row = { machine_id: PC, session_id: "ses_1", queue, received_at: AT, escalated: [markOf("plugins", "patch", NDF_RELEASE_REASON)] } as unknown as QueueRow;
    const items = (dismissed: { repo: string; name: string; reason: string | null }[]) =>
      bellItems(sourceOf([own], { failures: failuresOf(row, false, LATE), containers: [container("ses_1", { repository: "acme/web", state: "running", problem: null, dismissed_items: dismissed })] }))!;
    const failure = items([]).find((found) => found.kind === "failure");
    expect(failure).toMatchObject({ title: "pluginspatch", about: { type: "failure", reason: NDF_RELEASE_REASON, run: null, item: { repo: "plugins", name: "patch", reason: NDF_RELEASE_REASON } } });
    // 対処済みにするが送る項目を、API はそのままコンテナの行に残す（apps/api の containers.test.ts の #1042）
    const sent = (failure!.about as { item: { repo: string; name: string; reason: string | null } }).item;
    expect(items([sent])).toEqual([]);
  });

  it("止まったコンテナの中断した実行も並べるが、会話の一覧の行は停止中のままにする（#865）", () => {
    const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" }, place_state: "stopped" } as never);
    const failure = { machine_id: PC, session_id: "ses_1", repo: "web", name: "#7", title: null, issue: 7, reason: null, interrupted: "stop", step: null, since: AT, run: { updatedAt: AT, stepId: null, reason: null }, item: null, continueProblem: null, waits: [], settled: false } as BellSource["failures"][number];
    const source = sourceOf([own], { failures: [failure], containers: [container("ses_1", { repository: "acme/web", state: "stopped", problem: null })] });
    const items = bellItems(source)!;
    expect(items).toMatchObject([{ kind: "interrupted", session: "web" }]);
    expect(withAttention(source.rows, items)).toEqual(source.rows);
  });

  it("会話の残っていない承認は、通知と同じく承認資料だけのページを開く", () => {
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
    ({ machine_id: PC, session_id: "dev-0", repo: "acme/web", name: "#7", title: null, issue: 7, reason: "落ちた", interrupted: null, step: null, since: "2026-01-02T11:00:00.000Z", run: { updatedAt: "2026-01-02T11:00:00.000Z", stepId: null, reason: "落ちた" }, item: null, waits: [], settled: false, ...over }) as BellSource["failures"][number];

  it("重ねて読んだ承認は 1 つにし、会話の無い失敗とほかの人のマシンの再ログインは並べない。鍵と結び付く一覧の行を持つ", () => {
    const items = bellItems(
      sourceOf([session("work", "working"), questioning("ask")], {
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
      sourceOf([lostSession, questioning("mine")], {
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

describe("フロントから答えられない開発コンテナ（#952）", () => {
  const everything = (id: string, containerId: string) =>
    session(id, "asking", {
      container_id: containerId,
      place: { name: containerId },
      open_questions: ["q_1"],
      state: { kind: "asking", at: AT, terminal_waiting: true, browser_approval: { command: "gh auth refresh", url: "https://github.com/login/device", code: "ABCD-1234", expires_at: "2026-01-02T12:10:00.000Z" } },
    } as never);
  const failure = (containerId: string) =>
    ({ machine_id: PC, session_id: containerId, repo: "acme/web", name: "#7", title: null, issue: 7, reason: "落ちた", interrupted: null, step: null, since: AT, run: null, item: null, continueProblem: null, waits: [], settled: false }) as BellSource["failures"][number];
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

  it.each([false, undefined])("許していない（%s）と、質問・承認・許可・失敗のどれがあっても 0 件で、一覧は指示待ちになる", (input) => {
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
      questioning("ask"),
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
  about: { type: "approval", approvalId: `apr_${n}`, projectId: "prj_a", gate: "design", issues: [], version: 1, estimate: null, reasked: false, hold: null, sameKey: null, askedFrom: null },
  ...over,
});

describe("「承認待ち・問い合わせ」の入口の描き方（#994）", () => {
  const link = (host: HTMLElement) => host.querySelector<HTMLAnchorElement>('[data-nav="waiting"]')!;
  const description = (host: HTMLElement) => document.getElementById(link(host).getAttribute("aria-describedby") ?? "")?.textContent ?? null;
  const BELL_MARK = "M6 9a6 6 0 1 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20a2 2 0 0 0 4 0";

  it("印はベルで、読み上げの名前は「承認待ち・問い合わせ」のまま。サイドバーを横に並べない幅では、押すとそのページを開く", () => {
    const { host } = render(<WaitingLink items={[item(1)]} side={null} />);
    expect(link(host).querySelector("svg path")?.getAttribute("d")).toBe(BELL_MARK);
    expect(link(host).querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
    expect(link(host).querySelector(".nd-waiting-name")?.textContent).toBe("承認待ち・問い合わせ");
    expect(link(host).getAttribute("href")).toBe("/approvals");
  });

  it("サイドバーを横に並べる幅では、ページへのリンクでなくボタンになり、押すたびにサイドバーへ承認待ちの一覧を出す", () => {
    const show = vi.fn();
    const { host } = render(<WaitingLink items={[item(1)]} side={{ show }} />);
    const bell = host.querySelector<HTMLButtonElement>('button[data-nav="waiting"]')!;
    expect(bell.querySelector(".nd-waiting-name")?.textContent).toBe("承認待ち・問い合わせ");
    click(bell);
    click(bell);
    expect(show.mock.calls).toEqual([["approvals"], ["approvals"]]);
  });

  it("件数は 0 のときは出さず、99 を超えると 99+ にし、数は名前でなく説明で読み上げる", () => {
    const zero = render(<WaitingLink items={[]} side={null} />).host;
    expect(zero.querySelector("[data-count]")).toBeNull();
    const unread = render(<WaitingLink items={null} side={null} />).host;
    expect(unread.querySelector("[data-count]")).toBeNull();
    expect(description(unread)).toBe("読み込めていません");
    const many = render(<WaitingLink items={Array.from({ length: 100 }, (_, n) => item(n))} side={null} />).host;
    expect(many.querySelector("[data-count]")?.textContent).toBe("99+");
    const three = render(<WaitingLink items={[item(1), item(2), item(3)]} side={null} />).host;
    expect(three.querySelector("[data-count]")?.textContent).toBe("3");
    expect(description(three)).toContain("3 件");
  });
});

describe("計画が問うている行と承認を待つ実行は、人へ出た依頼のときだけ出す（#1432）", () => {
  const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" } } as never);
  const containers = [container("ses_1", { repository: "acme/web", state: "running", problem: null })];
  const place = { machine_id: PC, container_id: "ses_1", repository: "acme/web" };
  // 計画の asking（Issue とリリース）と、キューに無い実行の waiting
  const release = { kind: "release", repo: "web", name: "minor", result: "asking", reason: "minor で出すか", title: null, position: null, waits: null };
  const issue = { kind: "issue", repo: "web", name: "#7", result: "asking", reason: "本番へのマージを承認するか", title: "絞り込み", position: null, waits: null };
  const waitingRun = { repo: "-", issue: 8, result: "waiting", step: "approve_merge", reason: null, pr: null, usd: 0, started_at: AT, updated_at: AT, steps: null };
  const row = { machine_id: PC, session_id: "ses_1", queue: { status_version: "1", state: "running", concurrency: null, running: null, items: [issue, release], runs: [waitingRun] }, received_at: AT } as unknown as QueueRow;
  const itemsOf = (approvals: ApprovalRow[]) => bellItems(sourceOf([own], { containers, failures: failuresOf(row, false, LATE), approvals }))!;

  it("オーガナイザーが捌いている間（API の answerable が偽）は、どれも出さず、会話を要対応にしない", () => {
    const held = [approval("apr_merge", { gate: "merge", issues: ["acme/web#7"], place, answerable: false }), approval("apr_run", { gate: "merge", issues: ["acme/web#8"], place, answerable: false })];
    const source = sourceOf([own], { containers, failures: failuresOf(row, false, LATE), approvals: held });
    const items = bellItems(source)!;
    expect(items).toEqual([]);
    expect(withAttention(source.rows, items).map((found) => found.state)).toEqual(["idle"]);
    // 依頼がまだ届いていなくても、キューの行から足さない
    expect(itemsOf([])).toEqual([]);
  });

  it("人が始めた受け入れテストの検証依頼（API の answerable が偽）は、ベルにも件数にも入れない（#2746）", () => {
    expect(itemsOf([approval("apr_test", { gate: "verify", issues: ["acme/web#7"], place, answerable: false })]).filter((item) => item.about.type === "approval")).toEqual([]);
  });

  it("オーガナイザーが人へ出した依頼（answerable が真）は、依頼の行 1 つだけを出し、キューの行から別の行を足さない", () => {
    const items = itemsOf([approval("apr_merge", { gate: "merge", issues: ["acme/web#7"], place, answerable: true })]);
    expect(items.map((item) => [item.key, item.kind, item.about.type])).toEqual([["approval:apr_merge", "approval", "approval"]]);
  });
});

describe("人が今答えればそのまま進むものだけを出す（#1107）", () => {
  const own = session("web", "waiting", { container_id: "ses_1", place: { name: "web" } } as never);
  const containers = [container("ses_1", { repository: "acme/web", state: "running", problem: null })];
  const place = { machine_id: PC, container_id: "ses_1", repository: "acme/web" };
  const kinds = (over: Partial<BellSource>) => bellItems(sourceOf([own], { containers, ...over }))!.map((item) => [item.kind, item.about.type]);

  it("API が答えられないとした承認（先頭が資料と違う・CI が success でない）は出さない", () => {
    const waiting = approval("apr_ci", { gate: "merge", issues: ["acme/web#7"], place, answerable: false });
    expect(kinds({ approvals: [waiting] })).toEqual([]);
    // 同じ承認が、CI が通ったら出る
    expect(kinds({ approvals: [{ ...waiting, answerable: true }] })).toEqual([["approval", "approval"]]);
  });

  it("前の版が端末に残した、答えられるかを持たない承認は出す", () => {
    const { answerable: _answerable, ...old } = approval("apr_old", { place });
    expect(kinds({ approvals: [old as ApprovalRow] })).toEqual([["approval", "approval"]]);
  });

  // `ndf supervisor --status` の止まった Issue（#1103 の 3 件と同じ形）
  const queueRow = (items: object[], runs: object[]) =>
    ({ machine_id: PC, session_id: "ses_1", queue: { status_version: "1", state: "running", concurrency: null, running: null, items, runs }, received_at: AT, escalated: [markOf("web", "#3", "止まった")] }) as unknown as QueueRow;
  const run = (issue: number, step: string, over: object = {}) => ({ repo: "web", issue, title: null, result: "stopped", step, reason: "止まった", pr: null, usd: 0, started_at: AT, updated_at: AT, steps: null, ...over });
  const stuck = (name: string, waits: object[] | null) => ({ kind: "issue", repo: "web", name, result: "stuck", reason: "止まった", title: null, position: null, waits, since: AT });

  it("人が打てる手を持たない止まり（閉じた Issue・他のマシンの受け持ち・先の Issue を待つだけ）は出さず、手を打てる失敗だけを出す", () => {
    const row = queueRow(
      [stuck("#4", [{ kind: "blocked_by", issues: [{ repo: "acme/plugins", number: 6389 }] }]), stuck("#5", [{ kind: "other_machine", issues: [] }])],
      [run(1, "pr", { settled: true }), run(2, "claim"), run(3, "build")],
    );
    // 進捗も同じ判定で、手を打てない失敗を失敗の組から外す（#1103）
    expect(failuresOf(row, false, LATE).map((failure) => failure.name)).toEqual(["#3"]);
    const items = bellItems(sourceOf([own], { containers, failures: failuresOf(row, false, LATE) }))!;
    expect(items.map((item) => [item.kind, item.title])).toEqual([["failure", "web#3"]]);
  });

  it("レフェリーが捌いている止まりは期限まで出さず、会話が無くて捌けない、レフェリーが直せずに上げた止まりは、失敗としてでなくセッションの再開として出す（#1330・#1507・#1656）", () => {
    const gaveUp = { ...stuck("#2", null), result: "escalated", reason: "止まりが直らない（build: 止まった）: レフェリーが 2 回捌いても同じ止まりが直らなかった" };
    const row = { ...queueRow([stuck("#1", null), gaveUp], [run(1, "build", { settled: false }), run(2, "build", { settled: false })]), triager: null, escalated: [] } as QueueRow;
    const items = bellItems(sourceOf([own], { containers, failures: failuresOf(row, false, NOW) }))!;
    expect(items.map((item) => [item.kind, item.title, item.about])).toEqual([["resume", null, { type: "resume", count: 1, machineId: PC, containerId: "ses_1" }]]);
  });
});

describe("ほかの人の PC の止まった実行（#805）", () => {
  const containers = [container("ses_1", { repository: "acme/web", state: "running", problem: null }), container("ses_1", { machine_id: OTHER_PC, repository: "acme/web", state: "running", problem: null } as never)];
  const run = { repo: "web", issue: 3, title: null, result: "stopped", step: "build", reason: "止まった", pr: null, usd: 0, started_at: AT, updated_at: AT, steps: null };
  const queueRow = (machineId: string) =>
    ({ machine_id: machineId, session_id: "ses_1", queue: { status_version: "1", state: "running", concurrency: null, running: null, items: [], runs: [run] }, received_at: AT, escalated: [markOf("web", "#3", "止まった")] }) as unknown as QueueRow;
  // 同じチームの人の PC の会話が届いても、自分のマシンの一覧に無い PC のものは数えない
  const sessions = [session("web", "waiting", { container_id: "ses_1", place: { name: "web" } } as never), session("other", "waiting", { machine_id: OTHER_PC, container_id: "ses_1", place: { name: "web" } } as never)];

  it("自分のマシンの失敗だけを異常に出し、ほかの人の PC の失敗には続きから実行などの対策を出さない", () => {
    const items = bellItems(sourceOf(sessions, { containers, failures: [...failuresOf(queueRow(PC), false, LATE), ...failuresOf(queueRow(OTHER_PC), false, LATE)] }))!;
    expect(items.map((item) => [item.kind, item.place?.machine_id])).toEqual([["failure", PC]]);
  });
});

describe("失敗は、捌く者が人へ回すか、段を尽くして捌けなかったときだけ出す（#1084・#1507・#1656）", () => {
  const MINUTE = 60_000;
  const at = (ms: number) => new Date(NOW + ms).toISOString();
  const own = (placeState = "running") => session("web", "waiting", { container_id: "ses_1", place: { name: "web" }, place_state: placeState } as never);
  const containers = [container("ses_1", { repository: "acme/web", state: "running", problem: null })];
  const item = (over: object) => ({ kind: "issue", repo: "web", name: "#3", result: "stuck", reason: "止まった", title: null, position: null, waits: null, since: AT, ...over });
  const run = (over: object = {}) => ({ repo: "web", issue: 3, title: null, result: "stopped", step: "build", reason: "止まった", pr: null, usd: 0, started_at: AT, updated_at: AT, since: AT, steps: null, settled: false, ...over });
  const rowOf = (items: object[], runs: object[], over: object = {}, queue: object = {}) =>
    ({ machine_id: PC, session_id: "ses_1", queue: { status_version: "1", state: "running", concurrency: null, running: null, items, runs, ...queue }, received_at: AT, asked: [], triager: "butler", escalated: [], ...over }) as unknown as QueueRow;
  // now は期限と比べる今の時刻（失敗が届いてからのミリ秒）
  const sourceAt = (row: QueueRow, after = 0, rows = [own()], halted = false) => ({ ...sourceOf(rows, { containers, failures: failuresOf(row, halted, NOW + after) }), now: NOW + after });
  const items = (...args: Parameters<typeof sourceAt>) => bellItems(sourceAt(...args))!;
  const kinds = (...args: Parameters<typeof sourceAt>) => items(...args).map((found) => [found.kind, found.title]);

  const FAILURES: [string, QueueRow, string][] = [
    ["レフェリーが捌く Issue の止まり", rowOf([item({})], [run()]), "web#3"],
    ["リリースの失敗", rowOf([item({ kind: "release", name: "patch" })], []), "webpatch"],
    ["同じ失敗の繰り返し", rowOf([item({ result: "repeated" })], [run()]), "web#3"],
    ["計画に載っていない止まった実行", rowOf([], [run()]), "web#3"],
    ["計画の無いセッションの止まった実行", rowOf([], [run()], {}, { state: null }), "web#3"],
    ["計画を読めなかった間の止まった実行", rowOf([], [run()], {}, { unread: true }), "web#3"],
  ];
  it.each(FAILURES)("%sは、出た直後も期限を過ぎた後も、一覧にもベルにも出ず、会話を要対応にしない。捌けなかった印が付けば、経過を添えて出る", (_name, row, title) => {
    const source = sourceAt(row);
    expect(bellItems(source)).toEqual([]);
    expect(withAttention(source.rows, []).map((found) => found.state)).not.toContain("attention");
    expect(kinds(row, 20 * MINUTE)).toEqual([]);
    expect(kinds(row, 24 * 60 * MINUTE)).toEqual([]);
    const { repo, name, reason } = (row.queue.items[0] ?? { repo: "web", name: "#3", reason: "止まった" }) as { repo: string; name: string; reason: string };
    const asks = [{ at: at(20 * MINUTE), by: "butler" as const }];
    const marked = { ...row, escalated: [{ repo, name, reason, why: reason, todo: "続きから実行する", at: at(40 * MINUTE), kind: "unhandled" as const, asks }] } as QueueRow;
    expect(items(marked, 40 * MINUTE)).toMatchObject([{ kind: "failure", title, about: { escalated: { why: reason, todo: "続きから実行する", unhandled: asks } } }]);
  });

  it("PC の接続が切れている間は失敗を出さず、1 時間切れたら、接続が切れていて捌けていないことを添えて出す（#3606）", () => {
    const asks = [{ at: AT, by: "butler" as const }];
    const row = rowOf([item({ kind: "release", name: "patch" })], [], { asked: [{ repo: "web", name: "patch", reason: "止まった", asks }], disconnections: [{ from: AT, to: null }] });
    expect(items(row, 60 * MINUTE - 1)).toEqual([]);
    expect(items(row, 60 * MINUTE)).toMatchObject([{ kind: "failure", title: "webpatch", about: { escalated: { why: "止まった", unhandled: asks, disconnected: true } } }]);
  });

  it("計画が待たせている実行（着手の条件が足された止まりと、条件待ち・ndf: watch の Issue）は、捌く会話が無くても、期限を過ぎても出さず、進捗では着手の条件待ちに置く。ほかの理由の止まりは出す（#1864）", () => {
    const added = { reason: "流している間に、本文の着手の条件へ満たされていない行が足された。揃うまで待つ: after: acme/web#1" };
    const held = { reason: "検査が落ちた", held: true as const };
    for (const [result, waits] of [["stopped", added], ["lost", added], ["stopped", held], ["lost", held]] as const) {
      const row = rowOf([], [run({ result, ...waits })], { triager: null });
      expect([result, kinds(row), kinds(row, 24 * 60 * MINUTE), failuresOf(row, false, NOW + 24 * 60 * MINUTE)]).toEqual([result, [], [], []]);
      expect(queueView(row.queue, false, { ...row, nowMs: NOW }).groups.waiting_on.map((entry) => [entry.name, entry.state, entry.owner])).toEqual([["#3", { key: "local.queue.result.waiting_on" }, null]]);
    }
    // ほかの理由の止まりは、計画に載るのを待った後、捌く会話が無ければ再開の案内として出る
    expect(kinds(rowOf([], [run({ reason: "検査が落ちた" })], { triager: null }), 3 * MINUTE)).toEqual([["resume", null]]);
  });

  it("捌く会話が無い失敗と、セッションが止まっている失敗は、1 件ずつ並べず、セッションごとに 1 行の再開の案内にまとめる", () => {
    const failing = (over: object = {}) => rowOf([item({ kind: "release", name: "patch", since: at(2 * MINUTE) }), item({ result: "repeated" })], [run()], over);
    const resume = (count: number, since: string) => [{ kind: "resume", key: `resume:${PC}/ses_1`, title: null, since, about: { type: "resume", count, machineId: PC, containerId: "ses_1" } }];
    expect(items(failing({ triager: null }))).toMatchObject(resume(2, AT));
    expect(items(failing(), 0, [own("stopped")], true)).toMatchObject(resume(2, AT));
    // 人へ回した印のある失敗は、印の行として別に出す
    const marked = failing({ triager: null, escalated: [{ repo: "web", name: "#3", reason: "止まった", why: "権限が無い", todo: "権限を付ける", at: AT }] });
    expect(kinds(marked)).toEqual([
      ["failure", "web#3"],
      ["resume", null],
    ]);
  });

  it("会話が一覧に 1 つも無いセッションの失敗も、落とさずに再開の案内として出す", () => {
    const [found] = items(rowOf([item({ kind: "release", name: "patch" })], [], { triager: null }), 0, []);
    expect(found).toMatchObject({ kind: "resume", title: null, place: null, sessionKey: null, to: expect.stringContaining("/approvals?item=") });
  });

  it("止まった実行が計画に載る前から、載ってレフェリーが捌き、直せずに会話へ頼まれるまで、一度も出ない", () => {
    const listed = at(3 * MINUTE);
    const gaveUpAt = at(15 * MINUTE);
    const reason = "止まりが直らない（build）: レフェリーが 2 回捌いても同じ止まりが直らなかった";
    const steps: [number, QueueRow][] = [
      [0, rowOf([], [run()])],
      [3 * MINUTE - 1, rowOf([], [run()])],
      [3 * MINUTE, rowOf([item({ since: listed })], [run()])],
      [15 * MINUTE - 1, rowOf([item({ since: listed })], [run()])],
      [15 * MINUTE, rowOf([item({ result: "escalated", reason, since: gaveUpAt })], [run()], { asked: [{ repo: "web", name: "#3", reason, asks: [{ at: gaveUpAt, by: "organizer" }] }] })],
      [35 * MINUTE - 1, rowOf([item({ result: "escalated", reason, since: gaveUpAt })], [run()], { asked: [{ repo: "web", name: "#3", reason, asks: [{ at: gaveUpAt, by: "organizer" }] }] })],
      // 期限を過ぎても、頼み直す間は出ない
      [35 * MINUTE, rowOf([item({ result: "escalated", reason, since: gaveUpAt })], [run()], { asked: [{ repo: "web", name: "#3", reason, asks: [{ at: gaveUpAt, by: "organizer" }] }] })],
    ];
    for (const [after, row] of steps) expect([after, kinds(row, after)]).toEqual([after, []]);
  });

  it("受け持つ期限は、頼んだ会話の役ごとに数える（バトラー 10 分・オーガナイザー 20 分）。期限を過ぎても人に出さない", () => {
    const asked = (by: "butler" | "organizer") => rowOf([item({ kind: "release", name: "patch" })], [], { asked: [{ repo: "web", name: "patch", reason: "止まった", asks: [{ at: AT, by }] }] });
    const holder = (row: QueueRow, after: number) => queueView(row.queue, false, { ...row, nowMs: NOW + after }).groups.failed.map((entry) => entry.holder?.by ?? null);
    expect([holder(asked("butler"), 10 * MINUTE - 1), holder(asked("butler"), 10 * MINUTE), kinds(asked("butler"), 10 * MINUTE)]).toEqual([["butler"], [null], []]);
    expect([holder(asked("organizer"), 20 * MINUTE - 1), holder(asked("organizer"), 20 * MINUTE), kinds(asked("organizer"), 20 * MINUTE)]).toEqual([["organizer"], [null], []]);
  });

  it("捌く者が人へ回した失敗は、期限を待たずに、わけと人がすることを添えて出す。印の後に同じ理由でまた起きた失敗は、捌き直す", () => {
    const escalated = [{ repo: "web", name: "patch", reason: "止まった", why: "公開の権限が無い", todo: "レジストリの権限を付ける", at: at(MINUTE) }];
    const release = (since: string) => rowOf([item({ kind: "release", name: "patch", since })], [], { escalated });
    expect(items(release(AT), 2 * MINUTE)).toMatchObject([{ kind: "failure", about: { type: "failure", escalated: { why: "公開の権限が無い", todo: "レジストリの権限を付ける" } } }]);
    expect(items(release(at(5 * MINUTE)), 6 * MINUTE)).toEqual([]);
  });

  it("認証切れは、失敗としてでなく「再ログイン」として、待たせずに理由を添えて出す", () => {
    const [found, ...rest] = items(rowOf([item({ kind: "auth", name: "claude", result: "auth_stopped", reason: "ログインが切れている" })], []));
    expect(rest).toEqual([]);
    expect(found).toMatchObject({ kind: "login", about: { type: "login", reason: "ログインが切れている" }, to: expect.stringContaining("item=auth") });
  });

  it("API が会話へ送る文は、フロントの「会話に対処を頼む」が日本語で送る文と同じ", () => {
    const template = ja.screens.approvals.detail.askText;
    const fact = { repo: "web", github: "acme/web", name: "#3", title: "絞り込み", reason: "止まった" };
    const text = (reason: string, record: string) => template.replace("{{title}}", failureTitle(fact)).replace("{{reason}}", reason).replace("{{record}}", record);
    expect(askFixText(fact)).toBe(text("止まった", "acme/web"));
    expect(askFixText({ ...fact, repo: "-", github: null, reason: null })).toBe(template.replace("{{title}}", "#3 絞り込み").replace("{{reason}}", ja.screens.approvals.detail.noReason).replace("{{record}}", ja.screens.approvals.detail.sessionRepository));
  });
});
