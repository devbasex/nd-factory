import { createHash } from "node:crypto";
import { appendFile, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHUNK_LIMIT, TAIL_BYTES } from "@nd-factory/contracts/machine-endpoint";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { continuesFrom, readChunk, tailDigest, watchFiles } from "../src/tail.ts";
import { jsonlLine } from "./fixtures/sessions.ts";
import { waitUntil } from "./fixtures/wait.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-tail-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

describe("readChunk", () => {
  it("最後の改行までを返し、返したバイト列が元のファイルの同じ範囲と同じ", async () => {
    const path = join(root, "a.jsonl");
    const body = jsonlLine(1) + jsonlLine(2) + '{"partial":';
    await writeFile(path, body);
    const result = await readChunk(path, 0);
    expect(result).not.toBeNull();
    const { bytes } = result as { bytes: Uint8Array };
    expect(Buffer.from(bytes).toString("utf8")).toBe(jsonlLine(1) + jsonlLine(2));
    // 続きの位置から読むと、改行の無い末尾は null（行の途中なので次の変化を待つ）
    expect(await readChunk(path, bytes.length)).toBeNull();
  });

  it("改行がちょうど末尾なら全部を返す", async () => {
    const path = join(root, "a.jsonl");
    await writeFile(path, jsonlLine(1));
    const result = (await readChunk(path, 0)) as { bytes: Uint8Array; size: number };
    expect(result.bytes.length).toBe(Buffer.byteLength(jsonlLine(1)));
    expect(result.size).toBe(result.bytes.length);
  });

  it("末尾の行が完成したら、その行を返す", async () => {
    const path = join(root, "a.jsonl");
    await writeFile(path, jsonlLine(1) + "{");
    const first = (await readChunk(path, 0)) as { bytes: Uint8Array };
    await appendFile(path, '"a":1}\n');
    const second = (await readChunk(path, first.bytes.length)) as { bytes: Uint8Array };
    expect(Buffer.from(second.bytes).toString("utf8")).toBe('{"a":1}\n');
  });

  it("256 KB ちょうどの行は改行つきで返す", async () => {
    const path = join(root, "a.jsonl");
    const line = Buffer.concat([Buffer.alloc(CHUNK_LIMIT - 1, 0x61), Buffer.from("\n")]);
    await writeFile(path, line);
    const result = (await readChunk(path, 0)) as { bytes: Uint8Array };
    expect(result.bytes.length).toBe(CHUNK_LIMIT);
  });

  it("256 KB を超える 1 行は 256 KB ずつにバイトで切れ、つなぐと元の行と同じ", async () => {
    const path = join(root, "a.jsonl");
    const original = Buffer.concat([Buffer.alloc(CHUNK_LIMIT * 2 + 100, 0x62), Buffer.from("\n")]);
    await writeFile(path, original);
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const result = await readChunk(path, offset);
      if (result === null || "shrunk" in result) break;
      parts.push(Buffer.from(result.bytes));
      offset += result.bytes.length;
    }
    expect(parts.map((part) => part.length)).toEqual([CHUNK_LIMIT, CHUNK_LIMIT, 101]);
    expect(Buffer.concat(parts).equals(original)).toBe(true);
  });

  it("UTF-8 の文字の途中で切れても、バイトのまま返す", async () => {
    const path = join(root, "a.jsonl");
    // 3 バイトの文字を並べ、256 KB の境目が文字の途中になるようにする
    const original = Buffer.from("あ".repeat(Math.ceil(CHUNK_LIMIT / 3) + 10) + "\n");
    await writeFile(path, original);
    const first = (await readChunk(path, 0)) as { bytes: Uint8Array };
    expect(first.bytes.length).toBe(CHUNK_LIMIT);
    expect(CHUNK_LIMIT % 3).not.toBe(0);
    const second = (await readChunk(path, first.bytes.length)) as { bytes: Uint8Array };
    expect(Buffer.concat([first.bytes, second.bytes]).equals(original)).toBe(true);
  });

  it("改行が無く 256 KB に満たなければ null", async () => {
    const path = join(root, "a.jsonl");
    await writeFile(path, "x".repeat(1000));
    expect(await readChunk(path, 0)).toBeNull();
  });

  it("ファイルが offset より短ければ shrunk。消えていても shrunk", async () => {
    const path = join(root, "a.jsonl");
    await writeFile(path, jsonlLine(1) + jsonlLine(2));
    await truncate(path, 5);
    expect(await readChunk(path, 100)).toEqual({ shrunk: true, size: 5 });
    expect(await readChunk(join(root, "gone.jsonl"), 100)).toEqual({ shrunk: true, size: 0 });
  });

  it("シンボリックリンクは開かない", async () => {
    const real = join(root, "real.jsonl");
    await writeFile(real, jsonlLine(1));
    await symlink(real, join(root, "link.jsonl"));
    await expect(readChunk(join(root, "link.jsonl"), 0)).rejects.toThrow();
  });
});

