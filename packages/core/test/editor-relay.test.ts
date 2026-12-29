import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayEndpoint, decodeItems, editorFileTarget, encodeItems, RELAY_KINDS, RELAY_LIMITS, RELAY_MAX_FRAME_BYTES, RelayProtocolError, type RelayEndpoint, type RelayItem } from "../src/editor-relay.ts";

// 中継の運び方（session-editor.md の「中継の運び方」）。偽の中継は、通を中身を開かずに相手へ渡し、渡す順を入れ替えられる

type Wire = { readonly frames: string[] };
type Pair = { browser: RelayEndpoint; runtime: RelayEndpoint; toRuntime: Wire; toBrowser: Wire; gotByRuntime: RelayItem[]; gotByBrowser: RelayItem[] };

// 束ねる時間で待たないよう、テストは flush で送る（束ねる時計は長くして動かさない）
const NEVER = 3_600_000;

async function pair(): Promise<Pair> {
  const toRuntime: Wire = { frames: [] };
  const toBrowser: Wire = { frames: [] };
  const gotByRuntime: RelayItem[] = [];
  const gotByBrowser: RelayItem[] = [];
  const browser = await createRelayEndpoint("browser", { send: (text) => toRuntime.frames.push(text) }, (items) => gotByBrowser.push(...items), { bundleMs: NEVER, retransmitMs: NEVER });
  const runtime = await createRelayEndpoint("runtime", { send: (text) => toBrowser.frames.push(text) }, (items) => gotByRuntime.push(...items), { bundleMs: NEVER, retransmitMs: NEVER });
  return { browser, runtime, toRuntime, toBrowser, gotByRuntime, gotByBrowser };
}

const take = (wire: Wire): string[] => wire.frames.splice(0, wire.frames.length);

