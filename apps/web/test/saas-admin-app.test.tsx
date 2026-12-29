import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type LocalWorld, newWorld } from "../e2e/support/local-server.ts";
import { CREATED_AT, USER_ID } from "../e2e/support/network.ts";
import { ALICE, BOB, saasReplies, serverOf, type Server } from "../e2e/support/saas-admin-world.ts";
import { all, button, field, link, named, noDialog, on, one, textOf } from "./support/app-dom.ts";
import { url, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, settle } from "./support/whole-app.tsx";

// 設定の「SaaS 管理」（R26。docs/nd-factory/feature-toggles.md の「SaaS 管理ページ」）を、フロントの全体を描いて確かめる。
// 書いた結果を次の読み出しへ返す作り物の API で答える。はみ出しと押せる大きさは e2e の saas-admin.spec.ts が見る

type Environment = "development" | "production";

const FLAG = "Web Push の通知を送る";
const WHO = "ユーザー ID かメールアドレス";
const NOT_FOUND = "見つかりません。ユーザー ID か、確認済みのメールアドレスを入力してください。";

const sent = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);
const main = () => one("main");
const flag = (name: string) => () => one(`main [data-flag="${name}"]`);
const part = (name: string) => () => one(`main [data-part="${name}"]`);
const press = (find: () => HTMLElement) => on(find).click();
const says = (text: string) => settle(() => expect(all('main [role="status"], main [role="alert"]').map(textOf).join()).toContain(text));
const shows = (find: () => HTMLElement, ...texts: string[]) => settle(() => texts.forEach((text) => expect(textOf(find())).toContain(text)));
const toggle = (name: string) => () => named('main [role="switch"]', name) as HTMLInputElement;
const isOn = (name: string, value: boolean) => settle(() => expect(toggle(name)().checked).toBe(value));
const history = () => all('main [data-part="history"] li').map(textOf);

async function open(path: string, server: Server, environment: Environment = "development", locale: "ja" | "en" = "ja"): Promise<LocalWorld> {
  const world = newWorld({ replies: saasReplies(server, environment, locale) });
  // 見本の本人は SaaS オーナーなので、そうでない人では欄を外す
  const saas_admin = server.owners.includes(USER_ID) ? { environment_kind: environment } : undefined;
  await openWorld(path, world, { samples: false, self: { id: USER_ID, locale, saas_admin } });
  return world;
}

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  widen();
  await open("/admin", serverOf([USER_ID]));
  await until(() => void flag("notice.web_push")(), 50_000);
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

