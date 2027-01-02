import "fake-indexeddb/auto";
import { locks } from "node:worker_threads";
import { IDBFactory } from "fake-indexeddb";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { vi } from "vitest";
import { App, type AppDeps } from "../../src/app/App.tsx";
import { type BootDeps, boot } from "../../src/app/boot.ts";
import { composeApp } from "../../src/app/compose.ts";
import { forgetSessionFiles } from "../../src/screens/local/editor-connection.ts";
import { DUMMY_SESSION } from "../../src/dummy/device.ts";
import { DRAFT_LOCK } from "../../src/ui/draft.ts";
import { snapshotKinds } from "../../e2e/support/device-db.ts";
import { answerLocal, type LocalWorld } from "../../e2e/support/local-server.ts";
import { until } from "./render.tsx";

// フロントの全体を、起動（compose・boot）からルーターと枠とページまで、ダミーの mode で jsdom に描く。
// 1 つの部品では見えないもの（URL からページの状態まで・いくつものページにまたがる手順）のテストが使う。
// jsdom は幅を持たないので、matchMedia を足さなければスマートフォンの幅の形で描く

/** 起動からの描画は部品 1 つより重いので、混んだランナーでも諦めない時間を待つ */
export const settle = (check: () => void) => until(check, 10_000);

/** 次の読み直しを待たずに、差し替えた行を受け取らせる */
export const receive = () => act(async () => void document.dispatchEvent(new Event("visibilitychange")));
/** check が通るまで、間隔を待たずに読み直しを重ねる。一覧を読んでから会話を読むように、続けて 2 回要るものがある */
export async function received(check: () => void): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    await receive();
    if (await until(check, 50).then(() => true, () => false)) return;
  }
  check();
}

/** その種類の写しが、端末のデータベースに置かれるまで待つ */
export async function isKept(kind: string): Promise<void> {
  let kinds: string[] = [];
  await settle(() => {
    void snapshotKinds({ evaluate: (read: () => unknown) => read() } as never).then((found) => (kinds = found));
    if (!kinds.includes(kind)) throw new Error(`写しが無い: ${kind}`);
  });
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Deps = AppDeps & BootDeps;

let shown: { root: Root; host: HTMLElement } | null = null;

let closeDatabases = placeDatabases();

/** 空の端末のデータベースを置き、開いた接続をすべて切る関数を返す。切った後に開き終えた接続も、使う前に切る */
function placeDatabases(): () => void {
  const factory = new IDBFactory();
  const opened = new Set<IDBDatabase>();
  let closed = false;
  const open = factory.open.bind(factory);
  factory.open = (...args) => {
    const request = open(...args);
    request.addEventListener("success", () => (closed ? request.result.close() : opened.add(request.result)));
    return request;
  };
  globalThis.indexedDB = factory;
  return () => {
    closed = true;
    for (const db of opened) db.close();
  };
}

/** ブラウザーにあって jsdom に無い口。Web Locks は、同じ働きの Node.js のものを渡す。テストごとに置き、closeApp で外す */
function stubBrowser(languages: readonly string[]): void {
  vi.stubEnv("MODE", "dummy");
  Object.defineProperties(window.navigator, { locks: { value: locks, configurable: true }, languages: { value: languages, configurable: true } });
}

/** 起動が読んだ本人の値。ダミーの mode は読まないので、本番の mode と同じに効かせたい欄だけを渡す */
type Self = Partial<Extract<Extract<Awaited<ReturnType<typeof boot>>, { kind: "ready" }>["self"], { kind: "ok" }>["user"]>;

/** URL を直に開く。今の URL なら読み直しと同じで、履歴の状態を残す。over は、起動とフロントへ渡す部品の差し替え */
export async function openApp(url: string, over: (deps: Deps) => Partial<Deps> = () => ({}), languages: readonly string[] = ["ja-JP"], self?: Self): Promise<HTMLElement> {
  await leaveApp();
  stubBrowser(languages);
  const isReload = url === window.location.pathname + window.location.search;
  window.history.replaceState(isReload ? window.history.state : null, "", url);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  shown = { root, host };
  const composed = await composeApp({ window });
  const deps = { ...composed, ...over(composed), ...(self === undefined ? {} : { selfFrom: undefined }) };
  const booted = await boot(deps);
  const state = self !== undefined && booted.kind === "ready" && booted.self.kind === "ok" ? { ...booted, self: { ...booted.self, user: { ...booted.self.user, ...self } } } : booted;
  await act(async () => root.render(<App deps={deps} state={state} />));
  return host;
}

/** ページだけを閉じる。端末のデータと sessionStorage は残る */
export async function leaveApp(): Promise<void> {
  const open = shown;
  shown = null;
  if (open === null) return;
  await act(async () => open.root.unmount());
  open.host.remove();
}

/**
 * ページを閉じ、端末のデータを消し、足した口を外す。
 * ブラウザーと違い、閉じたページの読み出しは jsdom では続く。遅れて受けた 404 が失効の世代（localStorage）を進めると、次のテストのページが
 * 保留の表示のままになるので、データベースを切って書けなくし、書いている最中の失効（nd-authz の錠の中）が終わってから消す。
 * 送った書き込みも閉じた後に続く。結果が jsdom の消えた後に届くと未処理のエラーになるので、送っている間の錠（DRAFT_LOCK）が空くまで待つ（#3550）
 */
export async function closeApp(): Promise<void> {
  await leaveApp();
  await locks.request(DRAFT_LOCK, async () => {});
  closeDatabases();
  await locks.request("nd-authz", async () => {});
  sessionStorage.clear();
  localStorage.clear();
  forgetSessionFiles();
  closeDatabases = placeDatabases();
  window.history.replaceState(null, "", "/");
  vi.unstubAllEnvs();
  Reflect.deleteProperty(window.navigator, "locks");
  Reflect.deleteProperty(window.navigator, "languages");
}

/** 作り物のサーバー（e2e と同じ world）に答えさせて開く。world に無い操作は、samples ならダミーの mode の見本で答え、でなければ、本人（users.get）のほかを 404 にする */
export function openWorld(url: string, world: LocalWorld, { samples = true, self, languages }: { samples?: boolean; self?: Self; languages?: readonly string[] } = {}): Promise<HTMLElement> {
  return openApp(url, (deps) => ({
    sender: (api) => {
      const dummy = deps.sender(api);
      return async (call) => {
        // 通信と同じく写しを渡す。同じオブジェクトを渡すと、後で世界を変えた分が、読み直す前に表示へ漏れる
        const results = structuredClone(await answerLocal(world, call.name, call.items as Record<string, unknown>[]));
        if (results === null && (samples || call.name === "users.get")) return dummy(call);
        const base = { kind: "response" as const, retryAfter: null, date: null, owner: DUMMY_SESSION };
        return results === null ? { ...base, status: 404, result: { ok: false, status: 404, reason: "not_found" } } : { ...base, status: 200, result: { ok: true, results: results as never } };
      };
    },
  }), languages, self);
}
