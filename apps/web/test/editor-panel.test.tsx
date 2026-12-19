// @vitest-environment jsdom
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ListRow, RouteClient } from "../src/app/operations.ts";
import { EditorPanel, type EditorRequest } from "../src/screens/local/editor-panel.tsx";
import { blockOfRefusal, EDITOR_DROP_WAIT_MS, editorBlockOf, placeNoteOf } from "../src/screens/local/editor-state.ts";
import { buttonNamed, click, render, unmountAll } from "./support/render.tsx";

// セッションのエディターのパネル（docs/nd-factory/detail/web-screens.md の「エディターのパネル」）。開けないときの理由と次の操作・
// 作業中の知らせ・接続チケットと開くファイルの渡し方を、開く操作と読み込むページを差し替えて確かめる。文言は i18n/ja.json の local.editor にある

type MachineRow = ListRow<"machines.list">;
type ContainerRow = ListRow<"session_containers.list">;

const ORIGIN = "https://editor.example.com";
const TICKET = "EXAMPLE-ticket-EXAMPLE-ticket-EXAMPLE-ticke";
const GB = 1024 ** 3;
const machine = (over: Record<string, unknown> = {}) => ({ machine_id: "mch_1", name: "acme-pc", state: "online", paused: false, free_memory_bytes: 8 * GB, places: [], ...over }) as unknown as MachineRow;
const container = (over: Record<string, unknown> = {}) => ({ machine_id: "mch_1", session_id: "ses_1", project_id: "prj_a", repository: "acme/web", state: "running", ...over }) as unknown as ContainerRow;

const reply = (result: unknown) => ({ kind: "response", status: 200, result: { ok: true, results: [result] }, date: null, retryAfter: null });
const opened = (n = 1) => reply({ ok: true, item: { editor_id: `edt_${n}`, session_id: "ses_1", relay_url: "wss://relay.example.com/acme-test-ws", editor_origin: ORIGIN, ticket: TICKET, ticket_expires_at: "2026-01-03T00:01:00.000Z" } });
const refusedWith = (reason: string) => reply({ ok: false, status: 409, reason });

function clientWith(...replies: unknown[]) {
  const call = vi.fn(async (name: string) => (name === "session_editors.open" ? (replies.shift() ?? opened(9)) : reply({ ok: true, item: {} })));
  return { client: { call } as unknown as RouteClient<"R17">, call };
}

const flush = () => act(async () => {});

function show(over: { machine?: MachineRow | null; container?: ContainerRow; working?: boolean; request?: EditorRequest | null; client?: RouteClient<"R17"> } = {}) {
  const client = over.client ?? clientWith(opened()).client;
  const props = { client, machine: over.machine === undefined ? machine() : over.machine, container: over.container ?? container(), working: over.working ?? false, request: over.request ?? null, resume: <button data-control="resume">再開</button> };
  const view = render(<EditorPanel {...props} />);
  return { ...view, rerender: (next: Partial<typeof props>) => view.rerender(<EditorPanel {...props} {...next} />) };
}

const blockOf = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-editor-block]");
const frameOf = (host: HTMLElement) => host.querySelector<HTMLIFrameElement>("iframe");
/** 枠の読み込むページからの知らせ */
const fromFrame = (host: HTMLElement, data: unknown, origin = ORIGIN) =>
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { data, origin, source: frameOf(host)!.contentWindow }));
  });

afterEach(() => {
  unmountAll();
  vi.useRealTimers();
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
    expect(frameOf(view.host)).not.toBeNull();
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
    expect(frameOf(host)).toBeNull();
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
    expect(frameOf(host)).not.toBeNull();
  });

  it("開いた後に中継が切れたら、新しいチケットでつなぎ直し、30 秒戻らなければ理由と「つなぎ直す」を出す", async () => {
    vi.useFakeTimers();
    const { client, call } = clientWith(opened(1), opened(2), opened(3));
    const { host } = show({ client });
    await flush();
    const target = frameOf(host)!.contentWindow!;
    const posted = vi.spyOn(target, "postMessage");
    fromFrame(host, { type: "nd-editor.linked" });
    fromFrame(host, { type: "nd-editor.closed" });
    await flush();
    expect(call.mock.calls.filter(([name]) => name === "session_editors.open")).toHaveLength(2);
    expect(posted).toHaveBeenCalledWith({ type: "nd-editor.ticket", ticket: TICKET }, ORIGIN);
    expect(blockOf(host)).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(EDITOR_DROP_WAIT_MS);
    });
    expect(blockOf(host)?.dataset["editorBlock"]).toBe("dropped");
    // VS Code の画面は残す
    expect(frameOf(host)).not.toBeNull();
    click(buttonNamed(host, "接続し直す"));
    await flush();
    expect(call.mock.calls.filter(([name]) => name === "session_editors.open")).toHaveLength(3);
    expect(blockOf(host)).toBeNull();
  });

  it("つなぎ直した後に戻れば、理由を出さない", async () => {
    vi.useFakeTimers();
    const { client } = clientWith(opened(1), opened(2));
    const { host } = show({ client });
    await flush();
    fromFrame(host, { type: "nd-editor.closed" });
    await flush();
    fromFrame(host, { type: "nd-editor.linked" });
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

describe("接続チケットと開くファイルの渡し方", () => {
  it("枠にはエディターのオリジンの読み込むページだけを入れ、チケットは受けられると知らされてから、宛先のオリジンを決めて渡す", async () => {
    const { host } = show();
    await flush();
    const frame = frameOf(host)!;
    expect(frame.getAttribute("src")).toBe(`${ORIGIN}/`);
    const posted = vi.spyOn(frame.contentWindow!, "postMessage");
    // ほかのオリジンからの知らせには渡さない
    fromFrame(host, { type: "nd-editor.ready" }, "https://evil.example.com");
    expect(posted).not.toHaveBeenCalled();
    fromFrame(host, { type: "nd-editor.ready" });
    expect(posted).toHaveBeenCalledWith({ type: "nd-editor.ticket", ticket: TICKET }, ORIGIN);
  });

  it("開くファイルと行は、つながってから postMessage で渡し、メインの作業場所を開いたら差分の版と違いうることを出す", async () => {
    const request: EditorRequest = { target: { path: "docs/design.md", line: 3, issue: 682 }, seq: 1 };
    const { host } = show({ request });
    await flush();
    const frame = frameOf(host)!;
    const posted = vi.spyOn(frame.contentWindow!, "postMessage");
    expect(posted).not.toHaveBeenCalled();
    fromFrame(host, { type: "nd-editor.linked" });
    expect(posted).toHaveBeenCalledWith({ type: "nd-editor.open", path: "docs/design.md", line: 3, issue: 682 }, ORIGIN);
    expect(frame.getAttribute("src")).not.toContain("design");
    fromFrame(host, { type: "nd-editor.opened", place: "main" });
    expect(host.querySelector("[data-part='editor-note']")?.textContent).toContain("差分のバージョンと違う");
  });
});
