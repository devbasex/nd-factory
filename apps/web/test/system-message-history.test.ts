// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ScreenDevice } from "../src/app/device-view.ts";
import { createSystemMessageHistory, HISTORY_LIMIT, HISTORY_MS, historyRowId } from "../src/ui/system-message-history.ts";
import { createSystemMessages, type SystemMessage } from "../src/ui/system-messages.ts";

// システムメッセージの履歴（#2225）。口（createSystemMessages）に渡したものが、どう残り、まとまり、消えるか

const START = Date.UTC(2026, 0, 2);
const docker: SystemMessage = { scope: "pc-1", kind: "collector", mark: "docker", style: "action", title: "acme-pc", record: { lines: [{ key: "local.notices.dockerUnavailable" }], targets: [{ machine_id: "pc-1" }] } };
const update = (style: SystemMessage["style"], mark: string, key: SystemMessage["record"]["lines"][number]["key"]): SystemMessage => ({ ...docker, kind: "update", mark, style, record: { lines: [{ key, values: { version: "0.5.0" } }], targets: [] } });

/** 端末の写しの作り物。JSON にして持ち、読めない間も作れる */
function deviceOf() {
  const state = { stored: null as string | null, isReadable: true };
  const device = {
    readSnapshot: async () => {
      if (!state.isReadable) return { kind: "held" };
      return state.stored === null ? { kind: "none" } : { kind: "value", value: JSON.parse(state.stored), receivedAt: START, generation: 0 };
    },
    remember: async (_kind: string, value: unknown) => void (state.stored = JSON.stringify(value)),
  } as unknown as Pick<ScreenDevice, "readSnapshot" | "remember">;
  return { state, device };
}

const time = { now: START };
/** 1 つのタブ。閉じた印は端末で分けず、タブごとに空から始める */
async function tabOf(device: Pick<ScreenDevice, "readSnapshot" | "remember"> | null) {
  const history = createSystemMessageHistory({ epochMs: () => time.now });
  const done = new Map<string, string>();
  const { sync, close, snapshot } = createSystemMessages(() => ({ getItem: (key) => done.get(key) ?? null, setItem: (key, value) => void done.set(key, value) }), history.record);
  history.attach(device);
  await history.idle();
  return { history, close, toasts: snapshot, sync: async (messages: SystemMessage[], at = time.now, scope = "pc-1") => ((time.now = at), sync([scope], messages), history.idle()) };
}
const open = async (device = deviceOf()) => ({ ...device, ...(await tabOf(device.device)) });
const clearAll = (history: ReturnType<typeof createSystemMessageHistory>) => history.clear(new Set(history.snapshot().map(historyRowId)));
const countsOf = (history: ReturnType<typeof createSystemMessageHistory>) => history.snapshot().map(({ kind, count }) => [kind, count]);

describe("まとめ", () => {
  it("同じ知らせが続くと 1 行にまとめ、回数と最後の時刻を持つ", async () => {
    const { history, sync } = await open();
    await sync([docker], START);
    await sync([docker], START + 1_000);
    await sync([], START + 2_000);
    await sync([docker], START + 3_000);
    expect(history.snapshot()).toMatchObject([{ kind: "collector", count: 2, firstAt: START, lastAt: START + 3_000, resolvedAt: null }]);
  });

  it("文の違う知らせは別の行にし、前の行を「解消」にして、新しい順に並べる", async () => {
    const { history, sync } = await open();
    await sync([docker], START);
    await sync([{ ...docker, mark: "stopped", record: { lines: [{ key: "local.notices.collectorNotRunning" }], targets: [] } }], START + 1_000);
    expect(history.snapshot()).toMatchObject([{ mark: "stopped", resolvedAt: null }, { mark: "docker", resolvedAt: START + 1_000 }]);
  });

  it("進んでいるものは段階を書き替え、結果が出たら同じ行を結果に替える", async () => {
    const { history, sync } = await open();
    await sync([update("progress", "underway", "local.runtimeUpdate.phase.fetching")], START);
    history.markSeen();
    await sync([update("progress", "underway", "local.runtimeUpdate.phase.replacing")], START + 1_000);
    expect(history.unseen()).toBe(0);
    expect(history.snapshot()).toMatchObject([{ record: { lines: [{ key: "local.runtimeUpdate.phase.replacing" }] }, count: 1 }]);
    await sync([update("notice", "done", "local.runtimeUpdate.done")], START + 2_000);
    expect(history.snapshot()).toMatchObject([{ style: "notice", firstAt: START, lastAt: START + 2_000, count: 1, resolvedAt: null }]);
    expect(history.unseen()).toBe(1);
  });

  it("出さなかったもの（quiet と、閉じた後の読み直し）は残さない", async () => {
    const { history, sync, close } = await open();
    await sync([{ ...docker, quiet: true }]);
    expect(history.snapshot()).toEqual([]);
    await sync([docker]);
    close("pc-1/collector");
    await sync([docker]);
    expect(countsOf(history)).toEqual([["collector", 1]]);
  });
});

