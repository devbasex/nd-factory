import { expect, type Page, test } from "@playwright/test";
import { resetDevice } from "./support/combos.ts";
import { smallTargets } from "./support/measure.ts";

// 設定の画面を、生成したサンプルのダミーで通して確かめる。R14 自分の設定（#28 の受け入れ条件 16）。
// empty の見本は、呼び名が未設定でサインインの手段が 1 つだけの利用者（packages/contracts/src/operations/users.ts）

const DUMMY = "http://localhost:4174";

const main = (page: Page) => page.locator("main");
const button = (page: Page, name: string) => main(page).getByRole("button", { name, exact: true });

test.beforeEach(async ({ page }) => {
  await resetDevice(page);
});

test("R14 は、つなぐアカウントを確認のダイアログで出し、「つなぐ」を押したときだけ結ぶ", async ({ page }) => {
  await page.goto(`${DUMMY}/me?scenario=empty`);
  // 最後の 1 つの手段には「外す」を出さない
  const google = main(page).locator('[data-login="google"]');
  await expect(google).toContainText("ops@example.com");
  await expect(google.getByRole("button", { name: "外す" })).toHaveCount(0);

  // IdP から戻った後の確認のダイアログ。「やめる」なら結ばない
  await button(page, "GitHub をつなぐ").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("ops@example.com");
  await dialog.getByRole("button", { name: "やめる", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(main(page).locator('[data-part="link-note"]')).toHaveCount(0);

  // 読み込み直しても、確認のダイアログを出し直す
  await button(page, "GitHub をつなぐ").click();
  await expect(page.getByRole("dialog")).toContainText("ops@example.com");
  await page.reload();
  await expect(page.getByRole("dialog")).toContainText("ops@example.com");
  await page.getByRole("dialog").getByRole("button", { name: "つなぐ", exact: true }).click();
  await expect(main(page).locator('[data-part="link-note"]')).toHaveText("サインインの手段をつなぎました");
  expect(await smallTargets(page)).toEqual([]);
});

test("R14 のマシンの登録は、コマンドを 1 つ出し、閉じた後の画面に出さない（#619）", async ({ page }) => {
  await page.goto(`${DUMMY}/me`);
  const section = page.locator('main [data-part="local-machines"]');
  await section.getByRole("button", { name: "マシンを登録", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator('[data-step="waiting"]')).toContainText("nd-runtime setup");
  const command = (await dialog.locator("pre code").textContent()) ?? "";
  expect(command).not.toBe("");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.content()).not.toContain(command);
});

test("R14 の手元のマシンの前の手順の登録は 3 つの手順で token を 1 度だけ出し、閉じた後の画面に出さない", async ({ page }) => {
  await page.goto(`${DUMMY}/me`);
  const section = page.locator('main [data-part="local-machines"]');
  await expect(section.locator("[data-machine]")).toHaveCount(3);
  await section.getByRole("button", { name: "マシンを登録", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "前の手順で登録する", exact: true }).click();
  await expect(dialog.locator('[data-step="1"]')).toContainText("SHA-256");
  expect(await smallTargets(page)).toEqual([]);
  await dialog.getByRole("button", { name: "次へ", exact: true }).click();
  await dialog.getByLabel("フィンガープリント").fill("SHA256:example");
  await dialog.getByLabel("マシンの名前").fill("acme-pc");
  await dialog.getByRole("button", { name: "登録の token を発行", exact: true }).click();
  const token = (await dialog.locator('[data-part="token"]').textContent()) ?? "";
  expect(token).not.toBe("");
  await expect(dialog).toContainText("nd-runtime register");
  await expect(dialog).toContainText("ND_RUNTIME_NO_RELAY");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
  await dialog.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await page.content()).not.toContain(token);
});

test("R14 の通知先は、危険の説明を先に出してから、足すときと一覧で詳しい内容を出すかを選べる（#606）", async ({ page }) => {
  await page.goto(`${DUMMY}/me`);
  const section = page.locator('main [data-part="notification-targets"]');
  await expect(section.locator("[data-target]")).toHaveCount(2);
  const dialog = page.getByRole("dialog");
  const risk = /プロジェクトの名前と課題の題が通知の文に入ります。ロック画面や Slack のプレビューを見た人にも読まれます/;

  // 足す: 説明が選ぶ欄より前にあり、既定は切。キーボードだけでも選べる
  await section.getByRole("button", { name: "Slack を足す", exact: true }).click();
  const choice = dialog.getByRole("checkbox", { name: "詳しい内容を出す", exact: true });
  await expect(choice).not.toBeChecked();
  await expect(choice).toHaveAccessibleDescription(risk);
  expect((await dialog.getByText(risk).boundingBox())!.y).toBeLessThan((await choice.boundingBox())!.y);
  await dialog.getByRole("button", { name: "やめる", exact: true }).focus();
  await page.keyboard.press("Shift+Tab");
  await expect(choice).toBeFocused();
  await page.keyboard.press("Space");
  await expect(choice).toBeChecked();
  expect(await smallTargets(page)).toEqual([]);
  await dialog.getByLabel("Slack の Incoming Webhook の URL").fill(["https://hooks.slack.com", "services", "TACME", "BACME", "acme".repeat(5)].join("/"));
  const sent = page.waitForFunction(() => document.querySelectorAll('[data-part="notification-targets"] [data-target]').length === 3);
  await dialog.getByRole("button", { name: "足す", exact: true }).click();
  await sent;

  // 一覧: 出す前にだけ確かめ、「やめる」なら変えない
  const [device, slack] = [section.locator("[data-target]").filter({ hasText: "ab01" }), section.locator("[data-target]").filter({ hasText: "ab02" })];
  const show = device.getByRole("button", { name: "詳しい内容を出す", exact: true });
  await show.click();
  await expect(dialog).toContainText(risk);
  await dialog.getByRole("button", { name: "やめる", exact: true }).click();
  await expect(show).toBeVisible();
  await show.click();
  await dialog.getByRole("button", { name: "詳しい内容を出す", exact: true }).click();
  await expect(section).toContainText("次の通知から、詳しい内容を出します");
  await expect(device.getByRole("button", { name: "詳しい内容を出さない", exact: true })).toBeVisible();
  await slack.getByRole("button", { name: "詳しい内容を出さない", exact: true }).click();
  await expect(section).toContainText("次の通知から、詳しい内容を出しません");
  await expect(slack.getByRole("button", { name: "詳しい内容を出す", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect(await smallTargets(page)).toEqual([]);
});

test("R14 の委任の発行のダイアログは token を 1 度だけ出し、閉じた後の画面に出さない", async ({ page }) => {
  await page.goto(`${DUMMY}/me`);
  await expect(main(page).locator("[data-delegation]").first()).toBeVisible();
  await button(page, "委任を発行する").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("クライアントの名前").fill("acme-ci");
  await dialog.getByRole("checkbox").first().check();
  await dialog.getByRole("button", { name: "発行する", exact: true }).click();

  const issued = page.getByRole("dialog");
  await expect(issued.locator('[data-part="token"]')).toHaveText("example-delegation-token-1");
  await issued.getByRole("button", { name: "閉じる", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("example-delegation-token-1")).toHaveCount(0);
  await expect(main(page).locator('[data-part="token"]')).toHaveCount(0);
});

test("R14 で今サインインしている手段を外すと、確認の後にサインインの画面へ移る", async ({ page }) => {
  await page.goto(`${DUMMY}/me`);
  const google = main(page).locator('[data-login="google"]');
  await expect(google).toContainText("ops@example.com");
  await google.getByRole("button", { name: "外す", exact: true }).click();

  // 「やめる」なら外さず、R14 に留まる
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("この端末からサインアウトします");
  await dialog.getByRole("button", { name: "やめる", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(`${DUMMY}/me`);

  await google.getByRole("button", { name: "外す", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "外す", exact: true }).click();
  await expect(page).toHaveURL(`${DUMMY}/signin`);
  await expect(page.getByRole("button", { name: "Google でサインイン", exact: true })).toBeVisible();
});

// R8 プロジェクトの設定・R10 プロジェクトを作る（#28 の受け入れ条件 20）。見本のプロジェクトとチーム
// （packages/contracts/src/operations/projects.ts・teams.ts）
const PROJECT_A = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const TEAM_A = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const TEAM_B = "team_01935b4e-7c2a-7d10-8f3e-00000000a002";
const settingsUrl = `${DUMMY}/p/${PROJECT_A}/settings`;
const assignment = (page: Page) => main(page).locator('[data-section="assignment"]');

for (const [reason, text] of [
  ["project_transfer_in_progress", "プロジェクトの割り当てを移している途中です"],
  ["credential_rotation_in_progress", "資格情報を差し替えている途中です"],
] as const) {
  test(`R8 で割り当てを移すが 409 ${reason} を受けると、理由の文言を出し、確定しない`, async ({ page }) => {
    await page.goto(`${settingsUrl}?failure=${reason}`);
    await assignment(page).getByLabel("移す先のチーム").selectOption(TEAM_B);
    await assignment(page).getByRole("button", { name: "移す", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("終わっていないスプリント 2 件を取り消します");
    await dialog.getByRole("button", { name: "移す", exact: true }).click();
    await expect(main(page).getByRole("alert")).toHaveText(text);
    // 確定していないので、移す先は無いままで、もう一度移せる
    await expect(assignment(page)).toContainText("移していません");
    await expect(assignment(page).getByRole("button", { name: "移す", exact: true })).toBeEnabled();
    await expect(assignment(page).getByRole("button", { name: "取り下げる", exact: true })).toHaveCount(0);
  });
}

test("R8 で割り当てを移すと、移す先と状態を出し、取り下げるを出す", async ({ page }) => {
  await page.goto(settingsUrl);
  await expect(assignment(page)).toContainText("acme");
  await assignment(page).getByLabel("移す先のチーム").selectOption(TEAM_B);
  await assignment(page).getByRole("button", { name: "移す", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "移す", exact: true }).click();
  await expect(main(page).locator('[data-part="note"]')).toHaveText("割り当てを移し始めました");
  await expect(assignment(page)).toContainText("acme-lab");
  await expect(assignment(page)).toContainText("止めている途中");
  await expect(assignment(page).getByRole("button", { name: "取り下げる", exact: true })).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);
});

test("R8 はメンバーに操作を出さず、読む項目だけを出す", async ({ page }) => {
  await page.goto(`${settingsUrl}?role=member`);
  await expect(main(page).locator('[data-section="name"]')).toContainText("acme-web");
  await expect(main(page).locator('[data-section="repositories"] [data-repository]')).toHaveCount(2);
  await expect(assignment(page)).toContainText("移していません");
  await expect(main(page).locator("button, select, input, textarea")).toHaveCount(0);
});

test("R10 で主のリポジトリを選ばずに作ると理由を出し、選んで作るとプロジェクトの設定へ移る", async ({ page }) => {
  await page.goto(`${DUMMY}/t/${TEAM_A}/projects/new`);
  await main(page).getByLabel("名前").fill("acme-new");
  await main(page).locator('[data-candidate="acme/ui"] input[type="checkbox"]').check();
  await button(page, "作る").click();
  await expect(main(page).locator('[data-field-error="primary_repository"]')).toHaveText("主のリポジトリを 1 つ選んでください");
  await expect(page).toHaveURL(`${DUMMY}/t/${TEAM_A}/projects/new`);

  await main(page).locator('[data-candidate="acme/web"] input[type="radio"]').check();
  await button(page, "作る").click();
  await expect(page).toHaveURL(/\/p\/prj_[^/]+\/settings$/);
  await expect(main(page).locator("[data-created]")).toHaveText("プロジェクトを作りました");
  await expect(main(page).locator('[data-section="name"] input')).toHaveValue("acme-new-1");
});

test("R10 から GitHub へ移って App を入れ、R10 へ戻ってリポジトリを選ぶと、導入が結ばれる", async ({ page }) => {
  // GitHub の代わり。App を入れる URL を開いたら、入れ終えたときと同じ戻り先へ返す
  await page.route("https://github.com/apps/**", (route) => {
    const state = new URL(route.request().url()).searchParams.get("state");
    return route.fulfill({ status: 302, headers: { location: `${DUMMY}/github/return?code=acme-code&installation_id=1001&setup_action=install&state=${state}` } });
  });
  await page.goto(`${DUMMY}/t/${TEAM_A}/projects/new`);
  await button(page, "GitHub App を入れる").click();
  const github = main(page).locator('[data-section="github"]');
  await expect(github.locator('[data-link-installation="acme"] input')).toHaveCount(4);
  await expect(page).toHaveURL(`${DUMMY}/t/${TEAM_A}/projects/new`);
  expect(await smallTargets(page)).toEqual([]);
  await github.getByLabel("acme/api").uncheck();
  await button(page, "選んだリポジトリを結ぶ").click();
  await expect(github.locator('[data-part="github-note"]')).toHaveText("GitHub App を結びました");
});

test("R10 をメンバーが直に開くと、作る操作を出さずに持ち主に頼むよう案内する", async ({ page }) => {
  await page.goto(`${DUMMY}/t/${TEAM_A}/projects/new?role=member`);
  await expect(main(page).locator("[data-member]")).toHaveText("チームの持ち主に作成を頼んでください");
  await expect(button(page, "作る")).toHaveCount(0);
});

// R9 チーム（#28 の Task 19）。見本のチーム・席・招待（packages/contracts/src/operations/teams.ts）。
// 招待のリンクの見本の招待は、受ける前の teams.list に無いチーム（acme-guest-1）への招待
const INVITED_TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a020";
const INVITATION = "inv_01935b4e-7c2a-7d10-8f3e-00000000b201";
const teamUrl = `${DUMMY}/t/${TEAM_A}`;
const teamSection = (page: Page, name: string) => main(page).locator(`[data-section="${name}"]`);
const MANAGE = ["名前を変える", "人を招く", "外す", "メンバーにする", "持ち主にする", "取り下げる", "受け入れる", "プロジェクトを作る"];

test("R9 を招待のリンクから開くと招待を受ける操作だけを出し、受けると invitation を外した R9 に移る", async ({ page }) => {
  await page.goto(`${DUMMY}/t/${INVITED_TEAM}?invitation=${INVITATION}`);
  await expect(button(page, "招待を受ける")).toBeVisible();
  await expect(main(page).locator("[data-section]")).toHaveCount(0);
  await button(page, "招待を受ける").click();

  await expect(page).toHaveURL(`${DUMMY}/t/${INVITED_TEAM}`);
  await expect(teamSection(page, "name")).toContainText("acme-guest-1");
  // 加わったチームがアカウント欄の所属チームに出て、役割（メンバー）で出し分ける
  if (page.viewportSize()!.width < 640) await page.locator('[data-nav="list"]').click();
  await page.locator(".nd-account > button").click();
  await expect(page.locator(".nd-account a", { hasText: "acme-guest-1" })).toHaveAttribute("href", `/t/${INVITED_TEAM}`);
  await page.locator(".nd-account a", { hasText: "acme-guest-1" }).click();
  await expect(teamSection(page, "name")).toContainText("acme-guest-1");
  for (const name of MANAGE) await expect(button(page, name)).toHaveCount(0);
});

test("R9 はメンバーに全員の席を出し、管理の操作を出さない", async ({ page }) => {
  await page.goto(`${teamUrl}?role=member`);
  await expect(teamSection(page, "name")).toContainText("acme");
  await expect(teamSection(page, "seats").locator("[data-seat]")).toHaveCount(3);
  await expect(teamSection(page, "invitations").locator("[data-invitation]")).toHaveCount(2);
  for (const name of MANAGE) await expect(button(page, name)).toHaveCount(0);
  await expect(main(page).locator("[data-section] input, [data-section] select, [data-section] textarea")).toHaveCount(0);
});

test("R9 の持ち主は人を招くダイアログで招き、招待の一覧に出す", async ({ page }) => {
  await page.goto(teamUrl);
  await expect(teamSection(page, "invitations").locator("[data-invitation]")).toHaveCount(2);
  await button(page, "人を招く").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("メールアドレス").fill("invited-1@example.com");
  await dialog.getByRole("button", { name: "招く", exact: true }).click();
  await expect(main(page).locator('[data-part="note"]')).toHaveText("招きました");
  await expect(teamSection(page, "invitations").locator("[data-invitation]")).toHaveCount(3);
  await expect(teamSection(page, "invitations")).toContainText("invited-1@example.com");
  expect(await smallTargets(page)).toEqual([]);
});

test("R9 で受け入れ待ちの割り当てを受け入れると、確認の後に確定する", async ({ page }) => {
  await page.goto(teamUrl);
  const row = teamSection(page, "transfers").locator("[data-transfer]", { hasText: "acme-api" });
  await row.getByRole("button", { name: "受け入れる", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("acme-lab の「acme-api」");
  await dialog.getByRole("button", { name: "受け入れる", exact: true }).click();
  await expect(main(page).locator('[data-part="note"]')).toHaveText("割り当てを受け入れました");
});

// R11 実行の場所・R12 使える量と費用・R13 操作の記録（#28 の受け入れ条件 18）。見本のチームの値
// （packages/contracts/src/operations/execution.ts・usage.ts・delegations.ts）
const executionUrl = `${DUMMY}/t/${TEAM_A}/execution`;
const usageUrl = `${DUMMY}/t/${TEAM_A}/usage`;
const auditUrl = `${DUMMY}/t/${TEAM_A}/audit`;

test("R12 で月間上限額を今月の使った額より小さくして保存しようとすると、確認のダイアログを出してから保存する", async ({ page }) => {
  await page.goto(usageUrl);
  await expect(teamSection(page, "usage")).toContainText("$123.45");
  await main(page).getByLabel("月間上限額", { exact: true }).fill("100");
  await button(page, "上限額を保存する").click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("今月はこの後スプリントを始められなくなります");
  // 「やめる」なら保存しない
  await dialog.getByRole("button", { name: "やめる", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(main(page).locator('[data-part="note"]')).toHaveCount(0);

  await button(page, "上限額を保存する").click();
  await page.getByRole("dialog").getByRole("button", { name: "保存する", exact: true }).click();
  await expect(main(page).locator('[data-part="note"]')).toHaveText("上限額を保存しました");
  await expect(main(page).locator('[data-part="cap"]')).toContainText("$100.00");
  expect(await smallTargets(page)).toEqual([]);
});

test("R12 で使った額以上の上限額は、確認のダイアログなしで保存する", async ({ page }) => {
  await page.goto(usageUrl);
  await main(page).getByLabel("月間上限額", { exact: true }).fill("200");
  await button(page, "上限額を保存する").click();
  await expect(main(page).locator('[data-part="note"]')).toHaveText("上限額を保存しました");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("R11 は持ち込みのキーを足しても、キーの値を画面に出さない", async ({ page }) => {
  await page.goto(executionUrl);
  await expect(teamSection(page, "keys").locator("[data-key]")).toHaveCount(2);
  await button(page, "キーを足す").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("提供元").fill("acme-inference");
  await dialog.getByLabel("キー").fill("example-model-key-value");
  await dialog.getByRole("button", { name: "足す", exact: true }).click();
  await expect(main(page).locator('[data-part="note"]')).toHaveText("キーを足しました");
  await expect(teamSection(page, "keys").locator("[data-key]")).toHaveCount(3);
  await expect(page.getByText("example-model-key-value")).toHaveCount(0);
  expect(await page.content()).not.toContain("example-model-key-value");
  expect(await smallTargets(page)).toEqual([]);
});

test("R11・R12 のメンバーには変える操作を出さず、読む項目は出す", async ({ page }) => {
  await page.goto(`${executionUrl}?role=member`);
  await expect(teamSection(page, "settings")).toContainText("サービスの実行環境");
  // 手元のマシンは R14 へ移したので、R11 には出さない
  await expect(main(page).locator('[data-section="machines"], [data-machine]')).toHaveCount(0);
  for (const name of ["変える", "キーを足す", "外す"]) await expect(button(page, name)).toHaveCount(0);
  await page.goto(`${usageUrl}?role=member`);
  await expect(teamSection(page, "usage")).toContainText("$123.45");
  await expect(button(page, "上限額を保存する")).toHaveCount(0);
  await expect(main(page).getByLabel("月間上限額", { exact: true })).toHaveCount(0);
});

test("R13 は記録の項目を出し、メンバーには自分と自分の委任の記録だけを出して主体の絞り込みを出さない", async ({ page }) => {
  await page.goto(auditUrl);
  await expect(main(page).locator("[data-record]")).toHaveCount(4);
  await expect(main(page).getByLabel("主体")).toBeVisible();
  await page.goto(`${auditUrl}?role=member`);
  await expect(main(page).locator("[data-record]")).toHaveCount(2);
  await expect(main(page).getByLabel("主体")).toHaveCount(0);
  await expect(main(page).getByLabel("入口")).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);
});
