// @vitest-environment jsdom
import type { MachineStatus } from "@nd-factory/contracts/machine-status";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeatureFlagsContext } from "../src/app/feature-flags.ts";
import type { ScreenDevice } from "../src/app/device-view.ts";
import { StatusPage, StatusPanel } from "../src/screens/frame/status-panel.tsx";
import { NO_FEED, type SessionFeed, SessionFeedContext } from "../src/screens/local/session-feed.ts";
import type { StatusClient } from "../src/screens/status/status-link.ts";
import { type StatusSource, StatusSourceContext, useForgetRemovedStatuses } from "../src/screens/status/status-source.ts";
import { all, one, textOf } from "./support/app-dom.ts";
import { render, unmountAll } from "./support/render.tsx";
import { session, statusRelay, statusValue } from "./support/status-relay.ts";

// 「ステータス」パネルの中身（docs/nd-factory/detail/machine-status.md の「カードの中身」）。中継と API を偽にし、値は作り物を使う。
// 頼む間隔の細かい場合分けは status-watch.test.ts、注意と古さの境は status-judgement.test.ts が見る

vi.mock("../src/screens/local/relay-socket.ts", () => import("./support/status-relay.ts"));

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const START = Date.parse("2026-01-02T10:00:00.000Z");
const GB = 1024 ** 3;
const ON = new Map([["status_panel", true]]);
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

type MachineOver = { state?: string; paused?: boolean; kind?: string };
const machine = (n: number, { state = "online", paused = false, kind = "docker_engine_linux" }: MachineOver = {}) => ({ machine_id: `pc-${n}`, name: `acme-${n}`, state, paused, stop: { reported: null, wanted: null }, storage: { kind } });
const containerOf = (n: number, sessionId = session().session_id) => ({ machine_id: `pc-${n}`, session_id: sessionId, name: `仕事 ${n}`, repository: "acme/web" });

/** 端末のデータ。値は「種類/対象」ごとに持つ */
function fakeDevice() {
  const kept = new Map<string, unknown>();
  const device = {
    remember: async (kind: string, value: unknown, id: string) => void kept.set(`${kind}/${id}`, value),
    readSnapshot: async (kind: string, id: string) => (kept.has(`${kind}/${id}`) ? { kind: "value", value: kept.get(`${kind}/${id}`) } : { kind: "none" }),
    forgetOthers: async (kind: string, ids: readonly string[]) => [...kept.keys()].filter((key) => key.startsWith(`${kind}/`) && !ids.includes(key.slice(kind.length + 1))).forEach((key) => kept.delete(key)),
  } as unknown as ScreenDevice;
  return { device, kept, put: (id: string, value: MachineStatus) => void kept.set(`machine-status/${id}`, value) };
}

let hasFocus = true;
let visibility = "visible";
const focus = (value: boolean) => act(() => ((hasFocus = value), void window.dispatchEvent(new Event(value ? "focus" : "blur"))));
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

type Shown = { machines?: readonly unknown[]; kind?: SessionFeed["kind"]; flags?: ReadonlyMap<string, boolean>; shown?: boolean; active?: boolean; online?: boolean; page?: boolean };

/** パネルを開き、最初の答えまで待つ。refuse は、中継を開く操作を断る理由のコード */
async function open(first: Shown = {}, { refuse = null as string | null, store = fakeDevice() } = {}) {
  const calls: string[] = [];
  const at = { refuse };
  const client = {
    call: async (name: string, [item]: [{ machine_id: string }]) => {
      calls.push(`${name} ${item.machine_id}`);
      const result = at.refuse === null ? { ok: true, item: { editor_id: "edt_1", relay_url: "wss://relay.example.com/x", ticket: item.machine_id } } : { ok: false, status: 409, reason: at.refuse };
      return { kind: "response", status: 200, result: { ok: true, results: [result] }, date: null, retryAfter: null };
    },
  } as unknown as StatusClient;
  let now = first;
  const sources = new Map<boolean, StatusSource>([true, false].map((online) => [online, { client, device: store.device, online }]));
  function Forget({ feed }: { feed: SessionFeed }) {
    useForgetRemovedStatuses(store.device, feed);
    return null;
  }
  const node = ({ machines = [machine(1)], kind = "ready", flags = ON, shown = true, active = true, online = true, page = false }: Shown) => {
    const feed = { ...NO_FEED, kind, isFresh: true, machines, containers: [containerOf(1), containerOf(2)] } as unknown as SessionFeed;
    return (
      <FeatureFlagsContext value={flags}>
        <SessionFeedContext value={feed}>
          <StatusSourceContext value={sources.get(online)!}>
            <Forget feed={feed} />
            {page ? <StatusPage /> : <StatusPanel shown={shown} active={active} />}
          </StatusSourceContext>
        </SessionFeedContext>
      </FeatureFlagsContext>
    );
  };
  const { rerender } = render(node(first), { now: () => Date.now() });
  await pass(0);
  return {
    calls,
    at,
    store,
    async show(next: Shown) {
      rerender(node((now = { ...now, ...next })));
      await pass(0);
    },
  };
}

