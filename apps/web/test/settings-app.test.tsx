import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { domainsWorld, DOMAIN, DOMAINS_PAGE, LINK_PLACES, serverDomains } from "../e2e/support/allowed-domains-world.ts";
import { listOf, type LocalWorld, urlOf } from "../e2e/support/local-server.ts";
import { changesOf, MACHINE, ndfSettingsWorld, PROJECT, SES } from "../e2e/support/ndf-settings-world.ts";
import { KIT_SHA, LISTED, LISTED_SHA, NOTES, pluginRow, PROJECTS, type Row, type Server, serverOf, TOOLS } from "../e2e/support/plugins-world.ts";
import { all, button, dialog, field, link, noDialog, on, one, textOf } from "./support/app-dom.ts";
import { at, command, keys, press, url, widen } from "./support/panels-dom.ts";
import { until } from "./support/render.tsx";
import { closeApp, openWorld, received, settle } from "./support/whole-app.tsx";

// 設定の「プラグイン」（docs/nd-factory/plugins.md）と、許可されたドメイン（#770）と、ローカル検証環境のカード（docs/nd-factory/local-environment.md の「フロント」）を、フロントの全体を描いて確かめる。
// 断られた理由と入力の読み取りは plugin-add のテスト、はみ出し・押せる大きさ・オフラインと、アプリと外のリンクを新しいタブで開く動きは e2e（plugins・local-envs・allowed-domains の spec）が見る

const sent = (world: LocalWorld, name: string) => world.calls.filter((call) => call.name === name).map((call) => call.item);
const shows = (find: () => HTMLElement, ...texts: string[]) => settle(() => texts.forEach((text) => expect(textOf(find())).toContain(text)));
const click = (find: () => HTMLElement) => press(find, ["click"]);

vi.setConfig({ testTimeout: 30_000 });
// 開いたときだけ読むモジュールの変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  // jsdom に無い
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.scrollTo ??= () => {};
  widen();
  await openWorld("/me?item=plugins", serverOf().world);
  await until(() => void one('main [data-part="plugins"] [data-plugin]'), 50_000);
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

const PAGE = "/me?item=plugins";
const ADD_PAGE = `${PAGE}&add=1`;
async function open(path = PAGE, options: Parameters<typeof serverOf>[0] = {}): Promise<Server> {
  const server = serverOf(options);
  await openWorld(path, server.world, { self: { locale: options?.locale === "en" ? "en" : "ja" } });
  return server;
}
const area = () => one('main [data-part="plugins"]');
const names = (selector = "[data-plugin]") => all(`main [data-part="plugins"] ${selector}`).map((e) => e.dataset["plugin"]);
const row = (name: string) => () => one(`[data-plugin="${name}"]`, area());
const groupsAre = (enabled: string[], disabled: string[]) => settle(() => expect([names('[data-group="on"] [data-plugin]'), names('[data-group="off"] [data-plugin]')]).toEqual([enabled, disabled]));
const tap = (name: string) => on(() => button(name, area())).click();
const toggle = (name: string) => on(() => one('[role="switch"]', row(name)())).click();
const removal = () => one('[data-part="removal"]', area());
async function remove(name: string): Promise<void> {
  await tap(`${name} のほかの操作`);
  await tap("削除する");
}
/** 足し直すと変わる値（ID・版・足した入口）のほか */
const kept = ({ name, repository, path, commit_sha, enabled, project_ids, future_projects }: Row) => ({ name, repository, path, commit_sha, enabled, project_ids, future_projects });

