import { expect, type Page, test } from "@playwright/test";
import { ROUTES, type RouteDef, type RouteId } from "../src/routes/route-table.ts";
import { CONNECTIONS, type Connection, comboUrl, resetDevice, SCENARIOS, type Scenario, settled } from "./support/combos.ts";

// 描き分けの組。1 本のルートと 1 つの幅ごとに 1 つのテストにし、同じページで 15 の組の URL を順に開く（#28 の決定 8）

type Combo = { scenario: Scenario; connection: Connection };

const COMBOS: readonly Combo[] = SCENARIOS.flatMap((scenario) => CONNECTIONS.map((connection) => ({ scenario, connection })));

// 画面に出る主な表示。signin は R1 のサインインの画面、self は起動が読んだ利用者の表示
type View = "rows" | "empty" | "unset" | "error" | "notFound" | "offlineNotCached" | "signin" | "self";

type Expectation = {
  // 写しが無い slow は、読み込み中を出してから view を出す
  loadingFirst: boolean;
  view: View;
  // 端末のデータベースの確定待ちの数
  pending: number;
  // 枠の帯を見るか。R1 は枠の外に出るので帯を見ない
  framed: boolean;
  offline: boolean;
};

// 設計の「オンラインの空と見つからないの出し方」の表のルートの種類
type ReadKind = "none" | "list" | "target" | "setting";

const READ_KIND: Record<RouteId, ReadKind> = {
  R1: "none",
  R2: "list",
  R4: "list",
  R10: "list",
  R13: "list",
  R16: "list",
  R3: "target",
  R5: "target",
  R6: "target",
  R7: "target",
  R8: "target",
  R9: "target",
  R15: "target",
  R11: "setting",
  R12: "setting",
  R14: "setting",
};

// まだ機能の画面でないルートの今の出し方。placeholder は仮の画面、self は骨組みの利用者の表示（R14）。
// 機能の画面に替えたルートをここから外し、全部のルートが機能の画面になったら表ごと消す（#28 の Task 21）
const INTERIM: Partial<Record<RouteId, "placeholder" | "self">> = {
  R4: "placeholder",
  R8: "placeholder",
  R9: "placeholder",
  R10: "placeholder",
  R11: "placeholder",
  R12: "placeholder",
  R13: "placeholder",
  R14: "self",
};

const EMPTY_VIEW: Record<Exclude<ReadKind, "none">, View> = { list: "empty", target: "notFound", setting: "unset" };

// 機能の画面の出し方。オフラインでは読み直さず、「読める」ルートは組の準備で作った写しを、「読めない」ルートは「つながると読めます」を出す
function designedView(route: RouteDef, { scenario, connection }: Combo): View {
  const kind = READ_KIND[route.id];
  if (kind === "none") return "signin";
  if (connection === "offline") return route.offline ? "rows" : "offlineNotCached";
  if (scenario === "normal" || scenario === "slow") return "rows";
  if (scenario === "empty") return EMPTY_VIEW[kind];
  return scenario;
}

// 仮の画面の出し方。写しを読まず、「読める」ルートはオフラインでも scenario の行を出し、行が無ければ「つながると読めます」を出す
function placeholderView(route: RouteDef, { scenario, connection }: Combo): View {
  const rows = scenario === "normal" || scenario === "slow";
  if (connection === "offline") return route.offline && rows ? "rows" : "offlineNotCached";
  return rows ? "rows" : scenario;
}

function expectedFor(route: RouteDef, combo: Combo): Expectation {
  const base = { pending: combo.connection === "pending" ? 1 : 0, framed: route.id !== "R1", offline: combo.connection === "offline" };
  const interim = INTERIM[route.id];
  if (interim === "self") return { ...base, loadingFirst: false, view: "self" };
  const view = interim === "placeholder" ? placeholderView(route, combo) : designedView(route, combo);
  // 写しも読み出しも無いときは待たない。機能の画面はオフラインでは読み直さない
  const reads = interim === "placeholder" ? view === "rows" : view !== "signin" && combo.connection !== "offline";
  return { ...base, loadingFirst: combo.scenario === "slow" && reads, view };
}

