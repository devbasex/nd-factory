import { expect, type Page, test } from "@playwright/test";
import { listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { overflowingLabels, smallTargets } from "./support/measure.ts";
import { createRuntimeRig } from "./support/nd-runtime.ts";
import { signIn, stubNetwork } from "./support/network.ts";

// 会話の案内で PC を 1 台追加する（#1600。docs/nd-factory/detail/machine-setup.md の「会話の案内で PC を追加する」）。
// コンテナの中の本物の `nd-settings add-pc` が出したリンクを AI の返事に置き、登録のページで登録を終えて会話へ戻るまでを通す。
// 最初のハートビートで会話へ知らせを送るのは API で、machine-registrations.test.ts が確かめる。ここでは、その知らせが会話にどう出るかを見る

type Row = Record<string, unknown>;
const id = (prefix: string, tail: string) => `${prefix}_01935b4e-7c2a-7d10-8f3e-00000000${tail}`;
const MACHINE = id("mch", "e201");
const ADDED = id("mch", "e202");
const SESSION = id("ses", "e421");
const TALK = "organizer-1";
const URL_OF = `/m/${MACHINE}/c/${SESSION}/sessions/${TALK}`;
const CODE = "example-registration-code-1";
const CONFIRM = "123456";

const said = (n: number, text: string): string => JSON.stringify({ type: "assistant", uuid: `a-${n}`, timestamp: "2026-01-02T00:00:00.000Z", message: { id: `msg-${n}`, role: "assistant", model: "example-model", content: [{ type: "text", text }] } });
const registration = (over: Row): Row => ({ ok: true, item: { machine_id: ADDED, step: "waiting", name: null, os: null, update: false, attempts_left: 3, containers: null, runtime_outdated: false, expires_at: "2099-01-03T00:10:00.000Z", ...over } });
const registerPage = (page: Page) => page.locator('main [data-part="machine-register"]');

test("会話の案内のリンクから PC を 1 台登録し、会話へ戻ると、つながった知らせと NDF の認証へのリンクが出る", async ({ page }) => {
  // nd ランタイムの子プロセスを何度も起こすので、既定の 30 秒より長く待つ
  test.setTimeout(90_000);
  const rig = await createRuntimeRig({
    sessions: [SESSION],
    answer: async (route) => route !== "setting_plans/create" ? null : ({ result: { result: "settings", settings: { session: { machine_id: MACHINE, conversation_id: TALK }, account: { display_name: "acme-dev", locale: "ja", conversation_language: "ja", time_zone: "UTC", color_theme: "standard" }, teams: [], projects: [], machines: [], plans: [] } } }),
  });
  try {
    await rig.start();
    const guide = await rig.runSettings(SESSION, "add-pc", undefined, "wsl");
    expect(guide).toMatchObject({ code: 0, err: "" });
    const link = /\[[^\]]+\]\(\S+\)/.exec(guide.out)![0];

    const w = newWorld({ session: sessionRow({ container_id: SESSION, place: { name: SESSION } }) });
    pushLines(w, [said(1, `Docker Desktop の用意ができたら、次を開いてください。\n\n${link}`)]);
    const inputs: Row[] = [];
    w.replies["local_inputs.list"] = () => listOf(inputs);
    w.replies["machine_downloads.list"] = listOf([{ url: "https://example.com/downloads/nd-runtime.mjs", sha256: "a".repeat(64), api_endpoint: "https://api.example.com" }]);
    w.replies["machine_registrations.create"] = { ok: true, item: { machine_id: ADDED, code: CODE, confirm_code: CONFIRM, commands: { macos: `setup --mac --code ${CODE}`, linux: `setup --code ${CODE}` }, expires_at: "2099-01-03T00:10:00.000Z" } };
    w.replies["machine_registrations.get"] = registration({});
    await stubNetwork(page, { loginReady: true, finishLogin: true });
    await serveLocal(page, w);
    await signIn(page, URL_OF);

    // 1 手目: 会話のリンクから、選んだ OS のコマンドが出たページを開く
    await page.getByRole("link", { name: "PC を登録するページを開く" }).click({ timeout: 15_000 });
    const waiting = registerPage(page).locator('[data-step="waiting"]');
    await expect(waiting).toContainText(CODE);
    await expect(waiting.getByRole("button", { name: "Windows（WSL2）", exact: true })).toHaveAttribute("aria-pressed", "true");
    expect(w.calls.filter((call) => call.name === "machine_registrations.create").map((call) => call.item)).toEqual([expect.objectContaining({ guide: { machine_id: MACHINE, session_id: SESSION } })]);
    expect(page.url()).not.toContain(CODE);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(await smallTargets(page)).toEqual([]);

    // 2 手目: PC が見つかったら確認コードを出し、つながって動作環境がそろうと、会話へ戻るボタンが出る。読み直しても会話を覚えている
    w.replies["machine_registrations.get"] = registration({ step: "found", name: "acme-note", os: "wsl" });
    await expect(registerPage(page).locator('[data-part="confirm-code"]')).toHaveText(CONFIRM);
    w.replies["machine_registrations.get"] = registration({ step: "ready", name: "acme-note", os: "wsl", containers: "ready" });
    await expect(registerPage(page).locator('[data-step="done"]')).toContainText("acme-note を登録しました");
    await page.reload();
    await expect(registerPage(page).locator('[data-step="done"]')).toBeVisible({ timeout: 15_000 });
    expect(await overflowingLabels(page)).toEqual([]);

    // 3 手目: 会話へ戻ると、つながった知らせが、人の文と見分けて出る
    inputs.push({ input_id: id("inp", "e381"), question_id: null, answers: [`PC「acme-note」が nd-factory につながりました。NDF の認証を開くリンク: /me?item=auth&machine=${ADDED}`], origin: "machine_added", state: "pending", created_at: new Date().toISOString() });
    await registerPage(page).getByRole("link", { name: "会話に戻って続ける" }).click();
    await expect(page).toHaveURL(new RegExp(`${URL_OF}$`));
    const talk = page.locator(".nd-local-session");
    await expect(talk).toContainText("PC「acme-note」が nd-factory につながりました", { timeout: 15_000 });
    await expect(talk).toContainText("nd-factory からの依頼: 「PC を登録」から送った決まった文");
    // 登録コードと確認コードは、会話に出ない
    for (const value of [CODE, CONFIRM]) await expect(talk).not.toContainText(value);
  } finally {
    await rig.close();
  }
});
