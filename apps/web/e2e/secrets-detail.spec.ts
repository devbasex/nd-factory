import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { serveLocal } from "./support/local-server.ts";
import { oddChoices, overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { placesOf } from "./support/secret-eye.ts";
import { PROJECT_IDS, SECRETS_PROJECT, SECRETS_TEAM_ID, secretRowsWorld } from "./support/secrets-world.ts";

// シークレットの一覧・詳細・値の入れ替えと、すぐ保存・「元に戻す」（docs/nd-factory/secrets-page.md の「ページの形」「すぐ保存するときの決まり」）。
// 見出しの番号は、モックの検査（docs/nd-factory/mock/secrets/check.mjs）の番号である。値は作り物だけを使う

const VALUE = "example-secret-value";
const KEY = "OPENAI_API_KEY";

type Server = ReturnType<typeof secretRowsWorld>;
type Options = NonNullable<Parameters<typeof secretRowsWorld>[0]> & { path?: string };

async function open(page: Page, { path = "/me?item=secrets", ...options }: Options = {}): Promise<Server> {
  const server = secretRowsWorld(options);
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, server.world);
  await signIn(page, path);
  await expect(area(page).locator("[data-secret]")).toHaveCount(server.rows.length);
  return server;
}

const area = (page: Page) => page.locator('main [data-part="secrets"]');
const row = (page: Page, name = KEY) => area(page).locator(`[data-secret="${name}"]`);
const head = (page: Page, name = KEY) => row(page, name).locator("[data-open]");
const part = (page: Page, name: string) => area(page).locator(`[data-save-part="${name}"]`);
const button = (page: Page, name: string) => area(page).getByRole("button", { name, exact: true });
const box = (page: Page, name: string) => area(page).getByRole("checkbox", { name, exact: true });
const newValue = (page: Page) => area(page).getByLabel("新しい値");
const updates = (server: Server) => server.world.calls.filter((call) => call.name === "secrets.update").map((call) => call.item);
const PROJECT_PAGE = { project: true, path: `/p/${SECRETS_PROJECT}/settings?item=secrets` };

/** 変更の応答を待たせる。返す関数で放す */
function holdUpdates(server: Server): () => void {
  let free = () => {};
  server.wait = new Promise((resolve) => (free = resolve));
  return () => {
    server.wait = null;
    free();
  };
}

test("3 値の入れ替え: 一覧から直に開き、空では押せず、終わると欄が消え、値が端末にも HTML にも残らない", async ({ page }) => {
  const server = await open(page);
  await button(page, `${KEY} の値を入れ替える`).click();
  await expect(newValue(page)).toBeFocused();
  await expect(button(page, "入れ替える")).toBeDisabled();
  await newValue(page).fill(VALUE);
  expect(await placesOf(page, VALUE)).toEqual([]);
  await button(page, "入れ替える").click();
  await expect(part(page, "value").getByRole("status")).toHaveText("値を入れ替えました");
  await expect(newValue(page)).toHaveCount(0);
  await expect(part(page, "value")).toContainText("最後に入れ替えた日時: 2026/01/05");
  await expect(button(page, "元に戻す")).toHaveCount(0);
  expect(updates(server)).toEqual([{ holder: "user", secret_id: server.rows[0]!["secret_id"], version: 1, value: VALUE }]);
  expect(await placesOf(page, VALUE)).toEqual([]);
});

test("3 AWS の開始 URL とリージョン: 1 つずつ直し、直した方だけを送る。形が外れていれば送らず、開始 URL は残らない", async ({ page }) => {
  const server = secretRowsWorld();
  const name = "AWS_CONFIG_FILE";
  const aws = server.rows.find((one) => one["name"] === name)!;
  aws["sso_region"] = "us-east-1";
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, server.world);
  await signIn(page, "/me?item=secrets");
  const ids = { holder: "user", secret_id: aws["secret_id"] };
  const START_URL = "https://acme.awsapps.example/start";

  // 一覧の「値を入れ替える」は、開始 URL の欄を開く
  await button(page, `${name} の値を入れ替える`).click();
  const url = area(page).getByLabel("開始 URL（start URL）", { exact: true }).and(page.locator("input"));
  await expect(url).toBeFocused();
  await expect(part(page, "region")).toContainText("us-east-1");
  await url.fill("http://acme.awsapps.example/start");
  await button(page, "保存").click();
  await expect(part(page, "start_url").locator(".nd-error")).toContainText("https:// で始まる URL を入力してください");
  expect(updates(server)).toEqual([]);
  await url.fill(START_URL);
  expect(await placesOf(page, START_URL)).toEqual([]);
  await button(page, "保存").click();
  await expect(part(page, "start_url").getByRole("status")).toHaveText("開始 URL を変更しました");
  await expect(button(page, "元に戻す")).toHaveCount(0);
  await expect(button(page, "開始 URL を直す")).toBeFocused();
  expect(await placesOf(page, START_URL)).toEqual([]);

  // リージョンは今の値から直し、元に戻せる
  await button(page, "リージョンを直す").click();
  const region = area(page).getByLabel("SSO のリージョン", { exact: true }).and(page.locator("input"));
  await expect(region).toHaveValue("us-east-1");
  await region.fill("Oregon");
  await button(page, "保存").click();
  await expect(part(page, "region").locator(".nd-error")).toHaveText("us-west-2 のような形で入力してください");
  await region.fill("us-west-2");
  await button(page, "保存").click();
  await expect(part(page, "region").getByRole("status")).toHaveText("SSO のリージョンを変更しました");
  await expect(part(page, "region")).toContainText("us-west-2");
  await button(page, "元に戻す").click();
  await expect(part(page, "region").getByRole("status")).toHaveText("元に戻しました");
  await expect(part(page, "region")).toContainText("us-east-1");
  expect(updates(server)).toEqual([
    { ...ids, version: 1, value: { start_url: START_URL } },
    { ...ids, version: 2, value: { region: "us-west-2" } },
    { ...ids, version: 3, value: { region: "us-east-1" } },
  ]);
});

