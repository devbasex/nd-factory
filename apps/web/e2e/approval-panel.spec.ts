import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { snapshotKinds } from "./support/device-db.ts";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { goOffline, signIn, signInSaved, stubNetwork } from "./support/network.ts";
import { closePanel, layoutTab, materialPanel, materialUrl, paneled, showChat } from "./support/panel.ts";

// 承認資料のパネル（#623）。会話に承認の行を出さないこと（#1714）・入口・資料が変わったとき・狭い幅での答え・つながらないとき

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
// 承認が待つのは、フロントから始めたセッションのコンテナの中
const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e401";
const inSession = (row: Row): Row => (row["place"] === null ? row : { ...row, place: { ...(row["place"] as Row), container_id: CONTAINER } });
const GETS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => inSession(sample.item));
const [MERGE, RELEASE] = GETS.slice(2, 4) as [Row, Row];
const RELEASE_PULL = GETS.find((row) => row["gate"] === "release_pull")!;
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items.map(inSession);
const PROJECTS = (sampleOf("projects.list") as { normal: unknown[] }).normal[0];
const { machine_id: MACHINE } = MERGE["place"] as { machine_id: string };
const SESSION = `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`;
const ID = String(MERGE["approval_id"]);
const panelUrl = (page: Page, rest = "") => materialUrl(page, SESSION, "approval", ID, rest);

