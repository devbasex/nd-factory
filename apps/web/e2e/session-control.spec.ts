import { readFileSync } from "node:fs";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, type LocalWorld, listOf, machineRow, newWorld, pushLines, receive, serveLocal, sessionRow } from "./support/local-server.ts";
import { menuShape, oddChoices, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";
import { materialPanel } from "./support/panel.ts";

// セッションの停止・再開・削除（#667）。フロントは指示を送るだけで、マシンが進めた結果は、一覧の行を差し替えて表す

const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a101";
const TALK = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;

let rewritten = 0;
// 行が変わるたびに、書き換えた時刻も進む
const container = (over: Record<string, unknown>) => ({
  machine_id: MACHINE,
  session_id: SES,
  project_id: PROJECT,
  repository: "acme/web",
  branch: null,
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  name: null,
  short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [],
  consultation: null,
  created_at: "2026-01-02T23:00:00.000Z",
  updated_at: new Date(Date.now() + (rewritten += 1)).toISOString(),
  ...over,
});

const become = (world: LocalWorld, over: Record<string, unknown>) => {
  world.replies["session_containers.list"] = listOf([container(over)]);
};
const accept = (world: LocalWorld, name: "stop" | "resume" | "restart" | "delete" | "pause" | "unpause", state: string) => {
  world.replies[`session_containers.${name}`] = { ok: true, item: { session_id: SES, state } };
};
const sent = (world: LocalWorld, name: string) => world.calls.filter((c) => c.name === `session_containers.${name}`).map((c) => c.item);

async function openTalk(page: Page, prepare: (world: LocalWorld) => void = () => {}): Promise<LocalWorld> {
  const world = newWorld({ session: sessionRow({ container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1" }) });
  world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]);
  world.replies["projects.list"] = listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web", shared_document_repository: null }]);
  world.replies["session_queues.list"] = listOf([]);
  world.replies["issue_candidates.list"] = listOf([]);
  become(world, {});
  prepare(world);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, TALK);
  // サインインの押下の後は、利用者プール → 認可コードの戻り（/?code=）と頁が移る。会話の見出しが出て URL が会話へ戻るまで待ち、
  // 呼んだ側の page.evaluate が移動と競り合わないようにする（#1262）
  await expect(page.locator(".nd-local-head")).toBeVisible({ timeout: 10_000 });
  await expect(page).toHaveURL(new RegExp(`${TALK}$`));
  return world;
}

// 使う人の主な流れ。このファイルでは、この 1 件だけを 3 つの幅で打つ
test("動いているセッションを確かめずに停止し、停止中の会話から再開すると、準備のページを経て会話へ戻る", async ({ page }) => {
  // 会話が長くても、停止中の「再開」がスクロールせずに見える（#1135）
  const world = await openTalk(page, (at) => pushLines(at, Array.from({ length: 30 }, (_, i) => humanLine(i + 1, " 長い会話の行".repeat(8)))));
  const head = page.locator(".nd-local-head");
  await head.getByRole("button", { name: "操作" }).click();
  accept(world, "stop", "stopping");
  become(world, { state: "stopping", step: "stop" });
  // 停止は再開すれば続けられるので、確かめのダイアログを出さずにすぐ送る（#1494）
  await head.getByRole("button", { name: "停止", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(head.locator('[data-part="control-progress"]')).toContainText("最長 120 秒");
  expect(sent(world, "stop")).toEqual([{ machine_id: MACHINE, session_id: SES }]);

  // マシンが止めた。会話の最後の状態によらず停止中になり、文は送れない
  become(world, { state: "stopped" });
  await receive(page);
  await expect(head.locator(".nd-badge").first()).toContainText("停止中", { timeout: 10_000 });
  await expect(page.locator(".nd-composer textarea")).toHaveCount(0);

  accept(world, "resume", "resuming");
  become(world, { state: "resuming", step: "claude" });
  // 「開始時に選んだ回だけ渡す」シークレットがあれば、再開の前に選ぶ（#1539）
  const secret = (secret_id: string, name: string, delivery: "always" | "ask") => ({ secret_id, holder: "team", name, kind: "env", delivery, has_value: true });
  world.replies["session_secrets.list"] = listOf([secret("sec_01935b4e-7c2a-7d10-8f3e-00000000f401", "ACME_REGISTRY_TOKEN", "always"), secret("sec_01935b4e-7c2a-7d10-8f3e-00000000f402", "ACME_API_KEY", "ask")]);
  // 「再開」は 1 つだけ出す。スマートフォンの幅では入力欄の場所に、ほかの幅では上に留まる見出しに出す（#1135・#1213）
  const button = page.locator('[data-control="resume"]:visible');
  await expect(button).toHaveCount(1);
  await expect(button).toBeInViewport();
  await button.click();
  const resume = page.getByRole("dialog", { name: "再開するセッションに渡すもの" });
  await expect(resume.locator('[data-part="secrets-given"]')).toContainText("ACME_REGISTRY_TOKEN");
  await resume.getByLabel("ACME_API_KEY").check();
  expect(await smallTargets(page)).toEqual([]);
  expect(await oddChoices(page)).toEqual([]);
  await resume.getByRole("button", { name: "再開" }).click();
  await expect(page.getByRole("heading", { name: "セッションを準備しています" })).toBeVisible();
  expect(sent(world, "resume")).toEqual([{ machine_id: MACHINE, session_id: SES, secret_ids: ["sec_01935b4e-7c2a-7d10-8f3e-00000000f401", "sec_01935b4e-7c2a-7d10-8f3e-00000000f402"] }]);
  become(world, {});
  await receive(page);
  await expect(page).toHaveURL(new RegExp(`${TALK}$`), { timeout: 10_000 });
  await expect(page.locator(".nd-composer textarea")).toBeVisible({ timeout: 10_000 });
});

// 再起動（#1494。session-containers.md の「再起動」）。停止から再開までは API と nd ランタイムが進め、フロントは指示を 1 回送るだけ
test("「⋯」の「再起動」は確かめずにすぐ送り、再起動の進みを出し、再開して動き出すと会話へ戻る。途中は停止と削除で取りやめられる（#1494）", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop", "幅を変えても同じ道を通る");
  const world = await openTalk(page);
  const head = page.locator(".nd-local-head");
  await head.getByRole("button", { name: "操作" }).click();
  accept(world, "restart", "stopping");
  become(world, { state: "stopping", step: "stop", restarting: true });
  await head.getByRole("button", { name: "再起動", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(head.locator('[data-part="control-progress"]')).toContainText("再起動しています", { timeout: 10_000 });
  expect(sent(world, "restart")).toEqual([{ machine_id: MACHINE, session_id: SES }]);
  // 再起動の途中は、停止と削除で再開を取りやめられる
  await head.getByRole("button", { name: "操作" }).click();
  await expect(head.getByRole("button", { name: "再起動をキャンセルして停止", exact: true })).toBeVisible();
  await expect(head.getByRole("button", { name: "削除", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  // マシンが止めた後に、API が再開を指示し、動き出した
  become(world, {});
  await receive(page);
  await expect(page.locator(".nd-composer textarea")).toBeVisible({ timeout: 10_000 });
  await expect(page).toHaveURL(new RegExp(`${TALK}$`));
});

// 一時停止と再開（#3007。docs/nd-factory/session-pause.md の「フロント」）
test("「⋯」の「一時停止」は確かめずにすぐ送り、一覧と見出しが「一時停止中」になり、「再開」で会話へ戻る。390 px の幅でも「⋯」の項目がはみ出さない（#3007）", async ({ page }) => {
  test.skip(test.info().project.name !== "phone", "一番狭い幅で打つ。幅を変えても同じ道を通る");
  await page.setViewportSize({ width: 390, height: 844 });
  // 応答の途中で一時停止する
  const world = await openTalk(page, (at) => {
    become(at, { pausable: true });
    at.session = sessionRow({ ...at.session, state: { kind: "working", at: new Date().toISOString() } });
  });
  await expect(page.locator(".nd-activity")).toBeVisible({ timeout: 10_000 });
  const head = page.locator(".nd-local-head");
  const opener = head.getByRole("button", { name: "操作" });
  const panel = head.locator(".nd-menu-panel");
  const outside = () =>
    panel.locator(".nd-menu-item, .nd-note").evaluateAll((all) =>
      all.flatMap((el) => {
        el.scrollIntoView({ block: "nearest" });
        const { left, right } = el.getBoundingClientRect();
        return left >= 0 && right <= innerWidth && el.scrollWidth <= el.clientWidth ? [] : [`${el.textContent} ${left}-${right}`];
      }),
    );
  const pageOverflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

  await opener.click();
  const pause = panel.getByRole("button", { name: "一時停止", exact: true });
  await expect(pause).toBeVisible();
  expect([await outside(), await pageOverflow()]).toEqual([[], 0]);
  expect(await smallTargets(page)).toEqual([]);
  accept(world, "pause", "pausing");
  become(world, { state: "pausing", paused_at: new Date().toISOString() });
  await pause.click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(head.locator('[data-part="control-progress"]')).toContainText("一時停止しています", { timeout: 10_000 });
  expect(sent(world, "pause")).toEqual([{ machine_id: MACHINE, session_id: SES }]);

  become(world, { state: "paused", paused_at: new Date().toISOString() });
  await receive(page);
  await expect(head.locator(".nd-badge").first()).toContainText("一時停止中", { timeout: 10_000 });
  await expect(head.locator(".nd-badge").first()).toHaveAttribute("data-tone", "paused");
  await expect(head.locator('[data-part="control-paused"]')).toContainText("再開すると、止めた所から続きます");
  await expect(page.locator('[data-local-session="claude-1"]').first()).toHaveAttribute("data-state", "paused");
  // 凍った会話を、動いているとも切断とも出さない
  await expect(page.locator(".nd-activity")).toHaveCount(0);
  await opener.click();
  await expect(panel.getByRole("button", { name: "再開", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "一時停止", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "再起動", exact: true })).toHaveCount(0);
  expect([await outside(), await pageOverflow()]).toEqual([[], 0]);
  await page.keyboard.press("Escape");

  accept(world, "unpause", "unpausing");
  become(world, { state: "unpausing" });
  await head.locator('.nd-local-actions > .nd-control-buttons [data-control="unpause"]').click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(head.locator('[data-part="control-progress"]')).toContainText("再開しています", { timeout: 10_000 });
  expect([sent(world, "unpause"), sent(world, "resume")]).toEqual([[{ machine_id: MACHINE, session_id: SES }], []]);
  become(world, { pausable: true });
  await receive(page);
  await expect(head.locator(".nd-badge").first()).not.toContainText("一時停止中", { timeout: 10_000 });
});

// 一時停止の間の文・承認の回答・進捗（#3236。docs/nd-factory/session-pause.md の「文と答え」と「フロント」）
test("一時停止中に送った文と承認の回答は「再開すると渡します」と添えて残り、進捗は「一時停止中」と止めた時点の値であることを出す（#3236）", async ({ page }) => {
  const words = "再開したら続きもお願い";
  const input = { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303", question_id: null, answers: [words], state: "pending", created_at: new Date().toISOString() };
  const sample = (sampleOf("approvals.get") as { normal: { item: Record<string, unknown> }[] }).normal[2]!.item;
  const approval: Record<string, unknown> = { ...sample, place: { ...(sample["place"] as Record<string, unknown>), machine_id: MACHINE, container_id: SES } };
  const pausedAt = new Date(Date.now() - 60 * 60_000).toISOString();
  const startedAt = new Date(Date.parse(pausedAt) - 12 * 60_000 - 1_000).toISOString();
  const run = { repo: "web", issue: 34, result: "running", step: "build", reason: null, pr: null, usd: 0, started_at: startedAt, updated_at: pausedAt, steps: null };
  const item = { kind: "issue", repo: "web", github: "acme/web", name: "#34", result: "running", reason: null, title: "一覧を直す", position: null, waits: null };
  const world = await openTalk(page, (at) => {
    become(at, { state: "paused", paused_at: pausedAt });
    at.replies["session_queues.list"] = listOf([{ machine_id: MACHINE, session_id: SES, received_at: pausedAt, queue: { status_version: "1", state: "running", concurrency: 1, running: 1, items: [item], runs: [run] } }]);
    at.replies["local_inputs.create"] = { ok: true, item: { input_id: input.input_id } };
    Object.defineProperty(at.replies, "local_inputs.list", { enumerable: true, get: () => listOf(at.calls.some((c) => c.name === "local_inputs.create") ? [input] : []) });
    at.replies["approvals.get"] = { ok: true, item: approval };
    at.replies["approvals.answer"] = { ok: true, item: { approval_id: approval["approval_id"] } };
  });

  // スマートフォンの幅では入力の間に帯を隠すので、書く前に見る
  const band = page.locator(".nd-queue-band");
  await expect(band.locator('[data-group="frozen"] .nd-badge')).toBeVisible();
  await expect(band.locator('[data-group="frozen"]')).toContainText("一時停止中");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // 送った文は、待たずに理由を添えて会話に残る
  await page.locator(".nd-composer textarea").fill(words);
  await page.getByRole("button", { name: "送る" }).click();
  await expect(page.locator(".nd-chat-flow li").filter({ hasText: words }).locator('[data-part="sent-state"]')).toContainText("再開すると渡します");

  await page.goto(`${TALK}?panel=queue`);
  const progress = page.getByRole("complementary", { name: "進捗" });
  await expect(progress.locator('[data-part="queue-frozen"] .nd-badge')).toHaveAttribute("data-tone", "paused");
  await expect(progress.locator('[data-part="queue-frozen"]')).toContainText("一時停止中のため、止めた時点の値です");
  await expect(progress.locator('[data-entry="web/#34"]')).toContainText("一覧を直す");
  await expect(progress.locator('[data-entry="web/#34"] [data-part="row-elapsed"]')).toHaveText("12 分");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // 承認の回答
  await page.goto(`${TALK}?panel=approval&id=${String(approval["approval_id"])}`);
  const material = materialPanel(page, "承認資料");
  const approve = material.getByRole("button", { name: "承認", exact: true });
  await expect(approve).toBeVisible();
  world.replies["approvals.get"] = { ok: true, item: { ...approval, state: "answered", delivery: "pending", answer: { word: "approved", reason: null, option: null, step: null, answered_by_name: "acme", developer_mode: null, answered_at: new Date().toISOString() } } };
  await approve.click();
  await expect(material.locator("[data-answered]")).toContainText("承認");
  await expect(material).toContainText("一時停止中です。再開すると渡します");
});

test("未保存の変更があるセッションは、数を確かめるまで削除されず、数が変わったら聞き直す", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop", "幅を変えても同じ道を通る");
  const world = await openTalk(page);
  const head = page.locator(".nd-local-head");
  const askDelete = async () => {
    await head.getByRole("button", { name: "操作" }).click();
    await head.getByRole("button", { name: "削除", exact: true }).click();
  };
  accept(world, "delete", "deleting");
  const kept = head.locator('[data-part="control-unsaved"]');

  // 1 回目は数を持たずに送る。マシンは消さずに数を返す
  await askDelete();
  const first = { changes: 2, commits: 1, stashes: 0, unknown: false };
  become(world, { unsaved: first });
  await page.getByRole("dialog", { name: "セッションを削除しますか" }).getByRole("button", { name: "削除する" }).click();
  await receive(page);
  await expect(kept).toContainText("保存していない変更 2 件 ・ push していないコミット 1 件 ・ stash 0 件", { timeout: 10_000 });
  expect(sent(world, "delete")).toEqual([{ machine_id: MACHINE, session_id: SES }]);

  // 確かめるダイアログに数が出る。取りやめれば何も送らない
  const confirm = page.getByRole("dialog", { name: "未保存の変更も削除しますか" });
  await askDelete();
  await expect(confirm).toContainText("保存していない変更 2 件");
  await confirm.getByRole("button", { name: "キャンセル" }).click();
  expect(sent(world, "delete")).toHaveLength(1);

  // 見せた数を添えて送る。その間に数が変わっていれば、新しい数で聞き直す
  await askDelete();
  const second = { ...first, changes: 3 };
  become(world, { unsaved: second });
  await confirm.getByRole("button", { name: "変更も含めて削除する" }).click();
  await expect.poll(() => sent(world, "delete").at(-1)).toEqual({ machine_id: MACHINE, session_id: SES, confirmed: first });
  await receive(page);
  await expect(kept).toContainText("保存していない変更 3 件", { timeout: 10_000 });

  await askDelete();
  await expect(confirm).toContainText("保存していない変更 3 件");
  world.replies["session_containers.list"] = listOf([]);
  await confirm.getByRole("button", { name: "変更も含めて削除する" }).click();
  await expect.poll(() => sent(world, "delete").at(-1)).toEqual({ machine_id: MACHINE, session_id: SES, confirmed: second });
  await receive(page);
  // コンテナが無くなると、「⋯」に停止と削除を出さない
  await expect(head.locator('[data-part="head-name"]')).toHaveCount(0, { timeout: 10_000 });
  await head.getByRole("button", { name: "操作" }).click();
  await expect(head.getByRole("button", { name: "削除", exact: true })).toHaveCount(0);
});

test("見出しは、PC の幅とスマートフォンの幅（390 px）のどちらでも、名前・短いセッション ID・「再開」「⋯」「エディター」・「進捗」のボタンが重ならず、はみ出さずに並ぶ（#1197・#1213）", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop", "幅は中で切り替える");
  const world = await openTalk(page);
  // ボタンが一番多い停止中で、折り返すほど長い名前にする
  become(world, { short_id: 12, state: "stopped", name: "ログイン画面の改善とセッションの期限切れの扱いの見直し" });
  await receive(page);
  const head = page.locator(".nd-local-head");
  await expect(head.locator("h1")).toHaveText("ログイン画面の改善とセッションの期限切れの扱いの見直し", { timeout: 10_000 });
  const measure = () =>
    head.locator(".nd-chat-head").evaluate((row) => {
      const box = (el: Element | null) => {
        const r = el!.getBoundingClientRect();
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
      };
      const buttons = [...row.querySelectorAll(".nd-local-actions > * button, .nd-local-actions > button")].filter((el) => el.getClientRects().length > 0).map(box);
      return { name: box(row.querySelector("h1")), actions: box(row.querySelector(".nd-local-actions")), buttons, view: document.documentElement.clientWidth };
    });
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 });
    // 幅を変えた直後は、前の幅のボタン（PC の幅だけの「エディター」など）がまだ残っていることがある。描き分けが済むまで待ってから箱を測る（#1351）
    await expect.poll(async () => (await measure()).buttons.length, { timeout: 10_000 }).toBe(width < 640 ? 2 : 4);
    const boxes = await measure();
    const overlaps = (a: typeof boxes.name, b: typeof boxes.name) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    // 名前とボタンの列は重ならず、どちらも見える幅の中にある
    expect(overlaps(boxes.name, boxes.actions)).toBe(false);
    expect(boxes.name.right).toBeLessThanOrEqual(boxes.view);
    expect(boxes.actions.right).toBeLessThanOrEqual(boxes.view);
    // ボタンは「再開」「⋯」「エディター」・会話の横のパネルの開閉の 4 つで、折り返さずに 1 行に並ぶ。スマートフォンの幅では、「再開」は入力欄の場所にだけ出し、
    // エディターは開かないのでボタンを出さない（docs/nd-factory/detail/web-panels.md の「エディターのパネル」）
    expect(boxes.buttons).toHaveLength(width < 640 ? 2 : 4);
    expect(new Set(boxes.buttons.map((b) => Math.round(b.top))).size).toBe(1);
    expect(await smallTargets(page)).toEqual([]);
    // スマートフォンの幅では見出しの箱を作らず、上に留める 1 行だけを撮る
    await head.locator(".nd-chat-head").screenshot({ path: test.info().outputPath(`head-${width}.png`) });
  }
});

// 「⋯」の項目の形とキー操作（#1496。docs/nd-factory/detail/local-conversation.md の「操作のメニュー」）。項目の並びと、一覧の行の「⋯」は単体テスト（session-control-flows・session-nav）で確かめる
test("「⋯」の項目は形がそろい、押せない理由がすぐ下に出て、明暗のどちらでも読める。矢印キーで移れ、Esc で閉じると「⋯」に戻る（#1496）", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop", "幅を変えても同じ道を通る");
  const world = await openTalk(page);
  const opener = page.locator(".nd-local-head").getByRole("button", { name: "操作" });
  await opener.click();
  const panel = page.locator(".nd-local-head .nd-menu-panel");
  const item = (name: string) => panel.getByRole("button", { name, exact: true });
  const shape = await menuShape(panel);
  expect(shape.items).toBeGreaterThan(1);
  expect([shape.heights, shape.icons, shape.names, shape.fonts].map((kinds) => kinds.length)).toEqual([1, 1, 1, 1]);
  expect(await smallTargets(page)).toEqual([]);
  // 削除だけが、区切りの下に危険の色で出る。色の出典: ui/tokens.json と ui/tokens.dark.json の color.danger.ink
  const last = panel.locator(".nd-menu-group").last();
  await expect(last.locator(".nd-menu-name")).toHaveText(["削除"]);
  await expect(last).toHaveCSS("border-top-width", "1px");
  for (const [colorScheme, color] of [["light", "rgb(180, 35, 24)"], ["dark", "rgb(255, 155, 148)"]] as const) {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await expect(last.locator(".nd-menu-item")).toHaveCSS("color", color);
    await expect(panel.locator(".nd-menu-item").first()).not.toHaveCSS("color", color);
    const { violations } = await new AxeBuilder({ page }).include(".nd-local-head").withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
    expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), colorScheme).toEqual([]);
  }

  // マシンがオフラインになると、押せない理由を項目のすぐ下に出す。押せない項目にも矢印キーで来られる
  world.machine = machineRow({ ...world.machine, state: "offline" });
  await receive(page);
  await expect(item("停止")).toHaveAccessibleDescription("オフライン");
  const gap = await item("停止").evaluate((el) => el.nextElementSibling!.getBoundingClientRect().top - el.getBoundingClientRect().bottom);
  expect(Math.abs(gap)).toBeLessThanOrEqual(1);
  const toggle = panel.getByRole("switch", { name: "内部の行と思考を表示" });
  await opener.focus();
  for (const next of [toggle, item("シークレットを渡す"), item("ターミナルに接続"), item("再起動"), item("停止"), panel.getByRole("switch", { name: "強制モード" }), item("削除"), toggle]) {
    await page.keyboard.press("ArrowDown");
    await expect(next).toBeFocused();
  }
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(opener).toBeFocused();
});

// スマートフォンの幅では、見出しの 1 行（名前・「⋯」）を上に留める（#1213）。実行のある進捗の帯が、そのすぐ下に留まる
test("スマートフォンの幅で会話を末尾まで送っても、名前と「⋯」が見え続け、「⋯」の項目は帯の下に隠れず、名前をその場で変えられる（#1213・#1250・#1496）", async ({ page }) => {
  test.skip(test.info().project.name !== "phone", "スマートフォンの幅だけ");
  const LONG = "検索の速度の調査と、その後の見直しと、ログイン画面の改善とセッションの期限切れの扱い";
  await page.setViewportSize({ width: 360, height: 640 });
  const now = new Date().toISOString();
  const running = { repo: "-", issue: 569, title: "一覧の並び順を直す", result: "running", step: "step-1", reason: null, pr: null, usd: 0, started_at: now, updated_at: now, steps: null };
  const world = await openTalk(page, (at) => {
    become(at, { short_id: 12, name: LONG });
    at.replies["session_queues.list"] = listOf([{ machine_id: MACHINE, session_id: SES, queue: { status_version: "none", state: null, concurrency: null, running: null, items: [], runs: [running] }, received_at: now }]);
    pushLines(at, Array.from({ length: 60 }, (_, i) => humanLine(i + 1, " 長い会話の行".repeat(8))));
  });
  const name = page.locator('.nd-local-head h1 [data-part="head-name"]');
  const menu = page.getByRole("button", { name: `${LONG} の操作` });
  await expect(page.locator('[data-part="queue-band"][data-empty="false"]')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator(".nd-chat-flow li").first()).toBeAttached({ timeout: 10_000 });
  // 要素の中ほどを押すと、その要素に当たる（ほかの要素に覆われていない）
  const onTop = (locator: Locator) =>
    locator.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    });
  for (const at of ["open", "middle", "end"] as const) {
    if (at !== "open") await page.evaluate((part) => scrollTo(0, document.documentElement.scrollHeight * part), at === "middle" ? 0.5 : 1);
    await expect(name).toBeInViewport({ ratio: 1 });
    await expect(menu).toBeInViewport({ ratio: 1 });
    expect([await onTop(name), await onTop(menu)]).toEqual([true, true]);
  }
  // 留めた行は 1 行（押せる大きさの最小）の高さで、名前は 1 行で省略する
  const [row, min] = await page.locator(".nd-chat-head").evaluate((el) => [el.getBoundingClientRect().height, Number.parseFloat(getComputedStyle(el).getPropertyValue("--size-target-min"))]);
  expect(row).toBeLessThanOrEqual(min! + 0.5);
  await expect(name).toHaveCSS("white-space", "nowrap");

  // 開いた中身は見出しの行のすぐ下から始まり、どの項目も見えていて押せる
  await menu.click();
  const panel = page.locator(".nd-local-head .nd-menu-panel");
  const items = panel.locator(".nd-menu-item");
  await expect(items).toHaveCount(8);
  const [headBottom, panelTop] = await Promise.all([page.locator(".nd-chat-head").evaluate((el) => el.getBoundingClientRect().bottom), panel.evaluate((el) => el.getBoundingClientRect().top)]);
  expect(Math.abs(panelTop - headBottom)).toBeLessThanOrEqual(1);
  const covered = await items.evaluateAll((all) =>
    all.flatMap((el) => {
      // 項目が多いと中身はメニューの中でスクロールする（max-block-size）。項目をメニューの中で見える所へ送ってから測る
      el.scrollIntoView({ block: "nearest" });
      const r = el.getBoundingClientRect();
      // 四隅の内側と中ほどのどこを押しても、その項目に当たる
      const points = [[r.left + 8, r.top + 4], [r.right - 8, r.top + 4], [r.left + 8, r.bottom - 4], [r.right - 8, r.bottom - 4], [r.left + r.width / 2, r.top + r.height / 2]] as const;
      return r.left >= 0 && r.right <= innerWidth && r.height >= 44 && points.every(([x, y]) => el.contains(document.elementFromPoint(x, y))) ? [] : [`${el.textContent} ${r.top}-${r.bottom}`];
    }),
  );
  expect(covered).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();

  // 名前を押すとその場の欄になり、Enter で確定すると見出しに出る
  await name.click();
  const field = page.getByLabel("セッションの名前");
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport({ ratio: 1 });
  world.replies["session_containers.rename"] = { ok: true, item: { session_id: SES, state: "running" } };
  become(world, { short_id: 12, name: "請求の一覧" });
  await field.fill("請求の一覧");
  await page.keyboard.press("Enter");
  await expect.poll(() => sent(world, "rename")).toEqual([{ machine_id: MACHINE, session_id: SES, name: "請求の一覧" }]);
  await expect(page.locator(".nd-local-head h1")).toHaveText("請求の一覧", { timeout: 10_000 });
  expect(await smallTargets(page)).toEqual([]);
});
