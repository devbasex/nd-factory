// @vitest-environment jsdom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ListRow, RouteClient } from "../src/app/operations.ts";
import { EditorPanel } from "../src/screens/local/editor-panel.tsx";
import { blockOfRefusal, EDITOR_DROP_WAIT_MS, editorBlockOf, editorPathLabel, openPlanOf, placeNoteOf } from "../src/screens/local/editor-state.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// セッションのエディターのパネル（docs/nd-factory/detail/web-panels.md の「エディターのパネル」）。開けないときの理由と次の操作・
// 作業中の知らせ・接続チケットの渡し方を、開く操作と中継の WebSocket を差し替えて確かめる。ファイルを開いて書く流れは e2e（editor-panel.spec.ts）が見る。
// 文言は i18n/messages/ja/local/editor.json の local.editor にある

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

const RELAY_URL = "wss://relay.example.com/acme-test-ws";
const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";
const GB = 1024 ** 3;
const machine = (over: Record<string, unknown> = {}) => ({ machine_id: "mch_1", name: "acme-pc", state: "online", paused: false, free_memory_bytes: 8 * GB, places: [], ...over }) as unknown as MachineRow;
const container = (over: Record<string, unknown> = {}) => ({ machine_id: "mch_1", session_id: "ses_1", project_id: "prj_a", repository: "acme/web", state: "running", ...over }) as unknown as ContainerRow;

const reply = (result: unknown) => ({ kind: "response", status: 200, result: { ok: true, results: [result] }, date: null, retryAfter: null });
const opened = (n = 1) => reply({ ok: true, item: { editor_id: `edt_${n}`, session_id: "ses_1", relay_url: RELAY_URL, ticket: TICKET, ticket_expires_at: "2026-01-03T00:01:00.000Z" } });
const refusedWith = (reason: string) => reply({ ok: false, status: 409, reason });

function clientWith(...replies: unknown[]) {
  const call = vi.fn(async (name: string) => (name === "session_editors.open" ? (replies.shift() ?? opened(9)) : reply({ ok: true, item: {} })));
  return { client: { call } as unknown as RouteClient<"R17">, call };
}

const flush = () => act(async () => {});

function show(over: { machine?: MachineRow | null; container?: ContainerRow; working?: boolean; client?: RouteClient<"R17"> } = {}) {
  const client = over.client ?? clientWith(opened()).client;
  const props = { client, machine: over.machine === undefined ? machine() : over.machine, container: over.container ?? container(), working: over.working ?? false, resume: <button data-control="resume">再開</button>, onFind: null };
  const view = render(<EditorPanel {...props} />);
  return { ...view, rerender: (next: Partial<typeof props>) => view.rerender(<EditorPanel {...props} {...next} />) };
}

const blockOf = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-editor-block]");
const docOf = (host: HTMLElement) => host.querySelector<HTMLElement>(".nd-editor-doc");

/** 中継の WebSocket の偽。開いた URL と Sec-WebSocket-Protocol を残し、つながった・切れたを真似る */
class FakeSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static opened: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  readonly sent: string[] = [];
  readonly url: string;
  readonly protocols: string[];
  constructor(url: string, protocols: string[]) {
    super();
    this.url = url;
    this.protocols = protocols;
    FakeSocket.opened.push(this);
  }
  send(text: string) {
    this.sent.push(text);
  }
  close() {
    this.drop();
  }
  /** 中継へつながった */
  link() {
    this.readyState = FakeSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }
  /** 中継が切れた */
  drop() {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }
}
const sockets = () => FakeSocket.opened;
const lastSocket = () => FakeSocket.opened.at(-1)!;

