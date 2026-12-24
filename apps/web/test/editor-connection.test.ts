// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteClient } from "../src/app/operations.ts";
import { EDITOR_EXTEND_INTERVAL_MS } from "../src/screens/local/editor-state.ts";
import { sessionFilesOf } from "../src/screens/local/editor-connection.ts";

// 作業場所のツリー・検索・エディターのパネルが分け合う接続（docs/nd-factory/panel-layout.md の「作業場所と検索」）の、開く・閉じる・延ばすの数え方。
// 中継は、つながらないままの偽にする。ファイルの操作の行き来は e2e（side-files.spec.ts・editor-panel.spec.ts）が見る

class IdleSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  static made: IdleSocket[] = [];
  readyState = IdleSocket.CONNECTING;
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
  it("同じセッションを 2 つの部品が使っても 1 度だけ開き、最後の部品が使い終えたときに切って閉じる", async () => {
    const { client, names } = newClient();
    const files = newFiles();
    const [tree, editor] = [files.hold(client), files.hold(client)];
    await settle();
    tree();
    expect(names()).toEqual(["session_editors.open"]);
    expect(IdleSocket.made).toHaveLength(1);
    editor();
    expect(names()).toEqual(["session_editors.open", "session_editors.close"]);
    expect(IdleSocket.made[0]!.readyState).toBe(IdleSocket.CLOSED);
  });

  it("開くのを待つ間に使い終えたら、つながずに、開いたエディターを閉じる", async () => {
    const { client, names } = newClient();
    newFiles().hold(client)();
    await settle();
    expect(names()).toEqual(["session_editors.open", "session_editors.close"]);
    expect(IdleSocket.made).toEqual([]);
  });

  it("使う部品が入れ替わっても、開いてから 10 分ごとに期限を延ばし、使い終えたら延ばさない", async () => {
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

  it("使い終えても、受け取られていない開く求めと「それでも開く」は、次に使う部品へ渡す", () => {
    const { client } = newClient();
    const files = newFiles();
    const release = files.hold(client);
    files.force();
    const waiting = { target: { path: "README.md", line: null, issue: null }, preview: true };
    files.openFile(waiting);
    release();
    expect(files.getState()).toMatchObject({ waiting, confirmed: true, opened: false });
    files.taken();
    files.hold(client)();
    expect(files.getState()).toMatchObject({ waiting: null, confirmed: false });
  });
});