describe("「プラグイン」の一覧", () => {
  it("種類で切り替え、有効と無効と削除を確認なしに行い、「元に戻す」で前と同じに戻る", async () => {
    const server = await open();
    await groupsAre(["release-notes"], ["deploy-tools"]);
    await tap("Skills");
    await settle(() => expect(names()).toEqual(["release-notes"]));
    await tap("コネクタ");
    await shows(() => one('[data-part="nothing"]', area()), "当てはまるものは入っていません");
    await tap("すべて");
    await groupsAre(["release-notes"], ["deploy-tools"]);

    await toggle("release-notes");
    await settle(() => expect(names('[data-group="off"] [data-plugin]')).toContain("release-notes"));
    expect(document.activeElement).toBe(one('[role="switch"]', row("release-notes")()));
    noDialog();
    expect(server.rows[0]!["enabled"]).toBe(false);
    await tap("元に戻す");
    await groupsAre(["release-notes"], ["deploy-tools"]);
    expect(server.rows[0]!["enabled"]).toBe(true);

    await remove("release-notes");
    await settle(() => expect(names()).toEqual(["deploy-tools"]));
    noDialog();
    expect(document.activeElement).toBe(button("元に戻す", area()));
    await tap("元に戻す");
    await shows(removal, "release-notes を元に戻しました");
    const { repository, path, commit_sha } = NOTES;
    expect(sent(server.world, "plugins.create")).toEqual([{ repository, path, commit_sha, idempotency_key: expect.any(String) }]);
    expect(server.rows.map(kept)).toContainEqual(kept(NOTES));
  });

  it.each([
    ["無効で、使うプロジェクトを絞ったもの", [NOTES, TOOLS], "deploy-tools"],
    ["有効で、使うプロジェクトだけを外したもの", [{ ...NOTES, project_ids: [PROJECTS[1]] }], "release-notes"],
  ])("%sも、削除して戻すと、有効・無効と使うプロジェクトが前と同じになる", async (_, rows, name) => {
    const server = await open(PAGE, { rows });
    await remove(name);
    await tap("元に戻す");
    await shows(removal, `${name} を元に戻しました`);
    expect(server.rows.map(kept)).toEqual(rows.map(kept));
  });

  it("足し直した後にそろえられなければ、そう伝え、もう一度「元に戻す」を押すと続きから戻る", async () => {
    const server = await open();
    await remove("deploy-tools");
    server.failUpdate = true;
    await tap("元に戻す");
    await shows(() => one('[role="alert"]', area()), "有効・無効と使う範囲を元に戻せませんでした");
    server.failUpdate = false;
    await tap("元に戻す");
    await shows(removal, "deploy-tools を元に戻しました");
    expect(server.rows.map(kept)).toEqual([NOTES, TOOLS].map(kept));
  });

  it("行に名前・種類・提供元と「AI が追加」、上にシークレットへのリンク、「⋯」に中身、下に初めから入っているものが出る", async () => {
    await open();
    await shows(row("release-notes"), "Skill", "GitHub: acme/skills");
    expect(textOf(row("release-notes")())).not.toContain("AI が追加");
    await shows(row("deploy-tools"), "プラグイン", "GitHub: acme/tools", "AI が追加");
    const guide = one('[data-part="guide"]', area());
    expect(textOf(guide)).toContain("コマンドやスクリプトに渡す値はシークレットに登録します");
    expect(link("シークレットを開く", guide).getAttribute("href")).toBe("/me?item=secrets");
    await on(() => field("追加したものを絞り込む", area())).fill("deploy");
    await settle(() => expect(names()).toEqual(["deploy-tools"]));
    await tap("deploy-tools のほかの操作");
    await tap("中身を見る");
    await shows(() => one('[data-part="contents"]', row("deploy-tools")()), "ship", "PreToolUse", "deploy-api");
    const builtIn = one('[data-part="built-in"]', area());
    const fold = (builtIn.matches("details") ? builtIn : one("details", builtIn)) as HTMLDetailsElement;
    expect(fold.open).toBe(false);
    expect(textOf(fold)).toMatch(/初めから入っているもの（1 件）.*ndf/);
    expect(all("button, input", builtIn)).toEqual([]);
  });

  it("何も入れていなければ、何ができるかの 1 文を出す", async () => {
    await open(PAGE, { rows: [] });
    await shows(() => one('[data-part="nothing"]', area()), "まだ何も追加していません。プラグインや Skill を 1 回追加すれば、どの PC のどのセッションでも使えます。");
  });

  it("PC が取得できなかったものの行に、そのことと理由を出し、後で取得できたら消える", async () => {
    const failed = (n: number, reason: string, over: Row = {}) => pluginRow(n, { name: reason.replace("_", "-"), unplaced_reasons: [reason], ...over });
    const server = await open(PAGE, { rows: [failed(1, "not_fetched"), failed(2, "refused"), failed(3, "not_placed"), failed(4, "refused", { name: "stopped", enabled: false }), pluginRow(5, {})] });
    for (const [name, reason] of [["not-fetched", "GitHub からダウンロードできません"], ["refused", "プラグインの決まりに合わない"], ["not-placed", "セッションに置けません"]] as const) await shows(() => one('[data-part="unplaced"]', row(name)()), "このPCでは取得できませんでした", reason);
    expect(all('[data-part="unplaced"]', area())).toHaveLength(3);
    server.rows = server.rows.map((one) => ({ ...one, unplaced_reasons: [] }));
    await openWorld(PAGE, server.world);
    await settle(() => void row("not-fetched")());
    expect(all('[data-part="unplaced"]', area())).toEqual([]);
  });

  it("置けなかったものを切っていたら、残りの数と全部を見る方法を出す。残りの数が無ければ出さない（#4027）", async () => {
    const server = await open(PAGE, { rows: [pluginRow(1, { unplaced_remaining: 3 }), pluginRow(2, { name: "other" })] });
    await shows(() => one('[data-part="remaining"]', area()), "ほかに 3 件あります。", "ls /opt/nd-session/plugins");
    server.rows = server.rows.map(({ unplaced_remaining: _rest, ...row }) => row);
    await openWorld(PAGE, server.world);
    await settle(() => void row("other")());
    expect(all('[data-part="remaining"]', area())).toEqual([]);
  });

  it("読み込み中と、読めないときの表示を出し、「もう一度読む」で読み直す", async () => {
    const server = serverOf();
    const listing = server.world.replies["plugins.list"];
    let refuse = () => {};
    server.world.replies["plugins.list"] = () => new Promise((_, reject) => (refuse = () => reject(new TypeError("つながらない"))));
    await openWorld(PAGE, server.world);
    await shows(() => one('[role="status"]', area()), "読み込んでいます");
    server.world.replies["plugins.list"] = () => Promise.reject(new TypeError("つながらない"));
    refuse();
    await shows(() => one('[role="alert"]', area()), "動いているセッションでは、前に入れたものが使えます");
    server.world.replies["plugins.list"] = listing;
    await tap("もう一度読む");
    await groupsAre(["release-notes"], ["deploy-tools"]);
    expect(all('[role="alert"]', area())).toEqual([]);
  });
});

const adding = () => one('main [data-part="plugin-add"]');
const tapAdd = (name: string) => on(() => button(name, adding())).click();
const found = (name: string) => () => one(`[data-offer="${name}"]`, adding());
const search = (text: string) => on(() => one('input[type="search"]', adding())).fill(text);

