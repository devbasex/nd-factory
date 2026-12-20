import { readFileSync } from "node:fs";
import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { expect, type Frame, type Page, test } from "@playwright/test";
import { type LocalWorld, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// セッションのエディターのパネル（#682。docs/nd-factory/detail/web-screens.md の「エディターのパネル」）。
// 会話の横と広げた形で開くこと・スマートフォンの幅では開かないこと・会話と判断資料の根拠と承認資料の差分のファイルの名前からその行を開くこと・
// 開くファイルと行と接続チケットが、ページの URL と iframe の URL に入らないことを見る。
// エディターのオリジンの読み込むページは偽にし、受けた postMessage を残して、受けられる・つながった・開いた、を返す

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e682";
const SESSION = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;
const EDITOR_ORIGIN = "https://editor.example.com";
const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";
const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map(({ item }) => item);
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const place = { machine_id: MACHINE, container_id: SES, repository: "acme/web" };
// 判断資料（根拠に src/env.ts:10-12）と、設計の承認資料（差分に docs/design.md。Issue は acme/web#12）
const ASK: Row = { ...DETAILS.find((item) => item["gate"] === "ask")!, place };
const DESIGN: Row = { ...DETAILS.find((item) => item["gate"] === "design")!, place };
const rowOf = (detail: Row): Row => ({ ...ROWS.find((row) => row["approval_id"] === detail["approval_id"])!, place, state: "waiting" });

const INPUT = { questions: [{ question: "請求書の一覧の並び順は", header: "並び順", multiSelect: false, options: [{ label: "新しい順", description: "src/invoice/list.ts:42 の今の実装に合わせる" }, { label: "古い順" }] }] };
const QUESTION = `${localQuestionDigest(localQuestionsOf(INPUT))}-1767000000000`;
const asked = JSON.stringify({
  type: "assistant",
  uuid: "a-1",
  timestamp: "2026-01-02T00:00:01.000Z",
  message: { id: "msg-1", role: "assistant", model: "example-model", content: [{ type: "text", text: "並び順が食い違っています。" }, { type: "tool_use", id: "toolu_q", name: "AskUserQuestion", input: INPUT }] },
});

const PROJECTS = (sampleOf("projects.list") as { normal: { items: Row[] }[] }).normal[0]!;
// コンテナのプロジェクトは、枠が読むプロジェクトの一覧にあるもの（無いプロジェクトのコンテナは、チームで絞ると外れる）
const container = {
  machine_id: MACHINE, session_id: SES, project_id: PROJECTS.items[0]!["project_id"], repository: "acme/web", branch: "main", name: null, state: "running", step: null, problem: null,
  unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: ago(9000), updated_at: ago(9000),
};

// エディターのオリジンの読み込むページの偽。受けた postMessage を window.got に残す。開く求めには、メインの作業場所を開いたと返す
const FAKE_LOADER = `<!doctype html><html><body><script>
window.got = [];
const tell = (data) => parent.postMessage(data, "*");
addEventListener("message", (event) => {
  window.got.push(event.data);
  if (event.data.type === "nd-editor.ticket") tell({ type: "nd-editor.linked" });
  if (event.data.type === "nd-editor.open") tell({ type: "nd-editor.opened", place: "main" });
});
tell({ type: "nd-editor.ready" });
</script></body></html>`;

async function open(page: Page, path = SESSION): Promise<LocalWorld> {
  const world = newWorld({
    session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", open_questions: [QUESTION], status: { schema: 1, workspace: { repository: "acme/web-app", commit: "4e1c9a7" } } }),
    machine: { ...newWorld().machine, free_memory_bytes: 8 * 1024 ** 3 },
    replies: {
      "session_containers.list": listOf([container]),
      "projects.list": PROJECTS,
      "approvals.list": listOf([rowOf(ASK), rowOf(DESIGN)]),
      "approvals.get": (item: Row) => ({ ok: true, item: item["approval_id"] === ASK["approval_id"] ? ASK : DESIGN }),
      "local_inputs.list": listOf([]),
      "session_queues.list": listOf([]),
      "session_editors.open": (item: Row) => ({ ok: true, item: { editor_id: "edt_01935b4e-7c2a-7d10-8f3e-00000000ed82", session_id: item["session_id"], relay_url: "wss://relay.example.com/acme-test-ws", editor_origin: EDITOR_ORIGIN, ticket: TICKET, ticket_expires_at: ago(-60) } }),
      "session_editors.close": { ok: true, item: { editor_id: "edt_01935b4e-7c2a-7d10-8f3e-00000000ed82" } },
      "session_editors.extend": { ok: true, item: { editor_id: "edt_01935b4e-7c2a-7d10-8f3e-00000000ed82", link_expires_at: ago(-900) } },
    },
  });
  pushLines(world, [asked]);
  // 枠の一覧が読むほかの操作（チーム・リポジトリなど）は、契約の見本を返す
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  await page.route(`${EDITOR_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: "text/html", body: FAKE_LOADER }));
  await signIn(page, path);
  await expect(page.locator(".nd-question-card")).toContainText("src/invoice/list.ts:42");
  // セッションのコンテナを読んで、エディターを開けると決まるまで待つ（スマートフォンの幅では出ない）
  if (page.viewportSize()!.width >= 640) await expect(editorButton(page)).toBeVisible();
  return world;
}

const editorButton = (page: Page) => page.locator('button[data-part="editor-open"]');
const panel = (page: Page) => page.getByRole("complementary", { name: "エディター" });
const opens = (world: LocalWorld) => world.calls.filter((call) => call.name === "session_editors.open").length;
const loader = (page: Page): Frame | undefined => page.frames().find((frame) => frame.url().startsWith(EDITOR_ORIGIN));
/** 偽の読み込むページが受けた postMessage。枠がまだ無ければ空 */
const got = async (page: Page): Promise<Row[]> => ((await loader(page)?.evaluate(() => (window as unknown as { got?: Row[] }).got)) ?? []) as Row[];
/** 偽の読み込むページが受けた、開く求め */
const openedFiles = async (page: Page) => (await got(page)).filter((m) => m["type"] === "nd-editor.open");

/** 開くファイルと行・接続チケットが、ページの URL と、どの枠の URL にも入っていない */
function expectNothingInUrls(page: Page, words: readonly string[]): void {
  for (const url of [page.url(), ...page.frames().map((frame) => frame.url())]) for (const word of [TICKET, ...words]) expect(url, url).not.toContain(word);
}

test.describe("会話の横に並べる幅", () => {
  test.skip(({ viewport }) => viewport!.width < 1024, "1024 px 以上で見る");

  test("見出しのボタンで会話の横に開き、「広げる」で画面の幅いっぱいに出し、「戻す」とブラウザーの「戻る」で並べた形へ戻る。開き直さない", async ({ page }) => {
    // 会話の欄の下限で幅が抑えられない幅で、会話 2・エディター 3 を見る（side-panel.spec.ts と同じ）
    await page.setViewportSize({ width: 1440, height: 900 });
    const world = await open(page);
    await editorButton(page).click();
    await expect(panel(page)).toBeVisible();
    await expect(page).toHaveURL(/\?panel=editor$/);
    await expect(page.locator(".nd-local-main")).toBeVisible();
    const besideWidth = (await panel(page).boundingBox())!.width;
    await expect(panel(page).locator("iframe")).toHaveAttribute("src", `${EDITOR_ORIGIN}/`);
    await expect.poll(() => got(page)).toEqual([{ type: "nd-editor.ticket", ticket: TICKET }]);

    await panel(page).getByRole("button", { name: "広げる" }).click();
    await expect(page).toHaveURL(/panel=editor&wide=1/);
    await expect(page.locator(".nd-local-main")).toBeHidden();
    // 広げた形は左ペインの右から画面の右端まで。並べた形は、その幅を会話 2・エディター 3 に分けた幅
    const wideBox = (await panel(page).boundingBox())!;
    expect(Math.abs(wideBox.x + wideBox.width - page.viewportSize()!.width)).toBeLessThanOrEqual(1);
    expect(Math.abs(besideWidth - wideBox.width * 0.6)).toBeLessThanOrEqual(2);
    await page.goBack();
    await expect(page).toHaveURL(/\?panel=editor$/);
    await expect(page.locator(".nd-local-main")).toBeVisible();
    await panel(page).getByRole("button", { name: "広げる" }).click();
    await panel(page).getByRole("button", { name: "戻す" }).click();
    await expect(page).toHaveURL(/\?panel=editor$/);
    await expect(page.locator(".nd-local-main")).toBeVisible();
    expect(opens(world)).toBe(1);
    expectNothingInUrls(page, []);
  });

  test("パネルを開いている間は 10 分ごとに接続の期限を延ばし、開き直さない", async ({ page }) => {
    await page.clock.install();
    const world = await open(page);
    const extends_ = () => world.calls.filter((call) => call.name === "session_editors.extend");
    await editorButton(page).click();
    await expect(panel(page)).toBeVisible();
    await expect.poll(() => got(page)).toEqual([{ type: "nd-editor.ticket", ticket: TICKET }]);
    await page.clock.runFor("09:59");
    expect(extends_()).toEqual([]);
    await page.clock.runFor("00:01");
    await expect.poll(() => extends_().map((call) => call.item)).toEqual([{ machine_id: MACHINE, session_id: SES, editor_id: "edt_01935b4e-7c2a-7d10-8f3e-00000000ed82" }]);
    await page.clock.runFor("10:00");
    await expect.poll(() => extends_().length).toBe(2);
    expect(opens(world)).toBe(1);
  });

  test("会話のファイル名:行からパネルでその行を開き、開いていれば開き直さずに移る。GitHub へのリンクは横に残す", async ({ page }) => {
    const world = await open(page);
    const card = page.locator(".nd-question-card");
    await expect(card.getByRole("button", { name: "GitHub" })).toBeVisible();
    await card.getByRole("button", { name: "src/invoice/list.ts:42" }).click();
    await expect(panel(page)).toBeVisible();
    await expect.poll(() => openedFiles(page)).toEqual([{ type: "nd-editor.open", path: "src/invoice/list.ts", line: 42, issue: null }]);
    await card.getByRole("button", { name: "src/invoice/list.ts:42" }).click();
    await expect.poll(async () => (await openedFiles(page)).length).toBe(2);
    expect(opens(world)).toBe(1);
    expectNothingInUrls(page, ["invoice", "list.ts"]);
    // GitHub へのリンクは、今までどおり確かめてから開く
    await card.getByRole("button", { name: "GitHub" }).click();
    await expect(page.getByRole("dialog")).toContainText("https://github.com/acme/web-app/blob/4e1c9a7/src/invoice/list.ts#L42");
  });

  test("判断資料の根拠のファイルの名前から、パネルでその行を開く", async ({ page }) => {
    await open(page, `${SESSION}?panel=question&id=${String(ASK["approval_id"])}&tab=evidence`);
    await page.getByRole("complementary", { name: "判断資料" }).getByRole("button", { name: "src/env.ts:10-12" }).click();
    await expect(panel(page)).toBeVisible();
    await expect.poll(() => openedFiles(page)).toEqual([{ type: "nd-editor.open", path: "src/env.ts", line: 10, issue: null }]);
    expectNothingInUrls(page, ["env.ts"]);
  });

  test("承認資料の差分のファイルの名前から、実行の Issue の作業場所を求めて開き、メインの作業場所を開いたら差分の版と違いうることを出す", async ({ page }) => {
    await open(page, `${SESSION}?panel=approval&id=${String(DESIGN["approval_id"])}`);
    const material = page.getByRole("complementary", { name: "承認資料" });
    await material.getByRole("button", { name: /^差分/ }).click();
    await material.getByRole("button", { name: "+++ b/docs/design.md" }).click();
    await expect(panel(page)).toBeVisible();
    await expect.poll(() => openedFiles(page)).toEqual([{ type: "nd-editor.open", path: "docs/design.md", line: 1, issue: 12 }]);
    await expect(panel(page).locator('[data-part="editor-note"]')).toContainText("差分のバージョンと違う");
    expectNothingInUrls(page, ["design.md"]);
  });
});

test.describe("会話を覆う幅", () => {
  test.skip(({ viewport }) => viewport!.width < 640 || viewport!.width >= 1024, "640 px 以上 1024 px 未満で見る");

  test("広げた形だけで開き、「広げる」は出さない", async ({ page }) => {
    await open(page);
    await editorButton(page).click();
    await expect(panel(page)).toBeVisible();
    await expect(page.locator(".nd-local-main")).toBeHidden();
    await expect(panel(page).getByRole("button", { name: "広げる" })).toBeHidden();
    await expect(panel(page).locator("iframe")).toHaveAttribute("src", `${EDITOR_ORIGIN}/`);
  });
});

test.describe("スマートフォンの幅", () => {
  test.skip(({ viewport }) => viewport!.width >= 640, "640 px 未満で見る");

  test("見出しのボタンを出さず、URL で指しても開かない。ファイルの名前は今までどおり GitHub を開く", async ({ page }) => {
    const world = await open(page, `${SESSION}?panel=editor`);
    await expect(editorButton(page)).toHaveCount(0);
    await expect(panel(page)).toHaveCount(0);
    const card = page.locator(".nd-question-card");
    await expect(card.getByRole("button", { name: "GitHub" })).toHaveCount(0);
    await card.getByRole("button", { name: "src/invoice/list.ts:42" }).click();
    await expect(page.getByRole("dialog")).toContainText("https://github.com/acme/web-app/blob/4e1c9a7/src/invoice/list.ts#L42");
    expect(opens(world)).toBe(0);
  });
});
