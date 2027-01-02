import { act, } from "react";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { RouteClient, ScreenIo } from "../src/app/operations.ts";
import { DocumentsScreen } from "../src/screens/documents/documents.tsx";
import { CurrentTalkContext } from "../src/screens/documents/attach-target.ts";
import { DocumentListPage } from "../src/screens/documents/side-documents.tsx";
import { documentUrlOf } from "../src/screens/documents/document-url.ts";
import { useDocumentChoice } from "../src/screens/frame/document-choice.ts";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import { click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";
import { settle } from "./support/screen-io.ts";

// R22 の共有文書（docs/nd-factory/detail/documents.md の「共有文書」）

type Row = Record<string, unknown>;
const uuid = (n: number) => `01935b4e-7c2a-7d10-8f3e-${String(n).padStart(12, "0")}`;
const [PROJECT_ID, TEAM_ID] = [`prj_${uuid(1)}`, `team_${uuid(2)}`];
const [REPORT, NOTE] = [`doc_${uuid(11)}`, `doc_${uuid(12)}`];
const [LATEST, PAST, HEAD] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
const REPO = "acme/shared";
const SESSION = { userId: "usr_example-a", fingerprint: "fp-a" };
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
const docs = (query: string) => `/p/${PROJECT_ID}/docs?${query}`;

const row = (id: string, title: string, days: number, name = "html") => ({ kind: "document", depth: 0, title, path: `${PROJECT_ID}/${id}/index.${name}`, format: name === "html" ? "html" : "markdown", size: 10, listed: true, changed: false, updated_at: ago(days) });
const SET = { project_id: PROJECT_ID, repository: REPO, branch: "main", commit: HEAD, committed_at: ago(1), pull_request: null, documents: [row(REPORT, "遅い原因の報告", 1), row(NOTE, "料金のメモ", 91, "md")], outline_errors: [], truncated: false, untitled: 0, private: true };
const BODIES: Record<string, Row> = {
  [`${REPORT}`]: { commit: LATEST, path: `${PROJECT_ID}/${REPORT}/index.html`, format: "html", text: `<h1>直した報告</h1><a href="../${NOTE}/index.md">メモ</a>`, title: "遅い原因の報告", updated_at: ago(1) },
  [`${REPORT} ${PAST}`]: { commit: PAST, path: `${PROJECT_ID}/${REPORT}/index.html`, format: "html", text: "<h1>初めの報告</h1>", title: "遅い原因の報告", updated_at: ago(2) },
  [`${NOTE}`]: { commit: LATEST, path: `${PROJECT_ID}/${NOTE}/index.md`, format: "markdown", text: "# 料金のメモ\n\n本文\n", title: "料金のメモ", updated_at: ago(91) },
};

const list = (items: unknown[]) => ({ ok: true, items, next_cursor: null });
const refused = (status: number, reason: string) => ({ ok: false, status, reason });
const io: ScreenIo = {
  online: () => true,
  readTime: async () => null,
  device: null,
  auth: { current: () => SESSION, isCurrent: async () => true, refresh: async () => false, signin: async () => {}, sessionEnded: async () => {} },
  clock: { epochMs: () => NOW } as ScreenIo["clock"],
};

// スマートフォンの幅の枠の代わり。文書を指さない URL では一覧のページを、指す URL では文書を描く
function Frame({ client }: { client: RouteClient<"R22"> }) {
  const choice = useDocumentChoice();
  const location = useLocation();
  const url = documentUrlOf(location.pathname + location.search)!;
  return (
    <>
      {url.names ? (
        <DocumentsScreen client={client} io={io} role="unknown" frame={{ projectNames: new Map(), projectTeams: new Map([[PROJECT_ID, TEAM_ID]]), teams: [], role: () => "unknown" }} self={null} params={{ projectId: PROJECT_ID }} />
      ) : (
        <DocumentListPage client={client} io={io} projects={[{ project_id: PROJECT_ID, name: "acme-web" }]} retry={null} followed={null} choice={choice} url={url} />
      )}
      <output>{location.pathname + location.search}</output>
    </>
  );
}

// 今見ている会話と、そのセッション
const TALK = { machine_id: "mch_1", container_id: `ses_${uuid(21)}`, session_id: "organizer-1" };
type Talk = { project_id?: string; state?: string; role?: string; kind?: string };
const feedOf = ({ project_id = PROJECT_ID, state = "running", role = "organizer", kind = "ready" }: Talk): SessionFeed =>
  ({
    ...NO_FEED,
    kind,
    machines: [{ machine_id: TALK.machine_id, places: [] }],
    rows: [{ row: { ...TALK, role, name: "S4 acme/web", agent_id: null, state: null, status: null, place: { name: "dev-0" } }, earlier: [], isCurrent: true }],
    containers: [{ machine_id: TALK.machine_id, session_id: TALK.container_id, project_id, state, name: "S4 acme/web", short_id: 4, repository: "acme/web" }],
  }) as unknown as SessionFeed;

async function open(query: string, over: Record<string, (item: Row) => unknown> = {}, flags: ReadonlyMap<string, boolean> = new Map(), talk: Talk | null = {}) {
  vi.stubGlobal("scrollTo", () => {});
  const calls: { name: string; item: Row }[] = [];
  const handlers: Record<string, (item: Row) => unknown> = {
    "documents.list": () => list([SET]),
    // 一覧の「リポジトリの文書」の節の読み出し
    "repositories.list": () => list([]),
    "documents.get": (item) => ({ ok: true, item: { project_id: PROJECT_ID, repository: REPO, ...BODIES[[item["document_id"], item["commit"]].filter(Boolean).join(" ")] } }),
    "documents.history": (item) => ({ ok: true, item: { project_id: PROJECT_ID, document_id: item["document_id"], repository: REPO, versions: [{ commit: LATEST, committed_at: ago(1), deleted: false }, { commit: PAST, committed_at: ago(2), deleted: false }] } }),
    ...over,
  };
  const client = {
    call: async (name: string, items: readonly Row[]) => {
      calls.push({ name, item: items[0]! });
      return { kind: "response", status: 200, result: { ok: true, results: [handlers[name]!(items[0]!)] }, retryAfter: null, date: null, owner: SESSION };
    },
  } as unknown as RouteClient<"R22">;
  const { host } = render(
    <FeatureFlagsContext value={flags}>
      <SessionFeedContext value={talk === null ? NO_FEED : feedOf(talk)}>
        <CurrentTalkContext value={talk === null ? null : TALK}><Frame client={client} /></CurrentTalkContext>
      </SessionFeedContext>
    </FeatureFlagsContext>, {}, docs(query));
  await settle();
  const version = () => [...host.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === PAST));
  return { host, calls, side: host.querySelector(".nd-docs-list")!, url: () => host.querySelector("output")?.textContent, frame: () => host.querySelector("iframe")?.getAttribute("srcdoc"), version };
}
const choose = (select: HTMLSelectElement, value: string) =>
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
const button = (host: Element, name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === name);

