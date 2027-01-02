// @vitest-environment node
import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveConfig } from "../../src/sw/cache-rules.ts";
import { CONFIG, fakeCaches } from "./fake-caches.ts";

type Handler = (event: unknown) => void;
// 開いているページ。stays は、前に出す操作が成功と返るのに前に出ない窓。reply は、一覧の読み直しの頼みへの返事。無ければ、前の版のページのように返事をしない
type Page = { id: string; visible?: boolean; focused?: boolean; nested?: boolean; gone?: boolean; stays?: boolean; reply?: Promise<"listed" | "closed"> };
const ORIGIN = "https://app.example.invalid";

async function load(network: (path: string, signal?: AbortSignal | null) => Response | Error | Promise<Response>, pages: readonly Page[] = []) {
  vi.resetModules();
  globalThis.indexedDB = new IDBFactory();
  const fake = fakeCaches();
  const handlers = new Map<string, Handler>();
  vi.stubGlobal("caches", fake.caches);
  vi.stubGlobal("__PRECACHE__", ["/index.html", "/assets/index-abc.js"]);
  vi.stubGlobal("__VERSION__", "v2");
  // 相対の URL を受ける Request
  vi.stubGlobal(
    "Request",
    class extends Request {
      constructor(input: string, init?: RequestInit) {
        super(new URL(input, ORIGIN), init);
      }
    },
  );
  const fetched: string[] = [];
  const calls: string[] = [];
  const shown: object[] = [];
  // ページごとの、最後に知らされた、通知を押した後の段階
  const told = new Map<string, object[]>();
  // 新しく開く操作の失敗。無ければ開ける
  const opening: { fails: Error | null } = { fails: null };
  // 端末に並んでいる通知。同じ tag は 1 つに置き換わる
  const tray = new Map<string, object>();
  const windowsOf = (opened: readonly Page[]) => opened.map(({ id, visible = false, focused = false, nested = false, gone = false, stays = false, reply }) => ({
    id,
    frameType: nested ? "nested" : "top-level",
    visibilityState: visible ? "visible" : "hidden",
    focused,
    focus: async () => {
      if (gone) throw new TypeError("gone");
      calls.push(`focus ${id}`);
      return { focused: !stays };
    },
    postMessage: (message: { type: string; tag?: string; url?: string; presses?: object[] }, [port]: MessagePort[] = []) => {
      if (message.type === "notice-presses") return void told.set(id, message.presses!);
      calls.push(`${message.type} ${id} ${message.tag ?? message.url}`);
      void reply?.then((answer) => port?.postMessage(answer));
    },
  }));
  let windows = windowsOf(pages);
  /** 開いているページを替える。読み込み直したページは、新しい ID になる */
  const reopen = (opened: readonly Page[]) => void (windows = windowsOf(opened));
  vi.stubGlobal("self", {
    skipWaiting: async () => void calls.push("skipWaiting"),
    clients: { claim: async () => void calls.push("claim"), openWindow: async (url: string) => {
      calls.push(`open ${url}`);
      if (opening.fails !== null) throw opening.fails;
      return {};
    }, matchAll: async () => windows },
    registration: {
      showNotification: async (title: string, options: NotificationOptions) => {
        shown.push({ title, ...options });
        tray.set(options.tag ?? "", options);
      },
      getNotifications: async ({ tag }: { tag: string }) => (tray.has(tag) ? [{ close: () => tray.delete(tag) }] : []),
    },
    location: new URL(ORIGIN),
    addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
    fetch: async (input: string | Request, init?: RequestInit) => {
      const path = typeof input === "string" ? input : new URL(input.url).pathname;
      fetched.push(path);
      const answer = network(path, init?.signal);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  await import("../../src/sw/service-worker.ts");

  const lifecycle = async (type: string, extra: object = {}) => {
    let done: Promise<unknown> = Promise.resolve();
    handlers.get(type)!({ ...extra, waitUntil: (p: Promise<unknown>) => void (done = p) });
    await done;
  };
  const request = async (path: string, mode = "cors") => {
    let response: Promise<Response> | undefined;
    handlers.get("fetch")!({
      request: { url: `${ORIGIN}${path}`, mode, method: "GET" },
      respondWith: (p: Promise<Response>) => void (response = p),
    });
    return response === undefined ? null : await response;
  };
  const config = async (name: string) =>
    ((await fake.stores.get(name)?.get("/config.json")?.clone().json()) as { client_id: string } | undefined)?.client_id;
  return { ...fake, reopen, handlers, fetched, calls, shown, told, opening, pageOf: (id: string) => windows.find((w) => w.id === id), tray, lifecycle, request, config };
}

const offline = () => new TypeError("offline");
const online = (clientId: string) => (path: string) =>
  path === "/config.json" ? Response.json(CONFIG(clientId)) : new Response(path);

beforeEach(() => void vi.unstubAllGlobals());

describe("Service Worker", () => {
  it("install で殻と設定の値だけを版の保存先に入れる", async () => {
    const sw = await load(online("first"));
    await sw.lifecycle("install");
    expect([...sw.stores.get("nd-shell-v2")!.keys()].sort()).toEqual(["/assets/index-abc.js", "/config.json", "/index.html"]);
  });

  it("殻のファイルを 1 つでも取れなければ、install を失敗させて、今の版を使い続けさせる", async () => {
    const sw = await load(online("first"));
    vi.stubGlobal("caches", { ...sw.caches, open: async (name: string) => ({ ...(await sw.caches.open(name)), addAll: async () => Promise.reject(new TypeError("404")) }) });
    await expect(sw.lifecycle("install")).rejects.toThrow("404");
    expect(sw.calls).not.toContain("skipWaiting");
  });

  it("install で、API の要求（POST）を Service Worker に通さない決まりを足す。足せなくても保存は終える", async () => {
    const sw = await load(online("first"));
    const addRoutes = vi.fn(async () => Promise.reject(new TypeError("unsupported")));
    await sw.lifecycle("install", { addRoutes });
    expect(addRoutes).toHaveBeenCalledWith({ condition: { requestMethod: "POST" }, source: "network" });
    expect(await sw.config("nd-shell-v2")).toBe("first");
  });

  it("オフラインではページの URL に保存した殻を返し、API は保存から返さない", async () => {
    let up = true;
    const sw = await load((path) => (up ? online("first")(path) : offline()));
    await sw.lifecycle("install");
    up = false;
    expect(await (await sw.request("/p/prj_x/approvals/apr_y", "navigate"))!.text()).toBe("/index.html");
    expect(await sw.request("/v1/projects/list")).toBeNull();
    expect(await sw.request("/signed-out", "navigate")).toBeNull();
    expect(((await (await sw.request("/config.json"))!.json()) as { client_id: string }).client_id).toBe("first");
  });

  it("設定の値はつながっていれば読み直し、形の合わない値は保存しない", async () => {
    let body: unknown = CONFIG("first");
    const sw = await load((path) => (path === "/config.json" ? Response.json(body) : new Response(path)));
    await sw.lifecycle("install");
    body = CONFIG("second");
    await sw.request("/config.json");
    expect(await sw.config("nd-shell-v2")).toBe("second");
    body = { broken: true };
    await sw.request("/config.json");
    expect(await sw.config("nd-shell-v2")).toBe("second");
  });

  it("知らない項目の増えた設定の値は受け取らず、保存した値を返し続ける。開いたままの前のフロントは壊れない（#3071）", async () => {
    let body: unknown = CONFIG("first");
    const sw = await load((path) => (path === "/config.json" ? Response.json(body) : new Response(path)));
    await sw.lifecycle("install");
    body = { ...CONFIG("second"), added_later: "x" };
    expect(await (await sw.request("/config.json"))!.json()).toEqual(CONFIG("first"));
    expect(await sw.config("nd-shell-v2")).toBe("first");
  });

  it("サービスのバージョンのある設定の値を保存し、前の版が残した番号の無い値も引き継ぐ（#3071）", async () => {
    const numbered = { ...CONFIG("second"), service_version: "2026.12.16-2230+0123456789ab" };
    let answer: () => Response | Error = offline;
    const sw = await load((path) => (path === "/config.json" ? answer() : new Response(path)));
    sw.stores.set("nd-shell-v1", new Map([["/config.json", Response.json(CONFIG("first"))]]));
    await sw.lifecycle("install");
    await sw.lifecycle("activate");
    expect(await (await sw.request("/config.json"))!.json()).toEqual(CONFIG("first"));
    answer = () => Response.json(numbered);
    await sw.request("/config.json");
    answer = offline;
    expect(await (await sw.request("/config.json"))!.json()).toEqual(numbered);
  });

  it("設定の値の応答が返らなければ、上限で待つのをやめて、保存した値を返す", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    let answering = true;
    const sw = await load((path, signal) =>
      path !== "/config.json" || answering
        ? online("first")(path)
        : new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new DOMException("timeout", "TimeoutError")))),
    );
    await sw.lifecycle("install");
    answering = false;
    const reply = sw.request("/config.json");
    await vi.waitFor(() => expect(sw.fetched.filter((path) => path === "/config.json")).toHaveLength(2));
    limit.abort();
    expect(((await (await reply)!.json()) as { client_id: string }).client_id).toBe("first");
    timeout.mockRestore();
  });

  it("旧い版の値がどれも形に合わず設定を読めなければ、install を失敗させる", async () => {
    const sw = await load(offline.bind(null) as never);
    sw.stores.set("nd-shell-v1", new Map([["/config.json", Response.json({ old: true })]]));
    // 殻は読めて設定だけ読めない
    await expect(sw.lifecycle("install")).rejects.toThrow();
  });

  it("activate で番号の最も大きい値を引き継いでから、旧い保存先を消す", async () => {
    const sw = await load((path) => (path === "/config.json" ? offline() : new Response(path)));
    await saveConfig("nd-shell-v1", CONFIG("running"), 3);
    sw.stores.set("other-app", new Map());
    await sw.lifecycle("install");
    await sw.lifecycle("activate");
    expect([...sw.stores.keys()].sort()).toEqual(["nd-shell-v2", "other-app"]);
    expect(await sw.config("nd-shell-v2")).toBe("running");
  });

  it("フロントが切り替えを頼んだときだけ、待たずに有効になって、どのタブも受け持つ", async () => {
    const quiet = await load(online("first"));
    await quiet.lifecycle("install");
    await quiet.lifecycle("activate");
    expect(quiet.calls).toEqual([]);

    const sw = await load(online("first"));
    await sw.lifecycle("install");
    await sw.lifecycle("message", { data: { type: "activate" }, ports: [] });
    await sw.lifecycle("activate");
    expect(sw.calls).toEqual(["skipWaiting", "claim"]);
  });

  it("ページの値を保存してから応答する", async () => {
    const sw = await load((path) => (path === "/config.json" ? offline() : new Response(path)));
    await sw.lifecycle("install");
    const replies: unknown[] = [];
    await sw.lifecycle("message", {
      data: { type: "config", value: CONFIG("page") },
      ports: [{ postMessage: (m: unknown) => void replies.push(m) }],
    });
    expect(replies).toEqual(["saved"]);
    expect(await sw.config("nd-shell-v2")).toBe("page");
  });

  it("届いた通知を依頼の題で出し、押すと「承認待ち・問い合わせ」のその行の詳細を開く（S5-2・#1329）", async () => {
    const sw = await load(online("first"));
    const url = `${ORIGIN}/approvals?item=approval%3Aapr_y&notice=ntc_z`;
    await sw.lifecycle("push", { data: { json: () => ({ title: "承認: 設計の承認", body: "設計の承認（#12）。CI は通過し、今承認できます", url, tag: "apr_y" }) } });
    expect(sw.shown).toEqual([{ title: "承認: 設計の承認", body: "設計の承認（#12）。CI は通過し、今承認できます", tag: "apr_y", data: { url, client: undefined }, icon: "/icon.svg" }]);
    const press = (data: unknown) => sw.lifecycle("notificationclick", { notification: { data, close: () => void sw.calls.push("close") } });
    await press(url);
    expect(sw.calls).toEqual(["close", `open ${url}`]);
    // フロントの外の URL は開かない
    await press("https://example.com/");
    expect(sw.calls).toEqual(["close", `open ${url}`, "close"]);
  });

  it("題を持たない前の版の送り手の通知は、サービスの名前で出す", async () => {
    const sw = await load(online("first"));
    await sw.lifecycle("push", { data: { json: () => ({ body: "b", url: ORIGIN, tag: "ntc_z" }) } });
    expect(sw.shown).toEqual([expect.objectContaining({ title: "nd-factory", tag: "ntc_z" })]);
  });

  it("確かめの依頼は、前の依頼の通知を置き換えるときも鳴らす（#3514）", async () => {
    const sw = await load(online("first"));
    for (const kind of ["mfa_request", "storage"]) await sw.lifecycle("push", { data: { json: () => ({ body: "b", url: ORIGIN, tag: kind, kind }) } });
    expect(sw.shown.filter((n) => "renotify" in n)).toEqual([expect.objectContaining({ tag: "mfa_request", renotify: true })]);
  });

  it("承認の依頼の通知だけを、人が閉じるまで残す", async () => {
    const sw = await load(online("first"));
    for (const kind of ["approval", "sprint_stopped", "sprint_finished", "test", undefined]) {
      await sw.lifecycle("push", { data: { json: () => ({ body: "b", url: ORIGIN, tag: String(kind), kind }) } });
    }
    expect(sw.shown.filter((n) => "requireInteraction" in n)).toEqual([expect.objectContaining({ tag: "approval", requireInteraction: true })]);
    expect(sw.shown).toHaveLength(5);
  });
});