function worldOf(detail: Row = MERGE): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "dev" } }) });
  pushLines(world, [humanLine(1)]);
  world.replies = {
    "projects.list": PROJECTS,
    "session_queues.list": listOf([
      {
        machine_id: MACHINE,
        session_id: CONTAINER,
        queue: { status_version: "1", state: "running", concurrency: 1, running: 1, items: [{ kind: "issue", repo: "api", github: "acme/api", name: "#34", result: "asking", reason: null, title: null, position: null, waits: null }], runs: [{ repo: "api", github: "acme/api", issue: 34, result: "waiting", step: "approve_merge", reason: null, pr: 9, usd: 0.4, started_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z", steps: null }] },
        received_at: "2026-01-02T00:00:00.000Z",
      },
    ]),
    "approvals.list": listOf(ROWS.filter((row) => row["approval_id"] === detail["approval_id"])),
    "approvals.get": { ok: true, item: detail },
    "approvals.answer": { ok: true, item: { approval_id: ID } },
    "notices.mark_read": { ok: true, item: {} },
  };
  return world;
}

async function open(page: Page, world: LocalWorld, path = SESSION): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
}

const card = (page: Page) => page.locator("[data-approval]");
const band = (page: Page) => page.locator('.nd-queue-band [data-group="answer"]');
const panel = (page: Page) => materialPanel(page, "承認資料");
const button = (page: Page, name: string) => panel(page).getByRole("button", { name, exact: true });
const answers = (world: LocalWorld) => world.calls.filter((c) => c.name === "approvals.answer").map((c) => c.item);

// 答えた後の、読み出しの結果
const answered = (word: string, reason: string | null = null): Row => ({
  ...MERGE,
  state: "answered",
  delivery: "pending",
  answer: { word, reason, option: null, step: null, answered_by_name: "acme", answered_at: "2026-01-02T03:10:00.000Z" },
});

test("会話に承認の行を出さず、帯の回答待ちから一覧へ進む。進捗の行から開く実行の詳細・通知の入口から、同じ承認資料が開く（#1714）", async ({ page }) => {
  const world = worldOf();
  await open(page, world);

  // 会話には承認の行を並べず、帯の「回答待ち」が「承認待ち・問い合わせ」のその行へ進む
  await expect(band(page)).toHaveText("回答待ち 1");
  await expect(band(page)).toHaveAttribute("href", `/approvals?item=approval%3A${ID}`);
  await expect(card(page)).toHaveCount(0);
  await expect(page.locator(".nd-chat")).not.toContainText("請求の API の本番へのマージ");
  expect(await smallTargets(page)).toEqual([]);
  // 狭い幅では、末尾へ送るとページごとスクロールし、会話の上の押せる要素が上に固定した見出しの下へ隠れる。隠れる量は文字の形で
  // 変わるので、target-size は、上に固定した見出しと重ならない進捗の帯で確かめる。大きさは smallTargets で全体を確かめている
  const tags = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
  expect((await new AxeBuilder({ page }).withTags(tags).disableRules(["target-size"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  expect((await new AxeBuilder({ page }).include(".nd-queue-band").withRules(["target-size"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  const same = async (rest = "") => {
    await expect(page).toHaveURL(panelUrl(page, rest));
    await expect(panel(page).locator("[data-material]")).toContainText("請求の一覧を、月で絞り込める");
    await expect(panel(page).locator('[data-part="merge-line"]')).toHaveText(/^main へ · [0-9a-f]{7}$/);
    expect(await panel(page).locator("[data-tab] > section > h3").allTextContents()).toEqual(["変わる動作", "影響する範囲", "未確認のこと", "元に戻す方法", "含まれる Pull Request"]);
  };
  // 進捗には承認待ち・問い合わせの枠を置かず（#1432）、Issue の行に「回答する」を添える（#2095）。行から、資料を添えた実行の詳細へ進む
  await page.locator('[data-part="queue-band"]').click();
  const queue = page.getByRole("complementary", { name: "進捗" });
  await expect(queue.locator('section[data-card="ci_merge"]')).toHaveCount(1);
  await expect(queue.getByRole("link", { name: /^回答する/ })).toHaveAttribute("href", `/approvals?item=approval%3A${ID}`);
  await queue.locator('[data-entry="api/#34"] a.nd-run-line').click();
  await page.getByRole("complementary", { name: "実行の詳細" }).getByRole("link", { name: /承認資料を読む/ }).click();
  await same();

  // 通知。届いた URL（R6）から、同じ資料へ移る
  const notice = "ntc_01935b4e-7c2a-7d10-8f3e-00000000f001";
  await page.goto(`/p/${String(MERGE["project_id"])}/approvals/${ID}?notice=${notice}`);
  await same(`&notice=${notice}`);
  await expect.poll(() => world.calls.some((c) => c.name === "notices.mark_read" && c.item["notice_id"] === notice)).toBe(true);
});

test("実行の詳細の「承認待ちの詳細を開く」を押すと、「承認待ち・問い合わせ」のその行が開く。答えられる行が無くなれば、リンクも「承認を待っている」も出さない（#2095）", async ({ page }) => {
  const world = worldOf();
  const [queue] = (world.replies["session_queues.list"] as { items: { queue: { items: Row[]; runs: Row[] } }[] }).items;
  // 計画に行が無く、実行の記録だけが承認を待つ理由のまま残る形
  queue!.queue.items = [];
  queue!.queue.runs[0]!["reason"] = "本番へのマージの承認を待っている";
  await open(page, world, `${SESSION}?panel=run&repo=api&issue=34`);
  const run = page.getByRole("complementary", { name: "実行の詳細" });
  const ask = run.locator('[data-part="run-ask"]');
  await expect(ask).toContainText("承認を待っています");
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await ask.getByRole("link", { name: "承認待ちの詳細を開く" }).click();
  await expect(page).toHaveURL(`/approvals?item=approval%3A${ID}`);
  await expect(page.locator('main [data-part="detail"]')).toContainText("請求の API の本番へのマージ");

  world.replies["approvals.list"] = listOf([]);
  await page.goto(`${SESSION}?panel=run&repo=api&issue=34`);
  await expect(ask).toHaveText("実行の続きが始まるのを待っています");
  await expect(ask.getByRole("link")).toHaveCount(0);
  await expect(run).not.toContainText("承認を待っている");
});

test("見出しのタブで、承認資料から進捗へ移り、同じ資料へ戻れる。実行の詳細でも同じ（#1149）", async ({ page }) => {
  test.skip(paneled(page.viewportSize()!), "パネルの配置では、進捗と承認資料は別のパネルに開く（dock-panels.spec.ts）");
  const world = worldOf();
  await open(page, world, `${SESSION}?panel=approval&id=${ID}`);
  const tabs = page.locator(".nd-panel-head").getByRole("tablist");
  const tab = (name: string) => tabs.getByRole("tab", { name, exact: true });
  await expect(tabs.getByRole("tab")).toHaveText(["進捗", "承認資料"]);
  await expect(tab("承認資料")).toHaveAttribute("aria-selected", "true");

  await tab("進捗").click();
  await expect(page).toHaveURL(new RegExp(`${SESSION}\\?panel=queue$`));
  const queue = page.getByRole("complementary", { name: "進捗" });
  // マージの承認の判断を待つ行は、CI・マージのカードに並ぶ（#1432・#2035）
  const asked = queue.locator('section[data-card="ci_merge"] > details');
  await expect(asked.locator('[data-entry="api/#34"]')).toHaveCount(1);
  await expect(tab("進捗")).toHaveAttribute("aria-selected", "true");
  await expect(tab("進捗")).toBeFocused();

  await tab("承認資料").click();
  await expect(page).toHaveURL(panelUrl(page));
  await expect(panel(page).locator("[data-material]")).toContainText("請求の一覧を、月で絞り込める");

  // ブラウザーの「戻る」は、前のタブへ戻す
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${SESSION}\\?panel=queue$`));

  // 実行の詳細を開くと、資料のタブは実行の詳細に替わる
  if ((await asked.getAttribute("open")) === null) await asked.locator("summary").click();
  await queue.locator('[data-entry="api/#34"] a.nd-run-line').click();
  const runUrl = page.url();
  await expect(tabs.getByRole("tab")).toHaveText(["進捗", "実行の詳細"]);
  await tab("進捗").click();
  await expect(page).toHaveURL(new RegExp(`${SESSION}\\?panel=queue$`));
  await tab("実行の詳細").click();
  await expect(page).toHaveURL(runUrl);
  await expect(page.getByRole("complementary", { name: "実行の詳細" })).toBeVisible();
});

test("読んだ資料と今の資料が違えば、答えを受けずに新しい資料を出し、新しい資料で答え直せる", async ({ page }) => {
  const world = worldOf();
  await open(page, world, `${SESSION}?panel=approval&id=${ID}`);
  await expect(button(page, "承認")).toBeEnabled();
  const changed = { ...MERGE, version: 2, material_digest: "9e8d7c6b".repeat(8), material: { ...(MERGE["material"] as Row), behavior_change: { state: "known", before: "前の動作", after: "作り物の新しい動作" } } };
  world.replies["approvals.get"] = { ok: true, item: changed };
  world.replies["approvals.answer"] = { ok: false, status: 409, reason: "version_mismatch" };
  await button(page, "承認").click();
  await expect(panel(page)).toContainText("承認資料が変わりました");
  await expect(panel(page)).toContainText("作り物の新しい動作");
  await expect(panel(page).locator("[data-answered]")).toHaveCount(0);
  expect(answers(world)[0]).toMatchObject({ version: 1, material_digest: MERGE["material_digest"] });

  world.replies["approvals.answer"] = { ok: true, item: { approval_id: ID } };
  await button(page, "承認").click();
  await expect.poll(() => answers(world).at(-1)).toMatchObject({ answer: "approved", version: 2, material_digest: "9e8d7c6b".repeat(8) });
});

test("どの幅でも資料を読み、下端から承認できる。答えた後も資料を読め、答え・答えた人・時刻が出る", async ({ page }) => {
  const world = worldOf();
  await open(page, world, `${SESSION}?panel=approval&id=${ID}`);
  await expect(button(page, "承認")).toBeInViewport();
  for (const name of [/^差分/, /^確認結果$/]) {
    await panel(page).getByRole("button", { name }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);
  }
  await expect(panel(page)).toContainText("1 万件でも 1 秒で返る");
  expect((await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"]).analyze()).violations.map((v) => v.id)).toEqual([]);
  world.replies["approvals.get"] = { ok: true, item: answered("approved") };
  world.replies["approvals.list"] = listOf([]);
  await button(page, "承認").click();
  const result = panel(page).locator("[data-answered]");
  await expect(result).toContainText("承認");
  await expect(result).toContainText("acme");
  await expect(result.locator("time")).toHaveAttribute("datetime", "2026-01-02T03:10:00.000Z");
  await expect(panel(page).locator("[data-material]")).toBeVisible();
  expect(answers(world)).toHaveLength(1);
  // 帯の回答待ちは消え、会話にも行は残らない
  await closePanel(page);
  await expect(band(page)).toHaveCount(0);
  await expect(card(page)).toHaveCount(0);
});

test("どの幅でも、理由を書いて却下できる。理由が空なら送らない", async ({ page }) => {
  const world = worldOf();
  await open(page, world, `${SESSION}?panel=approval&id=${ID}`);
  await button(page, "却下").click();
  await button(page, "却下を確定する").click();
  await expect(panel(page)).toContainText("却下する理由を入力してください");
  expect(answers(world)).toEqual([]);
  await expect(panel(page).getByLabel("理由", { exact: true })).toBeInViewport();
  await panel(page).getByLabel("理由", { exact: true }).fill("作り物の理由");
  world.replies["approvals.get"] = { ok: true, item: answered("request_changes", "作り物の理由") };
  await button(page, "却下を確定する").click();
  await expect(panel(page).locator("[data-answered]")).toContainText("作り物の理由");
  expect(answers(world)).toMatchObject([{ answer: "request_changes", reason: "作り物の理由" }]);
});

test("「質問する」は会話の入力欄へ下書きを入れて移り、送らない", async ({ page }) => {
  const world = worldOf();
  await open(page, world, `${SESSION}?panel=approval&id=${ID}`);
  await button(page, "質問する").click();
  const field = page.locator(".nd-composer textarea");
  await expect(field).toHaveValue("「請求の API の本番へのマージ」の承認資料について質問です。");
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport();
  // 資料は会話の後ろに隠れ、パネルの配置で描く幅では、タブに残る
  await expect(panel(page)).toHaveCount(0);
  await expect(layoutTab(page, "waiting")).toHaveCount(paneled(page.viewportSize()!) ? 1 : 0);
  expect(world.calls.some((c) => c.name === "local_inputs.create")).toBe(false);
});

test("リリースの確認は、利用者への影響・バージョンの理由・含まれる PR を同じ形の資料で出す", async ({ page }) => {
  const world = worldOf(RELEASE);
  await open(page, world, `${SESSION}?panel=approval&id=${String(RELEASE["approval_id"])}`);
  await expect(panel(page)).toContainText("利用者への影響");
  await expect(panel(page)).toContainText("機能の追加に当たる");
  await panel(page).getByRole("button", { name: "含まれる Pull Request 1" }).click();
  await expect(panel(page)).toContainText("#36 請求の一覧を月で絞り込めるようにする");
  // 含む PR は、番号と題の全体が、承認のリポジトリの GitHub へのリンクになる（#1148・#1153）
  await expect(panel(page).getByRole("link", { name: "#36 請求の一覧を月で絞り込めるようにする" })).toHaveAttribute("href", "https://github.com/acme/api/issues/36");
  expect(await overflowingLabels(page)).toEqual([]);
});

test("サブリポジトリの Issue の承認は、課題と文の `#番号` が、主リポジトリでなくそのサブリポジトリの Issue を指す（#1327）", async ({ page }) => {
  // nd ランタイムは、サブリポジトリの承認をそのリポジトリ（acme/plugins）で登録する。会話は主リポジトリ（acme/api）のセッション
  const material = { ...(MERGE["material"] as Row), behavior_change: { state: "known", before: "#7 のとおり", after: "絞り込める" } };
  const world = worldOf({ ...MERGE, issues: ["acme/plugins#7"], pull_request: null, place: { ...(MERGE["place"] as Row), repository: "acme/plugins" }, material });
  await open(page, world, `${SESSION}?panel=approval&id=${ID}`);
  await expect(panel(page).getByRole("link", { name: "Issue acme/plugins#7", exact: true })).toHaveAttribute("href", "https://github.com/acme/plugins/issues/7");
  await expect(panel(page).getByRole("link", { name: "#7", exact: true })).toHaveAttribute("href", "https://github.com/acme/plugins/issues/7");
  await expect(panel(page).locator('a[href*="github.com/acme/api/issues/7"]')).toHaveCount(0);
});

test("承認資料の自由な文の `#番号`・`owner/name#番号` が、GitHub へのリンクになり、新しいタブで開く（#1153）", async ({ page, context }) => {
  const material = { ...(MERGE["material"] as Row), behavior_change: { state: "known", before: "#1004 のとおり", after: "acme/plugins#6 に合わせる" } };
  const world = worldOf({ ...MERGE, material });
  await open(page, world, `${SESSION}?panel=approval&id=${ID}`);
  const before = panel(page).getByRole("link", { name: "#1004", exact: true });
  await expect(before).toHaveAttribute("href", "https://github.com/acme/api/issues/1004");
  await expect(panel(page).getByRole("link", { name: "acme/plugins#6", exact: true })).toHaveAttribute("href", "https://github.com/acme/plugins/issues/6");
  await context.route("https://github.com/**", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>GitHub</title>" }));
  const opened = context.waitForEvent("page");
  await before.click();
  const tab = await opened;
  expect(tab.url()).toBe("https://github.com/acme/api/issues/1004");
  await tab.close();
  await expect(page).toHaveURL(panelUrl(page));
});

test("リリースの PR の承認は、推奨と読む資料（PR のタイトルとリンク）を先に出し、判断することのすぐ下に残りの確認を出し、含む PR をタイトルとリンクで出し、同じ文のリスクをまとめる", async ({ page }) => {
  await open(page, worldOf(RELEASE_PULL), `${SESSION}?panel=approval&id=${String(RELEASE_PULL["approval_id"])}`);
  const material = panel(page).locator("[data-material]");
  const outline = panel(page).locator('[data-part="outline"]');
  const head = outline.locator('[data-outline="documents"] li').first();
  await expect(head).toHaveText("Pull Request #40（Release: 2.4.0）");
  await expect(head.locator("a")).toHaveAttribute("href", "https://github.com/acme/api/pull/40");
  await expect(outline.locator('[data-outline="recommendation"]')).toContainText("承認してよい");
  // 判断することのすぐ下に残りの確認を出し、まとめの Issue の URL をリンクにする（#1417）
  const confirmations = material.locator('.nd-decide + [data-part="confirmations"]');
  await expect(confirmations).toContainText("残り 2 件（AI が確かめる 2 件・人の確認 0 件）");
  await expect(confirmations.getByRole("link", { name: "https://github.com/acme/api/issues/41" })).toHaveAttribute("href", "https://github.com/acme/api/issues/41");
  // 同じ文の未検証のリスクは 1 行と件数にまとまり、開くとすべて読める
  const grouped = material.locator('[data-risk-count="3"]');
  await expect(grouped.locator("summary")).toHaveText("検証環境のデプロイの記録が無い（3 件）");
  await expect(grouped.locator("details li").first()).toBeHidden();
  await grouped.locator("summary").click();
  await expect(grouped.locator("details li")).toHaveText(["#36: 検証環境のデプロイの記録が無い", "#37: 検証環境のデプロイの記録が無い", "#38: 検証環境のデプロイの記録が無い"]);
  await button(page, "含まれる Pull Request 3").click();
  await expect(material.locator('[data-tab="pulls"] a[href="https://github.com/acme/api/pull/36"]')).toHaveText("#36 請求の一覧を月で絞り込めるようにする");
  expect(await smallTargets(page)).toEqual([]);
  expect(await overflowingLabels(page)).toEqual([]);
});

test("PR を作らないリリースの承認は、バージョン・コミット・まだ出さない変更・推奨を先に出し、多くの含む PR はタブに分け、同じ文のリスクを 1 行にまとめる（#2306）", async ({ page }) => {
  const base = RELEASE_PULL["material"] as { merge: { head: string } };
  const { head } = base.merge;
  const numbers = Array.from({ length: 98 }, (_, index) => 101 + index);
  const unreleased = "main の先頭 fedcba987654 は選んだコミットより進んでいて、まだ出さない変更は PR 2 件（コミット 3 件）";
  const title = `バージョン 2026.12.24-1225（コミット ${head.slice(0, 7)}）を本番へ出すか`;
  const release: Row = {
    ...RELEASE_PULL,
    gate: "release",
    title,
    pull_request: null,
    pull_titles: numbers.map((number) => ({ number, title: `作り物の変更 ${number}` })),
    material: {
      ...base,
      version: "2026.12.24-1225",
      unreleased,
      merge: {
        ...base.merge,
        pulls: numbers.map((number) => `https://github.com/acme/api/pull/${number}`),
        into: `承認すると ${head.slice(0, 12)} に sample--v2026.12.24-1225 のタグと GitHub Release を作り、本番へ反映され得る`,
        risks: numbers.map((number) => `#${number}: 検証環境のデプロイの記録が無い`),
      },
    },
  };
  await open(page, worldOf(release), `${SESSION}?panel=approval&id=${String(release["approval_id"])}`);
  const material = panel(page).locator("[data-material]");
  await expect(panel(page)).toContainText(title);
  await expect(panel(page).locator('[data-outline="recommendation"]')).toContainText("承認してよい");
  const line = material.locator('[data-part="merge-line"]');
  await expect(line).toHaveText(`承認すると ${head.slice(0, 12)} に sample--v2026.12.24-1225 のタグと GitHub Release を作り、本番へ反映され得る · ${head.slice(0, 7)}`);
  await expect(line.getByRole("link")).toHaveAttribute("href", `https://github.com/acme/api/commit/${head}`);
  await expect(material.locator(".nd-decide")).toContainText("2026.12.24-1225");
  await expect(material.locator(".nd-decide")).toContainText(`まだ出さない変更${unreleased}`);
  // 概要には 98 件の PR も、同じ文のリスクの行も並べない
  await expect(material.locator('a[href*="/pull/"]')).toHaveCount(0);
  await expect(material.locator('[data-risk-count="98"] summary')).toHaveText("検証環境のデプロイの記録が無い（98 件）");
  await expect(material.locator('[data-risk-count="98"] details li').first()).toBeHidden();
  expect(await overflowingLabels(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await button(page, "含まれる Pull Request 98").click();
  await expect(material.locator('[data-tab="pulls"] li')).toHaveCount(98);
  await expect(material.locator('[data-tab="pulls"] a').first()).toHaveText("#101 作り物の変更 101");
  await expect(button(page, "承認")).toBeInViewport();
});

// 承認の区分は要求の承認とリリースの承認の 2 つ（と、古い NDF が出す設計の承認）で、区分に当たらない質問は承認と呼ばず区分を出さない（#1252）
const ASK = GETS.find((row) => row["gate"] === "ask")!;
const CATEGORY_CASES: { detail: Row; badge: string; category: string | null }[] = [
  { detail: { ...MERGE, gate: "requirement", material: GETS.find((row) => row["gate"] === "requirement")!["material"] }, badge: "要求の承認", category: "要求の承認" },
  { detail: { ...MERGE, gate: "design" }, badge: "設計の承認", category: "設計の承認" },
  { detail: MERGE, badge: "本番へのマージの承認", category: "リリースの承認" },
  { detail: { ...MERGE, gate: "release" }, badge: "リリースの確認", category: "リリースの承認" },
  { detail: RELEASE_PULL, badge: "リリースの Pull Request のマージの承認", category: "リリースの承認" },
  { detail: { ...MERGE, gate: "other" }, badge: "その他の質問", category: null },
  { detail: ASK, badge: "質問", category: null },
];
for (const { detail, badge, category } of CATEGORY_CASES) {
  test(`${badge} は、会話に行を出さず、資料に承認の区分を ${category ?? "出さない"}（#1252・#1714）`, async ({ page }) => {
    const world = worldOf(detail);
    // 見本の一覧に無い依頼は、本番へのマージの行を写して作る
    const listed = ROWS.find((row) => row["approval_id"] === detail["approval_id"]) ?? { ...ROWS.find((row) => row["approval_id"] === ID)!, approval_id: detail["approval_id"], title: detail["title"] };
    world.replies["approvals.list"] = listOf([{ ...listed, gate: detail["gate"] }]);
    await open(page, world, `${SESSION}?panel=${detail["gate"] === "ask" ? "question" : "approval"}&id=${String(detail["approval_id"])}`);
    await expect(page.locator("[data-material]")).toBeVisible();
    await expect(page.locator(`${paneled(page.viewportSize()!) ? 'main [data-part="detail"]' : "[data-panel]"} .nd-badge`).first()).toContainText(badge);
    await expect(page.locator(`[data-approval="${String(detail["approval_id"])}"]`)).toHaveCount(0);
    if (category === null) {
      await expect(page.locator("[data-category]")).toHaveCount(0);
      await expect(page.getByText("承認の区分")).toHaveCount(0);
    } else {
      await expect(page.locator("[data-category]")).toHaveText(category);
    }
    await showChat(page);
    await expect(band(page)).toHaveText("回答待ち 1");
    await expect(page.locator(`[data-approval="${String(detail["approval_id"])}"]`)).toHaveCount(0);
  });
}

test.describe("端末の写し", () => {
  test.use({ serviceWorkers: "allow" });

  test("読んだことのある承認資料を、つながらないまま開き直して読める", async ({ page }) => {
    await stubNetwork(page, { loginReady: true, finishLogin: true });
    await serveLocal(page, worldOf());
    await signInSaved(page, `${SESSION}?panel=approval&id=${ID}`);
    await expect(panel(page).locator("[data-material]")).toBeVisible();
    await expect.poll(() => snapshotKinds(page)).toEqual(expect.arrayContaining(["approval", ...(paneled(page.viewportSize()!) ? [] : ["local-messages"])]));
    await goOffline(page);
    await page.goto(`${SESSION}?panel=approval&id=${ID}`);
    await expect(panel(page).locator("[data-material]")).toContainText("請求の一覧を、月で絞り込める");
  });
});
