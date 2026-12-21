import diffsDoc from "@nd-factory/contracts/generated/dummy/consultation_diffs.list.json" with { type: "json" };
import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json" with { type: "json" };
import themesListDoc from "@nd-factory/contracts/generated/dummy/themes.list.json" with { type: "json" };
import usersGetDoc from "@nd-factory/contracts/generated/dummy/users.get.json" with { type: "json" };
import { expect, type Page, test } from "@playwright/test";
import { type LocalWorld, humanLine, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./support/local-server.ts";
import { signInSaved, stubNetwork, USER_ID } from "./support/network.ts";

// テーマの画面の「説明の資料にする」（#823。docs/nd-factory/detail/work-repository.md の「説明の資料にする」）。
// 値は生成した見本と作り物。3 つの幅の枠（360px・768px・1280px）で打つ

test.use({ serviceWorkers: "allow" });

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const DETAIL = themesGetDoc.normal[0]!.item;
const SAMPLE = diffsDoc.normal[0]!.items[0]!;
const SESSION = SAMPLE.session_id;
const BRIEF = "support/brief-customer.md";
const BRIEF_TEXT = "# 問い合わせの対応の変え方\n\n返事の下書きは AI が作り、送るのは担当者です。\n";
// AI が相談の作業場所に書いた資料の案の差分
const DIFF = {
  ...SAMPLE,
  files: [
    { path: BRIEF, change: "added", patch: `@@ -0,0 +1,3 @@\n${BRIEF_TEXT.split("\n").slice(0, -1).map((line) => `+${line}`).join("\n")}\n` },
    { path: DETAIL.path, change: "modified", patch: "@@ -20,1 +20,2 @@\n ## 渡したもの\n+- [お客様への説明](brief-customer.md)\n" },
  ],
};

const isRead = (name: string) => /\.(list|get|search)$/.test(name);

async function openTheme(page: Page): Promise<LocalWorld> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  const container: Record<string, unknown> = {
    machine_id: DIFF.machine_id,
    session_id: SESSION,
    project_id: PROJECT,
    repository: DETAIL.repository,
    branch: null,
    name: null,
    short_id: 21,
    repository_facts: null,
    consultation: { theme_id: DETAIL.theme_id, web: false, push: null, handover: null },
    continued_run: null,
    dismissed_runs: [],
    dismissed_items: [],
    state: "running",
    step: null,
    problem: null,
    unsaved: null,
    created_at: "2026-01-02T23:00:00.000Z",
    updated_at: "2026-01-02T23:59:00.000Z",
  };
  const world = newWorld({
    session: sessionRow({ machine_id: DIFF.machine_id, container_id: SESSION, place: { name: null } }),
    replies: {
      "users.get": { ok: true, item: { ...usersGetDoc.normal[0]!.item, user_id: USER_ID, work_project_id: PROJECT } },
      "themes.list": themesListDoc.normal[0],
      "themes.get": themesGetDoc.normal[0],
      // 頼むまでは、まだ案が無い
      "consultation_diffs.list": listOf([]),
      "local_inputs.create": { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e303" } },
    },
  });
  pushLines(world, [humanLine(1)]);
  Object.defineProperty(world.replies, "session_containers.list", { enumerable: true, get: () => listOf([container]) });
  // 押されたら、マシンが push を終えたことにする
  Object.defineProperty(world.replies, "consultations.push", {
    enumerable: true,
    get: () => {
      const sent = world.calls.findLast((c) => c.name === "consultations.push")!.item;
      container["consultation"] = { theme_id: DETAIL.theme_id, web: false, push: { commit: sent["commit"], base: DIFF.base, state: "pushed", problem: null }, handover: null };
      world.replies["consultation_diffs.list"] = listOf([]);
      return { ok: true, item: container };
    },
  });
  await serveLocal(page, world);
  await signInSaved(page, "/me?item=work");
  await page.getByRole("link", { name: DETAIL.name }).click();
  await expect(page.locator('[data-section="aim"]')).toContainText("製品を良くする提案");
  if (page.viewportSize()!.width < 1024) await page.getByRole("button", { name: "相談", exact: true }).click();
  return world;
}

const talk = (page: Page) => page.locator(".nd-theme-talk");
const brief = (page: Page) => page.locator('[data-part="brief"]');

test("読む人を選んで頼んだ資料の案は、書く前の差分を読んで「文書に書く」を押すまで文書に入らず、ほかのプロジェクトへ何も出ない", async ({ page }) => {
  const world = await openTheme(page);
  await brief(page).getByLabel("読む人").fill("お客様");
  await brief(page).getByRole("button", { name: "資料の案を頼む" }).click();
  await expect.poll(() => world.calls.filter((c) => c.name === "local_inputs.create").length).toBe(1);
  const asked = world.calls.find((c) => c.name === "local_inputs.create")!;
  // 頼む文は、本人の相談の会話へだけ送る
  expect(asked.item).toMatchObject({ machine_id: DIFF.machine_id, container_id: SESSION });
  expect(String((asked.item["answers"] as string[])[0])).toContain("お客様 に向けた説明の資料の案");

  // AI が案をコミットすると、書く前の差分に出る。押すまでは書かない
  world.replies["consultation_diffs.list"] = listOf([DIFF]);
  // 差分は 5 秒ごとに読み直す（consult.tsx の DIFF_POLL_MS）。次の読み出しを待てるよう、間隔より長く待つ
  await expect(talk(page).locator(`[data-file="${BRIEF}"]`)).toContainText("返事の下書きは AI が作り", { timeout: 10_000 });
  await page.waitForTimeout(500);
  // 読み出しのほかに送ったのは、相談へ頼んだ文だけ。Issue の作成も push も無い
  expect([...new Set(world.calls.map((c) => c.name).filter((name) => !isRead(name)))]).toEqual(["local_inputs.create"]);

  await talk(page).getByRole("button", { name: "文書に書く" }).click();
  await expect(talk(page).locator('[data-part="consult-pushed"]')).toBeVisible();
  expect(world.calls.filter((c) => c.name === "consultations.push").map((c) => c.item["commit"])).toEqual([DIFF.commit]);
  expect(world.calls.some((c) => c.name === "consultations.hand")).toBe(false);
});

test("nd-factory は資料を人に送らない。文書ビューアで本文をコピーするか、GitHub のファイルを開いて取る", async ({ page }) => {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const world = await openTheme(page);
  await expect(brief(page).locator('[data-part="brief-handing"]')).toContainText("nd-factory は資料を人に送りません");
  // 押した後の theme.md と資料を、文書ビューアで読む
  world.replies["repositories.list"] = listOf([{ repo_id: "repo_01935b4e-7c2a-7d10-8f3e-00000000a021", project_id: PROJECT, github_repo: DETAIL.repository, primary: true, added_at: "2026-01-01T00:00:00.000Z", doc_branch: null, doc_paths: ["support"] }]);
  world.replies["documents.list"] = listOf([
    {
      project_id: PROJECT,
      repository: DETAIL.repository,
      branch: "main",
      commit: DETAIL.commit,
      committed_at: "2026-01-03T00:00:00.000Z",
      pull_request: null,
      documents: [{ kind: "document", depth: 0, title: "問い合わせの対応の変え方", path: BRIEF, format: "markdown", size: 100, listed: true, changed: false }],
      outline_errors: [],
      truncated: false,
      untitled: 0,
    },
  ]);
  world.replies["documents.get"] = { ok: true, item: { project_id: PROJECT, repository: DETAIL.repository, commit: DETAIL.commit, path: BRIEF, format: "markdown", text: BRIEF_TEXT } };
  await page.goto(`/p/${PROJECT}/docs?repo=${encodeURIComponent(DETAIL.repository)}&path=${encodeURIComponent(BRIEF)}`);
  await expect(page.locator(".nd-docs-body")).toContainText("送るのは担当者です");
  const before = world.calls.length;
  await page.getByRole("button", { name: "本文をコピー" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(BRIEF_TEXT);
  await expect(page.locator(".nd-docs-version a")).toHaveAttribute("href", `https://github.com/${DETAIL.repository}/blob/${DETAIL.commit}/support/brief-customer.md`);
  // 写しても、サーバーへは何も送らない
  expect(world.calls.slice(before).filter((c) => !isRead(c.name))).toEqual([]);
});
