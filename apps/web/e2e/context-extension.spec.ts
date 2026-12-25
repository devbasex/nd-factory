import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { smallTargets } from "./support/measure.ts";
import { CREATED_AT, signIn, stubNetwork } from "./support/network.ts";

// 会話の量の上限の延長のトースト（#2335。docs/nd-factory/context-extension.md の「フロントの動き」）。
// API だけを差し替え、3 つの幅（phone は 360 px）で、押して答える・キーボードだけで答える・ほかのページから会話へ移るを確かめる

type Row = Record<string, unknown>;
const MACHINE = String(machineRow()["machine_id"]);
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e235";
const SESSION = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;

function worldOf(): { world: LocalWorld; container: Row } {
  const container: Row = {
    machine_id: MACHINE, session_id: SES, project_id: "prj_01935b4e-7c2a-7d10-8f3e-00000000a101", repository: "acme/web", branch: "main", name: "請求の直し", state: "running", step: null, problem: null, unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: CREATED_AT, updated_at: CREATED_AT,
    context_extension: { wait_id: "ab".repeat(32), until: new Date(Date.now() + 170_000).toISOString(), answer: null, result: null },
  };
  const world = newWorld({
    // Docker の知らせと重ねる
    machine: machineRow({ collector_state: "docker_unavailable" }),
    session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", status: { schema: 1, context: { used_tokens: 462_000, decide_from: 400_000, limit: 450_000 } } }),
  });
  world.replies = {
    "feature_flags.get": { ok: true, item: { flags: [{ name: "context_extension", on: true }] } },
    "projects.list": listOf([]),
    "teams.list": listOf([]),
    "session_containers.list": () => listOf([{ ...container }]),
    "session_context_extensions.answer": ({ session_id, wait_id, answer }: Row) => {
      container["context_extension"] = { ...(container["context_extension"] as Row), answer };
      return { ok: true, item: { session_id, wait_id, answer } };
    },
  };
  return { world, container };
}

const stack = (page: Page) => page.getByRole("region", { name: "システムメッセージ" });
const ask = (page: Page) => stack(page).locator(`[data-message="extension:${SES}"]`);
const result = (page: Page) => stack(page).locator(`[data-message="extension-result:${SES}"]`);
// 送っている途中の表示は、API へ届く前に出る。届いた答えは expect.poll で待って読む
const answers = (world: LocalWorld) => world.calls.filter(({ name }) => name === "session_context_extensions.answer").map(({ item }) => item["answer"]);
const finish = (container: Row, value: string) => {
  container["context_extension"] = { ...(container["context_extension"] as Row), result: value };
};

async function open(page: Page, path: string) {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const made = worldOf();
  await serveLocal(page, made.world);
  await signIn(page, path);
  await expect(ask(page)).toBeVisible({ timeout: 15_000 });
  return made;
}

test("トーストで「延長する」を押すと送られ、延ばせたことが出て消える。待つ間は、上限で止まっているとは言わない", async ({ page }) => {
  // 現れる動きの途中の薄い色を、コントラストの不足として測らない
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { world, container } = await open(page, SESSION);
  await expect(ask(page)).toContainText("請求の直し");
  await expect(ask(page)).toContainText("10 万トークン延長しますか？");
  await expect(ask(page).getByRole("timer")).toContainText(/残り 2:\d\d/);
  await expect(page.locator(".nd-composer")).toBeVisible();
  await expect(page.locator(".nd-context-limit")).toHaveCount(0);
  // ほかの「対処が要る」より先に出る。640 px 未満は 1 件だけなので、問いだけが見える
  await expect(stack(page).locator("[data-message]").first()).toHaveAttribute("data-message", `extension:${SES}`);
  await expect.poll(() => smallTargets(page)).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  expect((await new AxeBuilder({ page }).include('[data-part="toasts"]').analyze()).violations).toEqual([]);
  for (const name of ["延長する", "延長しない"]) await expect(ask(page).getByRole("button", { name })).toBeInViewport({ ratio: 1 });

  await ask(page).getByRole("button", { name: "延長する" }).click();
  await expect(ask(page)).toContainText("延長しています…");
  await expect(ask(page).getByRole("button", { name: "延長しない" })).toBeDisabled();
  await expect.poll(() => answers(world)).toEqual(["extend"]);
  finish(container, "extended");
  await expect(result(page)).toContainText("10 万トークン延長しました。会話はこのまま続きます");
  await expect(ask(page)).toHaveCount(0);
  // 押した所にポインターがある間は消えない
  await page.mouse.move(5, page.viewportSize()!.height / 2);
  await expect(result(page)).toHaveCount(0, { timeout: 15_000 });
});

test("キーボードだけで「延長しない」に答えられ、再起動を始めたことが出る", async ({ page }) => {
  const { world, container } = await open(page, SESSION);
  await page.locator(".nd-composer textarea").focus();
  const decline = ask(page).getByRole("button", { name: "延長しない" });
  for (let i = 0; i < 60 && !(await decline.evaluate((e) => e === document.activeElement)); i += 1) await page.keyboard.press("Tab");
  await expect(decline).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(ask(page)).toContainText("再起動の用意をしています…");
  await expect.poll(() => answers(world)).toEqual(["decline"]);
  finish(container, "declined");
  await expect(result(page)).toContainText("引継ぎと再起動を始めました");
  await expect(result(page).getByRole("button", { name: "閉じる" })).toBeFocused();
});

test("会話でないページにも出て、「会話を開く」でその会話へ移れる", async ({ page }) => {
  await open(page, "/me");
  await ask(page).getByRole("link", { name: "会話を開く" }).click();
  await expect(page).toHaveURL(new RegExp(`${SESSION}$`));
  await expect(ask(page)).toBeVisible();
});
