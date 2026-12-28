import { readFileSync } from "node:fs";
import { localQuestionDigest, localQuestionsOf } from "@nd-factory/contracts/local-question";
import { expect, type Page } from "@playwright/test";
import { type FakeWorkspace, serveEditorRelay } from "./editor-relay.ts";
import { type LocalWorld, listOf, newWorld, pushLines, serveLocal, sessionRow } from "./local-server.ts";
import type { FakeShells } from "./terminal-shell.ts";
import { signIn, stubNetwork } from "./network.ts";
import { layoutTab } from "./panel.ts";

// エディターの e2e の舞台。2 つのセッションの会話と、偽の中継の先の作り物の作業場所を用意し、ファイルのタブを開く・打つ・閉じる・はみ出しを見る操作を持つ

type Row = Record<string, unknown>;
const sampleOf = (op: string): unknown => JSON.parse(readFileSync(new URL(`../../../../packages/contracts/generated/dummy/${op}.json`, import.meta.url), "utf8"));
export const MACHINE = "mch_01935b4e-7c2a-7d10-8f3e-00000000e201";
export const SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e682";
export const SESSION = `/m/${MACHINE}/c/${SES}/sessions/claude-1`;
export const RELAY_URL = "wss://relay.example.com/acme-test-ws";
// もう 1 つのセッション。エディターの中継も作業場所も別にする
export const OTHER_SES = "ses_01935b4e-7c2a-7d10-8f3e-00000000e683";
export const OTHER = { container_id: OTHER_SES, session_id: "claude-2" };
export const OTHER_SESSION = `/m/${MACHINE}/c/${OTHER_SES}/sessions/claude-2`;
const OTHER_RELAY_URL = "wss://relay.example.com/acme-other-ws";
export const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";
export const EDITOR_ID = "edt_01935b4e-7c2a-7d10-8f3e-00000000ed82";
export const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

const DETAILS = (sampleOf("approvals.get") as { normal: { item: Row }[] }).normal.map(({ item }) => item);
const ROWS = (sampleOf("approvals.list") as { normal: { items: Row[] }[] }).normal[0]!.items;
const place = { machine_id: MACHINE, container_id: SES, repository: "acme/web" };
// 判断資料（根拠に src/env.ts:10-12）と、設計の承認資料（差分に docs/design.md。Issue は acme/web#12）
export const ASK: Row = { ...DETAILS.find((item) => item["gate"] === "ask")!, place };
export const DESIGN: Row = { ...DETAILS.find((item) => item["gate"] === "design")!, place };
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
export const containerOf = (state: string, session_id = SES) => ({
  machine_id: MACHINE, session_id, project_id: PROJECTS.items[0]!["project_id"], repository: "acme/web", branch: "main", name: null, state, step: null, problem: null,
  unsaved: null, short_id: null, repository_facts: null, continued_run: null, dismissed_runs: [], dismissed_items: [], consultation: null, created_at: ago(9000), updated_at: ago(9000),
});

// 作り物の作業場所。42 行目に並び順の行がある
export const LIST = Array.from({ length: 60 }, (_, i) => (i === 0 ? "export function sortInvoices(rows: Invoice[]) {" : i === 41 ? '  return rows.sort(byNewest); // "newest"' : `  // line ${i + 1}`)).join("\n");
const FILES = { "src/invoice/list.ts": LIST, "src/env.ts": Array.from({ length: 20 }, (_, i) => `export const VALUE_${i + 1} = ${i + 1};`).join("\n"), "docs/design.md": "# 設計\n\n本文" };
export const OTHER_LIST = Array.from({ length: 20 }, (_, i) => `  // other line ${i + 1}`).join("\n");
export const LINE_42 = '  return rows.sort(byNewest); // "newest"';

type Opening = { readonly sessionState?: string; readonly containerState?: string; readonly path?: string; readonly design?: Row; readonly subFiles?: Record<string, string>; readonly talkRepository?: string; readonly shells?: FakeShells; readonly replies?: Record<string, unknown> };

// もう 1 つの会話には、同じファイルの別の行を指す質問を置く
const otherAsked = asked.replaceAll("list.ts:42", "list.ts:7").replace("a-1", "b-1");

