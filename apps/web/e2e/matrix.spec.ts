import { expect, type Page, test } from "@playwright/test";
import { ROUTES, type RouteDef, type RouteId } from "../src/routes/route-table.ts";
import { type Connection, comboUrl, releaseSlow, resetDevice, SCENARIOS, type Scenario, settled } from "./support/combos.ts";
import { paneled, waitingList } from "./support/panel.ts";

// 描き分けの組。1 本のルートごとに 1 つのテストにし、同じページで組の URL を順に開く（#28 の決定 8）。幅で変わらないので desktop の枠だけで打つ

type Combo = { scenario: Scenario; connection: Connection };

// つながるときは scenario の全部を見る。オフラインでは読み直さず、確定待ちの帯は読み出しの結果によらないので、scenario を掛け合わせず 1 つずつ見る。
// オフラインは error にし、読み出しの失敗を出さずに写しを出すことを見る
const COMBOS: readonly Combo[] = [
  ...SCENARIOS.map((scenario): Combo => ({ scenario, connection: "online" })),
  { scenario: "error", connection: "offline" },
  { scenario: "normal", connection: "pending" },
];

// フロントに出る主な表示。signin は R1 のサインインのページ
type View = "rows" | "empty" | "unset" | "error" | "notFound" | "offlineNotCached" | "signin";

type Expectation = {
  // 写しが無い slow は、読み込み中を出してから view を出す
  loadingFirst: boolean;
  view: View;
  // 端末のデータベースの確定待ちの数。端末のデータを開かない R29 は null で、見ない
  pending: number | null;
  // 枠の帯を見るか。R1 と R29 は枠の外に出るので帯を見ない
  framed: boolean;
  offline: boolean;
};

// 設計の「オンラインの空と見つからないの出し方」の表のルートの種類
// feed は、枠のセッションの一覧を使う R2・R18・R23・R25 と、枠のプロジェクトとチームの一覧を使う R27。一覧に「見つからない」は無いので、読めなかったときの表示になる
type ReadKind = "none" | "static" | "list" | "target" | "setting" | "feed" | "name";

const READ_KIND: Record<RouteId, ReadKind> = {
  R1: "none",
  R2: "feed",
  R16: "list",
  R19: "list",
  // 登録は、配布物の一覧を読めてから作る
  R20: "list",
  R17: "target",
  R6: "target",
  R9: "target",
  R22: "target",
  R24: "target",
  R14: "setting",
  // セットアップは枠の一覧から決める。何も済んでいなければ空、一覧を読めなければ読めなかったときの表示になる
  R18: "feed",
  // 見る場所を、枠の一覧の PC とセッションから決める
  R23: "feed",
  // 枠の一覧の停止中のセッションを並べる
  R25: "feed",
  // 開いて最初に出す項目（フィーチャートグル）の一覧
  R26: "list",
  // 枠が読んだプロジェクトとチームを並べる
  R27: "feed",
  R28: "target",
  // セッションの名前だけを読む。名前には空の場面が無い
  R29: "name",
  // 組み立てのときに入れた文書を出し、何も読まない
  R30: "static",
};

const EMPTY_VIEW: Record<Exclude<ReadKind, "none" | "static">, View> = { feed: "empty", list: "empty", target: "notFound", setting: "unset", name: "rows" };

// 機能のページの出し方。オフラインでは読み直さず、「読める」ルートは組の準備で作った写しを、「読めない」ルートは「つながると読めます」を出す
function viewFor(route: RouteDef, { scenario, connection }: Combo): View {
  const kind = READ_KIND[route.id];
  if (kind === "none") return "signin";
  if (kind === "static") return "rows";
  if (connection === "offline") return route.offline ? "rows" : "offlineNotCached";
  if (scenario === "normal" || scenario === "slow") return "rows";
  if (scenario === "empty") return EMPTY_VIEW[kind];
  return kind === "feed" ? "error" : scenario;
}

