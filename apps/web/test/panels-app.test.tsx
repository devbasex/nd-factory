import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { docs, talkTo, WEB, worldOf } from "../e2e/support/document-list-world.ts";
import { type LocalWorld, newWorld, humanLine, pushLines } from "../e2e/support/local-server.ts";
import { all, field, link, named, on, one, textOf } from "./support/app-dom.ts";
import { at, back, choose, closeTab, command, doublePress, homes, homeText, icon, inPanel, isActive, KEPT, keys, kindTab, openMenu, openSettings, panes, panesAre, press, talks, url, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openApp, openWorld, settle } from "./support/whole-app.tsx";

// 会話・設定・文書のタブを開く場所と、覚えた配置の読み直し（docs/nd-factory/panel-layout.md の「出現場所の記憶」「セッションのタブ」「設定のパネル」）を、フロントの全体を描いて確かめる。
// 承認待ちの詳細・進捗・実行の詳細は waiting-app.test.tsx、文書の一覧は documents-app.test.tsx、ドラッグ・幅・重なりは e2e（panel-layout・side-pane・side-panel の spec）が見る

const DESIGN = docs(WEB, "repo=acme%2Fweb&path=docs%2Fdesign.md");
const PLAN = docs(WEB, "repo=acme%2Fweb&path=docs%2Fplan.md");
const TEAM_PATH = "/t/team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROGRESS = `${talkTo(0)}?panel=queue`;

/** 会話ごとに違う発言を持つ世界 */
function talkWorld(): LocalWorld {
  const world = worldOf();
  for (const n of [1, 2, 3]) {
    const lines = newWorld();
    pushLines(lines, [humanLine(n)]);
    world.chunksOf[`organizer-${n}`] = lines.chunks;
  }
  world.replies["local_inputs.create"] = { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } };
  return world;
}
const listed = (n: number) => () => one(`.nd-sessions a[href^="${talkTo(n)}"]`);
const talk = (n: number) => kindTab("chat", `会話 ${n + 1}`);
const chats = () => all('.nd-panels [data-layout-tab="chat"]').map(textOf);
const previews = () => all('.nd-panels [data-layout-tab][data-preview="true"]').map((tab) => tab.dataset["layoutTab"]);
const flows = () => all("main .nd-chat-flow").length;
const composer = (n: number) => () => one(".nd-composer textarea", talk(n)().closest(".dv-groupview")!) as HTMLTextAreaElement;
const fromAccount = async (row: string) => {
  await press(() => one(".nd-activity-bar .nd-account > button"), ["click"]);
  await press(() => one(`.nd-account ${row}`), ["click"]);
};
const itemBody = (item: string) => inPanel("settings", `[data-item="${item}"] .nd-settings-body`);

