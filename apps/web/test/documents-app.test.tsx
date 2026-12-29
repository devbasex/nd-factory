import approvalSamples from "@nd-factory/contracts/generated/dummy/approvals.get.json";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { API, docs, HIDDEN, NAMES, talkTo, TEAM, WEB, worldOf } from "../e2e/support/document-list-world.ts";
import { snapshotKinds } from "../e2e/support/device-db.ts";
import { listOf, type LocalWorld, pushLines } from "../e2e/support/local-server.ts";
import { all, button, dialog, field, link, named, on, one, textOf } from "./support/app-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, settle } from "./support/whole-app.tsx";

// 文書の一覧と文書のタブ（docs/nd-factory/panel-layout-documents.md）が、会話・URL・覚えた配置とどうつながるかを、フロントの全体を描いて確かめる。
// 幅ごとの並び・スクロール・HTML の枠の隔離は e2e（document-list・document-narrow・document-panel の spec）が見る

const DESIGN = docs(WEB, "repo=acme%2Fweb&path=docs%2Fdesign.md");
const PLAN = docs(WEB, "repo=acme%2Fweb&path=docs%2Fplan.md");
const KEPT = "nd-panel-layout";

const url = () => window.location.pathname + window.location.search;
const at = (path: string) => settle(() => expect(url()).toBe(path));
const list = () => one('nav[aria-label="文書の一覧"], [role="navigation"][aria-label="文書の一覧"]');
const listShown = () => all('nav[aria-label="文書の一覧"], [role="navigation"][aria-label="文書の一覧"]').length > 0;
const rowsOf = (section: string) => all(`[data-section="${section}"] li a`, list());
const rowsAre = (...names: string[]) => settle(() => expect(rowsOf("repository").map(textOf)).toEqual(names));
const row = (name: string) => () => link(name, one('[data-section="repository"]', list()));
const marked = () => all('a[aria-current="true"]', list()).map(textOf);
const project = () => field("プロジェクト", list()) as HTMLSelectElement;
const repository = () => field("リポジトリ", list()) as HTMLSelectElement;
const chosen = (select: HTMLSelectElement) => textOf(select.selectedOptions[0]);
const optionsOf = (select: HTMLSelectElement) => [...select.options].map(textOf);
const chooseProject = (name: string) => on(project).selectOption([...project().options].find((o) => textOf(o) === name)!.value);
const icon = (name: string) => () => named("button", name, one(".nd-activity-bar"));
const tabs = () => all('.nd-panels [data-layout-tab="document"]');
const tab = (name: string) => () => named('.nd-panels [data-layout-tab="document"]', name);
const tabsAre = (...names: string[]) => settle(() => expect(tabs().map(textOf)).toEqual(names));
const previews = () => all('.nd-panels [data-layout-tab="document"][data-preview="true"]').map(textOf);
const kindTab = (kind: string) => () => one(`.nd-panels [data-layout-tab="${kind}"]`);
const reads = (text: string) => settle(() => expect(all(".nd-docs-body").map(textOf).join()).toContain(text));
const talks = (text: string) => settle(() => expect(textOf(one("main .nd-chat-flow"))).toContain(text));
const focused = () => textOf(document.activeElement);
const listReads = (world: LocalWorld) => world.calls.filter((c) => c.name === "documents.list").map(({ item }) => `${NAMES[String(item["project_id"])]} ${String(item["repository"])}`).sort();

/** 押し始めから順に送る。Dockview のタブは、押し始めで選ぶ */
async function press(find: () => HTMLElement, types = ["pointerdown", "mousedown", "click"]): Promise<void> {
  await settle(() => void find());
  await act(async () => {
    for (const type of types) find().dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
  });
}
const doublePress = (find: () => HTMLElement) => press(find, ["pointerdown", "mousedown", "click", "dblclick"]);
const closeTab = (find: () => HTMLElement) => press(() => one(".dv-default-tab-action", find().closest(".dv-tab")!));
const back = () => act(async () => window.history.back());
async function keys(key: string, target: EventTarget = window): Promise<void> {
  await act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: key.length === 1, bubbles: true, cancelable: true })));
}
/** 検索・コマンドの箱に入れ、始めの候補を選ぶ */
async function command(text: string): Promise<void> {
  const box = () => one('[role="combobox"]', dialog());
  await on(box).fill(text);
  await settle(() => expect(textOf(one('[role="option"]', dialog()))).toContain(text));
  await keys("Enter", box());
}
async function chooseTalk(n: number): Promise<void> {
  await press(icon("セッション"));
  await press(() => one(`.nd-sessions a[href^="${talkTo(n)}"]`));
  await at(talkTo(n));
  await press(icon("文書"));
}
async function chooseVersion(kind: string, value = ""): Promise<void> {
  const picker = () => one(".nd-docs-ref", list()) as HTMLDetailsElement;
  await act(async () => void (picker().open = true));
  await on(() => field("指定方法", picker())).selectOption(kind);
  if (value !== "") await on(() => one("input", picker())).fill(value);
  const go = () => button("このバージョンを読む", picker());
  await act(async () => go().focus());
  await on(go).click();
}

