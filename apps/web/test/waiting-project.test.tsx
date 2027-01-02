// @vitest-environment jsdom
import approvalsGetDoc from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { type LocalQuestion, localQuestionDigest } from "@nd-factory/contracts/local-question";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FrameState, ListRow, RouteClient } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { ApprovalsScreen } from "../src/screens/approvals.tsx";
import { approvalKey, type BellItem, bellItems } from "../src/screens/frame/bell-items.ts";
import { NO_KEPT_DRAFTS } from "../src/screens/local/kept-draft.ts";
import { QuestionAnswer, type QuestionAnswers, QuestionAnswersContext } from "../src/screens/local/question-answer.tsx";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import type { Approval } from "../src/screens/shared/approval-material.tsx";
import { AnswerProjectContext } from "../src/screens/shared/shown-project.tsx";
import type { ProjectsSource } from "../src/screens/waiting-list.tsx";
import { NOW, render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 「承認待ち・問い合わせ」の行と詳細に、どのプロジェクトの依頼かを先に出すこと（#4038）。長い名前が途中で切れる見た目は Pull Request の画像で見る

const PC = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a012";
const NAME = "acme の請求と入金を扱う、名前のとても長いプロジェクト";
const REPOSITORY = "acme/billing";
const PLACE = { machine_id: PC, container_id: SES, session_id: "organizer-1" };
const CONTAINER = { machine_id: PC, session_id: SES, project_id: PROJECT, repository: REPOSITORY, name: "acme-session", state: "running", problem: null, dismissed_runs: [], dismissed_items: [], continued_run: null } as unknown as ListRow<"session_containers.list">;
// 再開のボタンは、止まったセッションにだけ出る
const STOPPED = { ...CONTAINER, state: "stopped" } as typeof CONTAINER;

const DETAILS = (approvalsGetDoc as unknown as { normal: { item: Approval }[] }).normal.map(({ item }) => item);
const approvalOf = (gate: Approval["gate"]): Approval => {
  const found = DETAILS.find((item) => item.gate === gate)!;
  return { ...found, state: "waiting", can_answer: true, project_id: PROJECT as never, issues: [], place: { ...PLACE, repository: REPOSITORY } as never };
};

const itemOf = (kind: BellItem["kind"], about: BellItem["about"], over: Partial<BellItem> = {}): BellItem => ({ kind, key: `${kind}:1`, title: "依頼の題", session: "acme-session", machine: "acme-pc", since: "2026-01-02T00:00:00.000Z", to: "/to", sessionKey: null, place: PLACE, about, ...over });
const orphan = { place: null, container: SES } as const;
const confirmation = { confirmation_id: "cnf_01935b4e-7c2a-7d10-8f3e-00000000fc01", connector: "notion", connection_id: "cnn_01935b4e-7c2a-7d10-8f3e-00000000fb01", account_group: "default", session_id: SES, tool: "notion-update-page", host: null, created_at: "2026-01-02T00:00:00.000Z", expires_at: "2026-01-09T00:00:00.000Z" } as unknown as ListRow<"connector_confirmations.list">;
const run = { issue: 12, updatedAt: "2026-01-02T00:00:00.000Z", step: "検査する", stepId: "check", reason: "落ちた" };
const ITEMS: readonly BellItem[] = [
  itemOf("question", { type: "question", openQuestions: [] }),
  itemOf("permission", { type: "permission", choice: "other" }),
  itemOf("browser", { type: "browser", approval: { command: "gh auth refresh", url: "https://github.com/login/device", code: "ABCD-1234", expires_at: "2026-01-09T00:00:00.000Z" } }),
  itemOf("failure", { type: "failure", reason: "落ちた", run, item: null }),
  itemOf("interrupted", { type: "interrupted", cause: "stop", continueProblem: null, run, item: null }),
  itemOf("login", { type: "login" }, orphan),
  itemOf("resume", { type: "resume", count: 2, machineId: PC, containerId: SES }, orphan),
  itemOf("connector", { type: "connector", confirmation }, orphan),
];
const APPROVALS = (["ask", "design", "verify", "issue_request", "release", "merge", "requirement"] as const).map(approvalOf);

type Options = { approvals?: readonly Approval[]; items?: readonly BellItem[]; at?: string; projects?: readonly { project_id: string; name: string }[]; containers?: readonly (typeof CONTAINER)[]; locale?: "ja" | "en"; listed?: boolean };

async function screen({ approvals = [], items = [], at, projects = [{ project_id: PROJECT, name: NAME }], containers = [CONTAINER], locale = "ja", listed = true }: Options) {
  const { client } = clientOf({
    "approvals.list": () => ({ ok: true, items: listed ? approvals : [], next_cursor: null }),
    "approvals.get": ({ approval_id }) => ({ ok: true, item: approvals.find((approval) => approval.approval_id === approval_id) }),
    "notices.list": () => ({ ok: true, items: [], next_cursor: null }),
    "connector_confirmations.get": () => ({ ok: true, item: { ...confirmation, state: "waiting", arguments_json: JSON.stringify({ page_id: "example-page" }) } }),
    "local_inputs.list": () => ({ ok: true, items: [], next_cursor: null }),
  });
  const source = (async () => ({ kind: "ok", items: projects.map((project) => ({ team_id: "team_a", ...project })) })) as unknown as ProjectsSource;
  const machines = [{ machine_id: PC, name: "acme-pc", state: "online", paused: false, containers: "ready", places: [] }] as unknown as typeof NO_FEED.machines;
  const { host } = render(
    <SessionFeedContext value={{ ...NO_FEED, kind: "ready", bell: items, machines, containers }}>
      <ApprovalsScreen client={client as unknown as RouteClient<"R16">} io={{ ...io, device: null }} role="unknown" frame={{ projectNames: new Map() } as unknown as FrameState} self={null} params={{}} projects={source} />
    </SessionFeedContext>,
    createI18n(locale, "UTC", () => NOW),
    at === undefined ? "/approvals" : `/approvals?item=${encodeURIComponent(at)}`,
  );
  await settle();
  return host;
}

const rowsIn = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>(".nd-queue-row")];
const detailIn = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-part="detail"]')!;
/** 「プロジェクト」の印の絵があり、読み上げる文が text である */
const expectName = (element: Element | null | undefined, text: string) => {
  expect(element?.textContent).toBe(text);
  expect(element?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
};

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(() => {
  unmountAll();
  Reflect.deleteProperty(window, "matchMedia");
});

describe("一覧の行", () => {
  it("どの種類でも、プロジェクトの名前を行の先頭に 1 回だけ、補足の文でなく出す", async () => {
    const rows = rowsIn(await screen({ approvals: APPROVALS, items: ITEMS }));
    expect(rows).toHaveLength(APPROVALS.length + ITEMS.length);
    for (const row of rows) {
      const first = row.firstElementChild!;
      expect(first.className).toBe("nd-project-name");
      expectName(first, `プロジェクト: ${NAME}`);
      expect(row.textContent!.split(NAME)).toHaveLength(2);
      // 種類の印と題は、名前の後ろ
      expect(first.nextElementSibling?.className).toContain("nd-badge");
    }
  });

  it("結び付くプロジェクトが無ければそう出し、名前を読めなければ、ID も出さず読めないと出す", async () => {
    const devContainer = itemOf("permission", { type: "permission", choice: "other" }, { place: { ...PLACE, container_id: "dev-1" } });
    const gone = itemOf("connector", { type: "connector", confirmation }, { place: null, container: "ses_01935b4e-7c2a-7d10-8f3e-00000000e999" });
    const host = await screen({ items: [devContainer, itemOf("browser", ITEMS[2]!.about), gone], projects: [] });
    expect(rowsIn(host).map((row) => row.firstElementChild!.textContent)).toEqual(["プロジェクトなし", "プロジェクトの名前を読めません", "プロジェクトの名前を読めません"]);
    expect(host.textContent).not.toContain(PROJECT);
  });
});

describe("詳細", () => {
  const CASES = [...APPROVALS.map((approval) => [approval.gate, approvalKey(approval.approval_id)] as const), ...ITEMS.map((item) => [item.kind, item.key] as const)];

  it.each(CASES)("%s の詳細は、題のすぐ上にプロジェクトの名前の全体とリポジトリを、ボタンのそばにも名前を出す", async (kind, key) => {
    const detail = detailIn(await screen({ approvals: APPROVALS, items: ITEMS, at: key, containers: kind === "resume" ? [STOPPED] : [CONTAINER] }));
    const head = detail.querySelector('[data-part="detail-project"]')!;
    expectName(head.querySelector(".nd-project-name"), `プロジェクト: ${NAME}`);
    expect(head.querySelector('[data-part="repositories"]')?.textContent).toBe(REPOSITORY);
    expect(head.nextElementSibling?.querySelector('[data-part="detail-head"]')).not.toBeNull();
    // 標準の質問は、問いを読むまで答えの欄が無い。欄は下のテストで見る
    if (key !== "question:1") expectName(detail.querySelector('[data-part="answer-project"] .nd-project-name'), `プロジェクト: ${NAME}`);
  });

  it("承認のボタンと同じ並びの先頭に、名前を出す", async () => {
    const detail = detailIn(await screen({ approvals: APPROVALS, at: approvalKey(approvalOf("design").approval_id) }));
    expect(detail.querySelector(".nd-answer-bar")?.firstElementChild?.getAttribute("data-part")).toBe("answer-project");
  });

  it("標準の質問（AskUserQuestion）は、送るボタンのすぐ上に名前を出し、会話の中のカードには出さない", () => {
    const questions = [{ question: "どの案にするか", header: "案", multiSelect: false, options: [{ label: "A", description: "" }] }] as unknown as readonly LocalQuestion[];
    const open = `${localQuestionDigest(questions)}-20260102T000000000Z`;
    const answers: QuestionAnswers = { openQuestions: [open], inputs: [], online: true, held: false, busy: false, send: () => {}, withdraw: () => {}, draft: null, kept: NO_KEPT_DRAFTS };
    const card = <QuestionAnswersContext value={answers}><QuestionAnswer questions={questions}>読むだけ</QuestionAnswer></QuestionAnswersContext>;
    const { host, rerender } = render(<AnswerProjectContext value={{ name: { kind: "named", text: NAME }, repositories: [] }}>{card}</AnswerProjectContext>);
    const shown = host.querySelector('[data-part="answer-project"]');
    expectName(shown?.querySelector(".nd-project-name"), `プロジェクト: ${NAME}`);
    expect(shown?.nextElementSibling?.querySelector("button")).not.toBeNull();
    rerender(card);
    expect([host.querySelector("button") === null, host.querySelector('[data-part="answer-project"]')]).toEqual([false, null]);
  });

  it("失敗した実行のリポジトリが分かれば、セッションのリポジトリでなくそれを添える", async () => {
    const failure = itemOf("failure", { type: "failure", reason: "落ちた", run: null, item: null, recordAt: "acme/shared" });
    const detail = detailIn(await screen({ items: [failure], at: failure.key }));
    expect(detail.querySelector('[data-part="repositories"]')?.textContent).toBe("acme/shared");
  });

  it("一覧に無い依頼でも、読めたら題の上にプロジェクトの名前を出す", async () => {
    // 一覧に無い依頼を開くのは、640 px 以上だけ。jsdom は matchMedia を持たない
    const matchMedia = (query: string) => ({ matches: query === "(min-width: 640px)", addEventListener: () => {}, removeEventListener: () => {} });
    Object.defineProperty(window, "matchMedia", { value: matchMedia, configurable: true });
    const approval = approvalOf("ask");
    const detail = detailIn(await screen({ approvals: [approval], listed: false, at: approvalKey(approval.approval_id) }));
    expectName(detail.firstElementChild?.querySelector(".nd-project-name"), `プロジェクト: ${NAME}`);
    expect(detail.querySelector('[data-part="answer-project"]')).not.toBeNull();
  });
});

it("英語でも、プロジェクトだと分かる語を出す", async () => {
  const devContainer = itemOf("permission", { type: "permission", choice: "other" }, { place: { ...PLACE, container_id: "dev-1" } });
  const named = rowsIn(await screen({ items: [ITEMS[1]!, devContainer], locale: "en" }));
  expect(named.map((row) => row.firstElementChild!.textContent)).toEqual([`Project: ${NAME}`, "No project"]);
  unmountAll();
  const unread = rowsIn(await screen({ items: [ITEMS[1]!], projects: [], locale: "en" }));
  expect(unread[0]!.firstElementChild!.textContent).toBe("Project name unavailable");
});

it("会話が残っていない再ログインの行にも、もとのセッションのコンテナが付く", () => {
  const failed = { ...CONTAINER, state: "failed", problem: { code: "claude_login_required" } } as unknown as typeof CONTAINER;
  const items = bellItems({ rows: [], machines: [{ machine_id: PC, name: "acme-pc" }] as never, containers: [failed], failures: [], approvals: [], confirmations: [confirmation], authRequests: [], teams: [{ team_id: "team_a" }], projects: [{ project_id: PROJECT, team_id: "team_a" }], now: NOW });
  expect(items?.map(({ kind, container }) => [kind, container])).toEqual([["login", SES], ["connector", SES]]);
});
