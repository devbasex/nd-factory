import { act } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { listOf, newWorld } from "../e2e/support/local-server.ts";
import { all, button, dialog, link, named, nameOf, on, one, textOf } from "./support/app-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openApp, openWorld, settle } from "./support/whole-app.tsx";

// 枠とメニューからページへの移り方を、起動からフロントの全体を描いて確かめる（docs/nd-factory/detail/web-navigation.md の「ナビゲーション」）。
// 重なり・はみ出し・フォーカスで見える所は e2e（frame.spec.ts・account-menu.spec.ts・menu-place.spec.ts）が見る

const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const LAB = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";

// 保存した流れの無い戻りの結果（照合は link-flow.test.ts が見る）
const INVALID = { id: "flow", stage: "failed", reason: "link_invalid" } as const;

const url = () => window.location.pathname + window.location.search;
const at = (path: string) => settle(() => expect(url()).toBe(path));
const title = () => textOf(one("h1"));
const opened = (id: string) => one(`main [data-item="${id}"] > button`).getAttribute("aria-expanded");
const press = (find: () => HTMLElement) => on(find).click();
const fromAccount = async (row: string | RegExp) => {
  await press(() => one(".nd-account > button"));
  await press(() => link(row, one(".nd-account")));
};

/** 640 px 以上の、パネルの配置で描く幅にする */
function widen(): void {
  vi.stubGlobal("matchMedia", (media: string) => ({ matches: media === "(min-width: 640px)", media, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
}

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュール（パネルの配置など）の変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  widen();
  await openApp("/");
  await until(() => void one(".nd-activity-bar"), 50_000);
  await closeApp();
  vi.unstubAllGlobals();
}, 60_000);
afterEach(async () => {
  await closeApp();
  vi.unstubAllGlobals();
});

describe("URL を直に開いたとき", () => {
  // やめたページの古い URL（web-routes.md の「やめるルート」）。ヘッダーのチームを、そのプロジェクトのチームに切り替える（#632）
  it.each(["", "/start", "/sprints/spr_01935b4e-7c2a-7d10-8f3e-00000000d001"])("プロジェクトのページの古い URL（/p/:projectId%s）は、そのチームのセッションの一覧へ移る", async (path) => {
    await openApp(`/p/${PROJECT}${path}`);
    await at("/");
    expect(title()).toBe("セッション");
    await settle(() => expect(textOf(one(".nd-teams > button"))).toContain("acme"));
    expect(textOf(one(".nd-teams > button"))).not.toMatch(/すべてのチーム|全チーム/);
  });

  // 利用量と上限は、サーバーの側ができるまで項目を出さない（#958）。移す先の URL は変えない
  it.each([
    ["audit", "?item=audit"],
    ["usage", "?item=usage"],
    ["execution", ""],
  ])("やめた設定の URL（/t/:teamId/%s）は、設定の「チーム」の項目へ移す（#621）", async (old, search) => {
    await openApp(`/t/${TEAM_A}/${old}`);
    await at(`/t/${TEAM_A}${search}`);
    if (old === "audit") await settle(() => expect(opened("audit")).toBe("true"));
  });

  it("サインインした端末で、保存した流れの無い /me/logins/return を開くと、アカウントの設定で始め直す案内を出す", async () => {
    await openApp("/me/logins/return?code=a&state=b", () => ({ linkLogin: { start: async () => "unavailable", resume: async () => INVALID, confirm: async () => INVALID, cancel: async () => {} } }));
    await at("/me?item=logins");
    await settle(() => expect(textOf(one('[data-part="link-note"]'))).toBe("連携の操作が無効になりました。連携をやり直してください"));
  });

  it("英語のブラウザーでは英語の文を出し、日時は利用者の時刻帯で出す", async () => {
    vi.stubGlobal("Intl", { ...Object.fromEntries(Object.getOwnPropertyNames(Intl).map((key) => [key, Intl[key as keyof typeof Intl]])), DateTimeFormat: zoned("America/Los_Angeles") });
    await openApp("/me?item=profile", undefined, ["en-US"]);
    await settle(() => expect(title()).toBe("Settings"));
    expect(document.documentElement.lang).toBe("en");
    expect(nameOf(one(".nd-teams > button"))).toMatch(/^Switch team\. Current: All/);
    expect(all(".nd-settings-tabs a").map((a) => textOf(a).replace(/\d.*/, ""))).toEqual(["Account", "Your machines", "Projects", "Team", "NDF settings", "SaaS admin"]);
    // 2026-01-02T03:04 UTC は、ロサンゼルスでは前の日
    await settle(() => expect(textOf(one('main [data-item="profile"] time'))).toContain("01/01/2026"));
  });
});

/** 時刻帯を渡さずに作ったときの既定だけを timeZone にした Intl.DateTimeFormat */
function zoned(timeZone: string) {
  const Real = Intl.DateTimeFormat;
  return function DateTimeFormat(locale?: string, options?: Intl.DateTimeFormatOptions) {
    return new Real(locale, { timeZone, ...options });
  };
}

describe("設定とメニュー", () => {
  // 見本の利用者は SaaS オーナーなので、6 つ目に「SaaS 管理」が出る（#1752）
  it("設定の区分をタブで行き来し、今の区分に印を付ける（#621）", async () => {
    const tabs = () => all(".nd-settings-tabs a");
    const current = () => one('.nd-settings-tabs [aria-current="page"]').dataset["tab"];
    await openApp(`/t/${TEAM_A}`);
    await settle(() => expect(tabs().map((a) => a.getAttribute("href"))).toEqual(["/me", "/me/machines", "/projects", `/t/${TEAM_A}`, "/me/ndf-settings", "/admin"]));
    expect(current()).toBe("team");
    await press(() => tabs()[1]!);
    await at("/me/machines");
    expect(current()).toBe("machines");
    await press(() => tabs()[0]!);
    await at("/me");
    await settle(() => void one('[data-item="teams"]'));
  });

  it.each([["シークレット", "secrets"], ["通知", "notifications"]])("アカウントのメニューの「%s」は、設定をその項目を開いた形で、1 回で出す（#1541）", async (name, item) => {
    await openApp("/");
    await fromAccount(name);
    await at(`/me?item=${item}`);
    await settle(() => expect(opened(item)).toBe("true"));
  });

  // 「すべてのチーム」なら、設定の「チーム」のタブと同じく席のある最初のチームを開く
  it.each([[null, TEAM_A], [LAB, LAB]])("「チーム」は、ヘッダーで選んだチーム（%s）の設定を、項目を開かずに 2 回で出す（#1558・#2323）", async (pick, team) => {
    await openApp("/");
    if (pick !== null) {
      await press(() => one(".nd-teams > button"));
      await press(() => one(`.nd-teams [data-team="${pick}"]`));
    }
    await fromAccount("チーム");
    await at(`/t/${team}`);
    await settle(() => expect(opened("members")).toBe("false"));
    expect(all('main .nd-settings-head[aria-expanded="true"]')).toEqual([]);
  });

  it("プロジェクトが 2 つ以上なら、アカウントのメニュー → 「プロジェクト」 → プロジェクトの 3 回で、そのプロジェクトの設定を開く（#1558・#2323）", async () => {
    const projects = [1, 2].map((n) => ({ project_id: `prj_01935b4e-7c2a-7d10-8f3e-00000000a20${n}`, team_id: TEAM_A, name: `acme-web-${n}`, shared_document_repository: null }));
    await openWorld("/me/machines", newWorld({ replies: { "teams.list": listOf([{ team_id: TEAM_A, name: "acme", my_role: "owner" }]), "projects.list": listOf(projects) } }));
    await settle(() => expect(title()).toBe("設定"));
    await fromAccount("プロジェクト");
    await at("/projects");
    await press(() => one(`main [data-opens="${projects[1]!.project_id}"]`));
    await at(`/p/${projects[1]!.project_id}/settings`);
  });
});

describe("チームの役割での出し分け", () => {
  const menu = () => one(".nd-teams");
  const teams = () => all("[data-team]", menu()).map(textOf);

  it.each([
    ["owner", [["acme にプロジェクトを作成", `/projects?team=${TEAM_A}&new=1`], ["acme-lab にプロジェクトを作成", `/projects?team=${LAB}&new=1`]]],
    ["member", []],
  ])("role=%s のチームの切り替えは、チームを名前順に出し、オーナーのチームにだけプロジェクトの作成を出す。チームはだれでも作成できる", async (role, projects) => {
    await openApp(`/approvals?role=${role}`);
    await press(() => one(".nd-teams > button"));
    await settle(() => expect(teams()).toEqual(["すべてのチーム", "acme", "acme-lab"]));
    expect(all("a[href]", menu()).map((a) => [textOf(a), a.getAttribute("href")])).toEqual(projects);
    await press(() => button("チームを作成", menu()));
    await settle(() => expect(nameOf(dialog())).toBe("チームを作成"));
  });

  it.each([["empty", 0], ["error", 1]])("scenario=%s のチームの切り替えは「すべてのチーム」だけを出し、読めないときはそう書く", async (scenario, unread) => {
    await openApp(`/approvals?scenario=${scenario}`);
    await press(() => one(".nd-teams > button"));
    await settle(() => expect(textOf(menu()).split("チームを読み込めていません")).toHaveLength(unread + 1));
    expect(teams()).toEqual(["すべてのチーム"]);
  });

  it.each([["owner", 1, []], ["member", 0, ["変更できるのはオーナーだけです。メンバーには、見られる項目だけを表示しています。"]]])("設定の「チーム」のシークレットは、role=%s でも一覧を出し、登録の操作はオーナーにだけ出す", async (role, creates, notes) => {
    await openApp(`/t/${TEAM_A}?item=secrets&role=${role}`);
    const secrets = () => one('main [data-item="secrets"]');
    await settle(() => expect(all("[data-secret]", secrets()).length).toBeGreaterThan(0));
    expect(all("button", secrets()).filter((b) => nameOf(b) === "シークレットを登録")).toHaveLength(creates);
    expect(all('main [data-part="owner-only"]').map(textOf)).toEqual(notes);
  });
});

describe("640 px 以上の幅", () => {
  const mark = () => one('.nd-activity-bar .nd-account > button');

  it("開いている会話の行に、今の場所の印を付ける", async () => {
    widen();
    await openApp("/");
    const first = () => one(".nd-sessions [data-local-session] a");
    await press(first);
    await settle(() => expect(all('.nd-sessions a[aria-current="page"]')).toEqual([first()]));
  });

  it("サイドバーを畳んでいても、承認待ちの一覧を出していても、アカウントのメニューが開く", async () => {
    widen();
    await openApp("/");
    await press(() => named("button", /^承認待ち・問い合わせ/, one(".nd-activity-bar")));
    await settle(() => void one('#side[data-kind="approvals"]'));
    await press(mark);
    link(/^設定/, one(".nd-account"));
    await press(mark);
    act(() => void window.dispatchEvent(new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true })));
    await settle(() => expect(all("#side")).toEqual([]));
    await fromAccount(/^設定/);
    await at("/me");
  });

  it("設定のパネルを開いているとき、「設定」で、開いていた項目のままそのタブへ移る", async () => {
    widen();
    await openApp("/");
    await press(() => one(".nd-sessions [data-local-session] a"));
    const talk = await settle(() => expect(url()).toMatch(/\/sessions\/organizer-1$/)).then(url);
    await fromAccount("シークレット");
    await at("/me?item=secrets");
    await settle(() => void one('[data-layout-tab="chat"]'));
    act(() => {
      for (const type of ["pointerdown", "mousedown", "click"]) one('[data-layout-tab="chat"]').dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    });
    await at(talk);
    await fromAccount(/^設定/);
    await at("/me?item=secrets");
    expect(all('[data-layout-tab="settings"]')).toHaveLength(1);
  });
});