export async function open(page: Page, { sessionState = "waiting", containerState = "running", path = SESSION, design = DESIGN, subFiles, talkRepository = "acme/web-app", shells, replies = {} }: Opening = {}): Promise<{ world: LocalWorld; files: FakeWorkspace; otherFiles: FakeWorkspace }> {
  const world = newWorld({
    session: sessionRow({ container_id: SES, place: { name: "web" }, session_id: "claude-1", open_questions: [QUESTION], state: { kind: sessionState, at: ago(0), since: ago(5) }, status: { schema: 1, workspace: { repository: talkRepository, commit: "4e1c9a7" } } }),
    others: [sessionRow({ ...OTHER, name: "beta-organizer", place: { name: "dev" }, open_questions: [QUESTION], state: { kind: "waiting", at: ago(0), since: ago(5) }, status: { schema: 1, workspace: { repository: "acme/web-app", commit: "4e1c9a7" } } })],
    machine: { ...newWorld().machine, editor_rename: true, free_memory_bytes: 8 * 1024 ** 3 },
    replies: {
      "session_containers.list": listOf([containerOf(containerState), containerOf("running", OTHER_SES)]),
      "projects.list": PROJECTS,
      "approvals.list": listOf([rowOf(ASK), rowOf(design)]),
      "approvals.get": (item: Row) => ({ ok: true, item: item["approval_id"] === ASK["approval_id"] ? ASK : design }),
      "local_inputs.list": listOf([]),
      "session_queues.list": listOf([]),
      "session_editors.open": (item: Row) => ({ ok: true, item: { editor_id: EDITOR_ID, session_id: item["session_id"], relay_url: item["session_id"] === OTHER_SES ? OTHER_RELAY_URL : RELAY_URL, ticket: TICKET, ticket_expires_at: ago(-60) } }),
      "session_editors.close": { ok: true, item: { editor_id: EDITOR_ID } },
      "session_editors.extend": { ok: true, item: { editor_id: EDITOR_ID, link_expires_at: ago(-900) } },
      ...replies,
    },
  });
  pushLines(world, [asked]);
  const other = newWorld();
  pushLines(other, [otherAsked]);
  world.chunksOf[OTHER.session_id] = other.chunks;
  // 枠の一覧が読むほかの操作（チーム・リポジトリなど）は、契約の見本を返す
  await stubNetwork(page, { loginReady: true, finishLogin: true, samples: true });
  await serveLocal(page, world);
  const files = await serveEditorRelay(page, RELAY_URL, { ...FILES, ...subFiles }, undefined, subFiles === undefined ? [] : [{ repo: "acme/ui", cloned: true }], shells);
  const otherFiles = await serveEditorRelay(page, OTHER_RELAY_URL, { "src/invoice/list.ts": OTHER_LIST });
  await signIn(page, path);
  // 資料の URL では、会話は同じペインの資料のタブの後ろに隠れている
  if (path !== SESSION) return { world, files, otherFiles };
  await expect(page.locator(".nd-question-card")).toContainText("src/invoice/list.ts:42");
  // セッションのコンテナを読んで、エディターを開けると決まるまで待つ（見出しのボタンはスマートフォンの幅では出さない）
  if (page.viewportSize()!.width >= 640) await expect(editorButton(page)).toBeVisible();
  return { world, files, otherFiles };
}

export const editorButton = (page: Page) => page.locator('button[data-part="editor-open"]');
export const panel = (page: Page) => page.getByRole("complementary", { name: "エディター" });
export const code = (page: Page) => panel(page).locator('[data-part="editor-code"] .cm-content');
export const stateText = (page: Page) => panel(page).locator('[data-part="editor-state"]');
export const opens = (world: LocalWorld) => world.calls.filter((call) => call.name === "session_editors.open").length;
export const reads = (files: FakeWorkspace) => files.requests.filter((request) => request.op === "read").map((request) => request.path);
export const writes = (files: FakeWorkspace) => files.requests.filter((request) => request.op === "write");
export const listButton = (page: Page) => page.locator(".nd-question-card").getByRole("button", { name: "src/invoice/list.ts:42" });
export const isPhone = (page: Page) => page.viewportSize()!.width < 640;