describe("tailDigest", () => {
  it("offset が 0 なら空の文字列", async () => {
    const path = join(root, "a.jsonl");
    await writeFile(path, jsonlLine(1));
    expect(await tailDigest(path, 0)).toBe("");
  });

  it("offset が 4,096 より小さければ 0 からの全部の要約値", async () => {
    const path = join(root, "a.jsonl");
    const body = Buffer.from(jsonlLine(1) + jsonlLine(2));
    await writeFile(path, body);
    expect(await tailDigest(path, body.length)).toBe(sha(body));
  });

  it("offset の直前の 4,096 バイトの要約値が、元のファイルの同じ範囲と合う", async () => {
    const path = join(root, "a.jsonl");
    const body = Buffer.from(jsonlLine(1, 3000) + jsonlLine(2, 3000) + jsonlLine(3, 10));
    await writeFile(path, body);
    const end = body.length - Buffer.byteLength(jsonlLine(3, 10));
    expect(await tailDigest(path, end)).toBe(sha(body.subarray(end - TAIL_BYTES, end)));
  });
});

describe("continuesFrom", () => {
  const prevBody = Buffer.from(jsonlLine(1, 2000) + jsonlLine(2, 2000) + jsonlLine(3, 2000));

  async function prevOf(path: string): Promise<{ offset: number; tailSha256: string }> {
    await writeFile(path, prevBody);
    return { offset: prevBody.length, tailSha256: await tailDigest(path, prevBody.length) };
  }

  it("前の会話ログをそのまま写して行を足したファイルで真", async () => {
    const prev = await prevOf(join(root, "old.jsonl"));
    await writeFile(join(root, "new.jsonl"), Buffer.concat([prevBody, Buffer.from(jsonlLine(4))]));
    expect(await continuesFrom(join(root, "new.jsonl"), prev)).toBe(true);
  });

  it("写した直後で、大きさが送信済みのオフセットとちょうど同じでも真", async () => {
    const prev = await prevOf(join(root, "old.jsonl"));
    await writeFile(join(root, "new.jsonl"), prevBody);
    expect(await continuesFrom(join(root, "new.jsonl"), prev)).toBe(true);
  });

  it("送信済みの範囲が 4,096 バイトより短くても判定できる", async () => {
    const short = Buffer.from(jsonlLine(1));
    await writeFile(join(root, "old.jsonl"), short);
    const prev = { offset: short.length, tailSha256: await tailDigest(join(root, "old.jsonl"), short.length) };
    await writeFile(join(root, "new.jsonl"), Buffer.concat([short, Buffer.from(jsonlLine(2))]));
    expect(await continuesFrom(join(root, "new.jsonl"), prev)).toBe(true);
  });

  it("頭が違うファイルと、送信済みのオフセットより短いファイルと、読めないファイルで偽", async () => {
    const prev = await prevOf(join(root, "old.jsonl"));
    await writeFile(join(root, "other.jsonl"), Buffer.concat([prevBody.subarray(0, prevBody.length - 3), Buffer.from("x"), prevBody.subarray(prevBody.length - 2)]));
    expect(await continuesFrom(join(root, "other.jsonl"), prev)).toBe(false);
    await writeFile(join(root, "short.jsonl"), prevBody.subarray(0, prevBody.length - 1));
    expect(await continuesFrom(join(root, "short.jsonl"), prev)).toBe(false);
    expect(await continuesFrom(join(root, "none.jsonl"), prev)).toBe(false);
  });
});

describe("watchFiles", () => {
  it("ファイルが変わると通知し、解くと止まる", async () => {
    const path = join(root, "a.jsonl");
    await writeFile(path, jsonlLine(1));
    let count = 0;
    const stop = watchFiles([path], () => (count += 1), { pollMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    const before = count;
    await appendFile(path, jsonlLine(2));
    await waitUntil(() => count > before);
    stop();
    const after = count;
    await appendFile(path, jsonlLine(3));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(count).toBe(after);
  });

  it("あとから現れるファイルも、確認の間隔で見つけて通知する", async () => {
    const path = join(root, "later.jsonl");
    let count = 0;
    const stop = watchFiles([path], () => (count += 1), { pollMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 60));
    await writeFile(path, jsonlLine(1));
    await waitUntil(() => count > 0);
    stop();
  });

  it("まだ無いファイルが現れたときと消えたときに、確認の間隔を待たずに通知する。隣のファイルの変化では通知しない", async () => {
    const path = join(root, "later.jsonl");
    let count = 0;
    const stop = watchFiles([path], () => (count += 1), { pollMs: 60_000 });
    await writeFile(join(root, "other.jsonl"), jsonlLine(1));
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(count).toBe(0);
    await writeFile(path, jsonlLine(1));
    await waitUntil(() => count > 0);
    const before = count;
    await rm(path);
    await waitUntil(() => count > before);
    stop();
  });
});
