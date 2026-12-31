import { FEATURE_FLAGS } from "@nd-factory/contracts/feature-flags";
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { humanLine, listOf, type LocalWorld, machineRow, newWorld, pushLines, sessionRow, urlOf } from "../e2e/support/local-server.ts";
import { all, button, link, noDialog, one, textOf } from "./support/app-dom.ts";
import { at, choose, closeTab, command, isActive, keys, kindTab, panesAre, press, url, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openApp, openWorld, settle } from "./support/whole-app.tsx";

// 会話のページが、システムメッセージの履歴・発言の番号の行き先・検索とコマンドとどうつながるかを、フロントの全体を描いて確かめる。
// 部品ごとの中身は message-history-panel・toast-stack・github-ref・search-command のテスト、重なりとはみ出しは e2e の message-history・search-command の spec が見る

const AT = "2026-01-02T00:00:00.000Z";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a101";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e419";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const MACHINE = String(machineRow()["machine_id"]);

const container = (over: Record<string, unknown> = {}) => ({
  machine_id: MACHINE, session_id: SES, project_id: PROJECT, repository: "acme/web", branch: null, state: "running", step: null, problem: null, unsaved: null, name: null, short_id: null, repository_facts: null,
  continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: AT, updated_at: AT, ...over,
});

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  // jsdom に無い
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  const world = newWorld();
  pushLines(world, [humanLine(1)]);
  await openWorld(urlOf(), world);
  await until(() => void one("main .nd-chat-flow"), 50_000);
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