describe("プラグインを追加するページ", () => {
  const ADD_WORDS = {
    ja: { menu: "追加", from: "GitHub のリポジトリから追加", repository: "GitHub のリポジトリ", read: "中身を読む", look: (name: string) => `${name} の中身を見る`, add: (name: string) => `${name} を追加`, already: "追加済み", undo: "元に戻す", unasked: ["AI の許可を通らずに動き", "シークレットも読めます"], claudeOnly: "Codex と Kiro には届きません", missing: "リポジトリが見つからないか、読めません", taken: "同じ名前のものを追加済みです" },
    en: { menu: "Add", from: "Add from a GitHub repository", repository: "GitHub repository", read: "Read contents", look: (name: string) => `View contents of ${name}`, add: (name: string) => `Add ${name}`, already: "Added", undo: "Undo", unasked: ["without the AI asking for permission", "read the secrets"], claudeOnly: "does not reach Codex or Kiro", missing: "The repository was not found", taken: "already added one with this name" },
  } as const;

  it.each(["ja", "en"] as const)("GitHub のリポジトリを指すと、中身と届く範囲を見てから、見せたのと同じ SHA で追加できる（%s）", async (locale) => {
    const words = ADD_WORDS[locale];
    const server = await open(PAGE, { locale, rows: [] });
    await click(() => one('[data-part="add-first"]', area()));
    await at(ADD_PAGE);
    await on(() => button(new RegExp(`^${words.menu} ▾`), adding())).click();
    await on(() => button(new RegExp(words.from), adding())).click();
    const repository = () => field(words.repository, adding());
    await settle(() => expect(document.activeElement).toBe(repository()));
    await on(repository).fill("acme/none");
    await tapAdd(words.read);
    await shows(() => one('[role="alert"]', adding()), words.missing);
    await on(repository).fill("https://github.com/acme/kit");
    await tapAdd(words.read);

    const folder = (path: string) => () => one(`[data-folder="${path}"]`, adding());
    const [skill, plugin] = [folder("skills/weekly-report"), folder("tracker")];
    await tapAdd(words.look("weekly-report"));
    await shows(() => one('[data-part="claude-only"]', skill()), words.claudeOnly);
    expect([all('[role="alert"]', adding()), all('[data-part="unasked"]', skill())]).toEqual([[], []]);
    await tapAdd(words.look("tracker"));
    await shows(() => one('[data-part="unasked"]', plugin()), ...words.unasked);
    await shows(() => one('[data-part="look"]', plugin()), "triage", "PreToolUse", "tracker-api", "mcp.example.com", "TRACKER_TOKEN", KIT_SHA.slice(0, 7), words.claudeOnly);
    expect(sent(server.world, "plugins.create")).toEqual([]);

    // jsdom の click() はフォーカスを移さないので、本物の押し方に合わせて先に移す
    button(words.add("weekly-report"), skill()).focus();
    await tapAdd(words.add("weekly-report"));
    await shows(skill, words.already);
    noDialog();
    await settle(() => expect(document.activeElement).toBe(button(words.undo, skill())));
    expect(sent(server.world, "plugins.create")).toEqual([{ repository: "acme/kit", path: "skills/weekly-report", commit_sha: KIT_SHA, idempotency_key: expect.any(String) }]);
    await on(() => button(words.undo, skill())).click();
    await settle(() => expect(document.activeElement).toBe(button(words.add("weekly-report"), skill())));
    expect(server.rows).toEqual([]);

    // 別の所から同じ名前のものが入っていれば、断られた理由を行に出す
    server.rows = [pluginRow(9, { name: "tracker", repository: "acme/other" })];
    await tapAdd(words.add("tracker"));
    await shows(() => one('[role="alert"]', plugin()), words.taken);
    server.rows = [];
    await tapAdd(words.add("tracker"));
    await shows(plugin, words.already);
    await click(() => one("a[href]", adding()));
    await at(PAGE);
    await groupsAre(["tracker"], []);
  });

  it("入っているものがあれば、いちばん下から開け、ほかの項目へ持ち越さない", async () => {
    await open();
    const more = () => one('[data-part="add-more"]', area());
    await settle(() => expect(area().lastElementChild!.contains(more())).toBe(true));
    expect(all('[data-part="add-first"]', area())).toEqual([]);
    await click(more);
    await at(ADD_PAGE);
    await settle(() => void adding());
    // 追加のページの間は表示の切り替えを出さない
    expect(all('main [data-part="views"]')).toEqual([]);
    await click(() => one('[data-item="notifications"] .nd-settings-head'));
    await at("/me?item=notifications");
    await openWorld(ADD_PAGE, serverOf().world);
    await click(() => link(/プラグインとシークレット$/, adding()));
    await at(PAGE);
  });

  it.each([
    ["ja", { look: "code-check の中身を見る", notSafe: "安全の保証ではありません", already: "✓ 追加済み", add: "slides を追加", missing: ["「zzz」は見つかりません", "「追加」から、GitHub のリポジトリを指定して追加できます"] }],
    ["en", { look: "View contents of code-check", notSafe: "does not guarantee that it is safe", already: "✓ Added", add: "Add slides", missing: ['"zzz" was not found', "point to a GitHub repository"] }],
  ] as const)("公式の一覧が安全の保証でないことと、追加済みの印と、見つからないときの案内が出る（%s）", async (locale, words) => {
    await open(ADD_PAGE, { locale, rows: [pluginRow(3, { name: "slides", repository: "acme/listed", path: "slides", commit_sha: LISTED_SHA })] });
    await settle(() => void one('[data-part="counts"]', found("code-check")()));
    expect(textOf(adding())).not.toMatch(/安全|審査|verified|safe/i);
    await tapAdd(words.look);
    await shows(() => one('[data-part="look"]', found("code-check")()), words.notSafe);
    await search("slide");
    await shows(found("slides"), words.already);
    expect(all("button", found("slides")()).map(textOf)).not.toContain(words.add);
    await search("zzz");
    await shows(() => one('[data-part="nothing"]', adding()), ...words.missing);
  });

  it("まとまりごとに 2 件ずつ出し、「すべて表示」で残りも出す。「Skills」では、Skill だけを持つものになる", async () => {
    await open(ADD_PAGE);
    const offers = (group: string) => all(`[data-group="${group}"] [data-offer]`, adding()).map((e) => e.dataset["offer"]);
    const offersAre = (official: string[], own: string[]) => settle(() => expect([offers("official"), offers("own")]).toEqual([official, own]));
    const [few, own] = [["code-check", "chat-bridge"], ["release-notes", "deploy-tools"]];
    await offersAre(few, own);
    // 2 件のまとまりには出さない
    expect(all("button", adding()).filter((e) => textOf(e).endsWith("すべて表示")).length).toBe(1);
    // トグルが Off の間は、コネクタを並べない
    await tapAdd("コネクタ");
    await offersAre([], []);
    await tapAdd("Skills");
    await offersAre(["slides", "outline"], ["release-notes"]);
    await tapAdd("すべて");
    await offersAre(few, own);
    await tapAdd("Anthropic の公式の一覧をすべて表示");
    await offersAre(LISTED.map(({ entry }) => entry.name), own);
    await tapAdd("Skills");
    await search("deck");
    await offersAre(["slides"], []);
  });

  it("行に提供元・種類・用途・中身の数が出て、追加できないものには「追加」の代わりに理由が出る", async () => {
    await open(ADD_PAGE);
    await shows(found("code-check"), "Anthropic の公式の一覧", "プラグイン", "Review a diff", "中身: Skill 2 ・ フック 1");
    button("code-check を追加", found("code-check")());
    await shows(() => one('[data-reason="plugin_needs_writable_folder"]', found("chat-bridge")()), "追加できません");
    button("chat-bridge の中身を見る", found("chat-bridge")());
    expect(all("button", found("chat-bridge")()).map((e) => e.getAttribute("aria-label") ?? textOf(e)).filter((name) => name.endsWith("を追加"))).toEqual([]);
    expect(textOf(found("release-notes")())).toContain("GitHub: acme/skills");
  });

  it.each(["openai", "aws"])("「%s」を検索すると、シークレットの表示への道が出る", async (word) => {
    await open(ADD_PAGE);
    await search(word);
    await click(() => link("シークレットを開く", one('[data-part="secret"]', adding())));
    await at("/me?item=secrets");
    await settle(() => void secretsArea());
  });
});

