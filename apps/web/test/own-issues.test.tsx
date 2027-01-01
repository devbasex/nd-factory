import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ListRow, RouteClient, ScreenIo } from "../src/app/operations.ts";
import { createI18n } from "../src/i18n/context.ts";
import { reasonKey } from "../src/i18n/translate.ts";
import type { ApiReply } from "../src/offline/api-transport.ts";
import { type OwnIssue, type OwnIssues, useQueueAdds } from "../src/screens/local/queue-adds.tsx";
import type { OrderBlock } from "../src/screens/local/queue-order.tsx";
import { QueuePanelBody } from "../src/screens/local/queue-panel.tsx";
import type { SessionQueue } from "../src/screens/local/queue-view.ts";
import { buttonNamed, click, NOW, render, unmountAll } from "./support/render.tsx";
import { settle } from "./support/screen-io.ts";

const t = createI18n("ja", "UTC", () => NOW).t;

// 進捗のパネルの「自分のIssue / Ticket」と「自分が起票したIssue / Ticket」のカードと、計画に入れる頼みの表示（#2616）。値はどれも作り物。
// ドラッグと、行の高さ・メニューの位置は e2e/own-issues.spec.ts、メニューの矢印キーは ui.test.tsx が確かめる

type ContainerRow = ListRow<"session_containers.list">;
type Add = NonNullable<ContainerRow["queue_adds"]>[number];

const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const ADD = "01935b4e-7c2a-7d10-8f3e-000000000d02";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const issue = (number: number, over: Partial<OwnIssue> = {}): OwnIssue => ({ github: "acme/web", number, title: `題 ${number}`, url: `https://github.com/acme/web/issues/${number}`, updated_at: ago(number), reason: null, ...over });
const foundOf = (over: Partial<OwnIssues> = {}): OwnIssues => ({ machine_id: MACHINE, session_id: SES, reading: false, read_at: ago(0), problem: null, repositories: [{ github: "acme/web" }], issues: [], ...over }) as OwnIssues;
const queued = (name: string, over: Partial<SessionQueue["items"][number]> = {}): SessionQueue["items"][number] => ({ kind: "issue", repo: "web", github: "acme/web", name, result: "queued", reason: null, title: null, position: 1, waits: [{ kind: "slot", issues: [] }], ...over });
const queueOf = (...items: SessionQueue["items"]): SessionQueue => ({ command: "supervisor", status_version: "1", state: "running", concurrency: 1, running: 0, order: true, items, runs: [] });
const addOf = (over: Partial<Add>): Add => ({ add_id: ADD, github: "acme/web", tracker: "github", number: 5, how: { kind: "plan", before: null }, state: "pending", problem: null, at: ago(1), ...over }) as Add;

const io = {
  online: () => true,
  readTime: async () => null,
  device: null,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW },
} as unknown as ScreenIo;

type Options = { found?: OwnIssues | null; authored?: OwnIssues | null; queue?: SessionQueue | null; adds?: Add[]; block?: OrderBlock | null; refused?: string; locale?: "ja" | "en"; consultation?: ContainerRow["consultation"] };