describe("解消", () => {
  it("直ると「解消」と時刻を持ち、quiet の間と、対処が要らないものには付けない", async () => {
    const { history, sync } = await open();
    const done = update("notice", "done", "local.runtimeUpdate.done");
    await sync([docker, done], START);
    await sync([{ ...docker, quiet: true }, done], START + 1_000);
    expect(history.snapshot().map(({ resolvedAt }) => resolvedAt)).toEqual([null, null]);
    await sync([], START + 2_000);
    expect(Object.fromEntries(history.snapshot().map(({ kind, resolvedAt }) => [kind, resolvedAt]))).toEqual({ collector: START + 2_000, update: null });
  });

  it("開き直した後に直ったと分かれば、端末のデータを読む前に分かっても「解消」にする", async () => {
    const before = await open();
    await before.sync([docker], START);
    const history = createSystemMessageHistory({ epochMs: () => START + 5_000 });
    history.record({ scopes: ["pc-1"], alive: new Set(), shown: [] });
    history.attach(before.device);
    await history.idle();
    expect(history.snapshot()).toMatchObject([{ kind: "collector", count: 1, resolvedAt: START + 5_000 }]);
  });
});

describe("期限と件数", () => {
  it("最後に起きてから 7 日を超えた行を、開いている間の履歴と端末の両方から消す", async () => {
    const { history, sync, state } = await open();
    await sync([update("notice", "done", "local.runtimeUpdate.done")], START);
    await sync([], START + HISTORY_MS);
    expect(history.snapshot()).toHaveLength(1);
    await sync([], START + HISTORY_MS + 1);
    expect(history.snapshot()).toEqual([]);
    expect(JSON.parse(state.stored!)).toEqual({ rows: [] });
  });

  it("200 件を超えたら、古い方から消す", async () => {
    const { history, sync } = await open();
    for (let i = 0; i <= HISTORY_LIMIT; i++) await sync([{ ...docker, scope: `pc-${i}` }], START + i, `pc-${i}`);
    expect(history.snapshot()).toHaveLength(HISTORY_LIMIT);
    expect(history.snapshot().at(-1)!.scope).toBe("pc-1");
  });
});

