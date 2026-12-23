import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 検証依頼（#1007。docs/nd-factory/detail/decisions.md の「検証依頼」）。自分にしかできない確認が、承認・質問と同じ一覧に手順つきで出て、
// 手順に印を付けながら進め、期待どおり・期待と違う・できない・後でで答えられる

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
// 検証依頼と質問は、フロントから始めたセッションのコンテナの中で待つ
const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e407";
const inSession = (row: Row): Row => (row["place"] === null ? row : { ...row, place: { ...(row["place"] as Row), container_id: CONTAINER } });
const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map((sample) => inSession(sample.item));
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items.map(inSession);
const PROJECTS = (sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const TEAMS = (sampleOf("teams.list") as { normal: unknown[] }).normal[0];
const VERIFY = DETAILS.find((item) => item["gate"] === "verify")!;
const ASK = DETAILS.find((item) => item["gate"] === "ask")!;
const [VERIFY_ID, ASK_ID] = [String(VERIFY["approval_id"]), String(ASK["approval_id"])];
const { machine_id: MACHINE } = VERIFY["place"] as { machine_id: string };
const SESSION = `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`;
const ITEM = `/approvals?item=approval%3A${VERIFY_ID}`;

// waiting は、答えるまで待っている依頼の ID。答えると NDF に届いたものとして外れる
function worldOf(waiting: readonly string[]): LocalWorld {
  const world = newWorld({ session: sessionRow({ container_id: CONTAINER, place: { name: "dev" }, name: "acme-dev" }) });
  pushLines(world, [humanLine(1)]);
  const answers = () => world.calls.filter((c) => c.name === "approvals.answer");
  const settled = () => answers().map((c) => String(c.item["approval_id"]));
  const open = () => waiting.filter((id) => !settled().includes(id));
  world.replies = {
    "teams.list": TEAMS,
    "projects.list": listOf(PROJECTS.filter((p) => p["project_id"] === VERIFY["project_id"])),
    "session_containers.list": listOf([
      { machine_id: MACHINE, session_id: CONTAINER, project_id: VERIFY["project_id"], repository: "acme/api", branch: null, name: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, state: "running", step: null, problem: null, unsaved: null, created_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z" },
    ]),
    // 対象の Issue（#123）は人の確認だけが残り、版の確認の Issue（#130）がまとめる
    "session_queues.list": listOf([
      {
        machine_id: MACHINE,
        session_id: CONTAINER,
        queue: { status_version: "1", state: "running", concurrency: 1, running: 0, items: [{ kind: "issue", repo: "api", name: "#123", result: "human_work", reason: "human: 本物の SSO の設定で AWS にログインできることを確かめる", title: "セッションのコンテナで AWS を使えるようにする", position: null, waits: null }, { kind: "issue", repo: "api", name: "#130", result: "human_work", reason: "human: 本物の SSO の設定で AWS にログインできることを確かめる", title: "v1.4.0 の確認", position: null, waits: null, verifies: [123] }], runs: [] },
        received_at: "2026-01-02T00:00:00.000Z",
      },
    ]),
    "notices.list": listOf([]),
    "notices.mark_read": { ok: true, item: {} },
    "approvals.answer": { ok: true, item: { approval_id: VERIFY_ID, state: "answered", version: 2 } },
  };
  const latest = () => String(world.calls.findLast((c) => c.name === "approvals.get")?.item["approval_id"]);
  Object.defineProperty(world.replies, "approvals.list", { enumerable: true, get: () => listOf(ROWS.filter((row) => open().includes(String(row["approval_id"])))) });
  Object.defineProperty(world.replies, "approvals.get", {
    enumerable: true,
    get: () => {
      const detail = latest() === ASK_ID ? ASK : VERIFY;
      const sent = answers().findLast((c) => String(c.item["approval_id"]) === latest())?.item;
      if (sent === undefined) return { ok: true, item: detail };
      const answer = { word: sent["answer"], reason: sent["reason"] ?? null, option: sent["option"] ?? null, step: sent["step"] ?? null, answered_by_name: "acme", answered_at: "2026-01-02T03:10:00.000Z" };
      return { ok: true, item: { ...detail, state: "answered", waiting_since: null, version: 2, can_answer: false, delivery: "delivered", answer } };
    },
  });
  return world;
}

async function open(page: Page, world: LocalWorld, path: string): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
}

const entry = (page: Page) => page.locator('[data-nav="waiting"]:visible');
const rows = (page: Page) => page.locator('main [data-section="waiting"] [data-row]');
const verifyRow = (page: Page) => rows(page).filter({ hasText: "本物の SSO の設定で" });
const detail = (page: Page) => page.locator('main [data-part="detail"]');
const answersOf = (world: LocalWorld) => world.calls.filter((c) => c.name === "approvals.answer").map((c) => c.item);
const tags = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);

