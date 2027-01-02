// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import type { BellItem } from "../src/screens/frame/bell-items.ts";
import { NO_FEED, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { ItemWaiting } from "../src/screens/waiting-detail.tsx";
import { type Entry, type ProjectsSource, useWaitingList } from "../src/screens/waiting-list.tsx";
import { render, unmountAll } from "./support/render.tsx";
import { clientOf, io, settle } from "./support/screen-io.ts";

// 現状固定: 承認待ちの行の中身の並びと、詳細が待っているものの種類ごとに出すもの（#3997）

beforeEach(() => {
  const locks = { request: (_name: string, ...rest: unknown[]) => (rest.at(-1) as (lock: object) => Promise<unknown>)({}), query: async () => ({ held: [] }) };
  Object.defineProperty(navigator, "locks", { value: locks, configurable: true });
});
afterEach(unmountAll);

const PLACE = { machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e201", container_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000e401", session_id: "organizer-1" };
const ITEM: BellItem = { kind: "login", key: "k", title: null, session: "acme-web", machine: "acme-pc", since: null, to: "/go", sessionKey: null, place: PLACE, about: { type: "login" } };
const APPROVAL = "apr_01935b4e-7c2a-7d10-8f3e-00000000f001";
const SINCE = "2026-01-02T22:00:00.000Z";
const HOLD = { result: "held", reason: "repository_unregistered", next: "register" } as unknown as Entry["hold"];

/** 子の要素ごとに、印（無ければ要素の名前）・文・リンク先 */
const childrenOf = (parent: Element | null) => [...(parent?.children ?? [])].map((child) => [child.getAttribute("data-part") ?? child.tagName.toLowerCase(), child.textContent, child.querySelector("a")?.getAttribute("href")].filter((part) => part != null).join(" | "));

describe("承認待ちの行", () => {
  const PLAIN: Entry = {
    key: "k", kind: "approval", badge: { tone: "waiting", labelKey: "frame.bell.kinds.approval" }, title: "題", blocks: "screens.approvals.blocks.ask", issues: [], projectId: "prj_a", origin: { projectId: null, repositories: [] },
    since: null, estimate: null, reasked: false, hold: null, unconfirmed: null, sameKey: null, twins: [], mark: "1", approval: null, organizer: null, item: null, askedBy: [],
  };

  async function draw(entry: Entry, { isAnswered = false, hasNotice = false, isPending = false } = {}) {
    const notice = { notice_id: "ntc_1", target_id: APPROVAL, read_at: null };
    const { client } = clientOf({ "approvals.list": () => ({ ok: true, items: [], next_cursor: null }), "notices.list": () => ({ ok: true, items: hasNotice ? [notice] : [], next_cursor: null }) });
    const device = { ...io.device, pending: async () => (isPending ? [APPROVAL] : []) } as unknown as ScreenIo["device"];
    const ports = { ...io, device };
    const projects = (async () => ({ kind: "ok", items: [] })) as unknown as ProjectsSource;
    let answer = (): void => undefined;
    function Row() {
      const list = useWaitingList({ client: client as unknown as RouteClient<"R16">, io: ports, projects, keep: "test" });
      answer = () => list.setAnswered(new Map([[entry.key, entry.mark]]));
      return <ul>{list.rowOf(entry)}</ul>;
    }
    const { host } = render(
      <SessionFeedContext value={{ ...NO_FEED, kind: "ready", bell: [] }}>
        <Row />
      </SessionFeedContext>,
    );
    await settle();
    if (isAnswered) act(answer);
    return { link: childrenOf(host.querySelector(".nd-queue-row")), row: childrenOf(host.querySelector("[data-row]")).slice(1) };
  }

  it("値の無い行は、種類・題・止めているものだけを出す", async () => {
    expect(await draw(PLAIN)).toEqual({
      link: [
        "project | プロジェクトなし",
        "span | ◆承認",
        "question | 題",
        "blocks | この質問に関わる作業だけが止まっています。会話は続けられます",
      ],
      row: [],
    });
  });

  it("値のある行は、決めた並びで出す", async () => {
    const full: Entry = { ...PLAIN, approval: { id: APPROVAL, projectId: "prj_a" }, issues: ["acme/web#1", "acme/web#2"], since: SINCE, estimate: "10 分", hold: HOLD, twins: ["a", "b"], organizer: "統括", item: ITEM };
    expect(await draw(full, { isAnswered: true, hasNotice: true, isPending: true })).toEqual({
      link: [
        "project | プロジェクトなし",
        "span | ●未読",
        "span | ◆承認",
        "span | ◌登録を待っています",
        "question | 題",
        "span | acme-web ・ acme-pc",
        "twins | 同じ承認を 3 件の実行が待っています",
        "span | acme/web#1 acme/web#2",
        "span | 待機 2 時間",
        "estimate | 目安 10 分",
        "span | ◌オンラインになってから確定",
        "span | ◌回答を送信しました",
        "span | 始めたオーガナイザー: 統括",
        "blocks | リポジトリがプロジェクトに登録されていないため、まだ回答できません。登録すると、この依頼にそのまま回答できます",
      ],
      row: ["hold-next | チームのオーナーに登録を頼んでください"],
    });
  });

  it.each([
    ["セッションの名前が無ければ、PC の名前だけ", { item: { ...ITEM, session: null } }, ["project | プロジェクトなし", "span | ◆承認", "question | 題", "span | acme-pc", "blocks | この質問に関わる作業だけが止まっています。会話は続けられます"]],
    ["PC の名前が無ければ、どちらも出さない", { item: { ...ITEM, machine: null } }, ["project | プロジェクトなし", "span | ◆承認", "question | 題", "blocks | この質問に関わる作業だけが止まっています。会話は続けられます"]],
    ["確かめられない依頼は、止めているものの代わりに理由", { unconfirmed: [], hold: HOLD, projectId: null }, ["project | プロジェクトなし", "span | ◆承認", "span | ◌登録を待っています", "question | 題", "blocks | 確認できない理由は届いていません"]],
  ] as const)("%s", async (_what, over, link) => {
    expect(await draw({ ...PLAIN, ...over } as Entry)).toEqual({ link, row: [] });
  });
});

describe("待っているものの詳細", () => {
  function draw(over: Partial<BellItem>) {
    const { client } = clientOf({ "local_inputs.list": () => ({ ok: true, items: [], next_cursor: null }) });
    const { host } = render(
      <SessionFeedContext value={{ ...NO_FEED, kind: "ready" }}>
        <ItemWaiting client={client as unknown as RouteClient<"R16">} io={{ ...io, device: null }} item={{ ...ITEM, ...over }} asked={[]} onSent={() => {}} onDismissed={() => {}} onAnswered={() => {}} />
      </SessionFeedContext>,
    );
    return childrenOf(host);
  }
  const stopped = { run: null, item: null };

  it.each<[string, Partial<BellItem>, readonly string[]]>([
    ["ログイン", {}, ["p | Claude か GitHub のログインが切れています。準備のページで手順を確認し、ログインし直してください", "p | 準備のページを開く | /go"]],
    ["認証切れ（理由が無い）", { about: { type: "login", reason: null } }, ["p | 計画の認証が切れています。次の理由を読み、ログインし直してください", "p | NDF の認証を開く | /go"]],
    ["認証切れ（理由がある）", { about: { type: "login", reason: "期限が切れた" } }, ["p | 計画の認証が切れています。次の理由を読み、ログインし直してください", "p | 期限が切れた", "p | NDF の認証を開く | /go"]],
    ["ブラウザーでの承認", { about: { type: "browser", approval: { command: "gh", url: "https://github.com/login/device", code: "AAAA-1111", expires_at: "2026-01-03T00:10:00.000Z" } as never } }, ["p | 「gh」が、ブラウザーでの承認を待っています。URL を開き、コードを入力して承認してください", "dl | URLhttps://github.com/login/deviceコードAAAA-1111 コピー期限2026/01/03 00:10 UTC 残り 10 分 | https://github.com/login/device", "p | このコマンドに覚えがあるときだけ承認してください。覚えがないときは、会話を開いて止めてください"]],
    ["端末での選択", { about: { type: "permission", choice: "trust" } }, ["dl | セッションacme-web聞かれていることフォルダーの信頼の確認", "p | フロントからは回答できません。上に示した PC のターミナルで次のコマンドを実行し、選択してください", "div | docker exec -it -e TERM=xterm-256color nd-ses_01935b4e-7c2a-7d10-8f3e-00000000e401 tmux -L ndf-lanes attach -t session", "button | コピー"]],
    ["会話の無い端末での選択", { place: null, about: { type: "permission", choice: "trust" } }, []],
    ["会話の無い質問", { place: null, about: { type: "question", openQuestions: [] } }, []],
    ["会話の無い失敗", { place: null, about: { type: "failure", reason: null, ...stopped } }, ["p | 失敗の理由は届いていません。実行の詳細を確認してください", "p | このセッションには、対処を頼める会話がありません。セッションを再開するか、新しいセッションで対処してください"]],
    ["会話の無い中断", { place: null, about: { type: "interrupted", cause: "lost", continueProblem: "", ...stopped } }, ["p | 実行していたプロセスが途中で終わり、中断しました。続きから再開できます", "resume-problem | セッションの再開で、続きを始められませんでした", "p | このセッションには、対処を頼める会話がありません。セッションを再開するか、新しいセッションで対処してください"]],
    ["会話の無い、続けられなかった中断", { place: null, about: { type: "interrupted", cause: "stop", continueProblem: "衝突した", ...stopped } }, ["p | セッションの停止で中断しました。続きから再開できます", "resume-problem | セッションの再開で、続きを始められませんでした衝突した", "p | このセッションには、対処を頼める会話がありません。セッションを再開するか、新しいセッションで対処してください"]],
  ])("%s", (_what, over, shown) => {
    expect(draw(over)).toEqual(shown);
  });
});
