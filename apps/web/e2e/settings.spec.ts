import { UNSERVED_OPERATIONS } from "@nd-factory/contracts/operations";
import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { listOf } from "./support/local-server.ts";
import { oddChoices, overflowingLabels, smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork, USER_ID } from "./support/network.ts";
import { stubUpdateWaiting } from "./support/update-waiting.ts";

// 設定のページを、生成したサンプルのダミーで通して確かめる。設定の「アカウント」（R14。#28 の受け入れ条件 16）・「自分のマシン」（R19）・
// 「チーム」（R9）。項目は ?item= で開いて操作する（#621）。
// empty の見本は、呼び名が未設定でサインインの手段が 1 つだけの利用者（packages/contracts/src/operations/users.ts）

const DUMMY = "http://localhost:4174";

const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });

// サーバーの側ができるまで、フロントに出さない項目（settings/served-items.ts）。一覧から外れると、中身の確かめも流れる
const unserved = (name: string) => UNSERVED_OPERATIONS.some((op) => op === name);

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("R14 で新しくつなぐときは確認のダイアログを出さずに結び、つないだアカウントの名前と「連携を解除」を結果に出す（#1546）", async ({ page }) => {
  await page.goto(`${DUMMY}/me?scenario=empty&item=logins`);
  // 最後の 1 つの手段には「外す」を出さない
  const google = main(page).locator('[data-login="google"]');
  await expect(google).toContainText("ops@example.com");
  await expect(google.getByRole("button", { name: "連携を解除" })).toHaveCount(0);

  // IdP から戻ると、確認を出さずに結ぶ
  await button(page, "GitHub と連携する").click();
  const link = main(page).locator('[data-part="link"]');
  await expect(link.locator('[data-part="link-note"]')).toHaveText("GitHub の ops@example.com と連携しました。違うアカウントなら「連携を解除」を押してください");
  await expect(link.getByRole("button", { name: "連携を解除", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await smallTargets(page)).toEqual([]);
});

test("R19 の「マシンを登録」は R20 を開いてコマンドを 1 つ出し、離れた後のページに出さない（#619・#668）", async ({ page }) => {
  await page.goto(`${DUMMY}/me/machines`);
  await page.locator('main [data-part="local-machines"]').getByRole("button", { name: "PC を登録", exact: true }).click();
  const screen = page.locator('main [data-part="machine-register"]');
  await expect(screen.locator('[data-step="waiting"]')).toContainText("nd-runtime setup");
  const command = (await screen.locator("pre code").textContent()) ?? "";
  expect(command).not.toBe("");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await screen.getByRole("link", { name: "所有PC に戻る" }).click();
  await expect(page.locator('main [data-part="local-machines"]')).toBeVisible();
  expect(await page.content()).not.toContain(command);
});

test("R20 の前の手順の登録は 3 つの手順で token を 1 度だけ出し、離れた後のページに出さない", async ({ page }) => {
  await page.goto(`${DUMMY}/me/machines/new`);
  const screen = page.locator('main [data-part="machine-register"]');
  await screen.getByRole("button", { name: "以前の方法で登録する", exact: true }).click();
  expect(await overflowingLabels(page)).toEqual([]);
  await expect(screen.locator('[data-step="1"]')).toContainText("SHA-256");
  expect(await smallTargets(page)).toEqual([]);
  await screen.getByRole("button", { name: "次へ", exact: true }).click();
  await screen.getByLabel("フィンガープリント").fill("SHA256:example");
  await screen.getByLabel("PC の名前").fill("acme-pc");
  await screen.getByRole("button", { name: "登録トークンを発行", exact: true }).click();
  const token = (await screen.locator('[data-part="token"]').textContent()) ?? "";
  expect(token).not.toBe("");
  await expect(screen).toContainText("nd-runtime register");
  await expect(screen).toContainText("ND_RUNTIME_NO_RELAY");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  expect(page.url()).not.toContain(token);
  await screen.getByRole("link", { name: "所有PC に戻る" }).click();
  await expect(page.locator('main [data-part="local-machines"]')).toBeVisible();
  expect(await page.content()).not.toContain(token);
});

test("R14 の通知先は、危険の説明を先に出してから、足すときと一覧で詳しい内容を出すかを選べる（#606）", async ({ page }) => {
  await page.goto(`${DUMMY}/me?item=notifications`);
  const section = page.locator('main [data-part="notification-targets"]');
  await expect(section.locator("[data-target]")).toHaveCount(2);
  const dialog = page.getByRole("dialog");
  const risk = /プロジェクトの名前と Issue のタイトルと、承認する変更の要約が通知の文に入ります。ロック画面や Slack のプレビューを見た人にも読まれます.*端末の通知のタイトルには、どちらでも依頼のタイトルが入ります/;

  // 足す: 説明が選ぶ欄より前にあり、既定は切。キーボードだけでも選べる
  await section.getByRole("button", { name: "Slack を追加", exact: true }).click();
  const choice = dialog.getByRole("checkbox", { name: "詳しい内容を表示する", exact: true });
  await expect(choice).not.toBeChecked();
  await expect(choice).toHaveAccessibleDescription(risk);
  expect((await dialog.getByText(risk).boundingBox())!.y).toBeLessThan((await choice.boundingBox())!.y);
  await dialog.getByRole("button", { name: "キャンセル", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(choice).toBeFocused();
  await page.keyboard.press("Space");
  await expect(choice).toBeChecked();
  expect(await smallTargets(page)).toEqual([]);
  expect(await oddChoices(page)).toEqual([]);
  await dialog.getByLabel("Slack の Incoming Webhook の URL").fill(["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/"));
  const sent = page.waitForFunction(() => document.querySelectorAll('[data-part="notification-targets"] [data-target]').length === 3);
  await dialog.getByRole("button", { name: "追加", exact: true }).click();
  await sent;

  // 一覧: だれに読まれうるかと、表示している間の分を取り消せないことを押す前から書き、押したらすぐ変える（#1546）
  const [device, slack] = [section.locator("[data-target]").filter({ hasText: "ab01" }), section.locator("[data-target]").filter({ hasText: "ab02" })];
  const show = device.getByRole("button", { name: "詳しい内容を表示する", exact: true });
  await expect(show).toHaveAccessibleDescription(/ロック画面や Slack のプレビューを見た人に.*表示している間に届いた通知は、表示しないに戻しても取り消せません/);
  await expect(section.locator('[data-part="details-note"]')).toBeVisible();
  await show.click();
  await expect(dialog).toHaveCount(0);
  await expect(section).toContainText("次の通知から、詳しい内容を表示します");
  await expect(device.getByRole("button", { name: "詳しい内容を表示しない", exact: true })).toBeVisible();
  await slack.getByRole("button", { name: "詳しい内容を表示しない", exact: true }).click();
  await expect(section).toContainText("次の通知から、詳しい内容を表示しません");
  await expect(slack.getByRole("button", { name: "詳しい内容を表示する", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
});

// 作り物の API は、Web Push を On・Slack を Off で返す
test("R14 の通知先は、トグルが Off の種類の行にだけ「この環境では止めています」と出し、テスト送信を押せない（#1753）", async ({ page }) => {
  await page.goto(`${DUMMY}/me?item=notifications`);
  const section = page.locator('main [data-part="notification-targets"]');
  const [device, slack] = [section.locator("[data-target]").filter({ hasText: "ab01" }), section.locator("[data-target]").filter({ hasText: "ab02" })];
  await expect(slack.getByText("この環境では止めています")).toBeVisible();
  await expect(slack.getByRole("button", { name: "テスト送信", exact: true })).toBeDisabled();
  await expect(device).toContainText("送れます");
  await expect(device).not.toContainText("この環境では止めています");
  await expect(device.getByRole("button", { name: "テスト送信", exact: true })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
});

test("R14 の委任の発行のダイアログは token を 1 度だけ出し、閉じた後のフロントに出さない", async ({ page }) => {
  test.skip(unserved("delegations.list"), "サーバーの側ができるまで出さない（#11）");
  await page.goto(`${DUMMY}/me?item=delegations`);
  await expect(main(page).locator("[data-delegation]").first()).toBeVisible();
  await button(page, "Personal Access Token を発行").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("クライアント名").fill("acme-ci");
  await dialog.getByRole("checkbox").first().check();
  expect(await smallTargets(page)).toEqual([]);
  expect(await oddChoices(page)).toEqual([]);
  await dialog.getByRole("button", { name: "発行する", exact: true }).click();

  const issued = page.getByRole("dialog");
  await expect(issued.locator('[data-part="token"]')).toHaveText("example-delegation-token-1");
  await issued.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("example-delegation-token-1")).toHaveCount(0);
  await expect(main(page).locator('[data-part="token"]')).toHaveCount(0);
});

test("R14 で今サインインしている手段を外すと、サインアウトすることを押す前に書き、押すと確認なしでサインインのページへ移る（#1546）", async ({ page }) => {
  await page.goto(`${DUMMY}/me?item=logins`);
  const google = main(page).locator('[data-login="google"]');
  await expect(google).toContainText("ops@example.com");
  const remove = google.getByRole("button", { name: "連携を解除", exact: true });
  await expect(remove).toHaveAccessibleDescription("今サインインしているサインイン方法の連携を解除すると、この端末からサインアウトします");
  await expect(google).toContainText("この端末からサインアウトします");
  await remove.click();
  await expect(page).toHaveURL(`${DUMMY}/signin`);
  await expect(page.getByRole("button", { name: "Google でサインイン", exact: true })).toBeVisible();
});

test("R14 の所属チームから、確認の後に自分で抜ける。最後の持ち主は抜けられず、理由を出す（#621）", async ({ page }) => {
  for (const [query, text] of [
    ["", "チームから抜けました"],
    ["&failure=last_owner", "チームのオーナーが 0 人になるため、操作できません。先に別の人をオーナーにしてください"],
  ] as const) {
    await page.goto(`${DUMMY}/me?item=teams${query}`);
    const row = main(page).locator('[data-section="my-teams"] [data-team]', { hasText: "acme-lab" });
    await row.getByRole("button", { name: "抜ける", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("acme-lab");
    await dialog.getByRole("button", { name: "抜ける", exact: true }).click();
    await expect(main(page).locator('[data-section="my-teams"]')).toContainText(text);
  }
  expect(await smallTargets(page)).toEqual([]);
});

test("R14 の退会は、消すものの一覧と確認のダイアログを出してから消す。オーナーが自分だけのチームがあれば断られ、理由を出す（#131）", async ({ page }) => {
  for (const [query, text] of [
    ["", "退会しました"],
    ["&failure=last_owner", "チームのオーナーが 0 人になるため、操作できません。先に別の人をオーナーにしてください"],
  ] as const) {
    await page.goto(`${DUMMY}/me?item=delete${query}`);
    const section = main(page).locator('[data-section="delete-account"]');
    await expect(section.locator('[data-part="delete-list"]')).toContainText("登録した PC と、PC の会話の記録");
    await section.getByRole("button", { name: "退会する", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("元に戻せません");
    await expect(dialog.locator('[data-part="delete-list"]')).toContainText("サインイン方法と、受け取ったメールアドレス");
    // やめれば何も送らない
    await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await section.getByRole("button", { name: "退会する", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "退会する", exact: true }).click();
    await expect(section).toContainText(text);
  }
  expect(await smallTargets(page)).toEqual([]);
});

// 設定の「プロジェクト」の、プロジェクトの設定（R28）と作る欄（R27）（旧 R8・R10。#28 の受け入れ条件 20）。
// 見本のプロジェクトとチーム（packages/contracts/src/operations/projects.ts・teams.ts）
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const settingsUrl = `${DUMMY}/p/${PROJECT_A}/settings`;
const settingsAt = (id: string) => `${settingsUrl}?item=${id}`;
const newUrl = `${DUMMY}/projects?team=${TEAM_A}&new=1`;
const item = (page: Page, id: string) => main(page).locator(`[data-item="${id}"] .nd-settings-body`);
const projectPane = (page: Page) => main(page).locator('[data-settings="projects"]');
const assignment = (page: Page) => projectPane(page).locator('[data-section="assignment"]');
const note = (page: Page) => main(page).locator('[data-part="note"]:visible');

for (const [reason, text] of [
  ["project_transfer_in_progress", "プロジェクトを別のチームへ移管している途中です"],
  ["credential_rotation_in_progress", "資格情報を差し替えている途中です"],
] as const) {
  test(`プロジェクトの設定で割り当てを移すが 409 ${reason} を受けると、理由の文言を出し、確定しない`, async ({ page }) => {
    await page.goto(`${settingsAt("assignment")}&failure=${reason}`);
    await assignment(page).getByLabel("移管先のチーム").selectOption(TEAM_B);
    await assignment(page).getByRole("button", { name: "移管", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("動いているセッション 2 件を止めます");
    await dialog.getByRole("button", { name: "移管", exact: true }).click();
    await expect(projectPane(page).getByRole("alert")).toHaveText(text);
    // 確定していないので、移す先は無いままで、もう一度移せる
    await expect(assignment(page)).toContainText("移管していません");
    await expect(assignment(page).getByRole("button", { name: "移管", exact: true })).toBeEnabled();
    await expect(assignment(page).getByRole("button", { name: "移管を取り消す", exact: true })).toHaveCount(0);
  });
}

test("プロジェクトの設定のリポジトリは、GitHub に残ることを押す前に示し、外した後も残ることを知らせ、文言がはみ出さない（#736）", async ({ page }) => {
  await page.goto(settingsAt("repositories"));
  const repositories = page.locator('main [data-section="repositories"]');
  await expect(repositories).toContainText("プロジェクトから削除しても、GitHub のリポジトリは残ります");
  await expect(repositories).toContainText("サブリポジトリで進めるのは、依頼した開発と、メインリポジトリの開発・運用に必要な開発だけです");
  expect(await overflowingLabels(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await repositories.getByRole("button", { name: "acme/ui のその他の操作", exact: true }).click();
  await repositories.getByRole("button", { name: "プロジェクトから削除", exact: true }).click();
  await expect(page.locator("main [data-save-result]").getByRole("status")).toHaveText("acme/ui: リポジトリをプロジェクトから削除しました。GitHub のリポジトリは残ります");
});

test("プロジェクトの設定で割り当てを移すと、移す先と状態を出し、取り下げるを出す", async ({ page }) => {
  await page.goto(settingsAt("assignment"));
  await expect(assignment(page)).toContainText("acme");
  await assignment(page).getByLabel("移管先のチーム").selectOption(TEAM_B);
  await assignment(page).getByRole("button", { name: "移管", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "移管", exact: true }).click();
  await expect(note(page)).toHaveText("移管を始めました");
  await expect(assignment(page)).toContainText("acme-lab");
  await expect(assignment(page)).toContainText("停止処理中");
  await expect(assignment(page).getByRole("button", { name: "移管を取り消す", exact: true })).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);
});

test("プロジェクトの設定の最後の行に「危険な操作」の枠を赤で分けて出し、名前を打って確定すると永久にアーカイブする（#730）", async ({ page }, testInfo) => {
  await page.goto(settingsAt("danger"));
  const project = projectPane(page);
  const danger = project.locator("[data-section]").last();
  await expect(danger).toHaveAttribute("data-section", "danger");
  await expect(project.locator('[data-item="danger"] .nd-settings-head')).toHaveText("危険な操作元に戻せない操作");
  const archive = danger.getByRole("button", { name: "永久にアーカイブ", exact: true });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const red = { light: { border: "rgb(207, 34, 46)", button: "rgb(207, 34, 46)" }, dark: { border: "rgb(248, 81, 73)", button: "rgb(209, 48, 45)" } }[colorScheme];
    await expect(danger).toHaveCSS("border-top-color", red.border);
    await expect(archive).toHaveCSS("background-color", red.button);
    await project.screenshot({ path: testInfo.outputPath(`project-danger-${colorScheme}.png`) });
  }
  await page.emulateMedia({ colorScheme: "light" });
  expect(await smallTargets(page)).toEqual([]);

  await archive.click();
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: "永久にアーカイブ", exact: true });
  await expect(confirm).toHaveCSS("background-color", "rgb(207, 34, 46)");
  await page.screenshot({ path: testInfo.outputPath("project-archive-dialog.png") });
  await confirm.click();
  await expect(dialog).toContainText("プロジェクトの名前と一致しません");
  await dialog.getByLabel("確認のため、プロジェクトの名前「acme-web」を入力してください").fill("acme-web");
  await confirm.click();
  await expect(page).not.toHaveURL(new RegExp("/settings"));
});

test("プロジェクトの設定はメンバーに操作を出さず、読む項目だけを出す", async ({ page }) => {
  await page.goto(`${settingsUrl}?role=member`);
  const project = projectPane(page);
  await expect(project.locator('[data-section="name"]')).toContainText("acme-web");
  await expect(project.locator('[data-section="repositories"] [data-repository]')).toHaveCount(2);
  await expect(assignment(page)).toContainText("移管していません");
  // シークレットの行のボタンは、詳細を読むために開くだけで、何も変えない（docs/nd-factory/secrets-page.md の「一覧」）。ほかの操作は 1 つも出さない
  await expect(project.locator("[data-section]").locator("button:not([data-secret] [data-open]), select, input, textarea")).toHaveCount(0);
  await project.locator('[data-item="secrets"] .nd-settings-head').click();
  const rows = project.locator('[data-section="secrets"] [data-secret] [data-open]');
  await expect(rows).toHaveCount(2);
  // 詳細を開いても、押せるのは行のボタンだけで、チェックは変えられない
  for (const row of await rows.all()) {
    await row.click();
    await expect(row).toHaveAttribute("aria-expanded", "true");
    await expect(project.locator('[data-part="secret-detail"]')).toHaveCount(1);
    await expect(project.locator("[data-section]").locator("button:not([data-secret] [data-open]), select, input:enabled, textarea")).toHaveCount(0);
  }
});

test("プロジェクトを作る欄で主のリポジトリを選ばずに作ると理由を出し、選んで作るとプロジェクトの設定へ移る", async ({ page }) => {
  await page.goto(newUrl);
  const project = projectPane(page);
  await project.getByLabel("名前").fill("acme-new");
  // ほかのプロジェクトのメイン（acme/web）はメインに選べず、サブには選べる。サブ（acme/ui）はメインに選べる（#775）
  await expect(project.locator("[data-candidate]")).toHaveCount(4);
  const taken = project.locator('[data-candidate="acme/web"]');
  await expect(taken).toContainText("acme-web のメイン");
  await expect(taken.locator('input[type="radio"]')).toBeDisabled();
  await taken.locator('input[type="checkbox"]').check();
  expect(await smallTargets(page)).toEqual([]);
  expect(await oddChoices(page)).toEqual([]);
  await button(page, "作成").click();
  await expect(project.locator('[data-field-error="primary_repository"]')).toHaveText("メインリポジトリを 1 つ選んでください");
  await expect(page).toHaveURL(newUrl);

  await project.locator('[data-candidate="acme/ui"] input[type="radio"]').check();
  await button(page, "作成").click();
  await expect(page).toHaveURL(/\/p\/prj_[^/]+\/settings$/);
  await expect(project.locator("[data-created]")).toHaveText("プロジェクトを作成しました");
  await expect(project.locator('[data-section="name"] [data-part="name"]')).toHaveText("acme-new-1");
});

// 中身を入れ替えて開く欄の戻り方（#776）
const projectsUrl = `${DUMMY}/projects?team=${TEAM_A}`;
const opener = (page: Page, pane: string) => projectPane(page).locator(`[data-opens="${pane === "new" ? `new-${TEAM_A}` : pane}"]`);
const noSideScroll = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("作成の欄は「作成」と「キャンセル」を並べ、入力の途中でも確かめずに開く前に押したリンクへ戻り、「入力に戻る」で書きかけが戻る（#776・#1545）", async ({ page }, testInfo) => {
  await page.goto(projectsUrl);
  await opener(page, "new").click();
  const project = projectPane(page);
  const actions = project.locator(".nd-pane-actions");
  await expect(actions.getByRole("button")).toHaveText(["作成", "キャンセル"]);
  const [create, cancel] = [await button(page, "作成").boundingBox(), await button(page, "キャンセル").boundingBox()];
  expect(create!.y).toBe(cancel!.y);
  await expect(project).not.toContainText("プロジェクトの一覧へ戻る");

  // 何も入れていなければ、戻るだけで「入力に戻る」も出さない
  await button(page, "キャンセル").click();
  await expect(page).toHaveURL(projectsUrl);
  await expect(opener(page, "new")).toBeFocused();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(project.locator('[data-part="kept"]')).toHaveCount(0);

  await opener(page, "new").click();
  await project.getByLabel("名前").fill("acme-new");
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await project.screenshot({ path: testInfo.outputPath(`project-new-${colorScheme}.png`) });
  }
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect(await noSideScroll(page)).toBe(true);
  await project.locator('[data-candidate="acme/ui"] input[type="radio"]').check();
  // 書きかけでも確かめずに戻り、知らせの「入力に戻る」で同じ入力のまま開き直す（確認の一覧の 26）
  await button(page, "キャンセル").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(projectsUrl);
  await expect(opener(page, "new")).toBeFocused();
  const kept = project.locator('[data-part="kept"]');
  await expect(kept).toContainText("入力をキャンセルしました");
  await page.screenshot({ path: testInfo.outputPath("project-new-kept.png") });
  await kept.getByRole("button", { name: "入力に戻る", exact: true }).click();
  await expect(page).toHaveURL(newUrl);
  await expect(project.getByLabel("名前")).toHaveValue("acme-new");
  await expect(project.locator('[data-candidate="acme/ui"] input[type="radio"]')).toBeChecked();
  // 一覧から新しく開くと、書きかけは入らない
  await button(page, "キャンセル").click();
  await opener(page, "new").click();
  await expect(project.getByLabel("名前")).toHaveValue("");
});

test("キーボードだけで、作成の欄と設定を開き、Esc と見出しから開く前の場所へ戻る。書きかけでも Esc で確かめずに戻る（#776・#1545）", async ({ page }) => {
  await page.goto(projectsUrl);
  const project = projectPane(page);
  await opener(page, "new").focus();
  await page.keyboard.press("Enter");
  await expect(project.getByRole("heading", { name: "プロジェクトを作成", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener(page, "new")).toBeFocused();

  await page.keyboard.press("Enter");
  // 欄の最初に止まるのはメインのリポジトリ。選ぶと、その名前が名前の欄に入る（#1545）
  await expect(project.getByLabel("名前")).toBeVisible();
  // acme/web はほかのプロジェクトのメインなので、メインには選べず、サブの欄に止まる
  await page.keyboard.press("Tab");
  await expect(project.locator('[data-candidate="acme/web"] input[type="checkbox"]')).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(project.locator('[data-candidate="acme/ui"] input[type="radio"]')).toBeFocused();
  await page.keyboard.press("Space");
  await expect(project.getByLabel("名前")).toHaveValue("ui");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(projectsUrl);
  await expect(opener(page, "new")).toBeFocused();

  await opener(page, PROJECT_A).focus();
  await page.keyboard.press("Enter");
  await expect(project.getByRole("heading", { name: "acme-web", exact: true })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(projectsUrl);
  await expect(opener(page, PROJECT_A)).toBeFocused();
});

test("プロジェクトの設定は見出しの「‹ プロジェクト」とブラウザーの「戻る」で一覧へ戻り、「キャンセル」を出さない（#776）", async ({ page }, testInfo) => {
  // URL から直に開いても、見出しから一覧へ戻れる
  await page.goto(settingsUrl);
  const project = projectPane(page);
  const heading = project.locator(".nd-pane-heading");
  await expect(heading).toHaveText("‹ プロジェクト/acme-web");
  await expect(button(page, "キャンセル")).toHaveCount(0);
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    await project.screenshot({ path: testInfo.outputPath(`project-settings-${colorScheme}.png`) });
  }
  expect(await smallTargets(page)).toEqual([]);
  expect(await noSideScroll(page)).toBe(true);
  await heading.getByRole("link", { name: "プロジェクト", exact: true }).click();
  await expect(page).toHaveURL(projectsUrl);
  await expect(opener(page, PROJECT_A)).toBeFocused();

  await opener(page, PROJECT_A).click();
  await expect(heading).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(projectsUrl);
  await expect(opener(page, PROJECT_A)).toBeFocused();
});

test("プロジェクトを作った後は、ブラウザーの「戻る」で作成の欄でなく一覧へ戻る（#776）", async ({ page }) => {
  await page.goto(projectsUrl);
  await opener(page, "new").click();
  const project = projectPane(page);
  await project.getByLabel("名前").fill("acme-new");
  await project.locator('[data-candidate="acme/ui"] input[type="radio"]').check();
  await button(page, "作成").click();
  await expect(project.locator("[data-created]")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(projectsUrl);
  await expect(opener(page, "new")).toBeVisible();
});

test("チームの GitHub との接続から GitHub へ移って App を入れ、戻ってリポジトリを選ぶと、導入が結ばれる", async ({ page }) => {
  // GitHub の代わり。App を入れる URL を開いたら、入れ終えたときと同じ戻り先へ返す
  await page.route("https://github.com/apps/**", (route) => {
    const state = new URL(route.request().url()).searchParams.get("state");
    return route.fulfill({ status: 302, headers: { location: `${DUMMY}/github/return?code=acme-code&installation_id=1001&setup_action=install&state=${state}` } });
  });
  await page.goto(`${DUMMY}/t/${TEAM_A}?item=github`);
  await button(page, "GitHub App インストール").click();
  const github = item(page, "github");
  await expect(github.locator('[data-link-installation="acme"] input')).toHaveCount(4);
  await expect(page).toHaveURL(`${DUMMY}/t/${TEAM_A}?item=github`);
  expect(await smallTargets(page)).toEqual([]);
  // 見本のチームは acme/web と acme/ui を結んであるので、その 2 件だけを選んで出す（#969）
  await expect(github.getByLabel("acme/ui")).toBeChecked();
  await expect(github.getByLabel("acme/api")).not.toBeChecked();
  await github.getByLabel("acme/api").check();
  // 選びかけのキャンセルは確かめずに閉じ、「入力に戻る」で同じ選びのまま開き直す（#1545）
  await button(page, "キャンセル").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await github.locator('[data-part="kept"]').getByRole("button", { name: "入力に戻る", exact: true }).click();
  await expect(github.getByLabel("acme/api")).toBeChecked();
  await button(page, "選んだリポジトリを接続").click();
  await expect(github.locator('[data-part="github-note"]')).toHaveText("GitHub App に接続しました");
});

test("プロジェクトを作る欄をメンバーが直に開くと、作る操作を出さずに持ち主に頼むよう案内する", async ({ page }) => {
  await page.goto(`${newUrl}&role=member`);
  await expect(projectPane(page).locator("[data-member]")).toHaveText("チームのオーナーに作成を依頼してください");
  await expect(button(page, "作成")).toHaveCount(0);
});

// R9 チーム（#28 の Task 19）。見本のチーム・席・招待（packages/contracts/src/operations/teams.ts）。
// 招待のリンクの見本の招待は、受ける前の teams.list に無いチーム（acme-guest-1）への招待
const INVITED_TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a020";
const INVITATION = "inv_01935b4e-7c2a-7d10-8f3e-00000000b201";
const teamUrl = `${DUMMY}/t/${TEAM_A}`;
const teamSection = (page: Page, name: string) => main(page).locator(`[data-section="${name}"]`);
const MANAGE = ["名前を変更", "招待してリンクをコピー", "削除", "プロジェクトから削除", "メンバーにする", "オーナーにする", "取り下げる", "受け入れる", "プロジェクトを作成"];

test("R9 を招待のリンクから開くと招待を受ける操作だけを出し、受けると invitation を外した R9 に移る", async ({ page }) => {
  await page.goto(`${DUMMY}/t/${INVITED_TEAM}?invitation=${INVITATION}`);
  await expect(button(page, "招待を承認")).toBeVisible();
  await expect(main(page).locator("[data-section]")).toHaveCount(0);
  await button(page, "招待を承認").click();

  await expect(page).toHaveURL(`${DUMMY}/t/${INVITED_TEAM}`);
  await expect(teamSection(page, "name")).toContainText("acme-guest-1");
  // 加わったチームをヘッダーで選べ、アカウントのメニューの「チーム」で開く。役割（メンバー）で出し分ける（#1558）
  await page.locator(".nd-teams > button").click();
  await page.locator(`.nd-teams [data-team="${INVITED_TEAM}"]`).click();
  await page.locator(".nd-account:visible > button").click();
  await page.locator(".nd-account:visible a", { hasText: "チーム" }).click();
  await expect(page).toHaveURL(`${DUMMY}/t/${INVITED_TEAM}`);
  await expect(teamSection(page, "name")).toContainText("acme-guest-1");
  for (const name of MANAGE) await expect(button(page, name)).toHaveCount(0);
});

test("R9 はメンバーに全員の席を出し、管理の操作を出さず、変えられるのはオーナーだけだと書く", async ({ page }) => {
  await page.goto(`${teamUrl}?item=members&role=member`);
  await expect(teamSection(page, "name")).toContainText("acme");
  await expect(teamSection(page, "seats").locator("[data-seat]")).toHaveCount(3);
  await expect(teamSection(page, "invitations").locator("[data-invitation]")).toHaveCount(2);
  for (const name of MANAGE) await expect(button(page, name)).toHaveCount(0);
  await expect(main(page).locator('[data-item="name"], [data-item="members"]').locator("input, select, textarea")).toHaveCount(0);
  await expect(main(page).locator('[data-part="owner-only"]')).toBeVisible();
});

test("R9 の持ち主は項目の中の欄で招き、1 つのボタンで招待のリンクを写し、招待の一覧に出す（#1545）", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto(`${teamUrl}?item=members`);
  await expect(teamSection(page, "invitations").locator("[data-invitation]")).toHaveCount(2);
  const invite = teamSection(page, "invitations").locator('[data-part="invite"]');
  await invite.getByLabel("メールアドレス").fill("invited-1@example.com");
  await invite.getByRole("button", { name: "招待してリンクをコピー", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(note(page)).toHaveText("招待しました。リンクをコピーしたので、相手に送ってください");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(new RegExp(`/t/${TEAM_A}\\?invitation=inv_`));
  await expect(teamSection(page, "invitations").locator("[data-invitation]")).toHaveCount(3);
  await expect(teamSection(page, "invitations")).toContainText("invited-1@example.com");
  expect(await smallTargets(page)).toEqual([]);
});

// 設定の「チーム」の一番上のチームの切り替えと、ヘッダーとのそろえ方（#684）
const picker = (page: Page) => main(page).locator('[data-part="team-select"]');
const headerTeams = (page: Page) => page.locator(".nd-teams");

test("R9 は 2 つのチームを設定の中で切り替え、開いている項目を保つ。選んだチームをヘッダーとそろえ、「すべてのチーム」のときはヘッダーを替えない", async ({ page }) => {
  await page.goto(`${teamUrl}?item=members`);
  await expect(picker(page).locator(".nd-menu-button")).toHaveText("acmeオーナー");
  await picker(page).locator(".nd-menu-button").click();
  await expect(picker(page).locator("[data-team]")).toHaveText(["acmeオーナー", "acme-labオーナー"]);
  await picker(page).locator(`[data-team="${TEAM_B}"]`).click();
  await expect(page).toHaveURL(`${DUMMY}/t/${TEAM_B}?item=members`);
  await expect(picker(page).locator(".nd-menu-button")).toHaveText("acme-labオーナー");
  await expect(main(page).locator('[data-item="members"] > button')).toHaveAttribute("aria-expanded", "true");
  // ヘッダーは「すべてのチーム」のまま。スマートフォンの幅では短い名前で出す（#1270）
  await expect(headerTeams(page).locator(".nd-menu-button")).toHaveText(page.viewportSize()!.width < 640 ? "全チーム" : "すべてのチーム");

  // ヘッダーで選ぶと、設定もそのチームへ移る
  await headerTeams(page).locator(".nd-menu-button").click();
  await headerTeams(page).locator(`[data-team="${TEAM_A}"]`).click();
  await expect(page).toHaveURL(`${DUMMY}/t/${TEAM_A}?item=members`);
  await expect(picker(page).locator(".nd-menu-button")).toHaveText("acmeオーナー");

  // ヘッダーでチームを選んでいれば、設定で替えるとヘッダーも替わる
  await picker(page).locator(".nd-menu-button").click();
  await picker(page).locator(`[data-team="${TEAM_B}"]`).click();
  await expect(page).toHaveURL(`${DUMMY}/t/${TEAM_B}?item=members`);
  await expect(headerTeams(page).locator(".nd-menu-button")).toHaveText("acme-lab");
  expect(await smallTargets(page)).toEqual([]);
});

test("R9 で書きかけのままチームを切り替えると確かめずに移り、知らせの「入力に戻る」で元のチームの書きかけへ戻る（#1545）", async ({ page }) => {
  await page.goto(`${teamUrl}?item=name`);
  const name = () => main(page).locator('[data-section="name"]:visible input');
  await name().fill("acme-renamed");
  await picker(page).locator(".nd-menu-button:visible").click();
  await picker(page).locator(`[data-team="${TEAM_B}"]:visible`).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page).toHaveURL(`${DUMMY}/t/${TEAM_B}?item=name`);
  // 切り替えた先は、そのチームを読み直した欄で、書きかけは入っていない
  await expect(name()).not.toHaveValue("acme-renamed");
  const kept = main(page).locator('[data-part="kept"]:visible');
  await expect(kept).toContainText("前のチームの書きかけの入力");
  await kept.getByRole("button", { name: "入力に戻る", exact: true }).click();
  await expect(page).toHaveURL(`${DUMMY}/t/${TEAM_A}?item=name`);
  await expect(name()).toHaveValue("acme-renamed");
  await expect(main(page).locator('[data-part="kept"]')).toHaveCount(0);
});

// 席のあるチームが 1 つだけで、名前が長い利用者。作り物の API から返す
const LONG_NAME = `acme-${"long".repeat(20)}`;
const ONE_TEAM = { team_id: TEAM_A, name: LONG_NAME, my_role: "owner" };

test("R9 はチームが 1 つでも名前と役割と「チームを作る」を出し、幅 390 px でも名前を切らずに出す", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op) =>
      op === "teams.list"
        ? { status: 200, json: [listOf([ONE_TEAM])] }
        : op === "teams.get"
          ? { status: 200, json: [{ ok: true, item: { team_id: TEAM_A, name: LONG_NAME, version: 1, created_at: "2026-01-01T00:00:00.000Z" } }] }
          : undefined,
  });
  await signIn(page, `/t/${TEAM_A}?item=members`);
  // 読み終わると、読み込み中に出した切り替えを描き直すので、読み終えてから測る
  await expect(main(page).locator('[data-state="rows"]').first()).toBeVisible();
  const current = picker(page).locator(".nd-menu-button");
  await expect(current).toHaveText(`${LONG_NAME}オーナー`);
  // 名前は折り返して、はみ出さずに読める。見えてから測る（見えない要素の幅は 0 で、測っても確かめにならない）
  const text = current.locator(".nd-menu-text");
  await expect(text).toBeVisible();
  expect(await text.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await current.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThanOrEqual(390);
  await current.click();
  await expect(picker(page).locator("[data-team]")).toHaveText([`${LONG_NAME}オーナー`]);
  await expect(picker(page).getByRole("button", { name: "チームを作成", exact: true })).toBeVisible();
  await expect(picker(page).getByRole("button", { name: "すべてのチーム" })).toHaveCount(0);
});

// 設定の「チーム」の利用量と上限・監査ログ（旧 R12・R13。#28 の受け入れ条件 18）。見本のチームの値
// （packages/contracts/src/operations/usage.ts・delegations.ts）
const usageUrl = `${DUMMY}/t/${TEAM_A}?item=usage`;
const auditUrl = `${DUMMY}/t/${TEAM_A}?item=audit`;

test("利用量と上限で月間上限額を今月の使った額より小さくして保存しようとすると、確認のダイアログを出してから保存する", async ({ page }) => {
  test.skip(unserved("usage.get"), "サーバーの側ができるまで出さない（#29）");
  await page.goto(usageUrl);
  await expect(teamSection(page, "usage")).toContainText("$123.45");
  await main(page).getByLabel("月間上限額", { exact: true }).fill("100");
  await button(page, "上限額を保存する").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("サービスが費用を払う実行を、今月はこの後始められなくなります");
  // 「やめる」なら保存しない
  await dialog.getByRole("button", { name: "キャンセル", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(note(page)).toHaveCount(0);

  await button(page, "上限額を保存する").click();
  await page.getByRole("dialog").getByRole("button", { name: "保存する", exact: true }).click();
  await expect(note(page)).toHaveText("上限額を保存しました");
  await expect(main(page).locator('[data-part="cap"]')).toContainText("$100.00");
  expect(await smallTargets(page)).toEqual([]);
});

test("利用量と上限で使った額以上の上限額は、確認のダイアログなしで保存する", async ({ page }) => {
  test.skip(unserved("usage.get"), "サーバーの側ができるまで出さない（#29）");
  await page.goto(usageUrl);
  await main(page).getByLabel("月間上限額", { exact: true }).fill("200");
  await button(page, "上限額を保存する").click();
  await expect(note(page)).toHaveText("上限額を保存しました");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("利用量と上限のメンバーには変える操作を出さず、読む項目は出す", async ({ page }) => {
  test.skip(unserved("usage.get"), "サーバーの側ができるまで出さない（#29）");
  await page.goto(`${usageUrl}&role=member`);
  await expect(teamSection(page, "usage")).toContainText("$123.45");
  await expect(button(page, "上限額を保存する")).toHaveCount(0);
  await expect(main(page).getByLabel("月間上限額", { exact: true })).toHaveCount(0);
});

test("設定に、実行の場所の項目と、サーバーの側の無い項目（委任・利用量と上限）を出さない（#958）", async ({ page }) => {
  await page.goto(`${DUMMY}/me?item=delegations`);
  await expect(main(page).locator('[data-item="profile"]')).toBeVisible();
  await expect(main(page).locator('[data-item="delegations"]')).toHaveCount(0);
  await page.goto(usageUrl);
  // 選べる実行の場所が自分のマシンだけの間は、項目を出さない（web-routes.md の「やめるルート」）。
  // 持ち主には「チームを消す」（#131）を足した 7 項目を出す
  await expect(main(page).locator("[data-item]")).toHaveCount(7);
  await expect(main(page).locator('[data-item="delete"]')).toHaveCount(1);
  await expect(main(page).locator('[data-item="usage"]')).toHaveCount(0);
  await expect(main(page).locator('[data-item="execution"]')).toHaveCount(0);
});

test("監査ログは記録の項目を出し、メンバーには自分と、自分の委任と、自分のミッションのセッションの AI の記録だけを出して主体の絞り込みを出さない", async ({ page }) => {
  await page.goto(auditUrl);
  await expect(main(page).locator("[data-record]")).toHaveCount(5);
  await expect(main(page).locator("[data-record]").first()).toContainText("acme のミッションのセッション S12 の AI");
  await expect(main(page).getByLabel("実行者")).toBeVisible();
  await page.goto(`${auditUrl}&role=member`);
  await expect(main(page).locator("[data-record]")).toHaveCount(3);
  await expect(main(page).getByLabel("実行者")).toHaveCount(0);
  await expect(main(page).getByLabel("操作元")).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);
});

// 設定の 3 つの区分の項目をすべて開き、中身の左端が項目名の左端にそろい、中身がはみ出さないことを確かめる（#685）。
// 幅は、この project の幅と 390 px
const SETTINGS_TABS = [`${DUMMY}/me`, `${DUMMY}/me/machines`, teamUrl];

// 開いた項目の、項目名と中身の左端の差と、中身の左右からはみ出した要素。中で横に流す欄（overflow が visible でない）の中は数えない
function measureOpenItem(id: string) {
  const row = document.querySelector(`main [data-item="${id}"]`)!;
  const name = row.querySelector(".nd-settings-name")!.getBoundingClientRect();
  const body = row.querySelector(".nd-settings-body")!;
  const box = body.getBoundingClientRect();
  const style = getComputedStyle(body);
  const left = box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
  const right = box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight);
  const clipped = (el: Element) => {
    for (let at = el.parentElement; at !== null && at !== body; at = at.parentElement) if (getComputedStyle(at).overflowX !== "visible") return true;
    return false;
  };
  const outside = [...body.querySelectorAll("*")]
    .filter((el) => {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1 || clipped(el)) return false;
      return rect.left < left - 1 || rect.right > right + 1;
    })
    .map((el) => `${el.tagName.toLowerCase()}.${el.className}`);
  return { gap: Math.abs(left - name.left), outside };
}

// 1 件で項目を順に開くので、区分と幅ごとに分けて短く保つ（#879）
for (const url of SETTINGS_TABS) {
  for (const narrow of [false, true]) {
    const at = `${new URL(url).pathname}・${narrow ? "390 px" : "この project の幅"}`;
    test(`設定の区分で、開いた項目の中身の左端が項目名にそろい、中身もボタンと見出しの文言もはみ出さず、横のスクロールが出ない（${at}。#685・#690）`, async ({ page }) => {
      const size = page.viewportSize()!;
      const width = narrow ? 390 : size.width;
      await page.setViewportSize({ width, height: size.height });
      await page.goto(url);
      await expect(main(page).locator("[data-item]").first()).toBeVisible();
      const ids = await main(page).locator("[data-item]").evaluateAll((rows) => rows.filter((row) => row.querySelector(".nd-settings-body") !== null).map((row) => row.getAttribute("data-item")!));
      for (const id of ids) {
        await page.goto(`${url}?item=${id}`);
        const body = main(page).locator(`[data-item="${id}"] .nd-settings-body`);
        await expect(body).toBeVisible();
        // 読み込み中の印は回って外接の四角が広がるので、読み終えてから測る
        await expect(body.locator(".nd-spinner")).toHaveCount(0);
        const measured = await page.evaluate(measureOpenItem, id);
        expect({ width, url, id, ...measured, gap: measured.gap <= 1 }).toEqual({ width, url, id, gap: true, outside: [] });
        expect({ width, url, id, labels: await overflowingLabels(page) }).toEqual({ width, url, id, labels: [] });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${width} ${url} ${id}`).toBe(true);
      }
    });
  }
}

// 開いた項目の見出しの帯と中身のカード（#709）。描いた色から、帯の背景・閉じた見出しの背景・カードの枠と背景・開閉の印の向き・
// 帯とカードの上の文字の対比を測る
function measureAccordion(id: string) {
  const luminance = (rgb: string) => {
    const [r, g, b] = (rgb.match(/\d+(\.\d+)?/g) ?? []).slice(0, 3).map((v) => Number(v) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const contrast = (a: string, b: string) => {
    const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
    return Math.round(((light! + 0.05) / (dark! + 0.05)) * 100) / 100;
  };
  // 変数の値を色に解いて比べる
  const resolve = (value: string) => {
    const probe = document.createElement("span");
    probe.style.color = value;
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  };
  const row = document.querySelector(`main [data-item="${id}"]`)!;
  const head = row.querySelector(".nd-settings-head")!;
  const body = row.querySelector(".nd-settings-body")!;
  const card = getComputedStyle(row);
  const band = getComputedStyle(head).backgroundColor;
  const closed = [...document.querySelectorAll('main .nd-settings-head[aria-expanded="false"]')].map((el) => getComputedStyle(el).backgroundColor);
  const texts = [...head.querySelectorAll("strong, small")].map((el) => contrast(getComputedStyle(el).color, band));
  const bodyTexts = [...body.querySelectorAll("p, label, dt, dd, li, strong")]
    .filter((el) => el.checkVisibility() && getComputedStyle(el).backgroundColor === "rgba(0, 0, 0, 0)")
    .map((el) => contrast(getComputedStyle(el).color, card.backgroundColor));
  return {
    band: band === resolve("var(--color-primary-soft)"),
    closedTransparent: closed.every((c) => c === "rgba(0, 0, 0, 0)"),
    cardBorder: card.borderTopColor === resolve("var(--color-border)") && parseFloat(card.borderTopLeftRadius) > 0,
    cardSurface: card.backgroundColor === resolve("var(--color-surface)"),
    chevronOpen: getComputedStyle(head, "::after").transform,
    chevronClosed: [...document.querySelectorAll('main .nd-settings-head[aria-expanded="false"]')].map((el) => getComputedStyle(el, "::after").transform)[0],
    lowText: [...texts, ...bodyTexts].filter((ratio) => ratio < 4.5),
  };
}

test("設定の開いた項目は、見出しの帯に色が付き、中身は枠と角丸のカードになり、明暗の両方で文字の対比が AA を満たし、崩れない（#709）", async ({ page }) => {
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    for (const url of SETTINGS_TABS) {
      await page.goto(url);
      const first = main(page).locator("[data-item]").first();
      await expect(first).toBeVisible();
      const id = (await first.getAttribute("data-item"))!;
      const head = first.locator(".nd-settings-head");
      await expect(head).toHaveAttribute("aria-expanded", "false");
      await head.click();
      await expect(head).toHaveAttribute("aria-expanded", "true");
      await expect(first.locator(".nd-settings-body .nd-spinner")).toHaveCount(0);
      // ホバーの色の移りを待たずに測るため、ポインターを見出しの外へ出す
      await page.mouse.move(0, 0);
      const measured = await page.evaluate(measureAccordion, id);
      const label = `${colorScheme} ${url}`;
      expect({ label, ...measured, chevron: measured.chevronOpen !== measured.chevronClosed }).toEqual({
        label,
        band: true,
        closedTransparent: true,
        cardBorder: true,
        cardSurface: true,
        chevronOpen: measured.chevronOpen,
        chevronClosed: measured.chevronClosed,
        chevron: true,
        lowText: [],
      });
      expect(await overflowingLabels(page), label).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), label).toBe(true);
      // もう一度押すと閉じ、帯の色が消える
      await head.click();
      await expect(head).toHaveAttribute("aria-expanded", "false");
    }
  }
});

// メールアドレスの長いサインイン方法を 2 つ持つ利用者で、本番の配信の R14 を開く（#757）
async function openMeWithLongEmails(page: Page): Promise<void> {
  const login = (idp: string, is_current: boolean) => ({ idp, subject: `acme-${idp}`, account_label: `operations.${"long".repeat(6)}.${idp}@example.com`, is_current, bound_auth_time: CREATED_AT, delete_pending: false });
  const item = { user_id: USER_ID, display_name: "acme", locale: "ja", conversation_language: "ja", time_zone: "Asia/Tokyo", color_theme: "standard", created_at: CREATED_AT, logins: [login("google", true), login("github", false)], version: 1 };
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op) => (op === "users.get" ? { status: 200, json: [{ ok: true, item }] } : undefined),
  });
  await signIn(page, "/me");
  await expect(main(page).locator('[data-item="logins"]')).toBeVisible();
}

test("R14 は、長いメールアドレスが 2 つあっても「設定済み」を 1 行で出し、「サインアウト」の左端を一覧の左端にそろえる（#757）", async ({ page }) => {
  await openMeWithLongEmails(page);
  const state = main(page).locator('[data-item="logins"] [data-part="item-state"]');
  await expect(state).toHaveText("設定済み");
  // 描いた文字の行の数
  const lines = await state.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
  });
  expect(lines).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  const list = (await main(page).locator(".nd-settings-items").boundingBox())!;
  const signout = (await button(page, "サインアウト").boundingBox())!;
  expect(signout.x).toBe(list.x);
});

test("古い版の知らせが出ても、折り返して高くなっても、送っても、知らせと左ペインの上端が、上端に固定したヘッダーの下端にそろう（#757・#760）", async ({ page }) => {
  test.skip(page.viewportSize()!.width < 640, "左ペインを横に並べる幅だけで見る");
  const edges = () =>
    page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
      const notice = box(".nd-update");
      // パネルの配置（640 px 以上）では、知らせは組のタブの列のすぐ下から始まる。タブの列と、タブの列を持たないサイドバーの上端は、ヘッダーの下端にそろう
      const strip = box(".nd-panels .dv-groupview:has(.nd-body) > .dv-tabs-and-actions-container");
      const top = strip?.bottom ?? box(".nd-header")!.bottom;
      return {
        noticeTop: notice?.top ?? top,
        noticeHeight: notice?.height ?? 0,
        headerTop: box(".nd-header")!.top,
        headerBottom: top,
        stripGap: strip === undefined ? 0 : strip.top - box(".nd-header")!.bottom,
        sideGap: box(".nd-side")!.top - box(".nd-header")!.bottom,
        sideBottom: box(".nd-side")!.bottom,
        bar: box(".nd-bar")!.top,
      };
    });
  const expectJoined = async () => {
    await expect.poll(async () => ((e) => [e.headerTop, e.stripGap, e.noticeTop - e.headerBottom, e.sideGap, e.sideBottom - e.bar].map(Math.round))(await edges())).toEqual([0, 0, 0, 0, 0]);
  };
  await openMeWithLongEmails(page);
  await expectJoined();

  await stubUpdateWaiting(page);
  // この版では読めない応答を返す
  await page.route("https://api.example.com/v1/allowed_domains/list", (route) =>
    route.request().method() === "OPTIONS" ? route.fallback() : route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, json: [{ unexpected: true }] }),
  );
  await page.reload();
  await expect(page.locator(".nd-update")).toBeVisible();
  await expectJoined();
  const { noticeHeight } = await edges();
  // 文が長いときと同じく、知らせを折り返させる
  await page.locator(".nd-update > span").first().evaluate((el) => (el.textContent = "長い知らせ".repeat(60)));
  await expectJoined();
  expect((await edges()).noticeHeight).toBeGreaterThan(noticeHeight);
  // 本文の列で上に留めるものが使う高さも、折り返した後の高さに変わる
  const passed = () => page.evaluate(() => parseFloat(document.documentElement.style.getPropertyValue("--nd-update-height")));
  await expect.poll(async () => Math.abs((await passed()) - (await edges()).noticeHeight)).toBeLessThan(1);
  await page.evaluate(() => (document.querySelector(".nd-panels .nd-body") ?? window).scrollTo(0, (document.querySelector(".nd-panels .nd-body") ?? document.documentElement).scrollHeight));
  await expectJoined();
});

// 長い名前のリポジトリでも、横にはみ出さないことを確かめる（#860）。幅は project の 360・768・1280 px
test("共有文書の置き場は、非公開のリポジトリだけを、GitHub で読める人の数を見てから決め、外せる。はみ出さない（#860）", async ({ page }) => {
  const place = `acme/${"shared-documents-".repeat(4)}a`;
  const project = { project_id: PROJECT_A, team_id: TEAM_A, name: "acme-web", version: 1, transfer: null, running_sessions: 0, shared_document_repository: null as string | null, cloud_federation: null };
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op, request) => {
      const reply = (result: unknown) => ({ status: 200, json: [result] });
      const item = (request.postDataJSON() as Record<string, unknown>[])[0]!;
      if (op === "projects.get") return reply({ ok: true, item: project });
      if (op === "github_installations.list") {
        return reply(listOf([{ installation_id: 1001, team_id: TEAM_A, account: "acme", state: "active", repositories: ["acme/web", "acme/open", place], private_repositories: ["acme/web", place], readers: item["readers_of"] === undefined ? null : 12 }]));
      }
      if (op !== "shared_document_places.update") return undefined;
      project.shared_document_repository = item["github_repo"] as string | null;
      project.version += 1;
      return reply({ ok: true, item: { project_id: PROJECT_A, version: project.version } });
    },
  });
  await signIn(page, `/p/${PROJECT_A}/settings`);
  const section = main(page).locator('[data-item="shared-documents"]');
  const fits = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await section.evaluate((el) => [...el.querySelectorAll("*")].filter((e) => e.getBoundingClientRect().right > el.getBoundingClientRect().right + 1).map((e) => e.outerHTML.slice(0, 120)))).toEqual([]);
    expect(await overflowingLabels(page)).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);
  };
  await section.getByRole("button", { name: "共有文書の置き場を選ぶ", exact: true }).click();
  await expect(section.getByRole("radio", { name: "acme/open" })).toBeDisabled();
  await expect(section.getByRole("radio", { name: "acme/web" })).toBeDisabled();
  await section.getByRole("radio", { name: place }).check();
  await expect(section.locator('[data-part="readers"]')).toContainText("12 人");
  await fits();
  await section.getByRole("button", { name: "このリポジトリを使用", exact: true }).click();
  // 選ぶ欄は閉じ、結果を行のすぐ下に出す。項目を開くと、今の値と、設定を削除するボタンがある
  await expect(section.locator('[data-save-result]')).toContainText("共有文書の置き場を設定しました");
  await expect(section.locator(".nd-settings-name small")).toHaveText(place);
  await section.locator(".nd-settings-head").click();
  await expect(section.locator('[data-part="place"]')).toHaveText(place);
  await fits();
  await section.getByRole("button", { name: "設定を削除", exact: true }).click();
  await expect(section.locator('[data-part="place"]')).toHaveText("設定されていません");
});

// 長い名前でも横にはみ出さないことを確かめる（#1064）。幅は project の 360・768・1280 px
test("共有文書の置き場は、作成とサブの追加で選べず、断られた理由も出す。はみ出さない（#1064）", async ({ page }) => {
  const long = `acme/${"shared-documents-".repeat(4)}a`;
  const placed = [long];
  await stubNetwork(page, {
    loginReady: true,
    finishLogin: true,
    samples: true,
    answer: (op) => {
      const reply = (result: unknown) => ({ status: 200, json: [result] });
      if (op === "projects.list") return reply(listOf(placed.map((repo, i) => ({ project_id: i === 0 ? PROJECT_A : `${PROJECT_A.slice(0, -1)}9`, team_id: TEAM_A, name: `acme-web-${"long-".repeat(8)}${i}`, shared_document_repository: repo }))));
      if (op === "github_installations.list") {
        return reply(listOf([{ installation_id: 1001, team_id: TEAM_A, account: "acme", state: "active", repositories: ["acme/open", "acme/later", long], private_repositories: [], readers: null }]));
      }
      if (op !== "projects.create") return undefined;
      placed.push("acme/later");
      return reply({ ok: false, status: 409, reason: "repository_is_document_place" });
    },
  });
  const fits = async () => {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await overflowingLabels(page)).toEqual([]);
    expect(await smallTargets(page)).toEqual([]);
  };
  await signIn(page, `/projects?team=${TEAM_A}&new=1`);
  const candidate = (repo: string) => main(page).locator(`[data-candidate="${repo}"]`);
  await expect(candidate(long).getByRole("radio")).toBeDisabled();
  await expect(candidate(long).getByRole("checkbox")).toBeDisabled();
  await fits();
  await main(page).getByRole("textbox", { name: "名前" }).fill("acme-new");
  await candidate("acme/later").getByRole("radio").check();
  await button(page, "作成").click();
  const alert = main(page).getByRole("alert");
  await expect(alert).toContainText("「acme/later」は acme-web-");
  await fits();
  await alert.getByRole("link").click();
  const add = main(page).locator('[data-item="repositories"] [data-part="add"]');
  await main(page).getByRole("button", { name: "リポジトリを追加", exact: true }).click();
  await expect(add.locator(`[data-candidate="${long}"]`)).toHaveAttribute("aria-disabled", "true");
  await fits();
});

test("R9 の持ち主は、プロジェクトが残るチームを消せず、残るプロジェクトと先にすることを出す（#131）", async ({ page }) => {
  await page.goto(`${DUMMY}/t/${TEAM_B}?item=delete`);
  const section = main(page).locator('[data-section="delete-team"]');
  await expect(section.locator('[data-part="delete-blocked"]')).toContainText("先に永久にアーカイブするか、別のチームへ移管してください");
  await expect(section.getByRole("button", { name: "チームを消す", exact: true })).toBeDisabled();
});

test("R9 のメンバーには、チームを消す項目を出さない（#131）", async ({ page }) => {
  await page.goto(`${DUMMY}/t/${TEAM_B}?item=delete&role=member`);
  await expect(main(page).locator('[data-item="audit"]')).toBeVisible();
  await expect(main(page).locator('[data-item="delete"]')).toHaveCount(0);
  await expect(main(page).locator('[data-section="delete-team"]')).toHaveCount(0);
});