describe("通知と、開いているページの一覧（#2290）", () => {
  const URL_Y = `${ORIGIN}/approvals?item=approval%3Aapr_y&notice=ntc_z`;
  const pushOf = (over: object = {}) => ({ data: { json: () => ({ title: "承認: 設計の承認", body: "b", url: URL_Y, tag: "apr_y", kind: "approval", ...over }) } });
  const press = (sw: Awaited<ReturnType<typeof load>>, data: unknown) => sw.lifecycle("notificationclick", { notification: { data, close: () => void sw.calls.push("close") } });
  const later = () => {
    let answer: (reply: "listed" | "closed") => void = () => {};
    const reply = new Promise<"listed" | "closed">((resolve) => (answer = resolve));
    return { reply, answer };
  };
  const pass = () => new Promise((resolve) => setImmediate(resolve));

  afterEach(() => void vi.useRealTimers());

  it("開いているページの一覧に行が出るまで通知を出さず、出た返事を受けてから出す", async () => {
    const page = later();
    const sw = await load(online("first"), [{ id: "a", visible: true, reply: page.reply }]);
    const done = sw.lifecycle("push", pushOf());
    await pass();
    expect(sw.calls).toEqual(["notice-listed a apr_y"]);
    expect(sw.shown).toEqual([]);
    page.answer("listed");
    await done;
    expect(sw.shown).toEqual([expect.objectContaining({ title: "承認: 設計の承認", tag: "apr_y", data: { url: URL_Y, client: "a" }, requireInteraction: true })]);
  });

  it("見えていないタブにも頼み、見えているページがあれば、その一覧に行が出るまで待つ", async () => {
    const page = later();
    const sw = await load(online("first"), [{ id: "hidden", reply: Promise.resolve("listed") }, { id: "seen", visible: true, reply: page.reply }]);
    const done = sw.lifecycle("push", pushOf());
    await pass();
    expect(sw.calls).toEqual(["notice-listed hidden apr_y", "notice-listed seen apr_y"]);
    expect(sw.shown).toEqual([]);
    page.answer("listed");
    await done;
    expect(sw.shown).toEqual([expect.objectContaining({ data: { url: URL_Y, client: "seen" } })]);

    const background = await load(online("first"), [{ id: "hidden", reply: Promise.resolve("listed") }]);
    await background.lifecycle("push", pushOf());
    expect(background.shown).toEqual([expect.objectContaining({ data: { url: URL_Y, client: "hidden" } })]);
  });

  it("返事をしない前の版のページが開いていても、5 秒の上限で必ず出す", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const sw = await load(online("first"), [{ id: "old", visible: true }]);
    const done = sw.lifecycle("push", pushOf());
    await vi.advanceTimersByTimeAsync(4_999);
    expect(sw.shown).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(sw.shown).toHaveLength(1);
    expect(sw.tray.size).toBe(1);
  });

  it("開いているページが無ければ、待たずに出す。依頼でない通知は、開いているページがあっても待たない", async () => {
    const closed = await load(online("first"));
    await closed.lifecycle("push", pushOf());
    expect(closed.shown).toHaveLength(1);

    const storage = await load(online("first"), [{ id: "a", visible: true }]);
    await storage.lifecycle("push", pushOf({ kind: "storage", tag: "mch_x" }));
    expect(storage.shown).toHaveLength(1);
    expect(storage.calls).toEqual([]);
  });

  it("確かめの依頼は、開いているすべてのページに知らせ、返事を待たずに通知も出す（#4173）", async () => {
    const sw = await load(online("first"), [{ id: "a", visible: true }, { id: "b" }]);
    await sw.lifecycle("push", pushOf({ kind: "mfa_request", tag: "mfa-request" }));
    expect(sw.calls).toEqual(["notice-listed a mfa-request", "notice-listed b mfa-request"]);
    expect(sw.shown).toHaveLength(1);
  });

  it("送った後に答えられた依頼の通知は、出してすぐ閉じる", async () => {
    const sw = await load(online("first"), [{ id: "a", visible: true, reply: Promise.resolve("closed") }]);
    await sw.lifecycle("push", pushOf());
    expect(sw.shown).toHaveLength(1);
    expect(sw.tray.size).toBe(0);
  });

  it("同じ依頼の通知が 2 回届いても、端末には 1 つだけ並ぶ", async () => {
    const sw = await load(online("first"), [{ id: "a", visible: true, reply: Promise.resolve("listed") }]);
    await Promise.all([sw.lifecycle("push", pushOf()), sw.lifecycle("push", pushOf())]);
    await sw.lifecycle("push", pushOf({ tag: "apr_other" }));
    expect(sw.shown).toHaveLength(3);
    expect([...sw.tray.keys()].sort()).toEqual(["apr_other", "apr_y"]);
  });

  it("押すと、通知を出したページを前に出して依頼を開かせ、新しく開かない", async () => {
    const sw = await load(online("first"), [{ id: "seen", visible: true }, { id: "from" }]);
    await press(sw, { url: URL_Y, client: "from" });
    expect(sw.calls).toEqual(["close", "focus from", `notice-open from ${URL_Y}`]);
  });

  it("出したページが閉じていれば、見えているページ、無ければ最近前に出したページを使う。前の版が出した通知も同じ", async () => {
    const seen = await load(online("first"), [{ id: "recent" }, { id: "seen", visible: true }]);
    await press(seen, { url: URL_Y, client: "from" });
    expect(seen.calls).toEqual(["close", "focus seen", `notice-open seen ${URL_Y}`]);
    const hidden = await load(online("first"), [{ id: "frame", nested: true }, { id: "recent" }, { id: "older" }]);
    await press(hidden, URL_Y);
    expect(hidden.calls).toEqual(["close", "focus recent", `notice-open recent ${URL_Y}`]);
  });

  // 開いたページが、タブの印を知らせる
  const mark = (sw: Awaited<ReturnType<typeof load>>, id: string, tab: string) => sw.lifecycle("message", { data: { type: "notice-tab", tab }, source: sw.pageOf(id), ports: [] });
  const shownData = (sw: Awaited<ReturnType<typeof load>>) => (sw.shown.at(-1) as { data: object }).data;
  const LISTED = Promise.resolve("listed" as const);

  it("通知を出した後に読み込み直して ID が替わっても、見えている別のタブでなく、同じタブを前に出す（#3678）", async () => {
    const sw = await load(online("first"), [{ id: "other" }, { id: "from", visible: true, focused: true, reply: LISTED }]);
    await mark(sw, "other", "tab-other");
    await mark(sw, "from", "tab-from");
    await sw.lifecycle("push", pushOf());
    sw.reopen([{ id: "other", visible: true }, { id: "from-2" }]);
    await mark(sw, "from-2", "tab-from");
    sw.calls.length = 0;
    await press(sw, shownData(sw));
    expect(sw.calls).toEqual(["close", "focus from-2", `notice-open from-2 ${URL_Y}`]);
  });

  it("複製して印が同じタブがあっても、ID の同じページを先に選ぶ（#3678）", async () => {
    const sw = await load(online("first"), [{ id: "copy", visible: true }, { id: "from" }]);
    await mark(sw, "from", "tab");
    await mark(sw, "copy", "tab");
    await press(sw, { url: URL_Y, client: "from", tab: "tab" });
    expect(sw.calls).toEqual(["close", "focus from", `notice-open from ${URL_Y}`]);
  });

  it("返事が無くても、出す時点でフォーカスのあるページ、見えているページ、最近前に出したページの順に、出したページとして覚える（#3678）", async () => {
    const remembered = async (pages: readonly Page[]) => {
      const sw = await load(online("first"), pages);
      // 依頼でない通知は、ページの返事を待たない
      await sw.lifecycle("push", pushOf({ kind: "storage" }));
      return shownData(sw);
    };
    expect(await remembered([{ id: "recent" }, { id: "seen", visible: true }, { id: "focused", visible: true, focused: true }])).toMatchObject({ client: "focused" });
    expect(await remembered([{ id: "recent" }, { id: "seen", visible: true }])).toMatchObject({ client: "seen" });
    expect(await remembered([{ id: "recent" }, { id: "older" }])).toMatchObject({ client: "recent" });
  });

  it("端末に印を置けなくても、通知を出し、押されたら開く（#3678）", async () => {
    const sw = await load(online("first"), [{ id: "a", visible: true, reply: LISTED }]);
    globalThis.indexedDB = { open: () => { throw new DOMException("denied", "SecurityError"); } } as unknown as IDBFactory;
    await sw.lifecycle("push", pushOf());
    expect(shownData(sw)).toMatchObject({ client: "a" });
    sw.calls.length = 0;
    await press(sw, { url: URL_Y, client: "gone", tab: "tab" });
    expect(sw.calls).toEqual(["close", "focus a", `notice-open a ${URL_Y}`]);
  });

  it("前に出せないページは飛ばして次のページを試し、新しく開かない（#3678）", async () => {
    const sw = await load(online("first"), [{ id: "recent" }, { id: "seen", visible: true, gone: true }, { id: "from", gone: true }]);
    await press(sw, { url: URL_Y, client: "from" });
    expect(sw.calls).toEqual(["close", "focus recent", `notice-open recent ${URL_Y}`]);
  });

  it("前に出す間に閉じられたページしか無ければ、新しく開く", async () => {
    const sw = await load(online("first"), [{ id: "from", gone: true }]);
    await press(sw, { url: URL_Y, client: "from" });
    expect(sw.calls).toEqual(["close", `open ${URL_Y}`]);
  });

  describe("押した後の段階（#4121）", () => {
    const FROM = { url: URL_Y, client: "from", tab: "tab" };

    it("通知を出したページがあれば、端末の読み書きが終わらなくても前に出す", async () => {
      const sw = await load(online("first"), [{ id: "seen", visible: true }, { id: "from" }]);
      // 開く要求に、いつまでも答えない
      globalThis.indexedDB = { open: () => new EventTarget() } as unknown as IDBFactory;
      void press(sw, FROM);
      await pass();
      expect(sw.calls).toEqual(["close", "focus from", `notice-open from ${URL_Y}`]);
    });

    it("前に出した結果と窓の数を残し、開いているページと、次に開いたページへ知らせる。依頼の場所は入れない", async () => {
      const sw = await load(online("first"), [{ id: "other" }, { id: "from", gone: true }, { id: "seen", visible: true, stays: true }]);
      await press(sw, FROM);
      const presses = [{ at: expect.any(Number), windows: 3, focus: ["TypeError", "not_focused"], opened: null }];
      expect(sw.told.get("seen")).toEqual(presses);
      sw.reopen([{ id: "next" }]);
      await mark(sw, "next", "tab-next");
      expect(sw.told.get("next")).toEqual(presses);
    });

    it("前に出す操作が終わらなくても、そこまでの段階が残る", async () => {
      const sw = await load(online("first"), [{ id: "from" }]);
      sw.pageOf("from")!.focus = () => new Promise(() => {});
      void press(sw, FROM);
      await vi.waitFor(async () => {
        await mark(sw, "from", "tab");
        expect(sw.told.get("from")).toMatchObject([{ windows: 1, focus: ["waiting"], opened: null }]);
      });
    });

    it("新しい 3 回だけを残す", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const sw = await load(online("first"), [{ id: "from" }]);
      for (const at of [1_000, 2_000, 3_000, 4_000]) {
        vi.setSystemTime(at);
        await press(sw, FROM);
      }
      expect(sw.told.get("from")).toMatchObject([{ at: 2_000 }, { at: 3_000 }, { at: 4_000 }]);
    });

    it("どこにも開けなければ失敗の種類を残し、次に見えたページで 1 回だけ開かせる", async () => {
      const sw = await load(online("first"), [{ id: "from", gone: true }]);
      sw.opening.fails = new DOMException("目印の文", "InvalidAccessError");
      await press(sw, FROM);
      expect(sw.told.get("from")).toMatchObject([{ windows: 1, focus: ["TypeError"], opened: "InvalidAccessError" }]);
      sw.calls.length = 0;
      sw.reopen([{ id: "hidden" }, { id: "next", visible: true }]);
      await mark(sw, "hidden", "tab-hidden");
      expect(sw.calls).toEqual([]);
      await mark(sw, "next", "tab-next");
      await mark(sw, "next", "tab-next");
      expect(sw.calls).toEqual([`notice-open next ${URL_Y}`]);
    });

    it("開けなかった後に別の通知を開けたら、前の依頼は開かせない", async () => {
      const sw = await load(online("first"), []);
      sw.opening.fails = new DOMException("", "InvalidAccessError");
      await press(sw, FROM);
      sw.opening.fails = null;
      await press(sw, { url: `${ORIGIN}/approvals` });
      sw.calls.length = 0;
      sw.reopen([{ id: "next", visible: true }]);
      await mark(sw, "next", "tab-next");
      expect(sw.calls).toEqual([]);
    });
  });
});