beforeEach(() => {
  FakeSocket.opened = [];
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  unmountAll();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("開けない理由の決め方", () => {
  it("セッションが動いていない・マシンとつながっていないか一時停止中・空きのメモリが 1.5 GB を切る、の順に見る", () => {
    expect(editorBlockOf(container({ state: "stopped" }), machine({ state: "offline" }), false)).toBe("stopped");
    expect(editorBlockOf(container(), machine({ state: "offline" }), false)).toBe("disconnected");
    expect(editorBlockOf(container(), machine({ paused: true }), false)).toBe("disconnected");
    expect(editorBlockOf(container(), null, false)).toBe("disconnected");
    expect(editorBlockOf(container(), machine({ free_memory_bytes: 1.4 * GB }), false)).toBe("memory");
    expect(editorBlockOf(container(), machine({ free_memory_bytes: 1.4 * GB }), true)).toBeNull();
    expect(editorBlockOf(container(), machine({ free_memory_bytes: null }), false)).toBeNull();
  });

  it("開く操作が断った理由を、パネルに出す理由にする", () => {
    expect(["state_mismatch", "containers_unavailable", "runtime_outdated", "editors_unavailable", "team_not_enabled"].map(blockOfRefusal)).toEqual(["stopped", "disconnected", "outdated", "unavailable", "failed"]);
    expect(blockOfRefusal(undefined)).toBe("failed");
  });

  it("実行の作業場所を求めてメインの作業場所を開いたときだけ、差分の版と違いうることを出す", () => {
    expect(placeNoteOf(682, "main")).toBe("local.editor.mainPlace");
    expect(placeNoteOf(682, "worktree")).toBeNull();
    expect(placeNoteOf(null, "main")).toBeNull();
    expect(placeNoteOf(null, null)).toBe("local.editor.openFailed");
  });
});

describe("ファイルの名前から開くファイルの場所", () => {
  const plan = (target: { repo?: string; issue: number | null }) => {
    const { issue, candidates } = openPlanOf({ path: "src/a.ts", ...target }, "acme/web", ["acme/web", "acme/api"]);
    return { issue, paths: candidates.map(({ path }) => path) };
  };

  it("主リポジトリか、リポジトリの分からないファイルは、実行の作業場所、メインの作業場所の順に探す", () => {
    for (const repo of [{}, { repo: "acme/web" }, { repo: "Acme/Web" }]) {
      expect(plan({ ...repo, issue: 12 })).toEqual({ issue: 12, paths: [".worktrees/run/12/src/a.ts", "src/a.ts"] });
      expect(plan({ ...repo, issue: null })).toEqual({ issue: null, paths: ["src/a.ts"] });
    }
  });

  it("サブリポジトリのファイルは、その clone の中だけを探し、主リポジトリの同じ名前のファイルを代わりに開かない", () => {
    expect(plan({ repo: "acme/api", issue: 12 })).toEqual({ issue: 12, paths: ["/acme/api/.worktrees/run/12/src/a.ts", "/acme/api/src/a.ts"] });
    expect(plan({ repo: "acme/api", issue: null })).toEqual({ issue: null, paths: ["/acme/api/src/a.ts"] });
  });

  it("プロジェクトに無いリポジトリの Issue の番号を、主リポジトリの作業場所に当てない", () => {
    expect(plan({ repo: "acme/unknown", issue: 12 })).toEqual({ issue: null, paths: ["src/a.ts"] });
  });

  it("サブリポジトリのファイルと、リポジトリが 2 つ以上あるときの主リポジトリのファイルに、リポジトリの名前を付ける", () => {
    expect([editorPathLabel("src/a.ts"), editorPathLabel("src/a.ts", "acme/web"), editorPathLabel("/acme/api/src/a.ts"), editorPathLabel("/acme/api")]).toEqual(["src/a.ts", "acme/web: src/a.ts", "acme/api: src/a.ts", "acme/api"]);
  });
});

describe("開けないときの理由と次の操作", () => {
  it("セッションが停止中なら、開かずに理由と「再開」を出す", async () => {
    const { client, call } = clientWith();
    const { host } = show({ client, container: container({ state: "stopped" }) });
    await flush();
    expect(blockOf(host)?.dataset["editorBlock"]).toBe("stopped");
    expect(blockOf(host)?.textContent).toContain("停止中");
    expect(blockOf(host)?.querySelector("[data-control='resume']")).not.toBeNull();
    expect(call).not.toHaveBeenCalled();
  });

  it("再開してセッションが動き出したら、そのまま開く", async () => {
    const { client, call } = clientWith(opened());
    const view = show({ client, container: container({ state: "stopped" }) });
    await flush();
    view.rerender({ container: container() });
    await flush();
    expect(call).toHaveBeenCalledWith("session_editors.open", [{ machine_id: "mch_1", session_id: "ses_1" }]);
    expect(blockOf(view.host)).toBeNull();
    expect(sockets()).toHaveLength(1);
    expect(docOf(view.host)?.hidden).toBe(false);
  });

  it("マシンとつながっていなければ、理由とマシンの設定へのリンクを出す", async () => {
    const { client, call } = clientWith();
    const { host } = show({ client, machine: machine({ state: "offline" }) });
    await flush();
    expect(blockOf(host)?.textContent).toContain("PC と接続していません");
    expect(blockOf(host)?.querySelector("a")?.getAttribute("href")).toContain("mch_1");
    expect(call).not.toHaveBeenCalled();
  });

  it("nd ランタイムがエディターを受けない版なら、理由と更新の手順へのリンクを出す", async () => {
    const { client } = clientWith(refusedWith("runtime_outdated"));
    const { host } = show({ client });
    await flush();
    expect(blockOf(host)?.dataset["editorBlock"]).toBe("outdated");
    expect(blockOf(host)?.querySelector("a")?.textContent).toBe("更新の手順");
    expect(sockets()).toEqual([]);
  });

  it("空きのメモリが足りなければ、開く前に知らせ、「それでも開く」で開く", async () => {
    const { client, call } = clientWith(opened());
    const { host } = show({ client, machine: machine({ free_memory_bytes: GB }) });
    await flush();
    expect(blockOf(host)?.textContent).toContain("1.5 GB");
    expect(call).not.toHaveBeenCalled();
    click(buttonNamed(host, "それでも開く"));
    await flush();
    expect(call).toHaveBeenCalledTimes(1);
    expect(sockets()).toHaveLength(1);
  });

  it("開いた後に中継が切れたら、新しいチケットでつなぎ直し、30 秒戻らなければ理由と「接続し直す」を出す。開いていた本文は残す", async () => {
    vi.useFakeTimers();
    const { client, call } = clientWith(opened(1), opened(2), opened(3));
    const { host } = show({ client });
    await flush();
    await act(async () => lastSocket().link());
    await act(async () => lastSocket().drop());
    // 鍵を作り終えてから、切れたことを受けて開き直す
    await vi.waitFor(() => expect(sockets()).toHaveLength(2), { interval: 1 });
    expect(call.mock.calls.filter(([name]) => name === "session_editors.open")).toHaveLength(2);
    expect(blockOf(host)).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(EDITOR_DROP_WAIT_MS);
    });
    expect(blockOf(host)?.dataset["editorBlock"]).toBe("dropped");
    expect(docOf(host)?.hidden).toBe(false);
    click(buttonNamed(host, "接続し直す"));
    await flush();
    expect(call.mock.calls.filter(([name]) => name === "session_editors.open")).toHaveLength(3);
    expect(blockOf(host)).toBeNull();
  });

  it("セッションの一覧を読み直して、同じセッションの行が別のオブジェクトになっても、接続を切らず開き直さない", async () => {
    const { client, call } = clientWith(opened());
    const view = show({ client });
    await flush();
    await act(async () => lastSocket().link());
    view.rerender({ container: container({ updated_at: "2026-01-03T00:00:05.000Z" }) });
    await flush();
    expect(sockets()).toHaveLength(1);
    expect(lastSocket().readyState).toBe(FakeSocket.OPEN);
    expect(call.mock.calls.map(([name]) => name)).toEqual(["session_editors.open"]);
  });

  it("つなぎ直した後に戻れば、理由を出さない", async () => {
    vi.useFakeTimers();
    const { client } = clientWith(opened(1), opened(2));
    const { host } = show({ client });
    await flush();
    await act(async () => lastSocket().drop());
    await vi.waitFor(() => expect(sockets()).toHaveLength(2), { interval: 1 });
    await act(async () => lastSocket().link());
    await vi.waitFor(() => expect(lastSocket().sent).toHaveLength(1), { interval: 1 });
    await act(async () => {
      vi.advanceTimersByTime(EDITOR_DROP_WAIT_MS);
    });
    expect(blockOf(host)).toBeNull();
  });
});