/** 決まった種から並びを入れ替える（Lambda は通ごとに別に動くので、届く順が入れ替わる） */
function shuffle<T>(values: T[], seed: number): T[] {
  const out = [...values];
  let state = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

async function deliver(wire: Wire, to: RelayEndpoint, order: (frames: string[]) => string[] = (f) => f): Promise<string[]> {
  const frames = order(take(wire));
  for (const frame of frames) await to.receive(frame);
  return frames;
}

/** 片方の先につないだ hello を中継が捨て（相手がまだいない）、後からつないだ側の hello で鍵を交わす */
async function handshake(p: Pair): Promise<void> {
  p.runtime.start();
  take(p.toBrowser);
  p.browser.start();
  await deliver(p.toRuntime, p.runtime);
  await deliver(p.toBrowser, p.browser);
}

/** 送り終えるまで、両方向の通を行き来させる */
async function settle(p: Pair, order: (frames: string[]) => string[] = (f) => f): Promise<string[]> {
  const seen: string[] = [];
  for (let round = 0; round < 10_000; round += 1) {
    await p.browser.flush();
    await p.runtime.flush();
    if (p.toRuntime.frames.length === 0 && p.toBrowser.frames.length === 0) return seen;
    seen.push(...(await deliver(p.toRuntime, p.runtime, order)), ...(await deliver(p.toBrowser, p.browser, order)));
  }
  throw new Error("終わらない");
}

const bytes = (size: number, seed = 7): Uint8Array => {
  const out = new Uint8Array(size);
  // xorshift32。縮めても小さくならない中身にする
  let state = seed;
  for (let i = 0; i < size; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    out[i] = state & 0xff;
  }
  return out;
};
const text = (value: string): Uint8Array => new TextEncoder().encode(value);

let opened: Pair[] = [];
afterEach(() => {
  for (const p of opened) {
    p.browser.close();
    p.runtime.close();
  }
  opened = [];
  vi.useRealTimers();
});
async function connected(): Promise<Pair> {
  const p = await pair();
  opened.push(p);
  await handshake(p);
  return p;
}

describe("encodeItems と decodeItems", () => {
  it("項目の並びと中身を保って戻す", () => {
    const items: RelayItem[] = [
      { channel: 1, kind: RELAY_KINDS.files, data: text("{}") },
      { channel: 1, kind: RELAY_KINDS.files, data: bytes(300) },
      { channel: 4_000_000_000, kind: RELAY_KINDS.files, data: new Uint8Array() },
    ];
    expect(decodeItems(encodeItems(items))).toEqual(items);
  });

  it("途中で切れたバイト列は決まりに反するとして投げる", () => {
    const encoded = encodeItems([{ channel: 1, kind: RELAY_KINDS.files, data: text("abc") }]);
    expect(() => decodeItems(encoded.subarray(0, encoded.length - 1))).toThrow(RelayProtocolError);
  });
});

describe("createRelayEndpoint", () => {
  it("鍵を交わした後、両方向に項目を運び、中継には暗号文しか流れない", async () => {
    const p = await connected();
    const secret = "const password = 'example-not-a-secret'";
    p.browser.send({ channel: 2, kind: RELAY_KINDS.files, data: text(secret) });
    p.runtime.send({ channel: 3, kind: RELAY_KINDS.files, data: text("from runtime") });
    const seen = await settle(p);
    expect(p.gotByRuntime).toEqual([{ channel: 2, kind: RELAY_KINDS.files, data: text(secret) }]);
    expect(p.gotByBrowser).toEqual([{ channel: 3, kind: RELAY_KINDS.files, data: text("from runtime") }]);
    expect(seen.join("\n")).not.toContain("password");
    expect(seen.join("\n")).not.toContain(btoa(secret).slice(0, 12));
  });

  it("32 KB を超える通と 5 MB のファイルを、32 KB 以下の通に分け、順が入れ替わっても並べ直して届ける", async () => {
    const p = await connected();
    const big = bytes(40 * 1024, 11);
    const file = bytes(5 * 1024 * 1024, 13);
    p.browser.send({ channel: 1, kind: RELAY_KINDS.files, data: big });
    p.browser.send({ channel: 5, kind: RELAY_KINDS.files, data: file });
    p.browser.send({ channel: 1, kind: RELAY_KINDS.files, data: text("after") });
    let seed = 1;
    const seen = await settle(p, (frames) => shuffle(frames, (seed += 1)));
    expect(p.gotByRuntime.map((item) => item.channel)).toEqual([1, 5, 1]);
    expect(p.gotByRuntime[0]?.data).toEqual(big);
    expect(p.gotByRuntime[1]?.data).toEqual(file);
    expect(new TextDecoder().decode(p.gotByRuntime[2]?.data)).toBe("after");
    const dataFrames = seen.filter((frame) => frame.startsWith("d"));
    expect(dataFrames.length).toBeGreaterThan(200);
    for (const frame of seen) expect(new TextEncoder().encode(frame).length).toBeLessThanOrEqual(RELAY_MAX_FRAME_BYTES);
  });

  it("相手が受け取りを返すまで、送った通は 32 通を超えない", async () => {
    const p = await connected();
    p.browser.send({ channel: 1, kind: RELAY_KINDS.files, data: bytes(3 * 1024 * 1024) });
    await p.browser.flush();
    expect(p.toRuntime.frames.length).toBe(RELAY_LIMITS.windowFrames);
    // 受け取りが返ると、続きを送る
    await deliver(p.toRuntime, p.runtime);
    await p.runtime.flush();
    await deliver(p.toBrowser, p.browser);
    expect(p.toRuntime.frames.length).toBe(RELAY_LIMITS.windowFrames);
  });

  it("受け取りの返っていない量に、束ねるのを待つ分と送り待ちの分も縮める前の大きさで数え、受け取りが返ると減らす", async () => {
    const p = await connected();
    p.browser.send({ channel: 1, kind: RELAY_KINDS.terminal, data: text("a".repeat(200_000)) });
    expect(p.browser.unacked()).toBe(200_000);
    await p.browser.flush();
    p.browser.send({ channel: 1, kind: RELAY_KINDS.terminal, data: text("next") });
    expect(p.browser.unacked()).toBe(200_004);
    await deliver(p.toRuntime, p.runtime);
    await p.runtime.flush();
    await deliver(p.toBrowser, p.browser);
    expect(p.browser.unacked()).toBe(4);
  });

  it("400 バイトを超える包みを縮める（くり返しの多い中身は通が少なくなる）", async () => {
    const p = await connected();
    p.browser.send({ channel: 1, kind: RELAY_KINDS.files, data: text("a".repeat(200_000)) });
    await p.browser.flush();
    const frames = take(p.toRuntime);
    expect(frames.length).toBe(1);
    for (const frame of frames) await p.runtime.receive(frame);
    expect(p.gotByRuntime[0]?.data.length).toBe(200_000);
  });

  it("中継が捨てた通は、受け取りが返らなければ送り直し、重なった通は 1 回だけ開く", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const toRuntime: Wire = { frames: [] };
    const toBrowser: Wire = { frames: [] };
    const got: RelayItem[] = [];
    const browser = await createRelayEndpoint("browser", { send: (t) => toRuntime.frames.push(t) }, () => undefined, { bundleMs: NEVER, retransmitMs: 1_500 });
    const runtime = await createRelayEndpoint("runtime", { send: (t) => toBrowser.frames.push(t) }, (items) => got.push(...items), { bundleMs: NEVER, retransmitMs: 1_500 });
    opened.push({ browser, runtime, toRuntime, toBrowser, gotByBrowser: [], gotByRuntime: got });
    browser.start();
    await deliver(toRuntime, runtime);
    await deliver(toBrowser, browser);
    browser.send({ channel: 1, kind: RELAY_KINDS.files, data: text("hello") });
    await browser.flush();
    take(toRuntime);
    await vi.advanceTimersByTimeAsync(1_500);
    const resent = take(toRuntime);
    expect(resent.length).toBe(1);
    await runtime.receive(resent[0] ?? "");
    await runtime.receive(resent[0] ?? "");
    expect(got.map((item) => new TextDecoder().decode(item.data))).toEqual(["hello"]);
  });

  it("中身の無い包みを定期に流し、知らない前の版の相手も、項目の無い包みとして受けて受け取りを返す。その後の操作も通る", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const toRuntime: Wire = { frames: [] };
    const toBrowser: Wire = { frames: [] };
    const [gotByBrowser, gotByRuntime]: [RelayItem[], RelayItem[]] = [[], []];
    const quiet = { bundleMs: NEVER, retransmitMs: NEVER };
    // 前の版は、定期に流すことを知らない端と同じ
    const browser = await createRelayEndpoint("browser", { send: (t) => toRuntime.frames.push(t) }, (items) => gotByBrowser.push(...items), quiet);
    const runtime = await createRelayEndpoint("runtime", { send: (t) => toBrowser.frames.push(t) }, (items) => gotByRuntime.push(...items), { ...quiet, keepAliveMs: RELAY_LIMITS.keepAliveMs });
    const p: Pair = { browser, runtime, toRuntime, toBrowser, gotByBrowser, gotByRuntime };
    opened.push(p);
    // 鍵を交わすまでは流さない
    vi.advanceTimersByTime(RELAY_LIMITS.keepAliveMs);
    expect(toBrowser.frames).toEqual([]);
    await handshake(p);
    await settle(p);
    for (let round = 0; round < 3; round += 1) {
      vi.advanceTimersByTime(RELAY_LIMITS.keepAliveMs);
      await runtime.flush();
      expect(await deliver(toBrowser, browser)).toEqual([expect.stringMatching(/^d\d+\.1\.\d+:/)]);
      await browser.flush();
      expect(await deliver(toRuntime, runtime)).toEqual([expect.stringMatching(/^a\d+$/)]);
    }
    expect(gotByBrowser).toEqual([]);
    runtime.send({ channel: 1, kind: RELAY_KINDS.browser, data: text("request") });
    browser.send({ channel: 1, kind: RELAY_KINDS.browser, data: text("reply") });
    await settle(p);
    expect([gotByBrowser, gotByRuntime].map((items) => items.map((item) => new TextDecoder().decode(item.data)))).toEqual([["request"], ["reply"]]);
    runtime.close();
    vi.advanceTimersByTime(RELAY_LIMITS.keepAliveMs * 3);
    await runtime.flush();
    expect(toBrowser.frames).toEqual([]);
  });

  it("何も届かないまま keepAliveMs が 4 回続くと onSilent を呼ぶ。通が届けば数え直し、keepAliveWhen が偽の間は数えない", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const toRuntime: Wire = { frames: [] };
    const toBrowser: Wire = { frames: [] };
    let watching = false;
    const onSilent = vi.fn();
    const quiet = { bundleMs: NEVER, retransmitMs: NEVER };
    const browser = await createRelayEndpoint("browser", { send: (t) => toRuntime.frames.push(t) }, () => undefined, { ...quiet, keepAliveMs: 1_000, keepAliveWhen: () => watching, onSilent });
    const runtime = await createRelayEndpoint("runtime", { send: (t) => toBrowser.frames.push(t) }, () => undefined, quiet);
    const p: Pair = { browser, runtime, toRuntime, toBrowser, gotByBrowser: [], gotByRuntime: [] };
    opened.push(p);
    await handshake(p);
    await settle(p);

    vi.advanceTimersByTime(10_000);
    await browser.flush();
    expect(toRuntime.frames).toEqual([]);
    watching = true;
    vi.advanceTimersByTime(3_000);
    await browser.flush();
    // 返りを待つ通がある間は、中身の無い包みを重ねない
    expect(toRuntime.frames.length).toBeGreaterThan(0);
    expect(onSilent).not.toHaveBeenCalled();
    await settle(p);
    vi.advanceTimersByTime(3_000);
    expect(onSilent).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);
    expect(onSilent).toHaveBeenCalledTimes(1);
  });

  it("flush を呼ばなくても、束ねる時間の後に 1 つの包みで送る。閉じた後は送らない", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const toRuntime: Wire = { frames: [] };
    const toBrowser: Wire = { frames: [] };
    const got: RelayItem[][] = [];
    const browser = await createRelayEndpoint("browser", { send: (t) => toRuntime.frames.push(t) }, () => undefined, { bundleMs: 8, retransmitMs: NEVER });
    const runtime = await createRelayEndpoint("runtime", { send: (t) => toBrowser.frames.push(t) }, (items) => got.push(items), { bundleMs: NEVER, retransmitMs: NEVER });
    const p: Pair = { browser, runtime, toRuntime, toBrowser, gotByBrowser: [], gotByRuntime: [] };
    opened.push(p);
    await handshake(p);
    browser.send({ channel: 1, kind: RELAY_KINDS.files, data: text("a") });
    browser.send({ channel: 2, kind: RELAY_KINDS.files, data: text("b") });
    expect(toRuntime.frames).toEqual([]);
    vi.advanceTimersByTime(8);
    // 時計の始めた送信に続けて並び、その送信が終わるのを待つ
    await browser.flush();
    expect(toRuntime.frames).toHaveLength(1);
    await deliver(toRuntime, runtime);
    expect(got.map((items) => items.map((item) => item.channel))).toEqual([[1, 2]]);

    runtime.close();
    browser.close();
    browser.send({ channel: 3, kind: RELAY_KINDS.files, data: text("c") });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("公開鍵の返し（H）より先に中身の通が届いても、捨てずに待ち、鍵を交わしてから開く", async () => {
    const p = await pair();
    opened.push(p);
    // nd ランタイムの hello がブラウザーに届き、ブラウザーは H と中身を続けて送る。中継が順を入れ替え、中身が先に着く
    p.browser.send({ channel: 7, kind: RELAY_KINDS.files, data: text("list") });
    p.runtime.start();
    await deliver(p.toBrowser, p.browser);
    await p.browser.flush();
    const frames = take(p.toRuntime);
    expect(frames.map((frame) => frame[0])).toEqual(["H", "d"]);
    await deliver({ frames: frames.reverse() }, p.runtime);
    expect(p.gotByRuntime).toEqual([{ channel: 7, kind: RELAY_KINDS.files, data: text("list") }]);
  });

  it("書き換えた通と、途中で変わった公開鍵は投げる", async () => {
    const p = await connected();
    p.browser.send({ channel: 1, kind: RELAY_KINDS.files, data: text("hello") });
    await p.browser.flush();
    const [frame] = take(p.toRuntime);
    const flipped = (frame ?? "").replace(/:(.)/, (_, c: string) => `:${c === "A" ? "B" : "A"}`);
    await expect(p.runtime.receive(flipped)).rejects.toThrow(RelayProtocolError);

    // 鍵を交わした後に、別の公開鍵の hello が届く（中継が別の相手へすり替えた）
    const sent: string[] = [];
    const intruder = await createRelayEndpoint("browser", { send: (t) => sent.push(t) }, () => undefined, { bundleMs: NEVER, retransmitMs: NEVER });
    intruder.start();
    intruder.close();
    const other = await connected();
    await expect(other.runtime.receive(sent[0] ?? "")).rejects.toThrow(RelayProtocolError);
  });

  it("運び方の決まりに合わない通（API Gateway の誤りの知らせ）は捨てる", async () => {
    const p = await connected();
    await p.runtime.receive('{"message": "Internal server error"}');
    p.browser.send({ channel: 1, kind: RELAY_KINDS.files, data: text("ok") });
    await settle(p);
    expect(p.gotByRuntime.length).toBe(1);
  });
});