describe("フィーチャートグル", () => {
  it("全体の On と Off を確認なしで変え、運用のトグルには取り消せないことを出す", async () => {
    const world = await open("/admin", serverOf([USER_ID, BOB]));
    await shows(part("environment"), "この環境: 開発");
    expect(link("SaaS 管理", one('nav[aria-label="設定の区分"]')).getAttribute("aria-current")).toBe("page");
    await shows(flag("notice.web_push"), FLAG);
    expect(textOf(one('[data-part="ops-warning"]', flag("notice.web_push")()))).toBe("On の間に送った通知は取り消せません。");

    // 値を決めていないトグルは、実際に効く On で出る
    await isOn(`${FLAG}（全体）`, true);
    await press(toggle(`${FLAG}（全体）`));
    await says(`${FLAG}を全体で Off にしました。`);
    noDialog();
    await isOn(`${FLAG}（全体）`, false);
    await press(toggle(`${FLAG}（全体）`));
    await says(`${FLAG}を全体で On にしました。`);
    await isOn(`${FLAG}（全体）`, true);
    expect(sent(world, "saas_flags.update")).toEqual([
      { name: "notice.web_push", level: "global", value: "off", version: null },
      { name: "notice.web_push", level: "global", value: "on", version: 1 },
    ]);
  });

  it("利用者ごとの値を、ID か確認済みのメールアドレスの完全一致で足して外す。当たらなければ「見つかりません」とだけ出す", async () => {
    const world = await open("/admin", serverOf([USER_ID, BOB]));
    const row = flag("notice.web_push");
    const add = async (who: string) => {
      await on(() => field(WHO, row())).fill(who);
      await press(() => button("追加", row()));
    };
    await press(() => button("利用者ごとの設定", row()));
    await shows(row, "ありません。全体の値が効きます。");
    await add("nobody@example.com");
    await says(NOT_FOUND);
    await on(() => field("値", row())).selectOption("off");
    await add("alice@example.com");
    await says("Alice に Off を追加しました。");
    await shows(() => one(`[data-user="${ALICE}"]`, row()), "Alice: Off");
    await shows(row, "利用者ごとの設定 1 件");
    await add(BOB);
    await shows(() => one(`[data-user="${BOB}"]`, row()), "Bob: Off");

    await press(() => button("Alice の設定を削除", row()));
    await says("利用者の設定を削除しました。全体の値が効きます。");
    await settle(() => expect(all(`[data-user="${ALICE}"]`, row())).toEqual([]));
    expect(sent(world, "saas_users.get")).toEqual([{ email: "nobody@example.com" }, { email: "alice@example.com" }, { user_id: BOB }]);
  });

  it("NDF のフラグは、NDF の説明と答えた値をそのまま出し、決めない・On・Off を選べる。定義に無いフラグは値を外すことだけができる", async () => {
    const server = serverOf([USER_ID]);
    const setting = { key: "features.digest", scope: "user", value: "false", path: null, merged: [], unused: [{ scope: "repo", value: "true", path: null, reason: "larger" }] };
    server.flags = [
      { name: "features.digest", kind: "ndf", remove_by: null, global: null, users: [], ndf: { description: "変更の要約を書くか", description_en: null, editable: true, readings: [{ machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000d001", machine_name: "acme-note", setting }] } },
      { name: "features.old", kind: "ndf", remove_by: null, global: { on: true, version: 1 }, users: [], ndf: { description: "", description_en: null, editable: false, readings: [] } },
    ];
    const world = await open("/admin", server);
    await shows(flag("features.digest"), "変更の要約を書くか", "acme-note: 今の値 オフ（決めたスコープ: ユーザー） ・リポジトリの オン は小さい方の値を使うため不使用");
    const value = (name: string) => field(`${name}（全体）`, main()) as HTMLSelectElement;
    const valueIs = (name: string, expected: string) => settle(() => expect(value(name).value).toBe(expected));

    // 決めていないことと Off を見分ける
    await valueIs("features.digest", "unset");
    await on(() => value("features.digest")).selectOption("off");
    await says("変更の要約を書くかを全体で Off にしました。");
    await valueIs("features.digest", "off");
    await on(() => value("features.digest")).selectOption("unset");
    await says("変更の要約を書くかの全体の値を削除しました。");
    await valueIs("features.digest", "unset");
    expect(sent(world, "saas_flags.update")).toEqual([
      { name: "features.digest", level: "global", value: "off", version: null },
      { name: "features.digest", level: "global", value: "unset", version: 1 },
    ]);

    void one('[data-part="ndf-locked"]', flag("features.old")());
    expect([...value("features.old").options].map((option) => [option.value, option.disabled])).toEqual([["unset", false], ["on", true], ["off", true]]);
    await on(() => value("features.old")).selectOption("unset");
    await valueIs("features.old", "unset");
    await settle(() => expect(value("features.old").disabled).toBe(true));
  });
});

describe("SaaS オーナー", () => {
  it("自分に印を付け、最後の 1 人は理由を出して外せない。利用者を足せ、もう SaaS オーナーの人はそう知らせる。自分を外すと区分が消える", async () => {
    const server = serverOf([USER_ID]);
    await open("/admin?item=owners", server);
    const owners = part("owners");
    const add = async (who: string) => {
      await on(() => field(WHO, owners())).fill(who);
      await press(() => button("SaaS オーナーにする", owners()));
    };
    const leave = () => press(() => button("acme を SaaS オーナーから削除", owners()));
    await shows(() => one(`[data-owner="${USER_ID}"]`, owners()), "acme ・あなた");

    await leave();
    await says("SaaS オーナーが 0 人になるため、操作できません。先に別の人を SaaS オーナーにしてください");
    expect(server.owners).toEqual([USER_ID]);

    await add("unknown@example.com");
    await says(NOT_FOUND);
    await add("alice@example.com");
    await says("Alice を SaaS オーナーにしました。");
    await shows(() => one(`[data-owner="${ALICE}"]`, owners()), "Alice");
    await add(ALICE);
    await says("Alice はもう SaaS オーナーです。");

    await leave();
    await settle(() => expect(url()).toBe("/me"));
    expect(all('nav[aria-label="設定の区分"] a').map(textOf)).not.toContain("SaaS 管理");
  });

  it("SaaS オーナーでない人には区分が出ず、URL を直に開いても最初のページへ移り、SaaS 管理の操作を呼ばない", async () => {
    await open("/me", serverOf([BOB]));
    await settle(() => expect(all('nav[aria-label="設定の区分"] a').length).toBeGreaterThan(0));
    expect(all('nav[aria-label="設定の区分"] a').map(textOf)).not.toContain("SaaS 管理");
    for (const path of ["/admin", "/admin?item=usage"]) {
      const world = await open(path, serverOf([BOB]));
      await settle(() => expect(url()).toBe("/"));
      expect(world.calls.filter(({ name }) => name.startsWith("saas_"))).toEqual([]);
    }
  });
});

describe("監査ログ", () => {
  const human = { kind: "human", user_id: USER_ID, display_name: "acme" };
  const record = (n: number, over: Record<string, unknown>) => ({
    record_id: `aud_01935b4e-7c2a-7d10-8f3e-00000000c0${n}`, occurred_at: CREATED_AT, actor: human, operation: "saas_owners.add", changes: [{ kind: "owner", user_id: ALICE, display_name: "Alice", action: "add" }], developer_mode: null, ...over,
  });

  it("本番の種類を出し、新しい順に、何を・前と後の値・誰が（移行・人・ミッションのセッションの AI）を出す", async () => {
    const server = serverOf([USER_ID]);
    const mission = (session_short_id: number | null) => ({ actor: { kind: "mission", user_id: USER_ID, display_name: "acme", session_short_id } });
    const mode = (project: object | null) => ({ operation: "saas_developer_modes.update", changes: [{ kind: "developer_mode", user_id: USER_ID, display_name: "acme", project, before: false, after: true }] });
    server.records.push(
      record(11, mission(12)),
      record(12, mission(null)),
      record(13, { ...mode({ project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000c101", name: "acme-web" }), developer_mode: "connected" }),
      // 読む人に見えないプロジェクトは、API が null で返す
      record(14, mode(null)),
      // 件数にまとめた記録（#3342）
      record(15, { developer_mode: "connected", count: 1_234_567 }),
    );
    await open("/admin", server, "production");
    await shows(part("environment"), "この環境: 本番");
    await press(() => one('[role="switch"]', flag("notice.slack")()));
    await says("Slack の通知を送るを全体で Off にしました。");
    await press(() => button("監査ログ", main()));
    await settle(() => expect(history()).toHaveLength(7));
    expect(url()).toBe("/admin?item=history");
    const rows = history();
    const expected = [
      ["notice.slack: 全体を On → Off", "acme"],
      ["acme を SaaS オーナーにした", "初回の自動設定"],
      ["acme（セッション S12 の AI）"],
      ["acme（セッションの AI）"],
      ["開発者モード: acme-web（acme）を Off → On", "開発者モードの接続中"],
      ["開発者モード: 表示できないプロジェクト（acme）を Off → On"],
      ["同じ操作 1,234,567 件", "開発者モードの接続中"],
    ];
    expected.forEach((texts, n) => texts.forEach((text) => expect(rows[n]).toContain(text)));
    expect(rows.filter((row) => row.includes("開発者モードの接続中"))).toHaveLength(2);
    expect(rows.filter((row) => row.includes("同じ操作"))).toHaveLength(1);
  });

  it("トグル local_browser が Off なら、開発者モードの接続の印を出さない", async () => {
    await open("/admin?item=history", { ...serverOf([USER_ID]), localBrowser: false, records: [record(16, { developer_mode: "connected" })] });
    await settle(() => expect(history()).toHaveLength(1));
    expect(history()[0]).not.toContain("開発者モード");
  });
});

describe("開発者モード", () => {
  it("見られるプロジェクトを今の値とともに並べ、確認なしの 1 回押しで切り替え、読み込み直さずに一覧と監査ログへ出す", async () => {
    const world = await open("/admin?item=developer", serverOf([USER_ID]));
    await shows(part("developer-note"), "AI が承認の回答など、ふだんは自分だけができる操作もできるようになります");
    await settle(() => expect(all("[data-project]", part("developer")()).map(textOf)).toEqual(["acme-web", "acme-api"]));
    await isOn("acme-web の開発者モード", false);
    await isOn("acme-api の開発者モード", true);

    await press(toggle("acme-web の開発者モード"));
    await says("acme-web の開発者モードを On にしました。");
    await isOn("acme-web の開発者モード", true);
    await press(toggle("acme-api の開発者モード"));
    await says("acme-api の開発者モードを Off にしました。");
    await isOn("acme-api の開発者モード", false);
    noDialog();
    expect(sent(world, "saas_developer_modes.update")).toEqual([
      { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000c101", on: true },
      { project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000c102", on: false },
    ]);

    await press(() => button("監査ログ", main()));
    await settle(() => expect(history()).toHaveLength(3));
    expect(history()[0]).toContain("開発者モード: acme-api（acme）を On → Off");
    expect(history()[1]).toContain("開発者モード: acme-web（acme）を Off → On");
  });

  it("フィーチャートグル local_browser が Off の間は、URL を直に開いても項目が出ず、API も呼ばない", async () => {
    const world = await open("/admin?item=developer", { ...serverOf([USER_ID]), localBrowser: false });
    await settle(() => void flag("notice.web_push")());
    await settle(() => expect(sent(world, "feature_flags.get").length).toBeGreaterThan(0));
    expect(all("main .nd-saas-items [data-item]").map(textOf)).toEqual(["フィーチャートグル", "SaaS オーナー", "機能の使われ方", "監査ログ"]);
    expect(world.calls.filter(({ name }) => name.startsWith("saas_developer_modes."))).toEqual([]);
  });

  it("項目・説明・スイッチ・結果の文言を英語で出す", async () => {
    await open("/admin?item=developer", serverOf([USER_ID]), "development", "en");
    await shows(part("developer-note"), "such as answering approvals");
    expect(button("Developer mode", main()).getAttribute("aria-current")).toBe("true");
    await press(toggle("Developer mode for acme-web"));
    await says("Turned developer mode On for acme-web.");
  });
});

describe("機能の使われ方", () => {
  it("使われ方の少ない機能を先に出し、ほかの機能と日ごとの回数・人の数は開いて読む", async () => {
    const server = serverOf([USER_ID]);
    server.usage = {
      // 1 月 13 日は数えていない日
      counted_days: ["2026-01-15", "2026-01-14", "2026-01-12"],
      judged_days: 14,
      low_below: 10,
      features: [
        { kind: "flag", name: "local_browser", status: "low", uses: 2, days: [{ day: "2026-01-14", uses: 2, people: 1 }] },
        { kind: "flag", name: "element_pick", status: "recent", uses: 0, days: [] },
        { kind: "operation", name: "consultations.create", status: "low", uses: 0, days: [] },
        { kind: "operation", name: "local_inputs.create", status: "used", uses: 58, days: [{ day: "2026-01-15", uses: 58, people: 3 }] },
        { kind: "operation", name: "teams.delete", status: "not_judged", uses: 1, days: [{ day: "2026-01-15", uses: 1, people: 1 }] },
      ],
    };
    await open("/admin", server);
    await press(() => button("機能の使われ方", main()));
    const group = (status: string) => () => one(`main [data-usage="${status}"]`);
    await shows(group("low"), "使われ方の少ない機能 2 件", "新しい 14 日の合計が 10 回より少ないもの", "どれかを選んで Issue にしてください");
    expect(url()).toBe("/admin?item=usage");
    expect(all("[data-feature]", group("low")()).map((e) => e.dataset["feature"])).toEqual(["local_browser", "consultations.create"]);

    // 使われなかった日は 0 で、数えていない日は行が無い
    const browser = one('[data-feature="local_browser"]', group("low")());
    expect(textOf(one("summary", browser))).toContain("14 日で 2 回");
    expect(all("tbody tr", browser).map((row) => all("th, td", row).map(textOf))).toEqual([["2026/01/15", "0", "0"], ["2026/01/14", "2", "1"], ["2026/01/12", "0", "0"]]);
    expect(textOf(one("summary", group("recent")()))).toBe("数えた日が 14 日に満たない機能 1 件");
    expect(textOf(one("summary", group("not_judged")()))).toBe("多い少ないを判定しない操作 1 件");
    // 初めは閉じている
    for (const fold of [browser, group("recent")(), group("used")()]) expect((fold.matches("details") ? fold : one("details", fold)).hasAttribute("open")).toBe(false);
    expect(textOf(one('[data-feature="local_inputs.create"]', group("used")()))).toContain("14 日で 58 回");
  });

  it("1 日も数えていなければ、使われていないとは言わず、まだ数えていないと出す", async () => {
    await open("/admin?item=usage", serverOf([USER_ID]));
    await settle(() => expect(textOf(part("usage")())).toBe("まだ数えていません。1 日に 1 回、前の日までの分を数えます。"));
  });
});