function setup({ found = foundOf(), authored = foundOf(), queue = queueOf(queued("#11")), adds = [], block = null, refused, locale = "ja", consultation = null }: Options = {}) {
  const sent: { name: string; item: Record<string, unknown> }[] = [];
  let refusal = refused;
  const reply = (result: unknown): ApiReply => ({ kind: "response", status: 200, result: { ok: true, results: [result] as never }, retryAfter: null, date: null, owner: SESSION });
  const client = {
    call: async (name: string, items: readonly Record<string, unknown>[]): Promise<ApiReply> => {
      sent.push({ name, item: items[0]! });
      if (name === "session_own_issues.get") {
        const read = items[0]!["authored"] === true ? authored : found;
        return read === null ? { kind: "network" } as ApiReply : reply({ ok: true, item: read });
      }
      return reply(refusal === undefined ? { ok: true, item: { session_id: SES, add_id: ADD } } : { ok: false, status: 409, reason: refusal });
    },
  } as unknown as RouteClient<"R17">;
  function Panel({ now, list }: { now: SessionQueue | null; list: Add[] }) {
    const container = { machine_id: MACHINE, session_id: SES, state: "running", consultation, queue_adds: list } as unknown as ContainerRow;
    const own = useQueueAdds(client, io, { container, queue: now, block });
    return <QueuePanelBody queue={now} own={own} receivedAt={null} halted={false} search="" now={NOW} />;
  }
  const { host, rerender } = render(<Panel now={queue} list={adds} />, createI18n(locale, "UTC", () => NOW));
  return { host, sent, accept: () => void (refusal = undefined), next: (now: SessionQueue | null, list: Add[]) => rerender(<Panel now={now} list={list} />) };
}

const card = (host: HTMLElement) => host.querySelector<HTMLElement>('section[data-card="own"]');
const authoredCard = (host: HTMLElement) => host.querySelector<HTMLElement>('section[data-card="authored"]')!;
const before = (host: HTMLElement) => host.querySelector<HTMLElement>('section[data-card="before"]')!;
const ownRows = (host: HTMLElement) => [...card(host)!.querySelectorAll("[data-own]")].map((row) => row.getAttribute("data-own"));
const part = (host: HTMLElement, name: string) => host.querySelector(`[data-part="${name}"]`);

/** カードを開く。jsdom は toggle を遅れて知らせるので、届くまで待つ */
async function open(host: HTMLElement, section = card(host)!): Promise<void> {
  await act(async () => void (section.querySelector("details")!.open = true));
  await settle();
}
/** 「⋯」を開いて、項目の名前と、読み上げで項目に結び付く説明を読む */
function menuOf(host: HTMLElement, key: string): { item: string | null | undefined; description: string | null | undefined } {
  const row = card(host)!.querySelector(`[data-own="${key}"]`)!;
  click(row.querySelector(".nd-menu-button"));
  const item = row.querySelector('[data-control="own-add"]');
  const id = item?.getAttribute("aria-describedby");
  const description = id == null ? undefined : document.getElementById(id)?.textContent;
  click(row.querySelector(".nd-menu-button"));
  return { item: item?.textContent, description };
}
/** 題の右の短いラベル。shown は目に見える文字、spoken は読み上げの文 */
function stateOf(host: HTMLElement, key: string) {
  const label = card(host)!.querySelector(`[data-own="${key}"] [data-part="own-state"]`);
  return label === null ? null : { role: label.getAttribute("role"), shown: label.querySelector("[aria-hidden]")?.textContent, spoken: label.querySelector(":scope > :not([aria-hidden])")?.textContent };
}
async function choose(host: HTMLElement, key: string): Promise<void> {
  click(card(host)!.querySelector(`[data-own="${key}"] .nd-menu-button`));
  click(card(host)!.querySelector(`[data-own="${key}"] [data-control="own-add"]`));
  await settle();
}