describe("システムメッセージの履歴を開く場所", () => {
  /** 数秒で消える、終わった更新の知らせ */
  const done = () => {
    const at = new Date().toISOString();
    return { runtime_version: "0.5.0", runtime_update: { available_version: null, supported: true, auto: true, state: { phase: "succeeded", version: "0.5.0", problem: null, started_at: at, at } } };
  };
  /** 対処の要る知らせを 4 件重ねる */
  const many = () => ({ collector_state: "docker_unavailable", quota_state: "storage_full", paused: true, response_unverified_at: new Date().toISOString() });
  const flags = (...names: string[]) => ({ ok: true, item: { flags: ["message_history", "context_extension"].map((name) => ({ name, on: names.includes(name) })) } });
  const toasts = () => all('[data-part="toasts"] [data-message]');
  const more = () => one('[data-part="toast-more"]');
  const entry = () => one('[data-part="open-messages"]');
  const row = (kind: string) => () => one(`.nd-history [data-message="${kind}"]`);
  const tab = kindTab("messages");

  async function open(machine: Record<string, unknown>, replies: LocalWorld["replies"] = {}): Promise<LocalWorld> {
    const world = newWorld({ machine: machineRow(machine), replies: { "projects.list": listOf([]), "teams.list": listOf([]), "feature_flags.get": flags("message_history"), ...replies } });
    await openWorld(urlOf(), world);
    await settle(() => expect(toasts().length).toBeGreaterThan(0));
    return world;
  }

  it("下端の帯のアイコンはサブペインに開いて件数を消す。メインペインへ動かして閉じると、次はメインペインに開く", async () => {
    await open(done());
    await settle(() => expect(textOf(entry())).toBe("1"));
    await press(entry, ["click"]);
    await panesAre(["side"], ["chat"], ["messages"]);
    await settle(() => expect(textOf(row("update")())).toContain("0.5.0"));
    await settle(() => expect(textOf(entry())).toBe(""));
    await choose(tab, "move-to-main");
    await panesAre(["side"], ["chat", "messages"]);
    await closeTab(tab);
    await panesAre(["side"], ["chat"]);
    await press(entry, ["click"]);
    await panesAre(["side"], ["chat", "messages"]);
  });

  it("640〜1023 px では会話と同じメインペインのタブに開く", async () => {
    vi.restoreAllMocks();
    widen(800);
    await open(done());
    await press(entry, ["click"]);
    await panesAre(["side"], ["chat", "messages"]);
    await settle(() => void row("update")());
  });

  it("検索とコマンド・下端の帯・「ほか N 件」のどれからも同じ履歴が開く。「ほか N 件」だけがトーストを閉じ、手順は行に残る", async () => {
    await open(many());
    await settle(() => void more());
    await keys("k");
    await command("システムメッセージの履歴");
    await settle(() => void row("collector")());
    expect(toasts().length).toBeGreaterThan(0);
    await press(entry, ["click"]);
    await settle(() => expect(isActive(tab)).toBe(true));
    await press(more, ["click"]);
    await settle(() => expect(toasts()).toEqual([]));
    expect(all('[data-layout-tab="messages"]')).toHaveLength(1);
    expect(link("動作環境を開く", row("collector")())).toBeDefined();
  });

  it("「ほか N 件」で履歴を開いても、期限のある問いのトーストは残り、そのまま答えられる", async () => {
    const asking = container({ name: "請求の直し", context_extension: { wait_id: "ab".repeat(32), until: new Date(Date.now() + 170_000).toISOString(), answer: null, result: null } });
    await open(many(), { "session_containers.list": listOf([asking]), "feature_flags.get": flags("message_history", "context_extension") });
    await settle(() => expect(toasts().map((toast) => toast.dataset["message"])).toContain(`extension:${SES}`));
    await press(more, ["click"]);
    await settle(() => expect(toasts().map((toast) => toast.dataset["message"])).toEqual([`extension:${SES}`]));
    expect(button("延長する", toasts()[0]).matches(":disabled")).toBe(false);
  });

  it("トグルが Off なら入口が出ず、「ほか N 件」はその場で残りのトーストを広げる", async () => {
    await open(many(), { "feature_flags.get": flags() });
    await press(more, ["click"]);
    await settle(() => expect(toasts()).toHaveLength(4));
    expect(all('[data-part="open-messages"], [data-layout-tab="messages"]')).toEqual([]);
  });

  it("スマートフォンの幅では、人のマークのメニューから履歴のページを開き、「戻る」で会話へ戻る", async () => {
    vi.restoreAllMocks();
    widen(390);
    await open(done());
    await press(() => one(".nd-account > button"), ["click"]);
    await press(() => one('[data-account="messages"]'), ["click"]);
    await settle(() => expect(textOf(one('[data-page="messages"]'))).toContain("0.5.0"));
    await press(() => one('[data-part="page-back"]'), ["click"]);
    await at(urlOf());
  });
});

describe("「ステータス」パネルを開く場所", () => {
  const FLAG = "status_panel";
  const entry = () => one('[data-activity-item="status"]');
  async function open(flags: readonly { name: string; on: boolean }[]) {
    const world = newWorld({ replies: { "feature_flags.get": () => ({ ok: true, item: { flags } }) } });
    await openWorld(urlOf(), world);
    await settle(() => void one("main .nd-chat-flow"));
  }

  it("640 px 以上では、人のマークの上のアイコンからサブペインに開く。Off になると、入口もパネルも消える", async () => {
    const flag = { name: FLAG, on: true };
    await open([flag]);
    await press(entry, ["click"]);
    await panesAre(["side"], ["chat"], ["status"]);
    expect(all(".nd-activity-bar [data-activity-item]").map((item) => item.dataset["activityItem"]).slice(-3)).toEqual(["new", "status", "account"]);
    await at(urlOf());
    flag.on = false;
    // フォーカスが戻ると、トグルを読み直す
    act(() => void window.dispatchEvent(new Event("focus")));
    await panesAre(["side"], ["chat"]);
    expect(all('[data-activity-item="status"]')).toEqual([]);
  });

  it("640 px 未満では、人のマークのメニューから 1 つのページで開き、「戻る」で会話へ戻る", async () => {
    vi.restoreAllMocks();
    widen(390);
    await open([{ name: FLAG, on: true }]);
    await press(() => one(".nd-account > button"), ["click"]);
    await press(() => one('[data-account="status"]'), ["click"]);
    await settle(() => expect(textOf(one('[data-page="status"] h1'))).toBe("ステータス"));
    await press(() => one('[data-part="page-back"]'), ["click"]);
    await at(urlOf());
  });

  it.each([1280, 390])("トグルを変えていない環境（既定の値）では、入口を出さない（%i px）", async (width) => {
    vi.restoreAllMocks();
    widen(width);
    await open([{ name: FLAG, on: FEATURE_FLAGS[FLAG].defaultValue }, { name: "message_history", on: true }]);
    await press(() => one(".nd-account > button"), ["click"]);
    // トグルを読み終えたことは、履歴の入口で確かめる
    await settle(() => void one(width === 390 ? '[data-account="messages"]' : '[data-part="open-messages"]'));
    expect(all('[data-activity-item="status"], [data-account="status"]')).toEqual([]);
  });
});

