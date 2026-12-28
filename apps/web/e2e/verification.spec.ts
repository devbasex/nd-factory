import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { waitingRows } from "./support/panel.ts";

// 検証依頼（#1007。docs/nd-factory/detail/decisions.md の「検証依頼」）。自分にしかできない確認が、承認・質問と同じ一覧に手順つきで出て、
// 手順に印を付けながら進めて答えられる。ほかの答え方・手順の並び・種類での絞り込みは単体テスト（test/verify.test.tsx・test/screens.test.tsx・test/bell.test.tsx）が確かめる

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
const VERIFY_ID = String(VERIFY["approval_id"]);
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
  Object.defineProperty(world.replies, "approvals.list", { enumerable: true, get: () => listOf(ROWS.filter((row) => open().includes(String(row["approval_id"])))) });
  Object.defineProperty(world.replies, "approvals.get", {
    enumerable: true,
    get: () => {
      const sent = answers().at(-1)?.item;
      if (sent === undefined) return { ok: true, item: VERIFY };
      const answer = { word: sent["answer"], reason: sent["reason"] ?? null, option: sent["option"] ?? null, step: sent["step"] ?? null, answered_by_name: "acme", developer_mode: null, answered_at: "2026-01-02T03:10:00.000Z" };
      return { ok: true, item: { ...VERIFY, state: "answered", waiting_since: null, version: 2, can_answer: false, delivery: "delivered", answer } };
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
const detail = (page: Page) => page.locator('main [data-part="detail"]');
const answersOf = (world: LocalWorld) => world.calls.filter((c) => c.name === "approvals.answer").map((c) => c.item);

test("帯の回答待ちから検証依頼を開き、手順に印を付けて「期待どおり」で答えると、一覧・会話・件数の全部から消える", async ({ page }) => {
  const world = worldOf([VERIFY_ID]);
  await open(page, world, SESSION);
  // 会話には検証依頼の行を出さず、帯の回答待ちから一覧のその行へ進む（#1714）
  const band = page.locator(".nd-queue-band [data-group='answer']");
  await expect(band).toHaveText("回答待ち 1");
  await expect(entry(page).locator("[data-count]")).toHaveText("1");
  await band.click();
  await expect(page).toHaveURL(ITEM);
  await expect(detail(page).locator('[data-step="1"] [data-line="expect"]')).toHaveText("こうなれば正しい一覧に 1 行増える");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await overflowingLabels(page)).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);
  const tags = ["wcag2a", "wcag2aa", "wcag21aa", "wcag22aa"];
  expect((await new AxeBuilder({ page }).include('main [data-part="detail"]').withTags(tags).analyze()).violations.map((v) => v.id)).toEqual([]);

  // 手順の印は、開き直しても残る
  const step = detail(page).getByRole("checkbox", { name: "手順 1 を済みにする" });
  await step.check();
  await page.reload();
  await expect(step).toBeChecked();

  // 一覧をサイドバーに出してから答え、行が消えるところまで見る
  await entry(page).click();
  await expect(waitingRows(page)).toHaveCount(1);
  await expect(waitingRows(page)).toContainText("検証依頼");
  await detail(page).getByRole("button", { name: "期待どおり", exact: true }).click();
  await expect.poll(() => answersOf(world)).toEqual([expect.objectContaining({ approval_id: VERIFY_ID, answer: "as_expected" })]);
  await expect(waitingRows(page)).toHaveCount(0);
  await expect(entry(page).locator("[data-count]")).toHaveCount(0);
  await page.goto(SESSION);
  await expect(page.locator(".nd-queue-band")).toBeVisible();
  await expect(band).toHaveCount(0);
});