/** 進捗を開いた 1 つ目の会話を開く */
async function openTalk(world = talkWorld()): Promise<LocalWorld> {
  await openWorld(PROGRESS, world);
  await talks("発言 1");
  await panesAre(["side"], ["chat"], ["progress"]);
  return world;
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
  await openSettings();
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}, 60_000);
beforeEach(() => widen());
afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("セッションのタブ", () => {
  it("一覧で選ぶとプレビューのタブで開いて次で入れ替わり、ダブルクリックと入力で固定する。「戻る」で前の会話へ戻り、開いている会話を選ぶと履歴を増やさずそのタブへ移る", async () => {
    await openWorld(talkTo(0), talkWorld());
    await talks("発言 1");
    expect([chats(), previews()]).toEqual([["会話 1"], ["chat"]]);
    await press(listed(1));
    await at(talkTo(1));
    await talks("発言 2");
    expect([chats(), previews()]).toEqual([["会話 2"], ["chat"]]);

    await doublePress(talk(1));
    await settle(() => expect(previews()).toEqual([]));
    await press(listed(2));
    await at(talkTo(2));
    await talks("発言 3");
    expect([chats(), previews()]).toEqual([["会話 2", "会話 3"], ["chat"]]);
    await on(composer(2)).fill("書きかけの指示");
    await settle(() => expect(previews()).toEqual([]));

    await back();
    await at(talkTo(1));
    await talks("発言 2");
    await act(async () => window.history.forward());
    await at(talkTo(2));
    const before = window.history.length;
    await press(listed(1));
    await at(talkTo(1));
    expect([chats(), window.history.length]).toEqual([["会話 2", "会話 3"], before]);
    await press(talk(2));
    await at(talkTo(2));
    expect(composer(2)().value).toBe("書きかけの指示");
  });

  it("2 つの会話を並べると、それぞれの入力欄に送る先の名前を出し、別々に送れる。URL はフォーカスした会話を指す", async () => {
    const world = await openTalk();
    await doublePress(talk(0));
    await press(listed(1));
    await at(talkTo(1));
    await choose(talk(1), "move-to-sub");
    await panesAre(["side"], ["chat"], ["progress", "chat"]);
    await settle(() => expect(flows()).toBe(2));
    for (const n of [0, 1]) {
      expect(composer(n)().placeholder).toBe(`会話 ${n + 1} へ送る`);
      await act(async () => composer(n)().focus());
      await at(talkTo(n));
      await on(composer(n)).fill(`${n + 1} つ目へ送る文`);
      await keys("Enter", composer(n)());
    }
    const sent = () => world.calls.filter((c) => c.name === "local_inputs.create").map((c) => [c.item["session_id"], c.item["answers"]]);
    await settle(() => expect(sent()).toEqual([["organizer-1", ["1 つ目へ送る文"]], ["organizer-2", ["2 つ目へ送る文"]]]));
  });

  it("選んでいないタブの会話は本文を読み直さず、選び直すと読み直しを再開する", async () => {
    const world = talkWorld();
    await openWorld(talkTo(0), world);
    await talks("発言 1");
    await doublePress(talk(0));
    await press(listed(1));
    await talks("発言 2");
    const reads = (n: number) => world.calls.filter((c) => c.name === "local_messages.list" && c.item["session_id"] === `organizer-${n + 1}`).length;
    // ページが見える状態へ戻ると、見えているものだけが間隔を待たずに読み直す
    const reread = () => act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    const [hidden, shown] = [reads(0), reads(1)];
    await reread();
    await settle(() => expect(reads(1)).toBeGreaterThan(shown));
    expect(reads(0)).toBe(hidden);
    await press(talk(0));
    await settle(() => expect(reads(0)).toBeGreaterThan(hidden));
    const [again, left] = [reads(0), reads(1)];
    await reread();
    await settle(() => expect(reads(0)).toBeGreaterThan(again));
    expect(reads(1)).toBe(left);
  });

  it("URL の会話のタブを閉じると残った会話へ移り、最後の会話を閉じると一覧から選ぶ案内を出す", async () => {
    await openWorld(talkTo(0), talkWorld());
    await doublePress(talk(0));
    await press(listed(1));
    await at(talkTo(1));
    await closeTab(talk(1));
    await at(talkTo(0));
    await talks("発言 1");
    await closeTab(talk(0));
    await at("/");
    expect(chats()).toEqual([]);
    await settle(() => void one('[data-guide="choose"]'));
  });
});

