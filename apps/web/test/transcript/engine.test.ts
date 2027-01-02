// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createTranscriptEngine, handleWorkerMessage, OPEN_SUBAGENTS_MAX, type WorkerReply } from "../../src/transcript/engine.ts";
import type { ChunkIn, DisplayUnit } from "../../src/transcript/types.ts";

const encoder = new TextEncoder();

const human = (n: number, pad = "") => JSON.stringify({ type: "user", uuid: `u-${n}`, timestamp: "2026-01-02T00:00:00.000Z", message: { role: "user", content: `発言 ${n}${pad}` } });

// 行の並びを、1 行 1 チャンクの並びにする（連番は seqFrom から。オフセットは startOffset から続ける）
function chunksOf(lines: readonly string[], seqFrom: number, startOffset = 0, fileId = "f-0"): ChunkIn[] {
  let offset = startOffset;
  return lines.map((line, i) => {
    const body = encoder.encode(`${line}\n`);
    const chunk: ChunkIn = { seq: seqFrom + i, fileId, generation: 0, startOffset: offset, length: body.length, body, gapReason: null };
    offset += body.length;
    return chunk;
  });
}

function units(reply: WorkerReply | null): readonly DisplayUnit[] {
  if (reply === null || reply.type !== "units") throw new Error("units の返答ではない");
  return reply.units;
}

const texts = (list: readonly DisplayUnit[]) => list.flatMap((u) => (u.kind === "human" ? [u.text] : []));