const secretsArea = () => one('main [data-item="secrets"] [data-part="secrets"]');
const viewIs = (item: "plugins" | "secrets") =>
  settle(() => {
    expect(url()).toBe(`/me?item=${item}`);
    expect(all('main [data-part="views"] button').map((e) => [textOf(e), e.getAttribute("aria-pressed")])).toEqual([["プラグイン", String(item === "plugins")], ["シークレット", String(item === "secrets")]]);
    expect([all('main [data-part="plugins"]').length, all('main [data-item="secrets"] [data-part="secrets"]').length]).toEqual(item === "plugins" ? [1, 0] : [0, 1]);
  });
const openAccount = () => click(() => one('.nd-account > button[data-nav="account"]'));
const itemTitles = () => all("main [data-item] .nd-settings-name strong").map(textOf);
const settingsFound = () => all('[data-part="settings-found"] a[href]').map(textOf);
const findSetting = (text: string) => on(() => field("設定を探す")).fill(text);

describe("「プラグインとシークレット」への入口", () => {
  it("会話からは、メニュー・項目・スイッチの 3 回で無効にできる", async () => {
    const server = await open(urlOf());
    await openAccount();
    await click(() => one('.nd-account [data-account="plugins"]'));
    await toggle("release-notes");
    await groupsAre([], ["release-notes", "deploy-tools"]);
    expect(server.rows[0]!["enabled"]).toBe(false);
  });

  it("会話からは、メニュー・項目・切り替えの 3 回で、シークレットの一覧を開ける。トグルが Off なら 2 回", async () => {
    await open(urlOf());
    await openAccount();
    await click(() => one('.nd-account [data-account="plugins"]'));
    await click(() => button("シークレット", one('main [data-part="views"]')));
    await viewIs("secrets");
    await closeApp();
    await open(urlOf(), { on: false });
    await openAccount();
    await click(() => one('.nd-account [data-account="secrets"]'));
    await settle(() => void secretsArea());
  });

  it("会話からは、メニュー・項目・追加のページ・「追加」の 4 回で、検索したものを入れられ、「元に戻す」で戻せる", async () => {
    const server = await open(urlOf());
    await openAccount();
    await click(() => one('.nd-account [data-account="plugins"]'));
    await click(() => link("その他のプラグインを検索して追加 →", area()));
    await search("slide");
    await tapAdd("slides を追加");
    await shows(found("slides"), "✓ 追加済み");
    expect(sent(server.world, "plugins.create")).toEqual([{ repository: "acme/listed", path: "slides", commit_sha: LISTED_SHA, idempotency_key: expect.any(String) }]);
    await on(() => button("元に戻す", found("slides")())).click();
    await settle(() => void button("slides を追加", found("slides")()));
  });

  it("メニューと設定の項目は 1 つで、1 回押すごとに表示が替わり、行を押すと閉じて、もう一度押すとプラグインの表示で開く", async () => {
    await open(urlOf());
    await openAccount();
    const menu = () => one(".nd-account > .nd-menu-panel");
    expect(all(".nd-menu-sub", menu()).map(textOf)).toEqual(["プラグインとシークレット", "通知"]);
    await click(() => link("プラグインとシークレット", menu()));
    await viewIs("plugins");
    expect(itemTitles().filter((title) => /プラグイン|シークレット/.test(title))).toEqual(["プラグインとシークレット"]);
    await settle(() => expect(textOf(one('main [data-item="secrets"] .nd-settings-name small'))).toMatch(/^プラグイン 1 件が有効 ・ シークレット \d+ 件登録済み$/));
    for (const [name, item] of [["シークレット", "secrets"], ["プラグイン", "plugins"]] as const) {
      await on(() => button(name, one('main [data-part="views"]'))).click();
      await viewIs(item);
      expect(textOf(one("main"))).not.toContain("アカウントグループ");
      // どちらの表示でも、メニューの同じ行を今いる所にする
      await openAccount();
      expect(all('[aria-current="page"]', menu()).map(textOf)).toEqual(["プラグインとシークレット"]);
      await openAccount();
    }
    const head = () => one('main [data-item="secrets"] .nd-settings-head');
    await click(head);
    await at("/me");
    expect(all('main [data-part="views"]')).toEqual([]);
    await click(head);
    await viewIs("plugins");
  });

  it("シークレットの URL は直に開き、プラグインの案内のリンクからも 1 回で移る", async () => {
    await open("/me?item=secrets");
    await viewIs("secrets");
    await open();
    await viewIs("plugins");
    await click(() => link("シークレットを開く", one('[data-part="guide"]', area())));
    await viewIs("secrets");
  });

  it.each([
    ["ja", "シークレットを開く", ["AI のツールと手順", "コマンドやスクリプトに渡す値"], "プラグインを開く"],
    ["en", "Open secrets", ["tools and steps for the AI", "values for commands and scripts"], "Open plugins"],
  ] as const)("アカウントとプロジェクトの「プラグイン」と「シークレット」の両方に違いの 1 文が出て、互いに 1 回で移る（%s）", async (locale, toSecrets, words, toPlugins) => {
    for (const path of ["/me", `/p/${PROJECTS[0]}/settings`]) {
      await open(`${path}?item=plugins`, { locale });
      const guide = () => one('main [data-part="guide"]');
      await shows(guide, ...words);
      await click(() => link(toSecrets, guide()));
      await at(`${path}?item=secrets`);
      await settle(() => void link(toPlugins, guide()));
      await shows(guide, ...words);
      await click(() => link(toPlugins, guide()));
      await at(`${path}?item=plugins`);
      await closeApp();
    }
  });

  it.each([["On", true], ["Off", false]])("シークレットへ、検索・コマンドと設定の探す欄から、同じ手数で着く（トグルが %s）", async (_, enabled) => {
    await open(urlOf(), { on: enabled });
    await settle(() => void one('.nd-account > button[data-nav="account"]'));
    await keys("k");
    await command("シークレット");
    await at("/me?item=secrets");
    await settle(() => void secretsArea());
    await findSetting("シークレット");
    await click(() => one('[data-part="settings-found"] a[href]'));
    await at("/me?item=secrets");
    await settle(() => void secretsArea());
  });

  it("プラグインも検索・コマンドから開け、設定の探す欄では「プラグインとシークレット」で 2 つの表示が見つかる", async () => {
    await open(urlOf());
    await settle(() => void one('.nd-account > button[data-nav="account"]'));
    await keys("k");
    await command("プラグイン");
    await viewIs("plugins");
    for (const path of ["/me", "/me/machines"]) {
      await open(path);
      await findSetting("プラグインとシークレット");
      await settle(() => expect(settingsFound()).toEqual([expect.stringMatching(/^プラグイン/), expect.stringMatching(/^シークレット/)]));
    }
  });

  it("プロジェクトの設定では「プラグイン」を「シークレット」の隣に並べ、チームの設定の並びは変えず、アカウントグループは出ない", async () => {
    for (const [path, titles] of [
      ["/t/team_01935b4e-7c2a-7d10-8f3e-00000000a001", ["チームの名前", "メンバーと招待", "GitHub App 連携", "プロジェクト", "シークレット", "監査ログ", "チームを消す"]],
      [`/p/${PROJECTS[0]}/settings`, ["リポジトリ", "プラグイン", "シークレット", "クラウドの連携", "共有文書の置き場", "セッションのイメージ", "名前", "所属チーム", "危険な操作"]],
    ] as const) {
      await open(path);
      await settle(() => expect(itemTitles()).toEqual([...titles]));
      expect(textOf(one("main"))).not.toContain("アカウントグループ");
    }
  });

  it("トグルが Off の人には、項目の行・探す欄・メニュー・検索・コマンドのどれにも出ず、直に開いても中身が出ず、一覧も読まない", async () => {
    const { world } = await open(PAGE, { on: false });
    await settle(() => expect(itemTitles().filter((title) => /プラグイン|シークレット/.test(title))).toEqual(["シークレット"]));
    await settle(() => expect(sent(world, "feature_flags.get").length).toBeGreaterThan(0));
    expect(all('main [data-part="plugins"], main [data-part="secrets"]')).toEqual([]);
    await click(() => one('main [data-item="secrets"] .nd-settings-head'));
    await at("/me?item=secrets");
    await settle(() => void button("シークレットを登録", secretsArea()));
    expect(all('main [data-part="views"]')).toEqual([]);
    await openAccount();
    expect(all(".nd-account .nd-menu-sub").map(textOf)).toEqual(["シークレット", "通知"]);
    await openAccount();
    await findSetting("プラグイン");
    await settle(() => void one('[data-part="settings-found"]'));
    expect(settingsFound()).toEqual([]);
    await keys("k");
    await on(() => one('[role="combobox"]', dialog())).fill("プラグイン");
    await settle(() => expect(all('[role="option"]', dialog()).map(textOf).filter((text) => text.includes("プラグイン"))).toEqual([]));
    expect(sent(world, "plugins.list")).toEqual([]);
  });
});