const card = (n = 1) => one(`[data-machine="pc-${n}"]`);
const tile = (part: string, n = 1) => textOf(one(`[data-tile="${part}"]`, card(n)));
const marked = (n = 1) => all('[data-part="status-mark"]', card(n)).map((mark) => `${mark.closest<HTMLElement>("[data-tile]")!.dataset["tile"]} ${textOf(mark)}`);
const roleRows = () => all("[data-role]", card()).map((row) => [...row.children].map(textOf).join(" "));
const answer = (value: Partial<MachineStatus> | null) => void (statusRelay.answer = () => (value === null ? null : statusValue(value)));
const askedAt = () => statusRelay.asked.map(({ at }) => (at - START) / SECOND);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: START });
  hasFocus = true;
  visibility = "visible";
  vi.spyOn(document, "hasFocus").mockImplementation(() => hasFocus);
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility as DocumentVisibilityState);
  statusRelay.asked = [];
  answer({});
});
afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("カードの並びと中身", () => {
  it("所有PC を 1 台 1 枚のカードで並べ、PC 全体と AI の数はいつも、コンテナごとは閉じたアコーディオンで出す", async () => {
    await open({ machines: [machine(1), machine(2)] });
    expect(all("article h2").map(textOf)).toEqual(["acme-1", "acme-2"]);
    for (const n of [1, 2]) {
      expect(all("h3", card(n)).map(textOf)).toEqual(["PC 全体", "AI とプロセス", "セッションのコンテナごと"]);
      const details = one("details", card(n)) as HTMLDetailsElement;
      expect(details.open).toBe(false);
      expect(textOf(one("summary", details))).toBe(`仕事 ${n}60 GB`);
      expect(all("details [data-tile], details [data-role]", card(n))).toEqual([]);
    }
  });

  it("開いたアコーディオンは、値が替わっても開いたままになる", async () => {
    await open();
    (one("details") as HTMLDetailsElement).open = true;
    answer({ cpu: { used_percent: 7, cores: 9 } });
    await pass(10 * SECOND);
    expect(tile("cpu")).toContain("7%");
    expect((one("details") as HTMLDetailsElement).open).toBe(true);
  });

  it("PC 全体に、出すと決めた数値がすべて出る", async () => {
    answer({ sessions: [session(), session({ session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000f002", running: false, roles: undefined })] });
    await open();
    expect(all("[data-tile]").map(textOf)).toEqual([
      "CPU 42%9 コア",
      "空きメモリ 16 GB全体 36 GB",
      "Swap 1 GB全体 2 GB",
      "ストレージの空き 264 GB全体 460 GB・平常",
      "セッションのコンテナ 1 個ほかに停止中 1 個",
      "それ以外のコンテナ 10 個うち nd-factory の補助 5 個",
    ]);
  });

  it("コンテナごとに、出すと決めた大きさと測った時刻がすべて出る", async () => {
    await open();
    expect(all("[data-size]").map(textOf)).toEqual(["リポジトリと作業データ（/work）38 GB", "うち worktree 7 個6 GB", "うち .ndf/3 GB", "SQLite（.ndf/ の中）2 GB", "Docker のデータ21 GB", "書き込みの層1 GB"]);
    expect(all('[data-part="status-measured"]').map(textOf)).toEqual([expect.stringContaining("10:00 に測りました"), expect.stringContaining("10:00 に測りました")]);
  });

  it("止まっているセッションは全体の大きさを出し、中の内訳は、前に測った値があるときだけ時刻と一緒に出す", async () => {
    const stopped = session({ running: false, roles: undefined });
    answer({ sessions: [{ ...stopped, workspace_sizes: undefined }] });
    await open();
    const sizes = () => all("[data-size]").map((row) => row.dataset["size"]);
    expect(textOf(one("summary"))).toBe("仕事 1 （停止中）60 GB");
    expect(sizes()).toEqual(["work", "docker", "layer"]);
    answer({ sessions: [{ ...stopped, workspace_sizes: { ...stopped.workspace_sizes!, measured_at: ago(30 * MINUTE) } }] });
    await pass(10 * SECOND);
    expect(sizes()).toEqual(["work", "worktree", "ndf", "sqlite", "docker", "layer"]);
    expect(textOf(all('[data-part="status-measured"]')[1])).toContain("09:30 に測りました");
  });

  it("640 px 未満のページにも、パネルと同じカードが出る", async () => {
    const { show } = await open();
    const panel = one(".nd-machine-status").innerHTML;
    await show({ page: true });
    const ids = (html: string) => html.replaceAll(/ (id|aria-labelledby)="[^"]*"/g, "");
    expect(ids(one('[data-page="status"] .nd-machine-status').innerHTML)).toBe(ids(panel));
  });

  it("一覧に無い所有PC（ほかの人の PC）は、頼まず、端末に値があっても出さない", async () => {
    const store = fakeDevice();
    store.put("pc-9", statusValue());
    const { calls } = await open({}, { store });
    expect(all("[data-machine]").map((found) => found.dataset["machine"])).toEqual(["pc-1"]);
    expect(calls).toEqual(["machine_status.open pc-1"]);
  });
});

describe("AI とプロセスの数", () => {
  const roles = session().roles!;
  const second = (over: object) => session({ session_id: "ses_01935b4e-7c2a-7d10-8f3e-00000000f002", ...over });
  const missing = () => all('[data-part="roles-missing"]').map(textOf);

  it("役ごとに AI とプロセスを分けて、セッションの分を足して出す。役に当たらない AI があるときだけ「そのほか」が出る", async () => {
    answer({ sessions: [session(), second({})] });
    await open();
    expect(roleRows()).toEqual(["オーガナイザー 2 2", "バトラー 2 2", "レフェリー 4 6", "ワーカー 10 14"]);
    expect(missing()).toEqual([]);
    answer({ sessions: [session({ roles: { ...roles, other: { ai: 1, processes: 2 } } })] });
    await pass(10 * SECOND);
    expect(roleRows().at(-1)).toBe("そのほか 1 2");
  });

  it("一部のセッションを数えられなければ、数えられた分の合計に添えて知らせる", async () => {
    answer({ sessions: [session(), second({ roles: null })] });
    await open();
    expect(roleRows()[3]).toBe("ワーカー 5 7");
    expect(missing()).toEqual(["一部のセッションを数えられませんでした"]);
  });

  it("すべて数えられなければ「測れませんでした」になり、動いているセッションが無ければ 0 になる", async () => {
    answer({ sessions: [session({ roles: null })] });
    await open();
    expect(textOf(one('[data-part="status-roles"]'))).toBe("AI とプロセス測れませんでした");
    answer({ sessions: [] });
    await pass(10 * SECOND);
    expect(roleRows()[0]).toBe("オーガナイザー 0 0");
  });
});

describe("測れない値と注意", () => {
  it("測れなかった欄だけが「測れませんでした」になり、0 と見分けられる", async () => {
    answer({ cpu: { used_percent: 0, cores: 4 }, swap: null, sessions: [session({ workspace_sizes: { ...session().workspace_sizes!, ndf_bytes: null, sqlite_bytes: 0 } })] });
    await open();
    expect([tile("cpu"), tile("swap")]).toEqual(["CPU 0%4 コア", "Swap 測れませんでした"]);
    expect([textOf(one('[data-size="ndf"]')), textOf(one('[data-size="sqlite"]'))]).toEqual(["うち .ndf/測れませんでした", "SQLite（.ndf/ の中）0 バイト"]);
    expect(tile("memory")).toContain("16 GB");
  });

  it("すべて測れなくても、カードは出る", async () => {
    answer({ cpu: null, memory: null, swap: null, storage: null, other_containers: null, sessions: null });
    await open();
    expect(all("[data-unread]")).toHaveLength(8);
  });

  // 現状固定
  it("Swap の無い PC と、Docker の測れない値、停止中のコンテナの無い PC の文", async () => {
    const none = { used_bytes: 0, total_bytes: 0 };
    answer({ swap: none, docker: { memory: null, swap: null } });
    await open();
    expect([tile("swap"), tile("docker"), tile("sessions")]).toEqual(["Swap なし", "Docker の空きメモリ 測れませんでしたSwap 測れませんでした", "セッションのコンテナ 1 個停止中はなし"]);
    answer({ docker: { memory: { available_bytes: 14 * GB, total_bytes: 23 * GB }, swap: none } });
    await pass(10 * SECOND);
    expect(tile("docker")).toBe("Docker の空きメモリ 14 GB全体 23 GB・Swap なし");
  });

  it("CPU は 85% 以上が 1 分続いたときに印が出て、下がると消える", async () => {
    answer({ cpu: { used_percent: 93, cores: 9 } });
    await open();
    await pass(50 * SECOND);
    expect(marked()).toEqual([]);
    await pass(10 * SECOND);
    expect(marked()).toEqual(["cpu ⚠ 注意"]);
    expect(one('[data-tile="cpu"]').dataset["warned"]).toBe("");
    expect(tile("cpu")).toBe("CPU ⚠ 注意93%9 コア・1 分以上続いています");
    answer({});
    await pass(10 * SECOND);
    expect(marked()).toEqual([]);
  });

  it("空きメモリと Swap は、注意の条件に当たるときだけ印が出る", async () => {
    answer({ swap: { used_bytes: 9 * GB, total_bytes: 10 * GB } });
    await open();
    expect(marked()).toEqual([]);
    answer({ memory: { available_bytes: GB, total_bytes: 36 * GB }, swap: { used_bytes: 9 * GB, total_bytes: 10 * GB } });
    await pass(10 * SECOND);
    expect(marked()).toEqual(["memory ⚠ 注意", "swap ⚠ 注意"]);
  });

  it.each([
    ["attention", "注意"],
    ["throttle", "抑制"],
    ["stop", "停止"],
  ] as const)("ストレージの段階が %s なら、段階の名前の印が出る", async (stage, name) => {
    answer({ storage: { ...statusValue().storage!, stage } });
    await open();
    expect(marked()).toEqual([`storage ⚠ ${name}`]);
  });

  it("Docker が仮想マシンの中で動く PC だけに Docker の空きメモリと Swap が出て、当たるときだけ印が出る", async () => {
    await open({ machines: [machine(1, { kind: "docker_desktop_mac" })] });
    expect(all('[data-tile="docker"]')).toEqual([]);
    answer({ docker: { memory: { available_bytes: 14 * GB, total_bytes: 23 * GB }, swap: { used_bytes: 2 * GB, total_bytes: 4 * GB } } });
    await pass(10 * SECOND);
    expect(tile("docker")).toBe("Docker の空きメモリ 14 GB全体 23 GB・Swap 2 GB / 4 GB");
    expect(marked()).toEqual([]);
    answer({ docker: { memory: { available_bytes: GB, total_bytes: 23 * GB }, swap: { used_bytes: 4 * GB, total_bytes: 4 * GB } } });
    await pass(10 * SECOND);
    expect(marked()).toEqual(["docker ⚠ 注意", "docker ⚠ 注意"]);
  });
});

describe("取得の状態", () => {
  const state = (n = 1) => all("[data-state]", card(n)).map((found) => [found.dataset["state"], textOf(found)]);

  it("答えを待つ間は「取得しています…」、オフラインで受け取っていなければ「まだ受け取っていません」と出る", async () => {
    answer(null);
    const { calls } = await open({ machines: [machine(1), machine(2, { state: "offline" }), machine(3, { paused: true })] });
    expect(state(1)).toEqual([["loading", "取得しています…"]]);
    for (const n of [2, 3]) expect(state(n)).toEqual([["first", expect.stringContaining("まだ受け取っていません")]]);
    expect(calls).toEqual(["machine_status.open pc-1"]);
  });

  it("オフラインの PC がつながると、取得して値を出す", async () => {
    const { show } = await open({ machines: [machine(1, { state: "offline" })] });
    expect(statusRelay.asked).toEqual([]);
    await show({ machines: [machine(1)] });
    expect(tile("cpu")).toContain("42%");
  });

  it("オフラインの PC は、端末に残した値を、古い値の印と最後に測った時刻と一緒に出す", async () => {
    const store = fakeDevice();
    store.put("pc-1", statusValue({ measured_at: "2026-01-01T21:14:00.000Z" }));
    await open({ machines: [machine(1, { state: "offline" })] }, { store });
    expect(textOf(one('[data-part="status-old"]'))).toMatch(/古い値です.*PC はオフラインです.*01\/01 21:14/);
    expect(tile("cpu")).toContain("42%");
  });

  it("受け取った値を端末に残し、フロントがつながらない間も古い値として出す", async () => {
    const { store, show } = await open();
    expect((store.kept.get("machine-status/pc-1") as MachineStatus).cpu?.used_percent).toBe(42);
    expect(all('[data-part="status-old"]')).toEqual([]);
    await show({ online: false });
    expect(textOf(one('[data-part="status-old"]'))).toContain("古い値です");
  });

  it("つながっていても、決めた時間より前に測った値には、古い値の印と時刻が付く", async () => {
    answer({ storage: { ...statusValue().storage!, measured_at: ago(16 * MINUTE) }, sessions: [session({ container_sizes: { ...session().container_sizes!, measured_at: ago(91 * MINUTE) } })] });
    await open();
    expect(all('[data-part="status-old-part"]').map(textOf)).toEqual([expect.stringMatching(/古い値です.*09:44/), expect.stringMatching(/古い値です.*08:29/)]);
    answer(null);
    await pass(80 * SECOND);
    expect(textOf(one('[data-part="status-old"]'))).toMatch(/古い値です.*10:00/);
  });

  it("前の版の nd ランタイムには、値の代わりに、更新すると出ることと更新する場所を出す", async () => {
    const store = fakeDevice();
    store.put("pc-1", statusValue());
    await open({}, { refuse: "runtime_outdated", store });
    expect(state()).toEqual([["outdated", expect.stringContaining("更新すると出ます")]]);
    expect(one("a", card()).getAttribute("href")).toContain("machine=pc-1");
    expect(all("[data-tile]")).toEqual([]);
  });

  it("中継を開けなければ「まだ受け取っていません」と出て、開けるようになると値が出る", async () => {
    const { at } = await open({}, { refuse: "editors_unavailable" });
    expect(state()).toEqual([["first", expect.stringContaining("まだ受け取っていません")]]);
    at.refuse = null;
    await pass(MINUTE);
    expect(tile("cpu")).toContain("42%");
  });

  it("所有PC が 1 台も無ければ、カードの代わりに登録する場所が出る。一覧を読めないときは、無いと言わない", async () => {
    const { show } = await open({ machines: [] });
    expect(all("article")).toEqual([]);
    expect(one('[data-state="none"] a').getAttribute("href")).toMatch(/machines/);
    await show({ kind: "error" });
    expect(all('[data-state="none"]')).toEqual([]);
    void one('[data-state="unread"]');
  });

  it("登録を解除した所有PC は、カードも端末に残した値も消え、頼みも止まる", async () => {
    const { store, show } = await open({ machines: [machine(1), machine(2)] });
    expect([...store.kept.keys()]).toEqual(["machine-status/pc-1", "machine-status/pc-2"]);
    await show({ machines: [machine(2)] });
    expect(all("article h2").map(textOf)).toEqual(["acme-2"]);
    expect([...store.kept.keys()]).toEqual(["machine-status/pc-2"]);
    statusRelay.asked = [];
    await pass(20 * SECOND);
    expect(new Set(statusRelay.asked.map(({ ticket }) => ticket))).toEqual(new Set(["pc-2"]));
  });
});

describe("頼む間隔", () => {
  it("アクティブになるとすぐ、その後は 10 秒ごとに頼み、フォーカスを失うと 30 分ごとになる", async () => {
    await open();
    await pass(20 * SECOND);
    expect(askedAt()).toEqual([0, 10, 20]);
    expect(textOf(one('[data-part="status-pace"]'))).toBe("10:00:20 の値・10 秒ごとに更新");
    focus(false);
    await pass(29 * MINUTE);
    expect(askedAt()).toEqual([0, 10, 20]);
    expect(textOf(one('[data-part="status-pace"]'))).toContain("30 分ごとに更新");
    await pass(MINUTE);
    expect(askedAt()).toEqual([0, 10, 20, 20 + 30 * 60]);
    focus(true);
    await pass(0);
    expect(askedAt()).toHaveLength(5);
  });

  it("ほかのパネルにフォーカスがあると 30 分ごとになり、タブの後ろとブラウザーの後ろでは頼まない", async () => {
    const { show } = await open({ active: false });
    await pass(MINUTE);
    expect(askedAt()).toEqual([0]);
    await show({ shown: false });
    await pass(40 * MINUTE);
    expect(askedAt()).toEqual([0]);
    await show({ shown: true, active: true });
    expect(askedAt()).toHaveLength(2);
    visibility = "hidden";
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
    await pass(40 * MINUTE);
    expect(askedAt()).toHaveLength(2);
  });

  it.each([
    ["Off", new Map([["status_panel", false]])],
    ["まだ読めていない", new Map()],
  ])("トグルが %s の間は、カードを出さず、測定も頼まない", async (_name, flags) => {
    const { calls } = await open({ flags });
    await pass(MINUTE);
    expect([all("article"), calls, statusRelay.asked]).toEqual([[], [], []]);
  });
});
