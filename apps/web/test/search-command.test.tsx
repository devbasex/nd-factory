// @vitest-environment jsdom
import { act } from "react";
import { useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createI18n } from "../src/i18n/context.ts";
import { candidatesOf, findCandidates, MAX_PER_KIND } from "../src/screens/frame/search-candidates.ts";
import { SearchCommand } from "../src/screens/frame/search-command.tsx";
import { NewSessionWriterContext } from "../src/screens/local/new-session-dialog.tsx";
import { NO_FEED, type SessionFeed } from "../src/screens/local/session-feed.ts";
import { listSessions, teamFinder } from "../src/screens/local/session-list.ts";
import { click, NOW, render, typeInto, unmountAll } from "./support/render.tsx";

// 検索・コマンド（docs/nd-factory/detail/web-foundation.md の「検索・コマンド」）

const i18n = createI18n("ja", "UTC", () => NOW);
const MACHINE = { machine_id: "mch_1", name: "acme-pc", state: "online", paused: false, places: [] };
const TEAMS = [{ team_id: "team_a", name: "acme-lab" }, { team_id: "team_b", name: "acme-web" }];
// team_x は席の無いチーム
const PROJECTS = [
  { project_id: "prj_a", team_id: "team_a", name: "acme-app" },
  { project_id: "prj_b", team_id: "team_b", name: "acme-site" },
  { project_id: "prj_x", team_id: "team_x", name: "secret-app" },
];
const REPOSITORIES = [
  { project_id: "prj_a", github_repo: "acme/app" },
  { project_id: "prj_b", github_repo: "acme/site" },
  { project_id: "prj_x", github_repo: "other/secret" },
];
const session = (id: string, repository: string | null) => ({
  machine_id: "mch_1",
  container_id: "host",
  place: { kind: "host", name: null },
  place_state: "online",
  session_id: id,
  agent_id: null,
  name: id,
  role: "organizer",
  started_at: "2026-01-02T00:00:00.000Z",
  last_chunk_at: null,
  status: repository === null ? null : { workspace: { repository, branch: "main" } },
  state: null,
});
const run = (repo: string, issue: number) => ({ machine_id: "mch_1", repo, issue, step: "build", pr: null, state: "running", reason: null, usd: 0, updated_at: "2026-01-02T00:00:00.000Z" });

const teamOf = teamFinder(TEAMS, PROJECTS, REPOSITORIES);
const FEED: SessionFeed = {
  ...NO_FEED,
  kind: "ready",
  machines: [MACHINE] as never,
  rows: listSessions({ machines: [MACHINE] as never, sessions: [session("app-1", "acme/app"), session("site-1", "site"), session("lost-1", null)] as never, teamOf, now: NOW }),
  runs: [run("app", 7), run("site", 8), run("tool", 9)].map((row) => ({ ...row, teamId: teamOf(row.repo) })) as never,
  teams: TEAMS,
  projects: PROJECTS,
};
const all = (over: Partial<Parameters<typeof candidatesOf>[0]> = {}) => candidatesOf({ feed: FEED, teamId: null, owned: [TEAMS[0]!], sideOpen: null, search: "", ...over }, i18n);
const ids = (rows: readonly { id: string }[], prefix = "") => rows.map((row) => row.id).filter((id) => id.startsWith(prefix));
const toOf = (id: string, rows = all()) => {
  const go = rows.find((row) => row.id === id)?.go;
  if (go === undefined) return undefined;
  return "to" in go ? go.to : "open" in go ? go.open : "toggle" in go ? go.toggle : `team:${go.teamList}`;
};

afterEach(unmountAll);