test("4 渡すプロジェクト: 押すとすぐ保存し、「元に戻す」で戻る。続けて押した分は、遅い応答でも順に送って落とさない", async ({ page }) => {
  const server = await open(page);
  await head(page).click();
  await expect(button(page, "保存")).toHaveCount(0);
  await box(page, "acme-api").click();
  await expect(part(page, "projects").getByRole("status")).toHaveText("acme-api へ渡すようにしました");
  await button(page, "元に戻す").click();
  await expect(part(page, "projects").getByRole("status")).toContainText("この間に開始したセッションがあれば、そこには渡っています");
  await expect(box(page, "acme-api")).not.toBeChecked();
  await expect(box(page, "acme-api")).toBeFocused();
  await expect(button(page, "元に戻す")).toHaveCount(0);

  // 応答を待たせている間に続けて押しても、押したとおりに見え、1 件ずつ前の結果の版で送る
  const free = holdUpdates(server);
  await box(page, "acme-api").click();
  await box(page, "acme-docs").click();
  await expect(part(page, "projects").getByRole("status")).toHaveText("保存しています");
  await expect(head(page)).toContainText("acme-web・acme-api・acme-docs");
  await expect.poll(() => updates(server).length).toBe(3);
  free();
  await expect(part(page, "projects").getByRole("status")).toHaveText("acme-docs へ渡すようにしました");
  expect(updates(server).map((item) => [item["version"], (item["project_ids"] as string[]).length])).toEqual([[1, 2], [2, 1], [3, 2], [4, 3]]);
  expect(server.rows[0]!["project_ids"]).toEqual(Object.values(PROJECT_IDS));
});

test("8 用途の無いもの: 名前からツールが分かれば、案を 1 回で保存でき、未入力の印が消える", async ({ page }) => {
  await open(page);
  const name = "GOOGLE_APPLICATION_CREDENTIALS";
  await expect(head(page, name)).toContainText("用途が未入力");
  await head(page, name).click();
  await expect(part(page, "value")).toContainText("入れ替えた日時の記録がありません");
  await button(page, "この文を保存").click();
  await expect(part(page, "use").getByRole("status")).toHaveText("用途を保存しました");
  await expect(row(page, name)).not.toContainText("用途が未入力");
  await expect(head(page, name)).toContainText("Google Cloud の CLI と SDK での、リソースの状態とログの読み取り");
});

test("9 用途を直す・渡すとき・渡し方・削除を、1 つずつ変える", async ({ page }) => {
  const server = await open(page);
  await head(page).click();
  await button(page, "直す").click();
  await part(page, "use").getByRole("textbox").fill("検証用");
  await button(page, "保存").click();
  await expect(head(page)).toContainText("検証用");
  await expect(button(page, "直す")).toBeFocused();
  await box(page, "いつも渡す").uncheck();
  await expect(part(page, "when").getByRole("status")).toHaveText("開始時に選んだ回だけ渡すようにしました");
  // 前の変更の「元に戻す」は消え、最後の 1 つだけが残る
  await expect(button(page, "元に戻す")).toHaveCount(1);

  // 渡し方は、値と一緒にだけ変えられる
  await button(page, "値を入れ替える").click();
  await part(page, "value").getByText("渡し方も変更").click();
  await part(page, "value").getByLabel("渡し方").selectOption("file");
  await newValue(page).fill("example\nsecret");
  await button(page, "入れ替える").click();
  await expect(part(page, "value").getByRole("status")).toHaveText("値を入れ替えました");
  await expect(part(page, "how")).toContainText("ファイル");
  expect(updates(server).map(({ holder: _holder, secret_id: _id, ...item }) => item)).toEqual([
    { version: 1, description: "検証用" },
    { version: 2, delivery: "ask" },
    { version: 3, kind: "file", value: "example\nsecret" },
  ]);

  await button(page, "削除").click();
  await page.getByRole("dialog").getByRole("button", { name: "削除", exact: true }).click();
  await expect(row(page)).toHaveCount(0);
  await expect(button(page, "シークレットを登録")).toBeFocused();
});

