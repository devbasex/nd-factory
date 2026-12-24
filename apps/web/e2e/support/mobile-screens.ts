import { expect, type Page } from "@playwright/test";
import { humanLine, listOf, type LocalWorld, newWorld, pushLines, serveLocal, sessionRow } from "./local-server.ts";
import { signIn, stubNetwork } from "./network.ts";

// スマートフォンの機種の枠で調べる主なページと、その開き方（#1273）。崩れの検査（mobile-layout.spec.ts）と
// スクリーンショットの比べ（mobile-screens.spec.ts）が同じページを同じ中身で開く

const DUMMY = "http://localhost:4174";
const TEAM = "team_01935b4e-7c2a-7d10-8f3e-00000000a001";
const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e410";
// フロントの時計を止める。相対の時刻（「3 分前」）が、日ごとにも撮る間にも変わらないようにする（タイマーは動く）
const NOW = new Date("2026-12-18T03:00:00.000Z");

/** ダミーの mode で開く主なページ。会話と進捗は、本番の mode で作り物のサーバーから開く（openChat） */
const SCREENS = [
  { name: "セッション一覧", path: "/" },
  { name: "過去のセッション", path: "/sessions" },
  { name: "承認待ち", path: "/approvals" },
  { name: "承認の詳細", path: `/p/${PROJECT}/approvals/x_1` },
  { name: "設定", path: "/me" },
  { name: "プロジェクトの設定", path: `/t/${TEAM}?item=projects&project=${PROJECT}` },
] as const;

async function openDummy(page: Page, path: string): Promise<void> {
  await page.clock.setFixedTime(NOW);
  await page.goto(`${DUMMY}${path}`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.locator('[data-state="loading"]')).toHaveCount(0);
}

const run = (issue: number, result: "running" | "failed") => ({
  repo: "-",
  issue,
  title: "一覧の並び順を直す",
  result,
  step: "step-2",
  reason: null,
  pr: null,
  usd: 0.5,
  tokens: { used: 1_800_000, cache_read: 42_000_000 },
  started_at: new Date(NOW.getTime() - 12.5 * 60_000).toISOString(),
  updated_at: new Date(NOW.getTime() - 60_000).toISOString(),
  steps: ["設計を読む", "コードを書く", "検査する", "PR を作る"].map((label, i) => ({ id: `step-${i + 1}`, label, state: i === 0 ? "done" : i === 1 ? "running" : "pending", seconds: null, retries: 0, output: null })),
});

// ndf run が工程を進めているセッション。見出しの名前（短い ID のコピーつき）と進捗の帯と入力欄のまわりが、スマートフォンの幅でいちばん詰まる形にする
const queue = () => ({
  machine_id: MACHINE,
  session_id: SES,
  queue: {
    status_version: "none",
    state: null,
    concurrency: null,
    running: null,
    items: [],
    runs: [run(569, "running"), run(570, "running"), run(571, "failed")],
  },
  received_at: NOW.toISOString(),
});

const container = {
  machine_id: MACHINE,
  session_id: SES,
  project_id: PROJECT,
  repository: "acme/web",
  branch: "main",
  name: "nd-factory",
  state: "running",
  step: null,
  problem: null,
  unsaved: null,
  short_id: 12,
  repository_facts: null,
  continued_run: null,
  dismissed_runs: [],
  dismissed_items: [],
  consultation: null,
  created_at: NOW.toISOString(),
  updated_at: NOW.toISOString(),
};

const status = {
  schema: 1,
  updated_at: NOW.toISOString(),
  model: { id: "claude-opus-5-5", display_name: "Opus 5.5" },
  effort: "high",
  context: { used_tokens: 302000, used_percentage: 86, window_size: 350000 },
  rate_limits: { five_hour_used_percentage: 30, seven_day_used_percentage: 36 },
  claude_code_version: "2.1.0",
  account_label: "acme-dev",
};

const LONG_LINES = Array.from({ length: 12 }, (_, i) => humanLine(i, "。長い発言です".repeat(20)));