describe("ローカル検証環境（#2905）", () => {
  const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
  const PLACES = { プロジェクト: `/p/${PROJECT}/settings?item=local-env`, 所有PC: `/me/machines?machine=${MACHINE}&item=local-env` };
  const TALK = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;
  const target = { machine_id: MACHINE, project_id: PROJECT };
  const envRow = (over: Row = {}): Row => ({
    ...target,
    name: "shop",
    state: "running",
    reason: null,
    memory_mb: { total: 540, db: 60 },
    storage_mb: { data: 1229, rebuildable: 4505 },
    urls: { local: "http://shop.localhost:18081", tailnet: null },
    code_at: "2026-01-02T03:10:00.000Z",
    requested: null,
    reported_at: "2026-01-02T03:20:00.000Z",
    ...over,
  });
  const stopped = (reason: string, over: Row = {}) => envRow({ state: "stopped", reason, ...over });
  // フロントは頼みを送るだけなので、nd ランタイムが済ませた結果は、一覧の行を差し替えて表す
  const become = (world: LocalWorld, envs: Row[]) => void (world.replies["local_envs.list"] = listOf(envs));

  async function openEnv(path: string, { envs = [envRow()], enabled = true, machine = {}, container = {} }: { envs?: Row[]; enabled?: boolean; machine?: Row; container?: Row } = {}): Promise<LocalWorld> {
    const world = ndfSettingsWorld();
    Object.assign(world.machine, machine);
    Object.assign(world.session!, { session_id: "claude-1" });
    const [first] = (world.replies["session_containers.list"] as { items: Row[] }).items;
    Object.assign(world.replies, {
      "session_containers.list": listOf([{ ...first, ...container }]),
      "feature_flags.get": { ok: true, item: { flags: [{ name: "local_environment", on: enabled }] } },
      "projects.get": { ok: true, item: { project_id: PROJECT, team_id: TEAM, name: "acme-web", version: 1, transfer: null, running_sessions: 1, shared_document_repository: null, cloud_federation: null } },
      "secrets.list": listOf([]),
      "ndf_setting_changes.get": changesOf(),
      "session_queues.list": listOf([]),
      "issue_candidates.list": listOf([]),
      "local_envs.list": listOf(envs),
    });
    for (const kind of ["start", "stop", "remove"]) {
      // 頼みを受けると、済むまで requested が付く
      world.replies[`local_envs.${kind}`] = () => {
        become(world, envs.map((env) => ({ ...env, requested: kind })));
        return { ok: true, item: { ...target, requested: kind } };
      };
    }
    await openWorld(path, world, { samples: false });
    return world;
  }
  const card = () => one(`[data-env="${PROJECT}"]`);
  const part = (name: string) => () => one(`[data-part="${name}"]`, card());
  const partIs = (name: string, text: string) => settle(() => expect(textOf(part(name)())).toBe(text));
  const tapEnv = (name: string) => on(() => button(name, card())).click();
  const enabledButtons = () => (all("button", card()) as HTMLButtonElement[]).filter((e) => !e.disabled).map(textOf);

  it.each(Object.entries(PLACES))("%sのページで、確認なしに止める・動かすを押せ、そばにメモリが出る", async (_, path) => {
    const world = await openEnv(path);
    await partIs("env-state", "動作中");
    await partIs("env-memory", "メモリ 540 MB を使っています（うち DB 60 MB）");
    await tapEnv("止める");
    await partIs("env-state", "止めています");
    noDialog();
    become(world, [stopped("user")]);
    await received(() => expect(textOf(part("env-reason")())).toBe("止めました。データは残っています。"));
    await partIs("env-memory", "メモリは使っていません（動かすと約 540 MB）");
    expect(enabledButtons()).not.toContain("アプリを開く");
    await tapEnv("動かす");
    await partIs("env-state", "準備中");
    noDialog();
    for (const kind of ["stop", "start"]) expect(sent(world, `local_envs.${kind}`)).toEqual([expect.objectContaining(target)]);
  });

  it("所有PC のページは検証環境をプロジェクトごとに並べ、止まった理由ごとに違う文を出す", async () => {
    const reasons = {
      user: "止めました。データは残っています。",
      last_session: "最後のセッションが止まったので、止めました。データは残っています。",
      idle: "1 時間使わなかったので、止めました。データは残っています。",
      machine: "PC を休ませたか、PC が再起動したので、止まりました。データは残っています。",
      storage: "ストレージの空きが少ないので、止めました。データは残っています。",
    };
    const others = Object.keys(reasons).map((reason, n) => stopped(reason, { project_id: `prj_01935b4e-7c2a-7d10-8f3e-00000000a03${n}`, name: reason.replace("_", "-") }));
    await openEnv(PLACES.所有PC, { envs: [envRow(), ...others] });
    await settle(() => expect(all('[data-part="env-reason"]').map(textOf)).toEqual(Object.values(reasons)));
    expect(all('[data-part="env-title"]').map(textOf)).toEqual(["acme-web", "user", "last-session", "idle", "machine", "storage"]);
  });

  const lines = () => [...card().children].flatMap((e) => (e instanceof HTMLParagraphElement ? [textOf(e)] : []));

  it("初めの準備に失敗した検証環境は、やり直せることと、まだ量の分からないことを出す", async () => {
    await openEnv(PLACES.プロジェクト, { envs: [envRow({ state: "failed", memory_mb: null, storage_mb: null, code_at: null })] });
    await partIs("env-state", "起動できません");
    expect(lines()).toEqual(["acme-pc", "起動できません", "アプリが起動しませんでした。会話で「検証環境を直して」と頼めます。", "動かしたときのメモリは、まだ測っていません"]);
    expect(enabledButtons()).toEqual(["もう一度動かす", "消す"]);
    await tapEnv("消す");
    await shows(dialog, "検証用のデータを消します");
  });

  it.each([
    ["memory_limit", { now: 4608, limit: 2048, unit: "MB", reduce: "shrink" }, "memory_mb", ["4,608 MB", "2,048 MB"], "内容を減らして"],
    ["images_too_large", { now: 12.3, limit: 10, unit: "GB", reduce: "shrink" }, "イメージ", ["12.3 GB", "10 GB"], "内容を減らして"],
    ["code_too_large", { now: 2049, limit: 2048, unit: "MB", reduce: "shrink" }, "コード", ["2,049 MB", "2,048 MB"], "内容を減らして"],
    ["storage_short", { now: 983, limit: 980, unit: "GB", reduce: "remove" }, "ストレージ", ["983 GB", "980 GB"], "使わないものを削除"],
  ])("待っても通らない上限（%s）で始められなければ、理由と今の値・上限・減らし方を出す", async (code, capacity, reason, amounts, reduce) => {
    await openEnv(PLACES.プロジェクト, { envs: [envRow({ state: "failed", refused: { code, capacity } })] });
    await settle(() => expect(textOf(part("env-reason")())).toContain(reason));
    for (const text of [...amounts, reduce]) expect(textOf(part("refusal-capacity")())).toContain(text);
  });

  it("上限が空くのを待つ間は待てばよいことを出す。人が押したものはもう一度押せ、AI が頼んだものは止めてやめられる", async () => {
    const world = await openEnv(PLACES.プロジェクト, { envs: [stopped("user", { waiting: { code: "storage_reserving", resumes: false } })] });
    await settle(() => expect(textOf(part("env-waiting")())).toMatch(/確保している.*もう一度「動かす」/));
    expect(enabledButtons()).toContain("動かす");
    await tapEnv("動かす");
    await partIs("env-state", "準備中");
    become(world, [envRow({ state: "preparing", waiting: { code: "too_many", resumes: true } })]);
    await received(() => expect(textOf(part("env-waiting")())).toMatch(/2 つまで.*自動で始めます/));
    expect(enabledButtons()).toContain("止める");
  });

  it("PC が一覧に無ければ、検証環境の名前と、分からない PC として出し、どのボタンも押せない", async () => {
    await openEnv(PLACES.プロジェクト, { envs: [envRow({ machine_id: "mch_01935b4e-7c2a-7d10-8f3e-00000000e2ff" })] });
    await partIs("env-title", "shop");
    expect(lines()).toEqual([
      "shop",
      "動作中",
      "動かす PC: 所有PC",
      "コードを反映した時刻: 2026/01/02 03:10 UTC",
      "所有PC がオンラインになると操作できます。最後に状態が届いた時刻: 2026/01/02 03:20 UTC",
      "PC の接続を確認する",
      "メモリ 540 MB を使っています（うち DB 60 MB）",
      "1 時間使わないか、最後のセッションが止まると、止まります。データは残ります。",
    ]);
    expect(enabledButtons()).toEqual([]);
  });

  it("頼みを断られたら、理由を出し、状態を変えない", async () => {
    const world = await openEnv(PLACES.プロジェクト);
    world.replies["local_envs.stop"] = { ok: false, status: 409, reason: "machine_offline" };
    await tapEnv("止める");
    await settle(() => expect(textOf(one('[role="alert"]', card()))).toContain("PC に接続できません"));
    await partIs("env-state", "動作中");
    expect(one('[data-part="refusal-next"]', card()).getAttribute("data-next")).toBe("connect");
    expect(sent(world, "local_envs.stop")).toHaveLength(1);
    await tapEnv("同じ内容でもう一度");
    await settle(() => expect(sent(world, "local_envs.stop")).toHaveLength(2));
  });

  it("消すときだけ確認を出し、やめると何も送らない", async () => {
    const world = await openEnv(PLACES.所有PC);
    await tapEnv("消す");
    await shows(dialog, "検証用のデータ（1.2 GB）を消します。データは元に戻せません");
    await on(() => button("キャンセル", dialog())).click();
    await settle(noDialog);
    expect(sent(world, "local_envs.remove")).toEqual([]);
    await tapEnv("消す");
    await on(() => button("消す", dialog())).click();
    await partIs("env-state", "消しています");
    for (const name of ["アプリを開く", "動かす", "止める", "消す"]) expect(enabledButtons()).not.toContain(name);
    expect(sent(world, "local_envs.remove")).toHaveLength(1);
    become(world, []);
    await received(() => expect(textOf(one('main [data-part="local-envs"]'))).toBe("このPC に検証環境はありません。"));
  });

  it("所有PC がオフラインなら、どのボタンも押せず、理由を出す", async () => {
    await openEnv(PLACES.所有PC, { machine: { state: "offline" } });
    await shows(part("env-offline"), "がオンラインになると操作できます");
    expect(enabledButtons()).toEqual([]);
    expect(part("reason-next")().getAttribute("data-next")).toBe("connect");
  });

  it("頼みを受け取れない版の PC に断られたら、理由と更新へ進む一手を出す", async () => {
    const world = await openEnv(PLACES.プロジェクト);
    world.replies["local_envs.stop"] = { ok: false, status: 409, reason: "runtime_outdated" };
    await tapEnv("止める");
    await settle(() => expect(textOf(one('[role="alert"]', card()))).toContain("nd ランタイムが古い"));
    expect(one('[data-part="refusal-next"]', card()).getAttribute("data-next")).toBe("update");
  });

  it("「アプリを開く」を断られたら、理由と次の一手を出し、もう一度押せる", async () => {
    vi.spyOn(window, "open").mockReturnValue({ close: () => undefined } as unknown as Window);
    const world = await openEnv(PLACES.プロジェクト);
    world.replies["local_envs.open"] = { ok: false, status: 409, reason: "machine_offline" };
    await tapEnv("アプリを開く");
    await tapEnv("このPC で動いている");
    await settle(() => expect(textOf(one('[role="alert"]', card()))).toContain("PC に接続できません"));
    expect(part("reason-next")().getAttribute("data-next")).toBe("connect");
    expect(enabledButtons()).toContain("アプリを開く");
    expect(sent(world, "local_envs.open")).toHaveLength(1);
  });

  it("スマートフォンの幅では、同じ PC かを聞かず、所有PC で開くことを伝える", async () => {
    widen(390);
    const world = await openEnv(PLACES.プロジェクト);
    await tapEnv("アプリを開く");
    await settle(() => void part("env-away")());
    expect(all('[data-part="env-where"]', card())).toEqual([]);
    expect(sent(world, "local_envs.open")).toEqual([]);
  });

  const breakdownLinks = () => all('[data-part="env-breakdown"] a', card());

  it.each([
    [3200, "PC のストレージの空きが足りないので、始められませんでした。あと約 3.1 GB 必要です。"],
    [0, "PC のストレージの空きが少ないので、始められませんでした。空きが増えると、また始められます。"],
  ])("空きが %i MB 足りずに始められなければ、そのことと、その所有PC のストレージの内訳へ進む道を出す", async (storage_shortage_mb, text) => {
    await openEnv(PLACES.プロジェクト, { envs: [envRow({ state: "failed", storage_shortage_mb })] });
    await partIs("env-reason", text);
    await on(() => breakdownLinks()[0]!).click();
    await settle(() => expect(textOf(one('[data-part="machine-storage"]'))).toContain("ストレージ"));
    expect(one('[data-part="local-machines"]').getAttribute("data-machine")).toBe(MACHINE);
  });

  it("空きが足りずに始められなければ、足りない量と一緒に、今の値・上限・減らし方も出す", async () => {
    await openEnv(PLACES.プロジェクト, { envs: [envRow({ state: "failed", storage_shortage_mb: 3200, refused: { code: "storage_short", capacity: { now: 983, limit: 980, unit: "GB", reduce: "remove" } } })] });
    await partIs("env-reason", "PC のストレージの空きが足りないので、始められませんでした。あと約 3.1 GB 必要です。");
    for (const text of ["983 GB", "980 GB", "使わないものを削除"]) expect(textOf(part("refusal-capacity")())).toContain(text);
    expect(breakdownLinks()).toHaveLength(1);
  });

  it("ほかの理由で始められなければ、足りない量も内訳へ進む道も出さない", async () => {
    await openEnv(PLACES.プロジェクト, { envs: [envRow({ state: "failed" })] });
    await partIs("env-reason", "アプリが起動しませんでした。会話で「検証環境を直して」と頼めます。");
    expect(breakdownLinks()).toEqual([]);
  });

  const STORAGE_PAGE = `/me/machines?machine=${MACHINE}&item=environment`;
  const candidates = () => all('[data-part="env-candidates"] li');

  it("片付けの候補には、止まっている検証環境のデータだけを、大きさ・最後に使った日・「消す」と並べ、確認の後に消す", async () => {
    const other = (n: number, over: Row) => envRow({ project_id: `prj_01935b4e-7c2a-7d10-8f3e-00000000a04${n}`, name: `other-${n}`, ...over });
    const idle = stopped("idle", { last_used_at: "2026-01-01T09:00:00.000Z" });
    const unknown = other(5, { state: "stopped", reason: "user", storage_mb: null });
    const hidden = [other(0, {}), other(1, { state: "preparing" }), other(2, { state: "failed" }), other(3, { state: "stopped", reason: "user", requested: "start" }), other(4, { state: "stopped", reason: "user", storage_mb: { data: 0, rebuildable: 10 } })];
    const world = await openEnv(STORAGE_PAGE, { envs: [idle, unknown, ...hidden] });
    await settle(() => expect(candidates().map(textOf)).toEqual(["acme-webデータ 1.2 GB最後に使った日: 2026/01/01消す", "other-5ストレージはまだ測っていません最後に使った日は分かりません消す"]));
    await on(() => button("消す", candidates()[0])).click();
    await shows(dialog, "検証用のデータ（1.2 GB）を消します。データは元に戻せません");
    expect(sent(world, "local_envs.remove")).toEqual([]);
    world.replies["local_envs.remove"] = () => {
      become(world, [{ ...idle, requested: "remove" }]);
      return { ok: true, item: { ...target, requested: "remove" } };
    };
    await on(() => button("消す", dialog())).click();
    await settle(() => expect(textOf(candidates()[0]!)).toContain("消しています"));
    expect(sent(world, "local_envs.remove")).toEqual([expect.objectContaining(target)]);
    become(world, []);
    await received(() => expect(candidates()).toEqual([]));
  });

  it("所有PC がオフラインなら、片付けの候補の「消す」を押せず、理由を出す", async () => {
    await openEnv(STORAGE_PAGE, { envs: [stopped("user")], machine: { state: "offline" } });
    await settle(() => expect(textOf(one('[data-part="env-candidates"]'))).toContain("PC に接続できません"));
    expect((button("消す", candidates()[0]) as HTMLButtonElement).disabled).toBe(true);
  });

  it("トグルが Off なら、片付けの候補を出さず、検証環境を読まない", async () => {
    const world = await openEnv(STORAGE_PAGE, { envs: [stopped("user")], enabled: false });
    await settle(() => void one('[data-part="machine-storage"]'));
    expect(candidates()).toEqual([]);
    expect(sent(world, "local_envs.list")).toEqual([]);
  });

  const stopResult = () => all('[data-part="control-local-env"]').map(textOf);
  const resumable = () => settle(() => void one('[data-control="resume"]'));

  it("セッションを止めた結果には、検証環境も止めたときだけ、その 1 行を出す", async () => {
    await openEnv(TALK, { container: { state: "stopped", stopped_local_env: "shop" } });
    await settle(() => expect(stopResult()).toEqual(["セッションを止めました。検証環境も止めました。"]));
    await openEnv(TALK, { container: { state: "stopped" } });
    await resumable();
    expect(stopResult()).toEqual([]);
  });

  it("会話の進捗のパネルから止められる", async () => {
    const world = await openEnv(`${TALK}?panel=queue`);
    const pane = () => one('[data-card="local-env"]');
    await shows(() => one("summary", pane()), "動作中");
    await click(() => one("summary", pane()));
    await tapEnv("止める");
    await partIs("env-state", "止めています");
    expect(sent(world, "local_envs.stop")).toHaveLength(1);
  });

  it("トグルが Off の間は、どのページにも出さず、読みもしない", async () => {
    for (const path of Object.values(PLACES)) {
      const world = await openEnv(path, { enabled: false });
      await settle(() => void one("main [data-item]"));
      expect(all('[data-item="local-env"]')).toEqual([]);
      expect(sent(world, "local_envs.list")).toEqual([]);
    }
    const world = await openEnv(TALK, { enabled: false, container: { state: "stopped", stopped_local_env: "shop" } });
    await resumable();
    expect([stopResult(), all('[data-card="local-env"]')]).toEqual([[], []]);
    expect(sent(world, "local_envs.list")).toEqual([]);
  });
});