describe("まだ見ていない件数と、まとめて消すこと", () => {
  it("見たことにすると 0 になり、開き直しても保ち、また起きると数える", async () => {
    const first = await open();
    await first.sync([docker]);
    expect(first.history.unseen()).toBe(1);
    first.history.markSeen();
    await first.history.idle();
    const { history, sync } = await tabOf(first.device);
    expect(history.unseen()).toBe(0);
    await sync([]);
    await sync([docker]);
    expect(history.unseen()).toBe(1);
  });

  it("まとめて消すと端末からも消え、出したままのトーストの読み直しでは戻らない", async () => {
    const { history, sync, state, toasts } = await open();
    const done = update("notice", "done", "local.runtimeUpdate.done");
    await sync([done]);
    clearAll(history);
    await sync([done]);
    expect(history.snapshot()).toEqual([]);
    expect(JSON.parse(state.stored!)).toEqual({ rows: [] });
    expect(toasts()).toHaveLength(1);
  });

  it("消すのは選んだ行のうち、直ったものと対処の要らないものだけで、直っていない行と選んでいない行は残る", async () => {
    const { history, sync } = await open();
    await sync([docker, update("notice", "done", "local.runtimeUpdate.done")], START);
    await sync([{ ...docker, scope: "pc-2" }], START, "pc-2");
    await sync([], START + 1_000, "pc-2");
    const [notice] = history.snapshot().filter(({ style }) => style === "notice");
    history.clear(new Set([historyRowId(notice!)]));
    expect(history.snapshot().map(({ scope, kind }) => `${scope}/${kind}`).sort()).toEqual(["pc-1/collector", "pc-2/collector"]);
    clearAll(history);
    expect(history.snapshot()).toMatchObject([{ scope: "pc-1", resolvedAt: null }]);
  });

  it("元に戻すと消した行が端末にも戻り、消した後に届いた行も残る", async () => {
    const { history, sync, state } = await open();
    await sync([update("notice", "done", "local.runtimeUpdate.done")], START);
    const undo = clearAll(history);
    await sync([docker], START + 1_000);
    expect(countsOf(history)).toEqual([["collector", 1]]);
    undo();
    await history.idle();
    expect(countsOf(history)).toEqual([["collector", 1], ["update", 1]]);
    expect((JSON.parse(state.stored!) as { rows: unknown[] }).rows).toHaveLength(2);
  });

  it("端末のデータの持ち主が替わった後に元に戻しても、前の持ち主の行は戻らない", async () => {
    const { history, sync } = await open();
    await sync([update("notice", "done", "local.runtimeUpdate.done")]);
    const undo = clearAll(history);
    history.attach(deviceOf().device);
    await history.idle();
    undo();
    expect(history.snapshot()).toEqual([]);
  });
});

describe("端末への書き込み", () => {
  it("端末のデータを開いている間は読み込み中、読めれば保存でき、使えないか読めなければ保存できないと分かる", async () => {
    const { history, state, device } = await open();
    expect(history.storage()).toBe("saved");
    history.attach(null, true);
    expect(history.storage()).toBe("reading");
    history.attach(null);
    expect(history.storage()).toBe("unsaved");
    state.isReadable = false;
    history.attach(device);
    expect(history.storage()).toBe("reading");
    await history.idle();
    expect(history.storage()).toBe("unsaved");
  });

  it("残すのは決めた項目だけで、題・文・部品に会話の本文やシークレットがあっても入らない", async () => {
    const { sync, state } = await open();
    const record = { ...docker.record, body: "会話の本文" };
    await sync([{ ...docker, title: "依頼の文から付いた名前", text: "ghp_example", detail: "部品の文", record }]);
    const [row] = JSON.parse(state.stored!).rows;
    expect(Object.keys(row).toSorted()).toEqual(["count", "firstAt", "kind", "lastAt", "mark", "record", "resolvedAt", "scope", "seen", "style"]);
    expect(row.record).toEqual(docker.record);
  });

  it("ほかのタブが書いた行を消さず、同じ出来事を 2 回と数えない", async () => {
    const first = await open();
    const second = await tabOf(first.device);
    await first.sync([docker]);
    await second.sync([docker, update("notice", "done", "local.runtimeUpdate.done")]);
    expect(countsOf(second.history).toSorted()).toEqual([["collector", 1], ["update", 1]]);
  });

  it("端末のデータを使えるようになる前に出たものも残す", async () => {
    const { device, state } = deviceOf();
    const { history, sync } = await tabOf(null);
    await sync([docker]);
    history.attach(device);
    await history.idle();
    expect(JSON.parse(state.stored!).rows).toMatchObject([{ kind: "collector", count: 1 }]);
  });

  it("今は読めないだけなら、残したものを上書きせず、読めるようになってから足す", async () => {
    const first = await open();
    await first.sync([docker]);
    const kept = first.state.stored;
    first.state.isReadable = false;
    const { history, sync } = await tabOf(first.device);
    await sync([docker, update("notice", "done", "local.runtimeUpdate.done")]);
    expect(first.state.stored).toBe(kept);
    first.state.isReadable = true;
    history.markSeen();
    await history.idle();
    expect(countsOf(history).toSorted()).toEqual([["collector", 1], ["update", 1]]);
  });

  it("端末のデータの持ち主が替わったら、前の持ち主の行を渡さない", async () => {
    const { history, sync } = await open();
    await sync([docker]);
    const next = deviceOf();
    history.attach(next.device);
    await history.idle();
    expect(history.snapshot()).toEqual([]);
    expect(next.state.stored).toBeNull();
  });
});
