import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import waitingCounts from "@nd-factory/contracts/generated/dummy/waiting_counts.get.json";
import { composeApp, senderFor } from "../src/app/compose.ts";
import type { ApiSession } from "../src/offline/api-transport.ts";
import { createConnectivity } from "../src/offline/connectivity.ts";
import type { DeviceDb } from "../src/offline/db.ts";

afterEach(() => vi.unstubAllEnvs());

// jsdom は Web Locks を持たない。ここでは照合と送信の結果だけを見るので、錠を取らずに中身を呼ぶ。
// 錠の排他は node の環境のテスト（offline/transport.test.ts）が見る
beforeAll(() => {
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request: (_name: string, fn: () => Promise<unknown>) => fn() },
  });
});
afterAll(() => {
  Reflect.deleteProperty(navigator, "locks");
});

describe("createConnectivity", () => {
  it("online と offline のイベントで値と購読者が変わり、解除の後は呼ばれない", () => {
    let online = true;
    const target = new EventTarget();
    const win = Object.assign(target, { navigator: { get onLine() {
      return online;
    } } }) as unknown as Window;
    const connectivity = createConnectivity(win);
    const seen: boolean[] = [];
    const stop = connectivity.subscribe(() => seen.push(connectivity.online()));
    online = false;
    target.dispatchEvent(new Event("offline"));
    online = true;
    target.dispatchEvent(new Event("online"));
    stop();
    target.dispatchEvent(new Event("offline"));
    expect(seen).toEqual([false, true]);
  });
});

describe("composeApp", () => {
  it("本番の mode では仮の画面に行の無いデータを渡し、ダミーを読まない", async () => {
    const deps = await composeApp({ window });
    expect(await deps.placeholder()).toEqual({ kind: "empty" });
    expect(document.documentElement.dataset["nd"]).toBeUndefined();
    expect(deps.frame.pending).toBe(0);
  });

  it("本番の mode の送信の口は、画面を開いたセッションの token で大域の fetch へ送る", async () => {
    const deps = await composeApp({ window });
    const fetch = vi.spyOn(window, "fetch").mockResolvedValue(Response.json([{ ok: true, item: { waiting: 1, stopped: 0 } }]));
    const send = deps.sender({ baseUrl: "https://api.example.com", session: async () => OPENED_SESSION, opened: OPENED });
    expect(await send({ name: "waiting_counts.get", items: [{}] })).toMatchObject({ kind: "response", status: 200, owner: OPENED });
    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe("https://api.example.com/v1/waiting_counts/get");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer token-opened");
    fetch.mockRestore();
  });

  it("本番の mode の送信の口は、セッションが無ければ fetch を呼ばずに送らない", async () => {
    const deps = await composeApp({ window });
    const fetch = vi.spyOn(window, "fetch");
    const send = deps.sender({ baseUrl: "https://api.example.com", session: async () => null, opened: OPENED });
    expect(await send({ name: "waiting_counts.get", items: [{}] })).toEqual({ kind: "aborted", reason: "session" });
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });

  it("dummy の mode の枠の送信の口は、waiting_counts.get に生成したサンプルを返す", async () => {
    vi.stubEnv("MODE", "dummy");
    window.history.replaceState(null, "", "/");
    const deps = await composeApp({ window });
    const reply = await deps.sender({ baseUrl: "https://api.example.com", session: async () => null, opened: OPENED })({
      name: "waiting_counts.get",
      items: [{}],
    });
    expect(reply).toMatchObject({ kind: "response", status: 200, result: { ok: true, results: [waitingCounts.normal[0]] } });
  });

  it("dummy の mode ではダミーの表示データとつながりに替わる", async () => {
    vi.stubEnv("MODE", "dummy");
    window.history.replaceState(null, "", "/?connection=offline");
    const deps = await composeApp({ window });
    expect(deps.connectivity.online()).toBe(false);
    expect((await deps.placeholder()).kind).toBe("rows");
    window.history.replaceState(null, "", "/");
  });
});