describe("開くファイルと行", () => {
  it("作業場所からの相対の path と 1 以上の行と、実行の Issue の番号か null を受ける", () => {
    expect(editorFileTarget({ path: "src/a.ts", line: 12, issue: null })).toEqual({ path: "src/a.ts", line: 12, issue: null });
    expect(editorFileTarget({ path: ".github/workflows/ci.yml", line: 1, issue: 682 })).toEqual({ path: ".github/workflows/ci.yml", line: 1, issue: 682 });
  });

  it("作業場所の外を指す path・制御文字・オプションに見える名前・範囲の外の行と番号は受けない", () => {
    const bad = [
      { path: "../a.ts", line: 1, issue: null },
      { path: "src/../../a.ts", line: 1, issue: null },
      { path: "/etc/passwd", line: 1, issue: null },
      { path: "src//a.ts", line: 1, issue: null },
      { path: "a\\b.ts", line: 1, issue: null },
      { path: "a\nb.ts", line: 1, issue: null },
      { path: "--help", line: 1, issue: null },
      { path: "", line: 1, issue: null },
      { path: "a.ts", line: 0, issue: null },
      { path: "a.ts", line: 1.5, issue: null },
      { path: "a.ts", line: "3", issue: null },
      { path: "a.ts", line: 1, issue: 0 },
      { path: "a.ts", line: 1, issue: "7" },
      null,
      "a.ts:1",
    ];
    for (const value of bad) expect(editorFileTarget(value), JSON.stringify(value)).toBeNull();
  });
});