test("検証依頼が、承認・質問と同じ一覧に「検証依頼」として出て件数に入り、種類で絞れる。行には題・セッション・待っている時間・時間の目安が出る", async ({ page }) => {
  await open(page, worldOf([VERIFY_ID, ASK_ID]), "/approvals");
  await expect(rows(page)).toHaveCount(2);
  await expect(entry(page).locator("[data-count]")).toHaveText("2");
  await expect(verifyRow(page)).toContainText("検証依頼");
  await expect(verifyRow(page)).toContainText("acme-dev");
  await expect(verifyRow(page).locator("time")).toHaveAttribute("datetime", "2026-01-02T02:55:00.000Z");
  await expect(verifyRow(page).locator('[data-part="estimate"]')).toHaveText("目安 約 5 分。動いているセッションには影響しない");
  await page.getByLabel("種類で絞る").selectOption({ label: "検証依頼" });
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("本物の SSO の設定で");
  expect(await overflowingLabels(page)).toEqual([]);
  expect(await fits(page)).toBe(true);
});

test("詳細に、5 つの並び（目的・理由・時間と影響と対象へのリンク）・準備・手順・戻し方・答えの欄が決まった順で出て、手順ごとに開く所・すること・こうなれば正しいを見分けられる", async ({ page }) => {
  await open(page, worldOf([VERIFY_ID]), ITEM);
  const material = detail(page).locator('[data-part="verify"]');
  await expect(material).toBeVisible();
  const order = await material.locator(":scope > dl dt, :scope > section > h3").allTextContents();
  expect(order).toEqual(["準備", "手順", "戻し方"]);
  const outline = detail(page).locator('[data-part="outline"]');
  await expect(outline.locator('[data-outline="points"] li')).toHaveCount(3);
  await expect(outline.locator('[data-outline="points"] li').first()).toContainText("#123 を閉じられる");
  await expect(outline.locator('[data-outline="documents"] li')).toHaveText("#123 セッションのコンテナで AWS を使えるようにする（nd ランタイム 0.14.0）");
  const step = (n: number, line: string) => material.locator(`[data-step="${n}"] [data-line="${line}"]`);
  await expect(step(1, "open")).toHaveText("開く所設定 → シークレット");
  await expect(step(1, "do")).toContainText("設定を貼り付けて保存する");
  await expect(step(1, "expect")).toHaveText("こうなれば正しい一覧に 1 行増える");
  await expect(step(2, "open")).toContainText("新しいセッション");
  // 材料の後に、3 つの答えが並ぶ
  const after = await detail(page).evaluate((root) => {
    const verify = root.querySelector('[data-part="verify"]')!;
    const bar = root.querySelector("[data-answers]")!;
    return Boolean(verify.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
  expect(after).toBe(true);
  for (const name of ["期待どおり", "期待と違う", "できない・後で"]) await expect(detail(page).getByRole("button", { name, exact: true })).toBeVisible();
  expect(await smallTargets(page)).toEqual([]);
  expect((await new AxeBuilder({ page }).include('main [data-part="detail"]').withTags(tags).analyze()).violations.map((v) => v.id)).toEqual([]);
});

test("手順に印を付けながら進め、ほかのページへ移って戻っても印が残る", async ({ page }) => {
  await open(page, worldOf([VERIFY_ID]), ITEM);
  await detail(page).getByRole("checkbox", { name: "手順 1 を済みにする" }).check();
  await expect(detail(page).locator('[data-part="verify-progress"]')).toHaveText("2 手順のうち 1 手順に印を付けました");
  // 手順どおりに設定のページへ移り、戻る
  await page.goto("/me");
  await expect(page.getByRole("heading", { level: 1, name: "設定" })).toBeVisible();
  await page.goto(ITEM);
  await expect(detail(page).getByRole("checkbox", { name: "手順 1 を済みにする" })).toBeChecked();
  await expect(detail(page).getByRole("checkbox", { name: "手順 2 を済みにする" })).not.toBeChecked();
  // 会話の横の手順でも、同じ印が見える
  await page.goto(`${SESSION}?panel=verification&id=${VERIFY_ID}`);
  await expect(page.getByRole("complementary", { name: "検証依頼" }).getByRole("checkbox", { name: "手順 1 を済みにする" })).toBeChecked();
});

test("期待と違うは違った手順と起きたこと、できない・後では理由が無いと送れない。文の欄には秘密の値を書かないよう案内を出す", async ({ page }) => {
  const world = worldOf([VERIFY_ID]);
  await open(page, world, ITEM);
  await detail(page).getByRole("button", { name: "期待と違う", exact: true }).click();
  await expect(detail(page).getByLabel("起きたこと")).toBeVisible();
  await expect(detail(page).locator('[data-part="field-hint"]')).toHaveText("パスワード・トークン・鍵などの秘密の値は書かないでください。書いた文は Issue に残ります");
  await detail(page).getByRole("button", { name: "期待と違うと回答する" }).click();
  await expect(detail(page)).toContainText("違った手順を選んでください");
  await expect(detail(page)).toContainText("起きたことを入力してください");
  await detail(page).getByRole("button", { name: "できない・後で", exact: true }).click();
  await detail(page).getByRole("button", { name: "できないと回答する" }).click();
  await expect(detail(page)).toContainText("できない理由を入力してください");
  expect(answersOf(world)).toEqual([]);

  await detail(page).getByRole("button", { name: "期待と違う", exact: true }).click();
  await detail(page).getByRole("radio", { name: "2 新しいセッション" }).check();
  await detail(page).getByLabel("起きたこと").fill("会話が始まらない");
  await detail(page).getByRole("button", { name: "期待と違うと回答する" }).click();
  await expect.poll(() => answersOf(world)).toEqual([expect.objectContaining({ approval_id: VERIFY_ID, answer: "different", step: 2, reason: "会話が始まらない" })]);
});

test("できない・後では「後で」と入力して答えられる", async ({ page }) => {
  const world = worldOf([VERIFY_ID]);
  await open(page, world, ITEM);
  await detail(page).getByRole("button", { name: "できない・後で", exact: true }).click();
  await detail(page).getByRole("button", { name: "「後で」と入力する" }).click();
  await expect(detail(page).getByLabel("できない理由")).toHaveValue("後で");
  await detail(page).getByRole("button", { name: "できないと回答する" }).click();
  await expect.poll(() => answersOf(world)).toEqual([expect.objectContaining({ answer: "cannot", reason: "後で" })]);
});

test("期待どおりで答えて NDF に届くと、一覧・会話・件数の全部から消える", async ({ page }) => {
  const world = worldOf([VERIFY_ID]);
  await open(page, world, SESSION);
  // 会話には検証依頼の行を出さず、帯の回答待ちから一覧のその行へ進む（#1714）
  const band = page.locator(".nd-queue-band [data-group='answer']");
  await expect(band).toHaveText("回答待ち 1");
  await expect(page.locator(`[data-approval="${VERIFY_ID}"]`)).toHaveCount(0);
  await expect(entry(page).locator("[data-count]")).toHaveText("1");
  await band.click();
  await expect(page).toHaveURL(ITEM);
  await detail(page).getByRole("button", { name: "期待どおり", exact: true }).click();
  await expect.poll(() => answersOf(world)).toEqual([expect.objectContaining({ approval_id: VERIFY_ID, answer: "as_expected" })]);
  await expect(rows(page)).toHaveCount(0);
  await expect(entry(page).locator("[data-count]")).toHaveCount(0);
  await page.goto(SESSION);
  await expect(page.locator(".nd-queue-band")).toBeVisible();
  await expect(page.locator(`[data-approval="${VERIFY_ID}"]`)).toHaveCount(0);
  await expect(page.locator(".nd-queue-band [data-group='answer']")).toHaveCount(0);
  await expect(entry(page).locator("[data-count]")).toHaveCount(0);
});

test("進捗の「マージ後の確認」に並ぶ元の Issue の行から、その検証依頼を開ける", async ({ page }) => {
  await open(page, worldOf([VERIFY_ID]), `${SESSION}?panel=queue`);
  const progress = page.getByRole("complementary", { name: "進捗" });
  // 元の Issue（#123）と確認の Issue（#130）が並ぶ（#2035）。依頼は元の Issue の行だけに添える
  const card = progress.locator('section[data-card="verify"]');
  await card.locator(":scope > details > summary").click();
  await expect(card.locator("[data-entry]")).toHaveCount(2);
  await expect(card.locator('[data-entry="api/#130"] [data-part="answer"]')).toHaveCount(0);
  const row = card.locator('[data-entry="api/#123"]');
  await row.getByRole("link", { name: /回答する/ }).click();
  await expect(page).toHaveURL(ITEM);
  await expect(detail(page).locator('[data-part="verify-steps"]')).toContainText("設定 → シークレット");
});

test("会話の横に手順を開いたまま会話を見返せ、はみ出さない", async ({ page }) => {
  await open(page, worldOf([VERIFY_ID]), `${SESSION}?panel=verification&id=${VERIFY_ID}`);
  const panel = page.getByRole("complementary", { name: "検証依頼" });
  await expect(panel.locator('[data-step="1"] [data-line="expect"]')).toContainText("一覧に 1 行増える");
  expect(await fits(page)).toBe(true);
  expect(await overflowingLabels(page)).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);
  // 一覧の詳細でも、はみ出さない
  await page.goto(ITEM);
  await expect(detail(page).locator('[data-part="verify"]')).toBeVisible();
  expect(await fits(page)).toBe(true);
  expect(await overflowingLabels(page)).toEqual([]);
});