describe("createTranscriptEngine", () => {
  it("append の後と、prepend で前に足した後の単位の並びが、同じ行を 1 度に渡したときと同じ", () => {
    const lines = Array.from({ length: 6 }, (_, i) => human(i));
    const all = chunksOf(lines, 100);
    const whole = units(createTranscriptEngine().handle({ type: "append", stream: "main", chunks: all }));

    const engine = createTranscriptEngine();
    units(engine.handle({ type: "append", stream: "main", chunks: all.slice(3) }));
    const joined = units(engine.handle({ type: "prepend", stream: "main", chunks: all.slice(0, 3) }));
    expect(texts(joined)).toEqual(texts(whole));
    expect(joined.map((u) => u.key).length).toBe(whole.length);
  });

  it("末尾のページだけを持つ間は hasOlder が真で、先頭のチャンクまで足すと偽になる", () => {
    const all = chunksOf(Array.from({ length: 4 }, (_, i) => human(i)), 10);
    const engine = createTranscriptEngine();
    const tail = engine.handle({ type: "append", stream: "main", chunks: all.slice(2) });
    expect(tail).toMatchObject({ type: "units", hasOlder: true, oldestSeq: 12 });
    const head = engine.handle({ type: "prepend", stream: "main", chunks: all.slice(0, 2) });
    expect(head).toMatchObject({ type: "units", hasOlder: false, oldestSeq: 10 });
  });

  it("stream の違う要求が混ざらず、close でその流れの行が消える", () => {
    const engine = createTranscriptEngine();
    units(engine.handle({ type: "append", stream: "main", chunks: chunksOf([human(1)], 1) }));
    const sub = units(engine.handle({ type: "append", stream: "agent-a", chunks: chunksOf([human(2)], 1, 0, "f-a") }));
    expect(texts(sub)).toEqual(["発言 2"]);
    engine.handle({ type: "close", stream: "agent-a" });
    const again = units(engine.handle({ type: "append", stream: "agent-a", chunks: chunksOf([human(3)], 1, 0, "f-a") }));
    expect(texts(again)).toEqual(["発言 3"]);
  });

  it("append で上限を超えると古い行が落ち trimmedBefore が返る", () => {
    const engine = createTranscriptEngine({ maxBytes: 700 });
    const all = chunksOf(Array.from({ length: 8 }, (_, i) => human(i)), 50);
    engine.handle({ type: "append", stream: "main", chunks: all.slice(0, 4) });
    const reply = engine.handle({ type: "append", stream: "main", chunks: all.slice(4) });
    expect(reply).toMatchObject({ type: "units" });
    if (reply?.type !== "units") return;
    expect(reply.trimmedBefore).not.toBeNull();
    expect(reply.hasOlder).toBe(true);
    expect(texts(reply.units).at(-1)).toBe("発言 7");
    expect(texts(reply.units)).not.toContain("発言 0");
  });

  it("prepend で上限を超えると足したページが残り、新しい行が落ちて trimmedAfter が返る。続けて prepend するとさらに前が読める", () => {
    const engine = createTranscriptEngine({ maxBytes: 700 });
    const all = chunksOf(Array.from({ length: 12 }, (_, i) => human(i)), 100);
    engine.handle({ type: "append", stream: "main", chunks: all.slice(8) });
    const first = engine.handle({ type: "prepend", stream: "main", chunks: all.slice(4, 8) });
    const second = engine.handle({ type: "prepend", stream: "main", chunks: all.slice(0, 4) });
    if (first?.type !== "units" || second?.type !== "units") throw new Error("units の返答ではない");
    expect(first.trimmedAfter).not.toBeNull();
    expect(texts(second.units)).toContain("発言 0");
    expect(texts(second.units)).not.toContain("発言 11");
    expect(second.trimmedAfter).not.toBeNull();
  });

  it("reset の後に最新のページを読むと trimmedAfter が消える", () => {
    const engine = createTranscriptEngine({ maxBytes: 700 });
    const all = chunksOf(Array.from({ length: 12 }, (_, i) => human(i)), 100);
    engine.handle({ type: "append", stream: "main", chunks: all.slice(8) });
    const trimmed = engine.handle({ type: "prepend", stream: "main", chunks: all.slice(0, 8) });
    expect(trimmed).toMatchObject({ type: "units" });
    if (trimmed?.type === "units") expect(trimmed.trimmedAfter).not.toBeNull();
    engine.handle({ type: "reset" });
    const latest = engine.handle({ type: "append", stream: "main", chunks: all.slice(8) });
    expect(latest).toMatchObject({ type: "units", trimmedAfter: null });
  });

  it("caughtUp 付きで新しい方を読み足すと trimmedAfter が消える", () => {
    const engine = createTranscriptEngine({ maxBytes: 700 });
    const all = chunksOf(Array.from({ length: 12 }, (_, i) => human(i)), 100);
    engine.handle({ type: "append", stream: "main", chunks: all.slice(6, 10) });
    const trimmed = engine.handle({ type: "prepend", stream: "main", chunks: all.slice(0, 6) });
    if (trimmed?.type !== "units") throw new Error("units の返答ではない");
    expect(trimmed.trimmedAfter).not.toBeNull();
    const caught = engine.handle({ type: "append", stream: "main", chunks: all.slice(10), caughtUp: true });
    expect(caught).toMatchObject({ type: "units", trimmedAfter: null });
  });

  it("1 チャンクに複数の行があっても、落とした境目のチャンクから読み直すと行が欠けず、読み直しも頼まない", () => {
    const lines = Array.from({ length: 9 }, (_, i) => human(i));
    const size = encoder.encode(`${lines[0]}\n`).length;
    // 3 行ずつの 3 チャンク（連番 100〜102）
    const all = chunksOf([0, 3, 6].map((i) => lines.slice(i, i + 3).join("\n")), 100);
    const engine = createTranscriptEngine({ maxBytes: size * 4 });
    const append = (chunks: readonly ChunkIn[], caughtUp = false) => {
      const reply = engine.handle({ type: "append", stream: "main", chunks, caughtUp });
      if (reply?.type !== "units") throw new Error("units の返答ではない");
      return reply;
    };
    append(all.slice(0, 2));
    const tail = append(all.slice(2), true);
    expect(texts(tail.units)).toEqual([5, 6, 7, 8].map((n) => `発言 ${n}`));
    expect(tail.trimmedBefore).toBe(101);

    const older = engine.handle({ type: "prepend", stream: "main", chunks: all.slice(0, 2) });
    if (older?.type !== "units") throw new Error("units の返答ではない");
    expect(texts(older.units)).toEqual([0, 1, 2, 3, 4].map((n) => `発言 ${n}`));
    expect(older.trimmedAfter).toBe(101);

    // 途中のページ。境目のチャンクの残りの行が出て、次に読むのはその後ろのチャンク
    const middle = append(all.slice(1, 2));
    expect(middle.reload).toEqual([]);
    expect(texts(middle.units).at(-1)).toBe("発言 5");
    expect(middle.trimmedAfter).toBe(102);
    const newest = append(all.slice(2), true);
    expect(newest.reload).toEqual([]);
    expect(texts(newest.units)).toEqual([5, 6, 7, 8].map((n) => `発言 ${n}`));
    expect(newest.trimmedAfter).toBeNull();
  });

  it("4 つ目のサブエージェントの会話の流れを開くと、最も前に開いた流れが閉じる", () => {
    const engine = createTranscriptEngine();
    for (let i = 0; i < OPEN_SUBAGENTS_MAX; i += 1) {
      engine.handle({ type: "append", stream: `agent-${i}`, chunks: chunksOf([human(i)], 1, 0, `f-${i}`) });
    }
    engine.handle({ type: "append", stream: "agent-new", chunks: chunksOf([human(9)], 1, 0, "f-new") });
    // 最も前に開いた agent-0 は閉じているので、続きのバイト列を渡すと新しい流れになり、前の行を持たない
    const reopened = units(engine.handle({ type: "append", stream: "agent-0", chunks: chunksOf([human(5)], 5, 0, "f-0") }));
    expect(texts(reopened)).toEqual(["発言 5"]);
    const kept = units(engine.handle({ type: "append", stream: "agent-2", chunks: [] }));
    expect(texts(kept)).toEqual(["発言 2"]);
  });

  it("画像の要求に Blob が返り、種類が media_type と同じ。units に base64 の文字列が入らない", async () => {
    const data = Buffer.from("png-bytes").toString("base64");
    const line = JSON.stringify({
      type: "user",
      uuid: "u-img",
      message: { role: "user", content: [{ type: "text", text: "見て" }, { type: "image", source: { type: "base64", media_type: "image/png", data } }] },
    });
    const engine = createTranscriptEngine();
    const reply = units(engine.handle({ type: "append", stream: "main", chunks: chunksOf([line], 1) }));
    expect(JSON.stringify(reply)).not.toContain(data);
    const human = reply.find((u) => u.kind === "human");
    if (human?.kind !== "human") throw new Error("人の発言が無い");
    const image = human.images[0];
    if (image === undefined) throw new Error("画像が無い");
    const blob = engine.handle({ type: "image", stream: "main", ref: image, id: 7 });
    expect(blob).toMatchObject({ type: "image", id: 7 });
    if (blob?.type !== "image") return;
    expect(blob.blob.type).toBe("image/png");
    expect(await blob.blob.text()).toBe("png-bytes");
  });

  it("壊れた base64 の画像の要求は error", () => {
    const line = JSON.stringify({ type: "user", uuid: "u-bad", message: { role: "user", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "!!!" } }] } });
    const engine = createTranscriptEngine();
    const reply = units(engine.handle({ type: "append", stream: "main", chunks: chunksOf([line], 1) }));
    const human = reply.find((u) => u.kind === "human");
    if (human?.kind !== "human" || human.images[0] === undefined) throw new Error("画像が無い");
    expect(engine.handle({ type: "image", stream: "main", ref: human.images[0], id: 1 })).toMatchObject({ type: "error", code: "bad_image", id: 1 });
  });

  it("source の要求に元の行の文がそのまま返り、落ちた行には null が返る", () => {
    const engine = createTranscriptEngine({ maxBytes: 700 });
    const all = chunksOf(Array.from({ length: 8 }, (_, i) => human(i)), 1);
    engine.handle({ type: "append", stream: "main", chunks: all.slice(0, 4) });
    const reply = units(engine.handle({ type: "append", stream: "main", chunks: all.slice(4) }));
    const last = reply.at(-1);
    if (last?.kind !== "human") throw new Error("人の発言が無い");
    expect(engine.handle({ type: "source", stream: "main", ref: last.source, id: 3 })).toEqual({ type: "source", id: 3, lines: [human(7)] });
    expect(engine.handle({ type: "source", stream: "main", ref: { lines: [0] }, id: 4 })).toEqual({ type: "source", id: 4, lines: null });
  });

  // 現状固定
  it("知らない流れへの画像と元の行の要求は、流れを開かずに断る", () => {
    const engine = createTranscriptEngine();
    expect(engine.handle({ type: "image", stream: "agent-x", ref: { line: 0, path: [0], mediaType: "image/png" } as never, id: 1 })).toEqual({ type: "error", code: "bad_image", id: 1 });
    expect(engine.handle({ type: "source", stream: "agent-x", ref: { lines: [0] }, id: 2 })).toEqual({ type: "source", id: 2, lines: null });
  });

  it("reset は、名前を渡せばその流れだけを、渡さなければすべての流れを空にする", () => {
    const engine = createTranscriptEngine();
    const heldIn = (stream: string) => texts(units(engine.handle({ type: "append", stream, chunks: [] })));
    const fill = () => ["main", "agent-a"].forEach((stream, i) => engine.handle({ type: "append", stream, chunks: chunksOf([human(i)], 1, 0, `f-${stream}`) }));
    fill();
    expect(engine.handle({ type: "reset", stream: "agent-a" })).toBeNull();
    expect([heldIn("main"), heldIn("agent-a")]).toEqual([["発言 0"], []]);
    fill();
    expect(engine.handle({ type: "reset" })).toBeNull();
    expect([heldIn("main"), heldIn("agent-a")]).toEqual([[], []]);
  });

  it("何も持たない流れは、最も古い連番が無く、前に読める分があるとする", () => {
    expect(createTranscriptEngine().handle({ type: "append", stream: "main", chunks: [] })).toEqual({ type: "units", stream: "main", units: [], oldestSeq: null, hasOlder: true, trimmedBefore: null, trimmedAfter: null, reload: [] });
  });

  it("handleWorkerMessage は engine へ振り分ける", () => {
    const engine = createTranscriptEngine();
    const reply = handleWorkerMessage(engine, { type: "append", stream: "main", chunks: chunksOf([human(1)], 1) });
    expect(texts(units(reply))).toEqual(["発言 1"]);
  });
});