// 確認のダイアログのチェックと登録の失敗は external-link のテストが見る
describe("許可されたドメイン（#770）", () => {
  const section = () => one('main [data-part="allowed-domains"]');
  const row = (domain: string) => () => one(`[data-domain="${domain}"]`, section());
  const outside = `https://${DOMAIN}/outer`;
  /** 確認を出さずに、開いた側を渡さない新しいタブで開いたこと */
  const opensAt = async (path: string, name: string, world: LocalWorld) => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    await openWorld(path, world, { samples: false });
    await settle(() => expect(sent(world, "allowed_domains.list")).not.toEqual([]));
    await click(() => button(name, one("main")));
    await settle(() => expect(open.mock.calls).toEqual([[outside, "_blank", "noopener,noreferrer"]]));
    noDialog();
  };

  it.each([{ name: "会話", url: urlOf(), link: "外のサイト" }, ...LINK_PLACES])("$name のリンクは、許可されたドメインなら確認を出さずに別タブで開く", async ({ url: path, link: name }) => {
    // NDF の認証は、開く前にコードを写す
    Object.defineProperty(window.navigator, "clipboard", { value: { writeText: async () => {} }, configurable: true });
    const world = domainsWorld();
    world.calls.push({ name: "allowed_domains.create", item: { domain: DOMAIN } });
    await opensAt(path, name, world).finally(() => Reflect.deleteProperty(window.navigator, "clipboard"));
  });

  it("設定で一覧を見て、追加と削除ができる。ドメインでない値は送らない。追加すると会話のリンクは確かめずに開き、削除するとまた確かめる", async () => {
    const world = domainsWorld();
    await openWorld(DOMAINS_PAGE, world, { samples: false });
    await shows(section, "許可されたドメインはまだありません");
    const add = async (text: string) => {
      await on(() => field("追加するドメイン", section())).fill(text);
      await click(() => button("追加", section()));
    };
    await add("https://docs.example.com/a");
    await shows(section, "ドメインだけを入力してください");
    expect(serverDomains(world)).toEqual([]);
    await add("*.Example.com");
    await settle(() => void row("*.example.com")());
    await opensAt(urlOf(), "外のサイト", world);

    await openWorld(DOMAINS_PAGE, world, { samples: false });
    await click(() => button("*.example.com を削除", row("*.example.com")()));
    await settle(() => expect(all("[data-domain]", section())).toEqual([]));
    await openWorld(urlOf(), world, { samples: false });
    await click(() => button("外のサイト", one("main")));
    await shows(dialog, outside);
  });
});