/** 会話を開く。name は見出しの名前、lines は会話ログの行（無ければ長い発言 12 件）。最後の行の文が出るまで待つ */
export async function openChat(page: Page, { name = "nd-factory", lines = LONG_LINES, last = "発言 11" }: { name?: string; lines?: readonly string[]; last?: string } = {}): Promise<void> {
  await page.clock.setFixedTime(NOW);
  const at = NOW.toISOString();
  const world = newWorld({ session: sessionRow({ container_id: SES, name, place: { name: "web" }, place_state: "running", session_id: "claude-1", status, state: { kind: "working", at } }) });
  world.replies["session_containers.list"] = listOf([{ ...container, name }]);
  world.replies["session_queues.list"] = listOf([queue()]);
  pushLines(world, lines);
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/m/${MACHINE}/c/${SES}/sessions/claude-1`);
  await expect(page.locator("main .nd-chat-flow")).toContainText(last);
  await expect(page.locator('[data-part="queue-band"]')).toContainText("実行中 2");
}

async function openRunDetail(page: Page): Promise<void> {
  await openChat(page);
  await page.locator('[data-part="queue-band"]').click();
  const row = page.getByRole("complementary", { name: "進捗" }).locator('[data-entry="-/#569"]');
  await row.locator("summary").click();
  await row.getByRole("link", { name: /詳細を開く/ }).click();
  await expect(page.getByRole("complementary", { name: "実行の詳細" })).toContainText("一覧の並び順を直す");
}

// ndf relay account list の 1 行（#1238）。値はどれも作り物
const relayAccount = (over: Record<string, unknown> = {}) => ({
  kind: "oauth",
  email: "ops@example.com",
  org_name: "Acme",
  state: "usable",
  percent: 84,
  five_hour: 2,
  seven_day: 84,
  five_hour_resets_at: new Date(NOW.getTime() + 2 * 3_600_000).toISOString(),
  seven_day_resets_at: new Date(NOW.getTime() + 3 * 86_400_000).toISOString(),
  pinned: false,
  fetched_at: NOW.toISOString(),
  error: null,
  ...over,
});
const claude = (name: string, account: Record<string, unknown>) => ({ kind: "claude", name, state: "ready", usage_percent: null, resets_at: null, account: relayAccount(account) });

/** 所有PC の NDF の認証に出す Claude アカウント 3 件（#1319）。error を渡すと、2 件目を使用率を読めなかった行にする */
export const claudeAccounts = (error: string | null = null) => [
  claude("g1", { pinned: true }),
  claude("g2", error === null ? { state: "limited", five_hour: 100 } : { state: "unreadable", five_hour: null, seven_day: null, five_hour_resets_at: null, seven_day_resets_at: null, error }),
  claude("key", { kind: "api_key", email: null, org_name: null, percent: null, five_hour: null, seven_day: null, five_hour_resets_at: null, seven_day_resets_at: null }),
];

/** 所有PC の NDF の認証（R19 の項目）を、Claude アカウントの表が出るまで開く（#1319） */
export async function openNdfAuths(page: Page, accounts: readonly object[] = claudeAccounts()): Promise<LocalWorld> {
  await page.clock.setFixedTime(NOW);
  const world = newWorld();
  const statuses = [{ kind: "github", name: null, state: "ready", usage_percent: null, resets_at: null }, ...accounts];
  world.replies["teams.list"] = listOf([{ team_id: TEAM, name: "acme", my_role: "owner" }]);
  world.replies["ndf_auths.get"] = { ok: true, item: { machine_id: MACHINE, statuses, reported_at: NOW.toISOString(), running_sessions: 0, unused: [], logins: [] } };
  await stubNetwork(page, { loginReady: true, finishLogin: true });
  await serveLocal(page, world);
  await signIn(page, `/me/machines?machine=${MACHINE}&item=auth`);
  await expect(page.locator('main [data-part="ndf-auth-account"]')).toHaveCount(accounts.length);
  return world;
}

/** 主なページの名前と開き方 */
export const MOBILE_SCREENS: readonly { name: string; open: (page: Page) => Promise<void> }[] = [
  ...SCREENS.map(({ name, path }) => ({ name, open: (page: Page) => openDummy(page, path) })),
  { name: "会話と進捗の帯", open: (page: Page) => openChat(page) },
  { name: "実行の詳細", open: openRunDetail },
];