test("10 失敗: 前の状態へ戻し、理由と「もう一度」を出す。1 つが失敗したら、待っていた分は送らない", async ({ page }) => {
  const server = await open(page);
  await head(page).click();
  server.refuse.push({ status: 403, reason: "forbidden" });
  const free = holdUpdates(server);
  await box(page, "acme-api").click();
  await box(page, "acme-docs").click();
  free();
  await expect(part(page, "projects").getByRole("alert")).toContainText("保存できませんでした。前のままです。");
  await expect(box(page, "acme-api")).not.toBeChecked();
  await expect(box(page, "acme-docs")).not.toBeChecked();
  expect(updates(server)).toHaveLength(1);
  await button(page, "もう一度").click();
  await expect(part(page, "projects").getByRole("status")).toHaveText("acme-api へ渡すようにしました");
  await expect(box(page, "acme-api")).toBeChecked();
});

test("10 重なり: 今の状態を出して送り直さない。「元に戻す」も同じで、値の欄は入れた値を残す", async ({ page }) => {
  const server = await open(page);
  const other = (projects: string[]) => server.apply({ secret_id: server.rows[0]!["secret_id"], project_ids: projects });
  const { "acme-web": web, "acme-api": api, "acme-docs": docs } = PROJECT_IDS;
  await head(page).click();
  other([web, docs]);
  await box(page, "acme-api").click();
  await expect(part(page, "projects").getByRole("alert")).toContainText("ほかの端末か人が先に変更しました");
  await expect(box(page, "acme-api")).not.toBeChecked();
  await expect(box(page, "acme-docs")).toBeChecked();
  expect(updates(server)).toHaveLength(1);

  await box(page, "acme-api").click();
  await expect(button(page, "元に戻す")).toBeVisible();
  other([api]);
  await button(page, "元に戻す").click();
  await expect(part(page, "projects").getByRole("alert")).toContainText("ほかの端末か人が先に変更しました");
  expect(server.rows[0]!["project_ids"]).toEqual([api]);

  await button(page, "値を入れ替える").click();
  await newValue(page).fill(VALUE);
  other([web]);
  await button(page, "入れ替える").click();
  await expect(part(page, "value").getByRole("alert")).toContainText("入力した値はまだ送っていません");
  await expect(newValue(page)).toHaveValue(VALUE);
  expect(await placesOf(page, VALUE)).toEqual([]);
  // もう一度押せば、値だけを今の版で送り、ほかの人が変えた渡す先は残る
  await button(page, "入れ替える").click();
  await expect(part(page, "value").getByRole("status")).toHaveText("値を入れ替えました");
  expect(server.rows[0]!["project_ids"]).toEqual([web]);
});

test("10 応答が途切れた: 読み直して、済んでいれば成功、済んでいなければ前の状態を出す", async ({ page }) => {
  const server = await open(page);
  await head(page).click();
  let lands = true;
  await page.route("**/v1/secrets/update", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    if (lands) server.apply((route.request().postDataJSON() as Record<string, unknown>[])[0]!);
    return route.abort();
  });
  await box(page, "acme-api").click();
  await expect(part(page, "projects").getByRole("status")).toHaveText("acme-api へ渡すようにしました");
  lands = false;
  await box(page, "acme-docs").click();
  await expect(part(page, "projects").getByRole("alert")).toContainText("前のままです");
  await expect(box(page, "acme-api")).toBeChecked();
  await expect(box(page, "acme-docs")).not.toBeChecked();
});

test("11 読めなければ「もう一度」を出し、開いた後に切れたら、読めるが変えられない。つながると戻る", async ({ page, context }) => {
  const server = await open(page);
  await head(page).click();
  await context.setOffline(true);
  await expect(area(page).locator('[data-part="lost"]')).toHaveText("接続が切れました。オンラインになると変更できます");
  await expect(area(page).locator("[data-secret]")).toHaveCount(4);
  await expect(area(page).locator("input:enabled")).toHaveCount(0);
  await expect(button(page, "値を入れ替える")).toBeDisabled();
  await expect(button(page, "AWS_CONFIG_FILE の値を入れ替える")).toBeDisabled();
  await expect(button(page, "シークレットを登録")).toBeDisabled();
  await context.setOffline(false);
  await expect(box(page, "acme-api")).toBeEnabled();
  expect(updates(server)).toEqual([]);

  let unread = true;
  await page.route("**/v1/secrets/list", (route) => (unread && route.request().method() === "POST" ? route.abort() : route.fallback()));
  await page.reload();
  await expect(button(page, "もう一度")).toBeVisible();
  await expect(button(page, "シークレットを登録")).toHaveCount(0);
  unread = false;
  await button(page, "もう一度").click();
  await expect(area(page).locator("[data-secret]")).toHaveCount(4);
});