describe("ペインを移す", () => {
  it("「⋯」で 3 つのペインの間を移し、フォーカスは移したタブに残る。読み直しても同じ配置で開き、空いたペインは消え、Delete で閉じる", async () => {
    const world = await openTalk();
    const progress = kindTab("progress");
    // 今あるペインは行き先に出さず、出ていないペインは出す
    expect((await openMenu(progress)).filter((control) => control.startsWith("move-to-"))).toEqual(["move-to-main", "move-to-terminal"]);
    await press(() => one('.nd-layout-menu [data-control="move-to-terminal"]'), ["click"]);
    await settle(() => expect(homes()).toEqual({ progress: "terminal" }));
    await settle(() => expect(document.activeElement).toBe(progress().closest(".dv-tab")));
    await openSettings();
    await choose(kindTab("settings"), "move-to-sub");
    await panesAre(["side"], ["chat"], ["progress"], ["settings"]);
    await openWorld(url(), world);
    await panesAre(["side"], ["chat"], ["progress"], ["settings"]);
    await choose(progress, "move-to-main");
    await panesAre(["side"], ["chat", "progress"], ["settings"]);
    await closeTab(kindTab("settings"));
    await panesAre(["side"], ["chat", "progress"]);
    await choose(progress, "move-to-sub");
    await panesAre(["side"], ["chat"], ["progress"]);
    await settle(() => expect(document.activeElement).toBe(progress().closest(".dv-tab")));
    await keys("Delete", document.activeElement!);
    await panesAre(["side"], ["chat"]);
    expect(url()).toBe(talkTo(0));
  });

  it("最大化して戻す。サイドバーはアイコンで畳んで開き、フォーカスはアイコンに残る。検索・コマンドの「初めの配置に戻す」は動かした配置を戻す", async () => {
    await openTalk();
    await choose(talk(0), "maximize");
    await panesAre(["chat"]);
    await choose(talk(0), "restore");
    await panesAre(["side"], ["chat"], ["progress"]);
    await choose(kindTab("progress"), "move-to-main");
    await panesAre(["side"], ["chat", "progress"]);
    await keys("k");
    await command("初めの配置に戻す");
    await panesAre(["side"], ["chat"], ["progress"]);
    await act(async () => icon("セッション")().focus());
    await press(icon("セッション"));
    await panesAre(["chat"], ["progress"]);
    expect(document.activeElement).toBe(icon("セッション")());
    await press(icon("セッション"));
    await panesAre(["side"], ["chat"], ["progress"]);
  });

  it("別のペインの、隠れているタブを押すと、1 回でそのタブへ移り、URL もその中身を指す", async () => {
    await openTalk();
    await openSettings();
    await press(kindTab("progress"));
    await at(PROGRESS);
    // 進捗へ移っても、メインペインで見ていたタブは替わらない
    expect(inPanel("settings", ".nd-settings")).toHaveLength(1);
    await press(talk(0));
    await at(talkTo(0));
    await talks("発言 1");
    await panesAre(["side"], ["chat", "settings"], ["progress"]);
  });
});

