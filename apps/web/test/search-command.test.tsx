// @vitest-environment jsdom
import { act } from "react";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "../src/i18n/context.ts";
import { FileSearchContext } from "../src/screens/frame/file-search.ts";
import { type Candidate, candidatesOf, findCandidates, MAX_PER_KIND } from "../src/screens/frame/search-candidates.ts";
import { SearchCommand } from "../src/screens/frame/search-command.tsx";
import { NewSessionWriterContext } from "../src/screens/local/new-session-dialog.tsx";
import { NO_FEED, type SessionFeed } from "../src/screens/local/session-feed.ts";
import { listSessions, teamFinder } from "../src/screens/local/session-list.ts";
import { click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";

// 検索・コマンド（docs/nd-factory/detail/web-ui.md の「検索・コマンド」）

const i18n = createI18n("ja", "UTC", () => NOW);
const MACHINE = { machine_id: "mch_1", name: "acme-pc", state: "online", paused: false, places: [] };
const TEAMS = [{ team_id: "team_a", name: "acme-lab" }, { team_id: "team_b", name: "acme-web" }];
// team_x は席の無いチーム
const PROJECTS = [
  { project_id: "prj_a", team_id: "team_a", name: "acme-app" },
  { project_id: "prj_b", team_id: "team_b", name: "acme-site" },
  { project_id: "prj_x", team_id: "team_x", name: "hidden-app" },
];
const REPOSITORIES = [
  { project_id: "prj_a", github_repo: "acme/app" },
  { project_id: "prj_b", github_repo: "acme/site" },
  { project_id: "prj_x", github_repo: "other/hidden" },
];
const session = (id: string, repository: string | null) => ({
  machine_id: "mch_1",
  container_id: "dev-0",
  place: { name: "dev-0" },
  place_state: "running",
  session_id: id,
  agent_id: null,
  name: id,
  role: "organizer",
  started_at: "2026-01-02T00:00:00.000Z",
  last_chunk_at: null,
  status: repository === null ? null : { workspace: { repository, branch: "main" } },
  state: null,
});

const teamOf = teamFinder(TEAMS, PROJECTS, REPOSITORIES);
const FEED: SessionFeed = {
  ...NO_FEED,
  kind: "ready",
  machines: [MACHINE] as never,
  rows: listSessions({ machines: [MACHINE] as never, sessions: [session("app-1", "acme/app"), session("site-1", "site"), session("lost-1", null)] as never, teamOf, now: NOW }),
  teams: TEAMS,
  projects: PROJECTS,
};
const all = (over: Partial<Parameters<typeof candidatesOf>[0]> = {}) => candidatesOf({ feed: FEED, teamId: null, owned: [TEAMS[0]!], flags: new Map(), sideOpen: null, search: "", ...over }, i18n);
const ids = (rows: readonly { id: string }[], prefix = "") => rows.map((row) => row.id).filter((id) => id.startsWith(prefix));
const toOf = (id: string, rows = all()) => {
  const go = rows.find((row) => row.id === id)?.go;
  if (go === undefined) return undefined;
  return "to" in go ? go.to : "open" in go ? go.open : "toggle" in go ? go.toggle : "side" in go ? `side:${go.side}` : "layout" in go ? `layout:${go.layout}` : `team:${go.teamList}`;
};

afterEach(unmountAll);

describe("候補", () => {
  it("席の無いチームのものを、プロジェクト・設定・チームの名前のどれにも出さない", () => {
    const rows = all({ owned: [...TEAMS, { team_id: "team_x", name: "hidden-team" }] });
    expect(ids(rows, "project:")).toEqual(["project:prj_a", "project:prj_b"]);
    expect(JSON.stringify(rows)).not.toMatch(/hidden|team_x|prj_x/);
    // 席のあるチームを読めていなければ、どのチームのものも出さない
    const unread = all({ feed: { ...FEED, teams: null } });
    expect(ids(unread, "project:")).toEqual([]);
    expect(JSON.stringify(unread)).not.toContain("/t/");
  });

  it("選んだチームのものだけにし、チームの分からない会話は「すべてのチーム」のときだけ出す", () => {
    expect(ids(all(), "session:")).toHaveLength(3);
    const rows = all({ teamId: "team_b" });
    expect([ids(rows, "session:"), ids(rows, "project:")]).toEqual([["session:mch_1/dev-0/site-1"], ["project:prj_b"]]);
    expect(ids(rows, "setting:/t/team_a")).toEqual([]);
    // アカウントの設定は、チームによらず出す。サーバーの側の無い項目（委任・利用量と上限）は出さない（#958）
    expect(ids(rows, "setting:/me")).toEqual([
      "setting:/me",
      "setting:/me?item=profile",
      "setting:/me?item=logins",
      "setting:/me?item=auth",
      "setting:/me?item=notifications",
      "setting:/me?item=domains",
      "setting:/me?item=secrets",
      "setting:/me?item=teams",
      "setting:/me?item=work",
      "setting:/me/machines",
      "setting:/me/ndf-settings",
    ]);
  });

  it("手元の Chrome の項目は、フィーチャートグル local_browser が On のときだけ候補に出す（#2215）", () => {
    const shown = (flags: ReadonlyMap<string, boolean>) => ids(all({ flags }), "setting:/me?item=browsers");
    expect(shown(new Map([["local_browser", true]]))).toEqual(["setting:/me?item=browsers"]);
    expect([shown(new Map()), shown(new Map([["local_browser", false], ["onboarding", true]]))]).toEqual([[], []]);
  });

  it("チームのコネクタの項目は、フィーチャートグル connectors が On のときだけ候補に出す（#3405）", () => {
    const shown = (flags: ReadonlyMap<string, boolean>) => ids(all({ flags }), "setting:/t/team_b?item=connectors");
    expect(shown(new Map([["connectors", true]]))).toEqual(["setting:/t/team_b?item=connectors"]);
    expect([shown(new Map()), shown(new Map([["connectors", false]]))]).toEqual([[], []]);
  });

  it("コネクタは、種類の名前と「コネクタ」のどちらで探しても、追加のページを開く候補が出る。トグルが 1 つでも Off なら出ない", () => {
    const flags = [["plugins", true], ["connectors", true], ["connectors.notion", true]] as const;
    const rows = all({ flags: new Map(flags) });
    expect(toOf("connector:notion", rows)).toBe("/me?item=plugins&add=1");
    for (const word of ["notion", "コネクタ"]) expect(findCandidates(rows, word).groups.flatMap(({ items }) => ids(items))).toContain("connector:notion");
    for (const [off] of flags) expect(ids(all({ flags: new Map([...flags, [off, false]]) }), "connector:")).toEqual([]);
  });

  it("チームの項目は席のあるどのチームにも出し、プロジェクトの設定と作成は持ち主のチームにだけ出す", () => {
    const items = ["name", "members", "github", "secrets", "audit"];
    expect(ids(all(), "setting:/t/team_b")).toEqual(["setting:/t/team_b", ...items.map((item) => `setting:/t/team_b?item=${item}`)]);
    // プロジェクトの一覧・設定・作成は、前の URL を経ずに R27 と R28 を直に開く（#2322）
    expect(ids(all(), "setting:/projects").map((id) => toOf(id))).toEqual(["/projects?team=team_a", "/projects?team=team_b"]);
    expect(ids(all(), "setting:/p/").map((id) => toOf(id))).toEqual(["/p/prj_a/settings"]);
    expect(ids(all(), "documents:")).toEqual(["documents:prj_a", "documents:prj_b"]);
    expect(toOf("documents:prj_a")).toBe("/p/prj_a/docs");
    expect(ids(all(), "action:")).toEqual(["action:new-session", "action:create-project/team_a", "action:approvals", "action:help", "action:past-sessions"]);
    expect(toOf("action:help")).toBe("/help");
    expect(toOf("action:create-project/team_a")).toBe("/projects?team=team_a&new=1");
    // やめたルート（R10〜R13）と、URL の # の節へは移さない
    const targets = ids(all(), "setting:").map((id) => toOf(id));
    expect(targets.filter((to) => /item=projects|\/execution$|\/usage$|\/audit$|\/projects\/new$|#/.test(to ?? ""))).toEqual([]);
  });

  it("会話は、URL の後ろの値を残して開く", () => {
    expect(toOf("session:mch_1/dev-0/app-1", all({ search: "?role=owner" }))).toBe("/m/mch_1/c/dev-0/sessions/app-1?role=owner");
  });

  it("名前の無い古い写しのプロジェクトは出さない", () => {
    expect(ids(all({ feed: { ...FEED, projects: [{ project_id: "prj_a", team_id: "team_a" }] } }), "project:")).toEqual([]);
  });
});

describe("絞り込み", () => {
  const found = (query: string) => findCandidates(all(), query).groups.flatMap((group) => ids(group.items));

  it("空白で区切った語をすべて含むものを、全角と半角・大文字と小文字を分けずに探す", () => {
    expect(found("ＳＩＴＥ　acme")).toEqual(["session:mch_1/dev-0/site-1", "project:prj_b", "documents:prj_b", "shared-documents:prj_b"]);
    expect(found("通知")).toEqual(["setting:/me?item=notifications"]);
    expect(found("無い名前")).toEqual([]);
  });

  describe("短いセッション ID（#989）", () => {
    const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
    const started = { ...session("work-1", "acme/app"), container_id: SES };
    const container = (short_id: number | null) => ({ machine_id: "mch_1", session_id: SES, project_id: "prj_a", state: "running", short_id, name: "ログインの改善" });
    const feedWith = (short_id: number | null): SessionFeed => ({
      ...FEED,
      rows: listSessions({ machines: [MACHINE] as never, sessions: [started, session("app-1", "acme/app")] as never, containers: [container(short_id)] as never, teamOf, now: NOW }),
    });
    const foundIn = (feed: SessionFeed, query: string) => findCandidates(all({ feed }), query).groups.flatMap((group) => ids(group.items));
    const path = `/m/mch_1/c/${SES}/sessions/work-1`;

    it("S12 と入れると、そのセッションを先頭に出して移れる。小文字と全角でも当たる", () => {
      const feed = feedWith(12);
      for (const query of ["S12", "s12", "Ｓ１２"]) expect(foundIn(feed, query)[0]).toBe(`session:mch_1/${SES}/work-1`);
      expect(toOf(`session:mch_1/${SES}/work-1`, all({ feed }))).toBe(path);
      // S120 のように頭が同じものより、番号が同じものを先に出す
      const many: Candidate[] = [
        { id: "a", kind: "session", label: "a", detail: "S120", shortId: 120, go: { to: "/" } },
        { id: "b", kind: "session", label: "b", detail: "S12", shortId: 12, go: { to: "/" } },
      ];
      expect(findCandidates(many, "S12").groups[0]!.items.map((item) => item.id)).toEqual(["b", "a"]);
    });

    it("見られるセッションに無い番号は、無い番号と同じに何も出さない", () => {
      // 見る権限の無いセッションは一覧に届かないので、候補の元に無い
      expect(foundIn(feedWith(12), "S13")).toEqual([]);
      expect(foundIn(feedWith(null), "S12")).toEqual([]);
    });
  });

  it("名前に当たるものを先に出し、種類ごとに上限で切って、切ったことを知らせる", () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, kind: "session" as const, label: i === 19 ? "dev" : `s${i}`, detail: "dev", go: { to: "/" } }));
    const result = findCandidates(rows, "dev");
    expect(result.groups[0]!.items).toHaveLength(MAX_PER_KIND);
    expect(result.groups[0]!.items[0]!.id).toBe("s19");
    expect([result.total, result.truncated]).toEqual([20, true]);
  });
});