test("11 書けない人には読む所だけを出し、プロジェクトの置き場では渡すプロジェクトを選ばせない", async ({ page }) => {
  await open(page, { role: "member", path: `/t/${SECRETS_TEAM_ID}?item=secrets` });
  await expect(area(page)).toContainText("変更できるのはチームのオーナーだけです");
  await head(page).click();
  await expect(part(page, "projects").getByRole("checkbox")).toHaveCount(3);
  await expect(area(page).locator("input:enabled")).toHaveCount(0);
  await expect(area(page).locator("button:not([data-open])")).toHaveCount(0);
});

test("12 キーボードだけで一覧を開き、プロジェクトを変えられ、フォーカスが残る", async ({ page }) => {
  await open(page);
  await head(page).focus();
  await page.keyboard.press("Enter");
  await expect(head(page)).toHaveAttribute("aria-expanded", "true");
  await box(page, "acme-api").focus();
  await page.keyboard.press("Space");
  await expect(part(page, "projects").getByRole("status")).toHaveText("acme-api へ渡すようにしました");
  await expect(box(page, "acme-api")).toBeFocused();
});

test("13 値の無いもの: プロジェクトの置き場で印と「値を入力」を出し、値を入れると印が消える", async ({ page }) => {
  const server = await open(page, PROJECT_PAGE);
  const name = "DATABASE_URL";
  await expect(head(page, name)).toContainText("値が未登録");
  await button(page, `${name} の値を入力`).click();
  await expect(part(page, "projects")).toContainText("このプロジェクトだけに渡します");
  await expect(part(page, "projects").getByRole("checkbox")).toHaveCount(0);
  await expect(area(page)).not.toContainText("前の値には戻せません");
  await newValue(page).fill(VALUE);
  await part(page, "value").getByRole("button", { name: "登録", exact: true }).click();
  await expect(part(page, "value").getByRole("status")).toHaveText("値を登録しました");
  await expect(row(page, name)).not.toContainText("値が未登録");
  expect(updates(server)).toEqual([expect.objectContaining({ holder: "project", project_id: SECRETS_PROJECT, value: VALUE })]);
  expect(await placesOf(page, VALUE)).toEqual([]);
});

// 幅はこのテストが自分で変えるので、1 つの枠だけで打つ
for (const locale of ["ja", "en"] as const) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`1280・800・390 px で、一覧・詳細・値の欄・結果・失敗が崩れない（${locale}・${colorScheme}）`, async ({ page }, info) => {
      test.skip(info.project.name !== "desktop", "幅を自分で変える");
      await page.emulateMedia({ colorScheme });
      const server = await open(page, { locale });
      const sound = async (scene: string) => {
        for (const width of [1280, 800, 390]) {
          await page.setViewportSize({ width, height: 844 });
          const at = `${scene} ${width}`;
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), at).toBe(true);
          expect(await area(page).evaluate((e) => [...e.querySelectorAll("*")].filter((one) => one.checkVisibility() && one.getBoundingClientRect().right > e.getBoundingClientRect().right + 1).map((one) => one.outerHTML.slice(0, 80))), at).toEqual([]);
          expect(await smallTargets(page), at).toEqual([]);
          expect(await overflowingLabels(page), at).toEqual([]);
          // 一覧だけの場面には、チェックボックスが無い
          if (scene !== "一覧") expect(await oddChoices(page), at).toEqual([]);
          expect((await new AxeBuilder({ page }).include('[data-part="secrets"]').analyze()).violations, at).toEqual([]);
        }
      };
      await expect(area(page)).toContainText(locale === "ja" ? "用途が未入力" : "No purpose yet");
      await sound("一覧");
      await head(page).click();
      await box(page, "acme-api").click();
      await expect(part(page, "projects").getByRole("status")).toContainText(locale === "ja" ? "渡すようにしました" : "Now passed to acme-api");
      await sound("詳細と結果");
      server.refuse.push({ status: 403, reason: "forbidden" });
      await box(page, "acme-docs").click();
      await expect(part(page, "projects").getByRole("alert")).toBeVisible();
      await area(page).locator('[data-edit="value"]').click();
      await area(page).locator("[data-save-field] summary").click();
      await sound("値の欄");
    });
  }
}