/** パネルの配置で描く幅（1024 px 以上）にする。jsdom のままでは、狭い幅の形になる */
function widen(): void {
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: /min-width: (640|1024)px/.test(media), media, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
}

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  // jsdom に無い
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  await openWorld(DESIGN, worldOf());
  await until(() => void one(".nd-docs-body"), 50_000);
  await closeApp();
  vi.unstubAllGlobals();
}, 60_000);
afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
});

describe("サイドバーの文書の一覧", () => {
  beforeEach(widen);

  it("会話を替えるとプロジェクトが替わり、同じプロジェクトの会話では読み直さない。選んだプロジェクトは、会話を替えても読み直しても留まる", async () => {
    const world = worldOf();
    await openWorld(talkTo(0), world);
    await talks("発言 1");
    expect(listReads(world)).toEqual([]);
    await press(icon("文書"));
    await rowsAre("計画", "設計");
    expect(rowsOf("shared").map(textOf).join()).toContain("acme-web の報告");
    expect(optionsOf(project())).toEqual(["今見ている会話に合わせる（acme-web）", "acme-api", "acme-web"]);
    // 一覧を開いても URL を変えない
    expect(url()).toBe(talkTo(0));
    const first = ["acme-web acme/web", "acme-web shared_documents"];
    expect(listReads(world)).toEqual(first);

    // 一覧を出したまま、同じプロジェクトの会話へ移る
    await keys("k");
    await command("会話 2");
    await at(talkTo(1));
    await rowsAre("計画", "設計");
    expect(listReads(world)).toEqual(first);

    await chooseTalk(2);
    await rowsAre("API の一覧");
    expect(chosen(project())).toBe("今見ている会話に合わせる（acme-api）");
    await chooseProject("acme-api");
    await chooseTalk(0);
    await rowsAre("API の一覧");
    await openWorld(url(), world);
    await rowsAre("API の一覧");
    expect(chosen(project())).toBe("acme-api");
  });

  it("会話が無いときは選ぶ文と欄だけを出す。見られないプロジェクトは出さず、選んだプロジェクトが見られなくなったら会話に合わせる", async () => {
    const world = worldOf();
    await openWorld("/sessions", world);
    await press(icon("文書"));
    await settle(() => expect(textOf(one('[data-guide="project"]', list()))).toBe("プロジェクトを選ぶと、その文書を出します"));
    await settle(() => expect(optionsOf(project())).toEqual(["今見ている会話に合わせる", "acme-api", "acme-web"]));
    expect(listReads(world)).toEqual([]);
    await chooseTalk(3);
    await settle(() => void one('[data-guide="project"]', list()));
    expect(textOf(list())).not.toContain(HIDDEN);

    await chooseProject("acme-api");
    await rowsAre("API の一覧");
    world.replies["projects.list"] = listOf([{ project_id: WEB, team_id: TEAM, name: NAMES[WEB], shared_document_repository: null }]);
    await openWorld(talkTo(0), world);
    await rowsAre("計画", "設計");
    expect(optionsOf(project())).toEqual(["今見ている会話に合わせる（acme-web）", "acme-web"]);
    await settle(() => expect(localStorage.getItem(KEPT)).not.toContain(API));
  });

  it("プロジェクトの一覧を読めなければ、選ぶ文の代わりに、読めないことと読み直すボタンを出す", async () => {
    const world = worldOf();
    const projects = world.replies["projects.list"]!;
    world.replies["projects.list"] = { ok: false, status: 503, reason: "unavailable" };
    await openWorld("/sessions", world);
    await press(icon("文書"));
    await settle(() => void one('[role="alert"]', list()));
    expect(all('[data-guide="project"]', list())).toEqual([]);
    world.replies["projects.list"] = projects;
    await on(() => button("もう一度", list())).click();
    await settle(() => void one('[data-guide="project"]', list()));
    project();
  });

  it("版を替えると、印の付いた文書が同じタブのままその版になり、フォーカスは一覧に残る。その版に無ければ理由を文書のタブに出す", async () => {
    await openWorld(DESIGN, worldOf());
    await reads("docs/design.md の本文");
    await press(icon("文書"));
    await settle(() => void project());
    await chooseProject("acme-web");
    await settle(() => expect(marked()).toEqual(["設計"]));
    const length = window.history.length;
    await chooseVersion("tag", "v1.0");
    await at(docs(WEB, "repo=acme%2Fweb&ref=tag%3Av1.0&path=docs%2Fdesign.md"));
    await tabsAre("設計 v1.0");
    await settle(() => expect(textOf(one(".nd-docs-version"))).toContain("v1.0"));
    expect(marked()).toEqual(["設計 v1.0"]);
    expect(window.history.length).toBe(length);
    expect(focused()).toBe("このバージョンを読む");

    await chooseVersion("default");
    await at(DESIGN);
    expect(focused()).toBe("このバージョンを読む");

    await press(row("計画"));
    await reads("docs/plan.md の本文");
    await chooseVersion("tag", "v1.0");
    await settle(() => void one('[data-panel-host="document"] [data-state="error"]'));
    // 設計はプレビューのタブだったので、計画と入れ替わっている
    expect(tabs()).toHaveLength(1);

    // リポジトリを替えても、文書のタブと URL は変えない。印は付かない
    const before = url();
    await on(repository).selectOption("acme/ui");
    await rowsAre("ボタン");
    expect(marked()).toEqual([]);
    expect(url()).toBe(before);
    expect(repository().value).toBe("acme/ui");
  });

  it("会話のタブに隠れている文書は、版を替えても前に出さず、開いたときにその版で出す", async () => {
    await openWorld(talkTo(0), worldOf());
    await press(icon("文書"));
    await press(row("設計"));
    await reads("docs/design.md の本文");
    await press(kindTab("chat"));
    await at(talkTo(0));
    await chooseVersion("tag", "v1.0");
    await settle(() => expect(marked()).toEqual(["設計 v1.0"]));
    await talks("発言 1");
    expect(url()).toBe(talkTo(0));
    await press(() => tabs()[0]!);
    await at(docs(WEB, "repo=acme%2Fweb&ref=tag%3Av1.0&path=docs%2Fdesign.md"));
    await settle(() => expect(textOf(one(".nd-docs-version"))).toContain("v1.0"));
  });

  it("文書を指さない URL は、一覧をそのプロジェクト・リポジトリ・版で開き、文書は選ぶまで開かない", async () => {
    await openWorld(docs(API), worldOf());
    await rowsAre("API の一覧");
    expect(chosen(project())).toBe("acme-api");
    expect(textOf(one('main [data-guide="choose"]'))).toBe("サイドバーの一覧から、読む文書を選んでください");
    expect(all("h1").map(textOf)).toContain("文書");
    expect(tabs()).toEqual([]);
    await keys("b");
    await settle(() => expect(listShown()).toBe(false));
    // 畳んでいても、一覧の URL を開くと出る
    await openWorld(docs(WEB, "repo=acme%2Fweb&ref=tag%3Av1.0"), worldOf());
    await rowsAre("設計 v1.0");
    expect((field("タグの名前", list()) as HTMLInputElement).value).toBe("v1.0");
    await press(row("設計 v1.0"));
    await at(docs(WEB, "repo=acme%2Fweb&ref=tag%3Av1.0&path=docs%2Fdesign.md"));
    await settle(() => expect(all('main [data-guide="choose"]')).toEqual([]));
  });

  it("Pull Request の版の URL では、一覧をその版にし、変えた文書も開く", async () => {
    await openWorld(docs(WEB, "repo=acme%2Fweb&ref=pr%3A7"), worldOf());
    await at(docs(WEB, "repo=acme%2Fweb&ref=pr%3A7&path=docs%2Fdesign.md"));
    await reads("docs/design.md の本文");
    await tabsAre("設計");
    await rowsAre("計画", "設計変更あり");
    expect(marked().join()).toContain("設計");
    expect((field("Pull Request の番号", list()) as HTMLInputElement).value).toBe("7");
    expect(all('.nd-panels [data-layout-tab="page"]')).toEqual([]);
  });

  it("文書を指す URL は、リポジトリを省いても文書を直に開き、サイドバーの中身を変えない", async () => {
    await openWorld(docs(WEB, "path=docs%2Fdesign.md"), worldOf());
    await reads("docs/design.md の本文");
    expect(Object.fromEntries(new URLSearchParams(window.location.search))).toEqual({ repo: "acme/web", path: "docs/design.md" });
    await tabsAre("設計");
    one(".nd-sessions");
    expect(listShown()).toBe(false);
  });

  it("検索・コマンドの「（プロジェクト名）の文書」と設定の「文書を読む」は、URL を変えずに一覧を開き、もう一度選んでも畳まない", async () => {
    const world = worldOf();
    await openWorld(talkTo(0), world);
    await talks("発言 1");
    for (let i = 0; i < 2; i += 1) {
      await keys("k");
      await command("acme-api の文書");
      await rowsAre("API の一覧");
      expect(url()).toBe(talkTo(0));
    }
    world.replies["projects.get"] = { ok: true, item: { project_id: WEB, team_id: TEAM, name: NAMES[WEB], version: 1, transfer: null, running_sessions: 0, shared_document_repository: null, cloud_federation: null } };
    const settings = `/p/${WEB}/settings?item=repositories`;
    await openWorld(settings, world);
    await press(icon("セッション"));
    await press(() => link("文書を読む", one('[data-repository="acme/ui"]')));
    await rowsAre("ボタン");
    expect(chosen(project())).toBe("acme-web");
    expect(url()).toBe(settings);
  });

  it("一覧のタブを持つ前の配置を入れて読み直すと、文書のタブと会話が残る", async () => {
    await openWorld(talkTo(0), worldOf());
    await press(icon("文書"));
    await press(row("設計"));
    await tabsAre("設計");
    await press(kindTab("chat"));
    await at(talkTo(0));
    await settle(() => expect(localStorage.getItem(KEPT)).toContain("document:"));
    // 前の版は、文書のパネルの先頭に一覧のタブ（documents）を置いていた
    type Node = { data: Node[] | { views: string[] } };
    const kept = JSON.parse(localStorage.getItem(KEPT)!) as Record<string, { grid: { root: Node }; panels: Record<string, object> } | undefined>;
    const add = ({ data }: Node): void => {
      if (Array.isArray(data)) return data.forEach(add);
      const index = data.views.findIndex((id) => id.startsWith("document:"));
      if (index >= 0) data.views.splice(index, 0, "documents");
    };
    for (const layout of [kept["desktop"], kept["tablet"]]) {
      if (layout === undefined) continue;
      add(layout.grid.root);
      layout.panels["documents"] = { id: "documents", contentComponent: "documents", tabComponent: "props.defaultTabComponent", params: { to: docs(WEB) } };
    }
    localStorage.setItem(KEPT, JSON.stringify(kept));
    await openWorld(talkTo(0), worldOf());
    await talks("発言 1");
    expect(all('.nd-panels [data-layout-tab="chat"]')).toHaveLength(1);
    expect(tabs()).toHaveLength(1);
    expect(all('.nd-panels [data-layout-panel="documents"]')).toEqual([]);
    await settle(() => expect(localStorage.getItem(KEPT)).not.toContain('"documents":{'));
    await press(() => tabs()[0]!);
    await reads("docs/design.md の本文");
  });
});