describe("発言の番号の行き先（#1969）", () => {
  const said = (type: "user" | "assistant", id: string, text: string) =>
    JSON.stringify({ type, uuid: id, timestamp: AT, message: type === "user" ? { role: type, content: text } : { id: `msg-${id}`, role: type, model: "example-model", content: [{ type: "text", text }] } });
  const repository = (n: number, github_repo: string) => ({ repo_id: `repo_01935b4e-7c2a-7d10-8f3e-00000000a20${n}`, project_id: PROJECT, github_repo, primary: n === 1, added_at: AT, doc_branch: null, doc_paths: ["docs"] });
  const goes = (name: string, to: string) =>
    settle(() => {
      const found = link(name, one("main .nd-chat-flow"));
      expect([found.getAttribute("href"), found.getAttribute("target")]).toEqual([to, "_blank"]);
    });

  it("主リポジトリと登録したリポジトリを、確認なしで新しいタブに開く。Claude がほかのリポジトリのフォルダーへ移っても変わらない", async () => {
    const status = { schema: 1, workspace: { repository: "acme/web", commit: "4e1c9a7" } };
    const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", status }) });
    Object.assign(world.replies, {
      "teams.list": listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]),
      "projects.list": listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]),
      "repositories.list": listOf([repository(1, "acme/web"), repository(2, "acme/plugins")]),
      "session_containers.list": listOf([container()]),
    });
    pushLines(world, [said("user", "u", "plugins#7043 を見て"), said("assistant", "a", "- #1968 を直しました\n- `#12` は対象外です")]);
    await openWorld(`/m/${MACHINE}/c/${SES}/sessions/claude-1`, world, { samples: false });
    await goes("#1968", "https://github.com/acme/web/issues/1968");
    await goes("plugins#7043", "https://github.com/acme/plugins/issues/7043");
    expect(all("main .nd-chat-flow a").map(textOf)).not.toContain("#12");
    world.session = { ...world.session, status: { ...status, workspace: { repository: "acme/plugins", commit: "4e1c9a8" } } };
    pushLines(world, [said("assistant", "next", "続けて #1970 を見ます")]);
    await goes("#1970", "https://github.com/acme/web/issues/1970");
    await act(async () => link("#1970", one("main .nd-chat-flow")).dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })));
    noDialog();
  });
});

it("検索とコマンドから、設定は項目を開いた状態で、会話はその会話へ移る", async () => {
  await openApp("/?role=owner");
  await settle(() => void one(".nd-sessions [data-local-session]"));
  await keys("k");
  await command("監査ログ");
  await settle(() => expect(url()).toMatch(/^\/t\/team_[^/?]+\?item=audit$/));
  await settle(() => expect(one('[data-item="audit"] > button').getAttribute("aria-expanded")).toBe("true"));
  await keys("k");
  await command("acme-run-7");
  await settle(() => expect(url()).toMatch(/\/sessions\/run-7/));
});