describe("出現場所の記憶", () => {
  it("種類ごとに決まったペインに開き、プレビューのタブは種類ごとに 1 つ。動かした設定は、入口からそのタブへ移って増えない", async () => {
    const world = await openTalk();
    await openWorld(DESIGN, world);
    await openSettings();
    await panesAre(["side"], ["chat", "document", "settings"], ["progress"]);
    expect(previews()).toEqual(["chat", "document"]);
    await choose(kindTab("settings"), "move-to-sub");
    await press(kindTab("progress"));
    await at(PROGRESS);
    await openSettings();
    await settle(() => expect(isActive(kindTab("settings"))).toBe(true));
    await panesAre(["side"], ["chat", "document"], ["progress", "settings"]);
  });

  it("文書をサブペインへ動かすと、閉じて読み直した後の文書もサブペインに開く。ほかの種類は変わらず、「⋯」に今の出現場所が出る", async () => {
    const world = await openTalk();
    await openWorld(DESIGN, world);
    await settle(() => void kindTab("document")());
    expect(await homeText(kindTab("document"))).toBe("文書はメインペインに開きます");
    await choose(kindTab("document"), "move-to-sub");
    await panesAre(["side"], ["chat"], ["progress", "document"]);
    expect(await homeText(kindTab("document"))).toBe("文書はサブペインに開きます");
    await settle(() => expect(homes()).toEqual({ document: "sub" }));
    await closeTab(kindTab("document"));
    await panesAre(["side"], ["chat"], ["progress"]);
    await openWorld(PLAN, world);
    await panesAre(["side"], ["chat"], ["progress", "document"]);
    await openSettings();
    await panesAre(["side"], ["chat", "settings"], ["progress", "document"]);
  });

  it("会話をサブペインへ動かすと、次の会話はサブペインに開き、メインペインに残ったプレビューのタブは閉じる", async () => {
    const world = await openTalk();
    await doublePress(talk(0));
    await press(listed(1));
    await at(talkTo(1));
    await settle(() => expect([chats(), previews()]).toEqual([["会話 1", "会話 2"], ["chat"]]));
    await talks("発言 2");
    expect(homes()).toEqual({});
    await press(talk(0));
    await at(talkTo(0));
    await talks("発言 1");
    await choose(talk(0), "move-to-sub");
    await panesAre(["side"], ["chat"], ["progress", "chat"]);
    await settle(() => expect(previews()).toEqual(["chat"]));
    await settle(() => expect(homes()).toEqual({ chat: "sub" }));
    // 開いている会話は、メインペインにあってもそのタブへ移る
    await press(listed(1));
    await at(talkTo(1));
    await panesAre(["side"], ["chat"], ["progress", "chat"]);
    await press(listed(2));
    await at(talkTo(2));
    await panesAre(["side"], ["progress", "chat", "chat"]);
    expect(chats()).toEqual(["会話 1", "会話 3"]);
    await openWorld(url(), world);
    await panesAre(["side"], ["progress", "chat", "chat"]);
  });

  it("「初めの配置に戻す」で、タブは減らずに初期値のペインへ戻り、閉じた進捗が開き、会話へ移る。次からも初期値のペインに開く", async () => {
    const world = await openTalk();
    await openWorld(DESIGN, world);
    await choose(kindTab("document"), "move-to-sub");
    await openSettings();
    await choose(kindTab("settings"), "move-to-terminal");
    await choose(talk(0), "move-to-sub");
    await closeTab(kindTab("progress"));
    await panesAre(["side"], ["settings"], ["document", "chat"]);
    await settle(() => expect(homes()).toEqual({ document: "sub", settings: "terminal", chat: "sub" }));
    await choose(kindTab("settings"), "maximize");
    await choose(kindTab("settings"), "reset");
    await settle(() => expect(panes().map((kinds) => [...kinds].sort())).toEqual([["side"], ["chat", "document", "settings"], ["progress"]]));
    await settle(() => expect(url().split("?")[0]).toBe(talkTo(0)));
    await talks("発言 1");
    expect(isActive(talk(0))).toBe(true);
    await settle(() => expect(homes()).toEqual({}));
    await openWorld(PLAN, world);
    // 設定のタブは、URL が指さなければ読み直しで残らない
    await settle(() => expect(panes().map((kinds) => [...kinds].sort())).toEqual([["side"], ["chat", "document", "document"], ["progress"]]));
  });
});

describe("設定のパネル", () => {
  it("アカウントのメニューの各項目は、会話のタブを残したまま同じ設定のパネルに開く。タブを選ぶと URL もその中身へ移り、閉じると会話へ戻る", async () => {
    await openTalk();
    await fromAccount('a[href="/me"]');
    await at("/me");
    await panesAre(["side"], ["chat", "settings"], ["progress"]);
    expect(textOf(kindTab("settings")())).toBe("設定");
    await choose(kindTab("settings"), "move-to-sub");
    for (const item of ["secrets", "notifications"]) {
      await fromAccount(`[data-account="${item}"]`);
      await at(`/me?item=${item}`);
      await settle(() => expect(itemBody(item)).toHaveLength(1));
      await talks("発言 1");
      await panesAre(["side"], ["chat"], ["progress", "settings"]);
    }
    await press(talk(0));
    await at(talkTo(0));
    expect(itemBody("notifications")).toHaveLength(1);
    await press(kindTab("settings"));
    await at("/me?item=notifications");
    await closeTab(kindTab("settings"));
    await panesAre(["side"], ["chat"], ["progress"]);
    await at(talkTo(0));
  });

  it.each([
    ["/me?item=secrets", "me", "secrets"],
    ["/me/machines", "machines", null],
    ["/projects", "projects", null],
    [`${TEAM_PATH}?item=members`, "team", "members"],
    ["/me/ndf-settings", "ndf", null],
    ["/admin?item=owners", "saas", null],
  ] as const)("設定の URL（%s）を直に開くと、設定のパネルでその区分と項目が開き、会話のペインには案内を置く", async (path, tab, item) => {
    await openApp(path);
    await settle(() => expect(inPanel("settings", `.nd-settings[data-settings="${tab}"]`)).toHaveLength(1));
    if (item !== null) await settle(() => expect(itemBody(item)).toHaveLength(1));
    await panesAre(["side"], ["page", "settings"]);
    expect(url()).toBe(path);
  });

  it("探すと、ほかの区分の項目も出し、選ぶとその項目を開いて探す欄を空にする", async () => {
    await openApp("/me");
    const find = () => field("設定を探す") as HTMLInputElement;
    await on(find).fill("メンバー");
    await press(() => link(/メンバーと招待/, one('[data-part="settings-found"]')), ["click"]);
    await at(`${TEAM_PATH}?item=members`);
    await settle(() => expect(itemBody("members")).toHaveLength(1));
    expect(find().value).toBe("");
  });

  it("つながらない間は、チームの項目を設定のパネルの中だけで開けないと出し、会話は使い続けられる", async () => {
    await openTalk();
    vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(false);
    await act(async () => void window.dispatchEvent(new Event("offline")));
    await fromAccount('[data-account="team"]');
    await at(TEAM_PATH);
    await settle(() => expect(textOf(inPanel("settings", '[data-state="offlineNotCached"]')[0])).toContain("オンラインになると表示できます"));
    expect(inPanel("settings", "h1").map(textOf)).toEqual(["設定"]);
    await press(talk(0));
    await at(talkTo(0));
    await talks("発言 1");
    expect(inPanel("chat", '[data-state="offlineNotCached"]')).toEqual([]);
  });
});