describe("候補", () => {
  it("席の無いチームのものを、プロジェクト・設定・チームの名前のどれにも出さない", () => {
    const rows = all({ owned: [...TEAMS, { team_id: "team_x", name: "secret-team" }] });
    expect(ids(rows, "project:")).toEqual(["project:prj_a", "project:prj_b"]);
    expect(JSON.stringify(rows)).not.toMatch(/secret|team_x|prj_x/);
    // 席のあるチームを読めていなければ、どのチームのものも出さない
    const unread = all({ feed: { ...FEED, teams: null } });
    expect(ids(unread, "project:")).toEqual([]);
    expect(JSON.stringify(unread)).not.toContain("/t/");
  });

  it("選んだチームのものだけにし、チームの分からない会話と Issue は「すべてのチーム」のときだけ出す", () => {
    expect(ids(all(), "session:")).toHaveLength(3);
    expect(ids(all(), "issue:")).toHaveLength(3);
    const rows = all({ teamId: "team_b" });
    expect([ids(rows, "session:"), ids(rows, "issue:"), ids(rows, "project:")]).toEqual([["session:mch_1/host/site-1"], ["issue:mch_1/site#8/0"], ["project:prj_b"]]);
    expect(ids(rows, "setting:/t/team_a")).toEqual([]);
    // 自分の設定は、チームによらず出す
    expect(ids(rows, "setting:/me")).toEqual([
      "setting:/me",
      "setting:/me?item=profile",
      "setting:/me?item=logins",
      "setting:/me?item=notifications",
      "setting:/me?item=delegations",
      "setting:/me?item=teams",
      "setting:/me?item=work",
      "setting:/me/machines",
    ]);
  });

  it("チームの項目は席のあるどのチームにも出し、プロジェクトの設定と作成は持ち主のチームにだけ出す", () => {
    const items = ["name", "members", "github", "projects", "usage", "audit"];
    expect(ids(all(), "setting:/t/team_b")).toEqual(["setting:/t/team_b", ...items.map((item) => `setting:/t/team_b?item=${item}`)]);
    expect(ids(all(), "setting:/t/").filter((id) => id.includes("project="))).toEqual(["setting:/t/team_a?item=projects&project=prj_a"]);
    expect(ids(all(), "documents:")).toEqual(["documents:prj_a", "documents:prj_b"]);
    expect(toOf("documents:prj_a")).toBe("/p/prj_a/docs");
    expect(ids(all(), "action:")).toEqual(["action:new-session", "action:create-project/team_a", "action:approvals"]);
    expect(toOf("action:create-project/team_a")).toBe("/t/team_a?item=projects&new=1");
    // やめたルート（R8・R10〜R13）と、URL の # の節へは移さない
    const targets = ids(all(), "setting:").map((id) => toOf(id));
    expect(targets.filter((to) => /\/settings$|\/execution$|\/usage$|\/audit$|\/projects\/new$|#/.test(to ?? ""))).toEqual([]);
  });

  it("Issue は、同じマシンの同じリポジトリのセッションで実行の詳細を開き、無ければマシン別の一覧を出す", () => {
    const rows = all({ search: "?role=owner" });
    expect(toOf("issue:mch_1/app#7/0", rows)).toBe("/m/mch_1/c/host/sessions/app-1?role=owner&panel=run&repo=app&issue=7");
    expect(toOf("issue:mch_1/tool#9/2", rows)).toBe("machineList");
    expect(toOf("session:mch_1/host/app-1", rows)).toBe("/m/mch_1/c/host/sessions/app-1?role=owner");
  });

  it("名前の無い古い写しのプロジェクトは出さない", () => {
    expect(ids(all({ feed: { ...FEED, projects: [{ project_id: "prj_a", team_id: "team_a" }] } }), "project:")).toEqual([]);
  });
});

describe("絞り込み", () => {
  const found = (query: string) => findCandidates(all(), query).groups.flatMap((group) => ids(group.items));

  it("空白で区切った語をすべて含むものを、全角と半角・大文字と小文字を分けずに探す", () => {
    expect(found("ＳＩＴＥ　acme")).toEqual(["session:mch_1/host/site-1", "project:prj_b", "documents:prj_b", "issue:mch_1/site#8/1"]);
    expect(found("通知")).toEqual(["setting:/me?item=notifications"]);
    expect(found("無い名前")).toEqual([]);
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
  const show = (onMachineList = vi.fn(), onTeamList = vi.fn(), side: Parameters<typeof SearchCommand>[0]["side"] = null) => {
    const { host } = render(
      <>
        <NewSessionWriterContext value={{ client: { call: vi.fn() }, io: { online: () => true } } as never}>
          <SearchCommand feed={FEED} teamId={null} owned={[]} onMachineList={onMachineList} onTeamList={onTeamList} side={side} />
        </NewSessionWriterContext>
        <Where />
      </>,
    );
    return { host, onMachineList, onTeamList, at: () => host.querySelector("[data-at]")!.textContent, input: () => host.querySelector<HTMLInputElement>('[role="combobox"]') };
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
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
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

  it("新しいセッションはプロジェクトとマシンを選ぶダイアログを開き、セッションの無い Issue は、すべてのチームのマシン別の一覧にする", () => {
    const { host, input, onMachineList } = show();
    click(host.querySelector('[data-nav="search"]'));
    click(host.querySelector('[data-candidate="action:new-session"]'));
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("新しいセッション");
    expect(host.querySelector('[data-part="new-session"]')).not.toBeNull();
    unmountAll();
    const again = show(onMachineList);
    click(again.host.querySelector('[data-nav="search"]'));
    typeInto(again.input(), "tool #9");
    press(again.input()!, "Enter");
    expect(onMachineList).toHaveBeenCalledOnce();
    expect(input()).toBeNull();
  });
  it("左ペインの開閉は、今と逆の操作だけを出して切り替える。横に並べない幅（null）では出さない", () => {
    const labels = (sideOpen: boolean | null) => all({ sideOpen }).filter((row) => row.id === "action:toggle-side").map((row) => row.label);
    expect([labels(true), labels(false), labels(null)]).toEqual([["左ペインを閉じる"], ["左ペインを開く"], []]);
    const toggle = vi.fn();
    const { host, input } = show(vi.fn(), vi.fn(), { open: true, toggle });
    click(host.querySelector('[data-nav="search"]'));
    typeInto(input(), "左ペイン");
    press(input()!, "Enter");
    expect(toggle).toHaveBeenCalledOnce();
    expect(input()).toBeNull();
  });
  it("プロジェクトを選ぶと、そのチームのセッションの一覧にする（#632）", () => {
    const { host, onTeamList, input } = show();
    click(host.querySelector('[data-nav="search"]'));
    click(host.querySelector('[data-candidate="project:prj_b"]'));
    expect(onTeamList).toHaveBeenCalledExactlyOnceWith("team_b");
    expect(input()).toBeNull();
  });
});