describe("文書のタブ", () => {
  beforeEach(widen);

  it("URL を直に開くと、その文書のタブだけを開く。読み直しても残り、題は覚えない", async () => {
    for (let i = 0; i < 2; i += 1) {
      await openWorld(DESIGN, worldOf());
      await reads("docs/design.md の本文");
      await tabsAre("設計");
      expect(all('.nd-panels [data-layout-tab="page"], .nd-panels [data-layout-tab="chat"]')).toEqual([]);
      await settle(() => expect(localStorage.getItem(KEPT)).toContain("document:"));
    }
    expect(localStorage.getItem(KEPT)).not.toContain("設計");
  });

  it("プレビューのタブは次の文書と入れ替わり、「戻る」で前の文書へ戻る。会話へ戻ると書きかけの文が残る", async () => {
    await openWorld(talkTo(0), worldOf());
    await talks("発言 1");
    const composer = () => one(".nd-composer textarea") as HTMLTextAreaElement;
    await on(composer).fill("書きかけの指示");
    await press(icon("文書"));
    await press(row("設計"));
    await tabsAre("設計");
    expect(previews()).toEqual(["設計"]);
    await press(row("計画"));
    await tabsAre("計画");
    expect(previews()).toEqual(["計画"]);
    await back();
    await at(DESIGN);
    await tabsAre("設計");
    await press(kindTab("chat"));
    await at(talkTo(0));
    expect(composer().value).toBe("書きかけの指示");
    await tabsAre("設計");
  });

  it("行かタブのダブルクリックで固定し、次の文書と入れ替わらない。閉じると残った文書へ移る", async () => {
    await openWorld(talkTo(0), worldOf());
    await press(icon("文書"));
    await doublePress(row("設計"));
    await tabsAre("設計");
    await settle(() => expect(previews()).toEqual([]));
    await press(row("計画"));
    await tabsAre("設計", "計画");
    await settle(() => expect(previews()).toEqual(["計画"]));
    await doublePress(tab("計画"));
    await settle(() => expect(previews()).toEqual([]));
    await rowsAre("計画", "設計");
    await closeTab(tab("計画"));
    await tabsAre("設計");
    // 閉じた文書を開き直すと、また「計画」はプレビューになる
    await press(row("計画"));
    await at(PLAN);
    await settle(() => expect(previews()).toEqual(["計画"]));
  });

  it("覚えた配置の文書が見られなくなっていたら、読み直したときに配置から外す", async () => {
    const world = worldOf();
    await openWorld(talkTo(0), world);
    await press(icon("文書"));
    await press(row("設計"));
    await tabsAre("設計");
    await press(kindTab("chat"));
    await at(talkTo(0));
    await settle(() => expect(localStorage.getItem(KEPT)).toContain("document:"));
    for (const name of ["repositories.list", "documents.list", "documents.get", "documents.history"]) world.replies[name] = { ok: false, status: 404, reason: "not_found" };
    await openWorld(talkTo(0), world);
    await talks("発言 1");
    await tabsAre();
  });

  it("設定を開いても文書のタブが残り、設定を閉じると前に見ていた文書へ戻る。文書を全部閉じていれば開き直さない", async () => {
    await openWorld(DESIGN, worldOf());
    await reads("docs/design.md の本文");
    const openSettings = async () => {
      await press(() => one(".nd-activity-bar .nd-account > button"), ["click"]);
      await press(() => link(/^設定/, one(".nd-account")), ["click"]);
      await at("/me");
      await settle(() => void one('.nd-panels [data-panel-host="settings"] .nd-settings'));
    };
    await openSettings();
    await tabsAre("設計");
    expect(all('.nd-panels [data-layout-tab="page"]')).toEqual([]);
    await press(tab("設計"));
    await at(DESIGN);
    await press(kindTab("settings"));
    await at("/me");
    await closeTab(kindTab("settings"));
    await at(DESIGN);
    expect(all('.nd-panels [data-layout-tab="settings"]')).toEqual([]);

    await openSettings();
    await closeTab(tab("設計"));
    await tabsAre();
    one('.nd-panels [data-layout-tab="page"]');
    expect(url()).toBe("/me");
    await closeTab(kindTab("settings"));
    await at("/");
    await tabsAre();
  });
});

