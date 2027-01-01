import themesGetDoc from "@nd-factory/contracts/generated/dummy/themes.get.json";
import { act } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type DeviceDb, openDeviceDb } from "../src/offline/db.ts";
import { ROUTES, type RouteDef, type RouteId } from "../src/routes/route-table.ts";
import { closeApp, leaveApp, openApp, settle } from "./support/whole-app.tsx";

// 全ページの状態の描き分け。1 本のルートごとに、読み出しの結果・オフライン・確定待ちの組の URL を、起動から描いて確かめる（#28 の決定 8）。
// 配置と色と、幅ごとのはみ出しは e2e（routes.spec.ts・a11y.spec.ts）が見る。描くのはスマートフォンの幅の形

const PROJECT = "prj_01935b4e-7c2a-7d10-8f3e-00000000a011";
const SLOW_MS = 2_000;

// プロジェクトで絞る読み出しのダミーは、見本に無いプロジェクトを 404 にするので、見本の ID にする
const concrete = (path: string) => path.replace(/:(\w+)\??/g, (_, name: string) => (name === "projectId" ? PROJECT : "x_1"));
const urlOf = (route: RouteDef, query: string) => `${concrete(route.path)}?${query}`;

// 設計の「オンラインの空と見つからないの出し方」の表の、読み出しの種類ごとの出し方。
// feed は枠のセッションの一覧かプロジェクトとチームの一覧を使うページで、一覧に「見つからない」は無いので、読めなかったときの表示になる
const VIEWS = {
  signin: { empty: "signin", error: "signin", notFound: "signin" },
  static: { empty: "rows", error: "rows", notFound: "rows" },
  feed: { empty: "empty", error: "error", notFound: "error" },
  list: { empty: "empty", error: "error", notFound: "notFound" },
  target: { empty: "notFound", error: "error", notFound: "notFound" },
  setting: { empty: "unset", error: "error", notFound: "notFound" },
  // セッションの名前だけを読む。名前には空の場面が無い
  name: { empty: "rows", error: "error", notFound: "notFound" },
  // チームを指さずに開くので、読めても「見つからない」になる。中身は connect-google.test.tsx が見る
  team: { empty: "notFound", error: "error", notFound: "notFound" },
} as const;

// title は読めたときの見出し。snapshots は、オフラインで出すのに要る写しの種類（src/offline/snapshot-kinds.ts）
type Page = { reads: keyof typeof VIEWS; title: string; snapshots?: readonly string[] };

const PAGES: Record<RouteId, Page> = {
  R1: { reads: "signin", title: "サインイン" },
  R2: { reads: "feed", title: "セッション", snapshots: ["local-sessions"] },
  R6: { reads: "target", title: "承認の詳細", snapshots: ["approval"] },
  R9: { reads: "target", title: "設定" },
  R14: { reads: "setting", title: "設定", snapshots: ["self"] },
  // オフラインでは、場所の一覧の写しのプロジェクトごとの写しを出す
  R16: { reads: "list", title: "承認待ち・問い合わせ", snapshots: ["places", "approvals-list", "notices"] },
  R17: { reads: "target", title: "acme-organizer", snapshots: ["local-sessions", "local-messages"] },
  // セットアップは枠の一覧から決める
  R18: { reads: "feed", title: "セットアップ" },
  R19: { reads: "list", title: "設定", snapshots: ["own-machines"] },
  // 登録は、配布物の一覧を読めてから作る
  R20: { reads: "list", title: "PC を登録" },
  R22: { reads: "target", title: "文書" },
  R23: { reads: "feed", title: "設定", snapshots: ["local-sessions", "ndf-settings"] },
  R24: { reads: "target", title: themesGetDoc.normal[0]!.item.name, snapshots: ["theme"] },
  R25: { reads: "feed", title: "過去のセッション", snapshots: ["local-sessions"] },
  R26: { reads: "list", title: "設定" },
  R27: { reads: "feed", title: "設定" },
  R28: { reads: "target", title: "設定" },
  R29: { reads: "name", title: "PC の Chrome の接続" },
  R30: { reads: "static", title: "ヘルプ", snapshots: [] },
  R31: { reads: "team", title: "Google への接続" },
};

const loading = (host: HTMLElement) => host.querySelector('[data-state="loading"]');
const banner = (host: HTMLElement) => host.querySelector(".nd-banner")?.textContent ?? "";

/** ページが view を出すまで待って、その要素を返す。文書の一覧の行は、読めた印でなく並んだ行で見る */
async function shown(host: HTMLElement, route: RouteDef, view: string): Promise<Element> {
  let found: Element | null = null;
  await settle(() => {
    expect(host.querySelector("h1")).not.toBeNull();
    expect(loading(host)).toBeNull();
    const target = view === "signin" ? '[data-state="signin"]' : route.id === "R22" && view === "rows" ? '.nd-docs-list [data-section="repository"] li' : `main [data-state="${view}"]`;
    found = host.querySelector(target);
    expect(found, `${view} ${window.location.href}`).not.toBeNull();
  });
  return found!;
}