/** 開いているファイルの名前を出す所。パネルの配置ではペインのタブ、スマートフォンの幅では題の行 */
export const fileTabs = (page: Page) => (isPhone(page) ? page.locator(".nd-editor-title") : layoutTab(page, "editor"));
export const listTab = (page: Page) => fileTabs(page).filter({ hasText: "list.ts" });
export const tree = (page: Page) => page.getByRole("tree", { name: "リポジトリのファイル" });
/** もう 1 つのセッションのファイルのタブと、そのタブのあるペイン。同じ名前のファイルが並ぶと、タブにセッションの名前を添える */
export const tabIn = (page: Page, isOther: boolean) => layoutTab(page, "editor").filter(isOther ? { hasText: "beta-organizer" } : { hasNotText: "beta-organizer" });
export const paneIn = (page: Page, isOther: boolean) => page.locator(".nd-panels .dv-groupview").filter({ has: page.locator('[data-layout-tab="editor"]').filter(isOther ? { hasText: "beta-organizer" } : { hasNotText: "beta-organizer" }) });
export const closeDialog = (page: Page) => page.getByRole("dialog", { name: "「list.ts」に保存していない変更があります" });
/** ファイルのタブを閉じる。スマートフォンの幅では、題の行の「⋯」の「閉じる」を選ぶ */
export async function closeList(page: Page): Promise<void> {
  if (!isPhone(page)) return await listTab(page).locator(".dv-default-tab-action").click();
  await openMenu(page, "メニュー");
  await menuItem(page, "閉じる").click();
}
/** 最後のファイルを閉じた後に、会話からもう一度開く。スマートフォンの幅ではリポジトリのページに替わっている */
export async function reopenList(page: Page): Promise<void> {
  if (isPhone(page)) {
    await expect(tree(page)).toBeVisible();
    await page.goBack();
  }
  await openList(page);
}

/** 会話のファイルの名前から、その行を開く */
export async function openList(page: Page): Promise<void> {
  await listButton(page).click();
  await expect(panel(page)).toBeVisible();
  await expect(code(page)).toContainText(LINE_42);
}

/** 本文の末尾に打つ */
export async function typeAtEnd(page: Page, text: string): Promise<void> {
  await code(page).click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type(text);
}

/** パネルとその中身が、ページの幅とパネルの外へはみ出さない。本文・差分は、自分の枠の中で送る */
export async function expectInside(page: Page): Promise<void> {
  const faults = await page.evaluate(() => {
    const out: string[] = [];
    const root = document.querySelector('[data-part="editor"]');
    if (root === null) return ["パネルが無い"];
    const box = root.getBoundingClientRect();
    if (document.documentElement.scrollWidth > innerWidth) out.push(`ページの横幅 ${document.documentElement.scrollWidth} > ${innerWidth}`);
    if (box.right > innerWidth + 1 || box.left < -1) out.push(`パネル ${box.left}..${box.right}`);
    for (const e of root.querySelectorAll<HTMLElement>("*")) {
      if (e.parentElement?.closest(".cm-scroller, .nd-editor-merge-body") || !e.checkVisibility()) continue;
      const one = e.getBoundingClientRect();
      if (one.width <= 1 || one.height <= 1) continue;
      if (one.right > box.right + 1 || one.left < box.left - 1) out.push(`${e.tagName}.${e.className} ${(e.textContent ?? "").slice(0, 20)}`);
    }
    return out;
  });
  expect(faults).toEqual([]);
}

/** メニューのボタン。name は「ファイル」「編集」「検索」か、1 つにまとめた「メニュー」 */
export const menuButton = (page: Page, name: string) => panel(page).getByRole("button", { name, exact: true });
/** 開いているメニューの項目 */
export const menuItem = (page: Page, name: string) => panel(page).locator(".nd-menu-panel:visible").getByRole("button", { name, exact: true });

export async function openMenu(page: Page, name: string): Promise<void> {
  await menuButton(page, name).click();
  await expect(menuButton(page, name)).toHaveAttribute("aria-expanded", "true");
}