// 機能の画面の「読める」ルートが、オフラインで出すのに要る写しの種類（src/offline/snapshot-kinds.ts）。
// 機能の画面に替えた「読める」ルートをここに足す
const SNAPSHOTS: Partial<Record<RouteId, readonly string[]>> = {
  R2: ["organizers"],
  R3: ["sprint-list"],
  R5: ["sprint", "approvals-list"],
  R6: ["approval"],
  R7: ["question"],
  R15: ["organizers", "organizer-messages"],
  // オフラインでは、場所の一覧の写しのプロジェクトごとの写しを出す
  R16: ["places", "approvals-list", "sprint-list", "organizers", "notices"],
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

/** 組の始めに端末のデータを消し、「組ごとの準備」の表のとおり写しを作る。確定待ちの 1 件は connection=pending の画面が置く */
async function prepareCombo(page: Page, route: RouteDef, combo: Combo): Promise<void> {
  await resetDevice(page);
  if (combo.connection !== "offline" || !route.offline) return;
  const source = comboUrl(route, "normal", "online");
  await page.goto(source);
  await expect(page.getByRole("heading", { level: 1 }), `写しを作る ${source}`).toBeVisible();
  await settled(page, `写しを作る ${source}`);
  if (INTERIM[route.id] !== undefined) return;
  // 画面は、端末のデータを開く前に読んだ値を先に出し、開いた後に読み直して写しへ置く。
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

function viewLocator(page: Page, view: View) {
  if (view === "signin") return page.locator('[data-state="signin"]');
  if (view === "self") return page.locator("main dl.nd-detail");
  return page.locator(`main [data-state="${view}"]`);
}

async function expectCombo(page: Page, url: string, expected: Expectation): Promise<void> {
  await expect(page.getByRole("heading", { level: 1 }), url).toBeVisible();
  // 確定待ちの数を見てから、画面の表示を見る
  await expect.poll(() => outboxCount(page), { message: `確定待ちの数 ${url}` }).toBe(expected.pending);
  if (expected.loadingFirst) await expect(page.locator('main [data-state="loading"]'), `読み込み中 ${url}`).toBeVisible();
  await settled(page, url);
  const target = viewLocator(page, expected.view);
  await expect(target, `${expected.view} ${url}`).toBeVisible();
  if (expected.view === "error") await expect(target.getByRole("button", { name: "もう一度" }), url).toBeVisible();
  if (expected.view === "notFound") await expect(target, url).toContainText("見つからないか、見る権限がありません");
  if (expected.view === "offlineNotCached") await expect(target, url).toContainText("つながると読めます");

  if (!expected.framed) return;
  const banner = page.locator(".nd-banner");
  if (!expected.offline && expected.pending === 0) {
    await expect(banner, `帯 ${url}`).toHaveCount(0);
    return;
  }
  if (expected.offline) await expect(banner, `帯 ${url}`).toContainText("つながっていません");
  if (expected.pending > 0) await expect(banner, `帯 ${url}`).toContainText(`確定待ち ${expected.pending} 件`);
}

// 各テストは始めに端末のデータを消し、ほかのテストに依存しないので、ワーカーに分けて配る
test.describe.configure({ mode: "parallel" });

for (const route of ROUTES) {
  test(`${route.id} ${route.path} は 15 の組を描き分ける`, async ({ page }) => {
    test.setTimeout(90_000);
    for (const combo of COMBOS) {
      const url = comboUrl(route, combo.scenario, combo.connection);
      // 落ちた組の URL を、失敗の文の段の名前に出す
      await test.step(url, async () => {
        await prepareCombo(page, route, combo);
        await page.goto(url);
        await expectCombo(page, url, expectedFor(route, combo));
      });
    }
  });
}