function expectedFor(route: RouteDef, combo: Combo): Expectation {
  const base = { pending: route.id === "R29" ? null : combo.connection === "pending" ? 1 : 0, framed: route.id !== "R1" && route.id !== "R29", offline: combo.connection === "offline" };
  const view = viewFor(route, combo);
  // 読み出しが無いときは待たない。機能のページはオフラインでは読み直さない
  const reads = view !== "signin" && READ_KIND[route.id] !== "static" && combo.connection !== "offline";
  return { ...base, loadingFirst: combo.scenario === "slow" && reads, view };
}

// 「読める」ルートが、オフラインで出すのに要る写しの種類（src/offline/snapshot-kinds.ts）
const SNAPSHOTS: Partial<Record<RouteId, readonly string[]>> = {
  R2: ["local-sessions"],
  R6: ["approval"],
  R14: ["self"],
  R19: ["own-machines"],
  // オフラインでは、場所の一覧の写しのプロジェクトごとの写しを出す
  R16: ["places", "approvals-list", "notices"],
  R17: ["local-sessions", "local-messages"],
  R23: ["local-sessions", "ndf-settings"],
  R24: ["theme"],
  R25: ["local-sessions"],
  R30: [],
};

// 端末のデータベースにある写しの種類。データベースか保存先がまだ無ければ空
const snapshotKinds = (page: Page) =>
  page.evaluate(async () => {
    if (!(await indexedDB.databases()).some((db) => db.name === "nd-device")) return [];
    return new Promise<string[]>((resolve, reject) => {
      const open = indexedDB.open("nd-device");
      open.onerror = () => reject(open.error ?? new Error("開けない"));
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains("snapshots")) {
          db.close();
          resolve([]);
          return;
        }
        const rows = db.transaction("snapshots").objectStore("snapshots").getAll();
        rows.onerror = () => {
          db.close();
          reject(rows.error ?? new Error("読めない"));
        };
        rows.onsuccess = () => {
          db.close();
          resolve((rows.result as { kind: string }[]).map((row) => row.kind));
        };
      };
    });
  });

/** 組の始めに端末のデータを消し、「組ごとの準備」の表のとおり写しを作る。確定待ちの 1 件は connection=pending のページが置く */
async function prepareCombo(page: Page, route: RouteDef, combo: Combo): Promise<void> {
  await resetDevice(page);
  if (combo.connection !== "offline" || !route.offline) return;
  const source = comboUrl(route, "normal", "online");
  await page.goto(source);
  await expect(page.getByRole("heading", { level: 1 }), `写しを作る ${source}`).toBeVisible();
  await settled(page, `写しを作る ${source}`);
  // フロントは、端末のデータを開く前に読んだ値を先に出し、開いた後に読み直して写しへ置く。
  // 項目が出ただけでは写しがまだ無いことがあるので、写しが置かれるのを待ってから組の URL を開く
  const kinds = SNAPSHOTS[route.id];
  if (kinds === undefined) throw new Error(`${route.id} の写しの種類を SNAPSHOTS に足す`);
  await expect.poll(() => snapshotKinds(page), { message: `写しを作る ${source}` }).toEqual(expect.arrayContaining([...kinds]));
}

// 端末のデータベースの確定待ちの数。データベースがまだ無ければ -1
const outboxCount = (page: Page) =>
  page.evaluate(async () => {
    if (!(await indexedDB.databases()).some((db) => db.name === "nd-device")) return -1;
    return new Promise<number>((resolve, reject) => {
      const open = indexedDB.open("nd-device");
      open.onerror = () => reject(open.error ?? new Error("開けない"));
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains("outbox")) {
          db.close();
          resolve(-1);
          return;
        }
        const count = db.transaction("outbox").objectStore("outbox").count();
        count.onerror = () => reject(count.error ?? new Error("数えられない"));
        count.onsuccess = () => {
          db.close();
          resolve(count.result);
        };
      };
    });
  });

