// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient } from "../src/app/operations.ts";
import { EDITOR_EXTEND_INTERVAL_MS, EDITOR_LINGER_MS } from "../src/screens/local/editor-state.ts";
import { sessionFilesOf } from "../src/screens/local/editor-connection.ts";

// リポジトリのツリー・検索・エディターのパネルが分け合う接続（docs/nd-factory/panel-layout.md の「リポジトリと検索」）の、開く・閉じる・延ばすの数え方。
// 中継は、つながらないままの偽にする。ファイルの操作の行き来は e2e（side-files.spec.ts・editor-panel.spec.ts）が見る

class IdleSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static made: IdleSocket[] = [];
  readyState: number = IdleSocket.CONNECTING;
  constructor() {
    super();
    IdleSocket.made.push(this);
  }
  close() {
    this.readyState = IdleSocket.CLOSED;
  }
}

const reply = (item: unknown) => ({ kind: "response", status: 200, result: { ok: true, results: [{ ok: true, item }] }, date: null, retryAfter: null });
function newClient() {
  let made = 0;
  const call = vi.fn(async (name: string) => reply(name === "session_editors.open" ? { editor_id: `edt_${++made}`, relay_url: "wss://relay.example.com/x", ticket: "EXAMPLE" } : {}));
  return { client: { call } as unknown as RouteClient<"R17">, names: () => call.mock.calls.map(([name]) => name) };
}
const settle = () => vi.advanceTimersByTimeAsync(0);
let made = 0;
/** テストごとに別のセッションの接続。開けない理由は無い */
function newFiles() {
  const files = sessionFilesOf({ machine_id: "mch_1", session_id: `ses_${++made}` });
  files.allow(true);
  return files;
}

beforeEach(() => {
  vi.useFakeTimers();
  IdleSocket.made = [];
  vi.stubGlobal("WebSocket", IdleSocket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("セッションごとに 1 本の接続", () => {
  it("同じセッションを 2 つの部品が使っても 1 度だけ開き、最後の部品が使い終えて残す長さを過ぎたら、切って閉じる", async () => {
    const { client, names } = newClient();
    const files = newFiles();
    const [tree, editor] = [files.hold(client), files.hold(client)];
    await settle();
    tree();
    expect(names()).toEqual(["session_editors.open"]);
    expect(IdleSocket.made).toHaveLength(1);
    editor();
    await vi.advanceTimersByTimeAsync(EDITOR_LINGER_MS - 1);
    expect([names(), IdleSocket.made[0]!.readyState]).toEqual([["session_editors.open"], IdleSocket.CONNECTING]);
    await vi.advanceTimersByTimeAsync(1);
    expect(names()).toEqual(["session_editors.open", "session_editors.close"]);
    expect(IdleSocket.made[0]!.readyState).toBe(IdleSocket.CLOSED);
  });

  it("残している間に使い始めると、同じ接続を使い、残す長さは使い終えるたびに数え直す", async () => {
    const { client, names } = newClient();
    const files = newFiles();
    files.hold(client)();
    await settle();
    for (let i = 0; i < 3; i += 1) {
      await vi.advanceTimersByTimeAsync(EDITOR_LINGER_MS - 1);
      files.hold(client)();
    }
    expect([names().filter((name) => name !== "session_editors.extend"), IdleSocket.made.length, files.getState().opened]).toEqual([["session_editors.open"], 1, true]);
  });

  it("残す長さは、期限の 15 分と、中継の無通信の上限の 10 分より短い", () => {
    expect(EDITOR_LINGER_MS).toBeLessThan(10 * 60_000);
  });

  it("残しているだけの接続が切れたら、つなぎ直さずに閉じ、次に使うときに開き直す", async () => {
    const { client, names } = newClient();
    const files = newFiles();
    files.hold(client)();
    await settle();
    IdleSocket.made[0]!.readyState = IdleSocket.CLOSED;
    IdleSocket.made[0]!.dispatchEvent(new Event("close"));
    await vi.waitFor(() => expect(names()).toEqual(["session_editors.open", "session_editors.close"]));
    expect(files.getState().opened).toBe(false);
    files.hold(client);
    await settle();
    expect(names()).toEqual(["session_editors.open", "session_editors.close", "session_editors.open"]);
  });

  it("開くのを待つ間に、残す長さを過ぎたら、つながずに、開いたエディターを閉じる", async () => {
    const { client, names } = newClient();
    const call = client.call as unknown as ReturnType<typeof vi.fn<(name: string) => Promise<unknown>>>;
    const answer = call.getMockImplementation()!;
    call.mockImplementationOnce(async (name: string) => {
      await new Promise((resolve) => setTimeout(resolve, EDITOR_LINGER_MS + 1));
      return await answer(name);
    });
    newFiles().hold(client)();
    await vi.advanceTimersByTimeAsync(EDITOR_LINGER_MS + 1);
    expect(names()).toEqual(["session_editors.open", "session_editors.close"]);
    expect(IdleSocket.made).toEqual([]);
  });

  it("使う部品が入れ替わっても、開いてから 10 分ごとに期限を延ばし、切ったら延ばさない", async () => {
    const { client, names } = newClient();
    const files = newFiles();
    const tree = files.hold(client);
    await settle();
    await vi.advanceTimersByTimeAsync(EDITOR_EXTEND_INTERVAL_MS - 1000);
    const editor = files.hold(client);
    tree();
    await vi.advanceTimersByTimeAsync(1000);
    expect(names()).toEqual(["session_editors.open", "session_editors.extend"]);
    editor();
    await vi.advanceTimersByTimeAsync(EDITOR_EXTEND_INTERVAL_MS);
    expect(names()).toEqual(["session_editors.open", "session_editors.extend", "session_editors.close"]);
  });
});