afterEach(() => {
  unmountAll();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("共有文書のページ", () => {
  it("文書の ID の URL で、最新の版を、スクリプトの止まった枠に描く", async () => {
    const { host, calls, frame } = await open(`doc=${REPORT}`);
    expect(calls.find((c) => c.name === "documents.get")?.item).toEqual({ project_id: PROJECT_ID, document_id: REPORT });
    expect(frame()).toContain("直した報告");
    expect(host.querySelector("iframe")?.getAttribute("sandbox")).not.toMatch(/allow-(scripts|same-origin|forms)/);
    expect(host.querySelector(".nd-docs-title")?.textContent).toBe("遅い原因の報告");
    expect(host.querySelector('.nd-docs [role="note"]')).toBeNull();
    // 文書の中の、ほかの共有文書へのリンクも ID の URL にする
    expect(frame()).toContain(`docs?doc=${NOTE}`);
  });

  it("「動かす」を押した間だけ、文書の名前と動いていることを出して動かし、版を替えると止める", async () => {
    const script = (item: Row) => ({ ok: true, item: { project_id: PROJECT_ID, repository: REPO, ...BODIES[[item["document_id"], item["commit"]].filter(Boolean).join(" ")], text: "<p onclick='go()'>切り替え</p>" } });
    const { host, frame, version } = await open(`doc=${REPORT}`, { "documents.get": script });
    const bar = () => host.querySelector(".nd-docs-live")!;
    expect(bar().textContent).toContain("信用できるときだけ");
    expect(frame()).not.toContain("allow-scripts");
    click(button(host, "動かす"));
    expect(host.querySelector("iframe")?.getAttribute("sandbox")).toBe("allow-scripts");
    expect(bar().querySelector('[role="status"]')?.textContent).toContain("「遅い原因の報告」が動いています");
    click(button(host, "止める"));
    expect(host.querySelector("iframe")?.getAttribute("sandbox")).not.toContain("allow-scripts");
    click(button(host, "動かす"));
    choose(version()!, PAST);
    await settle();
    expect(button(host, "動かす")).toBeDefined();
    expect(host.querySelector("iframe")?.getAttribute("sandbox")).not.toContain("allow-scripts");
  });

  it.each([
    ["ある", "<p>場面</p><iframe id='scene'></iframe>", true],
    ["無い", "<p>場面</p><meta http-equiv='refresh' content='0'>", false],
  ])("iframe の%s文書では、表示できない部分があることを文書の上に出すか（#4072）", async (_name, text, shown) => {
    const html = (item: Row) => ({ ok: true, item: { project_id: PROJECT_ID, repository: REPO, ...BODIES[[item["document_id"], item["commit"]].filter(Boolean).join(" ")], text } });
    const { host } = await open(`doc=${REPORT}`, { "documents.get": html });
    const note = [...host.querySelectorAll(".nd-docs-note")].find((element) => element.textContent?.includes("表示できない部分があります"));
    expect(note !== undefined).toBe(shown);
    if (note !== undefined) expect(note.compareDocumentPosition(host.querySelector("iframe")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("スクリプトの無い HTML には「動かす」を出さない", async () => {
    const { host } = await open(`doc=${REPORT}`);
    expect(host.querySelector("iframe")).not.toBeNull();
    expect(button(host, "動かす")).toBeUndefined();
  });

  it.each([
    ["オフ", new Map([["element_pick", false]])],
    ["まだ読めていない", new Map()],
  ])("トグル element_pick が%sの間は「要素を選ぶ」を出さず、動かす枠に選ぶ部品も入れない", async (_name, flags) => {
    const script = () => ({ ok: true, item: { project_id: PROJECT_ID, repository: REPO, ...BODIES[REPORT], text: "<p onclick='go()'>切り替え</p>" } });
    const { host, frame } = await open(`doc=${REPORT}`, { "documents.get": script }, flags);
    expect(button(host, "要素を選ぶ")).toBeUndefined();
    click(button(host, "動かす"));
    expect(frame()).not.toContain("element-pick");
  });

  it("「要素を選ぶ」を押した間だけ選ぶ枠に替え、やめると読む枠へ戻す", async () => {
    // jsdom に無い
    Element.prototype.scrollIntoView ??= () => {};
    const { host } = await open(`doc=${REPORT}`, {}, new Map([["element_pick", true]]));
    const sandbox = () => host.querySelector("iframe")?.getAttribute("sandbox");
    const reading = sandbox();
    click(button(host, "要素を選ぶ"));
    expect(sandbox()).toBe("allow-scripts");
    expect(host.querySelector(".nd-docs-pick")?.textContent).toContain("直してほしい所を押してください");
    click(button(host, "キャンセル"));
    expect(sandbox()).toBe(reading);
    expect(host.querySelector(".nd-docs-pick")).toBeNull();
    expect(document.activeElement).toBe(button(host, "要素を選ぶ"));
  });

  it.each<[string, Talk | null, string]>([
    ["会話を開いていない", null, "添える会話がありません"],
    ["停止中のセッション", { state: "stopped" }, "停止中です"],
  ])("%sなら、選び始めずに理由を出す", async (_name, talk, reason) => {
    const { host } = await open(`doc=${REPORT}`, {}, new Map([["element_pick", true]]), talk);
    expect(host.textContent).not.toContain(reason);
    click(button(host, "要素を選ぶ"));
    expect(host.querySelector('.nd-docs [role="alert"]')?.textContent).toContain(reason);
    expect(host.querySelector(".nd-docs-pick")).toBeNull();
  });

  it("前の版では「要素を選ぶ」を出さない", async () => {
    const { host } = await open(`doc=${REPORT}&ref=commit:${PAST}`, {}, new Map([["element_pick", true]]));
    expect(host.querySelector("iframe")).not.toBeNull();
    expect(button(host, "要素を選ぶ")).toBeUndefined();
  });

  it("版を選ぶと ref の URL で前の版を開き、最新の版へ戻れる", async () => {
    const { host, calls, frame, url, version } = await open(`doc=${REPORT}`);
    choose(version()!, PAST);
    await settle();
    expect(url()).toBe(docs(`doc=${REPORT}&ref=commit%3A${PAST}`));
    expect(calls.filter((c) => c.name === "documents.get").at(-1)?.item).toEqual({ project_id: PROJECT_ID, document_id: REPORT, commit: PAST });
    expect(frame()).toContain("初めの報告");
    expect(version()!.value).toBe(PAST);
    click(host.querySelector('.nd-docs [role="note"] a'));
    await settle();
    expect(url()).toBe(docs(`doc=${REPORT}`));
    expect(frame()).toContain("直した報告");
  });

  it("一覧は更新の時刻を添え、90 日直していない文書だけを「古い文書」に畳む", async () => {
    const { side, calls, url } = await open("repo=shared_documents");
    expect(calls.map((c) => c.name).sort()).toEqual(["documents.list", "repositories.list"]);
    expect(calls.find((c) => c.name === "documents.list")?.item).toEqual({ project_id: PROJECT_ID, repository: "shared_documents" });
    const old = side.querySelector("details")!;
    expect(old.open).toBe(false);
    expect(old.querySelector("summary")?.textContent).toContain("1 件");
    expect([...old.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual([docs(`doc=${NOTE}`)]);
    const recent = [...side.querySelectorAll("li a")].filter((a) => !old.contains(a));
    expect(recent.map((a) => a.querySelector("time")?.getAttribute("datetime"))).toEqual([ago(1)]);
    click(recent[0]);
    await settle();
    expect(url()).toBe(docs(`doc=${REPORT}`));
  });

  it("ちょうど 90 日の文書は畳まない", async () => {
    const { side } = await open("repo=shared_documents", { "documents.list": () => list([{ ...SET, documents: [row(NOTE, "料金のメモ", 90, "md")] }]) });
    expect(side.querySelector("details")).toBeNull();
  });

  it("共有文書を検索し、古い文書も開ける", async () => {
    const matches = [{ title: "料金のメモ", path: `${PROJECT_ID}/${NOTE}/index.md`, format: "markdown", excerpt: { before: "", hit: "料金", after: "のメモ" } }];
    const { side, calls, url } = await open("repo=shared_documents", { "documents.search": (item) => ({ ok: true, item: { ...item, repository: REPO, matches, truncated: false, unsearched: 0 } }) });
    typeInto(side.querySelector('input[type="search"]')!, "料金");
    act(() => side.querySelector<HTMLFormElement>('[role="search"]')!.requestSubmit());
    await settle();
    expect(calls.at(-1)).toEqual({ name: "documents.search", item: { project_id: PROJECT_ID, repository: "shared_documents", commit: HEAD, query: "料金" } });
    click(side.querySelector(".nd-docs-search a"));
    await settle();
    expect(url()).toBe(docs(`doc=${NOTE}`));
  });

  it("書いたままの文字を、題の名前のファイルでダウンロードする", async () => {
    const saved: { name: string; blob: Blob }[] = [];
    const blobs: Blob[] = [];
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (blob: Blob) => `blob:${blobs.push(blob)}`, revokeObjectURL: () => {} }));
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      saved.push({ name: this.download, blob: blobs.at(-1)! });
    });
    const { host } = await open(`doc=${REPORT}`, { "documents.get": () => ({ ok: true, item: { project_id: PROJECT_ID, repository: REPO, ...BODIES[REPORT], title: "A/B の比較" } }) });
    click(button(host, "ダウンロード"));
    expect(saved.map((s) => [s.name, s.blob.type, s.blob.size])).toEqual([["A_B の比較.html", "text/html", new Blob([String(BODIES[REPORT]!["text"])]).size]]);
  });

  it("消された文書は理由を出し、消す前の版と GitHub の履歴へ進める", async () => {
    const versions = [{ commit: LATEST, committed_at: ago(1), deleted: true }, { commit: PAST, committed_at: ago(2), deleted: false }];
    const { host, frame, version, url } = await open(`doc=${REPORT}`, {
      "documents.get": (item) => (item["commit"] === undefined ? refused(409, "shared_document_deleted") : { ok: true, item: { project_id: PROJECT_ID, repository: REPO, ...BODIES[`${REPORT} ${PAST}`] } }),
      "documents.history": (item) => ({ ok: true, item: { ...item, repository: REPO, versions } }),
    });
    const notice = host.querySelector('[data-state="deleted"]')!;
    expect(notice.querySelector("h2")?.textContent).toBe("この文書は削除されました");
    expect(notice.querySelector("a")?.href).toBe(`https://github.com/${REPO}/commits/HEAD/${PROJECT_ID}/${REPORT}`);
    expect([...version()!.options].map((o) => o.value)).toEqual(["", PAST]);
    choose(version()!, PAST);
    await settle();
    expect(url()).toContain(PAST);
    expect(frame()).toContain("初めの報告");
  });

  it("置き場が private でなくなったら、文書の上に理由と GitHub の設定へのリンクを出す", async () => {
    const { host, frame } = await open(`doc=${REPORT}`, { "documents.list": () => list([{ ...SET, private: false }]) });
    const alert = host.querySelector('.nd-docs [role="alert"]')!;
    expect(alert.textContent).toContain(REPO);
    expect(alert.querySelector("a")?.href).toBe(`https://github.com/${REPO}/settings`);
    expect(alert.compareDocumentPosition(host.querySelector("iframe")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(frame()).toContain("直した報告");
  });

  it("置き場を決めていなければ、決めるページへのリンクを出す", async () => {
    const unset = () => refused(409, "shared_document_place_unset");
    for (const query of ["repo=shared_documents", `doc=${REPORT}`]) {
      const { host } = await open(query, { "documents.list": unset, "documents.get": unset, "documents.history": unset });
      expect(host.querySelector('[data-state="unset"] a')?.getAttribute("href")).toBe(`/p/${PROJECT_ID}/settings`);
      unmountAll();
    }
  });

  it("見る権限の無い人には、見つからないと出す", async () => {
    const missing = () => refused(404, "not_found");
    const { host } = await open(`doc=${REPORT}`, { "documents.list": missing, "documents.get": missing, "documents.history": missing });
    expect(host.querySelector('.nd-docs [data-state="notFound"]')).not.toBeNull();
    expect(host.querySelector("iframe")).toBeNull();
  });

  it("まだ 1 つも無ければ、文書が無いと出す", async () => {
    const { host } = await open("repo=shared_documents", { "documents.list": () => list([]) });
    expect(host.querySelector('[data-state="empty"]')).not.toBeNull();
  });

  it("一覧は「共有文書」と「リポジトリの文書」の節を並べ、どちらの文書へも移れる", async () => {
    const repository = { repo_id: "repo_1", project_id: PROJECT_ID, github_repo: "acme/web", primary: true, doc_branch: null, doc_paths: ["docs"] };
    const { side, url, host } = await open("repo=shared_documents", {
      "repositories.list": () => list([repository]),
      "documents.list": (item) => list([item["repository"] === "shared_documents" ? SET : { ...SET, repository: "acme/web", documents: [{ ...row(NOTE, "設計", 1, "md"), path: "docs/design.md" }] }]),
      "documents.get": () => ({ ok: true, item: { project_id: PROJECT_ID, repository: "acme/web", commit: HEAD, path: "docs/design.md", format: "markdown", text: "# 設計の題" } }),
    });
    expect([...side.querySelectorAll('[data-section="shared"] li a')].map((a) => a.getAttribute("href"))).toContain(docs(`doc=${REPORT}`));
    click([...side.querySelectorAll('[data-section="repository"] li a')].find((a) => a.textContent === "設計"));
    await settle();
    expect(url()).toBe(docs("repo=acme%2Fweb&path=docs%2Fdesign.md"));
    expect(host.querySelector(".nd-docs-body h2")?.textContent).toBe("設計の題");
  });
});