describe("2 列の形", () => {
  it("開いたパネルは右の組のタブになり、進捗の URL を直に開いて会話が隠れていても進捗を読む", async () => {
    widen(800);
    await openWorld(PROGRESS, talkWorld());
    await panesAre(["side"], ["chat", "progress"]);
    expect(isActive(kindTab("progress"))).toBe(true);
    await settle(() => expect(inPanel("progress", ".nd-panel")).toHaveLength(1));
    await openSettings();
    await panesAre(["side"], ["chat", "progress", "settings"]);
    expect((await openMenu(kindTab("settings"))).filter((control) => control.startsWith("move-to"))).toEqual([]);
  });
});

describe("スマートフォンの幅の下端の帯", () => {
  it("「リポジトリ」を 1 回で開き、読み直しても残り、「セッション」で一覧へ戻る", async () => {
    widen(360);
    const band = (name: string) => () => link(name, one(".nd-band"));
    const marked = () => all(".nd-band [aria-current]").map((e) => textOf(e));
    const titles = () => all("h1").map(textOf);
    await openApp("/approvals");
    await press(band("リポジトリ"), ["click"]);
    for (const reload of [false, true]) {
      if (reload) await openApp(url());
      await settle(() => expect([titles().includes("リポジトリ"), marked()]).toEqual([true, ["リポジトリ"]]));
      await settle(() => expect(textOf(one("main"))).toContain("会話を開くと、そのセッションのリポジトリを出します"));
    }
    await press(band("セッション"), ["click"]);
    await settle(() => expect([titles().includes("リポジトリ"), marked()]).toEqual([false, ["セッション"]]));
    await settle(() => void one(".nd-sessions [data-local-session]"));
  });
});

describe("サイドバーの中身", () => {
  it("アイコンで替え、領域の名前と押した印をその中身にそろえる。検索・コマンドでも開き、閉じていても新しいセッションを始められる", async () => {
    await openApp("/");
    const pressed = () => all('.nd-activity-bar [aria-pressed="true"]').map((e) => e.getAttribute("aria-label"));
    for (const name of ["リポジトリ", "検索", "文書"]) {
      await press(icon(name));
      await settle(() => expect(pressed()).toEqual([name]));
      await settle(() => expect(named('.nd-panels [role="region"]', name).querySelector("#side")).not.toBeNull());
    }
    await press(icon("文書"));
    await settle(() => expect(all("#side")).toEqual([]));
    await keys("k");
    await command("サイドバーを開く");
    await settle(() => void one("#side"));
    await keys("b");
    await settle(() => expect(all("#side")).toEqual([]));
    await press(icon("新しいセッション"), ["click"]);
    await settle(() => void named('dialog[open], [role="dialog"]', "新しいセッション"));
    expect(localStorage.getItem(KEPT)).toContain('"open":false');
  });
});
