import { expect, type Locator, type Page, test } from "@playwright/test";
import { signIn, stubNetwork } from "./support/network.ts";
import { humanLine, listOf, type LocalWorld, machineRow, newWorld, pushBytes, pushGap, pushLines, serveLocal, sessionRow, urlOf } from "./support/local-server.ts";
import { snapshotKinds } from "./support/device-db.ts";
import { smallTargets } from "./support/measure.ts";

// R17 手元の会話（#399 の受け入れ条件 3・4）。フロントを本番の mode で開き、手元の会話の 3 つの操作を作り物のサーバーで返す。
// 開いている間に足したチャンクが再読み込みなしで末尾に出る・50 チャンクを超える分が続けて出る・複数のチャンクに分かれた 1 行が 1 行で出る・
// 欠落範囲のマーカー・PC がオフラインのことの出し分け・登録を解除した後の「見つかりません」

test.beforeEach(async ({ page }) => {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
});

const flow = (page: Page) => page.locator("main .nd-chat-flow").first();

test("開いている間に足したチャンクが、再読み込みなしで末尾に出る", async ({ page }) => {
  const world = newWorld();
  pushLines(world, [humanLine(1), humanLine(2)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("発言 2");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("acme-organizer");
  const navigations = await page.evaluate(() => performance.getEntriesByType("navigation").length);
  pushLines(world, [humanLine(3)]);
  await expect(flow(page)).toContainText("発言 3", { timeout: 5000 });
  expect(await page.evaluate(() => performance.getEntriesByType("navigation").length)).toBe(navigations);
  expect(world.calls.some((c) => c.name === "local_messages.list" && c.item["direction"] === "older")).toBe(true);
});

test("50 チャンクを超える分が、続けて出る", async ({ page }) => {
  const world = newWorld();
  pushLines(world, [humanLine(0)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("発言 0");
  pushLines(world, Array.from({ length: 130 }, (_, i) => humanLine(i + 1)));
  await expect(flow(page)).toContainText("発言 130", { timeout: 6000 });
});

test("複数のチャンクに分かれた 1 行は、1 行で出る", async ({ page }) => {
  const world = newWorld();
  const bytes = new TextEncoder().encode(`${humanLine(7)}\n`);
  pushBytes(world, bytes.slice(0, 25));
  pushBytes(world, bytes.slice(25, 70));
  pushBytes(world, bytes.slice(70));
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("発言 7");
  await expect(flow(page).locator("article")).toHaveCount(1);
});

test("欠落範囲のマーカーが、理由ごとの文で出る", async ({ page }) => {
  const world = newWorld();
  pushLines(world, [humanLine(1)]);
  pushGap(world, "missing");
  pushLines(world, [humanLine(2)]);
  pushGap(world, "paused");
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("この間の会話は PC に残っていません");
  await expect(flow(page)).toContainText("この間は送るのを止めていました");
});

test("PC がオフラインのことは、入力欄の上の 1 行が言えばトーストにせず、言わない会話ではトーストで出す（#2224）", async ({ page }) => {
  const world = newWorld({ machine: machineRow({ state: "offline", last_heartbeat_at: "2026-01-01T12:00:00.000Z", collector_state: "docker_unavailable" }) });
  pushLines(world, [humanLine(1)]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  const toasts = page.getByRole("region", { name: "システムメッセージ" });
  await expect(toasts).toContainText("Docker が止まっています");
  await expect(page.getByText("接続が切れています。最後に届いたのは")).toBeVisible();
  await expect(toasts).not.toContainText("PC に接続できません");
  await expect(toasts.getByRole("button", { name: "ほか" })).toHaveCount(0);
  // 状態を送らない版の会話には、上の 1 行が出ない
  world.machine["collector_state"] = "not_used";
  world.session = sessionRow({ state: null });
  await expect(toasts).toContainText("PC に接続できません", { timeout: 15_000 });
  await expect(toasts).toContainText("止まったとは限りません");
  await expect(flow(page)).toContainText("発言 1");
});

test("登録を解除した後は「見つかりません」を出す", async ({ page }) => {
  const world = newWorld({ session: null });
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(page.locator('[data-state="notFound"]')).toContainText("見つか");
});

test("どの幅でも横にはみ出さず、押せる要素は下限の大きさ以上", async ({ page }) => {
  const world = newWorld();
  pushLines(world, [humanLine(1, "x".repeat(400))]);
  await serveLocal(page, world);
  await signIn(page, urlOf());
  await expect(flow(page)).toContainText("発言 1");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

// 枠のセッションの一覧と R19（#399 の受け入れ条件 1・5・10・11・13、#616）。プロジェクトの無い利用者のページに出す

const USER = {
  user_id: "usr_01935b4e-7c2a-7d10-8f3e-00000000b001",
  display_name: "acme",
  locale: "ja",
  conversation_language: "ja",
  color_theme: "standard",
  time_zone: "Asia/Tokyo",
  created_at: "2026-01-02T03:04:05.000Z",
  logins: [{ idp: "google", subject: "acme-google", account_label: "ops@example.com", is_current: true, bound_auth_time: "2026-01-02T03:04:05.000Z", delete_pending: false }],
  version: 1,
};

// 3 つのコンテナ。同じ名前のラッパーが別の置き場にあり、1 つ目には 2 つのオーガナイザーがある
function threePlaces(machine: Record<string, unknown> = {}): LocalWorld {
  return newWorld({
    machine: machineRow({ paused: true, quota_state: "storage_full", runtime_outdated: true, min_runtime_version: "0.2.0", ...machine }),
    others: [
      sessionRow({ session_id: "organizer-2", name: `acme-second-${"x".repeat(80)}` }),
      sessionRow({ session_id: "organizer-3", container_id: "dev-1-a1b2c3", place: { name: "dev-1" }, place_state: "running" }),
      sessionRow({ session_id: "run-7", container_id: "dev-1-a1b2c3", place: { name: "dev-1" }, place_state: "running", name: "acme-run-7", role: "conductor" }),
      sessionRow({ session_id: "organizer-4", container_id: "dev-2-d4e5f6", place: { name: "dev-2" }, place_state: "stopped", name: "acme-old" }),
    ],
    replies: {
      "projects.list": listOf([]),
      // 席を持つチームが 0 件だと、R2 がチームの作成ダイアログを開いて行を押せない
      "teams.list": listOf([{ team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner", version: 1 }]),
      "users.get": { ok: true, item: USER },
      "notification_targets.list": listOf([]),
      "machine_downloads.list": listOf([{ url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" }]),
    },
  });
}

const NOTICES = [/送信を一時停止中です/, /送る量の上限に達しています/, /nd ランタイムを更新してください（0\.2\.0 以上が必要です）/];
const byMachine = (page: Page) => page.getByRole("button", { name: "PC 別" }).click();
const listed = (page: Page, id: string) => page.locator(`[data-local-session="${id}"]`);
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("マシン別の一覧は、動いているコンテナの行とマシンの知らせを出し、止まった開発コンテナの会話は出さず、横にはみ出さない", async ({ page }) => {
  await serveLocal(page, threePlaces());
  await signIn(page, "/");
  await byMachine(page);
  const machine = page.locator(".nd-sessions [data-machine]");
  await expect(machine.locator("h2")).toContainText("起動中 4 / 全体 4");
  await expect(machine.getByRole("img", { name: "送信を一時停止中", exact: true })).toBeVisible();
  await expect(machine.locator("[data-local-session]:visible")).toHaveCount(4);
  // 同じ名前のセッションは、置き場で見分けられる
  await expect(listed(page, "organizer-1")).toContainText("acme-pc › dev-0");
  await expect(listed(page, "organizer-3")).toContainText("acme-pc › dev-1");
  await expect(listed(page, "organizer-4")).toHaveCount(0);
  // フロントから削除できないコンテナの会話は、手を打てないので過去のセッションにも数えない（#1104）
  await expect(page.locator('[data-part="past-sessions"]')).toHaveCount(0);
  for (const notice of NOTICES) await expect(machine.getByText(notice)).toBeVisible();
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await listed(page, "run-7").getByRole("link").click();
  await expect(page).toHaveURL(/\/c\/dev-1-a1b2c3\/sessions\/run-7$/);
});

test("表示を英語にすると、PC の状態と案内に「Sending paused」と出し、横にはみ出さない（#3005）", async ({ page }) => {
  const world = threePlaces();
  world.replies["users.get"] = { ok: true, item: { ...USER, locale: "en" } };
  await serveLocal(page, world);
  await signIn(page, "/me/machines?item=environment");
  const machines = page.locator('[data-part="local-machines"]');
  await expect(machines.locator('[data-notice="paused"]').first()).toContainText("Sending paused");
  await expect(page.getByRole("img", { name: "Sending paused", exact: true }).first()).toBeVisible();
  expect(await fits(page)).toBe(true);
});

test("会話を集められていなければ、マシン別の一覧に、待つ・更新する・Docker を確かめることを出し、横にはみ出さない（#3172）", async ({ page }) => {
  await serveLocal(page, threePlaces({ collector_state: "not_running" }));
  await signIn(page, "/");
  await byMachine(page);
  const notice = page.locator(".nd-sessions [data-machine]").getByText(/会話を PC から集められていません/);
  await expect(notice).toBeVisible();
  for (const step of ["しばらく待って", "nd ランタイムを更新", "Docker が動いているか"]) await expect(notice).toContainText(step);
  await expect(page.getByText("収集コンテナ")).toHaveCount(0);
  expect(await fits(page)).toBe(true);
});

test("ディスクの空きを測れていなければ、マシン別の一覧と動作環境に出し、横にはみ出さない（#1902）", async ({ page }) => {
  await serveLocal(page, threePlaces({ storage_unmeasured: true }));
  await signIn(page, "/");
  await byMachine(page);
  await expect(page.locator(".nd-sessions [data-machine]").getByText(/PC のディスクの空きを測れていません/)).toBeVisible();
  expect(await fits(page)).toBe(true);
  await page.goto("/me/machines?item=environment");
  await expect(page.locator('[data-part="local-machines"]').getByText(/PC のディスクの空きを測れていません/)).toBeVisible();
  expect(await fits(page)).toBe(true);
});

test("同梱の Node.js へ移れていない PC には、動作環境に理由と次にすることを出し、移れたら消え、横にはみ出さない（#2114）", async ({ page }) => {
  const world = threePlaces({ node_switch_problem: "rolled_back" });
  await serveLocal(page, world);
  await signIn(page, "/");
  await byMachine(page);
  await expect(page.locator('.nd-sessions [data-machine] [data-notice="node"]')).toBeVisible();
  await page.goto("/me/machines?item=environment");
  const notice = page.locator('[data-part="local-machines"] [data-notice="node"]');
  await expect(notice).toContainText("起動か接続ができなかったため、元に戻しました");
  await expect(notice.getByRole("button", { name: "更新の手順" })).toBeVisible();
  expect(await fits(page)).toBe(true);
  world.machine["node_switch_problem"] = "fetch_failed";
  await page.reload();
  await expect(notice).toContainText("PC のネットワークを確認してください");
  await expect(notice.getByRole("button")).toHaveCount(0);
  world.machine["node_switch_problem"] = null;
  await page.reload();
  await expect(page.locator('[data-part="local-machines"]').getByText(/送信を一時停止中です/).first()).toBeVisible();
  await expect(notice).toHaveCount(0);
});

for (const [locale, text] of [
  ["ja", "このPC では、起動の設定を自分で管理しています。設定の Node.js のパスを、同梱の Node.js に替えてください"],
  ["en", "Change the Node.js path in that configuration to the bundled Node.js"],
] as const) {
  test(`起動の設定を自分で管理している PC には、設定の Node.js を替える先のパスを出し、更新の手順を出さず、横にはみ出さない（${locale}、#2202）`, async ({ page }) => {
    const path = "/Users/acme/Library/Application Support/nd-runtime/node/current/bin/node";
    const world = threePlaces({ node_switch_problem: "service_missing", own_service: { node_path: path } });
    world.replies["users.get"] = { ok: true, item: { ...USER, locale } };
    await serveLocal(page, world);
    await signIn(page, "/me/machines?item=environment");
    const notice = page.locator('[data-part="local-machines"] [data-notice="node"]');
    await expect(notice).toContainText(text);
    await expect(notice).toContainText(path);
    await expect(notice.getByRole("button")).toHaveCount(0);
    expect(await fits(page)).toBe(true);
    world.machine["node_switch_problem"] = null;
    world.machine["own_service"] = { node_path: null };
    await page.reload();
    await expect(page.locator('[data-part="local-machines"] [data-notice="paused"]').first()).toBeVisible();
    await expect(notice).toHaveCount(0);
  });
}

test("R19 はマシンと集めている置き場を出し、版の食い違いから更新の手順を開き、横にはみ出さない", async ({ page }) => {
  const world = threePlaces({ key_storage: "file" });
  await serveLocal(page, world);
  // 知らせのあるマシンの動作環境は要対応なので、次の対応から開く
  await signIn(page, "/me/machines");
  await page.locator('[data-part="next"]').getByRole("button", { name: "対応する" }).click();
  const section = page.locator('[data-part="local-machines"]');
  await expect(section).toHaveAttribute("data-machine", String(world.machine["machine_id"]));
  await expect(section.locator('[data-item="environment"]')).toHaveAttribute("data-item-state", "action");
  await expect(section.locator("[data-place]")).toHaveCount(3);
  await expect(section).toContainText("キーの保存先: ファイル");
  for (const notice of NOTICES) await expect(section.getByText(notice)).toBeVisible();
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await section.getByRole("button", { name: "更新の手順", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("node nd-runtime.mjs install");
  expect(await fits(page)).toBe(true);
});

test("R19 で「更新する」を押すと、段階が進み、新しい版になるまでを読み直さずに出す（#700）", async ({ page }) => {
  const world = threePlaces({ paused: false, quota_state: "none", runtime_version: "0.4.0", min_runtime_version: "0.5.0" });
  const at = new Date().toISOString();
  const update = (available: string | null, state: object | null) => ({ available_version: available, supported: true, auto: true, state });
  const stage = (phase: string) => ({ phase, version: "0.5.0", problem: null, started_at: at, at });
  world.machine["runtime_update"] = update("0.5.0", null);
  world.replies["machine_runtime.update"] = { ok: true, item: { machine_id: world.machine["machine_id"], version: "0.5.0" } };
  await serveLocal(page, world);
  await signIn(page, "/me/machines?item=environment");
  const part = page.locator('[data-part="local-machines"] [data-part="runtime-update"]');
  await expect(part.getByRole("button", { name: "更新する", exact: true })).toBeVisible();
  expect(await fits(page)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  world.machine["runtime_update"] = update("0.5.0", stage("verifying"));
  await part.getByRole("button", { name: "更新する", exact: true }).click();
  await expect(part).toContainText("0.5.0 の署名と中身を確認しています");
  await expect(part.getByRole("progressbar")).toBeVisible();
  expect(await fits(page)).toBe(true);
  Object.assign(world.machine, { runtime_version: "0.5.0", runtime_outdated: false, runtime_update: update(null, stage("succeeded")) });
  await expect(part).toContainText("nd ランタイムを 0.5.0 に更新しました", { timeout: 10_000 });
  expect(world.calls.filter((c) => c.name === "machine_runtime.update").map((c) => c.item)).toEqual([{ machine_id: world.machine["machine_id"] }]);
});

test("2 つのセッションが、それぞれの名前で並び、会話の状況が変わっても名前は変わらない（#1328）", async ({ page }) => {
  const at = new Date().toISOString();
  const long = `acme-search-${"a".repeat(110)}`;
  const second = sessionRow({ session_id: "organizer-2", name: "acme-login", state: { kind: "working", at } });
  const world = threePlaces();
  world.session = sessionRow({ name: long, state: { kind: "working", at } });
  world.others = [second];
  pushLines(world, [humanLine(1)]);
  await serveLocal(page, world);
  await signIn(page, "/");
  const name = (id: string) => listed(page, id).locator(".nd-session-name");
  await expect(name("organizer-2")).toHaveText("acme-login");
  await expect(name("organizer-1")).toHaveText(long);
  await expect(name("organizer-1")).toHaveAttribute("title", long);
  // 長い名前は 1 行に収めて省略する
  expect(await name("organizer-1").evaluate((e) => [e.scrollWidth > e.clientWidth, getComputedStyle(e).textOverflow])).toEqual([true, "ellipsis"]);
  const height = async (id: string) => (await name(id).boundingBox())?.height;
  expect(await height("organizer-2")).toBe(await height("organizer-1"));
  expect(await fits(page)).toBe(true);
  world.others = [{ ...second, state: { kind: "waiting", at: new Date().toISOString() } }];
  await expect(listed(page, "organizer-2")).toHaveAttribute("data-state", "idle", { timeout: 15_000 });
  await expect(name("organizer-2")).toHaveText("acme-login");
  await listed(page, "organizer-1").getByRole("link").click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(long);
  expect(await fits(page)).toBe(true);
});

for (const [locale, texts] of [
  ["ja", { reasons: "nd ランタイムが古いか、セッションの状態を確認できなかったため", limit: "それでも分からないことがあります" }],
  ["en", { reasons: "the nd runtime is outdated or could not check the session", limit: "The state may still stay unknown" }],
] as const) {
  test(`状態の届いていないセッションの説明は、古い nd ランタイムと確かめられなかったことの両方を挙げ、更新すれば必ず分かるとは書かない（${locale}、#2722）`, async ({ page }) => {
    const world = threePlaces();
    world.replies["users.get"] = { ok: true, item: { ...USER, locale } };
    world.session = sessionRow({ state: null });
    await serveLocal(page, world);
    await signIn(page, "/");
    const note = page.locator('[data-group="unknown"] > p.nd-note');
    await expect(note).toContainText(texts.reasons);
    await expect(note).toContainText(texts.limit);
    expect(await fits(page)).toBe(true);
  });
}

test("終わった会話はサイドバーにも過去のセッションにも出さず、ヘッダーの検索で探して開くと今までどおり読める（#991・#1104）", async ({ page }) => {
  const at = new Date().toISOString();
  const world = threePlaces();
  world.session = sessionRow({ state: { kind: "ended", at } });
  world.others.push(sessionRow({ session_id: "working-1", name: "acme-working", state: { kind: "working", at } }));
  pushLines(world, [humanLine(1)]);
  await serveLocal(page, world);
  await signIn(page, "/");
  await expect(page.locator('[data-group="running"]')).toContainText("acme-working");
  await expect(listed(page, "organizer-1")).toHaveCount(0);
  expect(await smallTargets(page)).toEqual([]);
  // コンテナの無い会話の記録は、手を打てないので過去のセッションに数えない
  await expect(page.locator('[data-part="past-sessions"]')).toHaveCount(0);
  await page.goto("/sessions");
  await expect(page.locator("main")).toContainText("まだ何もありません");
  await expect(page.locator("main [data-local-session]")).toHaveCount(0);
  expect(await fits(page)).toBe(true);
  // 探すときは、ヘッダーの検索で開く
  await page.getByRole("button", { name: /検索・コマンド/ }).click();
  const search = page.getByRole("combobox", { name: "セッション・プロジェクト・設定・操作を探す" });
  // 同じ名前の会話が dev-1 にもあるので、置き場の名前も添えて探す
  await search.fill("acme-organizer dev-0");
  await expect(page.getByRole("listbox", { name: "候補" }).getByRole("option", { selected: true })).toHaveAccessibleName(/acme-organizer.*dev-0/);
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/c\/dev-0\/sessions\/organizer-1$/);
  await expect(flow(page)).toContainText("発言 1");
});

test("開いたセッションを端末に残し、次にアプリを開くとその会話を出す。下端の「セッション」を押すと一覧へ戻る", async ({ page }) => {
  const world = threePlaces();
  pushLines(world, [humanLine(1)]);
  await serveLocal(page, world);
  await signIn(page, "/");
  await expect(page.locator('[data-guide="choose"]')).toBeVisible();
  await listed(page, "organizer-1").getByRole("link").click();
  await expect(flow(page)).toContainText("発言 1");
  await expect.poll(() => snapshotKinds(page)).toContain("last-conversation");
  await page.goto("/");
  await expect(page).toHaveURL(urlOf());
  await expect(flow(page)).toContainText("発言 1");
  if (page.viewportSize()!.width >= 640) return;
  await page.locator('[data-nav="list"]').click();
  await expect(page).toHaveURL(/\/$/);
  await expect(listed(page, "organizer-1")).toBeVisible();
});

test("チームで絞ると、そのチームのリポジトリのセッションだけを出し、読み直しても絞ったままになる", async ({ page }) => {
  const world = threePlaces();
  const team = { team_id: "team_01935b4e-7c2a-7d10-8f3e-00000000a001", name: "acme", my_role: "owner", version: 1 };
  const project = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
  world.session = sessionRow({ status: { schema: 1, updated_at: new Date().toISOString(), workspace: { repository: "web", branch: "run/7" } } });
  world.replies["teams.list"] = listOf([team]);
  world.replies["projects.list"] = listOf([{ project_id: project, team_id: team.team_id, name: "acme-web", shared_document_repository: null }]);
  world.replies["repositories.list"] = listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a101", project_id: project, github_repo: "acme/web", primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["docs"] }]);
  await serveLocal(page, world);
  await signIn(page, "/");
  await expect(page.locator(".nd-sessions [data-local-session]:visible")).toHaveCount(4);
  await page.locator(".nd-teams > button").click();
  await page.locator(".nd-teams").getByRole("button", { name: "acme", exact: true }).click();
  const shown = page.locator(".nd-sessions [data-local-session]");
  await expect(shown).toHaveCount(1);
  await expect(shown).toContainText("run/7");
  await expect(page.getByText("チームの分からないセッション 3 件は")).toBeVisible();
  await expect.poll(() => snapshotKinds(page)).toContain("selected-team");
  await page.reload();
  await expect(shown).toHaveCount(1);
  await expect(page.locator(".nd-teams > button")).toHaveText("acme");
});

test("R19 の ndfコンテナとその他のコンテナは、どの状態も、切れ目の無い長い名前でも横にはみ出さない（#792・#931・#956）", async ({ page }) => {
  const world = newWorld();
  // 送信と回答を許すまでは、表示しているコンテナも「その他のコンテナ」に出し、その行に PC で打つコマンド（#794）を出す
  world.machine["dev_container_input"] = false;
  const container = (name: string, state: string) => ({
    docker_container_id: name.charAt(0).repeat(64),
    name,
    source: { kind: "devcontainer", name: "f".repeat(128) },
    state,
    requested: null,
    ...(state === "shown" ? { container_id: `${"x".repeat(57)}-a1b2c3` } : {}),
  });
  const states = ["not_installed", "shown", "install_failed", "node_missing", "read_only", "stopped"];
  world.replies["dev_containers.list"] = listOf([{ machine_id: world.machine["machine_id"], items: states.map((state, i) => container(`${i}${"x".repeat(127)}`, state)), reported_at: new Date().toISOString() }]);
  await serveLocal(page, world);
  // 枠の中でも、はみ出して隠れる行が無い（コマンドは、枠の中を横に送って読む）
  const fitsIn = async (panel: Locator) => {
    expect(await fits(page)).toBe(true);
    expect(await panel.evaluate((el) => [el, ...el.querySelectorAll("*")].filter((e) => e.closest(".nd-scroll") === null && e.scrollWidth > e.clientWidth && e.clientWidth > 0).map((e) => e.tagName))).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);
  };
  await signIn(page, "/me/machines?item=dev-containers");
  const others = page.locator('[data-part="dev-containers"]');
  await expect(others.locator("[data-dev-container]:visible")).toHaveCount(6);
  await expect(others).toContainText("次の 2 段で「ndfコンテナ」になり");
  const viewOnly = others.locator("[data-view-only]");
  await expect(viewOnly).toHaveCount(2);
  await expect(viewOnly.first()).toContainText("会話を表示中（表示のみ）");
  await expect(viewOnly.getByRole("button", { name: "表示を終了する" })).toHaveCount(2);
  await others.getByRole("button", { name: "会話を表示する" }).first().click();
  await expect(others.getByText("コンテナは再作成しません")).toBeVisible();
  await others.getByText("一覧に無いコンテナがあるとき").click();
  await expect(others.getByText("理由を確認できます")).toBeVisible();
  await expect(viewOnly.locator('[data-part="dev-container-input"]').first()).toContainText("dev-containers input on");
  await fitsIn(others);
  // 送信と回答を許すと、表示しているコンテナは「ndfコンテナ」へ移る
  world.machine["dev_container_input"] = true;
  await page.goto("/me/machines?item=containers");
  const ndf = page.locator('[data-part="ndf-containers"]');
  await expect(ndf.locator("[data-dev-container]:visible")).toHaveCount(2);
  await expect(ndf.getByRole("button", { name: "表示を終了する" })).toHaveCount(2);
  await expect(ndf.locator('[data-part="dev-container-input"]')).toContainText("dev-containers input off");
  await fitsIn(ndf);
});