beforeEach(() => {
  const locks = { request: async (name: string, _o: unknown, fn: (lock: unknown) => Promise<unknown>) => fn({ name }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(unmountAll);

describe("カードの読み取り", () => {
  it.each([["ja", "自分のIssue / Ticket"], ["en", "My Issues / Tickets"]] as const)("閉じて始まり、開くまで読まず、件数も出さない（%s）", async (locale, name) => {
    const { host, sent } = setup({ locale, found: foundOf({ issues: [issue(1)] }) });
    await settle();
    expect(card(host)!.querySelector("details")!.open).toBe(false);
    expect(part(card(host)!, "card-name")?.textContent).toBe(name);
    expect(sent).toEqual([]);
    await open(host);
    expect(sent).toEqual([{ name: "session_own_issues.get", item: { machine_id: MACHINE, session_id: SES } }]);
    expect(part(card(host)!, "card-name")?.textContent).toBe(`${name} 1`);
  });

  it("50 件を更新の新しい順に出し、51 件目からは件数と一覧へのリンクにする。「更新」で読み直す", async () => {
    const url = "https://github.com/acme/web/issues?q=is%3Aopen";
    const numbers = Array.from({ length: 50 }, (_, i) => i + 101);
    const { host, sent } = setup({ found: foundOf({ repositories: [{ github: "acme/web", rest: { count: 12, url } }], issues: numbers.map((n) => issue(n, { reason: "out_of_scope" })) }) });
    await open(host);
    expect(ownRows(host)).toEqual(numbers.map((n) => `acme/web#${n}`));
    expect(part(host, "own-count")?.textContent).toBe("62");
    const more = part(host, "own-more")!.querySelector("a")!;
    expect([more.textContent, more.getAttribute("href")]).toEqual(["ほか 12 件", url]);
    const first = card(host)!.querySelector('[data-own="acme/web#101"]')!;
    expect(first.querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/web/issues/101");
    click(card(host)!.querySelector('[data-control="own-refresh"]'));
    await settle();
    expect(sent.at(-1)?.item).toEqual({ machine_id: MACHINE, session_id: SES, refresh: true });
  });

  it.each([
    ["GitHub に届かない", foundOf({ problem: "unreachable", repositories: [] }), "own-problem", "GitHub に接続できない"],
    ["つないでいない", foundOf({ problem: "not_linked", repositories: [] }), "own-problem", "GitHub のアカウントを連携していない"],
    ["nd ランタイムが古い", foundOf({ problem: "runtime_outdated", repositories: [] }), "own-problem", "nd ランタイムが古い"],
    ["API に届かない", null, "own-failed", "読み込めませんでした"],
  ] as const)("読めないとき（%s）は、カードの中に理由を出し、ほかのカードは今のまま出す", async (_name, found, name, text) => {
    const { host } = setup({ found });
    const others = before(host).textContent;
    await open(host);
    expect(part(card(host)!, name)?.textContent).toContain(text);
    expect(part(host, "own-count")).toBeNull();
    expect(before(host).textContent).toBe(others);
  });

  it("1 つのリポジトリだけを読めなければ、その理由をそのリポジトリに出し、ほかの行は出す", async () => {
    const { host } = setup({ found: foundOf({ repositories: [{ github: "acme/web" }, { github: "acme/api", tracker: { kind: "redmine", url: null }, unread: "auth" }], issues: [issue(1)] }) });
    await open(host);
    expect(ownRows(host)).toEqual(["acme/web#1"]);
    expect(host.querySelector('[data-repo="acme/api"] [data-part="own-unread"]')?.textContent).toContain("Redmine の認証に失敗");
  });

  it("「実行してよい範囲の外」は行に出さず、「⋯」のメニューの項目の説明で読める。理由の無い行のメニューには出さない", async () => {
    const { host } = setup({ found: foundOf({ issues: [issue(1, { reason: "out_of_scope" }), issue(2)] }) });
    await open(host);
    expect(card(host)!.textContent).not.toContain("実行してよい範囲の外");
    expect(menuOf(host, "acme/web#1")).toEqual({ item: "計画に入れる", description: "実行してよい範囲の外" });
    expect(menuOf(host, "acme/web#2")).toEqual({ item: "計画に入れる", description: undefined });
  });

  it.each([
    ["ja", "repo_not_in_plan", "計画に無いリポジトリ"],
    ["ja", "repo_left", "計画から除いたリポジトリ"],
  ] as const)("リポジトリの全体に当てはまる理由は、リポジトリの名前の横に 1 回だけ出す（%s・%s）", async (locale, reason, text) => {
    const { host } = setup({ locale, found: foundOf({ repositories: [{ github: "acme/web" }, { github: "acme/api" }], issues: [issue(1, { reason }), issue(2, { reason }), issue(3, { github: "acme/api" })] }) });
    await open(host);
    expect(card(host)!.textContent!.split(text)).toHaveLength(2);
    const label = part(host, "own-repo-reason")!;
    expect([label.textContent, label.previousElementSibling?.textContent]).toEqual([text, "acme/web"]);
  });

  it("持ち主でなければカードを出さない。実行の無いセッションでも、持ち主には出す", () => {
    expect(card(setup({ block: "not_owner" }).host)).toBeNull();
    expect(card(setup({ queue: null }).host)).not.toBeNull();
  });

  it("ミッションのセッションでは、開発のセッションと同じに出す。テーマの相談には出さない（#2422）", () => {
    const theme = { theme_id: "thm_a", web: false } as NonNullable<ContainerRow["consultation"]>;
    expect(card(setup({ consultation: { ...theme, mission: true } }).host)).not.toBeNull();
    expect(card(setup({ consultation: theme }).host)).toBeNull();
  });
});

// 現状固定（#3961）: カードを分ける前の、読み直しと件数の出方を記録する
describe("カードの読み直しと件数（現状固定）", () => {
  const counted = (over: Partial<OwnIssues>) => foundOf({ issues: [issue(5), issue(11)], ...over });

  it.each([
    ["初めて読んでいる", counted({ reading: true, read_at: null }), "nd-note", null],
    ["一覧を出したまま読み直している", counted({ reading: true }), "nd-visually-hidden", "1"],
  ] as const)("%s間は、読んでいることを知らせる", async (_name, found, className, count) => {
    const { host } = setup({ found });
    await open(host);
    const reading = part(card(host)!, "own-reading");
    expect([reading?.className, reading?.getAttribute("role")]).toEqual([className, "status"]);
    expect(part(card(host)!, "own-count")?.textContent ?? null).toBe(count);
  });

  it("読み終えたら、読んでいることも失敗も出さず、計画にあるものを件数に入れない", async () => {
    const { host } = setup({ found: counted({}) });
    await open(host);
    expect(["own-reading", "own-failed", "own-problem", "own-next"].map((name) => part(card(host)!, name))).toEqual([null, null, null, null]);
    expect(part(card(host)!, "own-count")?.textContent).toBe("1");
  });

  it.each([
    ["残りが下限の数", { repositories: [{ github: "acme/web", rest: { count: 3, url: "https://github.com/acme/web/issues", at_least: true } }] }, "4+"],
    ["読んでいないリポジトリがある", { repositories_rest: 2 }, "1+"],
  ] as const)("%sなら、件数に + を付ける", async (_name, over, count) => {
    const { host } = setup({ found: counted(over as unknown as Partial<OwnIssues>) });
    await open(host);
    expect(part(card(host)!, "own-count")?.textContent).toBe(count);
  });
});

describe("自分が起票したもののカード（#3063）", () => {
  const openAuthored = async (authored: OwnIssues | null, over: Options = {}) => {
    const at = setup({ authored, ...over });
    await open(at.host, authoredCard(at.host));
    return { ...at, section: authoredCard(at.host) };
  };
  const rowsOf = (section: HTMLElement) => [...section.querySelectorAll("[data-own]")].map((row) => [row.getAttribute("data-own"), part(row as HTMLElement, "own-assignees")?.textContent]);

  it.each([["ja", "自分が起票したIssue / Ticket", "担当者なし"], ["en", "Issues / Tickets I Created", "Unassigned"]] as const)("自分のカードのすぐ下に閉じて出し、開くと起票したものだけを読み、担当者を出す（%s）", async (locale, name, unassigned) => {
    const { host, sent } = setup({ locale, authored: foundOf({ issues: [issue(1, { assignees: [] }), issue(2, { assignees: ["hanako", "taro"] })] }) });
    await settle();
    const section = authoredCard(host);
    expect(card(host)!.nextElementSibling).toBe(section);
    expect([section.querySelector("details")!.open, part(section, "card-name")?.textContent, sent.length]).toEqual([false, name, 0]);
    await open(host, section);
    expect(sent).toEqual([{ name: "session_own_issues.get", item: { machine_id: MACHINE, session_id: SES, authored: true } }]);
    expect(rowsOf(section)).toEqual([["acme/web#1", unassigned], ["acme/web#2", "hanako・taro"]]);
    expect(card(host)!.querySelector("details")!.open).toBe(false);
  });

  it("計画にあるものは出さない。担当者の全部は「⋯」のメニューでも読める", async () => {
    const { section } = await openAuthored(foundOf({ issues: [issue(11, { assignees: [] }), issue(12, { assignees: ["hanako", "taro"] })] }));
    expect(rowsOf(section).map(([key]) => key)).toEqual(["acme/web#12"]);
    click(section.querySelector(".nd-menu-button"));
    expect(section.querySelector(".nd-menu-panel")?.textContent).toContain("担当者: hanako・taro");
  });

  it("自分が担当のもののカードには、担当者を出さない", async () => {
    const { host } = setup({ found: foundOf({ issues: [issue(1)] }) });
    await open(host);
    expect(rowsOf(card(host)!)).toEqual([["acme/web#1", undefined]]);
  });

  it("51 件目からは、件数と一覧へのリンクにする", async () => {
    const url = "https://github.com/acme/web/issues?q=author%3A%40me";
    const { section } = await openAuthored(foundOf({ repositories: [{ github: "acme/web", rest: { count: 3, url } }], issues: Array.from({ length: 50 }, (_, i) => issue(i + 101, { assignees: [] })) }));
    const link = part(section, "own-more")!.querySelector("a")!;
    expect([part(section, "own-count")?.textContent, link.textContent, link.getAttribute("href")]).toEqual(["53", "ほか 3 件", url]);
  });

  it("Redmine のチケットは #R番号・題・担当者と Redmine のリンクで出す", async () => {
    const url = "https://redmine.example.com/issues/4321";
    const { section } = await openAuthored(foundOf({ repositories: [{ github: "acme/api", tracker: { kind: "redmine", url: "https://redmine.example.com" } }], issues: [issue(4321, { github: "acme/api", title: "請求の一覧", url, assignees: ["山田 花子"] })] }));
    const link = section.querySelector('[data-own="acme/api#4321"] a')!;
    expect([link.textContent, link.getAttribute("href")]).toEqual(["#R4321", url]);
    expect(section.textContent).toContain("請求の一覧山田 花子");
  });

  it.each([
    ["GitHub に届かない", foundOf({ problem: "unreachable", repositories: [] }), "own-problem", "GitHub に接続できない"],
    ["つないでいない", foundOf({ problem: "not_linked", repositories: [] }), "own-problem", "GitHub のアカウントを連携していない"],
    ["アカウントが違う", foundOf({ problem: "account_mismatch", repositories: [] }), "own-problem", "連携した GitHub のアカウントと違う"],
    ["nd ランタイムが古い", foundOf({ problem: "runtime_outdated", repositories: [] }), "own-problem", "nd ランタイムが古い"],
    ["API に届かない", null, "own-failed", "読み込めませんでした"],
  ] as const)("読めないとき（%s）は、このカードの中だけに理由を出す", async (_name, authored, name, text) => {
    const { host, section } = await openAuthored(authored, { found: foundOf({ issues: [issue(1)] }) });
    expect(part(section, name)?.textContent).toContain(text);
    await open(host);
    expect(ownRows(host)).toEqual(["acme/web#1"]);
    expect(part(card(host)!, name)).toBeNull();
  });
});

describe("計画に入れる", () => {
  it("自分が起票したものも「⋯」から順番待ちの末尾に入れられ、押した行は着手前へ移り、フォーカスはカードの見出しに残る", async () => {
    const { host, sent } = setup({ authored: foundOf({ issues: [{ ...issue(32), assignees: [] }] }) });
    await open(host, authoredCard(host));
    const row = () => authoredCard(host).querySelector('[data-own="acme/web#32"]');
    click(row()!.querySelector(".nd-menu-button"));
    click(row()!.querySelector('[data-control="own-add"]'));
    await settle();
    expect(sent.at(-1)).toEqual({ name: "session_queue_issues.add", item: expect.objectContaining({ github: "acme/web", tracker: "github", number: 32, how: { kind: "plan", before: null } }) });
    expect(row()).toBeNull();
    expect([...before(host).querySelectorAll("li[data-entry], li[data-placing]")].map((li) => li.getAttribute("data-entry") ?? li.getAttribute("data-placing"))).toEqual(["web/#11", expect.stringContaining("#32")]);
    expect(document.activeElement).toBe(authoredCard(host).querySelector("summary"));
  });

  it("Redmine のチケットは #R番号 と Redmine のリンク・題で出し、管理先を添えて頼む", async () => {
    const url = "https://redmine.example.com/issues/4321";
    const { host, sent } = setup({ found: foundOf({ repositories: [{ github: "acme/api", tracker: { kind: "redmine", url: "https://redmine.example.com" } }], issues: [issue(4321, { github: "acme/api", title: "請求の一覧", url })] }) });
    await open(host);
    const link = card(host)!.querySelector('[data-own="acme/api#4321"] a')!;
    expect([link.textContent, link.getAttribute("href")]).toEqual(["#R4321", url]);
    expect(card(host)!.textContent).toContain("請求の一覧");
    await choose(host, "acme/api#4321");
    expect(sent.at(-1)).toEqual({ name: "session_queue_issues.add", item: expect.objectContaining({ machine_id: MACHINE, session_id: SES, github: "acme/api", tracker: "redmine", number: 4321, how: { kind: "plan", before: null } }) });
    expect(before(host).querySelector('[data-placing="acme/api#4321"]')?.textContent).toContain("#R4321請求の一覧計画に入れています");
    expect(ownRows(host)).toEqual([]);
  });

  it("計画が空でも、頼んでいる途中の Issue を着手前のカードに出し、計画に入る Issue が無いことも残す", () => {
    const { host } = setup({ queue: { ...queueOf(), state: null }, adds: [addOf({})] });
    expect([...before(host).querySelectorAll("[data-placing]")].map((row) => row.getAttribute("data-placing"))).toEqual(["acme/web#5"]);
    expect(before(host).querySelector('[data-part="card-name"]')?.textContent).toBe("着手前 1");
    expect(part(host, "queue-empty")).not.toBeNull();
    expect(card(host)).not.toBeNull();
  });

  it("計画に現れたら普通の行に替わり、条件を待つ側に入ったら、移ったことを知らせる", async () => {
    const { host, next } = setup({ adds: [addOf({})] });
    expect(before(host).querySelector("[data-placing]")).not.toBeNull();
    next(queueOf(queued("#11"), queued("#5", { position: 2 })), [addOf({ state: "applied" })]);
    expect(before(host).querySelector("[data-placing]")).toBeNull();
    expect(before(host).querySelector('[data-entry="web/#5"]')).not.toBeNull();
    expect(part(host, "own-held")).toBeNull();
    next(queueOf(queued("#11"), queued("#5", { result: "blocked" })), [addOf({ state: "applied" })]);
    expect(part(host, "own-held")?.textContent).toContain("#5 は、着手の条件が残っているため");
  });

  it("落とした位置の行の前に出し、その行がもう無ければリポジトリの先頭に出す", () => {
    const at = (name: string) => {
      const { host } = setup({ queue: queueOf(queued("#11"), queued("#12", { position: 2 })), adds: [addOf({ how: { kind: "plan", before: name } })] });
      return [...before(host).querySelectorAll("[data-entry], [data-placing]")].map((row) => row.getAttribute("data-entry") ?? row.getAttribute("data-placing"));
    };
    expect(at("#12")).toEqual(["web/#11", "acme/web#5", "web/#12"]);
    expect(at("#99")).toEqual(["acme/web#5", "web/#11", "web/#12"]);
  });

  it.each([
    ["NDF が断った", addOf({ state: "failed", problem: "計画が中断しています" }), "alert", "失敗", "計画に入れられませんでした。理由: 計画が中断しています"],
    ["1 件だけの実行を断った", addOf({ how: { kind: "run_once" }, state: "failed", problem: "実行の上限です" }), "alert", "失敗", "実行できませんでした。理由: 実行の上限です"],
    ["実行を依頼している", addOf({ how: { kind: "run_once" } }), "status", "依頼中", "実行を依頼しています"],
    ["NDF は受けたが、待っても計画に現れない", addOf({ state: "applied", at: ago(6) }), "status", "反映待ち", "NDF は受け付けましたが、進捗にまだ現れていません"],
  ] as const)("%s ときは、元のカードの行に短いラベルを出し、全文を読み上げと「⋯」のメニューで伝える", async (_name, add, role, shown, spoken) => {
    const { host } = setup({ adds: [add], found: foundOf({ issues: [issue(5)] }) });
    await open(host);
    expect(before(host).querySelector("[data-placing]")).toBeNull();
    expect(stateOf(host, "acme/web#5")).toEqual({ role, shown, spoken });
    expect(menuOf(host, "acme/web#5").description).toBe(spoken);
  });

  it("API が断ったら元のカードへ戻し、次の Issue を頼んでも、断られた理由を残す", async () => {
    const { host } = setup({ refused: "queue_adds_full", found: foundOf({ issues: [issue(5), issue(6)] }) });
    await open(host);
    await choose(host, "acme/web#5");
    const failed = () => stateOf(host, "acme/web#5")?.spoken;
    expect(failed()).toContain("上限の 20 件に達しています");
    await choose(host, "acme/web#6");
    expect(failed()).toContain("上限の 20 件に達しています");
  });

  it("追加の上限に達したら、失敗と出さずに待てばよいことを出し、頼んだ Issue を残して、空けば同じ内容で送れる（#3687）", async () => {
    const { host, sent, accept } = setup({ refused: "queue_adds_full", found: foundOf({ issues: [issue(5)] }) });
    await open(host);
    await choose(host, "acme/web#5");
    expect(stateOf(host, "acme/web#5")).toMatchObject({ role: "status", shown: "上限待ち", spoken: expect.stringContaining("頼んだ Issue は残っています") });
    const refused = part(card(host)!, "own-refused") as HTMLElement;
    expect(refused.querySelector(".nd-error")).toBeNull();
    expect(refused.textContent).toContain("待てば空きます");
    expect(ownRows(host)).toEqual(["acme/web#5"]);
    const first = sent.at(-1)?.item;
    accept();
    click(buttonNamed(refused, "同じ内容でもう一度"));
    await settle();
    expect(sent.at(-1)?.item).toMatchObject({ number: first?.["number"], how: first?.["how"], github: first?.["github"] });
    expect(stateOf(host, "acme/web#5")?.shown).not.toBe("上限待ち");
  });

  it("上限のために読んでいないリポジトリの数と、自分の Issue を全部見るリンクを出す。届かなければ出さない（#3687）", async () => {
    const { host } = setup({ found: foundOf({ issues: [issue(5)], repositories_rest: 4 }) });
    await open(host);
    const note = part(card(host)!, "remaining") as HTMLElement;
    expect(note.textContent).toContain("ほかに 4 件");
    expect(note.querySelector("a")?.getAttribute("href")).toBe("https://github.com/issues/assigned");
    unmountAll();
    const before = setup({ found: foundOf({ issues: [issue(5)] }) });
    await open(before.host);
    expect(part(card(before.host)!, "remaining")).toBeNull();
  });

  it("計画から外したリポジトリでは「この Issue だけ実行する」にし、ドラッグの持ち手を出さない", async () => {
    const { host, sent } = setup({ found: foundOf({ issues: [issue(5, { reason: "repo_left" }), issue(6)] }) });
    await open(host);
    expect([...card(host)!.querySelectorAll("[data-own]")].map((row) => part(row as HTMLElement, "own-grip") !== null)).toEqual([false, true]);
    click(card(host)!.querySelector('[data-own="acme/web#5"] .nd-menu-button'));
    expect(card(host)!.querySelector('[data-control="own-add"]')?.textContent).toBe("この Issue だけ実行する");
    click(card(host)!.querySelector('[data-control="own-add"]'));
    await settle();
    expect(sent.at(-1)?.item["how"]).toEqual({ kind: "run_once" });
    expect(before(host).querySelector("[data-placing]")).toBeNull();
    expect(stateOf(host, "acme/web#5")).toEqual({ role: "status", shown: "依頼中", spoken: "実行を依頼しています" });
  });

  it.each([
    ["PC がつながっていない", "containers_unavailable", "PC の接続を確認する"],
    ["PC の版が古い", "runtime_outdated", "nd ランタイムを更新する"],
    ["GitHub を連携していない", "github_not_linked", "GitHub を連携する"],
  ] as const)("%sと断られたら、選んだ Issue の下に理由と次の一手を出し、押すともう一度頼む", async (_name, reason, link) => {
    const { host, sent, accept } = setup({ block: "machine", refused: reason, found: foundOf({ issues: [issue(5)] }) });
    await open(host);
    await choose(host, "acme/web#5");
    const refused = part(card(host)!, "own-refused") as HTMLElement;
    expect(refused.querySelector(".nd-error")?.textContent).toBe(t(reasonKey(reason)));
    expect([refused.querySelector("a")?.textContent, refused.querySelector("a")?.getAttribute("target")]).toEqual([link, "_blank"]);
    expect(ownRows(host)).toEqual(["acme/web#5"]);
    // 押すまでは頼まない
    const asked = () => sent.filter(({ name }) => name === "session_queue_issues.add").map(({ item }) => item["number"]);
    await settle();
    expect(asked()).toEqual([5]);
    accept();
    click(buttonNamed(refused, "同じ内容でもう一度"));
    await settle();
    expect(asked()).toEqual([5, 5]);
    expect(part(host, "own-refused")).toBeNull();
    expect(before(host).querySelector('[data-placing="acme/web#5"]')).not.toBeNull();
  });

  it("登録していないリポジトリの Issue では、理由と、そのプロジェクトの登録へ進む一手を出す", async () => {
    const { host } = setup({ refused: "repo_not_in_project", found: foundOf({ issues: [issue(5)] }) });
    await open(host);
    await choose(host, "acme/web#5");
    const refused = part(card(host)!, "own-refused") as HTMLElement;
    expect(refused.querySelector(".nd-error")?.textContent).toBe(t(reasonKey("repo_not_in_project")));
    expect(refused.querySelector('[data-next="register"]')).not.toBeNull();
    // オーナーでない人には、頼む文を出す
    expect(refused.querySelector("a")).toBeNull();
  });

  it.each([
    ["not_linked", "GitHub を連携する"],
    ["runtime_outdated", "nd ランタイムを更新する"],
    ["machine_offline", "PC の接続を確認する"],
  ] as const)("一覧を読めない理由（%s）にも、次の一手を添える", async (problem, link) => {
    const { host } = setup({ found: foundOf({ problem, repositories: [] }) });
    await open(host);
    expect(part(card(host)!, "own-next")?.querySelector("a")?.textContent).toBe(link);
  });
});