describe("開いた面", () => {
  const Where = () => <p data-at="">{`${useLocation().pathname}${useLocation().search}`}</p>;
  const show = (onTeamList = vi.fn(), side: Parameters<typeof SearchCommand>[0]["side"] = null) => {
    const { host } = render(
      <>
        <NewSessionWriterContext value={{ client: { call: vi.fn(async () => ({ kind: "network" })) }, io: { online: () => true } } as never}>
          <SearchCommand feed={FEED} teamId={null} owned={[]} onTeamList={onTeamList} side={side} />
        </NewSessionWriterContext>
        <Where />
      </>,
    );
    return { host, onTeamList, at: () => host.querySelector("[data-at]")!.textContent, input: () => host.querySelector<HTMLInputElement>('[role="combobox"]') };
  };
  const press = (target: EventTarget, key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    act(() => void target.dispatchEvent(event));
    return event;
  };
  const selected = (host: HTMLElement) => host.querySelector('[role="option"][aria-selected="true"]');

  afterEach(() => vi.restoreAllMocks());

  it("Ctrl K で開く。macOS では ⌘K で開き、Ctrl K は取らない", () => {
    const { input } = show();
    press(window, "k", { metaKey: true });
    expect(input()).toBeNull();
    expect(press(window, "k", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input());
    unmountAll();
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)");
    const mac = show();
    expect(press(window, "k", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(mac.input()).toBeNull();
    press(window, "k", { metaKey: true });
    expect(mac.input()).not.toBeNull();
  });

  it("上下のキーで端から端へ回り、選んでいる行を入力欄の aria-activedescendant が指す", () => {
    const { host, input } = show();
    click(host.querySelector('[data-nav="search"]'));
    const options = [...host.querySelectorAll('[role="option"]')];
    expect(selected(host)).toBe(options[0]);
    press(input()!, "ArrowUp");
    expect(selected(host)).toBe(options.at(-1));
    press(input()!, "ArrowDown");
    press(input()!, "ArrowDown");
    expect(selected(host)).toBe(options[1]);
    expect(input()!.getAttribute("aria-activedescendant")).toBe(options[1]!.id);
  });

  it("変換中の Enter と、変換を確定した Enter（Safari）では移らず、次の Enter で移って閉じる", () => {
    const { host, input, at } = show();
    click(host.querySelector('[data-nav="search"]'));
    typeInto(input(), "通知");
    press(input()!, "Enter", { isComposing: true });
    press(input()!, "Enter", { keyCode: 229 });
    expect(at()).toBe("/");
    press(input()!, "Enter");
    expect(at()).toBe("/me?item=notifications");
    expect(input()).toBeNull();
  });

  it("新しいセッションはプロジェクトとマシンを選ぶダイアログを開く", () => {
    const { host } = show();
    click(host.querySelector('[data-nav="search"]'));
    click(host.querySelector('[data-candidate="action:new-session"]'));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("新しいセッション");
    expect(host.querySelector('[data-part="new-session"]')).not.toBeNull();
  });
  it("サイドバーの開閉は、今と逆の操作だけを出して切り替える。横に並べない幅（null）では出さない", () => {
    const labels = (sideOpen: boolean | null) => all({ sideOpen }).filter((row) => row.id === "action:toggle-side").map((row) => row.label);
    expect([labels(true), labels(false), labels(null)]).toEqual([["サイドバーを畳む"], ["サイドバーを開く"], []]);
    const toggle = vi.fn();
    const { host, input } = show(vi.fn(), { open: true, kind: "session", toggle, show: vi.fn() });
    click(host.querySelector('[data-nav="search"]'));
    typeInto(input(), "サイドバーを畳む");
    press(input()!, "Enter");
    expect(toggle).toHaveBeenCalledOnce();
    expect(input()).toBeNull();
  });
  it("サイドバーの中身を選ぶと、その中身を出す。もう出している中身は畳まない。横に並べない幅（null）では出さない", () => {
    const labels = (sideOpen: boolean | null) => all({ sideOpen }).filter((row) => "side" in row.go).map((row) => row.label);
    expect([labels(false), labels(null)]).toEqual([["サイドバー: セッション", "サイドバー: 承認待ち・問い合わせ", "サイドバー: リポジトリ", "サイドバー: 検索", "サイドバー: 文書"], []]);
    // 開いているか・選ぶ中身。もう出している中身でも、畳む操作（toggle）は呼ばない
    for (const [open, picked] of [[true, "workspace"], [true, "session"], [false, "session"]] as const) {
      const [toggle, showKind] = [vi.fn(), vi.fn()];
      const { host, input } = show(vi.fn(), { open, kind: "session", toggle, show: showKind });
      click(host.querySelector('[data-nav="search"]'));
      typeInto(input(), "サイドバー:");
      click(host.querySelector(`[data-candidate="action:side-${picked}"]`));
      expect([showKind.mock.calls, toggle.mock.calls]).toEqual([[[picked]], []]);
      expect(input()).toBeNull();
      unmountAll();
    }
  });
  it("ファイルの名前で開くを選ぶと、サイドバーの検索の名前の欄を開くよう頼む。サイドバーを出さない幅（null）では出さない", () => {
    expect([true, false, null].map((sideOpen) => ids(all({ sideOpen }), "action:open-file").length)).toEqual([1, 1, 0]);
    const open = vi.fn();
    const { host } = render(
      <NewSessionWriterContext value={null}>
        <FileSearchContext value={{ open, take: () => false }}>
          <SearchCommand feed={FEED} teamId={null} owned={[]} onTeamList={vi.fn()} side={{ open: false, kind: "session", toggle: vi.fn(), show: vi.fn() }} />
        </FileSearchContext>
      </NewSessionWriterContext>,
    );
    click(host.querySelector('[data-nav="search"]'));
    click(host.querySelector('[data-candidate="action:open-file"]'));
    expect(open).toHaveBeenCalledOnce();
  });
  it("初めの配置に戻すは、パネルの配置を描いている幅だけに出す", () => {
    const of = (layout: boolean) => all({ layout }).filter((row) => row.id === "action:reset-layout").map((row) => [row.label, toOf(row.id, all({ layout }))]);
    expect([of(true), of(false)]).toEqual([[["初めの配置に戻す", "layout:reset"]], []]);
  });
  it("プロジェクトを選ぶと、そのチームのセッションの一覧にする（#632）", () => {
    const { host, onTeamList, input } = show();
    click(host.querySelector('[data-nav="search"]'));
    click(host.querySelector('[data-candidate="project:prj_b"]'));
    expect(onTeamList).toHaveBeenCalledExactlyOnceWith("team_b");
    expect(input()).toBeNull();
  });
});
