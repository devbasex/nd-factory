import AxeBuilder from "@axe-core/playwright";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { humanLine, type LocalWorld, listOf, machineRow, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { menuShape, oddChoices, smallTargets } from "./support/measure.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// セッションの停止・再開・削除（#667）。フロントは指示を送るだけで、マシンが進めた結果は、一覧の行を差し替えて表す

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
const accept = (world: LocalWorld, name: "stop" | "resume" | "restart" | "delete", state: string) => {
  world.replies[`session_containers.${name}`] = { ok: true, item: { session_id: SES, state } };
};
// 再起動の進みと理由の場所。スマートフォンの幅では、見出しの知らせが本文と流れるので、入力欄の上に出す（#1908）
const restartNotices = (page: Page): Locator => page.locator((page.viewportSize()?.width ?? 0) < 640 ? '[data-part="dock-restart"]' : ".nd-local-head");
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

test("動いているセッションを確かめずに停止し、停止中の会話から再開すると、準備のページを経て会話へ戻る", async ({ page }) => {
  const world = await openTalk(page);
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
  await expect(head.locator(".nd-badge").first()).toContainText("停止中", { timeout: 10_000 });
  await expect(page.locator(".nd-composer textarea")).toHaveCount(0);

  accept(world, "resume", "resuming");
  become(world, { state: "resuming", step: "claude" });
  // 「開始時に選んだ回だけ渡す」シークレットがあれば、再開の前に選ぶ（#1539）
  const secret = (secret_id: string, name: string, delivery: "always" | "ask") => ({ secret_id, holder: "team", name, kind: "env", delivery, has_value: true });
  world.replies["session_secrets.list"] = listOf([secret("sec_01935b4e-7c2a-7d10-8f3e-00000000f401", "ACME_REGISTRY_TOKEN", "always"), secret("sec_01935b4e-7c2a-7d10-8f3e-00000000f402", "ACME_API_KEY", "ask")]);
  // スマートフォンの幅では、停止中の「再開」は入力欄の場所にだけ出す（#1213）
  await page.locator('[data-control="resume"]:visible').click();
  const resume = page.getByRole("dialog", { name: "再開するセッションに渡すもの" });
  await expect(resume.locator('[data-part="secrets-given"]')).toContainText("ACME_REGISTRY_TOKEN");
  await resume.getByLabel("ACME_API_KEY").check();
  expect(await smallTargets(page)).toEqual([]);
  expect(await oddChoices(page)).toEqual([]);
  await resume.getByRole("button", { name: "再開" }).click();
  await expect(page.getByRole("heading", { name: "セッションを準備しています" })).toBeVisible();
  expect(sent(world, "resume")).toEqual([{ machine_id: MACHINE, session_id: SES, secret_ids: ["sec_01935b4e-7c2a-7d10-8f3e-00000000f401", "sec_01935b4e-7c2a-7d10-8f3e-00000000f402"] }]);
  become(world, {});
  await expect(page).toHaveURL(new RegExp(`${TALK}$`), { timeout: 10_000 });
  await expect(page.locator(".nd-composer textarea")).toBeVisible({ timeout: 10_000 });
});

// 止める・始めるのに失敗したセッション（#1602）。コンテナが動いたままのことがあるので、「停止中」と出さずに見分け、次にすることを添える
test("止めるのに失敗したら「停止中」と出さず、理由の下の「停止」でもう一度止められる。始めるのに失敗したものは「起動に失敗」と出して再開できる（#1602）", async ({ page }) => {
  const world = await openTalk(page);
  const head = page.locator(".nd-local-head");
  // マシンの docker stop が失敗した
  become(world, { state: "failed", step: "stop", problem: { code: "stop_failed", text: "" } });
  await expect(head.locator(".nd-badge").first()).toContainText("停止に失敗", { timeout: 10_000 });
  await expect(head.locator(".nd-badge").first()).not.toContainText("停止中");
  const problem = head.locator('[data-part="control-problem"]');
  await expect(problem).toContainText("コンテナを停止できませんでした");
  // 再開でなく、もう一度止める
  await expect(page.locator('[data-control="resume"]:visible')).toHaveCount(0);
  accept(world, "stop", "stopping");
  await problem.getByRole("button", { name: "停止", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => sent(world, "stop")).toEqual([{ machine_id: MACHINE, session_id: SES }]);
  expect(await smallTargets(page)).toEqual([]);

  // 始めるのに失敗したセッションは、停止中と見分けられ、再開を出す
  become(world, { state: "failed", step: "claude", problem: { code: "container_failed", text: "" } });
  await expect(head.locator(".nd-badge").first()).toContainText("起動に失敗", { timeout: 10_000 });
  await expect(page.locator('[data-control="resume"]:visible')).toHaveCount(1);
  await expect(problem.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
});

// 再起動（#1494。session-containers.md の「再起動」）。停止から再開までは API と nd ランタイムが進め、フロントは指示を 1 回送るだけ
test("「⋯」の「再起動」は確かめずにすぐ送り、再起動の進みを出し、再開して動き出すと会話へ戻る。途中は停止と削除で取りやめられる（#1494）", async ({ page }) => {
  const world = await openTalk(page);
  const head = page.locator(".nd-local-head");
  await head.getByRole("button", { name: "操作" }).click();
  accept(world, "restart", "stopping");
  become(world, { state: "stopping", step: "stop", restarting: true });
  await head.getByRole("button", { name: "再起動", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(restartNotices(page).locator('[data-part="control-progress"]')).toContainText("再起動しています", { timeout: 10_000 });
  expect(sent(world, "restart")).toEqual([{ machine_id: MACHINE, session_id: SES }]);
  // 再起動の途中は、停止と削除で再開を取りやめられる
  await head.getByRole("button", { name: "操作" }).click();
  await expect(head.getByRole("button", { name: "再起動をキャンセルして停止", exact: true })).toBeVisible();
  await expect(head.getByRole("button", { name: "削除", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  // マシンが止めた後に、API が再開を指示し、動き出した
  become(world, { state: "resuming", step: "claude" });
  become(world, {});
  await expect(page.locator(".nd-composer textarea")).toBeVisible({ timeout: 10_000 });
  await expect(page).toHaveURL(new RegExp(`${TALK}$`));
});

// 強制モード（#1494。session-restarts.md の「止める前の支度と強制」）。「⋯」の中のチェックで、再起動・停止・削除を強制に替える
test("「⋯」の「強制モード」は開くたびに外れていて、入れるとメニューを閉じずに 3 つの名前が強制に替わり、強制再起動・強制停止は確かめずに強制で送る（#1494）", async ({ page }) => {
  const world = await openTalk(page);
  const head = page.locator(".nd-local-head");
  const panel = head.locator(".nd-menu-panel");
  const forceMode = head.getByRole("switch", { name: "強制モード" });
  const names = () => panel.locator('[data-control] .nd-menu-name').allTextContents();
  await head.getByRole("button", { name: "操作" }).click();
  await expect(forceMode).not.toBeChecked();
  await forceMode.check();
  await expect(panel).toBeVisible();
  expect(await names()).toEqual(expect.arrayContaining(["強制再起動", "強制停止", "強制削除"]));
  expect(await names()).not.toContain("停止");
  accept(world, "stop", "stopping");
  become(world, { state: "stopping", step: "stop" });
  await head.getByRole("button", { name: "強制停止", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => sent(world, "stop")).toEqual([{ machine_id: MACHINE, session_id: SES, force: true }]);

  // 動き直した後に開き直すと、前の選択を覚えていない
  become(world, {});
  await expect(head.locator('[data-part="control-progress"]')).toHaveCount(0, { timeout: 10_000 });
  await head.getByRole("button", { name: "操作" }).click();
  await expect(forceMode).not.toBeChecked();
  await expect(head.getByRole("button", { name: "停止", exact: true })).toBeVisible();
  await forceMode.check();
  accept(world, "restart", "stopping");
  become(world, { state: "stopping", step: "stop", restarting: true });
  await head.getByRole("button", { name: "強制再起動", exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => sent(world, "restart")).toEqual([{ machine_id: MACHINE, session_id: SES, force: true }]);
  // 再起動の途中の停止と削除は再開を取りやめるだけなので、強制モードを出さない
  await expect(restartNotices(page).locator('[data-part="control-progress"]')).toContainText("再起動しています", { timeout: 10_000 });
  await head.getByRole("button", { name: "操作" }).click();
  await expect(head.getByRole("button", { name: "再起動をキャンセルして停止", exact: true })).toBeVisible();
  await expect(forceMode).toHaveCount(0);
});

// 支度の進みと切り替え（#1494。session-restarts.md の「支度の進みと切り替え」）
test("止める前の支度の段階を出し、支度の途中から強制に切り替えるか、取りやめられる。確かめのダイアログは出さない（#1494）", async ({ page }) => {
  const world = await openTalk(page);
  const head = page.locator(".nd-local-head");
  const prep = head.locator('[data-part="control-prep"]');
  await head.getByRole("button", { name: "操作" }).click();
  accept(world, "stop", "stopping");
  become(world, { state: "stopping", step: "settle" });
  await head.getByRole("button", { name: "停止", exact: true }).click();
  await expect(prep).toHaveAttribute("data-step", "settle", { timeout: 10_000 });
  await expect(prep.locator('[data-part="control-prep-step"]')).toContainText("計画と実行を区切りのよい所で止めています");
  await expect(prep.locator('[data-part="control-prep-overdue"]')).toHaveCount(0);
  // 引継ぎ文書の段階は、対話の会話に直させていることを出す
  become(world, { state: "stopping", step: "handoff" });
  await expect(prep).toHaveAttribute("data-step", "handoff", { timeout: 10_000 });
  await expect(prep.locator('[data-part="control-prep-step"]')).toContainText("引継ぎ文書を今の状態に直させています");

  // 支度の途中から強制に切り替える
  await prep.getByRole("button", { name: "強制に切り替える" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => sent(world, "stop")).toEqual([
    { machine_id: MACHINE, session_id: SES },
    { machine_id: MACHINE, session_id: SES, force: true },
  ]);
  // 強制で止めている間は支度をしないので、支度の操作を出さない
  become(world, { state: "stopping", step: "stop", force: true });
  await expect(prep).toHaveCount(0, { timeout: 10_000 });
  await expect(head.locator('[data-part="control-progress"]')).toBeVisible();

  // push の段階で取りやめると、再開（取りやめ）を送り、動かし続ける
  become(world, { state: "stopping", step: "push" });
  await expect(prep).toHaveAttribute("data-step", "push", { timeout: 10_000 });
  await expect(prep.locator('[data-part="control-prep-step"]')).toContainText("push していないコミットを自分のブランチへ push しています");
  accept(world, "resume", "resuming");
  await prep.getByRole("button", { name: "停止をキャンセル" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => sent(world, "resume")).toEqual([{ machine_id: MACHINE, session_id: SES }]);
  become(world, {});
  await expect(page.locator(".nd-composer textarea")).toBeVisible({ timeout: 10_000 });
});

test("支度が上限を過ぎたら、そう出して強制に切り替えさせる。再起動は強制再起動に、削除は強制削除に切り替える（#1494）", async ({ page }) => {
  const world = await openTalk(page, (w) => become(w, { state: "stopping", step: "settle", restarting: true, updated_at: new Date(Date.now() - 200_000).toISOString() }));
  const head = page.locator(".nd-local-head");
  const prep = head.locator('[data-part="control-prep"]');
  await expect(restartNotices(page).locator('[data-part="control-progress"]')).toContainText("再起動しています", { timeout: 10_000 });
  const restarting = restartNotices(page).locator('[data-part="control-prep"]');
  await expect(restarting.locator('[data-part="control-prep-overdue"]')).toContainText("上限の時間を過ぎました");
  accept(world, "restart", "stopping");
  await restarting.getByRole("button", { name: "強制に切り替える" }).click();
  await expect.poll(() => sent(world, "restart")).toEqual([{ machine_id: MACHINE, session_id: SES, force: true }]);

  // 削除の支度は、確かめを受けた数のまま強制に切り替える。削除は取りやめさせない
  become(world, { state: "deleting", step: "push" });
  await expect(prep).toHaveAttribute("data-step", "push", { timeout: 10_000 });
  await expect(prep.getByRole("button", { name: "停止をキャンセル" })).toHaveCount(0);
  accept(world, "delete", "deleting");
  await prep.getByRole("button", { name: "強制に切り替える" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => sent(world, "delete")).toEqual([{ machine_id: MACHINE, session_id: SES, force: true }]);
});

test("強制削除は、失われるものを示した確かめを通らなければ送らず、確かめた数を添えて強制で送る（#1494）", async ({ page }) => {
  const world = await openTalk(page);
  const head = page.locator(".nd-local-head");
  const askForceDelete = async () => {
    await head.getByRole("button", { name: "操作" }).click();
    await head.getByRole("switch", { name: "強制モード" }).check();
    await head.getByRole("button", { name: "強制削除", exact: true }).click();
  };
  accept(world, "delete", "deleting");
  // 1 回目は数を持たずに送る。マシンは消さずに数を返す
  await askForceDelete();
  const first = page.getByRole("dialog", { name: "強制で削除しますか" });
  await expect(first).toContainText("元に戻せません");
  await first.getByRole("button", { name: "キャンセル" }).click();
  expect(sent(world, "delete")).toEqual([]);
  await askForceDelete();
  const counts = { changes: 2, commits: 1, stashes: 0, unknown: false };
  become(world, { unsaved: counts });
  await first.getByRole("button", { name: "強制で削除する" }).click();
  await expect.poll(() => sent(world, "delete")).toEqual([{ machine_id: MACHINE, session_id: SES, force: true }]);
  await expect(head.locator('[data-part="control-unsaved"]')).toContainText("push していないコミット 1 件", { timeout: 10_000 });

  // 数を見せて確かめる。押すまで送らない
  await askForceDelete();
  const confirm = page.getByRole("dialog", { name: "未保存の変更も強制で削除しますか" });
  await expect(confirm).toContainText("保存していない変更 2 件 ・ push していないコミット 1 件 ・ stash 0 件");
  expect(sent(world, "delete")).toHaveLength(1);
  await confirm.getByRole("button", { name: "変更も含めて強制で削除する" }).click();
  await expect.poll(() => sent(world, "delete").at(-1)).toEqual({ machine_id: MACHINE, session_id: SES, confirmed: counts, force: true });
});

// 再起動が進まないときと、取りやめたとき（#1908）
test("再起動の途中の「停止」は、押す前に再起動をやめることが分かり、押した後と止まった後に、起動しないことと「再開」を出す（#1908）", async ({ page }) => {
  const world = await openTalk(page, (w) => become(w, { state: "stopping", step: "settle", restarting: true }));
  const head = page.locator(".nd-local-head");
  await head.getByRole("button", { name: "操作" }).click();
  await expect(head.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
  accept(world, "stop", "stopping");
  const stop = head.getByRole("button", { name: "再起動をキャンセルして停止", exact: true });
  await expect(stop).toBeVisible();
  become(world, { state: "stopping", step: "settle", problem: { code: "restart_cancelled", text: "" } });
  await stop.click();
  await expect.poll(() => sent(world, "stop")).toEqual([{ machine_id: MACHINE, session_id: SES }]);
  const progress = restartNotices(page).locator('[data-part="control-progress"]');
  await expect(progress).toContainText("再起動をキャンセルして、停止しています", { timeout: 10_000 });
  await expect(progress).toContainText("「再開」");
  await expect(progress).toBeInViewport();

  become(world, { state: "stopped", problem: { code: "restart_cancelled", text: "" } });
  const reason = restartNotices(page).locator('[data-part="control-problem"]');
  await expect(reason).toContainText("再起動をキャンセルして停止したため、起動しません", { timeout: 10_000 });
  await expect(reason).toBeInViewport();
  await expect(page.locator('[data-control="resume"]:visible')).toHaveCount(1);
  await expect(page.locator('[data-control="resume"]:visible')).toBeInViewport();
});

test("再起動が進まないとき、待っている理由と強制への切り替えを、メニューを開かなくても見える所に出す。一覧の行の操作では「停止」より上に出す（#1908）", async ({ page }) => {
  const late = () => new Date(Date.now() - 200_000).toISOString();
  const world = await openTalk(page, (w) => {
    w.machine = { ...w.machine, state: "offline" };
    become(w, { state: "stopping", step: "settle", restarting: true, updated_at: late() });
  });
  const notices = restartNotices(page);
  const force = notices.getByRole("button", { name: "再起動のまま強制に切り替える" });
  const overdue = notices.locator('[data-part="control-prep-overdue"]');
  // nd ランタイムから連絡が無い
  await expect(notices.locator('[data-part="control-unreachable"]')).toBeInViewport({ timeout: 10_000 });
  await expect(notices.locator('[data-part="control-unreachable"]')).toContainText("PC の nd ランタイムから連絡がない");
  await expect(overdue).toHaveCount(0);
  await expect(force).toBeInViewport();
  await expect(page.locator('[data-control="stop"]:visible')).toHaveCount(0);
  expect(await smallTargets(page)).toEqual([]);

  // つながったが、支度の上限を過ぎた
  world.machine = { ...world.machine, state: "online" };
  await expect(overdue).toBeInViewport({ timeout: 10_000 });
  await expect(notices.locator('[data-part="control-unreachable"]')).toHaveCount(0);
  accept(world, "restart", "stopping");
  await force.click();
  await expect.poll(() => sent(world, "restart")).toEqual([{ machine_id: MACHINE, session_id: SES, force: true }]);
  expect(sent(world, "stop")).toEqual([]);

  if ((page.viewportSize()?.width ?? 0) < 768) await page.locator('[data-nav="list"]').click();
  const row = page.locator('.nd-sessions [data-local-session="claude-1"]');
  await row.getByRole("button", { name: "acme-organizer の操作" }).click();
  const top = async (name: string) => (await row.getByRole("button", { name, exact: true }).boundingBox())?.y ?? Number.NaN;
  await expect(row.getByRole("button", { name: "再起動をキャンセルして停止", exact: true })).toBeVisible();
  expect(await top("再起動のまま強制に切り替える")).toBeLessThan(await top("再起動をキャンセルして停止"));
});

test("再起動の停止の後に再開を断られたら、停止中のまま理由と「再開」を出す（#1494）", async ({ page }) => {
  const world = await openTalk(page);
  become(world, { state: "stopped", problem: { code: "resume_refused", text: "team_not_enabled" } });
  const head = page.locator(".nd-local-head");
  await expect(head.locator('[data-part="control-problem"]')).toContainText("再開できませんでした", { timeout: 10_000 });
  await expect(page.locator('[data-control="resume"]:visible')).toBeVisible();
});

test("止める前の支度で push できなかったブランチと、区切れなかった実行を、止めた後に場所と理由を添えて出す（#1494）", async ({ page }) => {
  const world = await openTalk(page);
  become(world, { state: "stopped", stop_left: { unpushed: [{ repository: "web", branch: "main", reason: "protected" }, { repository: "web", branch: "feature/login", reason: "rejected" }], runs: [12], sub_runs: [{ repository: "tools", issue: 12 }] } });
  const head = page.locator(".nd-local-head");
  const unpushed = head.locator('[data-part="control-unpushed"]');
  await expect(unpushed).toContainText("push できなかったブランチ", { timeout: 10_000 });
  await expect(unpushed.locator('li[data-reason="protected"]')).toContainText("web の main");
  await expect(unpushed.locator('li[data-reason="rejected"]')).toContainText("web の feature/login");
  await expect(head.locator('[data-part="control-left-runs"]')).toContainText("#12 ・ tools#12");
  await expect(head.locator('[data-part="control-left-queue"]')).toHaveCount(0);
});

test("止める前に中断しなかったスーパーバイザーを、止めた後に出す（#1494）", async ({ page }) => {
  const world = await openTalk(page);
  become(world, { state: "stopped", stop_left: { unpushed: [], runs: [], queue: true } });
  await expect(page.locator('.nd-local-head [data-part="control-left-queue"]')).toContainText("スーパーバイザー（ndf supervisor）を中断できませんでした", { timeout: 10_000 });
});

test("引継ぎ文書の支度が上限を過ぎたら、強制に切り替えさせる。止めた後に、直さなかった会話と、支度ができなかったことを出す（#1494）", async ({ page }) => {
  const world = await openTalk(page, (w) => become(w, { state: "stopping", step: "handoff", updated_at: new Date(Date.now() - 200_000).toISOString() }));
  const head = page.locator(".nd-local-head");
  const prep = head.locator('[data-part="control-prep"]');
  await expect(prep).toHaveAttribute("data-step", "handoff", { timeout: 10_000 });
  await expect(prep.locator('[data-part="control-prep-overdue"]')).toContainText("上限の時間を過ぎました");
  accept(world, "stop", "stopping");
  await prep.getByRole("button", { name: "強制に切り替える" }).click();
  await expect.poll(() => sent(world, "stop")).toEqual([{ machine_id: MACHINE, session_id: SES, force: true }]);

  become(world, { state: "stopped", stop_left: { unpushed: [], runs: [], handoff_missed: ["organizer", "butler"] } });
  const left = head.locator('[data-part="control-left-handoff"]');
  await expect(left).toContainText("引継ぎ文書を直せなかった会話: organizer ・ butler", { timeout: 10_000 });
  become(world, { state: "stopped", stop_left: { unpushed: [], runs: [], handoff_skipped: "unsupported" } });
  await expect(left).toHaveAttribute("data-reason", "unsupported", { timeout: 10_000 });
  await expect(left).toContainText("引継ぎ文書を直さずに止めました");
});

test("プロジェクトのイメージを組み立てられず共通のイメージで始めたら、そのことと理由を出し、用意できて始め直したら消す（#1576）", async ({ page }) => {
  const world = await openTalk(page);
  become(world, { state: "running", project_image: { code: "build_failed", text: "E: Unable to locate package postgresql-client" } });
  const note = page.locator('.nd-local-head [data-part="control-project-image"]');
  await expect(note).toHaveAttribute("data-reason", "build_failed", { timeout: 10_000 });
  await expect(note).toContainText("プロジェクトのイメージを組み立てられず、共通のイメージで始めました");
  await expect(note).toContainText("組み立てに失敗しました");
  await expect(note.locator('[data-part="control-project-image-text"]')).toHaveText("E: Unable to locate package postgresql-client");
  await expect(note).toContainText(".ndf/session.Dockerfile を直すと");
  become(world, { state: "running", project_image: { code: "invalid", text: "1: from" } });
  await expect(note).toHaveAttribute("data-reason", "invalid", { timeout: 10_000 });
  await expect(note).toContainText("守りの決まりに外れています");
  become(world, { state: "running" });
  await expect(note).toHaveCount(0, { timeout: 10_000 });
});

// 動いているセッションへシークレットを後から渡す（#1440。docs/nd-factory/detail/secrets.md の「動いているセッションへ後から渡す」）
const GIVEN = "sec_01935b4e-7c2a-7d10-8f3e-00000000f401";
const ASKED = "sec_01935b4e-7c2a-7d10-8f3e-00000000f402";
const EMPTY = "sec_01935b4e-7c2a-7d10-8f3e-00000000f403";
const offered = (world: LocalWorld) => {
  const secret = (secret_id: string, name: string, delivery: "always" | "ask", has_value = true) => ({ secret_id, holder: "team", name, kind: "env", delivery, has_value });
  world.replies["session_secrets.list"] = listOf([secret(GIVEN, "ACME_REGISTRY_TOKEN", "always"), secret(ASKED, "ACME_API_KEY", "ask"), secret(EMPTY, "ACME_MISSING", "ask", false)]);
};
const openGive = async (page: Page): Promise<Locator> => {
  const head = page.locator(".nd-local-head");
  await head.getByRole("button", { name: "操作" }).click();
  await head.getByRole("button", { name: "シークレットを渡す" }).click();
  return page.getByRole("dialog", { name: "シークレットを渡しますか" });
};
const gave = (world: LocalWorld) => world.calls.filter((c) => c.name === "session_secrets.give").map((c) => c.item);

test("「シークレットを渡す」の再開が要る知らせから、再起動を始められる（#1494）", async ({ page }) => {
  const world = await openTalk(page, (at) => {
    become(at, {});
    offered(at);
  });
  const dialog = await openGive(page);
  accept(world, "restart", "stopping");
  await dialog.locator('[data-part="give-resume"]').getByRole("button", { name: "再起動" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => sent(world, "restart")).toEqual([{ machine_id: MACHINE, session_id: SES }]);
});

test("動いているセッションに、まだ渡していないシークレットを選んで渡す。候補が 1 件なら選んでおき、「渡す」は人が押す（#1440・#1541）", async ({ page }) => {
  const world = await openTalk(page, (at) => {
    become(at, { secret_ids: [GIVEN] });
    offered(at);
  });
  const dialog = await openGive(page);
  // 渡したものと値の無いものは選ばせない
  await expect(dialog.locator('[data-part="give-ask"] label')).toHaveText(["ACME_API_KEY ・ チーム"]);
  await expect(dialog.locator('[data-part="give-risk"]')).toContainText("すべて読めます");
  const pass = dialog.getByRole("button", { name: "渡す", exact: true });
  await expect(dialog.getByLabel("ACME_API_KEY")).toBeChecked();
  await expect(pass).toBeEnabled();
  expect(gave(world)).toEqual([]);
  expect(await smallTargets(page)).toEqual([]);
  world.replies["session_secrets.give"] = { ok: true, item: { session_id: SES, state: "running" } };
  become(world, { secret_ids: [GIVEN, ASKED] });
  await pass.click();
  await expect(page.locator('.nd-local-head [role="status"]').filter({ hasText: "このセッションに渡すシークレットに追加しました" })).toBeVisible();
  expect(gave(world)).toEqual([{ machine_id: MACHINE, session_id: SES, secret_ids: [ASKED] }]);
});

for (const { why, live, shown } of [
  { why: "仕組みの前に始めたセッションでは、渡すと 1 回の再開が要ることを出す", live: {}, shown: 1 },
  { why: "仕組みのあるセッションには、再開が要ると出さない", live: { live_secrets: true }, shown: 0 },
]) {
  test(`${why}（#1440）`, async ({ page }) => {
    await openTalk(page, (at) => {
      become(at, live);
      offered(at);
    });
    const dialog = await openGive(page);
    await expect(dialog.locator('[data-part="give-ask"]')).toBeVisible();
    await expect(dialog.locator('[data-part="give-resume"]')).toHaveCount(shown);
    if (shown === 1) await expect(dialog.locator('[data-part="give-resume"]')).toContainText("この仕組みの前に始めたセッションです。渡したものは、1 回再開すると届きます。");
    // どちらでも渡す操作は受ける（仕組みの前のセッションでは、次の再開の初期の選択に入る）
    await dialog.getByLabel("ACME_API_KEY").check();
    await expect(dialog.getByRole("button", { name: "渡す", exact: true })).toBeEnabled();
  });
}

// 公開リポジトリでは「いつも渡す」も選ぶ形で返る。前に渡したものを選んでおき、本人が確かめてから渡す（#2229）
const openResume = async (page: Page, world: LocalWorld): Promise<Locator> => {
  accept(world, "resume", "resuming");
  await page.locator('[data-control="resume"]:visible').click();
  return page.getByRole("dialog", { name: "再開するセッションに渡すもの" });
};
const publicSecrets = (world: LocalWorld) => {
  const secret = (secret_id: string, name: string) => ({ secret_id, holder: "team", name, kind: "env", delivery: "ask", has_value: true });
  world.replies["session_secrets.list"] = listOf([secret(GIVEN, "ACME_REGISTRY_TOKEN"), secret(ASKED, "ACME_API_KEY")]);
};

test("再開のダイアログは、前に渡したシークレットを選んでおき、外して再開すると渡さない（#2229）", async ({ page }) => {
  const world = await openTalk(page, (at) => {
    become(at, { state: "stopped", secret_ids: [GIVEN] });
    publicSecrets(at);
  });
  const dialog = await openResume(page, world);
  await expect(dialog.getByLabel("ACME_REGISTRY_TOKEN")).toBeChecked();
  await expect(dialog.getByLabel("ACME_API_KEY")).not.toBeChecked();
  expect(sent(world, "resume")).toEqual([]);
  await dialog.getByLabel("ACME_REGISTRY_TOKEN").uncheck();
  await dialog.getByRole("button", { name: "再開" }).click();
  await expect.poll(() => sent(world, "resume")).toEqual([{ machine_id: MACHINE, session_id: SES, secret_ids: [] }]);
});

test("後から渡したシークレットも、再開のダイアログで選んであり、そのまま再開すると渡る（#2229）", async ({ page }) => {
  const world = await openTalk(page, (at) => {
    become(at, { secret_ids: [GIVEN] });
    publicSecrets(at);
  });
  const give = await openGive(page);
  world.replies["session_secrets.give"] = { ok: true, item: { session_id: SES, state: "running" } };
  await give.getByRole("button", { name: "渡す", exact: true }).click();
  await expect.poll(() => gave(world)).toEqual([{ machine_id: MACHINE, session_id: SES, secret_ids: [ASKED] }]);
  // API が行の secret_ids に足し、マシンが止めた
  become(world, { state: "stopped", secret_ids: [GIVEN, ASKED] });
  await expect(page.locator(".nd-local-head .nd-badge").first()).toContainText("停止中", { timeout: 10_000 });
  const dialog = await openResume(page, world);
  await expect(dialog.getByLabel("ACME_REGISTRY_TOKEN")).toBeChecked();
  await expect(dialog.getByLabel("ACME_API_KEY")).toBeChecked();
  await dialog.getByRole("button", { name: "再開" }).click();
  await expect.poll(() => sent(world, "resume")).toEqual([{ machine_id: MACHINE, session_id: SES, secret_ids: [GIVEN, ASKED] }]);
});

test("渡せるものが無ければ、そう出して渡す操作を押させない（#1440）", async ({ page }) => {
  const world = await openTalk(page, (at) => {
    become(at, { secret_ids: [GIVEN, ASKED] });
    offered(at);
  });
  const dialog = await openGive(page);
  await expect(dialog.locator('[data-part="give-none"]')).toContainText("渡せるシークレットがありません");
  await expect(dialog.getByRole("button", { name: "渡す", exact: true })).toBeDisabled();
  expect(gave(world)).toEqual([]);
});

// 席の無い人・ほかのチームへ移したプロジェクトは、サービスが無いときと同じ not_found で断る。フロントは理由を出す。
// AI からの操作（委任）は、フロントを通らず API で 403 になる（apps/api/test/modules/session-secrets.test.ts）
for (const { why, reply, shown } of [
  { why: "席の無い人・ほかのチームへ移したプロジェクト", reply: { ok: false, status: 404, reason: "not_found" }, shown: "見つからないか、見る権限がありません" },
  { why: "64 件を超える", reply: { ok: false, status: 409, reason: "too_many_secrets" }, shown: "64 件までです" },
]) {
  test(`${why}は断られ、理由を出す（#1440）`, async ({ page }) => {
    const world = await openTalk(page, offered);
    const dialog = await openGive(page);
    await dialog.getByLabel("ACME_API_KEY").check();
    world.replies["session_secrets.give"] = reply;
    await dialog.getByRole("button", { name: "渡す", exact: true }).click();
    await expect(page.locator('.nd-local-head [role="alert"]').filter({ hasText: shown })).toBeVisible();
    expect(gave(world)).toEqual([{ machine_id: MACHINE, session_id: SES, secret_ids: [ASKED] }]);
  });
}

test("止めたセッションと、アカウントのものがすべて渡るミッションのセッションには、シークレットを渡す操作を出さない（#1440）", async ({ page }) => {
  const world = await openTalk(page, (at) => become(at, { state: "stopped" }));
  const head = page.locator(".nd-local-head");
  await expect(head.locator(".nd-badge").first()).toContainText("停止中", { timeout: 10_000 });
  await head.getByRole("button", { name: "操作" }).click();
  await expect(head.getByRole("button", { name: "シークレットを渡す" })).toHaveCount(0);
  become(world, { consultation: { theme_id: "thm_01935b4e-7c2a-7d10-8f3e-00000000c001", web: false, push: null, handover: null } });
  await expect(head.getByRole("button", { name: "停止", exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(head.getByRole("button", { name: "シークレットを渡す" })).toHaveCount(0);
});

// 狭い幅では見出しが本文と流れ、会話は一番下から開くので、停止中の案内の横に「再開」を置く（#1135）
for (const width of [360, 390]) {
  test(`幅 ${width} px で長い停止中の会話を開くと、スクロールせずに案内の横の「再開」が見え、押すと再開する。選ぶものが無ければ確かめを出さない（#1135・#1539）`, async ({ page }) => {
    test.skip(page.viewportSize()!.width >= 640, "見出しの「再開」が上に留まらない幅だけ");
    await page.setViewportSize({ width, height: 760 });
    const world = await openTalk(page, (at) => {
      become(at, { state: "stopped" });
      at.machine = machineRow({ containers: "ready" });
      pushLines(at, Array.from({ length: 60 }, (_, i) => humanLine(i + 1, " 長い会話の行".repeat(8))));
    });
    const resume = page.locator('.nd-composer [data-part="composer-resume"]');
    await expect(resume).toContainText("停止中のセッションです", { timeout: 10_000 });
    const button = resume.getByRole("button", { name: "再開" });
    await expect(button).toBeInViewport();
    await expect(button).toBeEnabled();
    // 会話は一番下から開き、見出しの「再開」は画面の外にある
    await expect(page.locator('.nd-local-head [data-control="resume"]')).not.toBeInViewport();
    expect(await smallTargets(page)).toEqual([]);

    accept(world, "resume", "resuming");
    become(world, { state: "resuming", step: "claude" });
    world.replies["session_secrets.list"] = listOf([{ secret_id: "sec_01935b4e-7c2a-7d10-8f3e-00000000f401", holder: "team", name: "ACME_REGISTRY_TOKEN", kind: "env", delivery: "always", has_value: true }]);
    await button.click();
    await expect(page.getByRole("heading", { name: "セッションを準備しています" })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(sent(world, "resume")).toEqual([{ machine_id: MACHINE, session_id: SES, secret_ids: ["sec_01935b4e-7c2a-7d10-8f3e-00000000f401"] }]);
  });
}

test("見出しが上に留まる幅では、入力欄の場所に「再開」を重ねて出さない（#1135）", async ({ page }) => {
  test.skip(page.viewportSize()!.width < 640, "見出しが上に留まる幅だけ");
  await openTalk(page, (at) => become(at, { state: "stopped" }));
  await expect(page.locator(".nd-local-head").getByRole("button", { name: "再開" })).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.nd-composer [data-part="composer-resume"]')).toContainText("停止中のセッションです");
  await expect(page.locator('.nd-composer [data-part="composer-resume"] [data-control="resume"]')).toBeHidden();
});

test("未保存の変更があるセッションは、数を確かめるまで削除されず、数が変わったら聞き直す", async ({ page }) => {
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
  await expect(kept).toContainText("保存していない変更 3 件", { timeout: 10_000 });

  await askDelete();
  await expect(confirm).toContainText("保存していない変更 3 件");
  world.replies["session_containers.list"] = listOf([]);
  await confirm.getByRole("button", { name: "変更も含めて削除する" }).click();
  await expect.poll(() => sent(world, "delete").at(-1)).toEqual({ machine_id: MACHINE, session_id: SES, confirmed: second });
  // コンテナが無くなると、「⋯」に停止と削除を出さない
  await expect(head.locator('[data-part="head-name"]')).toHaveCount(0, { timeout: 10_000 });
  await head.getByRole("button", { name: "操作" }).click();
  await expect(head.getByRole("button", { name: "削除", exact: true })).toHaveCount(0);
});

test("一覧の行からも、停止・再開・削除ができる", async ({ page }) => {
  const world = await openTalk(page);
  // 狭い幅では、一覧は最初のページにある
  if ((page.viewportSize()?.width ?? 0) < 768) await page.locator('[data-nav="list"]').click();
  const row = page.locator(`.nd-sessions [data-local-session="claude-1"]`);
  const actions = row.getByRole("button", { name: "acme-organizer の操作" });
  await actions.click();
  await expect(row.getByRole("button", { name: "削除", exact: true })).toBeVisible();
  accept(world, "stop", "stopping");
  become(world, { state: "stopped" });
  await row.getByRole("button", { name: "停止", exact: true }).click();

  const folded = page.locator('.nd-sessions [data-group="stopped"]');
  await folded.locator("summary").click({ timeout: 10_000 });
  await actions.click();
  // 削除の指示を送り、マシンが未保存の変更を見つけて残した
  accept(world, "delete", "deleting");
  become(world, { state: "stopped", unsaved: { changes: 1, commits: 0, stashes: 0, unknown: false } });
  await row.getByRole("button", { name: "削除", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "削除する" }).click();
  await expect(row.locator('[data-part="unsaved"]')).toBeVisible({ timeout: 10_000 });
  accept(world, "resume", "resuming");
  become(world, { state: "resuming", step: "image" });
  await row.getByRole("button", { name: "再開" }).click();
  await expect(page).toHaveURL(new RegExp(`/m/${MACHINE}/c/${SES}/sessions/${SES}$`));
  expect(["stop", "delete", "resume"].map((name) => sent(world, name).length)).toEqual([1, 1, 1]);
});

test("見出しの名前を押すとボタンの無い欄になり、Enter・欄の外で確定すると見出しと一覧に出て、Escape で元に戻り、空で確定しても名前は変わらない（#1328）。編集の間も見出しの高さと文字の大きさは変わらない。短いセッション ID は見出しと一覧に出て、検索・コマンドで S12 と入れると移れる（#989・#1197・#1212）", async ({ page }) => {
  const world = await openTalk(page);
  become(world, { short_id: 12 });
  const head = page.locator(".nd-local-head");
  // スマートフォンの幅では、名前の幅を残すため、短いセッション ID のコピーは「⋯」の中にある（#1270）
  if (page.viewportSize()!.width < 640) {
    await expect(async () => {
      await head.locator(".nd-head-menu > .nd-menu-button").click();
      await expect(head.getByRole("button", { name: "短いセッション ID S12 をコピー" })).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 10_000 });
    await page.keyboard.press("Escape");
  } else {
    await expect(head.getByRole("button", { name: "短いセッション ID S12 をコピー" })).toHaveText("S12", { timeout: 10_000 });
  }
  // 見出しに「名前」と「過去の会話」のメニューは無い
  await expect(head.getByRole("button", { name: "名前", exact: true })).toHaveCount(0);
  await expect(head.getByRole("button", { name: "過去の会話" })).toHaveCount(0);

  // 止めたセッションも、マシンへの指示なしに変えられる
  become(world, { short_id: 12, state: "stopped" });
  const name = head.locator('h1 [data-part="head-name"]');
  const before = (await name.textContent()) ?? "";
  const field = head.getByLabel("セッションの名前");
  // 見出しの行の高さと、名前の文字の大きさ
  const measure = (part: string) => head.evaluate((el, at) => [el.querySelector(".nd-chat-head")!.getBoundingClientRect().height, getComputedStyle(el.querySelector(at)!).fontSize], part);
  const shown = await measure('h1 [data-part="head-name"]');
  // 押すと、ボタンの無い欄になる。見出しの高さと文字の大きさは変わらない
  await name.click();
  await expect(field).toBeFocused();
  await expect(head.locator("h1 button")).toHaveCount(0);
  await expect(head.getByRole("button", { name: "名前を保存" })).toHaveCount(0);
  await expect(head.getByRole("button", { name: "自動に戻す" })).toHaveCount(0);
  expect(await measure('h1 input[data-part="rename"]')).toEqual(shown);
  // Escape で送らずに元に戻る
  await field.fill("書きかけ");
  await page.keyboard.press("Escape");
  await expect(head.locator("h1")).toHaveText(before);
  expect(sent(world, "rename")).toEqual([]);

  await name.click();
  await field.fill("ログインの改善");
  world.replies["session_containers.rename"] = { ok: true, item: { session_id: SES, state: "stopped" } };
  become(world, { short_id: 12, state: "stopped", name: "ログインの改善" });
  await page.keyboard.press("Enter");
  await expect(head.locator('[data-part="note"]')).toHaveText("名前を変更しました");
  await expect.poll(() => sent(world, "rename")).toEqual([{ machine_id: MACHINE, session_id: SES, name: "ログインの改善" }]);
  await expect(head.locator("h1")).toHaveText("ログインの改善");
  if ((page.viewportSize()?.width ?? 0) >= 768) {
    const row = page.locator('.nd-sessions [data-local-session="claude-1"]');
    await expect(row.locator(".nd-session-name")).toHaveText("ログインの改善", { timeout: 10_000 });
    // 止めたセッションは畳んだ停止中の中にある。一覧の行では、補足の行に文字だけで出す（#1083）
    await expect(row.locator('.nd-session-meta > [data-part="short-id"]')).toHaveText("S12");
  }

  // 欄の外を押すと、Enter と同じに確定する
  become(world, { short_id: 12, state: "stopped", name: "請求の一覧" });
  await name.click();
  await field.fill("請求の一覧");
  await page.locator(".nd-local-head > p.nd-note").last().click();
  await expect.poll(() => sent(world, "rename").at(-1)).toEqual({ machine_id: MACHINE, session_id: SES, name: "請求の一覧" });
  await expect(head.locator("h1")).toHaveText("請求の一覧", { timeout: 10_000 });

  // 空で確定しても送らず、名前は変わらない。名前の欄に「自動に戻す」は無い（#1328）
  const renames = sent(world, "rename").length;
  await name.click();
  await field.fill("");
  await page.keyboard.press("Enter");
  await expect(head.locator("h1")).toHaveText("請求の一覧");
  expect(sent(world, "rename")).toHaveLength(renames);

  // 検索・コマンドで短いセッション ID を入れると、そのセッションへ移る
  await page.goto("/me");
  await page.getByRole("button", { name: "検索・コマンド" }).click();
  await page.getByRole("combobox", { name: "セッション・プロジェクト・設定・操作を探す" }).fill("S12");
  await expect(page.getByRole("listbox", { name: "候補" }).getByRole("option", { selected: true })).toContainText("S12");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`${TALK}$`));
});

test("一覧の行は、短いセッション ID が付いても高さと名前の幅が変わらず、コピーは行の「⋯」から行う。名前の欄に「自動に戻す」は無く、空では保存できない（#1083・#1328）", async ({ page }) => {
  // 狭い幅は 390 px で見る。一覧の行の頭は、PC の幅ではサイドバー、狭い幅では一覧のページにある
  if (page.viewportSize()!.width < 640) await page.setViewportSize({ width: 390, height: 844 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  // 補足の行は、入りきらない分を折り返す。短いセッション ID が付く前も後も 1 行に収まるよう、フォルダーの名前（name）を短くする。
  // 長いと、折り返す所がフォントの字幅で変わり、環境によって高さが変わる（#2149）
  const world = newWorld({ session: sessionRow({ name: "web", container_id: SES, place: { name: "web" }, place_state: "running", session_id: "claude-1" }) });
  world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]);
  world.replies["projects.list"] = listOf([{ project_id: PROJECT, team_id: TEAM, name: "acme-web" }]);
  world.replies["session_queues.list"] = listOf([]);
  // 名前の欄が行の幅いっぱいまで使う、長い名前
  const name = "検索の速度の調査と、その後の見直しと、ログイン画面の改善";
  become(world, { name });
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, "/");
  const row = page.locator('.nd-sessions [data-local-session="claude-1"]');
  await expect(row.locator(".nd-session-name")).toHaveText(name, { timeout: 10_000 });
  // 短いセッション ID の無い行は、#989 の前の行と同じ形になる
  const size = () => row.evaluate((li) => [li.getBoundingClientRect().height, li.querySelector(".nd-session-name")!.getBoundingClientRect().width]);
  const before = await size();

  become(world, { name, short_id: 12 });
  await page.evaluate(() => void document.dispatchEvent(new Event("visibilitychange")));
  await expect(row.locator('.nd-session-meta > [data-part="short-id"]')).toHaveText("S12", { timeout: 10_000 });
  expect(await row.locator(".nd-short-id").count()).toBe(0);
  expect(await size()).toEqual(before);

  await row.getByRole("button", { name: `${name} の操作` }).click();
  // 名前の欄に「自動に戻す」は無く、空にした間は保存できない（#1328）
  await row.getByRole("button", { name: "名前を変更" }).click();
  const form = page.getByRole("dialog", { name: "名前を変更" });
  await expect(form.getByLabel("セッションの名前")).toHaveValue(name);
  await expect(form.getByRole("button", { name: "自動に戻す" })).toHaveCount(0);
  await form.getByLabel("セッションの名前").fill("");
  await expect(form.getByRole("button", { name: "名前を保存" })).toBeDisabled();
  // 書き換えて Enter で確定すると、ダイアログを閉じ、項目へフォーカスを戻す（#1496）
  world.replies["session_containers.rename"] = { ok: true, item: { session_id: SES, state: "running" } };
  await form.getByLabel("セッションの名前").fill("請求の一覧");
  await page.keyboard.press("Enter");
  await expect(form).toHaveCount(0);
  expect(sent(world, "rename")).toEqual([{ machine_id: MACHINE, session_id: SES, name: "請求の一覧" }]);
  await expect(row.getByRole("button", { name: "名前を変更" })).toBeFocused();
  await row.getByRole("button", { name: "短いセッション ID S12 をコピー" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("S12");
});

test("見出しは、PC の幅とスマートフォンの幅（390 px）のどちらでも、名前・短いセッション ID・「再開」「⋯」「エディター」・補助パネルの開閉が重ならず、はみ出さずに並ぶ（#1197・#1213）", async ({ page }) => {
  test.skip(test.info().project.name !== "desktop", "幅は中で切り替える");
  const world = await openTalk(page);
  // ボタンが一番多い停止中で、折り返すほど長い名前にする
  become(world, { short_id: 12, state: "stopped", name: "ログイン画面の改善とセッションの期限切れの扱いの見直し" });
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
    // 名前とボタンの列は重ならず、どちらも画面の中にある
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

// 「⋯」のまとまりと項目の形（#1496。docs/nd-factory/detail/local-conversation.md の「操作のメニュー」）
test.describe("「⋯」のメニュー（#1496）", () => {
  const A11Y = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
  const openMenu = async (page: Page): Promise<{ opener: Locator; panel: Locator }> => {
    const opener = page.locator(".nd-local-head").getByRole("button", { name: "操作" });
    await opener.click();
    const panel = page.locator(".nd-local-head .nd-menu-panel");
    await expect(panel).toBeVisible();
    return { opener, panel };
  };
  // まとまりごとの、見出しと項目の名前
  const groupsOf = (panel: Locator) =>
    panel.evaluate((el) => [...el.querySelectorAll(".nd-menu-group")].map((group) => [group.querySelector(".nd-menu-heading")?.textContent ?? null, ...[...group.querySelectorAll(".nd-menu-name")].map((name) => name.textContent)]));
  // 項目の形がそろい、明暗のどちらでも読める
  const checkShape = async (page: Page, panel: Locator, scope: string) => {
    const shape = await menuShape(panel);
    expect(shape.items).toBeGreaterThan(1);
    expect([shape.heights, shape.icons, shape.names, shape.fonts].map((kinds) => kinds.length)).toEqual([1, 1, 1, 1]);
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      const { violations } = await new AxeBuilder({ page }).include(scope).withTags(A11Y).analyze();
      expect(violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`), colorScheme).toEqual([]);
      await page.screenshot({ path: test.info().outputPath(`menu-${colorScheme}.png`) });
    }
    expect(await smallTargets(page)).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  };
  // 削除だけが、区切りの下に危険の色で出る
  const checkDelete = async (page: Page, panel: Locator) => {
    const last = panel.locator(".nd-menu-group").last();
    await expect(last.locator(".nd-menu-name")).toHaveText(["削除"]);
    await expect(last).toHaveCSS("border-top-width", "1px");
    // 色の出典: ui/tokens.json と ui/tokens.dark.json の color.danger.ink
    for (const [colorScheme, color] of [["light", "rgb(180, 35, 24)"], ["dark", "rgb(255, 155, 148)"]] as const) {
      await page.emulateMedia({ colorScheme });
      await expect(last.locator(".nd-menu-item")).toHaveCSS("color", color);
      await expect(panel.locator(".nd-menu-item").first()).not.toHaveCSS("color", color);
    }
  };

  test("会話の見出しでは、表示・ツール・セッション・削除のまとまりで並び、項目の形がそろう", async ({ page }) => {
    await openTalk(page, (at) => become(at, { short_id: 12 }));
    const { panel } = await openMenu(page);
    expect(await groupsOf(panel)).toEqual([
      ...(page.viewportSize()!.width < 640 ? [[null, "ID S12 をコピー"]] : []),
      ["表示", "内部の行と思考を表示"],
      ["ツール", "シークレットを渡す", "ターミナルに接続"],
      ["セッション", "再起動", "停止", "強制モード"],
      [null, "削除"],
    ]);
    await checkShape(page, panel, ".nd-local-head");
    await checkDelete(page, panel);
  });

  test("左の一覧の行でも、同じ部品の同じ形で並ぶ", async ({ page }) => {
    await openTalk(page, (at) => become(at, { short_id: 12 }));
    if (page.viewportSize()!.width < 768) await page.locator('[data-nav="list"]').click();
    const row = page.locator('.nd-sessions [data-local-session="claude-1"]');
    await row.getByRole("button", { name: "acme-organizer の操作" }).click();
    const panel = row.locator(".nd-menu-panel");
    expect(await groupsOf(panel)).toEqual([[null, "ID S12 をコピー"], ["表示", "左ペインに固定"], ["セッション", "名前を変更", "再起動", "停止", "強制モード"], [null, "削除"]]);
    await checkShape(page, panel, '.nd-sessions [data-local-session="claude-1"]');
    await checkDelete(page, panel);
  });

  test("押せない項目の理由が、その項目のすぐ下に出て、読み上げでも結び付く", async ({ page }) => {
    await openTalk(page, (at) => {
      at.machine = machineRow({ ...at.machine, state: "offline" });
    });
    const { panel } = await openMenu(page);
    for (const name of ["再起動", "停止", "削除"]) {
      const item = panel.getByRole("button", { name, exact: true });
      await expect(item).toBeDisabled();
      await expect(item).toHaveAccessibleDescription("オフライン");
      const gap = await item.evaluate((el) => el.nextElementSibling!.getBoundingClientRect().top - el.getBoundingClientRect().bottom);
      expect(Math.abs(gap)).toBeLessThanOrEqual(1);
    }
    // PC がつながっていなくても押せる項目には、理由を出さない
    await expect(panel.getByRole("button", { name: "シークレットを渡す" })).toBeEnabled();
    await expect(panel.locator('[data-part="menu-reason"]')).toHaveCount(3);
    await checkShape(page, panel, ".nd-local-head");
  });

  test("矢印キーで項目を移れ、Enter で押せ、Esc で閉じてフォーカスが「⋯」に戻る", async ({ page }) => {
    await openTalk(page);
    const { opener, panel } = await openMenu(page);
    const toggle = panel.getByRole("switch", { name: "内部の行と思考を表示" });
    const item = (name: string) => panel.getByRole("button", { name, exact: true });
    for (const next of [toggle, item("シークレットを渡す"), item("ターミナルに接続"), item("再起動"), item("停止"), panel.getByRole("switch", { name: "強制モード" }), item("削除"), toggle]) {
      await page.keyboard.press("ArrowDown");
      await expect(next).toBeFocused();
    }
    // 切り替えは Enter で替わり、メニューは開いたまま
    await page.keyboard.press("Enter");
    await expect(toggle).toBeChecked();
    await page.keyboard.press("ArrowUp");
    await expect(item("削除")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(opener).toBeFocused();
    // Enter で開いて、項目を Enter で押せる。ダイアログを Esc で閉じると「⋯」へ戻る
    await page.keyboard.press("Enter");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "セッションを削除しますか" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  for (const width of [360, 390]) {
    test(`${width} px の幅で、会話の末尾でも、どの項目も画面の中にあり、ほかの留めた部品の下に隠れない`, async ({ page }) => {
      test.skip(test.info().project.name !== "phone", "幅は中で決める");
      await page.setViewportSize({ width, height: 640 });
      await openTalk(page, (at) => {
        become(at, { short_id: 12 });
        pushLines(at, Array.from({ length: 60 }, (_, i) => humanLine(i + 1, " 長い会話の行".repeat(8))));
      });
      await expect(page.locator(".nd-chat-flow li").first()).toBeAttached({ timeout: 10_000 });
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      const { panel } = await openMenu(page);
      const items = panel.locator(".nd-menu-item");
      await expect(items).toHaveCount(8);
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
      await page.screenshot({ path: test.info().outputPath(`menu-${width}.png`) });
      expect(covered).toEqual([]);
    });
  }
});

// スマートフォンの幅では、見出しの 1 行（名前・「⋯」）を上に留める（#1213）
test.describe("スマートフォンの幅（390 px）の会話の見出し（#1213）", () => {
  test.skip(({ viewport }) => (viewport?.width ?? 0) >= 640, "スマートフォンの幅だけ");
  const LONG = "検索の速度の調査と、その後の見直しと、ログイン画面の改善とセッションの期限切れの扱い";

  async function openLong(page: Page): Promise<LocalWorld> {
    await page.setViewportSize({ width: 390, height: 844 });
    return openTalk(page, (at) => {
      become(at, { short_id: 12, name: LONG });
      pushLines(at, Array.from({ length: 60 }, (_, i) => humanLine(i + 1, " 長い会話の行".repeat(8))));
    });
  }
  // 要素の中ほどを押すと、その要素に当たる（ほかの要素に覆われていない）
  const onTop = (locator: Locator) =>
    locator.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return hit !== null && (hit === el || el.contains(hit));
    });

  test("会話を開くと名前と「⋯」が画面の中に見え、途中と末尾まで送っても見え続ける。留めた行は 1 行の高さを超えない", async ({ page }) => {
    await openLong(page);
    const name = page.locator('.nd-local-head h1 [data-part="head-name"]');
    const menu = page.getByRole("button", { name: `${LONG} の操作` });
    await expect(name).toBeVisible({ timeout: 10_000 });
    await expect(page.locator(".nd-chat-flow li").first()).toBeAttached({ timeout: 10_000 });
    for (const at of ["open", "middle", "end"] as const) {
      if (at === "middle") await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight / 2));
      if (at === "end") await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      await expect(name).toBeInViewport({ ratio: 1 });
      await expect(menu).toBeInViewport({ ratio: 1 });
      expect(await onTop(name)).toBe(true);
      expect(await onTop(menu)).toBe(true);
    }
    // 留めた行は 1 行（押せる大きさの最小）の高さで、名前は 1 行で省略する
    const [row, min] = await page.locator(".nd-chat-head").evaluate((el) => [el.getBoundingClientRect().height, Number.parseFloat(getComputedStyle(el).getPropertyValue("--size-target-min"))]);
    expect(row).toBeLessThanOrEqual(min + 0.5);
    await expect(name).toHaveCSS("white-space", "nowrap");
  });

  test("実行のある進捗の帯がすぐ下に留まっていても、「⋯」の中身は見出しのすぐ下に開き、帯の下に隠れない（#1250）", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const now = new Date().toISOString();
    const running = { repo: "-", issue: 569, title: "一覧の並び順を直す", result: "running", step: "step-1", reason: null, pr: null, usd: 0, started_at: now, updated_at: now, steps: null };
    await openTalk(page, (at) => {
      become(at, { short_id: 12, name: LONG });
      at.replies["session_queues.list"] = listOf([{ machine_id: MACHINE, session_id: SES, queue: { status_version: "none", state: null, concurrency: null, running: null, items: [], runs: [running] }, received_at: now }]);
    });
    const band = page.locator('[data-part="queue-band"][data-empty="false"]');
    await expect(band).toBeVisible({ timeout: 10_000 });
    await page.getByRole("button", { name: `${LONG} の操作` }).click();
    const panel = page.locator(".nd-local-head .nd-menu-panel");
    const items = [panel.getByText("内部の行と思考を表示"), panel.getByText("ターミナルに接続", { exact: true })];
    for (const item of items) {
      await expect(item).toBeVisible();
      expect(await onTop(item)).toBe(true);
    }
    // 開いた中身は、見出しの行のすぐ下から始まる
    const [head, top] = await Promise.all([page.locator(".nd-chat-head").evaluate((el) => el.getBoundingClientRect().bottom), panel.evaluate((el) => el.getBoundingClientRect().top)]);
    expect(Math.abs(top - head)).toBeLessThanOrEqual(1);
    // 閉じると、帯はまた押せる
    await page.keyboard.press("Escape");
    expect(await onTop(band.locator(".nd-queue-open"))).toBe(true);
  });

  test("「⋯」の中身と名前の欄は、画面の外にはみ出さずに使える", async ({ page }) => {
    const world = await openLong(page);
    await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
    const view = 390;
    const inside = (locator: Locator) => locator.evaluate((el, width) => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= width && r.width > 0; }, view);

    const menu = page.getByRole("button", { name: `${LONG} の操作` });
    await menu.click();
    const panel = page.locator(".nd-local-head .nd-menu-panel");
    await expect(panel.getByText("ターミナルに接続", { exact: true })).toBeVisible();
    expect(await inside(panel)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();

    await page.locator('.nd-local-head h1 [data-part="head-name"]').click();
    const field = page.getByLabel("セッションの名前");
    await expect(field).toBeFocused();
    await expect(field).toBeInViewport({ ratio: 1 });
    expect(await inside(field)).toBe(true);
    world.replies["session_containers.rename"] = { ok: true, item: { session_id: SES, state: "running" } };
    become(world, { short_id: 12, name: "請求の一覧" });
    await field.fill("請求の一覧");
    await page.keyboard.press("Enter");
    await expect.poll(() => sent(world, "rename")).toEqual([{ machine_id: MACHINE, session_id: SES, name: "請求の一覧" }]);
    await expect(page.locator(".nd-local-head h1")).toHaveText("請求の一覧", { timeout: 10_000 });
    expect(await smallTargets(page)).toEqual([]);
  });
});