/** ダミーの読み出しの遅れ（2 秒のタイマー）を止めておき、放すまで読み込み中のままにする */
function holdSlow(): () => void {
  const held: (() => void)[] = [];
  let released = false;
  const real = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", (run: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== SLOW_MS) return real(run, ms, ...rest);
    if (released) return real(run, 0);
    held.push(run);
    return 0;
  });
  return () => {
    released = true;
    for (const run of held.splice(0)) run();
  };
}

async function readDevice<T>(read: (db: DeviceDb) => Promise<T>): Promise<T> {
  const db = await openDeviceDb({ onClosed: () => {} });
  try {
    return await read(db);
  } finally {
    db.close();
  }
}

/** 写しは中身を出した後に置かれるので、描き直しを進めながら、種類がそろうまで待つ */
async function untilSnapshots(kinds: readonly string[]): Promise<void> {
  const seen = new Set<string>();
  let reading = false;
  await settle(() => {
    if (!reading) {
      reading = true;
      void readDevice((db) => db.getAll("snapshots")).then((rows) => {
        for (const row of rows) seen.add(row.kind);
        reading = false;
      });
    }
    expect([...seen]).toEqual(expect.arrayContaining([...kinds]));
  });
}

// 開いたときだけ読むモジュール（文書・ヘルプ）の変換の時間を、始めのテストの待ちに入れない
beforeAll(async () => {
  await Promise.all([import("../src/app/document-screens.tsx"), import("../src/screens/help/help.tsx")]);
}, 60_000);
afterEach(closeApp);
vi.setConfig({ testTimeout: 20_000 });

describe.each(ROUTES.map((route) => [`${route.id} ${route.path}`, route] as const))("%s", (_, route) => {
  const { reads, title, snapshots } = PAGES[route.id];
  const framed = route.id !== "R1" && route.id !== "R29";
  const normal = reads === "signin" ? "signin" : reads === "team" ? "notFound" : "rows";

  it("読めれば題と中身を出し、帯を出さない", async () => {
    const host = await openApp(urlOf(route, "scenario=normal"));
    await shown(host, route, normal);
    expect(host.querySelector("h1")?.textContent).toBe(title);
    expect(banner(host)).toBe("");
  });

  it.each(["empty", "error", "notFound"] as const)("scenario=%s の出し方", async (scenario) => {
    const view = VIEWS[reads][scenario];
    const target = await shown(await openApp(urlOf(route, `scenario=${scenario}`)), route, view);
    if (view === "error") expect([...target.querySelectorAll("button")].map((b) => b.textContent)).toContain("もう一度");
    if (view === "notFound") expect(target.textContent).toContain("見つからないか、見る権限がありません");
  });

  it.runIf(reads !== "signin" && reads !== "static")("scenario=slow は、読み込み中の後に中身を出す", async () => {
    const release = holdSlow();
    const host = await openApp(urlOf(route, "scenario=slow"));
    await settle(() => expect(loading(host)).not.toBeNull());
    release();
    await shown(host, route, normal);
  });

  it.runIf(reads !== "signin" && reads !== "team")("connection=offline は、写しのあるページはその中身を、ほかは「オンラインになると表示できます」を出す", async () => {
    // 写しを作る。保存しないページは、写しの無いまま開く
    if (route.offline) {
      await shown(await openApp(urlOf(route, "scenario=normal")), route, "rows");
      await untilSnapshots(snapshots!.filter((kind) => kind !== "local-messages"));
      // 会話の写しは、端末のデータを開いた後の読み直しで置く。5 秒ごとの読み直しを待たず、ページへ戻ったときの読み直しを起こす
      act(() => void document.dispatchEvent(new Event("visibilitychange")));
      await untilSnapshots(snapshots!);
      await leaveApp();
    }
    // error にし、読み出しの失敗を出さずに写しを出すことを見る
    const host = await openApp(urlOf(route, "scenario=error&connection=offline"));
    const target = await shown(host, route, route.offline ? "rows" : "offlineNotCached");
    if (!route.offline) expect(target.textContent).toContain("オンラインになると表示できます");
    if (framed) expect(banner(host)).toContain("オフライン");
  });
});

// 帯は枠が出し、ページによらない。枠のあるどのページも帯を持つことは、上のオフラインの組が見る
it("connection=pending は、確定待ちの数を帯に出す", async () => {
  const route = ROUTES.find((r) => r.id === "R16")!;
  const host = await openApp(urlOf(route, "scenario=normal&connection=pending"));
  await settle(() => expect(banner(host)).toContain("確定待ち 1 件"));
  expect(await readDevice((db) => db.count("outbox"))).toBe(1);
  await shown(host, route, "rows");
});