// フロントの表示を出す入れ物。R16 と R22 の一覧は、640 px 以上ではサイドバーに出る。見られないプロジェクトの文書（R22）は、見つからないことをページに出す
const placeOf = (page: Page, route: RouteDef) => {
  if (route.id === "R16") return waitingList(page);
  return route.id === "R22" && paneled(page.viewportSize()!) ? page.locator("main, .nd-side-documents") : page.locator("main");
};

function viewLocator(page: Page, route: RouteDef, view: View) {
  if (view === "signin") return page.locator('[data-state="signin"]');
  if (route.id === "R22" && view === "rows" && paneled(page.viewportSize()!)) return page.locator('.nd-side-documents [data-section="repository"] li').first();
  // 設定の「チーム」は、項目の中に利用量と監査ログの読み出しの状態を持つ。フロントの状態は、外側の最初の 1 つで見る
  return placeOf(page, route).locator(`[data-state="${view}"]`).first();
}

async function expectCombo(page: Page, route: RouteDef, url: string, expected: Expectation): Promise<void> {
  await expect(page.getByRole("heading", { level: 1 }), url).toBeVisible();
  // 確定待ちの数を見てから、フロントの表示を見る
  if (expected.pending !== null) await expect.poll(() => outboxCount(page), { message: `確定待ちの数 ${url}` }).toBe(expected.pending);
  // 文書の一覧（R22）は、共有文書とリポジトリの文書の節がそれぞれ読み込み中を出す。最初の 1 つで見る
  if (expected.loadingFirst) await expect(placeOf(page, route).locator('[data-state="loading"]').first(), `読み込み中 ${url}`).toBeVisible();
  if (expected.loadingFirst) await releaseSlow(page, `読み込み中を終える ${url}`);
  await settled(page, url);
  const target = viewLocator(page, route, expected.view);
  await expect(target, `${expected.view} ${url}`).toBeVisible();
  if (expected.view === "error") await expect(target.getByRole("button", { name: "もう一度" }), url).toBeVisible();
  // パネルの配置では、R6 は承認待ちの詳細のタブに出る。見つからない依頼と見られない依頼は、どちらも同じ文だけを出す（docs/nd-factory/panel-layout-waiting.md）
  const missing = route.id === "R6" && paneled(page.viewportSize()!) ? "もう回答や対処を待っていません" : "見つからないか、見る権限がありません";
  if (expected.view === "notFound") await expect(target, url).toContainText(missing);
  if (expected.view === "offlineNotCached") await expect(target, url).toContainText("オンラインになると表示できます");

  if (!expected.framed || expected.pending === null) return;
  const banner = page.locator(".nd-banner");
  if (!expected.offline && expected.pending === 0) {
    await expect(banner, `帯 ${url}`).toHaveCount(0);
    return;
  }
  if (expected.offline) await expect(banner, `帯 ${url}`).toContainText("オフライン");
  if (expected.pending > 0) await expect(banner, `帯 ${url}`).toContainText(`確定待ち ${expected.pending} 件`);
}

// 各テストは始めに端末のデータを消し、ほかのテストに依存しないので、ワーカーに分けて配る
test.describe.configure({ mode: "parallel" });

for (const route of ROUTES) {
  test(`${route.id} ${route.path} は ${COMBOS.length} の組を描き分ける`, async ({ page }) => {
    test.setTimeout(90_000);
    // slow の組の遅れを releaseSlow で進める
    await page.clock.install();
    for (const combo of COMBOS) {
      const url = comboUrl(route, combo.scenario, combo.connection);
      // 落ちた組の URL を、失敗の文の段の名前に出す
      await test.step(url, async () => {
        await prepareCombo(page, route, combo);
        await page.goto(url);
        await expectCombo(page, route, url, expectedFor(route, combo));
      });
    }
  });
}