describe("設計の承認から開く文書", () => {
  it("Pull Request の版の文書を開き、戻ると承認へ帰る", async () => {
    widen();
    const design = approvalSamples.normal.map(({ item }) => item).find(({ gate }) => gate === "design")!;
    const approval = `/p/${design.project_id}/approvals/${design.approval_id}`;
    const world = worldOf();
    world.replies["approvals.get"] = { ok: true, item: { ...design, place: null, pull_request: { url: "https://github.com/acme/web/pull/7", github: null } } };
    world.replies["repositories.list"] = listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a110", project_id: design.project_id, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]);
    await openWorld(approval, world);
    await press(() => link("この Pull Request の文書を読む"), ["click"]);
    await reads("docs/design.md の本文");
    expect(textOf(one(".nd-docs-version"))).toContain("Pull Request #7");
    expect(world.calls.find((c) => c.name === "documents.list" && c.item["repository"] !== "shared_documents")?.item).toMatchObject({ repository: "acme/web", ref: "pr:7" });
    await back();
    await at(`/approvals?item=approval%3A${design.approval_id}`);
    await settle(() => void one("[data-material]"));
  });
});

describe("狭い幅の文書", () => {
  /** 開いた会話を端末に残し終えるまで。一覧は、端末に残した「最後に開いた会話」に合わせる */
  const remembered = async () => {
    let kinds: string[] = [];
    await settle(() => {
      void snapshotKinds({ evaluate: (read: () => unknown) => read() } as never).then((found) => (kinds = found));
      expect(kinds).toContain("last-conversation");
    });
  };
  const openFromWorkspace = async () => {
    await press(() => link("リポジトリ", one(".nd-band")), ["click"]);
    await press(() => link("文書", one("main")), ["click"]);
  };
  const backToList = () => press(() => link("一覧へ戻る", one("main")), ["click"]);

  it("リポジトリと版を替えても履歴は増えない。版は文書と「一覧へ戻る」に引き継ぎ、共有文書から戻っても残る", async () => {
    await openWorld(talkTo(0), worldOf());
    await talks("発言 1");
    await remembered();
    await openFromWorkspace();
    await rowsAre("計画", "設計");
    const length = window.history.length;
    await on(repository).selectOption("acme/ui");
    await rowsAre("ボタン");
    await on(repository).selectOption("acme/web");
    await rowsAre("計画", "設計");
    await chooseVersion("tag", "v1.0");
    await rowsAre("設計 v1.0");
    expect(window.history.length).toBe(length);
    await press(row("設計 v1.0"), ["click"]);
    await settle(() => expect(textOf(one(".nd-docs-version"))).toContain("v1.0"));
    await backToList();
    await rowsAre("設計 v1.0");
    await press(() => rowsOf("shared")[0]!, ["click"]);
    await settle(() => expect(all("h1").map(textOf)).toContain("共有文書"));
    await backToList();
    await rowsAre("設計 v1.0");
  });

  it("会話のリンクで開いた文書から「戻る」で会話へ、「一覧へ戻る」でその文書のプロジェクトの一覧へ行く。開いただけでは、一覧のプロジェクトを選んだことにしない", async () => {
    const to = docs(API, "repo=acme%2Fapi&path=docs%2Fapi.md");
    const world = worldOf();
    pushLines(world, [JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-01-02T00:00:01.000Z", message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: new URL(to, window.location.href).href }] } })]);
    await openWorld(talkTo(0), world);
    await talks("発言 1");
    await remembered();
    await press(() => one("main .nd-chat-flow a[href]"), ["click"]);
    await at(to);
    await reads("docs/api.md の本文");
    await back();
    await talks("発言 1");
    await act(async () => window.history.forward());
    await reads("docs/api.md の本文");
    await backToList();
    await rowsAre("API の一覧");
    expect(chosen(project())).toBe("acme-api");
    await openFromWorkspace();
    await at(docs(WEB));
  });

  it("会話を開いたことが無ければ、URL を変えずにプロジェクトを選ばせ、選ぶとその一覧の URL になる。会話に合わせ直すこともできる", async () => {
    await openWorld("/approvals", worldOf());
    await openFromWorkspace();
    await settle(() => void one('main [data-guide="project"]'));
    expect(url()).toBe("/");
    await settle(() => expect(optionsOf(project())).toContain("acme-api"));
    await chooseProject("acme-api");
    await at(docs(API));
    await rowsAre("API の一覧");
    await on(project).selectOption(project().options[0]!.value);
    await settle(() => void one('main [data-guide="project"]'));
    expect(url()).toBe("/");
  });

  it("検索・コマンドの「（プロジェクト名）の文書」からも一覧を開く", async () => {
    await openWorld(talkTo(0), worldOf());
    await press(() => one('[data-nav="search"]'), ["click"]);
    await command("acme-api の文書");
    await at(docs(API));
    await rowsAre("API の一覧");
  });
});
