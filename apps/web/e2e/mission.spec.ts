import { readFileSync } from "node:fs";
import { expect as baseExpect, type Page, test } from "@playwright/test";
import { snapshotKinds } from "./support/device-db.ts";
import { handedToHuman } from "./support/handed.ts";
import { listOf, type LocalWorld, machineRow, newWorld, serveLocal, sessionRow } from "./support/local-server.ts";
import { goOffline, signIn, signInSaved, stubNetwork, USER_ID } from "./support/network.ts";

// ミッションモードの最初のページと切り替え（#804。docs/nd-factory/mission-mode.md）。2 つの PC とセッションの、答えを待つものと任せているものを
// 1 つの画面にまとめ、順調なものは 1 行にする。見えないチームのプロジェクトは、名前も件数も出さない

// 枠はキューを、一覧を読み終えた後に読む。並べて流すと 5 秒を超えることがあるので、待つ上限を延ばす
const expect = baseExpect.configure({ timeout: 15_000 });

type Row = Record<string, unknown>;
const sampleOf = (op: string): { normal: { item?: Row; items?: Row[] }[] } => JSON.parse(readFileSync(new URL(`../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
const APPROVALS = sampleOf("approvals.list").normal[0]!.items!;
const SAMPLE = APPROVALS.find((row) => row["approval_id"] === "apr_01935b4e-7c2a-7d10-8f3e-00000000d022")!;
const PROJECTS = sampleOf("projects.list").normal[0]!.items!;
const TEAMS = sampleOf("teams.list").normal[0]!.items!;
const THEMES = sampleOf("themes.list").normal[0]!;
const USER = sampleOf("users.get").normal[0]!.item!;

// 見えるのは acme-lab のチームと acme-api のプロジェクトだけ。acme-web は席を失ったチームのプロジェクト
const SEEN_TEAM = TEAMS.find((team) => team["name"] === "acme-lab")!;
const SEEN = PROJECTS.find((project) => project["team_id"] === SEEN_TEAM["team_id"])!;
const LOST = PROJECTS.find((project) => project["team_id"] !== SEEN_TEAM["team_id"])!;
// ndf-home のリポジトリは、見えるプロジェクトにする。見えないプロジェクトのテーマは、見られる範囲を読み終えた後に端末の写しから消える
const WORK_PROJECT = SEEN["project_id"] as string;

const { machine_id: MACHINE } = SAMPLE["place"] as { machine_id: string };
// 画面から始めたセッションのコンテナ。キューを持つのはこれだけ
const CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e811";
const SECOND = "ses_01935b4e-7c2a-7d10-8f3e-00000000e812";
const LOST_CONTAINER = "ses_01935b4e-7c2a-7d10-8f3e-00000000e813";
const MERGE: Row = { ...SAMPLE, place: { ...(SAMPLE["place"] as Row), container_id: CONTAINER } };
const MACHINE2 = "mch_01935b4e-7c2a-7d10-8f3e-00000000e804";
const FIRST_PATH = `/m/${MACHINE}/c/${CONTAINER}/sessions/organizer-1`;

const at = "2026-01-02T00:00:00.000Z";
const container = (machine_id: string, session_id: string, project_id: unknown): Row => ({
  machine_id,
  session_id,
  project_id,
  repository: "acme/api",
  branch: null,
  name: null,
  short_id: null,
  repository_facts: null,
  continued_run: null,
  dismissed_runs: [],
  dismissed_items: [],
  consultation: null,
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  created_at: at,
  updated_at: at,
});
const item = (name: string, result: string): Row => ({ kind: "issue", repo: "acme-api", name, result, reason: null, title: `${name} の題`, position: null, waits: null });
// 失敗は、捌く者が人へ回した形で届く（#1656）
const queue = (machine_id: string, session_id: string, items: Row[], runs: Row[] = []): Row =>
  handedToHuman({
    machine_id,
    session_id,
    queue: { status_version: "1", state: "running", concurrency: 3, running: null, items, runs },
    received_at: new Date().toISOString(),
  });

type Options = {
  // 待っている承認。答えを待つものが無い世界では空にする
  approvals?: readonly Row[];
  // 2 台目の PC の会話が、標準の質問で待つか
  asking?: boolean;
  // 1 台目の PC のキューの項目
  firstItems?: Row[];
  // 1 台目の PC のキューの実行（止まった実行を置く）
  firstRuns?: Row[];
  // 1 台目と 2 台目の PC から最後に届いた時刻
  heartbeat?: string;
  laptopHeartbeat?: string;
  work?: boolean;
};

function worldOf({
  approvals = [MERGE],
  asking = true,
  firstItems = [item("#1", "running")],
  firstRuns = [],
  heartbeat = new Date().toISOString(),
  laptopHeartbeat = new Date().toISOString(),
  work = false,
}: Options = {}): LocalWorld {
  const now = new Date().toISOString();
  const first = sessionRow({ container_id: CONTAINER, place: { name: "dev" }, name: "acme-first", state: { kind: "working", at: now } });
  // 標準の質問（AskUserQuestion）で待つ会話は、開いている質問を持つ。開いている質問の無い asking は、答える先が無いので待つものに数えない（#1343）
  const second = sessionRow({
    machine_id: MACHINE2,
    container_id: SECOND,
    place: { name: "dev-9" },
    session_id: "second-1",
    name: "acme-second",
    ...(asking ? { open_questions: [`${"0".repeat(32)}-1`] } : {}),
    state: { kind: asking ? "asking" : "waiting", at: now },
  });
  const world = newWorld({ session: first, others: [second] });
  world.replies = {
    "machines.list": listOf([machineRow({ last_heartbeat_at: heartbeat }), machineRow({ machine_id: MACHINE2, name: "acme-laptop", last_heartbeat_at: laptopHeartbeat })]),
    "teams.list": listOf([SEEN_TEAM]),
    "projects.list": listOf([SEEN]),
    "approvals.list": listOf(approvals),
    "session_containers.list": listOf([container(MACHINE, CONTAINER, SEEN["project_id"]), container(MACHINE2, SECOND, SEEN["project_id"]), container(MACHINE, LOST_CONTAINER, LOST["project_id"])]),
    "session_queues.list": (one: Row) =>
      listOf(
        [
          queue(MACHINE, CONTAINER, firstItems, firstRuns),
          queue(MACHINE2, SECOND, [item("#2", "queued"), item("#3", "queued")]),
          // 見えないプロジェクトのキュー。件数に数えない
          queue(MACHINE, LOST_CONTAINER, [item("#7", "running"), item("#8", "running"), item("#9", "running"), item("#10", "running"), item("#11", "running")]),
        ].filter((row) => row["session_id"] === one["session_id"]),
      ),
    "notices.list": listOf([]),
    "users.get": { ok: true, item: { ...USER, user_id: USER_ID, ...(work ? { work_project_id: WORK_PROJECT } : {}) } },
    "themes.list": { ...THEMES, items: THEMES.items!.map((set) => ({ ...set, project_id: WORK_PROJECT })) },
  };
  return world;
}

async function open(page: Page, world: LocalWorld, path = "/"): Promise<void> {
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, path);
  // 枠が一覧を読み終えるまで待つ（読めていない間、入口の件数は出ないか「?」）
  await expect(page.locator('[data-nav="waiting"]:visible')).toBeVisible();
}

/** 端末に、ミッションモードへ切り替えた印を先に置く */
const remembered = (page: Page) => page.addInitScript(() => window.localStorage.setItem("nd-mode", "mission"));

const switchTo = (page: Page, mode: "mission" | "chat") => page.locator(`header [data-nav="mode-${mode}"]`);
const moving = (page: Page) => page.locator('main [data-section="moving"]');
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test("切り替えたことの無い端末はチャットモードで開き、1 回の操作でミッションモードへ移り、次に開いたときもミッションモードで始まる", async ({ page }) => {
  await open(page, worldOf());
  await expect(switchTo(page, "mission")).toBeVisible();
  await expect(page.locator(".nd-frame")).toHaveAttribute("data-mode", "chat");
  await expect(page.locator("#side")).toHaveCount(1);
  await switchTo(page, "mission").click();
  await expect(page.locator(".nd-frame")).toHaveAttribute("data-mode", "mission");
  await expect(page.locator('main [data-section="work"]')).toBeVisible();
  // ミッションモードは左ペインと下端の帯を置かない
  await expect(page.locator("#side")).toHaveCount(0);
  await expect(page.locator(".nd-bar")).toHaveCount(0);
  expect(await page.evaluate(() => window.localStorage.getItem("nd-mode"))).toBe("mission");

  await page.reload();
  await expect(page.locator('main [data-section="work"]')).toBeVisible();
  await expect(switchTo(page, "mission")).toHaveAttribute("aria-pressed", "true");

  await switchTo(page, "chat").click();
  await expect(page.locator(".nd-frame")).toHaveAttribute("data-mode", "chat");
  expect(await page.evaluate(() => window.localStorage.getItem("nd-mode"))).toBe("chat");
});

test("どの画面からも 1 回で切り替わる。会話からミッションモードへは、前に見ていたミッションモードの画面へ戻る", async ({ page }) => {
  await remembered(page);
  await open(page, worldOf(), "/approvals");
  await expect(page.locator(".nd-frame")).toHaveAttribute("data-mode", "mission");
  await switchTo(page, "chat").click();
  await expect(page.locator(".nd-frame")).toHaveAttribute("data-mode", "chat");
  await expect(page).toHaveURL(/\/approvals$/);
  await switchTo(page, "mission").click();

  // 会話（R17）は、どちらのモードでもチャットモードの枠で開く
  await page.goto("/?open=runs");
  await page.locator("main [data-part='run-sessions'] a").first().click();
  await expect(page).toHaveURL(/panel=queue/);
  await expect(page.locator(".nd-frame")).toHaveAttribute("data-mode", "chat");
  await switchTo(page, "mission").click();
  await expect(page).toHaveURL(/\/\?open=runs$/);
  await expect(page.locator(".nd-frame")).toHaveAttribute("data-mode", "mission");
});

test("2 つの PC とセッションの答えを待つものと任せているものが 1 つの画面にまとまり、順調なものは 1 行だけで会話やログは出ない", async ({ page }) => {
  await remembered(page);
  await open(page, worldOf());
  const rows = moving(page).locator("[data-row]");
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({ hasText: "acme-first" })).toContainText(String(MERGE["title"]));
  await expect(rows.filter({ hasText: "acme-second" })).toContainText("acme-laptop");
  // 1 台目の実行中 1 件と、2 台目の待機 2 件。見えないプロジェクトの 5 件は数えない
  await expect(moving(page).locator('[data-part="steady"]')).toHaveText("順調 3 件");
  await expect(page.locator("main")).not.toContainText("#2 の題");
  await expect(page.locator("main [data-part='run-sessions']")).toHaveCount(0);
  await expect(page.locator("main .nd-chat, main [data-part='transcript']")).toHaveCount(0);
  // 見えないチームとプロジェクトの名前を出さない
  await expect(page.locator("body")).not.toContainText(String(LOST["name"]));

  // 見たいときだけ、セッションごとの進み具合への入口を開く
  await moving(page).getByRole("button", { name: "開く" }).click();
  await expect(page.locator("main [data-part='run-sessions'] li")).toHaveCount(2);
});

test("最初の画面の行から、その会話の該当する所へ 1 回で移れる", async ({ page }) => {
  await remembered(page);
  await open(page, worldOf());
  await moving(page).locator("[data-row]").filter({ hasText: "acme-first" }).getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`${FIRST_PATH}\\?.*panel=`));
  await expect(page.locator(".nd-frame")).toHaveAttribute("data-mode", "chat");
});

test("待つものも異常も無ければ「今は任せて大丈夫です」と出し、PC から値が古ければ言い切らずに最後に届いた時刻を出す", async ({ page }) => {
  await remembered(page);
  const world = worldOf({ approvals: [], asking: false });
  await open(page, world);
  await expect(moving(page).locator('[data-part="state"]')).toHaveText(/今は任せて大丈夫です/);
  await expect(moving(page).locator('[data-part="last-at"]')).toContainText("最後に通信した時刻");

  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  world.replies["machines.list"] = listOf([machineRow({ state: "offline", last_heartbeat_at: old }), machineRow({ machine_id: MACHINE2, name: "acme-laptop" })]);
  await page.reload();
  await expect(moving(page).locator('[data-part="state"]')).toHaveText("今の状態が分かりません");
  await expect(moving(page).locator('[data-part="last-at"]')).toContainText("最後に届いた時刻");
  await expect(moving(page).locator('[data-part="state"]')).not.toContainText("任せて大丈夫");
});

test("急ぎの判断の帯が、ミッションモードのどの画面でも出て、1 回で答えの所を開ける", async ({ page }) => {
  await remembered(page);
  // 1 台目のキューに進められる Issue が無いので、その会話の承認は急ぎ
  await open(page, worldOf({ firstItems: [item("#1", "asking")] }));
  const band = page.locator('[data-part="urgent-band"]');
  await expect(band).toContainText(String(MERGE["title"]));
  expect((await band.boundingBox())!.height).toBeLessThanOrEqual(60);
  for (const path of ["/approvals", "/me"]) {
    await page.goto(path);
    await expect(band).toBeVisible();
  }
  await band.getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(FIRST_PATH));
});

test("急ぎの帯は、チャットモードでは出ない", async ({ page }) => {
  await open(page, worldOf({ firstItems: [item("#1", "asking")] }), "/approvals");
  await expect(page.locator('main [data-section="waiting"] [data-row]').first()).toBeVisible();
  await expect(page.locator('[data-part="urgent-band"]')).toHaveCount(0);
});

test("テーマの続きが主役に出て、1 回で開ける", async ({ page }) => {
  await remembered(page);
  await open(page, worldOf({ work: true }));
  const first = THEMES.items![0]!["themes"] as Row[];
  const card = page.locator('main [data-part="continue"]');
  await expect(card.getByRole("heading")).toHaveText(String(first[0]!["name"]));
  await expect(card).toContainText(String(first[0]!["next"]));
  await expect(page.locator('main [data-part="other-themes"] li')).toHaveCount(1);
  await card.getByRole("link", { name: "続きを開く" }).click();
  await expect(page).toHaveURL(new RegExp(`/p/${WORK_PROJECT}/themes/`));
});

test("ndf-home のリポジトリが無ければ、選ぶか作成する案内を出し、新しいセッションを始める所へつなぐ", async ({ page }) => {
  await remembered(page);
  await open(page, worldOf());
  await expect(page.locator('main [data-part="work-guide"]')).toBeVisible();
  await expect(page.locator('main [data-part="new-thinking"]').getByRole("button", { name: "新しいセッションを始める" })).toBeVisible();
});

for (const colorScheme of ["light", "dark"] as const) {
  test(`最初の画面と急ぎの帯は、${colorScheme} で横にはみ出さない`, async ({ page }) => {
    await remembered(page);
    await page.emulateMedia({ colorScheme });
    await open(page, worldOf({ work: true, firstItems: [item("#1", "asking")] }));
    await expect(page.locator('[data-part="urgent-band"]')).toBeVisible();
    await expect(page.locator('main [data-part="continue"]')).toBeVisible();
    expect(await fits(page)).toBe(true);
    // 主役のカードは、横に並べる幅では右の列より広い
    const width = page.viewportSize()!.width;
    if (width >= 1024) {
      const [work, side] = await Promise.all([page.locator(".nd-mission-work").boundingBox(), moving(page).boundingBox()]);
      expect(work!.width).toBeGreaterThanOrEqual(side!.width * 2);
    }
  });
}

test.describe("つながらないとき", () => {
  test.use({ serviceWorkers: "allow" });

  test("最後に受け取ったテーマを出し、任せて大丈夫とは言い切らない", async ({ page }) => {
    await remembered(page);
    await stubNetwork(page, { loginReady: true, finishLogin: true });
    await serveLocal(page, worldOf({ approvals: [], asking: false, work: true }));
    await signInSaved(page, "/");
    await expect(page.locator('main [data-part="continue"]')).toBeVisible();
    await expect(moving(page).locator('[data-part="state"]')).toHaveText(/今は任せて大丈夫です/);
    // 端末のデータベースに写しを書き終える前に切ると、開き直した画面に読む写しが無い。書き終えるのを待ってから切る
    await expect.poll(() => snapshotKinds(page)).toEqual(baseExpect.arrayContaining(["self", "themes"]));

    await goOffline(page);
    await page.reload();
    await expect(page.locator(".nd-banner")).toContainText("オフライン");
    await expect(page.locator('main [data-part="continue"]')).toBeVisible();
    await expect(moving(page).locator('[data-part="state"]')).not.toContainText("任せて大丈夫");
    expect(await fits(page)).toBe(true);
  });
});

// 異常の種類と対策（#805。docs/nd-factory/mission-mode.md の「異常の種類と対策」）。API の代わりに、操作の結果をコンテナの行に残す
test.describe("異常と対策", () => {
  const STOPPED_AT = "2026-01-02T06:00:00.000Z";
  const stoppedRun = (): Row => ({ repo: "-", issue: 12, title: "請求の画面", result: "stopped", step: "test", reason: "テストが落ちた", pr: null, usd: 0.4, started_at: STOPPED_AT, updated_at: STOPPED_AT, steps: null });
  const anomalies = (page: Page) => moving(page).locator('[data-part="abnormal"] [data-row]');
  const failed = (page: Page) => anomalies(page).filter({ hasText: "請求の画面" });
  const unreachable = (page: Page) => anomalies(page).filter({ hasText: "acme-laptop と接続できません" });

  // 1 台目の PC の実行が止まり、2 台目の PC（順番待ちの Issue がある）から 10 分届いていない世界
  function troubledWorld(): { world: LocalWorld; firstContainer: Row; runs: Row[] } {
    const runs = [stoppedRun()];
    const world = worldOf({ approvals: [], asking: false, firstItems: [], firstRuns: runs, laptopHeartbeat: new Date(Date.now() - 10 * 60_000).toISOString() });
    const firstContainer = container(MACHINE, CONTAINER, SEEN["project_id"]);
    const others = [container(MACHINE2, SECOND, SEEN["project_id"])];
    Object.defineProperty(world.replies, "session_containers.list", { enumerable: true, get: () => listOf([firstContainer, ...others]) });
    for (const name of ["session_runs.continue", "session_runs.dismiss", "local_inputs.create"])
      Object.defineProperty(world.replies, name, {
        enumerable: true,
        get: () => {
          const sent = world.calls.findLast((c) => c.name === name)!.item;
          if (name === "local_inputs.create") return { ok: true, item: { input_id: "inp_01935b4e-7c2a-7d10-8f3e-00000000e805" } };
          if (name === "session_runs.continue") firstContainer["continued_run"] = { issue: sent["issue"], run_updated_at: sent["updated_at"], run_step: "test", run_reason: "テストが落ちた", state: "starting", problem: null, at: new Date().toISOString() };
          if (name === "session_runs.dismiss") firstContainer["dismissed_runs"] = [{ issue: sent["issue"], until: sent["updated_at"] }];
          return { ok: true, item: firstContainer };
        },
      });
    return { world, firstContainer, runs };
  }

  test("止まった実行とつながらない PC が、会話を開かずに最初の画面で分かり、起きたこと・放っておくと・推奨する対策が出る", async ({ page }) => {
    await remembered(page);
    await open(page, troubledWorld().world);
    await expect(anomalies(page)).toHaveCount(2);
    // つながらない PC を先に開いて出し、2 件目からは見出しだけにして畳む
    await expect(unreachable(page).locator('[data-part="anomaly"]')).toBeVisible();
    await expect(unreachable(page)).toContainText("止まっていれば、どれも進みません");
    await expect(unreachable(page).getByRole("link", { name: "所有PC を開く" })).toBeVisible();
    await expect(failed(page).locator('[data-part="anomaly"]')).toBeHidden();
    await failed(page).locator("summary").click();
    await expect(failed(page)).toContainText("テストが落ちた");
    await expect(failed(page)).toContainText("対処するまで、この Issue は進みません");
    await expect(failed(page)).toContainText("推奨する対策");
    await expect(failed(page).getByRole("button", { name: "続きから実行" })).toBeVisible();
    await expect(page.locator("main .nd-chat, main [data-part='transcript']")).toHaveCount(0);
    await expect(moving(page).locator('[data-part="state"]')).not.toContainText("任せて大丈夫");
    expect(await fits(page)).toBe(true);
  });

  test("選んだ対策が実行に伝わり、始まったことと始められなかった理由が同じ行に出る。直れば行は自分で消える", async ({ page }) => {
    // 10 秒ごとの受信を何回か待つ
    test.setTimeout(90_000);
    const { world, firstContainer, runs } = troubledWorld();
    await remembered(page);
    await open(page, world);
    await failed(page).locator("summary").click();
    const go = failed(page).getByRole("button", { name: "続きから実行" });
    await go.click();
    await expect(failed(page)).toContainText("PC で続きを始めています");
    expect(world.calls.filter((c) => c.name === "session_runs.continue").map((c) => c.item)).toMatchObject([{ machine_id: MACHINE, session_id: CONTAINER, issue: 12, updated_at: STOPPED_AT }]);

    // 伝わらなかったときも、同じ行に理由が出る
    Object.assign(firstContainer["continued_run"] as Row, { state: "failed", problem: { code: "run_not_started", text: "tmux: command not found" } });
    await expect(failed(page).getByRole("alert")).toContainText("tmux: command not found", { timeout: 20_000 });

    // 直った異常（実行が動いた・PC から届いた）は、操作しなくても消える
    Object.assign(runs[0]!, { result: "running", updated_at: new Date().toISOString() });
    world.replies["machines.list"] = listOf([machineRow({}), machineRow({ machine_id: MACHINE2, name: "acme-laptop" })]);
    await expect(anomalies(page)).toHaveCount(0, { timeout: 30_000 });
    await expect(moving(page).locator('[data-part="state"]')).toHaveText(/今は任せて大丈夫です/);
  });

  test("会話に対処を頼む文は、案を直してから送れる。直した文は人の文として送る", async ({ page }) => {
    const { world } = troubledWorld();
    await remembered(page);
    await open(page, world);
    await failed(page).locator("summary").click();
    await failed(page).getByRole("button", { name: "会話に対処を頼む" }).click();
    const draft = failed(page).getByLabel("会話に送る文（直してから送れます）");
    await expect(draft).toHaveValue(/テストが落ちた/);
    await draft.fill("テストの落ちた原因を調べて直してください");
    await failed(page).getByRole("button", { name: "この文で頼む" }).click();
    await expect(failed(page)).toContainText("会話に対処を頼みました");
    const sent = world.calls.filter((c) => c.name === "local_inputs.create").map((c) => c.item);
    expect(sent).toMatchObject([{ machine_id: MACHINE, container_id: CONTAINER, answers: ["テストの落ちた原因を調べて直してください"] }]);
    expect(sent[0]).not.toHaveProperty("origin");
  });

  test("正常として扱うと、同じ知らせを出さない", async ({ page }) => {
    const { world } = troubledWorld();
    await remembered(page);
    await open(page, world);
    await failed(page).locator("summary").click();
    await failed(page).getByRole("button", { name: "一覧から削除" }).click();
    await expect(failed(page)).toHaveCount(0, { timeout: 15_000 });
    await page.reload();
    await expect(unreachable(page)).toHaveCount(1);
    await expect(failed(page)).toHaveCount(0);
  });
});