const OPENED = { userId: "example-user-sub", fingerprint: "fp-opened" };
const OPENED_SESSION: ApiSession = { accessToken: "token-opened", ...OPENED };
const OTHER_SESSION: ApiSession = { accessToken: "token-other", userId: "example-other-sub", fingerprint: "fp-other" };
const COUNTS = { name: "waiting_counts.get", items: [{}] };

function apiFetch() {
  return vi.fn<typeof fetch>(async () => Response.json([{ ok: true, item: { waiting: 1, stopped: 0 } }]));
}

const authOf = (fetch: ReturnType<typeof apiFetch>, at = 0) => new Headers(fetch.mock.calls[at]?.[1]?.headers).get("authorization");

describe("senderFor", () => {
  const base = { baseUrl: "https://api.example.invalid", opened: OPENED };

  describe("ログインの切り替えの前", () => {
    it("Authorization は画面を開いたセッションの token になる", async () => {
      const fetch = apiFetch();
      const send = senderFor("before-switch", { ...base, fetch, session: async () => OPENED_SESSION });
      expect(await send(COUNTS)).toMatchObject({ kind: "response", owner: OPENED });
      expect(authOf(fetch)).toBe("Bearer token-opened");
    });

    it("画面を開いた後に別の指紋の token を返されると、fetch を呼ばずに aborted を返す", async () => {
      const fetch = apiFetch();
      const send = senderFor("before-switch", { ...base, fetch, session: async () => OTHER_SESSION });
      expect(await send(COUNTS)).toEqual({ kind: "aborted", reason: "session" });
      expect(fetch).not.toHaveBeenCalled();
    });

    it("照合の直前に読み直したセッションが替わっていれば、fetch を呼ばない", async () => {
      const fetch = apiFetch();
      const sessions = [OPENED_SESSION, OTHER_SESSION];
      const send = senderFor("before-switch", { ...base, fetch, session: async () => sessions.shift() ?? null });
      expect(await send(COUNTS)).toEqual({ kind: "aborted", reason: "session" });
      expect(fetch).not.toHaveBeenCalled();
    });

    it("token が null なら fetch を呼ばない", async () => {
      const fetch = apiFetch();
      const send = senderFor("before-switch", { ...base, fetch, session: async () => null });
      expect(await send(COUNTS)).toEqual({ kind: "aborted", reason: "session" });
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe("ログインの切り替えの後で、端末のデータベースを開けないとき", () => {
    function noDevice(over: { flagged?: boolean; memory?: ApiSession | null }) {
      const fetch = apiFetch();
      const memory = over.memory === undefined ? OPENED_SESSION : over.memory;
      const send = senderFor("no-device", { ...base, fetch, session: async () => memory, flagged: () => over.flagged ?? false });
      return { fetch, send };
    }

    it("フラグが無く、メモリのセッションが画面を開いたセッションと同じなら、その token で送る", async () => {
      const { fetch, send } = noDevice({});
      expect(await send(COUNTS)).toMatchObject({ kind: "response", owner: OPENED });
      expect(authOf(fetch)).toBe("Bearer token-opened");
    });

    it.each([
      ["サインアウトの途中のフラグがある", { flagged: true }],
      ["メモリのセッションの指紋が替わった", { memory: OTHER_SESSION }],
      ["メモリのセッションが無い", { memory: null }],
    ])("%s なら fetch を呼ばない", async (_label, over) => {
      const { fetch, send } = noDevice(over);
      expect(await send(COUNTS)).toEqual({ kind: "aborted", reason: "session" });
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  describe("ログインの切り替えの後で、端末のデータを使えるとき", () => {
    it("送るセッションが画面を開いたセッションと違えば、端末のデータを読まずに fetch を呼ばない", async () => {
      const fetch = apiFetch();
      const send = senderFor("device", {
        ...base,
        fetch,
        session: async () => OTHER_SESSION,
        // 読めば落ちる。照合が外れたら端末のデータベースに触れない
        db: {} as DeviceDb,
        flagged: () => false,
        memory: () => OTHER,
        perfNow: () => 0,
        wallNow: () => 0,
      });
      expect(await send(COUNTS)).toEqual({ kind: "aborted", reason: "session" });
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});

const OTHER = { userId: OTHER_SESSION.userId, fingerprint: OTHER_SESSION.fingerprint };