describe("作業中の知らせ", () => {
  it("会話が作業中の間だけ、読むだけであることをパネルの上に出す", async () => {
    const view = show({ working: true });
    await flush();
    expect(view.host.querySelector("[data-part='editor-readonly']")?.textContent).toBe("Claude が作業中です。終わると編集できます");
    view.rerender({ working: false });
    expect(view.host.querySelector("[data-part='editor-readonly']")).toBeNull();
  });
});

describe("接続チケットの渡し方", () => {
  it("枠を開かず、開く操作が返した中継の URL へフロントから直につなぎ、チケットは Sec-WebSocket-Protocol にだけ載せる", async () => {
    const { host } = show();
    await flush();
    expect(host.querySelector("iframe")).toBeNull();
    expect(sockets().map((socket) => ({ url: socket.url, protocols: socket.protocols }))).toEqual([{ url: RELAY_URL, protocols: ["nd-editor.v1", `nd-ticket.${TICKET}`] }]);
    expect(lastSocket().url).not.toContain(TICKET);
    // つながると、鍵を交わす最初の通（公開鍵）だけを送る。開くファイルが無い間は「つないでいます」から「ファイルの名前を押すと開く」に替わる
    expect(host.querySelector("[data-part='editor-empty']")?.textContent).toBe("エディターに接続しています");
    await act(async () => lastSocket().link());
    await vi.waitFor(() => expect(lastSocket().sent).toHaveLength(1));
    await flush();
    expect(host.querySelector("[data-part='editor-empty']")?.textContent).toBe("会話や資料のファイルの名前を押すと、ここでその行を開きます");
  });

  it("パネルを閉じたら、中継の接続を切り、エディターを閉じる", async () => {
    const { client, call } = clientWith(opened());
    show({ client });
    await flush();
    unmountAll();
    expect(lastSocket().readyState).toBe(FakeSocket.CLOSED);
    expect(call).toHaveBeenCalledWith("session_editors.close", [{ machine_id: "mch_1", session_id: "ses_1", editor_id: "edt_1" }]);
  });
});
