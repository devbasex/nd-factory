import { DEV_CONTAINERS_MAX } from "@nd-factory/contracts/rows/local";
import { splitImageLines } from "@nd-factory/contracts/image-lines";
import type { MachineInput } from "@nd-factory/contracts/machine-endpoint";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rename, rm, stat, symlink, truncate, utimes, writeFile } from "node:fs/promises";
import { Server } from "node:net";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OUTDATED_FILE, REREGISTER_FLAG_FILE, SEND_AT_FILE } from "../src/client.ts";
import { tailDigest } from "../src/tail.ts";
import { loadSigner, SigningError } from "../src/keystore.ts";
import { CONTAINER_ID, createHarness, readRunState, type Harness } from "./fixtures/run-harness.ts";
import { readSendTimes } from "../src/client.ts";
import { startSocketServer, type FakeSocketServer } from "./fixtures/websocket.ts";
import { addSubagent, jsonlLine, makeAccount, replaceFile, sampleStatus, writeSessionFile, writeStatusFile } from "./fixtures/sessions.ts";
import { devContainersInputCommand } from "../src/dev-containers.ts";
import { DEV_DOCUMENT_PLACE_FILE } from "../src/shared-documents.ts";
import { collectCommand, createCollectorContext } from "../src/collect.ts";
import type { CommandRunner } from "../src/command.ts";
import { addContainerSession, collectExecs, fakeDocker, makeContainer, type FakeDocker } from "./fixtures/collector.ts";
import { readRunning, readStopMark, STOP_FILE } from "../src/pc-stops.ts";
import { APPLY_PENDING_FILE, restartServiceCommand } from "../src/install.ts";
import { PAUSE_LOG_FILE, pauseCommand, readPauseLog, resumeCommand, RUNTIME_STATUS_FILE, statusCommand } from "../src/status.ts";
import { fakeIo, startServer, TOKEN, type FakeServer } from "./support.ts";

let h: Harness | undefined;
let ws: FakeSocketServer | undefined;
afterEach(async () => {
  await h?.cleanup();
  h = undefined;
  await ws?.close();
  ws = undefined;
});

const sha = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
const transcript = (harness: Harness, name: string): string => join(harness.fake.projects, "-work-app", `${name}.jsonl`);
const key = (container: string, session: string): string => `${container}/${session}/`;

/** 会話ログを書き、そのセッションファイルを置く */
async function addSession(harness: Harness, id: string, over: { process?: { pid: number; started: string }; continues?: string[]; role?: "organizer" | "conductor"; content?: string; relay?: boolean; transcriptPath?: string; configDir?: string } = {}): Promise<string> {
  const path = over.transcriptPath ?? transcript(harness, id);
  if (over.content !== undefined) await writeFile(path, over.content);
  await writeSessionFile(harness.fake.relay, {
    id,
    containerId: CONTAINER_ID,
    role: over.role ?? "organizer",
    transcriptPath: path,
    ...(over.process === undefined ? {} : { process: over.process }),
    ...(over.continues === undefined ? {} : { continues: over.continues }),
    ...(over.configDir === undefined ? {} : { configDir: over.configDir }),
    ...(over.relay === undefined ? {} : { relay: over.relay }),
  });
  return path;
}

/** Claude Code の代わり。hook が受け取った文を、会話ログに発言として載せる */
async function land(relay: string, id: string): Promise<void> {
  const read = async (kind: string) => JSON.parse(await readFile(join(relay, "messages", `${id}.${kind}`), "utf8")) as { path: string; text: string };
  const content = `<system-reminder>\nStop hook blocking error from command "UserPromptSubmit": ${(await read("handed")).text}\n</system-reminder>`;
  await appendFile((await read("log")).path, `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`);
}

const chunkCount = (harness: Harness): number => harness.server.chunkRequests.length;
const heartbeatCount = (harness: Harness): number => harness.server.heartbeats.length;

describe("runCommand: 会話ログを読んで送る", () => {
  it("役割が organizer と conductor のセッションファイルが指す会話ログを、同じバイト列で、コンテナの ID を付けて 1 本の要求で送る", async () => {
    h = await createHarness();
    const listen = vi.spyOn(Server.prototype, "listen");
    const orgContent = jsonlLine(1) + jsonlLine(2, 50);
    const runContent = jsonlLine(3) + jsonlLine(4, 20) + jsonlLine(5);
    await addSession(h, "w-org", { role: "organizer", content: orgContent });
    await addSession(h, "w-impl", { role: "conductor", content: runContent });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await h.runUntil(() => h!.server.heartbeats.some((b) => b.sessions.length === 2));
    const beat = h.server.heartbeats.find((b) => b.sessions.length === 2)!;
    expect(beat.sessions.map((s) => [s.container_id, s.session_id, s.role]).sort()).toEqual([
      [CONTAINER_ID, "w-impl", "conductor"],
      [CONTAINER_ID, "w-org", "organizer"],
    ]);
    expect(beat.no_organizer).toBe(false);
    const request = h.server.chunkRequests[0]!;
    expect(request.chunks).toHaveLength(2);
    expect(request.chunks.every((c) => c.container_id === CONTAINER_ID)).toBe(true);
    expect(h.server.streams.get(key(CONTAINER_ID, "w-org"))!.toString("utf8")).toBe(orgContent);
    expect(h.server.streams.get(key(CONTAINER_ID, "w-impl"))!.toString("utf8")).toBe(runContent);
    const org = request.chunks.find((c) => c.session_id === "w-org")!;
    expect(org).toMatchObject({ role: "organizer", offset: 0, prev_tail_sha256: "", sha256: sha(orgContent) });
    // サービスへは自分からつなぐだけで、待ち受けのポートを開かない
    expect(listen).not.toHaveBeenCalled();
    listen.mockRestore();
  });

  it("4 本の会話に増えたバイト列から 4 つのチャンクを 1 本の要求に選び、後から増えた分は次の要求で続きから送る", async () => {
    h = await createHarness();
    const names = ["a", "b", "c", "d"];
    for (const name of names) await addSession(h, `w-${name}`, { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    expect(h.server.chunkRequests[0]!.chunks.map((c) => c.session_id).sort()).toEqual(names.map((n) => `w-${n}`));
    for (const name of names) await appendFile(transcript(h, `w-${name}`), jsonlLine(2));
    await h.runUntil(() => chunkCount(h!) >= 2);
    const second = h.server.chunkRequests[1]!;
    expect(second.chunks).toHaveLength(4);
    for (const chunk of second.chunks) {
      expect(chunk.offset).toBe(Buffer.byteLength(jsonlLine(1)));
      expect(chunk.prev_tail_sha256).toBe(sha(jsonlLine(1)));
    }
  });

  it("1 MB を超える分は、1 本に載らなかった会話を、2 秒以上ずつ空けて続けて送る", async () => {
    h = await createHarness();
    const big = (n: number): string => jsonlLine(n, 80_000).repeat(1); // 1 行が 約 240 KB
    for (const name of ["a", "b", "c", "d", "e", "f"]) await addSession(h, `w-${name}`, { content: big(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 2);
    const first = h.server.chunkRequests[0]!;
    expect(first.chunks.length).toBeLessThanOrEqual(5);
    const bodyBytes = first.chunks.reduce((sum, c) => sum + c.length, 0);
    expect(bodyBytes).toBeLessThanOrEqual(1_048_576);
    await h.runUntil(() => [...h!.server.streams.keys()].length === 6);
    for (const name of ["a", "b", "c", "d", "e", "f"]) expect(h.server.streams.get(key(CONTAINER_ID, `w-${name}`))!.toString("utf8")).toBe(big(1));
    // 要求と要求の間は、いつも 2 秒以上空ける
    for (let i = 1; i < h.times.length; i += 1) expect(h.times[i]! - h.times[i - 1]!).toBeGreaterThanOrEqual(2_000);
  });

  it("変化が無ければ、60 秒ごとのハートビートのほかは送らない", async () => {
    h = await createHarness({ server: { interval: 60 } });
    await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    const before = h.server.paths.length;
    await h.runFor(300_000, 10_000);
    const added = h.server.paths.slice(before);
    expect(added.length).toBeGreaterThanOrEqual(4);
    expect(added.every((path) => path.endsWith("/heartbeats/create"))).toBe(true);
    expect(chunkCount(h)).toBe(1);
  });

  it("セッションファイルが無いとき no_organizer を送り、あとから現れると、60 秒を待たずに次の要求をハートビートにする", async () => {
    h = await createHarness({ server: { interval: 60 } });
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 1);
    expect(h.server.heartbeats[0]).toMatchObject({ sessions: [], no_organizer: true });
    const first = h.clock.now();
    await addSession(h, "w-org", { content: jsonlLine(1) });
    await h.runUntil(() => heartbeatCount(h!) >= 2);
    expect(h.clock.now() - first).toBeLessThan(60_000);
    expect(h.server.heartbeats[1]).toMatchObject({ no_organizer: false });
    expect(h.server.heartbeats[1]!.sessions.map((s) => s.session_id)).toEqual(["w-org"]);
  });
});

describe("runCommand: 開かないもの", () => {
  it("範囲の外・.. を含むパス・シンボリックリンク・.jsonl でないパスを開かず、rejected_sessions に数える", async () => {
    h = await createHarness();
    await writeFile(join(h.root, "outside.jsonl"), jsonlLine(1));
    await writeFile(join(h.fake.projects, "-work-app", "notes.txt"), jsonlLine(1));
    await symlink(join(h.root, "outside.jsonl"), transcript(h, "ln"));
    await addSession(h, "w-out", { transcriptPath: join(h.root, "outside.jsonl") });
    await addSession(h, "w-dots", { transcriptPath: `${h.fake.projects}/-work-app/../-work-app/x.jsonl` });
    await addSession(h, "w-link", { transcriptPath: transcript(h, "ln") });
    await addSession(h, "w-txt", { transcriptPath: join(h.fake.projects, "-work-app", "notes.txt") });
    await addSession(h, "w-ok", { content: jsonlLine(9) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    expect(h.server.chunkRequests[0]!.chunks.map((c) => c.session_id)).toEqual(["w-ok"]);
    expect([...h.server.streams.keys()]).toEqual([key(CONTAINER_ID, "w-ok")]);
    await h.runUntil(() => h!.server.heartbeats.some((b) => b.rejected_sessions === 4));
    const heartbeat = h.server.heartbeats.find((b) => b.rejected_sessions === 4)!;
    expect(heartbeat.sessions.map((s) => s.session_id)).toEqual(["w-ok"]);
    // どのコンテナの会話かを、コンテナの ID で記録に残す（読めなければ会話の ID は空）。パスは残さない
    const unread = h.io.err.filter((line) => line.includes('"session_not_read"'));
    expect(unread.map((line) => (JSON.parse(line) as Record<string, unknown>)["session_id"])).toEqual(unread.map(() => CONTAINER_ID));
    expect(unread).not.toEqual([]);
    expect(unread.join("\n")).not.toContain(h.root);
    // 理由の種類とラッパーの ID だけをログに出し、パスと会話の中身を出さない
    const logged = h.io.err.join("\n");
    expect(logged).toContain("outside_volume");
    expect(logged).not.toContain(h.root);
  });

  it("relay: false のセッションの会話ログと status のファイルを開かず、ハートビートにも載せない", async () => {
    h = await createHarness();
    await addSession(h, "w-quiet", { content: jsonlLine(1), relay: false });
    await writeStatusFile(h.fake.relay, "w-quiet", sampleStatus());
    await addSession(h, "w-loud", { content: jsonlLine(2), role: "conductor" });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    expect([...h.server.streams.keys()]).toEqual([key(CONTAINER_ID, "w-loud")]);
    await h.runUntil(() => h!.server.heartbeats.some((b) => b.sessions.length > 0));
    expect(h.server.heartbeats.at(-1)!.sessions.map((s) => s.session_id)).toEqual(["w-loud"]);
    expect(h.server.chunkRequests.flatMap((r) => r.statuses ?? [])).toEqual([]);
    expect(h.server.heartbeats.flatMap((r) => r.statuses ?? [])).toEqual([]);
  });

  it("共有ディレクトリと会話ログに書かない", async () => {
    h = await createHarness();
    const path = await addSession(h, "w-org", { content: jsonlLine(1) + jsonlLine(2) });
    await writeStatusFile(h.fake.relay, "w-org", sampleStatus());
    const snapshot = async (): Promise<string> => {
      const files = [path, ...(await readdir(join(h!.fake.relay, "sessions"))).map((n) => join(h!.fake.relay, "sessions", n))];
      const parts: string[] = [];
      for (const file of files.sort()) {
        const info = await stat(file);
        parts.push(`${file}:${info.size}:${info.mtimeMs}:${sha(await readFile(file))}`);
      }
      return parts.join("\n") + `\nentries:${(await readdir(h!.fake.relay)).join(",")}`;
    };
    const before = await snapshot();
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await h.runFor(120_000, 10_000);
    expect(await snapshot()).toBe(before);
  });
});

describe("runCommand: 位置の食い違い", () => {
  it("ファイルが消えるか短くなったら「欠落範囲」のマーカーを送り、世代を進めた ID で 0 から送る", async () => {
    h = await createHarness();
    const original = jsonlLine(1, 100) + jsonlLine(2, 100);
    const path = await addSession(h, "w-org", { content: original });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    const firstId = h.server.chunkRequests[0]!.chunks[0]!.file_id;
    expect(firstId).toMatch(/-0$/);
    // 短くなる
    const shorter = jsonlLine(9);
    await writeFile(path, shorter);
    await h.runUntil(() => chunkCount(h!) >= 2);
    const marker = h.server.chunkRequests[1]!.chunks[0]!;
    expect(marker).toMatchObject({ gap: true, gap_reason: "missing", file_id: firstId, offset: Buffer.byteLength(original), sha256: "" });
    expect(marker.length).toBeGreaterThanOrEqual(1);
    await h.runUntil(() => chunkCount(h!) >= 3);
    const next = h.server.chunkRequests[2]!.chunks[0]!;
    expect(next.file_id).toMatch(/-1$/);
    expect(next.file_id.split("-")[0]).toBe(firstId.split("-")[0]);
    expect(next).toMatchObject({ offset: 0, sha256: sha(shorter) });
  });

  it("置き換わった会話ログが送信済みの位置より 256 KB 以上大きいときは、欠落範囲のマーカーを 256 KB ずつに分けて送る", async () => {
    h = await createHarness();
    const original = jsonlLine(1);
    const path = await addSession(h, "w-org", { content: original });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    const firstId = h.server.chunkRequests[0]!.chunks[0]!.file_id;
    // 別のファイル（inode が違う）に置き換わり、大きさが 256 KB を超えて増えた
    const replaced = jsonlLine(2, 50_000).repeat(3);
    await replaceFile(path, replaced);
    await h.runUntil(() => h!.server.chunkRequests.some((r) => r.chunks.some((c) => c.file_id !== firstId)));
    expect(h.server.invalid).toBe(0);
    const markers = h.server.chunkRequests.flatMap((r) => r.chunks).filter((c) => "gap" in c);
    expect(markers.length).toBeGreaterThanOrEqual(2);
    for (const marker of markers) expect(marker.length).toBeLessThanOrEqual(262_144);
    expect(markers[0]!.offset).toBe(Buffer.byteLength(original));
    expect(markers.reduce((sum, m) => sum + m.length, 0)).toBe(Buffer.byteLength(replaced) - Buffer.byteLength(original));
    const next = h.server.chunkRequests.flatMap((r) => r.chunks).find((c) => c.file_id !== firstId)!;
    expect(next.file_id).toMatch(/-1$/);
    expect(next.offset).toBe(0);
  });

  it("ファイルが消えたら「欠落範囲」のマーカーを送り、現れたら世代を進めた ID で 0 から送る", async () => {
    h = await createHarness();
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await rename(path, `${path}.moved`);
    await h.runUntil(() => chunkCount(h!) >= 2);
    expect(h.server.chunkRequests[1]!.chunks[0]).toMatchObject({ gap: true, gap_reason: "missing" });
    await writeFile(path, jsonlLine(5));
    await h.runUntil(() => chunkCount(h!) >= 3);
    expect(h.server.chunkRequests[2]!.chunks[0]).toMatchObject({ offset: 0 });
    expect(h.server.chunkRequests[2]!.chunks[0]!.file_id).toMatch(/-1$/);
  });

  it("log_changed で世代を進めて 0 から送り直す", async () => {
    let first = true;
    h = await createHarness({
      server: {
        outcome: (chunk) => {
          if (first && chunk.offset > 0) {
            first = false;
            return { result: "log_changed", expected_offset: 0 };
          }
          return undefined;
        },
      },
    });
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await appendFile(path, jsonlLine(2));
    await h.runUntil(() => chunkCount(h!) >= 3);
    const changed = h.server.chunkRequests[1]!.chunks[0]!;
    const resent = h.server.chunkRequests[2]!.chunks[0]!;
    expect(changed.file_id).toMatch(/-0$/);
    expect(resent).toMatchObject({ offset: 0 });
    expect(resent.file_id).toMatch(/-1$/);
    expect(h.server.streams.get(key(CONTAINER_ID, "w-org"))!.toString("utf8")).toBe(jsonlLine(1) + jsonlLine(1) + jsonlLine(2));
  });

  it("offset_gap で、応答の位置から読み直す", async () => {
    let triggered = false;
    h = await createHarness({
      server: {
        outcome: (chunk) => {
          if (!triggered && chunk.offset > 0) {
            triggered = true;
            return { result: "offset_gap", expected_offset: 5 };
          }
          return undefined;
        },
      },
    });
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await appendFile(path, jsonlLine(2));
    await h.runUntil(() => chunkCount(h!) >= 3);
    const reread = h.server.chunkRequests[2]!.chunks[0]!;
    expect(reread.offset).toBe(5);
    const content = Buffer.from(jsonlLine(1) + jsonlLine(2));
    expect(reread.prev_tail_sha256).toBe(sha(content.subarray(0, 5)));
    expect(reread.sha256).toBe(sha(content.subarray(5)));
  });

  it("deferred のチャンクは進めず、次の要求で同じチャンクを先に送る", async () => {
    let deferOnce = true;
    h = await createHarness({
      server: {
        outcome: (chunk) => {
          if (deferOnce && chunk.session_id === "w-b") {
            deferOnce = false;
            return { result: "deferred" };
          }
          return undefined;
        },
      },
    });
    await addSession(h, "w-a", { content: jsonlLine(1) });
    await addSession(h, "w-b", { content: jsonlLine(2) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 2);
    expect(h.server.chunkRequests[0]!.chunks.map((c) => c.session_id).sort()).toEqual(["w-a", "w-b"]);
    expect(h.server.chunkRequests[1]!.chunks.map((c) => c.session_id)).toEqual(["w-b"]);
    expect(h.server.chunkRequests[1]!.chunks[0]).toMatchObject({ offset: 0 });
  });

  it("再起動しても、送信済みのオフセットから続きだけを送る", async () => {
    h = await createHarness();
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await h.stop();
    await appendFile(path, jsonlLine(2));
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 2);
    expect(h.server.chunkRequests[1]!.chunks[0]).toMatchObject({ offset: Buffer.byteLength(jsonlLine(1)) });
    expect(h.server.streams.get(key(CONTAINER_ID, "w-org"))!.toString("utf8")).toBe(jsonlLine(1) + jsonlLine(2));
    expect((await readRunState(h.dir)).transcripts).toHaveLength(1);
  });
});

describe("runCommand: 終わった会話・切り替えた会話ログの残り", () => {
  it("セッションファイルが消えても、それまでに会話ログへ書かれた分を送り切る", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    // 60 秒の間隔の間に最後の応答を書いて、ラッパーが終わる（セッションファイルを消す）
    await appendFile(path, jsonlLine(2, 30));
    await rm(join(h.fake.relay, "sessions", "w-org.json"));
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-org"))?.toString("utf8") === jsonlLine(1) + jsonlLine(2, 30));
    expect(h.server.invalid).toBe(0);
  });

  it("セッションファイルが別の会話ログを指しても、前の会話ログの残りを先に送り切ってから、新しい会話ログを送る", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const first = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await appendFile(first, jsonlLine(2));
    await addSession(h, "w-org", { content: "別の会話の行\n", transcriptPath: transcript(h, "s2") });
    const expected = jsonlLine(1) + jsonlLine(2) + "別の会話の行\n";
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-org"))?.toString("utf8") === expected);
    expect(h.server.invalid).toBe(0);
  });

  it("別のラッパーで同じ会話ログを再開すると、前のラッパーの送信済みの位置を使わず、新しいラッパーへ 0 から送る", async () => {
    h = await createHarness();
    const content = jsonlLine(1) + jsonlLine(2);
    const path = await addSession(h, "w-a", { content });
    h.start();
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-a"))?.toString("utf8") === content);
    await rm(join(h.fake.relay, "sessions", "w-a.json"));
    await addSession(h, "w-b", { transcriptPath: path });
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-b"))?.toString("utf8") === content);
    const first = h.server.chunkRequests.flatMap((r) => r.chunks).find((c) => c.session_id === "w-b")!;
    expect(first).toMatchObject({ offset: 0, prev_tail_sha256: "" });
    const records = (await readRunState(h.dir)).transcripts ?? [];
    expect(records.map((r) => r.session_id).sort()).toEqual(["w-a", "w-b"]);
  });

  it("送っていない分を残して終わった会話ログを、別のラッパーが --no-relay で再開すると、前のラッパーの残りとしても送らない", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const path = await addSession(h, "w-a", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    // 60 秒の間隔の間に、ラッパー A が追記して終わり、ラッパー B が同じ会話ログを --no-relay で再開して追記する
    await appendFile(path, jsonlLine(2));
    await rm(join(h.fake.relay, "sessions", "w-a.json"));
    await addSession(h, "w-b", { transcriptPath: path, relay: false });
    await appendFile(path, jsonlLine(3, 40));
    await h.runFor(180_000);
    expect(h.server.streams.get(key(CONTAINER_ID, "w-a"))!.toString("utf8")).toBe(jsonlLine(1));
    expect([...h.server.streams.keys()]).toEqual([key(CONTAINER_ID, "w-a")]);
    expect(h.server.invalid).toBe(0);
  });

  it("終わった会話ログは、終わったのを見つけたときの大きさまでを送り、その後に書き足された分を送らない", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const path = await addSession(h, "w-a", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await appendFile(path, jsonlLine(2));
    await rm(join(h.fake.relay, "sessions", "w-a.json"));
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-a"))?.toString("utf8") === jsonlLine(1) + jsonlLine(2));
    // 送り切った後に、セッションファイルの無い会話ログへ書き足しても送らない
    await appendFile(path, jsonlLine(3));
    await h.runFor(180_000);
    expect(h.server.streams.get(key(CONTAINER_ID, "w-a"))!.toString("utf8")).toBe(jsonlLine(1) + jsonlLine(2));
  });
});

describe("runCommand: サブエージェントの会話", () => {
  const subKey = (container: string, session: string, agent: string): string => `${container}/${session}/${agent}`;
  const subChunks = (harness: Harness) => harness.server.chunkRequests.flatMap((r) => r.chunks).filter((c) => c.agent_id !== undefined);

  it("サブエージェントの会話ログを、同じバイト列で、本体の会話ログの ID と呼び出しの ID を付けて送り、あとから現れた分と増えた分も送る", async () => {
    h = await createHarness();
    const body = await addSession(h, "w-a", { content: jsonlLine(1) });
    const first = await addSubagent(body, "a1", jsonlLine(2, 30), "toolu_01");
    h.start();
    await h.runUntil(() => h!.server.streams.size === 2);
    const parent = h.server.chunkRequests.flatMap((r) => r.chunks).find((c) => c.agent_id === undefined)!;
    expect(subChunks(h)[0]).toMatchObject({ container_id: CONTAINER_ID, session_id: "w-a", agent_id: "a1", parent_file_id: parent.file_id, tool_use_id: "toolu_01", offset: 0 });
    expect(parent.parent_file_id).toBeUndefined();

    await appendFile(first, jsonlLine(3));
    await addSubagent(body, "b2", jsonlLine(4));
    await h.runUntil(() => h!.server.streams.size === 3 && h!.server.streams.get(subKey(CONTAINER_ID, "w-a", "a1"))!.length > Buffer.byteLength(jsonlLine(2, 30)));
    expect(h.server.streams.get(subKey(CONTAINER_ID, "w-a", "a1"))!.toString("utf8")).toBe(jsonlLine(2, 30) + jsonlLine(3));
    expect(h.server.streams.get(subKey(CONTAINER_ID, "w-a", "b2"))!.toString("utf8")).toBe(jsonlLine(4));
    expect(h.server.streams.get(key(CONTAINER_ID, "w-a"))!.toString("utf8")).toBe(jsonlLine(1));
    expect(h.server.heartbeats.at(-1)!.sessions).toHaveLength(1);
    expect(h.server.invalid).toBe(0);
  });

  it("本体の会話ログが消えても、本体の欠落範囲のマーカーにサブエージェントの記録を使わない", async () => {
    h = await createHarness();
    const body = await addSession(h, "w-a", { content: jsonlLine(1) });
    await addSubagent(body, "a1", jsonlLine(2, 30));
    h.start();
    await h.runUntil(() => h!.server.streams.size === 2);
    const bodyFile = h.server.chunkRequests.flatMap((r) => r.chunks).find((c) => c.agent_id === undefined)!.file_id;
    await rm(body);
    const gaps = () => h!.server.chunkRequests.flatMap((r) => r.chunks).filter((c) => "gap" in c);
    await h.runUntil(() => gaps().length >= 1);
    expect(gaps().map((c) => [c.file_id, c.agent_id])).toEqual([[bodyFile, undefined]]);
  });

  it("開発コンテナのサブエージェントの会話ログも、同じバイト列で、本体と結び付けて送る", async () => {
    h = await createHarness();
    const root = join(h.root, "nd-relay");
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const body = await addContainerSession(c1, "w-c1", { content: jsonlLine(1) });
    const path = await addSubagent(body, "a1", jsonlLine(2), "toolu_01");
    const quiet = await addContainerSession(c1, "w-quiet", { content: jsonlLine(8), relay: false });
    await addSubagent(quiet, "q1", jsonlLine(9));
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// 配布物の見本\n");
    h.start({ collector: createCollectorContext(fakeDocker(root, { ps: ["d1 running"] }).run, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => h!.server.streams.has(subKey("c1", "w-c1", "a1")) && h!.server.streams.has(key("c1", "w-c1")));
    await appendFile(path, jsonlLine(3));
    await h.runUntil(() => h!.server.streams.get(subKey("c1", "w-c1", "a1"))!.toString("utf8") === jsonlLine(2) + jsonlLine(3));
    const parent = h.server.chunkRequests.flatMap((r) => r.chunks).find((c) => c.agent_id === undefined)!;
    expect(subChunks(h)[0]).toMatchObject({ agent_id: "a1", parent_file_id: parent.file_id, tool_use_id: "toolu_01" });
    expect([...h.server.streams.keys()].sort()).toEqual([key("c1", "w-c1"), subKey("c1", "w-c1", "a1")]);
    expect(h.server.invalid).toBe(0);
  });

  it("本体が relay: false なら送らない。途中から --no-relay で再開した本体のサブエージェントの残りも送らない", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const quiet = await addSession(h, "w-q", { content: jsonlLine(1), relay: false });
    await addSubagent(quiet, "q1", jsonlLine(2));
    const body = await addSession(h, "w-a", { content: jsonlLine(1) });
    const path = await addSubagent(body, "a1", jsonlLine(2));
    h.start();
    await h.runUntil(() => h!.server.streams.size === 2);
    await appendFile(path, jsonlLine(3));
    await rm(join(h.fake.relay, "sessions", "w-a.json"));
    await writeSessionFile(h.fake.relay, { containerId: CONTAINER_ID, id: "w-b", transcriptPath: body, relay: false });
    await h.runFor(180_000);
    expect([...h.server.streams.keys()].sort()).toEqual([key(CONTAINER_ID, "w-a"), subKey(CONTAINER_ID, "w-a", "a1")]);
    expect(h.server.streams.get(subKey(CONTAINER_ID, "w-a", "a1"))!.toString("utf8")).toBe(jsonlLine(2));
  });

  it("一時停止の間は送らず、再開すると止めている間に書かれた範囲を paused のマーカーにする", async () => {
    h = await createHarness();
    const body = await addSession(h, "w-a", { content: jsonlLine(1) });
    const path = await addSubagent(body, "a1", jsonlLine(2));
    h.start();
    await h.runUntil(() => h!.server.streams.size === 2);
    await pauseCommand(h.dir, h.io.io, { nowMs: h.clock.now });
    await appendFile(path, jsonlLine(3));
    await addSubagent(body, "b2", jsonlLine(4));
    const before = chunkCount(h);
    await h.runFor(120_000);
    expect(chunkCount(h)).toBe(before);
    await resumeCommand(h.dir, h.io.io, { nowMs: h.clock.now });
    const gaps = () => subChunks(h!).filter((c) => "gap" in c);
    await h.runUntil(() => gaps().length === 2);
    expect(gaps().map((c) => [c.agent_id, c.offset, c.length, "gap_reason" in c && c.gap_reason]).sort()).toEqual([
      ["a1", Buffer.byteLength(jsonlLine(2)), Buffer.byteLength(jsonlLine(3)), "paused"],
      ["b2", 0, Buffer.byteLength(jsonlLine(4)), "paused"],
    ]);
    await appendFile(path, jsonlLine(5));
    await h.runUntil(() => h!.server.streams.get(subKey(CONTAINER_ID, "w-a", "a1"))!.toString("utf8") === jsonlLine(2) + jsonlLine(5));

    // 会話のディレクトリごと無くなったら、送らない範囲を消す
    await h.stop();
    await rm(join(h.fake.relay, "sessions", "w-a.json"));
    await rm(body);
    await rm(body.slice(0, -".jsonl".length), { recursive: true });
    h.start();
    await h.runFor(20_000);
    expect((await readRunState(h.dir)).paused_ranges).toEqual([]);
  });
});

describe("runCommand: status", () => {
  it("status のファイルを書き換えると、次のハートビートにその値がそのまま載り、変えなければ載らない。status だけの要求は作らない", async () => {
    h = await createHarness();
    await addSession(h, "w-org", { content: jsonlLine(1) });
    const first = sampleStatus();
    await writeStatusFile(h.fake.relay, "w-org", first);
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    // 最初のハートビートと会話ログの要求のどちらにも載りうるので、2 つを合わせて数える
    const allStatuses = (): { container_id: string; session_id: string; status: unknown }[] => [
      ...h!.server.heartbeats.flatMap((r) => r.statuses ?? []),
      ...h!.server.chunkRequests.flatMap((r) => r.statuses ?? []),
    ];
    expect(allStatuses()).toHaveLength(1);
    expect(allStatuses()[0]).toMatchObject({ container_id: CONTAINER_ID, session_id: "w-org", status: first });
    await h.runFor(30_000);
    expect(allStatuses()).toHaveLength(1);
    // 会話ログを変えずに何度書き換えても、要求は増えず、最後の値だけがハートビートに載る
    const before = h.server.chunkRequests.length;
    for (const cost of [1.5, 2]) {
      await writeStatusFile(h.fake.relay, "w-org", sampleStatus({ usd_metered: cost }));
      await h.runFor(4_000);
    }
    const second = sampleStatus({ updated_at: "2026-12-10T01:09:00Z", usd_metered: 2.5 });
    await writeStatusFile(h.fake.relay, "w-org", second);
    await h.runUntil(() => allStatuses().length >= 2);
    expect(allStatuses()[1]).toMatchObject({ status: second });
    expect(h.server.chunkRequests).toHaveLength(before);
  });

  it("形の違う status・大きすぎる status は送らず、会話ログは送る", async () => {
    h = await createHarness();
    await addSession(h, "w-org", { content: jsonlLine(1) });
    await writeStatusFile(h.fake.relay, "w-org", "{ broken");
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    expect(h.server.chunkRequests[0]!.statuses ?? []).toEqual([]);
    expect(h.io.err.join("\n")).toContain("invalid_json");
    await writeStatusFile(h.fake.relay, "w-org", { schema: 2 });
    await h.runFor(10_000);
    expect(h.server.invalid).toBe(0);
  });
});

describe("runCommand: アカウントの切り替え", () => {
  it("写した直後で行がまだ足されていないとき（大きさが送信済みのオフセットと同じ）は、何も送らず、あとの追記を続きから送る", async () => {
    h = await createHarness();
    const a1 = await makeAccount(h.fake, "a1");
    const a2 = await makeAccount(h.fake, "a2");
    const original = jsonlLine(1, 3000);
    await writeFile(join(a1, "projects", "-work-app", "s1.jsonl"), original);
    await writeSessionFile(h.fake.relay, { containerId: CONTAINER_ID, id: "w-org", transcriptPath: join(a1, "projects", "-work-app", "s1.jsonl"), configDir: a1 });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    const copied = join(a2, "projects", "-work-app", "s1.jsonl");
    await writeFile(copied, original);
    await writeSessionFile(h.fake.relay, { containerId: CONTAINER_ID, id: "w-org", transcriptPath: copied, configDir: a2 });
    await h.runFor(10_000);
    expect(chunkCount(h)).toBe(1);
    await appendFile(copied, jsonlLine(2));
    await h.runUntil(() => chunkCount(h!) >= 2);
    expect(h.server.chunkRequests[1]!.chunks[0]!.offset).toBe(Buffer.byteLength(original));
    expect(h.server.streams.get(key(CONTAINER_ID, "w-org"))!.toString("utf8")).toBe(original + jsonlLine(2));
  });

  it("頭の違うファイルへ切り替えたときは、新しい会話ログの ID で 0 から送る", async () => {
    h = await createHarness();
    const a1 = await makeAccount(h.fake, "a1");
    const a2 = await makeAccount(h.fake, "a2");
    await writeFile(join(a1, "projects", "-work-app", "s1.jsonl"), jsonlLine(1, 3000));
    await writeSessionFile(h.fake.relay, { containerId: CONTAINER_ID, id: "w-org", transcriptPath: join(a1, "projects", "-work-app", "s1.jsonl"), configDir: a1 });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    const firstId = h.server.chunkRequests[0]!.chunks[0]!.file_id;
    const other = join(a2, "projects", "-work-app", "s2.jsonl");
    // 前の会話ログの直前の 4 KB と合わない頭（会話の中身が違う）
    await writeFile(other, "別の会話の行\n".repeat(900));
    await writeSessionFile(h.fake.relay, { containerId: CONTAINER_ID, id: "w-org", transcriptPath: other, configDir: a2 });
    await h.runUntil(() => chunkCount(h!) >= 2);
    const next = h.server.chunkRequests[1]!.chunks[0]!;
    expect(next.file_id).not.toBe(firstId);
    expect(next.file_id).toMatch(/-0$/);
    expect(next.offset).toBe(0);
  });
});

describe("runCommand: 版と上限", () => {
  it("426 を受けると、それ以上送らずに終了コード 4 で止まり、outdated.json に最小の版が入る。新しい版で起動すると消して送る", async () => {
    let reject = true;
    h = await createHarness({
      server: { respondWith: () => (reject ? { status: 426, body: { type: "about:blank", status: 426, reason: "runtime_outdated", min_version: "9.9.9" } } : undefined) },
    });
    await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    expect(await h.finished()).toBe(4);
    const outdated = JSON.parse(await readFile(join(h.dir, OUTDATED_FILE), "utf8")) as Record<string, unknown>;
    expect(outdated["min_version"]).toBe("9.9.9");
    expect(chunkCount(h)).toBe(0);
    // 古い版のままで起動し直すと、何も送らずに終了コード 0 で終わる
    const paths = h.server.paths.length;
    h.start();
    expect(await h.finished()).toBe(0);
    expect(h.server.paths.length).toBe(paths);
    // 新しい版で起動すると outdated.json を消して送る
    reject = false;
    h.start({ version: "9.9.9" });
    await h.runUntil(() => chunkCount(h!) >= 1);
    await expect(stat(join(h.dir, OUTDATED_FILE))).rejects.toThrow();
  });

  it("429 storage_limit と Retry-After: 30 を受けると、30 秒の間チャンクを送らず、ハートビートは送る。30 秒の後に同じ位置から送る", async () => {
    let limited = true;
    h = await createHarness({
      server: { respondWith: (kind) => (kind === "chunks" && limited ? { status: 429, headers: { "Retry-After": "30" }, body: { type: "about:blank", status: 429, reason: "storage_limit" } } : undefined) },
    });
    await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => h!.server.paths.filter((p) => p.endsWith("/local_messages/create")).length >= 1);
    const limitedAt = h.clock.now();
    limited = false;
    const chunkPaths = (): number => h!.server.paths.filter((p) => p.endsWith("/local_messages/create")).length;
    const seen = chunkPaths();
    await h.runFor(29_000);
    expect(chunkPaths()).toBe(seen);
    expect(h.server.streams.size).toBe(0);
    await h.runUntil(() => h!.server.streams.size === 1);
    expect(h.clock.now() - limitedAt).toBeGreaterThanOrEqual(30_000);
    // 送信済みのオフセットは進んでいなかったので、同じ位置（0）から送る
    expect(h.server.chunkRequests[0]!.chunks[0]).toMatchObject({ offset: 0 });
    expect(h.server.streams.get(key(CONTAINER_ID, "w-org"))!.toString("utf8")).toBe(jsonlLine(1));
  });

  it("429 request_limit の間は、ハートビートも送らない", async () => {
    let limited = true;
    h = await createHarness({
      server: { respondWith: (kind) => (kind === "heartbeat" && limited ? { status: 429, headers: { "Retry-After": "120" }, body: { type: "about:blank", status: 429, reason: "request_limit" } } : undefined) },
    });
    h.start();
    await h.runUntil(() => h!.server.paths.length >= 1);
    limited = false;
    const start = h.clock.now();
    await h.runFor(119_000);
    expect(h.server.paths).toHaveLength(1);
    await h.runUntil(() => h!.server.paths.length >= 2);
    expect(h.clock.now() - start).toBeGreaterThanOrEqual(119_000);
  });

  it("登録し直しが要る印があれば、何も送らずに終了コード 0 で終わる", async () => {
    h = await createHarness();
    await writeFile(join(h.dir, REREGISTER_FLAG_FILE), "x");
    h.start();
    expect(await h.finished()).toBe(0);
    expect(h.server.paths).toHaveLength(0);
  });

  // NOTE: 現状固定（#1350 で起動の前の確かめを runLocked から分ける前に、登録を終えていないときの終わり方を固定する）
  it("登録を終えていなければ、何も送らずに登録を促して終了コード 1 で終わる", async () => {
    h = await createHarness({ state: { token: undefined } });
    h.start();
    expect(await h.finished()).toBe(1);
    expect(h.io.err.join("\n")).toContain("登録を終えていません。先に register を実行してください");
    expect(h.server.paths).toHaveLength(0);
  });

  it("別の run が動いていれば終了コード 1", async () => {
    h = await createHarness();
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 1);
    const second = (await import("../src/run.ts")).runCommand(h.dir, h.io.io, { version: "0.1.0", nowMs: h.clock.now, sleep: h.clock.sleep });
    expect(await second).toBe(1);
  });

  it("401 の machine_deleted で終了コード 3 で止まる", async () => {
    h = await createHarness({ server: { respondWith: () => ({ status: 401, body: { type: "about:blank", status: 401, reason: "machine_deleted" } }) } });
    // 止めるものの無い Docker
    h.start({ sessionDocker: async () => ({ code: 0, stdout: "", stderr: "" }) });
    expect(await h.finished()).toBe(3);
  });

  it("送らない設定（register で続けないを選んだ）なら、会話ログを送らず、ハートビートの sessions も空", async () => {
    h = await createHarness({ state: { send_declined: true } });
    await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 2);
    expect(chunkCount(h)).toBe(0);
    expect(h.server.heartbeats.every((beat) => beat.sessions.length === 0)).toBe(true);
  });

  it("送る時刻のファイルが無いときは、最初の要求の前に 600 秒待つ", async () => {
    h = await createHarness({ sendAt: "missing" });
    h.start();
    await h.runFor(599_000, 10_000);
    expect(h.server.paths).toHaveLength(0);
    await h.runUntil(() => h!.server.paths.length >= 1);
    expect(h.clock.now() - (await import("./fixtures/run-harness.ts")).START_MS).toBeGreaterThanOrEqual(600_000);
  });
});

describe("runCommand: WebSocket と wake", () => {
  it("wake を受けると、60 秒の間隔を待たずに、前の要求から 2 秒の後にハートビートを送る", async () => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1 && ws!.open() === 1);
    await h.runFor(3_000);
    const before = heartbeatCount(h);
    const at = h.clock.now();
    h.expectWake();
    await ws.sendAndWait({ type: "wake" });
    await h.runUntil(() => heartbeatCount(h!) > before);
    expect(h.clock.now() - at).toBeLessThan(5_000);
  });

  it("指示の合図を送っている途中に受けても、並べて送らず、答えを受けたら 2 秒を空けずに次の 1 本で受け取る", async () => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    await addSession(h, "w-org", { content: jsonlLine(1) });
    let inFlight = 0;
    let most = 0;
    let signal: (() => Promise<void>) | null = null;
    const sent: { path: string; at: number }[] = [];
    h.start({
      fetch: async (url, init) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        sent.push({ path: String(url), at: h!.clock.now() });
        // 会話のチャンクの答えを待つ間に、合図を届ける
        if (signal !== null && String(url).endsWith("/local_messages/create")) {
          const send = signal;
          signal = null;
          await send();
        }
        try {
          return await fetch(url, init);
        } finally {
          inFlight -= 1;
        }
      },
    });
    await h.runUntil(() => chunkCount(h!) >= 1 && ws!.open() === 1);
    await h.runFor(3_000);
    const chunks = chunkCount(h);
    signal = async () => await ws!.sendAndWait({ type: "session" });
    await addSession(h, "w-next", { content: jsonlLine(2) });
    await h.runUntil(() => chunkCount(h!) > chunks && sent.some(({ path }) => path.endsWith("/session_instructions/list")));
    const at = sent.findIndex(({ path }) => path.endsWith("/session_instructions/list"));
    expect(sent[at - 1]!.path).toMatch(/\/local_messages\/create$/);
    expect(sent[at]!.at - sent[at - 1]!.at).toBeLessThan(2_000);
    expect(most).toBe(1);
  });

  it.each([
    { arrival: "すぐ届く", delayMs: 0 },
    { arrival: "遅れて届く", delayMs: 100 },
  ])("wake の後に送るものが無ければ、ハートビートを送る（応答で 2 秒の間隔を受けるため）: $arrival", async ({ delayMs }) => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 1 && ws!.open() === 1);
    await h.runFor(10_000);
    const beats = heartbeatCount(h);
    h.expectWake();
    await ws.sendAndWait({ type: "wake" }, delayMs);
    await h.runUntil(() => heartbeatCount(h!) > beats);
    expect(h.clock.now() - START_MS_OF(h)).toBeLessThan(60_000);
  });

  it("$connect も、ほかの要求と同じ列に並べて 2 秒以上空け、送る時刻のファイルに入れる", async () => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 2, socketUrl: ws.url } });
    await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1 && ws!.connects.length >= 1);
    await h.runFor(20_000);
    const times = (await readSendTimes(h.dir)) ?? [];
    expect(times.length).toBe(h.server.paths.length + ws.connects.length);
    for (let i = 1; i < times.length; i += 1) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(2_000);
  });

  it("WebSocket が切れている間は、間隔を 15 秒までにする", async () => {
    ws = await startSocketServer();
    ws.rejectWith(503);
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await appendFile(path, jsonlLine(2));
    const at = h.clock.now();
    await h.runUntil(() => chunkCount(h!) >= 2);
    expect(h.clock.now() - at).toBeLessThanOrEqual(17_000);
    expect(ws.connects.length).toBeGreaterThanOrEqual(1);
  });

  it("切れたら待ってつなぎ直し、つなぎ直した後の wake でも起きる", async () => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1 && ws!.open() === 1);
    ws.dropAll();
    await h.runUntil(() => ws!.connects.length >= 2 && ws!.open() === 1);
    await appendFile(path, jsonlLine(2));
    h.expectWake();
    await ws.sendAndWait({ type: "wake" });
    await h.runUntil(() => chunkCount(h!) >= 2);
    expect(h.server.streams.get(key(CONTAINER_ID, "w-org"))!.toString("utf8")).toBe(jsonlLine(1) + jsonlLine(2));
  });

  it("ping に pong が返らない接続は、切れたと見てつなぎ直し、つなぎ直した後の wake でも起きる", async () => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start({ pingMs: 20, pongTimeoutMs: 40 });
    await h.runUntil(() => chunkCount(h!) >= 1 && ws!.open() === 1);
    // 途中の NAT が接続を捨てた形。サーバーからは切らない
    ws.silenceAll();
    await h.runUntil(() => ws!.connects.length >= 2 && h!.io.err.some((line) => line.includes('"wake_closed"')));
    await h.runUntil(() => ws!.open() >= 1 && h!.io.err.filter((line) => line.includes('"wake_connected"')).length >= 2);
    await appendFile(path, jsonlLine(2));
    h.expectWake();
    await ws.sendAndWait({ type: "wake" });
    await h.runUntil(() => chunkCount(h!) >= 2);
    expect(h.server.streams.get(key(CONTAINER_ID, "w-org"))!.toString("utf8")).toBe(jsonlLine(1) + jsonlLine(2));
  });

  it("つなぎ直したら、60 秒の間隔を待たずにフロントからの入力を読む", async () => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 1 && ws!.open() === 1);
    await h.runFor(3_000);
    const lists = (): number => h!.server.paths.filter((p) => p.endsWith("/local_inputs/list")).length;
    const before = lists();
    ws.dropAll();
    await h.runUntil(() => ws!.connects.length >= 2 && ws!.open() === 1);
    const at = h.clock.now();
    await h.runUntil(() => lists() > before);
    expect(h.clock.now() - at).toBeLessThan(5_000);
  });

  it("接続の始まりと、終わりの理由・つながっていた長さをログに残す", async () => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 1 && ws!.open() === 1);
    await h.runFor(30_000);
    ws.dropAll();
    await h.runUntil(() => ws!.connects.length >= 2 && ws!.open() === 1);
    const lines = h.io.err.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.filter((line) => line["msg"] === "wake_connected").map((line) => line["reconnect"])).toEqual([false, true]);
    const closed = lines.filter((line) => line["msg"] === "wake_closed");
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ reason: "closed" });
    expect(closed[0]!["connected_ms"]).toBeGreaterThanOrEqual(30_000);
  });

  it("握手が 401 のときは、次の HTTP の応答で nonce を受けた後につなぎ直す", async () => {
    ws = await startSocketServer();
    ws.rejectWith(401);
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    h.start();
    await h.runUntil(() => ws!.connects.length >= 1);
    await h.runFor(40_000);
    expect(ws.connects).toHaveLength(1);
    ws.rejectWith(undefined);
    await h.runUntil(() => ws!.open() === 1);
    expect(ws.connects.length).toBe(2);
    expect(heartbeatCount(h)).toBeGreaterThanOrEqual(2);
  });
});

function START_MS_OF(harness: Harness): number {
  return harness.times[0] ?? 0;
}

void [truncate, tailDigest, replaceFile];

/** 偽の nd-relay と偽の docker を用意し、収集コンテナを使う `run` を始める */
async function startWithCollector(harness: Harness, fake: FakeDocker): Promise<void> {
  await writeFile(join(harness.dir, "nd-runtime.mjs"), "// 配布物の見本\n");
  harness.start({ collector: createCollectorContext(fake.run, {}, join(harness.dir, "nd-runtime.mjs")) });
}
/** PC のシェルで始めた会話を、0.2 台までが読んでいた場所に置く。会話ログのパスを返す */
async function addPcSession(harness: Harness, id: string, content: string): Promise<string> {
  const path = join(harness.fake.home, ".claude", "projects", "-work-app", `${id}.jsonl`);
  await replaceFile(path, content);
  await mkdir(join(harness.dir, "relay", "sessions"), { recursive: true });
  await writeSessionFile(join(harness.dir, "relay"), { id, containerId: "host", transcriptPath: path });
  return path;
}
const relayRoot = async (harness: Harness): Promise<string> => {
  const root = join(harness.root, "nd-relay");
  await mkdir(root, { recursive: true });
  return root;
};

describe("runCommand: 開発コンテナの会話（収集コンテナ）", () => {

  it("2 つのコンテナ（c1 に 2 つ・c2 に 1 つのオーガナイザー）の会話が 1 つの要求に載り、places に c1 と c2 が名前つきで並ぶ。PC の会話は載らない", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1-aaaaaa", { name: "開発 1", dockerId: "d1" });
    const c2 = await makeContainer(root, "c2-bbbbbb", { name: "開発 2", dockerId: "d2" });
    await rm(h.fake.relay, { recursive: true });
    const pc = await addPcSession(h, "w-pc", jsonlLine(1));
    await addContainerSession(c1, "w-c1a", { content: jsonlLine(2) });
    await addContainerSession(c1, "w-c1b", { content: jsonlLine(3) });
    await addContainerSession(c2, "w-c2", { content: jsonlLine(4) });
    const fake = fakeDocker(root, { ps: ["d1 running", "d2 running"] });
    await startWithCollector(h, fake);
    // 新しく見つけたセッションファイルの会話ログは次の回から読む（設計書の決定 13）。まず全部が届くのを待つ
    const sent = (): number => h!.server.streams.size;
    await h.runUntil(() => sent() === 3);
    // 3 つの会話に同時に増えた分は、同じ回の exec で受け、1 本の要求に載る
    const paths = [pc, ...["w-c1a", "w-c1b"].map((id) => join(c1.projects, "-work-app", `${id}.jsonl`)), join(c2.projects, "-work-app", "w-c2.jsonl")];
    for (const path of paths) await appendFile(path, jsonlLine(9));
    const before = h.server.chunkRequests.length;
    const execsBefore = collectExecs(fake).length;
    await h.runUntil(() => h!.server.chunkRequests.length > before);
    const request = h.server.chunkRequests[before]!;
    expect(collectExecs(fake).length - execsBefore).toBe(1);
    expect(request.chunks.map((c) => [c.container_id, c.session_id]).sort()).toEqual([
      ["c1-aaaaaa", "w-c1a"],
      ["c1-aaaaaa", "w-c1b"],
      ["c2-bbbbbb", "w-c2"],
    ]);
    expect(h.server.streams.get(key("c1-aaaaaa", "w-c1a"))!.toString("utf8")).toBe(jsonlLine(2) + jsonlLine(9));
    expect(h.server.streams.get(key("c2-bbbbbb", "w-c2"))!.toString("utf8")).toBe(jsonlLine(4) + jsonlLine(9));
    await h.runUntil(() => h!.server.heartbeats.some((b) => b.places !== undefined && b.sessions.length === 3));
    const beat = h.server.heartbeats.filter((b) => b.places !== undefined && b.sessions.length === 3).at(-1)!;
    expect(beat.collector).toBe("running");
    expect(beat.places!.map((p) => [p.container_id, p.container_name, p.state])).toEqual([
      ["c1-aaaaaa", "開発 1", "running"],
      ["c2-bbbbbb", "開発 2", "running"],
    ]);
    expect(beat.sessions.filter((s) => s.container_id === "c1-aaaaaa").map((s) => [s.session_id, s.container_name])).toEqual([
      ["w-c1a", "開発 1"],
      ["w-c1b", "開発 1"],
    ]);
    expect([...h.server.streams.keys()]).not.toContainEqual(expect.stringContaining("w-pc"));
    expect(JSON.stringify([h.server.heartbeats, h.server.chunkRequests])).not.toContain("w-pc");
  });

  it("c1 を止めた形（会話ログが増えない・docker ps で exited）でも、c2 の増えた分は届き続け、places の c1 が stopped になる", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const c2 = await makeContainer(root, "c2", { dockerId: "d2" });
    await addContainerSession(c1, "w-c1", { content: jsonlLine(2) });
    const p2 = await addContainerSession(c2, "w-c2", { content: jsonlLine(3) });
    const fake = fakeDocker(root, { ps: ["d1 running", "d2 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => h!.server.streams.has(key("c1", "w-c1")) && h!.server.streams.has(key("c2", "w-c2")));
    fake.ps = ["d1 exited", "d2 running"];
    await appendFile(p2, jsonlLine(5));
    await h.runUntil(() => h!.server.streams.get(key("c2", "w-c2"))!.length === Buffer.byteLength(jsonlLine(3) + jsonlLine(5)));
    await h.runUntil(() => h!.server.heartbeats.at(-1)?.places?.find((p) => p.container_id === "c1")?.state === "stopped");
    const places = h.server.heartbeats.at(-1)!.places!;
    expect(places.find((p) => p.container_id === "c2")!.state).toBe("running");
    expect(h.server.streams.get(key("c1", "w-c1"))!.toString("utf8")).toBe(jsonlLine(2));
  });

  it("collect の exec が失敗した回は位置を進めず、次の回に同じ位置から送る", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const p1 = await addContainerSession(c1, "w-c1", { content: jsonlLine(2) });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => h!.server.streams.has(key("c1", "w-c1")));
    fake.failExec = true;
    const execsBefore = collectExecs(fake).length;
    await appendFile(p1, jsonlLine(3));
    await h.runUntil(() => h!.server.heartbeats.at(-1)?.collector === "not_running");
    // ログには失敗の種類だけを残す（#3172）
    const lines = h.io.err.filter((line) => line.includes("collector_unavailable"));
    expect(lines.at(-1)).toContain("exec");
    expect(lines.join("\n")).not.toContain(root);
    expect(collectExecs(fake).length).toBeGreaterThan(execsBefore);
    expect(h.server.streams.get(key("c1", "w-c1"))!.toString("utf8")).toBe(jsonlLine(2));
    expect(h.server.heartbeats.at(-1)!.places).toBeUndefined();
    fake.failExec = false;
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))!.length === Buffer.byteLength(jsonlLine(2) + jsonlLine(3)));
    const resumed = h.server.chunkRequests.flatMap((r) => r.chunks).filter((c) => c.container_id === "c1").at(-1)!;
    expect(resumed).toMatchObject({ offset: Buffer.byteLength(jsonlLine(2)), prev_tail_sha256: sha(jsonlLine(2)) });
  });

  it("開発コンテナのセッションファイルが消えても、それまでに会話ログへ書かれた分を送り切る", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const p1 = await addContainerSession(c1, "w-c1", { content: jsonlLine(1) });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => h!.server.streams.has(key("c1", "w-c1")));
    // 60 秒の間隔の間に最後の応答を書いて、ラッパーが終わる（セッションファイルを消す）
    await appendFile(p1, jsonlLine(2, 30));
    await rm(join(c1.dir, "sessions", "w-c1.json"));
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))?.toString("utf8") === jsonlLine(1) + jsonlLine(2, 30));
    expect(h.server.invalid).toBe(0);
  });

  it("終わった回に開発コンテナの会話ログが読めなくても（読む量の上限・一時的な失敗）、読めた回に最後の応答を送り切る", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const p1 = await addContainerSession(c1, "w-c1", { content: jsonlLine(1) });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => h!.server.streams.has(key("c1", "w-c1")));
    // 最後の応答を書いてラッパーが終わった回から、しばらく会話ログが reads に返らない
    fake.hiddenReads.add(p1);
    await appendFile(p1, jsonlLine(2, 30));
    await rm(join(c1.dir, "sessions", "w-c1.json"));
    const execsBefore = collectExecs(fake).length;
    await h.runUntil(() => collectExecs(fake).length >= execsBefore + 3);
    // 読めない間に書き足された分も、終端を決める前なので送る
    await appendFile(p1, jsonlLine(3, 30));
    fake.hiddenReads.clear();
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))?.toString("utf8") === jsonlLine(1) + jsonlLine(2, 30) + jsonlLine(3, 30));
    expect(h.server.invalid).toBe(0);
  });

  it("開発コンテナで 4 KB 未満の追記を送った直後に別のアカウントの projects へ写しても、前の会話ログの ID を引き継ぎ、送り直さない", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const original = jsonlLine(1, 3000) + jsonlLine(2, 3000);
    const p1 = await addContainerSession(c1, "w-c1", { content: original });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))?.toString("utf8") === original);
    const firstId = h.server.chunkRequests.flatMap((r) => r.chunks).find((c) => c.container_id === "c1")!.file_id;
    // 小さい追記を送った直後（送った後の要約値がまだ空の間）に、別のアカウントの projects へ写して行を足す
    await appendFile(p1, jsonlLine(3));
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))!.toString("utf8") === original + jsonlLine(3));
    await mkdir(join(c1.dir, "accounts", "a2", "projects", "-work-app"), { recursive: true });
    const copied = join(c1.dir, "accounts", "a2", "projects", "-work-app", "s1.jsonl");
    await addContainerSession(c1, "w-c1", { transcriptPath: copied, content: original + jsonlLine(3) + jsonlLine(4) });
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))!.length >= Buffer.byteLength(original + jsonlLine(3) + jsonlLine(4)));
    const chunks = h.server.chunkRequests.flatMap((r) => r.chunks).filter((c) => c.container_id === "c1");
    expect(chunks.at(-1)).toMatchObject({ file_id: firstId, offset: Buffer.byteLength(original + jsonlLine(3)) });
    expect(h.server.streams.get(key("c1", "w-c1"))!.toString("utf8")).toBe(original + jsonlLine(3) + jsonlLine(4));
    expect(new Set(chunks.map((c) => c.file_id))).toEqual(new Set([firstId]));
  });

  it("開発コンテナで別のアカウントの projects へ会話を写して行を足したときは、前の会話ログの ID と送信済みのオフセットを引き継いで続きだけを送る", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const original = jsonlLine(1, 3000) + jsonlLine(2, 3000);
    await addContainerSession(c1, "w-c1", { content: original });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))?.toString("utf8") === original);
    const firstId = h.server.chunkRequests.flatMap((r) => r.chunks).find((c) => c.container_id === "c1")!.file_id;
    // 元のバイト列を変えずに別のアカウントの projects へ写して、行を足す
    await mkdir(join(c1.dir, "accounts", "a2", "projects", "-work-app"), { recursive: true });
    const copied = join(c1.dir, "accounts", "a2", "projects", "-work-app", "s1.jsonl");
    await addContainerSession(c1, "w-c1", { transcriptPath: copied, content: original + jsonlLine(3) });
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))!.length >= Buffer.byteLength(original + jsonlLine(3)));
    const chunks = h.server.chunkRequests.flatMap((r) => r.chunks).filter((c) => c.container_id === "c1");
    expect(chunks.at(-1)).toMatchObject({ file_id: firstId, offset: Buffer.byteLength(original) });
    // 写した分を送り直さず、1 本の会話として元の行が重ならず欠けずに並ぶ
    expect(h.server.streams.get(key("c1", "w-c1"))!.toString("utf8")).toBe(original + jsonlLine(3));
    expect(new Set(chunks.map((c) => c.file_id))).toEqual(new Set([firstId]));
  });

  for (const [collector, expected] of [
    ["missing", "not_used"],
    ["stopped", "not_running"],
    ["no-docker", "docker_unavailable"],
  ] as const) {
    it(`収集コンテナが ${collector} のとき、ハートビートの collector が ${expected} になり、PC の会話も送らない`, async () => {
      h = await createHarness();
      const root = await relayRoot(h);
      await addPcSession(h, "w-pc", jsonlLine(1));
      const fake = fakeDocker(root, { collector });
      await startWithCollector(h, fake);
      await h.runUntil(() => h!.server.heartbeats.length >= 2);
      expect(h.server.heartbeats.at(-1)!.sessions).toEqual([]);
      expect(chunkCount(h)).toBe(0);
      expect(h.server.heartbeats.at(-1)).toMatchObject({ collector: expected });
      expect(h.server.heartbeats.at(-1)!.places).toBeUndefined();
      expect(collectExecs(fake)).toHaveLength(0);
    });
  }

  it("1 日に 1 回、消したコンテナのディレクトリを片付け、その時刻を状態に書く", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    await makeContainer(root, "c1", { dockerId: "d1" });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => fake.calls.some((c) => c.input?.includes('"op":"sweep"') === true));
    await h.runFor(10_000);
    const sweeps = (): number => fake.calls.filter((c) => c.input?.includes('"op":"sweep"') === true).length;
    expect(sweeps()).toBe(1);
    expect((await readRunState(h.dir)).last_sweep_at).toBeTypeOf("number");
  });

  it("後片付けが失敗しても、次の回ごとに打ち直さない", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    await makeContainer(root, "c1", { dockerId: "d1" });
    const fake = fakeDocker(root);
    // docker ps だけが失敗する（後片付けは Docker のコンテナの並びを得られずに止まる）
    const run = fake.run;
    fake.run = async (args, opts) => (args[0] === "ps" ? { code: 1, stdout: "", stderr: "error" } : run(args, opts));
    await startWithCollector(h, fake);
    await h.runFor(30_000);
    expect(fake.calls.filter((c) => c.args[0] === "ps").length).toBeLessThanOrEqual(1 + Math.ceil(30_000 / 60_000));
    expect((await readRunState(h.dir)).last_sweep_at).toBeUndefined();
  });
});

describe("runCommand: フロントからの問いへの答え", () => {
  const QUESTION = `${"0123456789abcdef".repeat(2)}-1`;
  const inputId = (n: number): string => `inp_0190a0b0-0000-7000-8000-${String(n).padStart(12, "0")}`;
  const inputOf = (n: number, over: Partial<MachineInput> = {}): MachineInput => ({ input_id: inputId(n), container_id: CONTAINER_ID, session_id: "w-org", question_id: QUESTION, answers: ["はい"], state: "pending", ...over });
  const fileOf = (relay: string, kind: string): string => join(relay, "questions", `w-org.${QUESTION}.${kind}`);
  const openIn = async (relay: string): Promise<void> => {
    await mkdir(join(relay, "questions"), { recursive: true });
    await writeFile(fileOf(relay, "open"), "");
  };
  /** 待っている hook と、その後の PostToolUse の代わり。置いた答えを読み、結果に変える */
  const consume = async (relay: string, delivered: boolean): Promise<unknown> => {
    const answer = JSON.parse(await readFile(fileOf(relay, "answer"), "utf8")) as { input_id: string };
    await writeFile(fileOf(relay, "result"), JSON.stringify({ input_id: answer.input_id, delivered }));
    await rm(fileOf(relay, "answer"));
    await rm(fileOf(relay, "open"));
    return answer;
  };
  const states = (harness: Harness): string[] => harness.server.inputResults.map((r) => r.state);
  const lastQuestions = (harness: Harness): unknown => harness.server.heartbeats.at(-1)?.sessions.find((s) => s.session_id === "w-org")?.open_questions;
  const placed = (relay: string): boolean => existsSync(fileOf(relay, "answer"));

  it("開いた問いをすぐに知らせ、受け取った答えは渡し始めたことを記してから置き、通った結果を返して片付け、問いが閉じたことを知らせる", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const relay = h.fake.relay;
    await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    expect(lastQuestions(h)).toBeUndefined();
    await openIn(relay);
    h.server.inputs = [inputOf(1)];
    await h.runUntil(() => lastQuestions(h!) !== undefined, 20);
    expect(lastQuestions(h)).toEqual([QUESTION]);
    await h.runUntil(() => placed(relay), 20);
    expect(states(h)).toEqual(["claimed"]);
    expect(await consume(relay, true)).toEqual({ input_id: inputId(1), answers: ["はい"] });
    await h.runUntil(() => h!.server.inputs.length === 0 && lastQuestions(h!) === undefined, 50);
    expect(h.server.inputResults).toEqual([{ input_id: inputId(1), state: "claimed" }, { input_id: inputId(1), state: "delivered" }]);
    await h.settle();
    expect(await readdir(join(relay, "questions"))).toEqual([]);
    expect(h.server.invalid).toBe(0);
    for (let i = 1; i < h.times.length; i += 1) expect(h.times[i]! - h.times[i - 1]!).toBeGreaterThanOrEqual(2_000);
  });

  it("もう閉じた問いへの答えは置かずに、問いが閉じたことを理由に failed を返し、渡す前に取り下げられた答えは置かない", async () => {
    h = await createHarness();
    const relay = h.fake.relay;
    await addSession(h, "w-org", { content: jsonlLine(1) });
    h.server.inputs = [inputOf(1)];
    h.start();
    await h.runUntil(() => h!.server.inputs.length === 0);
    expect(h.server.inputResults).toEqual([{ input_id: inputId(1), state: "failed", failure: "not_delivered", cause: "question_closed" }]);
    await openIn(relay);
    h.server.inputs = [inputOf(2)];
    await h.runUntil(() => {
      // 一覧を渡した後、claimed が届く前に取り下げる
      if (h!.server.paths.filter((p) => p.endsWith("/local_inputs/list")).length >= 2) h!.server.inputs = [];
      return h!.server.inputResults.length >= 2;
    });
    await h.runFor(10_000);
    expect(placed(relay)).toBe(false);
  });

  it("答えを置いた後に問いが閉じて会話が終わると failed を返し、終わった会話の問いが閉じたことを 1 度だけ知らせる", async () => {
    h = await createHarness();
    const relay = h.fake.relay;
    await addSession(h, "w-org", { content: jsonlLine(1) });
    await openIn(relay);
    h.server.inputs = [inputOf(1)];
    h.start();
    await h.runUntil(() => placed(relay));
    for (const kind of ["open", "answer"]) await rm(fileOf(relay, kind));
    await rm(join(relay, "sessions", "w-org.json"));
    await h.runUntil(() => h!.server.inputs.length === 0);
    await h.runFor(130_000);
    expect(states(h)).toEqual(["claimed", "failed"]);
    expect(h.server.inputResults.at(-1)).toMatchObject({ failure: "not_delivered", cause: "question_closed" });
    const told = h.server.heartbeats.map((b) => b.sessions.map((s) => s.open_questions ?? [])).filter((s) => s.length > 0);
    expect(told).toEqual([[[QUESTION]], [[]]]);
  });

  it("WebSocket の input の通知で、ハートビートを待たずに受け取る", async () => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    const relay = h.fake.relay;
    await addSession(h, "w-org", { content: jsonlLine(1) });
    await openIn(relay);
    h.start();
    await h.runUntil(() => ws!.open() === 1 && chunkCount(h!) >= 1);
    await h.runFor(5_000);
    const beats = heartbeatCount(h);
    h.server.inputs = [inputOf(1)];
    await ws.sendAndWait({ type: "input" });
    await h.runUntil(() => placed(relay), 20);
    expect(heartbeatCount(h)).toBe(beats);
  });

  it("開発コンテナの問いにも、収集コンテナを通して答えを置き、結果を受け取る", async () => {
    h = await createHarness();
    const volume = join(h.root, "nd-relay");
    const container = await makeContainer(volume, "c1", { dockerId: "d1" });
    await addContainerSession(container, "w-org", { content: jsonlLine(1) });
    await openIn(container.dir);
    h.server.inputs = [inputOf(1, { container_id: "c1" })];
    const docker = fakeDocker(volume, { ps: ["d1 running"] });
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// bundle");
    h.start({ collector: createCollectorContext(docker.run, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => placed(container.dir) && lastQuestions(h!) !== undefined);
    expect(lastQuestions(h)).toEqual([QUESTION]);
    await consume(container.dir, true);
    await h.runUntil(() => h!.server.inputs.length === 0);
    expect(states(h)).toEqual(["claimed", "delivered"]);
    await h.settle();
    expect(await readdir(join(container.dir, "questions"))).toEqual([]);
  });
});

describe("runCommand: フロントから会話へ送る文", () => {
  const inputId = (n: number): string => `inp_0190a0b0-0000-7000-8000-${String(n).padStart(12, "0")}`;
  const inputOf = (n: number, over: Partial<MachineInput> = {}): MachineInput => ({ input_id: inputId(n), container_id: CONTAINER_ID, session_id: "w-org", question_id: null, answers: ["テストも足して"], state: "pending", ...over });
  const fileOf = (relay: string, kind: string): string => join(relay, "messages", `w-org.${kind}`);
  const placed = (relay: string): boolean => existsSync(fileOf(relay, "message"));
  const states = (harness: Harness): string[] => harness.server.inputResults.map((r) => r.state);
  /** 会話の様子を変える hook の代わり */
  const become = async (relay: string, phase: "idle" | "busy"): Promise<void> => {
    await mkdir(join(relay, "messages"), { recursive: true });
    if (phase === "busy") await rm(fileOf(relay, "idle"), { force: true });
    await writeFile(fileOf(relay, phase), "1");
  };
  /** 待っている hook の代わり。置いた文を受け取り、作業中にする。`landed` なら、Claude Code が文を会話ログに載せる */
  const take = async (relay: string, landed = true): Promise<unknown> => {
    const message = JSON.parse(await readFile(fileOf(relay, "message"), "utf8")) as unknown;
    await rename(fileOf(relay, "message"), fileOf(relay, "handed"));
    if (landed) await land(relay, "w-org");
    await become(relay, "busy");
    return message;
  };
  const started = async (phase: "idle" | "busy", inputs: MachineInput[] = [inputOf(1)]): Promise<{ harness: Harness; relay: string }> => {
    h = await createHarness();
    await addSession(h, "w-org", { content: jsonlLine(1) });
    await become(h.fake.relay, phase);
    h.server.inputs = inputs;
    h.start();
    return { harness: h, relay: h.fake.relay };
  };

  it("作業中でも、作業の終わりを待たずに、出所の 1 行を付けて文を置き、hook が受け取るまで待ち、渡したことを返して片付ける（#1023）", async () => {
    const { harness, relay } = await started("busy");
    await harness.runUntil(() => placed(relay));
    // ツールの実行が長くても、渡せなかったとしない
    await harness.runFor(130_000);
    expect(states(harness)).toEqual(["claimed"]);
    expect(await take(relay)).toEqual({ input_id: inputId(1), text: "（nd-factory のフロントから ops が送った）\nテストも足して" });
    await harness.runUntil(() => harness.server.inputs.length === 0);
    await harness.settle();
    expect(states(harness)).toEqual(["claimed", "delivered"]);
    expect(await readdir(join(relay, "messages"))).toEqual(["w-org.busy"]);
    expect(harness.server.invalid).toBe(0);
  });

  it("「会話に対処を頼む」の文は、人の印でなく、nd-factory が送った依頼と出所と押した人を書いた 1 行を付けて渡す（#1085）", async () => {
    const { harness, relay } = await started("idle", [inputOf(1, { answers: ["見本: 止まっています"], origin: "ask_conversation" })]);
    await harness.runUntil(() => placed(relay));
    const { text } = (await take(relay)) as { text: string };
    expect(text).toBe("（nd-factory が送った依頼。人が書いた文ではない。出所: 「会話に対処を頼む」を ops が押した）\n見本: 止まっています");
    expect(text).not.toMatch(/nd-factory の(フロント|画面)から/);
  });

  it.each([
    ["acceptance_start", "テスト開始"],
    ["acceptance_drop", "このテストは要らない"],
  ] as const)("受け入れテストの依頼（%s）を読めると名乗って受け取り、分かれた文を改行でつないで「%s」の出所で渡す（#2686）", async (origin, label) => {
    const { harness, relay } = await started("idle", [inputOf(1, { answers: ["見本の頭", "見本の続き"], origin })]);
    await harness.runUntil(() => placed(relay));
    expect(((await take(relay)) as { text: string }).text).toBe(`（nd-factory が送った依頼。人が書いた文ではない。出所: 「${label}」を ops が押した）\n見本の頭\n見本の続き`);
  });

  it("別のセッションから届いた文は、人の印とも仕組みの文の印とも違う、送り元の短いセッション ID を書いた 1 行を付けて渡す（#2080）", async () => {
    const { harness, relay } = await started("idle", [inputOf(1, { answers: ["#12 を流して"], origin: "session_message", from_short_id: 12 })]);
    await harness.runUntil(() => placed(relay));
    const { text } = (await take(relay)) as { text: string };
    expect(text).toMatch(/^（nd-factory の別のセッション S12 から届いた依頼。.*人が書いた文ではない。.*）\n#12 を流して$/);
    expect(text).not.toMatch(/^（nd-factory (のフロント|が送った)/);
    expect(harness.server.invalid).toBe(0);
  });

  it("別のセッションから届いた文は、答えの形でも、開いている質問と承認待ちを解かず、会話の文として渡る（#2080）", async () => {
    const { harness, relay } = await started("busy", [inputOf(1, { answers: ["はい"], origin: "session_message", from_short_id: 12 })]);
    const question = `w-org.${"0123456789abcdef".repeat(2)}-1.open`;
    await mkdir(join(relay, "questions"), { recursive: true });
    await writeFile(join(relay, "questions", question), "");
    await harness.runUntil(() => placed(relay));
    await take(relay);
    await harness.runUntil(() => harness.server.inputs.length === 0);
    expect(states(harness)).toEqual(["claimed", "delivered"]);
    // 質問は開いたままで、答えも、承認への答えの結果も無い
    expect(await readdir(join(relay, "questions"))).toEqual([question]);
    expect(harness.server.heartbeats.at(-1)?.sessions.find((s) => s.session_id === "w-org")?.open_questions).toHaveLength(1);
    expect(harness.server.paths.filter((path) => path.includes("approval"))).toEqual([]);
  });

  it("hook が受け取っても会話ログに載らない文は、渡したとせず、待つ長さを過ぎたら渡せなかったと返し、次の文を渡せる（#841）", async () => {
    const { harness, relay } = await started("idle");
    await harness.runUntil(() => placed(relay));
    await take(relay, false);
    await harness.runFor(50_000);
    expect(states(harness)).toEqual(["claimed"]);
    await harness.runUntil(() => harness.server.inputs.length === 0);
    expect(states(harness)).toEqual(["claimed", "failed"]);
    expect(harness.server.inputResults.at(-1)).toMatchObject({ failure: "unconfirmed" });
    await harness.settle();
    expect(await readdir(join(relay, "messages"))).toEqual(["w-org.busy"]);
    // 同じ中身でもう一度送る
    await become(relay, "idle");
    harness.server.inputs = [inputOf(2)];
    await harness.runUntil(() => placed(relay));
    await take(relay);
    await harness.runUntil(() => harness.server.inputs.length === 0);
    expect(states(harness)).toEqual(["claimed", "failed", "claimed", "delivered"]);
  });

  it("渡し始める前に取り下げた文は、渡さない", async () => {
    const { harness, relay } = await started("busy");
    await harness.runUntil(() => harness.server.paths.some((p) => p.endsWith("/local_inputs/list")));
    harness.server.inputs = [];
    await harness.runUntil(() => states(harness).length === 1);
    await harness.runFor(10_000);
    expect(placed(relay)).toBe(false);
  });

  it("置いた文が渡らないまま作業が始まっても、置いたままにし、1 回だけ渡す", async () => {
    const { harness, relay } = await started("idle");
    await harness.runUntil(() => placed(relay));
    await become(relay, "busy");
    await harness.runFor(10_000);
    expect(placed(relay)).toBe(true);
    await take(relay);
    await harness.runUntil(() => harness.server.inputs.length === 0);
    expect(states(harness)).toEqual(["claimed", "delivered"]);
  });

  it("渡した直後に起き直しても、同じ文を二度置かず、渡したことを返す", async () => {
    const { harness, relay } = await started("idle");
    await harness.runUntil(() => placed(relay));
    await harness.stop();
    await take(relay);
    await become(relay, "idle");
    harness.start();
    await harness.runUntil(() => harness.server.inputs.length === 0);
    expect(placed(relay)).toBe(false);
    expect(states(harness)).toEqual(["claimed", "delivered"]);
  });

  it("文を受け取れない会話（終わった・対話でない）への文は、渡せなかったと返す", async () => {
    h = await createHarness();
    await addSession(h, "w-org", { content: jsonlLine(1) });
    h.server.inputs = [inputOf(1)];
    h.start();
    await h.runUntil(() => h!.server.inputs.length === 0);
    expect(h.server.inputResults).toEqual([{ input_id: inputId(1), state: "failed", failure: "not_delivered", cause: "no_terminal" }]);
  });

  it("作業中に送った文は、待つ間にセッションを停止しても捨てず、再開すると 1 回だけ渡す（#849）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const volume = join(h.root, "nd-relay");
    const container = await makeContainer(volume, id, { dockerId: "d9" });
    const session = () => addContainerSession(container, "w-org", { content: jsonlLine(1), continues: [] });
    await session();
    await become(container.dir, "busy");
    h.server.inputs = [inputOf(1, { container_id: id })];
    const docker = fakeDocker(volume, { ps: ["d9 running"] });
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// bundle");
    const collector = createCollectorContext(docker.run, {}, join(h.dir, "nd-runtime.mjs"));
    h.start({ collector });
    await h.runUntil(() => placed(container.dir));
    // 停止: SessionEnd の hook が、会話と文の印を消す
    docker.ps = ["d9 exited"];
    await rm(join(container.dir, "sessions", "w-org.json"));
    for (const kind of ["busy", "message"]) await rm(fileOf(container.dir, kind));
    await h.runFor(330_000, 20_000);
    expect(states(h)).toEqual(["claimed", "pending"]);
    // 止まっている間に nd ランタイムが起き直しても、捨てない
    await h.stop();
    h.start({ collector });
    await h.runFor(60_000);
    expect(states(h)).toEqual(["claimed", "pending"]);
    expect(h.server.inputs).toHaveLength(1);
    // 再開
    docker.ps = ["d9 running"];
    await session();
    await become(container.dir, "idle");
    await h.runUntil(() => placed(container.dir));
    await take(container.dir);
    await h.runUntil(() => h!.server.inputs.length === 0);
    await become(container.dir, "idle");
    await h.runFor(130_000, 10_000);
    expect(states(h)).toEqual(["claimed", "pending", "claimed", "delivered"]);
    expect(placed(container.dir)).toBe(false);
    expect(h.server.invalid).toBe(0);
  });

  describe("画像を添えた文（#1045）", () => {
    const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
    const GIF = Buffer.from("R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==", "base64");
    type Image = NonNullable<MachineInput["images"]>[number];
    let store: FakeServer | null = null;
    afterEach(async () => {
      await store?.close();
      store = null;
    });
    /** 一時置き場の代わり。`status` の順に応え、尽きたら 200 で画像を返す */
    const withImages = async (bodies: readonly Buffer[], { status = [], over = {} }: { status?: readonly number[]; over?: Partial<Image> } = {}) => {
      const left = [...status];
      const server = await startServer((req, res) => {
        res.statusCode = left.shift() ?? 200;
        res.end(res.statusCode === 200 ? bodies[Number(req.path.slice(1))] : "");
      });
      store = server;
      h = await createHarness();
      const { relay } = h.fake;
      await addSession(h, "w-org", { content: jsonlLine(1) });
      await become(relay, "idle");
      const images = bodies.map((body, i): Image => ({ image_id: `img_0190a0b0-0000-7000-8000-00000000000${i}`, type: i === 0 ? "image/png" : "image/gif", bytes: body.length, sha256: createHash("sha256").update(body).digest("hex"), url: `${server.origin}/${i}`, ...over }));
      h.server.inputs = [inputOf(1, { images })];
      h.start();
      return { harness: h, relay, server };
    };
    const pathOf = (relay: string, name: string): string => join(relay, "images", inputId(1), name);

    it("画像を共有ディレクトリに書き、文の後ろにパスを 1 枚 1 行で添えて渡す", async () => {
      const { harness, relay } = await withImages([PNG, GIF]);
      await harness.runUntil(() => placed(relay));
      expect(await readFile(pathOf(relay, "1.png"))).toEqual(PNG);
      expect(await readFile(pathOf(relay, "2.gif"))).toEqual(GIF);
      const text = `（nd-factory のフロントから ops が送った）\nテストも足して\n[画像 1] ${pathOf(relay, "1.png")}\n[画像 2] ${pathOf(relay, "2.gif")}`;
      expect(await take(relay)).toEqual({ input_id: inputId(1), text });
      expect(splitImageLines(text).paths).toEqual([pathOf(relay, "1.png"), pathOf(relay, "2.gif")]);
      await harness.runUntil(() => harness.server.inputs.length === 0);
      expect(states(harness)).toEqual(["claimed", "delivered"]);
      // 渡した後も、Claude が読み直せるように残す
      expect(existsSync(pathOf(relay, "1.png"))).toBe(true);
    });

    it.each([
      ["SHA-256", { sha256: "0".repeat(64) }],
      ["大きさ", { bytes: 1 }],
      ["種類", { type: "image/jpeg" }],
    ] as const)("%s が求めたものと違う画像は書かず、文も渡さずに、届いていないと返す", async (_name, over) => {
      const { harness, relay, server } = await withImages([PNG], { over });
      await harness.runUntil(() => harness.server.inputs.length === 0);
      expect(harness.server.inputResults.at(-1)).toEqual({ input_id: inputId(1), state: "failed", failure: "not_delivered" });
      expect([placed(relay), existsSync(join(relay, "images"))]).toEqual([false, false]);
      expect(server.requests).toHaveLength(1);
    });

    it("取り出し先の期限が切れていたら、入力を受け取り直して取る", async () => {
      const { harness, relay } = await withImages([PNG], { status: [403] });
      await harness.runUntil(() => placed(relay));
      expect(harness.server.paths.filter((p) => p.endsWith("/local_inputs/list"))).toHaveLength(2);
      expect(existsSync(pathOf(relay, "1.png"))).toBe(true);
    });

    it("3 回続けて取れなければ、届いていないと返し、次の文を渡せる", async () => {
      const { harness, relay, server } = await withImages([PNG], { status: [403, 403, 403] });
      await harness.runUntil(() => harness.server.inputs.length === 0);
      expect(server.requests).toHaveLength(3);
      expect(harness.server.inputResults.at(-1)).toMatchObject({ state: "failed", failure: "not_delivered" });
      harness.server.inputs = [inputOf(2)];
      await harness.runUntil(() => placed(relay));
    });
  });

  describe("中継が会話を切り替えたとき", () => {
    const at = (relay: string, id: string, kind: string): string => join(relay, "messages", `${id}.${kind}`);
    const begin = async (server: Parameters<typeof createHarness>[0] = {}): Promise<{ harness: Harness; relay: string }> => {
      h = await createHarness(server);
      await addSession(h, "w-org", { content: jsonlLine(1), continues: [] });
      await become(h.fake.relay, "idle");
      h.start();
      await h.runUntil(() => h!.server.streams.has(key(CONTAINER_ID, "w-org")));
      return { harness: h, relay: h.fake.relay };
    };
    /** 前の会話の SessionEnd の hook の代わり。渡した印は残る */
    const end = async (relay: string): Promise<void> => {
      await rm(join(relay, "sessions", "w-org.json"));
      for (const kind of ["idle", "busy", "message"]) await rm(fileOf(relay, kind), { force: true });
    };
    /** 渡せなかった文について残したログ */
    const undelivered = (harness: Harness) => harness.io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "message_not_delivered");
    const resumeAs = async (harness: Harness, id: string, continues: string[]): Promise<void> => {
      await addSession(harness, id, { content: jsonlLine(2), continues });
      await writeFile(at(harness.fake.relay, id, "busy"), "1");
    };

    it("前の会話へ置いてまだ渡っていない文は、失敗にせず待たせ、続きの会話へ 1 回だけ渡す", async () => {
      const { harness, relay } = await begin();
      harness.server.inputs = [inputOf(1)];
      await harness.runUntil(() => placed(relay));
      await end(relay);
      await harness.runFor(60_000);
      expect(states(harness)).toEqual(["claimed", "pending"]);
      await resumeAs(harness, "w-next", ["w-org"]);
      await harness.runUntil(() => harness.server.heartbeats.at(-1)!.sessions.some((s) => s.session_id === "w-next" && s.continues === "w-org"));
      await rm(at(relay, "w-next", "busy"));
      await writeFile(at(relay, "w-next", "idle"), "1");
      await harness.runUntil(() => existsSync(at(relay, "w-next", "message")));
      await rename(at(relay, "w-next", "message"), at(relay, "w-next", "handed"));
      await land(relay, "w-next");
      await harness.runUntil(() => harness.server.inputs.length === 0);
      await harness.runFor(10_000);
      expect(states(harness)).toEqual(["claimed", "pending", "claimed", "delivered"]);
      expect(existsSync(at(relay, "w-next", "message"))).toBe(false);
      expect(existsSync(at(relay, "w-next", "handed"))).toBe(false);
      expect(harness.server.invalid).toBe(0);
    });

    it("会話の一覧を読んでから文を置くまでに前の会話が終わっても、シークレットの知らせを失敗にせず、続きの会話へ 1 回だけ渡す（#2043）", async () => {
      const { harness, relay } = await begin();
      harness.server.inputs = [inputOf(1, { origin: "secrets_given" })];
      await harness.runUntil(() => harness.server.paths.some((p) => p.endsWith("/local_inputs/list")));
      await end(relay);
      await harness.runFor(20_000);
      expect(states(harness)).toEqual(["claimed", "pending"]);
      await resumeAs(harness, "w-next", ["w-org"]);
      await harness.runUntil(() => existsSync(at(relay, "w-next", "message")));
      await rename(at(relay, "w-next", "message"), at(relay, "w-next", "handed"));
      await land(relay, "w-next");
      await harness.runUntil(() => harness.server.inputs.length === 0);
      await harness.runFor(10_000);
      expect(states(harness)).toEqual(["claimed", "pending", "claimed", "delivered"]);
      expect(existsSync(at(relay, "w-next", "message"))).toBe(false);
      expect(undelivered(harness)).toEqual([]);
    });

    it("続きの会話が始まらず渡せなかった知らせは、理由と出所を診断のログに残し、文の中身は書かない（#2043）", async () => {
      const { harness, relay } = await begin({ server: { interval: 60 } });
      harness.server.inputs = [inputOf(1, { origin: "secrets_given", answers: ["見本の知らせ ACME_TOKEN"] })];
      await harness.runUntil(() => placed(relay));
      await end(relay);
      await harness.runUntil(() => harness.server.inputs.length === 0);
      expect(harness.server.inputResults.at(-1)).toEqual({ input_id: inputId(1), state: "failed", failure: "not_delivered", cause: "no_terminal" });
      await harness.settle();
      expect(undelivered(harness)).toMatchObject([{ session_id: CONTAINER_ID, conversation_id: "w-org", reason: "no_terminal", origin: "secrets_given" }]);
      expect(harness.io.err.join("\n")).not.toContain("ACME_TOKEN");
    });

    it("前の会話へ渡した直後に切り替わった文は、続きの会話へ二度渡さない", async () => {
      const { harness, relay } = await begin();
      harness.server.inputs = [inputOf(1)];
      await harness.runUntil(() => placed(relay));
      await harness.stop();
      await take(relay);
      await end(relay);
      await resumeAs(harness, "w-next", ["w-org"]);
      await writeFile(at(relay, "w-next", "idle"), "1");
      harness.start();
      await harness.runUntil(() => harness.server.inputs.length === 0);
      expect(states(harness)).toEqual(["claimed", "delivered"]);
      expect(existsSync(at(relay, "w-next", "message"))).toBe(false);
    });
  });

  it("開発コンテナの会話にも、収集コンテナを通して文を置き、結果を受け取る", async () => {
    h = await createHarness();
    const volume = join(h.root, "nd-relay");
    const container = await makeContainer(volume, "c1", { dockerId: "d1" });
    await addContainerSession(container, "w-org", { content: jsonlLine(1) });
    await become(container.dir, "idle");
    h.server.inputs = [inputOf(1, { container_id: "c1" })];
    const docker = fakeDocker(volume, { ps: ["d1 running"] });
    await writeFile(join(h.dir, "nd-runtime.mjs"), "// bundle");
    h.start({ collector: createCollectorContext(docker.run, {}, join(h.dir, "nd-runtime.mjs")) });
    await h.runUntil(() => placed(container.dir));
    await take(container.dir);
    await h.runUntil(() => h!.server.inputs.length === 0);
    await h.settle();
    expect(states(h)).toEqual(["claimed", "delivered"]);
    expect(await readdir(join(container.dir, "messages"))).toEqual(["w-org.busy"]);
  });
});

describe("runCommand: 一時停止（pause・resume）", () => {
  const pause = (harness: Harness): Promise<number> => pauseCommand(harness.dir, harness.io.io, { nowMs: harness.clock.now });
  const resume = (harness: Harness): Promise<number> => resumeCommand(harness.dir, harness.io.io, { nowMs: harness.clock.now });
  const markers = (harness: Harness) => harness.server.chunkRequests.flatMap((r) => r.chunks).filter((c) => "gap" in c);
  const bytes = (...parts: string[]): number => Buffer.byteLength(parts.join(""));
  const pauseLogGone = async (harness: Harness): Promise<boolean> => (await readPauseLog(harness.dir)).length === 0;

  it("paused を置くと、チャンクと status を送らず、60 秒ごとのハートビートが paused: true で sessions・statuses が空になり、WebSocket を閉じる。消すと、止めている間に書かれた範囲が paused のマーカーになり、その後ろから送る", async () => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    await writeStatusFile(h.fake.relay, "w-org", sampleStatus());
    h.start();
    await h.runUntil(() => h!.server.streams.size === 1 && ws!.open() === 1);
    expect(await pause(h)).toBe(0);
    await appendFile(path, jsonlLine(2));
    await writeStatusFile(h.fake.relay, "w-org", sampleStatus({ updated_at: "2026-12-10T01:09:00Z" }));
    const chunksBefore = chunkCount(h);
    const beatsBefore = heartbeatCount(h);
    await h.runFor(200_000);
    await h.runUntil(() => ws!.open() === 0);
    expect(chunkCount(h)).toBe(chunksBefore);
    const beats = h.server.heartbeats.slice(beatsBefore);
    expect(beats.length).toBeGreaterThanOrEqual(3);
    for (const beat of beats) {
      expect(beat.paused).toBe(true);
      expect(beat.sessions).toEqual([]);
      expect(beat.statuses).toBeUndefined();
      expect(beat.places).toBeUndefined();
    }
    const beatTimes = h.times.filter((_, i) => i >= h!.server.paths.length - beats.length && h!.server.paths[i]!.endsWith("/heartbeats/create"));
    for (let i = 1; i < beatTimes.length; i += 1) expect(beatTimes[i]! - beatTimes[i - 1]!).toBeGreaterThanOrEqual(60_000);

    expect(await resume(h)).toBe(0);
    await h.runUntil(() => markers(h!).length >= 1);
    expect(markers(h)).toEqual([expect.objectContaining({ container_id: CONTAINER_ID, session_id: "w-org", gap: true, gap_reason: "paused", offset: bytes(jsonlLine(1)), length: bytes(jsonlLine(2)), sha256: "" })]);
    await appendFile(path, jsonlLine(3));
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-org"))!.length === bytes(jsonlLine(1), jsonlLine(3)));
    expect(h.server.streams.get(key(CONTAINER_ID, "w-org"))!.toString("utf8")).toBe(jsonlLine(1) + jsonlLine(3));
    const after = h.server.chunkRequests.flatMap((r) => r.chunks).filter((c) => "body" in c).at(-1)!;
    expect(after).toMatchObject({ offset: bytes(jsonlLine(1), jsonlLine(2)) });
    await h.runUntil(() => ws!.open() === 1);
    await h.runUntil(() => h!.server.heartbeats.at(-1)!.paused === false);
    expect(await pauseLogGone(h)).toBe(true);
  });

  it("run を止めた間に pause・追記・resume を行うと、次に起きた run は追記した範囲を送らずに paused のマーカーにし、変換を終えると記録が消える", async () => {
    h = await createHarness();
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-org"))?.length === bytes(jsonlLine(1)));
    await h.stop();
    expect(await pause(h)).toBe(0);
    await appendFile(path, jsonlLine(2, 30));
    h.clock.advanceTo(h.clock.now() + 10_000);
    expect(await resume(h)).toBe(0);
    h.start();
    await h.runUntil(() => markers(h!).length >= 1);
    expect(markers(h)[0]).toMatchObject({ gap_reason: "paused", offset: bytes(jsonlLine(1)), length: bytes(jsonlLine(2, 30)) });
    await appendFile(path, jsonlLine(3));
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-org"))!.length === bytes(jsonlLine(1), jsonlLine(3)));
    expect(await pauseLogGone(h)).toBe(true);
    expect((await readRunState(h.dir)).paused_ranges).toEqual([
      { container_id: CONTAINER_ID, name: "w-org.jsonl", start: bytes(jsonlLine(1)), end: bytes(jsonlLine(1), jsonlLine(2, 30)) },
    ]);
  });

  it("再開の後に初めて見たセッションで、起動の時刻が再開より後のものはマーカーを作らず 0 から送る", async () => {
    h = await createHarness();
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 1);
    await pause(h);
    await h.runFor(5_000);
    await resume(h);
    const later = new Date(h.clock.now() + 1_000).toISOString();
    const path = transcript(h, "w-new");
    await writeFile(path, jsonlLine(1));
    await writeSessionFile(h.fake.relay, { containerId: CONTAINER_ID, id: "w-new", role: "organizer", transcriptPath: path, startedAt: later });
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-new"))?.length === bytes(jsonlLine(1)));
    expect(markers(h)).toEqual([]);
  });

  it("止めている間に書かれた分が 256 KB を超えると、マーカーを 256 KB ごとに分ける", async () => {
    h = await createHarness();
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await pause(h);
    const big = "y".repeat(262_144 + 100) + "\n";
    await appendFile(path, big);
    await h.runFor(5_000);
    await resume(h);
    await h.runUntil(() => markers(h!).length >= 2);
    expect(markers(h).map((m) => [m.offset, m.length])).toEqual([
      [bytes(jsonlLine(1)), 262_144],
      [bytes(jsonlLine(1)) + 262_144, bytes(big) - 262_144],
    ]);
    expect(markers(h).every((m) => "gap_reason" in m && m.gap_reason === "paused")).toBe(true);
  });

  it("止めている間に収集コンテナへ docker exec を打たず、再開の後に開発コンテナの止めていた範囲も paused のマーカーにする", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const p1 = await addContainerSession(c1, "w-c1", { content: jsonlLine(1) });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))?.length === bytes(jsonlLine(1)));
    await pause(h);
    await h.runFor(1_000);
    const execsBefore = fake.calls.filter((c) => c.args[0] === "exec").length;
    await appendFile(p1, jsonlLine(2));
    await h.runFor(180_000);
    expect(fake.calls.filter((c) => c.args[0] === "exec").length).toBe(execsBefore);
    await resume(h);
    await h.runUntil(() => markers(h!).length >= 1);
    expect(markers(h)[0]).toMatchObject({ container_id: "c1", gap_reason: "paused", offset: bytes(jsonlLine(1)), length: bytes(jsonlLine(2)) });
    await appendFile(p1, jsonlLine(3));
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))!.length === bytes(jsonlLine(1), jsonlLine(3)));
    await h.runUntil(() => true);
    expect(await pauseLogGone(h)).toBe(true);
  });

  it("収集コンテナを使えない回は、チャンクを送らず一時停止の記録を残し、使えるようになった回に変換する", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const p1 = await addContainerSession(c1, "w-c1", { content: jsonlLine(1) });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))?.length === bytes(jsonlLine(1)));
    await pause(h);
    await appendFile(p1, jsonlLine(2));
    await h.runFor(5_000);
    fake.failExec = true;
    await resume(h);
    await h.runFor(30_000);
    expect(markers(h)).toEqual([]);
    expect((await readPauseLog(h.dir)).map((r) => r.converted)).toEqual([[]]);
    // run を止めて起こし直しても、記録が残っていて変換する
    await h.stop();
    fake.failExec = false;
    await startWithCollector(h, fake);
    await h.runUntil(() => markers(h!).some((m) => m.container_id === "c1"));
    expect(markers(h).find((m) => m.container_id === "c1")).toMatchObject({ gap_reason: "paused", offset: bytes(jsonlLine(1)), length: bytes(jsonlLine(2)) });
    expect(h.server.streams.get(key("c1", "w-c1"))!.toString("utf8")).toBe(jsonlLine(1));
    await h.runUntil(() => true);
    expect(await pauseLogGone(h)).toBe(true);
  });

  it("収集コンテナを使っていた記録があれば、収集コンテナが無くなった回も一時停止の記録を残し、戻った回に開発コンテナの止めていた範囲をマーカーにする", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const p1 = await addContainerSession(c1, "w-c1", { content: jsonlLine(1) });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-c1"))?.length === bytes(jsonlLine(1)));
    await pause(h);
    await appendFile(p1, jsonlLine(2));
    await h.runFor(5_000);
    fake.collector = "missing";
    await resume(h);
    await h.runFor(90_000);
    expect((await readPauseLog(h.dir)).map((r) => r.converted)).toEqual([[]]);
    fake.collector = "running";
    await h.runUntil(() => markers(h!).some((m) => m.container_id === "c1"));
    expect(markers(h).find((m) => m.container_id === "c1")).toMatchObject({ gap_reason: "paused", offset: bytes(jsonlLine(1)), length: bytes(jsonlLine(2)) });
    expect(h.server.streams.get(key("c1", "w-c1"))!.toString("utf8")).toBe(jsonlLine(1));
  });

  const markersOf = (harness: Harness, session: string) => markers(harness).filter((m) => m.session_id === session).map((m) => ["gap_reason" in m && m.gap_reason, m.offset, m.length]);
  const endSession = (relay: string, id: string): Promise<void> => rm(join(relay, "sessions", `${id}.json`));

  it("再開の後に別のラッパーで同じ会話を開き直すと、止めていた範囲は paused のマーカーになり、その前と後ろの会話だけを送る", async () => {
    h = await createHarness();
    const path = await addSession(h, "w-a", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await pause(h);
    await appendFile(path, jsonlLine(2));
    await h.runFor(5_000);
    await resume(h);
    await h.runUntil(() => markers(h!).length >= 1);
    await appendFile(path, jsonlLine(3));
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-a"))!.toString("utf8") === jsonlLine(1) + jsonlLine(3));
    await endSession(h.fake.relay, "w-a");
    await addSession(h, "w-b", { transcriptPath: path });
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-b"))?.length === bytes(jsonlLine(1), jsonlLine(3)));
    expect(h.server.streams.get(key(CONTAINER_ID, "w-b"))!.toString("utf8")).toBe(jsonlLine(1) + jsonlLine(3));
    expect(markersOf(h, "w-b")).toEqual([["paused", bytes(jsonlLine(1)), bytes(jsonlLine(2))]]);
  });

  it("止めている間に終わったセッションは、止めている間に run が起き直しても範囲を残し、アカウントの切り替えの写しを別のラッパーで開き直しても送らない", async () => {
    h = await createHarness();
    const path = await addSession(h, "w-a", { content: jsonlLine(1) });
    const account = await makeAccount(h.fake, "a1");
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await pause(h);
    await appendFile(path, jsonlLine(2));
    await h.runFor(5_000);
    await endSession(h.fake.relay, "w-a");
    await h.runFor(5_000);
    await h.stop();
    h.start();
    await h.runFor(5_000);
    await resume(h);
    await h.runFor(10_000);
    expect(await pauseLogGone(h)).toBe(true);
    const copied = join(account, "projects", "-work-app", "w-a.jsonl");
    await writeFile(copied, jsonlLine(1) + jsonlLine(2) + jsonlLine(3));
    await addSession(h, "w-b", { transcriptPath: copied, configDir: account });
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-b"))?.length === bytes(jsonlLine(1), jsonlLine(3)));
    expect(h.server.streams.get(key(CONTAINER_ID, "w-b"))!.toString("utf8")).toBe(jsonlLine(1) + jsonlLine(3));
    expect(markersOf(h, "w-b")).toEqual([["paused", bytes(jsonlLine(1)), bytes(jsonlLine(2))]]);
  });

  it("開発コンテナでも、止めている間に終わったセッションの範囲を残し、run が起き直した後に別のラッパーで開き直しても送らない", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const p1 = await addContainerSession(c1, "w-a", { content: jsonlLine(1) });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-a"))?.length === bytes(jsonlLine(1)));
    await pause(h);
    await appendFile(p1, jsonlLine(2));
    await endSession(c1.dir, "w-a");
    await h.runFor(5_000);
    await h.stop();
    await startWithCollector(h, fake);
    await h.runFor(5_000);
    await resume(h);
    await h.runFor(20_000);
    expect(await pauseLogGone(h)).toBe(true);
    await appendFile(p1, jsonlLine(3));
    await addContainerSession(c1, "w-b", { transcriptPath: p1 });
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-b"))?.length === bytes(jsonlLine(1), jsonlLine(3)));
    expect(h.server.streams.get(key("c1", "w-b"))!.toString("utf8")).toBe(jsonlLine(1) + jsonlLine(3));
    expect(markersOf(h, "w-b")).toEqual([["paused", bytes(jsonlLine(1)), bytes(jsonlLine(2))]]);
  });

  /** 会話ログを、偽の時計の今に書かれたことにする（run は最後に書かれた時刻で、止めている間に書かれたかを見る） */
  const writtenNow = (harness: Harness, path: string): Promise<void> => utimes(path, harness.clock.now() / 1000, harness.clock.now() / 1000);

  it("止めている間に開発コンテナで始まって終わり、一度も見つけられなかった会話も、再開の後に開き直すと、止めていた間の分を送らない", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => collectExecs(fake).length >= 1);
    await pause(h);
    await h.runFor(1_000);
    const path = await addContainerSession(c1, "w-a", { content: jsonlLine(1) });
    await writtenNow(h, path);
    await endSession(c1.dir, "w-a");
    await h.runFor(5_000);
    await resume(h);
    await h.runFor(20_000);
    expect(await pauseLogGone(h)).toBe(true);
    // 起こし直した後の片付けの回でも、会話ログが残る間は範囲を消さない
    await h.stop();
    await startWithCollector(h, fake);
    await h.runFor(20_000);
    expect((await readRunState(h.dir)).paused_ranges).toEqual([{ container_id: "c1", name: "w-a.jsonl", start: 0, end: bytes(jsonlLine(1)), paths: [path] }]);
    await appendFile(path, jsonlLine(2));
    await addContainerSession(c1, "w-b", { transcriptPath: path });
    await h.runUntil(() => h!.server.streams.get(key("c1", "w-b"))?.length === bytes(jsonlLine(2)));
    expect(h.server.streams.get(key("c1", "w-b"))!.toString("utf8")).toBe(jsonlLine(2));
    expect(markersOf(h, "w-b")).toEqual([["paused", 0, bytes(jsonlLine(1))]]);
  });

  it("run が動いていない間に止めて、その間に始めて終えた会話を、run が起きる前に開き直しても、止めていた間の分を送らない", async () => {
    h = await createHarness();
    await pause(h);
    h.clock.advanceTo(h.clock.now() + 1_000);
    const path = transcript(h, "w-a");
    await writeFile(path, jsonlLine(1));
    await writtenNow(h, path);
    h.clock.advanceTo(h.clock.now() + 1_000);
    await resume(h);
    await writeSessionFile(h.fake.relay, { containerId: CONTAINER_ID, id: "w-b", role: "organizer", transcriptPath: path, startedAt: new Date(h.clock.now() + 1_000).toISOString() });
    h.start();
    await h.runUntil(() => markers(h!).length >= 1);
    await appendFile(path, jsonlLine(2));
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-b"))?.length === bytes(jsonlLine(2)));
    expect(h.server.streams.get(key(CONTAINER_ID, "w-b"))!.toString("utf8")).toBe(jsonlLine(2));
    expect(markersOf(h, "w-b")).toEqual([["paused", 0, bytes(jsonlLine(1))]]);
  });

  it("壊れた一時停止の記録から resume で再開すると、終わったセッションのまだ送っていなかった会話も送らない", async () => {
    h = await createHarness();
    const path = await addSession(h, "w-a", { content: jsonlLine(1) });
    await writtenNow(h, path);
    await writeFile(join(h.dir, PAUSE_LOG_FILE), "{壊れた");
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 1);
    await endSession(h.fake.relay, "w-a");
    await h.runFor(5_000);
    expect(await resume(h)).toBe(0);
    await h.runFor(20_000);
    expect(await pauseLogGone(h)).toBe(true);
    expect(h.server.streams.get(key(CONTAINER_ID, "w-a"))?.length ?? 0).toBe(0);
    await appendFile(path, jsonlLine(2));
    await addSession(h, "w-b", { transcriptPath: path });
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-b"))?.length === bytes(jsonlLine(2)));
    expect(h.server.streams.get(key(CONTAINER_ID, "w-b"))!.toString("utf8")).toBe(jsonlLine(2));
  });

  it("開発コンテナの止めていた分が 1 回に読める量を超えても、すべての会話ログをマーカーにして送り始める", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const names = ["a", "b", "c", "d", "e", "f"];
    const paths: string[] = [];
    for (const name of names) paths.push(await addContainerSession(c1, `w-${name}`, { content: jsonlLine(1) }));
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    await h.runUntil(() => names.every((name) => h!.server.streams.has(key("c1", `w-${name}`))));
    await pause(h);
    const big = "y".repeat(250_000) + "\n";
    for (const path of paths) await appendFile(path, big);
    await h.runFor(5_000);
    await resume(h);
    await h.runUntil(() => names.every((name) => markersOf(h!, `w-${name}`).length >= 1), 200);
    for (const name of names) expect(markersOf(h, `w-${name}`)).toEqual([["paused", bytes(jsonlLine(1)), big.length]]);
    expect(await pauseLogGone(h)).toBe(true);
  });

  it("会話ログが無くなったら、送らない範囲を消す", async () => {
    h = await createHarness();
    const path = await addSession(h, "w-a", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await pause(h);
    await appendFile(path, jsonlLine(2));
    await h.runFor(5_000);
    await resume(h);
    await h.runUntil(() => markers(h!).length >= 1);
    await endSession(h.fake.relay, "w-a");
    await h.runFor(5_000);
    expect((await readRunState(h.dir)).paused_ranges).toHaveLength(1);
    await h.stop();
    await rm(path);
    h.start();
    await h.runFor(20_000);
    expect((await readRunState(h.dir)).paused_ranges).toEqual([]);
  });

  it("一時停止の記録を読めない間は、送らずに paused: true のハートビートだけを送る", async () => {
    h = await createHarness();
    await addSession(h, "w-org", { content: jsonlLine(1) });
    await writeFile(join(h.dir, PAUSE_LOG_FILE), "{壊れた");
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 2);
    expect(chunkCount(h)).toBe(0);
    expect(h.server.heartbeats.every((b) => b.paused && b.sessions.length === 0)).toBe(true);
  });

  it("状態の写しの収集コンテナの「最後に変わった時刻」は、状態が変わったときだけ動く", async () => {
    h = await createHarness();
    const root = await relayRoot(h);
    await makeContainer(root, "c1", { dockerId: "d1" });
    const fake = fakeDocker(root, { ps: ["d1 running"] });
    await startWithCollector(h, fake);
    const changedAt = async (): Promise<{ state: string; changed_at: string } | undefined> =>
      (JSON.parse(await readFile(join(h!.dir, RUNTIME_STATUS_FILE), "utf8")) as { containers: { state: string; changed_at: string }[] }).containers[0];
    // ハートビート（60 秒ごと）を数えて進める
    const nextBeats = async (count: number): Promise<void> => {
      const target = heartbeatCount(h!) + count;
      await h!.runFor(count * 60_000 - 10_000, 10_000);
      await h!.runUntil(() => heartbeatCount(h!) >= target);
      await h!.runFor(1_000);
    };
    await nextBeats(2);
    const first = await changedAt();
    expect(first?.state).toBe("running");
    await nextBeats(1);
    expect(await changedAt()).toEqual(first);
    fake.ps = ["d1 exited"];
    const stoppedFrom = h.clock.now();
    await nextBeats(1);
    const stopped = await changedAt();
    expect(stopped?.state).toBe("stopped");
    expect(Date.parse(stopped!.changed_at)).toBeGreaterThanOrEqual(stoppedFrom);
    // ハートビートの last_seen_at（停止を見つけた後は動かない）でなく、状態が変わった時刻を持つ
    await nextBeats(1);
    expect(await changedAt()).toEqual(stopped);
  });

  it("端末キーで署名できなければ、ほかの失敗と分けて記録し、状態の写しと status に理由と直し方を出す。署名できたら消す（#1129）", async () => {
    h = await createHarness();
    let broken = true;
    const real = loadSigner("file", h.dir);
    const signer = async (data: Uint8Array): Promise<Uint8Array> => {
      if (broken) throw new SigningError("secure_enclave", "終了コード 1: CryptoTokenKit Code=-3");
      return await real(data);
    };
    h.start({ signer });
    await h.runUntil(() => h!.io.err.some((line) => line.includes('"signing_failed"')));
    const logged = h.io.err.find((line) => line.includes('"signing_failed"'))!;
    expect(logged).toContain('"run_error"');
    expect(logged).toContain('"key_storage":"secure_enclave"');
    expect(logged).toContain("CryptoTokenKit Code=-3");
    expect(h.server.paths).toEqual([]);
    await h.runFor(5_000);
    const out = fakeIo({ home: h.root });
    await statusCommand(h.dir, { json: false }, out.io);
    expect(out.out.join("\n")).toContain("署名: 端末キー（secure_enclave）で署名できないので、要求を送れません");
    expect(out.out.join("\n")).toContain("直し方: Secure Enclave のキーは、この OS ユーザーが画面にログインしていない間は使えません");

    broken = false;
    await h.runUntil(() => h!.server.paths.length > 0);
    await h.runFor(5_000);
    const written = JSON.parse(await readFile(join(h.dir, RUNTIME_STATUS_FILE), "utf8")) as { signing_failed: unknown; last_ok_at: string | null };
    expect(written.signing_failed).toBeNull();
    expect(written.last_ok_at).not.toBeNull();
  });

  it("起きたとき、前に動いていた最後の時刻と、前の回が run_stopped を残して終わったかをログに残す（#2894）", async () => {
    h = await createHarness();
    const started = (): Record<string, unknown>[] =>
      h!.io.err.filter((line) => line.includes('"run_started"')).map((line) => {
        const { time: _time, request_id: _id, fn: _fn, endpoint: _endpoint, ...fields } = JSON.parse(line) as Record<string, unknown>;
        return fields;
      });
    const row = (last_alive_at: string | null, previous_stopped: boolean | null) => ({ level: "info", msg: "run_started", version: "0.1.0", last_alive_at, previous_stopped });
    const path = join(h.dir, RUNTIME_STATUS_FILE);

    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 1);
    await h.runFor(10 * 60_000, 60_000);
    const running = await readFile(path, "utf8");
    const aliveAt = (JSON.parse(running) as { alive_at: string }).alive_at;
    expect(h.clock.now() - Date.parse(aliveAt)).toBeLessThanOrEqual(2 * 60_000);
    await h.stop();
    const stoppedAt = (JSON.parse(await readFile(path, "utf8")) as { alive_at: string }).alive_at;

    // 前の回が止まる合図で終わった
    h.clock.advanceTo(h.clock.now() + 60 * 60_000);
    h.start();
    await h.runUntil(() => started().length === 2);
    await h.stop();

    // 前の回が、何も残せずに切れた（動いている間の写しだけが残る）
    await writeFile(path, running);
    h.start();
    await h.runUntil(() => started().length === 3);
    await h.stop();
    expect(started()).toEqual([row(null, null), row(stoppedAt, true), row(aliveAt, false)]);
  });

  it("起動の途中で落ちた回の次は、その前の回の終わり方でなく、落ちた回の時刻と run_stopped が無いことを残す（#2894）", async () => {
    h = await createHarness();
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 1);
    await h.stop();
    h.clock.advanceTo(h.clock.now() + 60 * 60_000);
    const crashedAt = new Date(h.clock.now()).toISOString();
    await rm(join(h.dir, SEND_AT_FILE), { force: true });
    await mkdir(join(h.dir, SEND_AT_FILE));
    h.start();
    await expect(h.finished()).rejects.toThrow();
    await rm(join(h.dir, SEND_AT_FILE), { recursive: true });
    h.clock.advanceTo(h.clock.now() + 60 * 60_000);
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 2);
    expect(h.io.err.filter((line) => line.includes('"run_started"')).map((line) => JSON.parse(line) as unknown).at(-1)).toMatchObject({ last_alive_at: crashedAt, previous_stopped: false });
  });

  it("回ごとに状態の写しを書き、status がそれを読んで出す。写しに token と会話の中身が無い", async () => {
    h = await createHarness();
    await addSession(h, "w-org", { content: jsonlLine(1, 5) });
    await addSession(h, "w-quiet", { content: jsonlLine(2), relay: false });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await h.runFor(5_000);
    const text = await readFile(join(h.dir, RUNTIME_STATUS_FILE), "utf8");
    expect(text).not.toContain(TOKEN.split(".")[2]!);
    expect(text).not.toContain("server-nonce");
    expect(text).not.toContain("あああああ");
    const written = JSON.parse(text) as { sessions: { session_id: string; state: string }[]; last_ok_at: string | null };
    expect(written.sessions.map((s) => [s.session_id, s.state])).toEqual([
      ["w-org", "sending"],
      ["w-quiet", "no_relay"],
    ]);
    expect(written.last_ok_at).not.toBeNull();
    // run が動いている（ロックの持ち主がこのプロセス）間に打つ
    const out = fakeIo({ home: h.root });
    expect(await statusCommand(h.dir, { json: false }, out.io)).toBe(0);
    const lines = out.out.join("\n");
    expect(lines).toMatch(/w-quiet.*: 送らない（ND_RUNTIME_NO_RELAY）/);
    expect(lines).toMatch(/w-org.*: 送っている/);
  });
});

describe("runCommand: 前の版が残した PC の会話", () => {
  it("PC の会話の記録と install の設定を状態から除き、コンテナの会話の続きは残す", async () => {
    const record = (container_id: string, session_id: string) => ({
      container_id,
      session_id,
      file_id: `${"0123456789abcdef"}-0`,
      path: `/nd-relay/${container_id}/projects/${session_id}.jsonl`,
      dev: 1,
      ino: 1,
      head_bytes: 0,
      head_sha256: "",
      sent_offset: 0,
      tail_sha256: "",
      last_sent_at: 0,
      generation: 0,
    });
    h = await createHarness({
      state: {
        ...({ run_repos: ["/work/acme"], tools: ["gh"] } as object),
        extra_config_dirs: ["/home/acme/.claude-2"],
        status_sent: [{ container_id: "host", session_id: "w-pc", sha256: "" }],
        transcripts: [record("host", "w-pc"), record(CONTAINER_ID, "w-org")],
      },
    });
    await addPcSession(h, "w-pc", jsonlLine(1));
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 3);
    const state = JSON.parse(await readFile(join(h.dir, "state.json"), "utf8")) as Record<string, unknown>;
    for (const name of ["run_repos", "tools", "extra_config_dirs"]) expect(state).not.toHaveProperty(name);
    expect(JSON.stringify(state)).not.toContain("w-pc");
    expect(JSON.stringify(state["transcripts"])).toContain("w-org");
    expect(JSON.stringify([h.server.heartbeats, h.server.chunkRequests])).not.toContain("w-pc");
  });
});

describe("runCommand: 会話の状態", () => {
  const CLAUDE = { pid: 4242, started: "100" };
  const QUESTION = `${"0123456789abcdef".repeat(2)}-1767398280000`;
  type State = { kind: string; at: string } | undefined;
  /** 会話を載せたハートビートの、その会話の状態（受けた順） */
  const statesOf = (harness: Harness, id = "w-org"): State[] => harness.server.heartbeats.flatMap((b) => b.sessions.filter((s) => s.session_id === id).map((s) => s.state));
  const kind = (harness: Harness, id?: string): string | undefined => statesOf(harness, id).at(-1)?.kind;
  const working = (relay: string, id = "w-org"): string => join(relay, "sessions", `${id}.working`);

  /** コンテナの中で動いているプロセスを、`/proc/<番号>/stat` の行で置く。null なら、有無を確かめられない */
  const setProcesses = (harness: Harness, processes: readonly (typeof CLAUDE)[] | null): void => {
    if (processes === null) harness.docker.processes.delete("d1");
    else harness.docker.processes.set("d1", processes.map(({ pid, started }) => `${pid} (claude) S ${"0 ".repeat(18)}${started} 0`));
  };

  async function started(processes: readonly (typeof CLAUDE)[]) {
    h = await createHarness({ server: { interval: 60 } });
    await addSession(h, "w-org", { content: jsonlLine(1), process: CLAUDE });
    setProcesses(h, processes);
    h.start();
    return { harness: h, relay: h.fake.relay };
  }

  it("指示待ち・作業中・返事待ちを、変わったらすぐに知らせ、SessionEnd でファイルが消えると、終わったことを 1 度だけ知らせる", async () => {
    const { harness, relay } = await started([CLAUDE]);
    await harness.runUntil(() => kind(harness) === "waiting");
    await writeFile(working(relay), "1");
    await harness.runUntil(() => kind(harness) === "working", 20);
    await mkdir(join(relay, "questions"), { recursive: true });
    await writeFile(join(relay, "questions", `w-org.${QUESTION}.open`), "");
    await harness.runUntil(() => kind(harness) === "asking", 20);
    await rm(join(relay, "questions", `w-org.${QUESTION}.open`));
    await rm(working(relay));
    await harness.runUntil(() => kind(harness) === "waiting", 20);
    await rm(join(relay, "sessions", "w-org.json"));
    await harness.runUntil(() => kind(harness) === "ended", 20);
    const count = statesOf(harness).length;
    await harness.runFor(200_000);
    expect(statesOf(harness)).toHaveLength(count);
    expect(harness.server.invalid).toBe(0);
  });

  it("作業を始めた時刻と、指示待ちに残る裏の作業を状態に添え、変わったらすぐに知らせる（#762）", async () => {
    const { harness, relay } = await started([CLAUDE]);
    await harness.runUntil(() => kind(harness) === "waiting");
    expect(statesOf(harness).at(-1)).not.toHaveProperty("background");
    const [since, found] = [Date.parse("2026-01-02T00:00:00.000Z"), Date.parse("2026-01-02T00:01:00.000Z")];
    await writeFile(working(relay), String(since));
    await harness.runUntil(() => kind(harness) === "working", 20);
    expect(statesOf(harness).at(-1)).toMatchObject({ since: "2026-01-02T00:00:00.000Z" });
    const background = join(relay, "sessions", "w-org.background");
    await writeFile(background, JSON.stringify({ b1: found, b2: found + 1 }));
    await rm(working(relay));
    await harness.runUntil(() => kind(harness) === "waiting", 20);
    expect(statesOf(harness).at(-1)).toMatchObject({ background: { count: 2, since: "2026-01-02T00:01:00.000Z" } });
    await rm(background);
    await harness.runUntil(() => !("background" in statesOf(harness).at(-1)!), 20);
    expect(harness.server.invalid).toBe(0);
  });

  it("SessionEnd の来ないままプロセスが無くなった会話は、70 秒までに「終わった」になり、起き直した後も知らせ直さない", async () => {
    const { harness, relay } = await started([CLAUDE]);
    await writeFile(working(relay), "1");
    await harness.runUntil(() => kind(harness) === "working");
    setProcesses(harness, []);
    await harness.runFor(70_000);
    expect(kind(harness)).toBe("ended");
    const count = statesOf(harness).length;
    await harness.runFor(200_000, 10_000);
    await harness.stop();
    harness.start();
    await harness.runFor(200_000, 10_000);
    expect(statesOf(harness)).toHaveLength(count);
    // 同じ会話を続けると、また生きている会話になる
    setProcesses(harness, [{ pid: 5151, started: "900" }]);
    await rm(working(relay));
    await addSession(harness, "w-org", { process: { pid: 5151, started: "900" } });
    await harness.runUntil(() => kind(harness) === "waiting", 20);
  });

  it("同じ ID で再開した会話は、確かめられない間は状態を載せず、確かめられた回に今の状態を知らせる（#2722）", async () => {
    const { harness } = await started([CLAUDE]);
    await harness.runUntil(() => kind(harness) === "waiting");
    setProcesses(harness, []);
    await harness.runUntil(() => kind(harness) === "ended");
    const resumed = { pid: 5151, started: "900" };
    setProcesses(harness, null);
    await addSession(harness, "w-org", { process: resumed });
    await harness.runUntil(() => kind(harness) === undefined);
    setProcesses(harness, [resumed]);
    await harness.runUntil(() => kind(harness) === "waiting");
  });

  describe("消したコンテナの置き場が 32 件を超えて残っている（#2722）", () => {
    const LEFT = 40;
    const leftId = (n: number): string => `c-${String(n).padStart(2, "0")}`;
    const lastPlaces = (harness: Harness) => harness.server.heartbeats.flatMap((b) => (b.places === undefined ? [] : [b.places])).at(-1)!;

    /** 番号が大きいほど古い置き場を 40 件残し、ID の順で最後になる `z-new` だけを動かす */
    async function startedWithLeftovers(): Promise<Harness> {
      h = await createHarness({ server: { interval: 60 } });
      const root = await relayRoot(h);
      await rm(h.fake.relay, { recursive: true });
      for (let n = 0; n < LEFT; n += 1) {
        const { dir } = await makeContainer(root, leftId(n), { dockerId: `gone-${n}` });
        const at = new Date(Date.parse("2026-12-09T00:00:00Z") - n * 60_000);
        await utimes(dir, at, at);
      }
      await addContainerSession(await makeContainer(root, "z-new", { dockerId: "d-new" }), "w-new", { content: jsonlLine(1), process: CLAUDE });
      const fake = fakeDocker(root, { ps: ["d-new running"] });
      fake.processes.set("d-new", [`${CLAUDE.pid} (claude) S ${"0 ".repeat(18)}${CLAUDE.started} 0`]);
      await startWithCollector(h, fake);
      await h.runUntil(() => statesOf(h!, "w-new").length > 0 && h!.server.heartbeats.some((b) => b.places !== undefined));
      return h;
    }

    it("最も新しい、動いているセッションの状態が届く", async () => {
      expect(kind(await startedWithLeftovers(), "w-new")).toBe("waiting");
    });

    it("places には動いている置き場が必ず載り、残りの枠には動いていない置き場が新しい順に載る", async () => {
      const harness = await startedWithLeftovers();
      expect(lastPlaces(harness).map((p) => [p.container_id, p.state])).toEqual([["z-new", "running"], ...Array.from({ length: 31 }, (_, n) => [leftId(n), "removed"])]);
      expect(harness.server.invalid).toBe(0);
    });
  });

  describe("プロセスの有無を確かめられなかった理由を、記録に残す（#2722）", () => {
    const reasons = (harness: Harness): unknown[] =>
      harness.io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "session_state_unchecked").map((line) => [line["session_id"], line["conversation_id"], line["reason"]]);

    it.each([
      { reason: "exec_failed", name: "docker exec が失敗した", breakIt: (harness: Harness) => setProcesses(harness, null) },
      { reason: "place_not_listed", name: "コンテナの一覧に無い", breakIt: (harness: Harness) => void (harness.docker.failPs = true) },
      { reason: "no_docker_id", name: "Docker のコンテナの ID が無い", breakIt: (harness: Harness) => rm(join(harness.fake.relay, "container.json")) },
    ])("$name: 理由の種類（$reason）を、続く間は 1 回だけ残す", async ({ reason, breakIt }) => {
      const { harness } = await started([CLAUDE]);
      await harness.runUntil(() => kind(harness) === "waiting");
      expect(reasons(harness)).toEqual([]);
      await breakIt(harness);
      await harness.runUntil(() => reasons(harness).length > 0);
      const beats = heartbeatCount(harness);
      await harness.runFor(300_000, 10_000);
      expect(heartbeatCount(harness)).toBeGreaterThan(beats + 2);
      expect(reasons(harness)).toEqual([[CONTAINER_ID, "w-org", reason]]);
    });

    it("一度確かめられた後にまた確かめられなくなると、もう 1 回残す", async () => {
      const { harness } = await started([CLAUDE]);
      await harness.runUntil(() => kind(harness) === "waiting");
      setProcesses(harness, null);
      await harness.runFor(130_000, 10_000);
      setProcesses(harness, [CLAUDE]);
      await harness.runFor(130_000, 10_000);
      setProcesses(harness, null);
      await harness.runFor(130_000, 10_000);
      expect(reasons(harness)).toEqual([[CONTAINER_ID, "w-org", "exec_failed"], [CONTAINER_ID, "w-org", "exec_failed"]]);
    });
  });

  it("セッションのコンテナの端末が選択画面で止まっている間だけ、その印を状態に添える。問いに答えられる間は添えない（#764）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const root = await relayRoot(h);
    const place = await makeContainer(root, id, { dockerId: "d9" });
    await addContainerSession(place, "w-org", { content: jsonlLine(1), process: CLAUDE });
    const fake = fakeDocker(root, { ps: ["d9 running"] });
    fake.processes.set("d9", [`${CLAUDE.pid} (claude) S ${"0 ".repeat(18)}${CLAUDE.started} 0`]);
    let screen = "Try the new renderer?\n❯ 1. Yes\n  2. Not now";
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
      return args.includes("capture-pane") ? { code: 0, stdout: screen, stderr: "" } : { code: 1, stdout: "", stderr: "" };
    };
    const collector = createCollectorContext(fake.run, {}, join(h.dir, "nd-runtime.mjs"));
    h.start({ collector, sessionDocker });
    const last = () => statesOf(h!).at(-1) as { kind: string; at: string; terminal_waiting?: true; terminal_waiting_since?: string } | undefined;
    await h.runUntil(() => last()?.terminal_waiting === true);
    // ハートビートが届いても起き直しても、初めて見つけた時刻は変わらない（#829）
    const { at, terminal_waiting_since: since } = last()!;
    expect(since).toBeDefined();
    await h.runFor(150_000, 10_000);
    await h.stop();
    h.start({ collector, sessionDocker });
    await h.runFor(150_000, 10_000);
    expect(Date.parse(last()!.at)).toBeGreaterThan(Date.parse(at) + 200_000);
    expect(last()?.terminal_waiting_since).toBe(since);
    expect(last()?.kind).toBe("waiting");
    // 画面の文字は送らない
    expect(JSON.stringify(h.server.heartbeats)).not.toContain("Try the new renderer");
    await mkdir(join(place.dir, "questions"), { recursive: true });
    await writeFile(join(place.dir, "questions", `w-org.${QUESTION}.open`), "");
    await h.runUntil(() => last()?.kind === "asking");
    expect(last()).not.toHaveProperty("terminal_waiting");
    await rm(join(place.dir, "questions", `w-org.${QUESTION}.open`));
    screen = "❯ ";
    await h.runUntil(() => last()?.kind === "waiting");
    expect(last()).not.toHaveProperty("terminal_waiting");
    // 次に出た選択画面は、見つけた時刻から数え直す
    screen = "❯ 1. Yes\n  2. No";
    await h.runUntil(() => last()?.terminal_waiting === true);
    expect(Date.parse(last()!.terminal_waiting_since!)).toBeGreaterThan(Date.parse(since!) + 300_000);
    expect(h.server.invalid).toBe(0);
  });

  it("PC 本体のストレージの段階と空きをハートビートに載せ、動いているセッションの NDF へ空きのファイルを渡す（disk-space.md）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const root = await relayRoot(h);
    const written: string[] = [];
    const sessionDocker: CommandRunner = async (args, opts) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
      // Docker のデータの置き場は、このテストの一時のディレクトリ（本物の statfs で測る）
      if (args[0] === "info") return { code: 0, stdout: JSON.stringify({ OperatingSystem: "Ubuntu 24.04 LTS", DockerRootDir: h!.dir }), stderr: "" };
      if (args[0] === "exec" && args.includes(`/nd-relay/${id}/host-disk.json`)) written.push(opts?.input ?? "");
      return { code: 1, stdout: "", stderr: "" };
    };
    h.start({ collector: createCollectorContext(fakeDocker(root).run, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker });
    await h.runUntil(() => h!.server.heartbeats.some((beat) => beat.storage !== undefined) && written.length > 0);
    const storage = h.server.heartbeats.find((beat) => beat.storage !== undefined)?.storage;
    expect(storage).toMatchObject({ kind: "docker_engine_linux", stage: expect.any(String) });
    expect(storage?.free_bytes).toBeGreaterThan(0);
    // 残りの数は storage の外に載せる。中に入れると、知らない前の版の API がハートビートを要求ごと断る（#3688）
    expect(storage).not.toHaveProperty("top_remaining");
    expect(h.server.heartbeats.find((beat) => beat.storage !== undefined)?.storage_top_remaining).toBe(0);
    expect(JSON.parse(written[0] ?? "null")).toEqual({ free_bytes: storage?.free_bytes, measured_at: storage?.measured_at, kind: "docker_engine_linux" });
    expect(h.server.invalid).toBe(0);
  });

  it("PC 本体のストレージの空きを 15 分を過ぎても測れなければ、ハートビートで知らせる（#1902）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    // Docker が応えないので、測る場所が決まらない
    h.start({ sessionDocker: async () => ({ code: 1, stdout: "", stderr: "" }) });
    await h.runFor(14 * 60_000, 60_000);
    expect(h.server.heartbeats.some((beat) => beat.storage_unmeasured !== undefined)).toBe(false);
    await h.runUntil(() => h!.server.heartbeats.at(-1)?.storage_unmeasured === true);
    expect(h.server.invalid).toBe(0);
  });

  it("macOS の Docker Desktop でも許可を求める通知を出さず、空きを測って送る（#1912）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    h.io.io = { ...h.io.io, platform: "darwin" };
    const shown: string[] = [];
    h.start({
      sessionDocker: async (args) => ({ code: args[0] === "info" ? 0 : 1, stdout: JSON.stringify({ OperatingSystem: "Docker Desktop" }), stderr: "" }),
      storagePs: async () => ({ code: 1, stdout: "", stderr: "" }),
      osNotice: async (title) => (shown.push(title), "shown"),
    });
    await h.runUntil(() => h!.server.heartbeats.some((beat) => beat.storage?.kind === "docker_desktop_mac"));
    expect(shown.filter((title) => title.includes("許可"))).toEqual([]);
    expect(h.server.invalid).toBe(0);
  });

  const SES_ID = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
  const DIALOG ="メール ops@example.com\n ❯ Continue\n   Change login\n\n enter to confirm · esc to cancel";
  /** セッションのコンテナ 1 つで動かす。`terminal.screen` が端末の画面 */
  const sessionHarness = async () => {
    h = await createHarness({ server: { interval: 60 } });
    const root = await relayRoot(h);
    const place = await makeContainer(root, SES_ID, { dockerId: "d9" });
    const log = await addContainerSession(place, "w-org", { content: jsonlLine(1), process: CLAUDE });
    const fake = fakeDocker(root, { ps: ["d9 running"] });
    const alive = (pid: number, started: string): void => void fake.processes.set("d9", [`${pid} (claude) S ${"0 ".repeat(18)}${started} 0`]);
    alive(CLAUDE.pid, CLAUDE.started);
    // オーガナイザーの端末（tmux のセッション session）だけがある。Esc を送ると、閉じてよいお知らせだけが入力欄に変わる
    const terminal = { screen: "❯ ", keys: [] as string[] };
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${SES_ID} running`, stderr: "" };
      if (args.includes("-t") && args[args.indexOf("-t") + 1] !== "session") return { code: 1, stdout: "", stderr: "" };
      if (args.includes("send-keys")) {
        terminal.keys.push(args.at(-1)!);
        if (terminal.screen.includes("esc to close")) terminal.screen = "❯ ";
        return { code: 0, stdout: "", stderr: "" };
      }
      return args.includes("capture-pane") ? { code: 0, stdout: terminal.screen, stderr: "" } : { code: 1, stdout: "", stderr: "" };
    };
    h.start({ collector: createCollectorContext(fake.run, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker });
    return { harness: h, place, log, terminal, alive };
  };
  const isWaitingTerminal = (harness: Harness): boolean => (statesOf(harness).at(-1) as { terminal_waiting?: true } | undefined)?.terminal_waiting === true;

  it("新しいセッションの始めに出たお知らせは、端末で答えなくても閉じて入力欄まで進み、止まっているとは知らせない。許可の確認には何も送らない（#973）", async () => {
    const { harness, terminal } = await sessionHarness();
    terminal.screen = ["Autocompact now defaults to 400k tokens", "❯ Apply (all models)", "  Apply (Opus 5.5 only)", "  Keep 1M", "enter to confirm · esc to close"].join("\n");
    await harness.runUntil(() => kind(harness) === "waiting" && terminal.screen === "❯ ");
    await harness.runFor(130_000);
    expect(terminal.keys).toEqual(["Escape"]);
    expect(harness.server.heartbeats.some((beat) => JSON.stringify(beat).includes("terminal_waiting"))).toBe(false);
    terminal.screen = DIALOG;
    await harness.runUntil(() => isWaitingTerminal(harness));
    expect(terminal.keys).toEqual(["Escape"]);
    expect(harness.server.invalid).toBe(0);
  });

  it("端末の選択画面の種類の名前だけを知らせ、画面の文（メールアドレス・コマンド）は送らない（#2504）", async () => {
    const { harness, terminal } = await sessionHarness();
    const last = () => statesOf(harness).at(-1) as { terminal_waiting_kind?: string } | undefined;
    terminal.screen = `This session belongs to another account\n${DIALOG}`;
    await harness.runUntil(() => last()?.terminal_waiting_kind === "account");
    terminal.screen = "Bash command\n  deploy --token acme-secret\nDo you want to proceed?\n❯ 1. Yes\n  2. No";
    await harness.runUntil(() => last()?.terminal_waiting_kind === "permission");
    terminal.screen = DIALOG;
    await harness.runUntil(() => last()?.terminal_waiting_kind === "other");
    const sent = JSON.stringify(harness.server.heartbeats);
    for (const text of ["ops@example.com", "belongs to another", "acme-secret", "Do you want", "Change login"]) expect(sent).not.toContain(text);
    expect(harness.server.invalid).toBe(0);
  });

  it("バトラーの端末の esc to close の案内は閉じ、閉じられない画面ではバトラーの会話にだけ待っている印を付け、オーガナイザーの会話には付けない（#1473）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const root = await relayRoot(h);
    const place = await makeContainer(root, SES_ID, { dockerId: "d9" });
    const BUTLER = { pid: 4343, started: "200" };
    await addContainerSession(place, "w-org", { content: jsonlLine(1), process: CLAUDE });
    await addContainerSession(place, "w-but", { role: "butler", content: jsonlLine(1), process: BUTLER });
    const fake = fakeDocker(root, { ps: ["d9 running"] });
    fake.processes.set("d9", [CLAUDE, BUTLER].map(({ pid, started }) => `${pid} (claude) S ${"0 ".repeat(18)}${started} 0`));
    // tmux のセッションごとの画面。Esc を送ると、閉じてよい案内だけが入力欄に変わる
    const screens: Record<string, string> = { session: "❯ ", butler: ["Turn on cloud memory for local sessions?", "❯ Turn on", "  Not now", "enter to select · esc to close"].join("\n") };
    const keys: string[] = [];
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${SES_ID} running`, stderr: "" };
      const target = args[args.indexOf("-t") + 1] ?? "";
      if (args.includes("send-keys")) {
        keys.push(`${target}:${args.at(-1)}`);
        if (screens[target]?.includes("esc to close")) screens[target] = "❯ ";
        return { code: 0, stdout: "", stderr: "" };
      }
      return args.includes("capture-pane") && screens[target] !== undefined ? { code: 0, stdout: screens[target], stderr: "" } : { code: 1, stdout: "", stderr: "" };
    };
    h.start({ collector: createCollectorContext(fake.run, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker });
    const waitingOf = (id: string): boolean => (statesOf(h!, id).at(-1) as { terminal_waiting?: true } | undefined)?.terminal_waiting === true;
    await h.runUntil(() => kind(h!, "w-but") === "waiting" && screens.butler === "❯ ");
    await h.runFor(130_000, 10_000);
    expect(keys).toEqual(["butler:Escape"]);
    expect(JSON.stringify(h.server.heartbeats)).not.toContain("terminal_waiting");
    // 許可の確認には何も送らず、バトラーの会話にだけ印を付ける
    screens.butler = ["│ Bash command", "│ Do you want to proceed?", "│ ❯ 1. Yes", "│   2. No", "", " Esc to cancel"].join("\n");
    await h.runUntil(() => waitingOf("w-but"));
    await h.runFor(130_000, 10_000);
    expect(waitingOf("w-but")).toBe(true);
    expect(waitingOf("w-org")).toBe(false);
    expect(keys).toEqual(["butler:Escape"]);
    expect(h.server.invalid).toBe(0);
  });

  it("再開した会話が始まる前に選択画面で止まったら、終わった会話を、端末の答えを待っている会話として知らせ直す。解けると元の決まりに戻る（#903）", async () => {
    const { harness, place, terminal, alive } = await sessionHarness();
    await harness.runUntil(() => kind(harness) === "waiting");
    const file = join(place.dir, "sessions", "w-org.json");
    const notice = await readFile(file, "utf8");
    await rm(file);
    await harness.runUntil(() => kind(harness) === "ended");
    await harness.runFor(200_000, 20_000);
    // ふつうに止まっている間は、知らせ直さない
    expect(kind(harness)).toBe("ended");
    terminal.screen = DIALOG;
    await harness.runUntil(() => isWaitingTerminal(harness));
    expect(kind(harness)).toBe("waiting");
    const count = harness.server.heartbeats.length;
    await harness.runFor(180_000, 10_000);
    // 変わらない間は、ふだんの間隔でだけ送る
    expect(harness.server.heartbeats.length - count).toBeLessThanOrEqual(4);
    expect(JSON.stringify(harness.server.heartbeats)).not.toContain("ops@example.com");
    // 答えずに Claude Code を終えた
    terminal.screen = "$ ";
    await harness.runUntil(() => kind(harness) === "ended");
    terminal.screen = DIALOG;
    await harness.runUntil(() => isWaitingTerminal(harness));
    // 答えて、会話が始まった
    terminal.screen = "❯ ";
    alive(CLAUDE.pid, CLAUDE.started);
    await writeFile(file, notice);
    await harness.runUntil(() => kind(harness) === "waiting" && !isWaitingTerminal(harness));
    await harness.runFor(130_000, 10_000);
    expect(isWaitingTerminal(harness)).toBe(false);
    expect(harness.server.invalid).toBe(0);
  });

  it("プロセスが終わったのにセッションファイルが残っている会話への文は、再開するまで待たせ、再開した会話へ 1 回だけ渡す（#3477）", async () => {
    const { harness, place, log, alive } = await sessionHarness();
    const fileOf = (name: string): string => join(place.dir, "messages", `w-org.${name}`);
    const states = (): string[] => harness.server.inputResults.map((r) => r.state);
    await harness.runUntil(() => kind(harness) === "waiting");
    // 会話だけが終わり、セッションファイルは残った
    alive(1, "1");
    await harness.runUntil(() => kind(harness) === "ended");
    harness.server.inputs = [{ input_id: "inp_0190a0b0-0000-7000-8000-000000000001", container_id: SES_ID, session_id: "w-org", question_id: null, answers: ["続けて"], state: "pending" }];
    // 中継の切り替えを待つ 5 分を過ぎても、渡せなかったと返さない
    await harness.runFor(400_000, 10_000);
    expect(states()).toEqual([]);
    // 再開した会話が、文を待ち始めた
    const file = join(place.dir, "sessions", "w-org.json");
    const resumed = { pid: 4242, started: "777" };
    await writeFile(file, JSON.stringify({ ...(JSON.parse(await readFile(file, "utf8")) as object), process: resumed }));
    alive(resumed.pid, resumed.started);
    await mkdir(join(place.dir, "messages"), { recursive: true });
    await writeFile(fileOf("idle"), "1");
    await harness.runUntil(() => existsSync(fileOf("message")));
    const { text } = JSON.parse(await readFile(fileOf("message"), "utf8")) as { text: string };
    await rename(fileOf("message"), fileOf("handed"));
    await appendFile(log, `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
    await harness.runUntil(() => harness.server.inputs.length === 0);
    await harness.runFor(10_000);
    expect(states()).toEqual(["claimed", "delivered"]);
    expect(existsSync(fileOf("message"))).toBe(false);
  });

  it("選択画面で止まっている間に送った文は、渡したとも渡せなかったともせずに待ち、会話ログに載ると、渡したと返す（#903）", async () => {
    const { harness, place, log, terminal } = await sessionHarness();
    const fileOf = (name: string): string => join(place.dir, "messages", `w-org.${name}`);
    await mkdir(join(place.dir, "messages"));
    await writeFile(fileOf("idle"), "1");
    harness.server.inputs = [{ input_id: "inp_0190a0b0-0000-7000-8000-000000000001", container_id: SES_ID, session_id: "w-org", question_id: null, answers: ["続けて"], state: "pending" }];
    await harness.runUntil(() => existsSync(fileOf("message")));
    const { text } = JSON.parse(await readFile(fileOf("message"), "utf8")) as { text: string };
    await rename(fileOf("message"), fileOf("handed"));
    await rm(fileOf("idle"));
    await writeFile(fileOf("busy"), "1");
    // 文を受けた Claude Code が確認の画面を開き、文を queue-operation の行に書いた
    terminal.screen = DIALOG;
    await appendFile(log, `${JSON.stringify({ type: "queue-operation", operation: "enqueue", content: text })}\n`);
    const states = (): string[] => harness.server.inputResults.map((r) => r.state);
    await harness.runFor(400_000, 10_000);
    expect(states()).toEqual(["claimed"]);
    expect(isWaitingTerminal(harness)).toBe(true);
    terminal.screen = "❯ ";
    await appendFile(log, `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
    await harness.runUntil(() => harness.server.inputs.length === 0);
    expect(states()).toEqual(["claimed", "delivered"]);
  });

  it("ndf設定: 動いているセッションと「PC だけ」を 1 回ずつ読んで送り、フロントで見ている間だけ、その場所を 1 分ごとに読み直す。一時停止の間は読まない（#752）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const fake = fakeDocker(await relayRoot(h), { ps: [] });
    await mkdir(join(h.fake.home, ".config", "ndf", "settings"), { recursive: true });
    const pcFile = join(h.fake.home, ".config", "ndf", "settings", "pc.json");
    await writeFile(pcFile, '{"version":1}');
    const output = (items: object[]) => ({ code: 0, stdout: JSON.stringify({ items, metrics: { format: 1, ndf_version: "12.3.19" } }), stderr: "" });
    let limit = 5;
    const inputs: (string | undefined)[] = [];
    const collector = createCollectorContext(
      async (args, opts) => {
        const command = args.at(-1);
        if (!args.some((arg) => arg === "settings" || arg.includes("ndf"))) return await fake.run(args, opts);
        if (command !== "list" && command !== "schema") return { code: 1, stdout: "", stderr: "" };
        if (args[0] === "run" && command === "list") inputs.push(opts?.input);
        return output(command === "list" ? [{ kind: "setting", key: "sample.limit", value: limit, scope: "default", unused: [] }] : [{ kind: "setting-definition", key: "sample.limit", description: "見本", scopes: ["container"], class: "normal", pending: false }]);
      },
      {},
      join(h.dir, "nd-runtime.mjs"),
    );
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
      return { code: args[0] === "image" ? 0 : 1, stdout: args[0] === "image" ? "sha256:作り物\n" : "", stderr: "" };
    };
    h.start({ collector, sessionDocker });
    const of = (place: string) => h!.server.settingReports.filter((r) => r.reading.place === place);
    // 定義の本体は、求められてから、同じ読み取りに添えて送る
    const withDefinitions = (place: string): boolean => of(place).some((r) => r.definitions !== undefined);
    await h.runUntil(() => withDefinitions(id) && of("pc").length > 0);
    expect(of(id).map((r) => r.definitions !== undefined)).toEqual([false, true]);
    await h.runFor(10_000);
    expect(inputs).toEqual(['{"pc":"{\\"version\\":1}"}']);
    const sent = h.server.settingReports.length;
    await h.runFor(200_000, 10_000);
    expect(h.server.settingReports).toHaveLength(sent);
    // `ndf settings` で変えた値は、フロントで見ている間の次の読み直しで届く
    limit = 8;
    h.server.settingsViewed = id;
    await h.runUntil(() => of(id).at(-1)?.reading.values[0]?.value === "8");
    const seen = of(id).length;
    await h.runFor(200_000);
    expect(of(id).length).toBeGreaterThanOrEqual(seen + 2);
    expect(of(id).length).toBeLessThanOrEqual(seen + 4);
    // PC の設定のファイルを変えると、見ていなくても届く
    h.server.settingsViewed = null;
    const pc = of("pc").length;
    await writeFile(pcFile, '{"version":1,"sample":{"limit":8}}');
    await h.runUntil(() => of("pc").length > pc);
    await writeFile(join(h.dir, "paused"), "");
    h.server.settingsViewed = id;
    await h.runFor(70_000);
    const before = h.server.settingReports.length;
    await h.runFor(200_000, 10_000);
    expect(h.server.settingReports).toHaveLength(before);
    expect(h.server.invalid).toBe(0);
  });

  it("ndf設定: フロントで変えた値を PC のファイルへ書いて結果を返し、動いているセッションへ渡して、待たずに読み直す。リポジトリの変更は Pull Request にして番号を返す。一時停止の間は受け取らない（#752）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const fake = fakeDocker(await relayRoot(h), { ps: [] });
    const output = (items: object[]) => ({ code: 0, stdout: JSON.stringify({ items, metrics: { format: 1, ndf_version: "12.3.20" } }), stderr: "" });
    const received: [string, string | undefined][] = [];
    const collector = createCollectorContext(
      async (args, opts) => {
        if (args.includes("settings-pull")) return { code: 0, stdout: JSON.stringify({ state: "open", number: 42, conflicts: [] }), stderr: "" };
        if (!args.includes("settings") && !args.some((arg) => arg.includes("ndf"))) return await fake.run(args, opts);
        if (args.includes("receive")) return received.push([args[args.indexOf("--scope") + 1] ?? "", opts?.input]), output([]);
        if (args.at(-1) === "schema") return output([{ kind: "setting-definition", key: "sample.limit", type: "integer", description: "見本", scopes: ["user", "pc", "repo"], class: "normal", settable: true, pending: false }]);
        return args.at(-1) === "list" ? output([{ kind: "setting", key: "sample.limit", value: received.length, scope: "pc", unused: [] }]) : { code: 1, stdout: "", stderr: "" };
      },
      {},
      join(h.dir, "nd-runtime.mjs"),
    );
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
      return { code: args[0] === "image" || args[0] === "run" || args[1] === "create" ? 0 : 1, stdout: args[0] === "image" ? "sha256:作り物\n" : "", stderr: "No such volume" };
    };
    await writeFile(join(h.dir, "paused"), "");
    const team = "team_01890a5d-ac96-774b-bcce-0000000000e1" as const;
    h.server.settingChanges = { user: { version: 1, values: [{ key: "sample.limit", value: "4" }] }, changes: [{ change_id: "nsc_01890a5d-ac96-774b-bcce-0000000000a1", key: "sample.limit", value: "8", expected: null }], repositories: { enabled_team_ids: [team], pulls: [{ change_id: "nsc_01890a5d-ac96-774b-bcce-0000000000a3", team_id: team, repository: "acme/web", number: null, changes: [{ key: "sample.limit", value: "7", expected: null }] }] } };
    h.start({ collector, sessionDocker });
    await h.runFor(70_000);
    expect(h.server.paths.some((p) => p.endsWith("/ndf_settings/list"))).toBe(false);
    await rm(join(h.dir, "paused"));
    const report = () => h!.server.settingReports.filter((r) => r.reading.place === id).at(-1);
    await h.runUntil(() => h!.server.settingResults.some((r) => r.pulls !== undefined) && report()?.reading.values[0]?.value === "2");
    expect(h.server.settingResults.flatMap((r) => r.results).map((r) => [r.change_id.slice(-2), r.state]).sort()).toEqual([["a1", "applied"]]);
    expect(h.server.settingResults.flatMap((r) => r.pulls ?? [])).toMatchObject([{ state: "open", number: 42 }]);
    expect(h.server.settingResults.flatMap((r) => r.user ?? [])).toEqual([{ version: 1, problem: null }]);
    const text = (scope: string): Promise<string> => readFile(join(h!.fake.home, ".config", "ndf", "settings", `${scope}.json`), "utf8");
    expect(JSON.parse(await text("pc"))).toEqual({ version: 1, sample: { limit: 8 } });
    expect(received).toEqual([["user", await text("user")], ["pc", await text("pc")]]);
    expect(h.server.invalid).toBe(0);
  });

  it("管理で決めた NDF のフラグ: 動いているセッションのユーザーのコピーへ決めたフラグだけを渡し、値が変わると渡し直す。一時停止の間は渡さない（#1701）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const fake = fakeDocker(await relayRoot(h), { ps: [] });
    const output = (items: object[]) => ({ code: 0, stdout: JSON.stringify({ items, metrics: { format: 1, ndf_version: "12.6.4" } }), stderr: "" });
    const received: { scope: string | undefined; data: unknown }[] = [];
    const collector = createCollectorContext(
      async (args, opts) => {
        if (!args.includes("settings") && !args.some((arg) => arg.includes("ndf"))) return await fake.run(args, opts);
        if (args.includes("receive")) return received.push({ scope: args[args.indexOf("--scope") + 1], data: JSON.parse(String(opts?.input)) }), output([]);
        if (args.at(-1) === "schema") return output([{ kind: "setting-definition", key: "features.digest", type: "boolean", description: "見本", scopes: ["user"], class: "normal", settable: true, pending: false }]);
        return args.at(-1) === "list" ? output([{ kind: "setting", key: "features.digest", value: true, scope: "user", unused: [] }]) : { code: 1, stdout: "", stderr: "" };
      },
      {},
      join(h.dir, "nd-runtime.mjs"),
    );
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
      // 認証の状態は読めなかったことにする（偽のサーバーは、その知らせを受けない）
      if (args.at(-1) === "status") return { code: 1, stdout: "", stderr: "" };
      return { code: args[0] === "image" || args[0] === "run" || args[1] === "create" ? 0 : 1, stdout: args[0] === "image" ? "sha256:作り物\n" : "", stderr: "No such volume" };
    };
    h.server.ndfFeatures = [{ name: "features.digest", on: true }];
    h.start({ collector, sessionDocker });
    await h.runUntil(() => received.length === 1);
    h.server.ndfFeatures = [{ name: "features.digest", on: false }];
    await h.runUntil(() => received.length === 2);
    // 同じ値の間は渡し直さない
    await h.runFor(200_000);
    expect(received).toEqual([
      { scope: "user", data: { version: 1, features: { digest: true } } },
      { scope: "user", data: { version: 1, features: { digest: false } } },
    ]);
    await writeFile(join(h.dir, "paused"), "");
    await h.runFor(70_000);
    h.server.ndfFeatures = [];
    await h.runFor(200_000);
    expect(received).toHaveLength(2);
    await rm(join(h.dir, "paused"));
    await h.runUntil(() => received.length === 3);
    expect(received.at(-1)).toEqual({ scope: "user", data: { version: 1 } });
    expect(h.server.invalid).toBe(0);
  });

  it("進め方: ビギナーモードになると、動いているセッションのユーザーのコピーへ段階 starter を渡し、通常モードに戻るとキーごと消す。PC のファイルには書かない（#1709）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const fake = fakeDocker(await relayRoot(h), { ps: [] });
    const received: { scope: string | undefined; data: unknown }[] = [];
    const collector = createCollectorContext(
      async (args, opts) => {
        if (!args.includes("settings") && !args.some((arg) => arg.includes("ndf"))) return await fake.run(args, opts);
        if (args.includes("receive")) received.push({ scope: args[args.indexOf("--scope") + 1], data: JSON.parse(String(opts?.input)) });
        return { code: 0, stdout: JSON.stringify({ items: [], metrics: { format: 1, ndf_version: "12.20.11" } }), stderr: "" };
      },
      {},
      join(h.dir, "nd-runtime.mjs"),
    );
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
      if (args.at(-1) === "status") return { code: 1, stdout: "", stderr: "" };
      return { code: args[0] === "image" || args[0] === "run" || args[1] === "create" ? 0 : 1, stdout: args[0] === "image" ? "sha256:作り物\n" : "", stderr: "No such volume" };
    };
    h.server.guideMode = "beginner";
    h.start({ collector, sessionDocker });
    await h.runUntil(() => received.length === 1);
    h.server.guideMode = "standard";
    await h.runUntil(() => received.length === 2);
    await h.runFor(200_000);
    expect(received).toEqual([
      { scope: "user", data: { version: 1, beginner: { stage: "starter" }, features: { beginner_mode: true } } },
      { scope: "user", data: { version: 1 } },
    ]);
    await expect(readFile(join(h.fake.home, ".config", "ndf", "settings", "user.json"), "utf8")).rejects.toThrow();
    expect(h.server.invalid).toBe(0);
  });

  it("応答の停止を受けると、セッションのコンテナの端末を 1 回だけ止めて結果を返す。待っている文は置いたまま残し、ほかの置き場の会話は止めない（#765）", async () => {
    h = await createHarness();
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const root = await relayRoot(h);
    const place = await makeContainer(root, id, { dockerId: "d9" });
    await addContainerSession(place, "w-org", { content: jsonlLine(1), process: CLAUDE });
    const other = await makeContainer(root, "c1", { dockerId: "d1" });
    await addContainerSession(other, "w-dev", { content: jsonlLine(1), process: CLAUDE });
    await mkdir(join(place.dir, "messages"), { recursive: true });
    await writeFile(join(place.dir, "messages", "w-org.busy"), "1");
    const fake = fakeDocker(root, { ps: ["d9 running", "d1 running"] });
    const stops: string[] = [];
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
      if (!args.some((arg) => arg.includes("send-keys"))) return { code: 1, stdout: "", stderr: "" };
      stops.push(String(args[1]));
      return { code: 0, stdout: "", stderr: "" };
    };
    h.start({ collector: createCollectorContext(fake.run, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker });
    await h.runUntil(() => statesOf(h!).length > 0);
    const inputOf = (n: number, container_id: string, session_id: string) => ({ input_id: `inp_0190a0b0-0000-7000-8000-00000000000${n}`, container_id, session_id, question_id: null, state: "pending" as const });
    const message = { ...inputOf(1, id, "w-org"), answers: ["次はこれ"] };
    h.server.inputs = [message, { ...inputOf(2, id, "w-org"), answers: [], interrupt: true }, { ...inputOf(3, "c1", "w-dev"), answers: [], interrupt: true }];
    await h.runUntil(() => h!.server.inputResults.length > 0);
    expect(h.server.inputResults).toEqual([{ input_id: "inp_0190a0b0-0000-7000-8000-000000000002", state: "delivered" }, { input_id: message.input_id, state: "claimed" }]);
    h.server.inputs = h.server.inputs.slice(0, 1);
    await h.runFor(130_000, 10_000);
    expect(stops).toEqual([`nd-${id}`]);
    expect(h.server.inputs).toEqual([{ ...message, state: "claimed" }]);
    expect(existsSync(join(place.dir, "messages", "w-org.message"))).toBe(true);
    expect(h.server.invalid).toBe(0);
  });

  describe("渡し始めた後の文の取り消し（#2375）", () => {
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const inputOf = (n: number, over: Partial<MachineInput> = {}): MachineInput => ({ input_id: `inp_0190a0b0-0000-7000-8000-00000000000${n}`, container_id: id, session_id: "w-org", question_id: null, answers: [`文 ${n}`], state: "pending", ...over });
    const stopOf = (n: number, message?: MachineInput): MachineInput => inputOf(n, { answers: [], interrupt: true, ...(message === undefined ? {} : { message_id: message.input_id }) });
    /** 応答の途中の会話に文を 1 つ置いた所まで進める。stopCode は、端末の応答を止める手順の終了コード */
    const placedIn = async (stopCode = 0) => {
      h = await createHarness();
      const root = await relayRoot(h);
      const place = await makeContainer(root, id, { dockerId: "d9" });
      await addContainerSession(place, "w-org", { content: jsonlLine(1), process: CLAUDE });
      const file = (kind: string): string => join(place.dir, "messages", `w-org.${kind}`);
      await mkdir(join(place.dir, "messages"), { recursive: true });
      await writeFile(file("busy"), "1");
      const stops: string[][] = [];
      const sessionDocker: CommandRunner = async (args) => {
        if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
        if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
        if (!args.some((arg) => arg.includes("send-keys"))) return { code: 1, stdout: "", stderr: "" };
        stops.push([...args]);
        return { code: stopCode, stdout: "", stderr: "" };
      };
      h.server.inputs = [inputOf(1)];
      h.start({ collector: createCollectorContext(fakeDocker(root, { ps: ["d9 running"] }).run, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker });
      await h.runUntil(() => existsSync(file("message")));
      h.server.inputResults = [];
      return { h, stops, file };
    };

    it("切れ目を待っている文を取り消すと、その文だけを外し、応答は止めない。取り消していない次の文は、応答を止めても置いたまま残る", async () => {
      const { h, stops, file } = await placedIn();
      h.server.inputs = [...h.server.inputs, stopOf(2, inputOf(1))];
      await h.runUntil(() => h.server.inputs.length === 0);
      expect(h.server.inputResults).toEqual([{ input_id: inputOf(2).input_id, state: "delivered" }, { input_id: inputOf(1).input_id, state: "withdrawn" }]);
      expect(stops).toEqual([]);
      expect([existsSync(file("message")), existsSync(file("handed"))]).toEqual([false, false]);

      h.server.inputs = [inputOf(3)];
      await h.runUntil(() => existsSync(file("message")));
      h.server.inputs = [...h.server.inputs, stopOf(4)];
      await h.runUntil(() => h.server.inputs.length === 1);
      await h.runFor(10_000);
      expect(stops).toHaveLength(1);
      expect(JSON.parse(await readFile(file("message"), "utf8"))).toMatchObject({ input_id: inputOf(3).input_id });
      expect(h.server.invalid).toBe(0);
    });

    it.each([
      ["始まった応答を止め", 0, "delivered"],
      ["上限までに始まらなければ、止めるものが無かったとし", 3, "failed"],
    ])("hook が受け取った後の文を取り消すと、%s、文は渡したまま、後の応答は止めない", async (_name, code, state) => {
      const { h, stops, file } = await placedIn(code);
      // 一覧を読んだ後に、hook が受け取った
      await rename(file("message"), file("handed"));
      h.server.inputs = [...h.server.inputs, stopOf(2, inputOf(1))];
      await h.runUntil(() => h.server.inputResults.some((r) => r.input_id === inputOf(2).input_id));
      await h.runFor(20_000);
      expect(h.server.inputResults.filter((r) => r.input_id === inputOf(2).input_id)).toEqual([{ input_id: inputOf(2).input_id, state }]);
      expect(h.server.inputResults.some((r) => r.state === "withdrawn")).toBe(false);
      expect(stops).toHaveLength(1);
      // 応答の始まりを待つ回数を渡す
      expect(stops[0]!.at(-1)).toBe("25");
    });

    // 現状固定（#3116）。入力の受け渡しを分ける前の動きを記す
    it("まだ打っていない許す命令を取り消すと、その命令だけを外して打たず、応答も、置いてある文も変えない", async () => {
      const { h, stops, file } = await placedIn();
      const command = inputOf(2, { answers: ["/compact"], command: true });
      h.server.inputs = [...h.server.inputs, command, stopOf(3, command)];
      await h.runUntil(() => h.server.inputResults.length >= 2);
      await h.runFor(10_000);
      expect(h.server.inputResults).toEqual([{ input_id: inputOf(3).input_id, state: "delivered" }, { input_id: command.input_id, state: "withdrawn" }]);
      expect(stops).toEqual([]);
      expect(JSON.parse(await readFile(file("message"), "utf8"))).toMatchObject({ input_id: inputOf(1).input_id });
      expect(h.server.invalid).toBe(0);
    });

    it("止める会話が見つからない応答の停止は、結果を返さず、診断のログに残す", async () => {
      const { h, stops } = await placedIn();
      const logged = () => h.io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "response_not_interrupted");
      h.server.inputs = [...h.server.inputs, { ...stopOf(2), session_id: "w-none" }];
      await h.runUntil(() => logged().length > 0);
      expect(logged()[0]).toMatchObject({ session_id: id, conversation_id: "w-none" });
      expect(h.server.inputResults).toEqual([]);
      expect(stops).toEqual([]);
    });
  });

  it("許す命令は claimed を記してから端末へ 1 度だけ打ち、要約の区切りが載ったら delivered を返す。印があっても許す命令の形でない文は打たない（#1492）", async () => {
    h = await createHarness();
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const root = await relayRoot(h);
    const place = await makeContainer(root, id, { dockerId: "d9" });
    const transcript = await addContainerSession(place, "w-org", { content: jsonlLine(1), process: CLAUDE });
    const fake = fakeDocker(root, { ps: ["d9 running"] });
    const RULE_LINE = "─".repeat(40);
    const typed: string[] = [];
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
      if (args.includes("capture-pane")) return { code: 0, stdout: [RULE_LINE, "❯\u00a0", RULE_LINE].join("\n"), stderr: "" };
      if (args.some((arg) => arg.includes("send-keys -t session -l"))) {
        typed.push(String(args.at(-1)));
        await appendFile(transcript, `${JSON.stringify({ type: "system", subtype: "compact_boundary", content: "Conversation compacted" })}\n`);
        return { code: 0, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    };
    h.start({ collector: createCollectorContext(fake.run, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker });
    await h.runUntil(() => statesOf(h!).length > 0);
    const inputOf = (n: number, text: string) => ({ input_id: `inp_0190a0b0-0000-7000-8000-00000000000${n}`, container_id: id, session_id: "w-org", question_id: null, answers: [text], command: true as const, state: "pending" as const });
    h.server.inputs = [inputOf(1, "/compact 決めたことを残す"), inputOf(2, "/permissions")];
    await h.runUntil(() => h!.server.inputResults.some((r) => r.state === "delivered"));
    expect(typed).toEqual(["/compact 決めたことを残す"]);
    expect(h.server.inputResults).toEqual([
      { input_id: inputOf(1, "").input_id, state: "claimed" },
      { input_id: inputOf(2, "").input_id, state: "failed", failure: "not_delivered" },
      { input_id: inputOf(1, "").input_id, state: "delivered" },
    ]);
    expect(existsSync(join(place.dir, "messages", "w-org.message"))).toBe(false);
    expect(h.server.invalid).toBe(0);
  });

  // 端末へ打つ手順（terminal.ts の TYPE_COMMAND）の終了コードごとの扱い。もう一度見た端末が打てない形なら、手順を起こさない
  it.each([
    ["打つ前に会話のプロセスが無くなった", { code: 1 }, false, { state: "pending" }, "missing"],
    ["文字を打ったが Enter を打てたか分からない", { code: 9 }, false, { state: "failed", failure: "unconfirmed" }, "half"],
    ["claimed を記した後に、人が端末に書きかけた", { code: 0 }, true, { state: "pending", held: { result: "held", reason: "terminal_draft", next: "unblock" } }, "draft"],
  ] as const)("許す命令を打てなかったときは、理由に合う結果を返す: %s", async (_, { code }, drafted, expected, reason) => {
    h = await createHarness();
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const root = await relayRoot(h);
    const place = await makeContainer(root, id, { dockerId: "d9" });
    await addContainerSession(place, "w-org", { content: jsonlLine(1), process: CLAUDE });
    const fake = fakeDocker(root, { ps: ["d9 running"] });
    const RULE_LINE = "─".repeat(40);
    let typed = 0;
    const claimed = () => h!.server.inputResults.some((r) => r.state === "claimed");
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
      if (args.includes("capture-pane")) return { code: 0, stdout: [RULE_LINE, `❯\u00a0${drafted && claimed() ? "書きかけ" : ""}`, RULE_LINE].join("\n"), stderr: "" };
      if (args.some((arg) => arg.includes("send-keys -t session -l"))) {
        typed += 1;
        return { code, stdout: "", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: "" };
    };
    h.start({ collector: createCollectorContext(fake.run, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker });
    await h.runUntil(() => statesOf(h!).length > 0);
    const input_id = "inp_0190a0b0-0000-7000-8000-000000000001";
    h.server.inputs = [{ input_id, container_id: id, session_id: "w-org", question_id: null, answers: ["/clear"], command: true as const, state: "pending" as const }];
    await h.runUntil(() => h!.server.inputResults.length >= 2);
    expect(h.server.inputResults.slice(0, 2)).toEqual([{ input_id, state: "claimed" }, { input_id, ...expected }]);
    expect(typed).toBe(drafted ? 0 : 1);
    const logged = h.io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "command_not_typed");
    expect(logged.map((line) => line["reason"])).toEqual([reason]);
    expect(h.server.invalid).toBe(0);
  });

  describe("端末に書きかけの文がある間の、答えと許す命令（#3560）", () => {
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const HELD = { state: "pending", held: { result: "held", reason: "terminal_draft", next: "unblock" } };
    const QUESTION = `${"0123456789abcdef".repeat(2)}-1`;
    const RULE_LINE = "─".repeat(40);
    const input_id = "inp_0190a0b0-0000-7000-8000-000000000001";
    const command = { input_id, container_id: id, session_id: "w-org", question_id: null, answers: ["/clear"], command: true as const, state: "pending" as const };
    const answer = { input_id, container_id: id, session_id: "w-org", question_id: QUESTION, answers: ["はい"], state: "pending" as const };

    /** 書きかけの文がある端末と、開いた問い。typed は、端末へ打った命令 */
    const drafted = async () => {
      const harness = await createHarness();
      h = harness;
      const root = await relayRoot(harness);
      const place = await makeContainer(root, id, { dockerId: "d9" });
      await addContainerSession(place, "w-org", { content: jsonlLine(1), process: CLAUDE });
      const fileOf = (kind: string, question = QUESTION): string => join(place.dir, "questions", `w-org.${question}.${kind}`);
      await mkdir(join(place.dir, "questions"), { recursive: true });
      await writeFile(fileOf("open"), "");
      const at = { draft: "書きかけ", typed: [] as string[] };
      const sessionDocker: CommandRunner = async (args) => {
        if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
        if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
        if (args.includes("capture-pane")) return { code: 0, stdout: [RULE_LINE, `❯\u00a0${at.draft}`, RULE_LINE].join("\n"), stderr: "" };
        if (!args.some((arg) => arg.includes("send-keys -t session -l"))) return { code: 1, stdout: "", stderr: "" };
        at.typed.push(String(args.at(-1)));
        return { code: 0, stdout: "", stderr: "" };
      };
      harness.start({ collector: createCollectorContext(fakeDocker(root, { ps: ["d9 running"] }).run, {}, join(harness.dir, "nd-runtime.mjs")), sessionDocker });
      await harness.runUntil(() => statesOf(harness).length > 0);
      return { harness, at, fileOf };
    };

    it("許す命令は、理由を 1 回だけ知らせて打たずに待ち、書きかけが消えると 1 回だけ打つ", async () => {
      const { harness, at } = await drafted();
      harness.server.inputs = [command];
      await harness.runUntil(() => harness.server.inputResults.length > 0);
      await harness.runFor(30_000);
      expect(at.typed).toEqual([]);
      expect(harness.server.inputResults).toEqual([{ input_id, ...HELD }]);
      at.draft = "";
      await harness.runUntil(() => at.typed.length > 0);
      await harness.runFor(30_000);
      expect(at.typed).toEqual(["/clear"]);
      expect(harness.server.inputResults).toEqual([{ input_id, ...HELD }, { input_id, state: "claimed" }]);
      expect(harness.server.invalid).toBe(0);
    });

    it("答えは、理由を 1 回だけ知らせて置かずに待ち、書きかけが消えると 1 回だけ置く", async () => {
      const { harness, at, fileOf } = await drafted();
      harness.server.inputs = [answer];
      await harness.runUntil(() => harness.server.inputResults.length > 0);
      await harness.runFor(30_000);
      expect(existsSync(fileOf("answer"))).toBe(false);
      expect(harness.server.inputResults).toEqual([{ input_id, ...HELD }]);
      at.draft = "";
      await harness.runUntil(() => existsSync(fileOf("answer")));
      expect(JSON.parse(await readFile(fileOf("answer"), "utf8"))).toEqual({ input_id, answers: ["はい"] });
      // hook が受け取った後に、もう一度は置かない
      await rm(fileOf("answer"));
      await harness.runFor(30_000);
      expect(existsSync(fileOf("answer"))).toBe(false);
      expect(harness.server.inputResults).toEqual([{ input_id, ...HELD }, { input_id, state: "claimed" }]);
      expect(at.typed).toEqual([]);
    });

    it("渡し始めを記した後に書きかけが始まった答えも、置かずに渡す前へ戻す", async () => {
      const { harness, at, fileOf } = await drafted();
      harness.server.inputs = [{ ...answer, state: "claimed" }];
      await harness.runUntil(() => harness.server.inputs[0]?.state === "pending");
      expect(harness.server.inputResults).toEqual([{ input_id, ...HELD }]);
      expect(existsSync(fileOf("answer"))).toBe(false);
      at.draft = "";
      await harness.runUntil(() => existsSync(fileOf("answer")));
    });

    it("待つ間に問いが閉じた答えは、理由を付けて failed を返し、開いている別の問いには渡さない", async () => {
      const { harness, at, fileOf } = await drafted();
      harness.server.inputs = [answer];
      await harness.runUntil(() => harness.server.inputResults.length > 0);
      const other = `${"fedcba9876543210".repeat(2)}-2`;
      await writeFile(fileOf("open", other), "");
      await rm(fileOf("open"));
      await harness.runUntil(() => harness.server.inputs.length === 0);
      expect(harness.server.inputResults.at(-1)).toEqual({ input_id, state: "failed", failure: "not_delivered", cause: "question_closed" });
      at.draft = "";
      await harness.runFor(30_000);
      expect([existsSync(fileOf("answer")), existsSync(fileOf("answer", other))]).toEqual([false, false]);
    });

    it.each([["許す命令", command], ["答え", answer]] as const)("待つ上限を過ぎてサーバーが終わらせた%sは、その後に書きかけが消えても渡さない", async (_, input) => {
      const { harness, at, fileOf } = await drafted();
      harness.server.inputs = [input];
      await harness.runUntil(() => harness.server.inputResults.length > 0);
      // 上限を過ぎた入力は、サーバーが渡さず、結果に closed を返す
      harness.server.inputs = [];
      at.draft = "";
      await harness.runUntil(() => harness.server.inputResults.length > 1);
      await harness.runFor(30_000);
      expect(harness.server.inputResults.slice(1)).toEqual([{ input_id, state: "claimed" }]);
      expect(at.typed).toEqual([]);
      expect(existsSync(fileOf("answer"))).toBe(false);
    });
  });

  it("セッションのコンテナのコマンドがブラウザーでの承認を待つ間だけ、URL・コード・期限を人が話す会話の状態に添える（#763）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const root = await relayRoot(h);
    const place = await makeContainer(root, id, { dockerId: "d9" });
    await addContainerSession(place, "w-org", { content: jsonlLine(1), process: CLAUDE });
    const fake = fakeDocker(root, { ps: ["d9 running"] });
    fake.processes.set("d9", [`${CLAUDE.pid} (claude) S ${"0 ".repeat(18)}${CLAUDE.started} 0`]);
    let output = "\u001egh\u001f60\u001fgh auth refresh -s project \u001fFirst copy your one-time code: AB12-CD34\nOpen https://github.com/login/device\n";
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${id} running`, stderr: "" };
      return args.some((arg) => arg.includes("/proc/uptime")) ? { code: 0, stdout: output, stderr: "" } : { code: 1, stdout: "", stderr: "" };
    };
    h.start({ collector: createCollectorContext(fake.run, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker });
    const last = () => statesOf(h!).at(-1) as { kind: string; browser_approval?: { command: string; url: string; code: string } } | undefined;
    await h.runUntil(() => last()?.browser_approval !== undefined);
    expect(last()).toMatchObject({ kind: "waiting", browser_approval: { command: "gh auth refresh", url: "https://github.com/login/device", code: "AB12-CD34" } });
    // 承認されるか期限が切れると、コマンドが終わる
    output = "";
    await h.runUntil(() => last()?.browser_approval === undefined);
    expect(last()?.kind).toBe("waiting");
    expect(h.server.invalid).toBe(0);
  });

  it("マシンを起こし直して、同じ番号を別のプロセスが使っていても「終わった」になる", async () => {
    const { harness } = await started([{ ...CLAUDE, started: "7" }]);
    await harness.runUntil(() => kind(harness) === "ended");
  });

  it("nd ランタイムが止まっていた間に終わった会話も、起き直すと「終わった」と知らせる", async () => {
    const { harness, relay } = await started([CLAUDE]);
    await harness.runUntil(() => kind(harness) === "waiting");
    await harness.stop();
    await rm(join(relay, "sessions", "w-org.json"));
    harness.start();
    await harness.runUntil(() => kind(harness) === "ended");
  });

  it("長く待機している会話と、スリープから戻ったマシンの会話を「終わった」にしない", async () => {
    const { harness, relay } = await started([CLAUDE]);
    await mkdir(join(relay, "messages"), { recursive: true });
    await writeFile(join(relay, "messages", "w-org.idle"), "token");
    await harness.runUntil(() => kind(harness) === "waiting");
    // 24 時間待った hook は、自分の印を消して終わる（会話は生きている）
    await rm(join(relay, "messages", "w-org.idle"));
    // 印が消えたことで終わりとみなすなら、プロセスの無い会話と同じく 70 秒までに「終わった」になる。その何倍かを待って確かめる
    // （模擬の時計の 1 歩ごとに本物の時間がかかるので、意味の無い長さを待たない）
    await harness.runFor(200_000, 10_000);
    expect(new Set(statesOf(harness).map((s) => s?.kind))).toEqual(new Set(["waiting"]));
    // スリープの間は何も動かず、時計だけが進む
    const before = statesOf(harness).length;
    harness.clock.advance(8 * 3_600_000);
    await harness.runFor(130_000, 10_000);
    const after = statesOf(harness).slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(new Set(after.map((s) => s?.kind))).toEqual(new Set(["waiting"]));
  });

  it("プロセスの有無を確かめられない間は、最後の状態と時刻のままにする。一度も確かめていないものと、プロセスの書かれていないものは、状態を載せない", async () => {
    const { harness } = await started([CLAUDE]);
    await addSession(harness, "w-old");
    await harness.runUntil(() => kind(harness) === "waiting" && statesOf(harness, "w-old").length > 0);
    const last = statesOf(harness).at(-1);
    setProcesses(harness, null);
    await addSession(harness, "w-never", { content: jsonlLine(1), process: { pid: 9, started: "1" } });
    await harness.runFor(200_000);
    expect(statesOf(harness, "w-never").length).toBeGreaterThan(0);
    expect(statesOf(harness).at(-1)).toEqual(last);
    expect([...statesOf(harness, "w-never"), ...statesOf(harness, "w-old")].every((s) => s === undefined)).toBe(true);
  });

  it("一時停止の間に終わった会話は、再開の後に「終わった」と知らせる", async () => {
    const { harness, relay } = await started([CLAUDE]);
    await harness.runUntil(() => kind(harness) === "waiting");
    await pauseCommand(harness.dir, harness.io.io, { nowMs: harness.clock.now });
    await harness.runUntil(() => harness.server.heartbeats.at(-1)?.paused === true);
    await rm(join(relay, "sessions", "w-org.json"));
    await harness.runFor(130_000);
    expect(kind(harness)).toBe("waiting");
    await resumeCommand(harness.dir, harness.io.io, { nowMs: harness.clock.now });
    await harness.runUntil(() => kind(harness) === "ended");
  });

  it("一時停止したセッションの会話は「終わった」にせず、最後の状態と待ちを残し、置き場も止まったと知らせない。止まると「終わった」になる（#3006）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const harness = h;
    const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
    const root = await relayRoot(h);
    const place = await makeContainer(root, id, { dockerId: "d9" });
    await addContainerSession(place, "w-org", { content: jsonlLine(1), process: CLAUDE });
    const fake = fakeDocker(root, { ps: ["d9 running"] });
    fake.processes.set("d9", [`${CLAUDE.pid} (claude) S ${"0 ".repeat(18)}${CLAUDE.started} 0`]);
    let state: "running" | "paused" | "exited" = "running";
    const execs: string[][] = [];
    const sessionDocker: CommandRunner = async (args) => {
      if (args[0] === "version") return { code: 0, stdout: "29.0.0", stderr: "" };
      if (args[0] === "ps") return { code: 0, stdout: `${id} ${state}`, stderr: "" };
      if (args[0] === "exec") execs.push([...args]);
      const waits = state === "running" && args.some((arg) => arg.includes("/proc/uptime"));
      return waits ? { code: 0, stdout: "\u001egh\u001f60\u001fgh auth refresh \u001fFirst copy your one-time code: AB12-CD34\nOpen https://github.com/login/device\n", stderr: "" } : { code: 1, stdout: "", stderr: "" };
    };
    h.start({ collector: createCollectorContext(fake.run, {}, join(h.dir, "nd-runtime.mjs")), sessionDocker });
    const last = () => statesOf(harness).at(-1) as { kind: string; browser_approval?: { code: string } } | undefined;
    await h.runUntil(() => last()?.browser_approval !== undefined);

    [state, fake.ps] = ["paused", ["d9 paused"]];
    await h.runUntil(() => harness.server.heartbeats.at(-1)?.containers?.sessions?.[0]?.state === "paused");
    await h.runFor(5_000);
    const [before, asked, logged] = [execs.length, fake.calls.filter((c) => c.args.includes("d9")).length, h.io.err.length];
    await h.runFor(200_000);
    expect(last()).toMatchObject({ kind: "waiting", browser_approval: { code: "AB12-CD34" } });
    expect(h.server.heartbeats.at(-1)?.places?.find((p) => p.container_id === id)?.state).toBe("running");
    expect([execs.length, fake.calls.filter((c) => c.args.includes("d9")).length]).toEqual([before, asked]);
    expect(h.io.err.slice(logged).join("\n")).not.toContain("session_state_unchecked");

    [state, fake.ps] = ["exited", ["d9 exited"]];
    await h.runUntil(() => kind(harness) === "ended");
  });

  it("開発コンテナの会話は、そのコンテナの中のプロセスで確かめる。収集コンテナを使えない間は変えず、コンテナが止まると「終わった」になる", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const harness = h;
    const root = await relayRoot(h);
    const c1 = await makeContainer(root, "c1", { dockerId: "d1" });
    const c2 = await makeContainer(root, "c2", { dockerId: "d2" });
    await addContainerSession(c1, "w-live", { content: jsonlLine(1), process: CLAUDE });
    await addContainerSession(c1, "w-lost", { content: jsonlLine(2), process: { pid: 77, started: "5" } });
    await addContainerSession(c2, "w-c2", { content: jsonlLine(3), process: CLAUDE });
    await writeFile(working(c1.dir, "w-live"), "1");
    const fake = fakeDocker(root, { ps: ["d1 running", "d2 running"] });
    const stat = `${CLAUDE.pid} (claude) S ${"0 ".repeat(18)}${CLAUDE.started} 0`;
    fake.processes.set("d1", [stat]).set("d2", [stat]);
    await startWithCollector(h, fake);
    await h.runUntil(() => kind(harness, "w-live") === "working" && kind(harness, "w-lost") === "ended" && kind(harness, "w-c2") === "waiting");
    // 収集コンテナを使えない間は、どの会話も終わったと言わない
    fake.collector = "stopped";
    fake.ps = ["d1 running", "d2 exited"];
    await h.runFor(200_000);
    expect([kind(harness, "w-live"), kind(harness, "w-c2")]).toEqual(["working", "waiting"]);
    fake.collector = "running";
    await h.runUntil(() => kind(harness, "w-c2") === "ended");
    expect(kind(harness, "w-live")).toBe("working");
    expect(h.server.invalid).toBe(0);
  });
});

describe("runCommand: 会話のタイトルを送らない（#1328）", () => {
  const aiTitle = (title: string): string => JSON.stringify({ type: "ai-title", aiTitle: title }) + "\n";
  const customTitle = (title: string): string => JSON.stringify({ type: "custom-title", customTitle: title }) + "\n";

  it("会話ログにタイトルの行があっても、会話が進んでも、ハートビートにタイトルを載せず、タイトルを state.json に残さない", async () => {
    h = await createHarness();
    const path = await addSession(h, "w-org", { content: aiTitle("ログイン画面の改善") + jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    await appendFile(path, customTitle("検索の速度の調査") + aiTitle("別の話題") + jsonlLine(2));
    const { size } = await stat(path);
    await h.runUntil(() => h!.server.streams.get(key(CONTAINER_ID, "w-org"))?.length === size);
    await h.runFor(30_000);
    const sent = h.server.heartbeats.flatMap((b) => b.sessions.filter((s) => s.session_id === "w-org"));
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.map((s) => s.title)).toEqual(sent.map(() => undefined));
    expect(await readRunState(h.dir)).not.toHaveProperty("titles");
  });
});

describe("runCommand: 開発コンテナの一覧（#792）", () => {
  const [MINE, THEIRS] = ["a".repeat(64), "b".repeat(64)];
  /** `mine` のほかに、自分で選んだコンテナの ID */
  const moreIds = (count: number) => Array.from({ length: count }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
  /** 自分で選んだ `mine` と、だれのものか分からない `secret-db` がある Docker。中でコマンドを動かしたコンテナの ID を `execs` に残す */
  const prepare = async (state: Parameters<typeof createHarness>[0] = {}) => {
    h = await createHarness(state);
    const harness = h;
    await writeFile(join(harness.dir, "dev-containers.json"), JSON.stringify({ added: [MINE], rechecked_at: 1, input: false }));
    const execs: string[] = [];
    const world = { running: true, more: 0 };
    const dev = { containerId: "" };
    const documents: { target: string; places: unknown }[] = [];
    const docker: CommandRunner = async (args, opts) => {
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
      if (args[0] === "ps" && args.includes("--quiet")) return ok(`${[MINE, THEIRS, ...moreIds(world.more)].join("\n")}\n`);
      if (args[0] === "container" && args[1] === "inspect") {
        const line = (id: string, name: string, running: boolean) => JSON.stringify({ id, name: `/${name}`, running, paused: false, started_at: "t1", read_only: false, labels: {} });
        return ok(`${[line(MINE, "mine", world.running), line(THEIRS, "secret-db", true), ...moreIds(world.more).map((id, i) => line(id, `more-${i}`, true))].join("\n")}\n`);
      }
      const target = args.find((arg) => arg === MINE || arg === THEIRS || moreIds(world.more).includes(arg));
      if (args[0] !== "exec" || target === undefined) return await harness.docker.run(args, opts);
      execs.push(target);
      if (args.includes(DEV_DOCUMENT_PLACE_FILE)) {
        documents.push({ target, places: JSON.parse(opts?.input ?? "") as unknown });
        return ok("");
      }
      // フロントで選ばれて置くとき。中には、会話が 1 つある
      if (args.includes("sh") && opts?.input !== undefined && opts.input !== "" && !args.includes("collect")) {
        dev.containerId = args.at(-3)!;
        await addContainerSession(await makeContainer(join(harness.root, "dev"), dev.containerId), "w-dev", { content: jsonlLine(1), continues: [] });
        return ok("");
      }
      if (args.includes("collect")) {
        const chunks: Buffer[] = [];
        const code = await collectCommand(join(harness.root, "dev"), Readable.from([String(opts?.input)]), new Writable({ write: (chunk: Buffer, _e, done) => (chunks.push(chunk), done()) }));
        return { ...ok(Buffer.concat(chunks).toString("utf8")), code };
      }
      return ok("claude\nv24.1.0 /usr/bin/node\nend\n");
    };
    const start = () => harness.start({ collector: createCollectorContext(docker, {}, join(harness.dir, "nd-runtime.mjs")) });
    const lists = () => harness.server.heartbeats.flatMap((b) => (b.dev_containers === undefined ? [] : [b.dev_containers.map((c) => [c.name, c.state])]));
    return { harness, execs, world, start, lists, dev, documents };
  };

  it("現状固定（#3377）: 収集コンテナを使っていなくても、選んだ開発コンテナがあれば、その置き場を places に載せる", async () => {
    const at = await prepare();
    at.harness.docker.collector = "missing";
    at.harness.server.devContainersWanted = [{ docker_container_id: MINE, show: true, requested_at: "2026-12-10T01:00:00.000Z" }];
    at.start();
    await at.harness.runUntil(() => at.harness.server.heartbeats.some((b) => (b.places ?? []).length > 0));
    const beat = at.harness.server.heartbeats.find((b) => (b.places ?? []).length > 0)!;
    expect(beat.collector).toBe("not_used");
    expect(beat.places!.map((p) => p.container_id)).toEqual([at.dev.containerId]);
  });

  it("自分のものだけを、変わったときだけ送る。確かめられないものは名前も送らず、中でコマンドも動かさない。止まったものは一覧に残す", async () => {
    const at = await prepare();
    at.start();
    await at.harness.runUntil(() => at.lists().length === 1);
    expect(at.lists()).toEqual([[["mine", "not_installed"]]]);
    await at.harness.runFor(180_000, 10_000);
    expect(at.lists()).toHaveLength(1);
    at.world.running = false;
    await at.harness.runUntil(() => at.lists().length === 2);
    expect(at.lists()[1]).toEqual([["mine", "stopped"]]);
    expect(at.execs).toEqual([MINE]);
    expect(JSON.stringify(at.harness.server.heartbeats)).not.toContain("secret-db");
    expect(JSON.stringify(at.harness.server.heartbeats)).not.toContain(THEIRS);
  });

  it("一覧を上限で切ったら、残りの数を載せる。残りの数だけが変わっても送り直し、切らなくなれば載せない（#3931）", async () => {
    const at = await prepare();
    await writeFile(join(at.harness.dir, "dev-containers.json"), JSON.stringify({ added: [MINE, ...moreIds(DEV_CONTAINERS_MAX + 1)], rechecked_at: 1, input: false }));
    const sent = () => at.harness.server.heartbeats.flatMap((b) => (b.dev_containers === undefined ? [] : [[b.dev_containers.length, b.dev_containers_remaining]]));
    at.world.more = DEV_CONTAINERS_MAX + 1;
    at.start();
    await at.harness.runUntil(() => sent().length === 1);
    // 名前の順で最後の、一覧に載っていないものだけが消える
    at.world.more = DEV_CONTAINERS_MAX;
    await at.harness.runUntil(() => sent().length === 2);
    at.world.more = 0;
    await at.harness.runUntil(() => sent().length === 3);
    expect(sent()).toEqual([[DEV_CONTAINERS_MAX, 2], [DEV_CONTAINERS_MAX, 1], [1, undefined]]);
  });

  it("一時停止の間と、会話を送らない設定では、調べも送りもしない", async () => {
    const at = await prepare();
    await pauseCommand(at.harness.dir, at.harness.io.io, { nowMs: at.harness.clock.now });
    at.start();
    await at.harness.runFor(180_000);
    expect(heartbeatCount(at.harness)).toBeGreaterThan(0);
    expect([at.lists(), at.execs]).toEqual([[], []]);
    await at.harness.cleanup();
    const muted = await prepare({ state: { send_declined: true } });
    muted.start();
    await muted.harness.runFor(180_000);
    expect(heartbeatCount(muted.harness)).toBeGreaterThan(0);
    expect([muted.lists(), muted.execs]).toEqual([[], []]);
  });

  it("フロントで選ぶと、次の間隔を待たずに置いて会話を送る。やめると消し、一覧を知らせ直す（#793）", async () => {
    const at = await prepare();
    // 何秒で届くかは見ないので、歩幅を広げて歩数を減らす
    const until = (condition: () => boolean) => at.harness.runUntil(condition, undefined, 5_000);
    const want = (show: boolean) => (at.harness.server.devContainersWanted = [{ docker_container_id: MINE, show, requested_at: "2026-12-10T01:00:00.000Z" }]);
    want(true);
    at.start();
    await until(() => at.harness.server.streams.size === 1);
    const shown = at.harness.server.heartbeats.flatMap((b) => b.dev_containers ?? []).find((c) => c.state === "shown")!;
    const [chunk] = at.harness.server.chunkRequests.flatMap((r) => r.chunks);
    expect(chunk).toMatchObject({ container_id: shown.container_id, session_id: "w-dev" });
    expect((await readRunState(at.harness.dir)).dev_container_choices).toMatchObject([{ container_id: shown.container_id, shown: true }]);
    // 置き場に、ほかの人のコンテナは現れない
    expect(at.execs).not.toContain(THEIRS);
    // PC で許していなければ、中継の子の会話でも、続きの会話を待たずに渡せなかったと返す
    const askedAt = at.harness.server.inputResults.length;
    at.harness.server.inputs = [{ input_id: "inp_0190a0b0-0000-7000-8000-000000000001", container_id: shown.container_id!, session_id: "w-dev", question_id: null, answers: ["続けて"], state: "pending" }];
    await until(() => at.harness.server.inputs.length === 0);
    expect(at.harness.server.inputResults.slice(askedAt).map((r) => r.state)).toEqual(["failed"]);
    expect(at.harness.server.heartbeats.map((b) => b.dev_container_input)).not.toContain(true);
    want(false);
    await until(() => at.lists().at(-1)?.[0]?.[1] === "not_installed");
    const sent = at.harness.server.chunkRequests.length;
    await at.harness.runFor(180_000, 10_000);
    expect(at.harness.server.chunkRequests).toHaveLength(sent);
  });

  it("応答の共有文書の置き場を、表示している開発コンテナにだけ置く（#863）", async () => {
    const at = await prepare();
    const places = [{ web_origin: "https://nd.example.com", team_id: "team_01890a5d-ac96-774b-bcce-000000000001", project_id: "prj_01890a5d-ac96-774b-bcce-0000000000b1", github_repo: "acme/shared", repositories: ["acme/web"] }];
    at.harness.server.devDocumentPlaces = places;
    at.start();
    await at.harness.runUntil(() => at.lists().length === 1);
    expect(at.documents).toEqual([]);
    at.harness.server.devContainersWanted = [{ docker_container_id: MINE, show: true, requested_at: "2026-12-10T01:00:00.000Z" }];
    await at.harness.runUntil(() => at.documents.length > 0);
    await at.harness.runFor(180_000, 10_000);
    expect(at.documents).toEqual([{ target: MINE, places }]);
  });

  it("PC で許すと、待たずに知らせて文を開発コンテナの中へ置く。取り消すと、何も置かずに断る（#794）", async () => {
    const at = await prepare();
    // 何秒で届くかは見ないので、歩幅を広げて歩数を減らす
    const until = (condition: () => boolean) => at.harness.runUntil(condition, undefined, 5_000);
    at.harness.server.devContainersWanted = [{ docker_container_id: MINE, show: true, requested_at: "2026-12-10T01:00:00.000Z" }];
    at.start();
    await until(() => at.harness.server.streams.size === 1);
    const messages = join(at.harness.root, "dev", at.dev.containerId, "messages");
    const fileOf = (kind: string) => join(messages, `w-dev.${kind}`);
    await mkdir(messages, { recursive: true });
    await writeFile(fileOf("idle"), "1");
    const send = (n: number) => (at.harness.server.inputs = [{ input_id: `inp_0190a0b0-0000-7000-8000-${String(n).padStart(12, "0")}`, container_id: at.dev.containerId, session_id: "w-dev", question_id: null, answers: [`文 ${n}`], state: "pending" }]);
    const states = () => at.harness.server.inputResults.map((r) => r.state);

    send(1);
    await until(() => at.harness.server.inputs.length === 0);
    expect(states()).toEqual(["failed"]);

    const allow = (input: boolean) => devContainersInputCommand(at.harness.dir, input, at.harness.io.io);
    const told = () => at.harness.server.heartbeats.at(-1)?.dev_container_input;
    await allow(true);
    await until(() => told() === true);
    send(2);
    await until(() => existsSync(fileOf("message")));
    expect(JSON.parse(await readFile(fileOf("message"), "utf8"))).toMatchObject({ text: expect.stringContaining("文 2") });
    await rename(fileOf("message"), fileOf("handed"));
    await land(join(at.harness.root, "dev", at.dev.containerId), "w-dev");
    await until(() => at.harness.server.inputs.length === 0);
    expect(states()).toEqual(["failed", "claimed", "delivered"]);

    await allow(false);
    await until(() => told() === false);
    send(3);
    await until(() => at.harness.server.inputs.length === 0);
    expect(states().at(-1)).toBe("failed");
    expect(existsSync(fileOf("message"))).toBe(false);
  });
});

describe("runCommand: 1 つの種類の送信だけが通らない（#917）", () => {
  const id = "ses_01890a5d-ac96-774b-bcce-0000000000a1";
  it("承認の結果が 503 を返し続けても、会話のチャンクとハートビートが届く", async () => {
    const route = "approval_answer_results/create";
    h = await createHarness({ server: { interval: 60 } });
    const { server, times } = h;
    const sessionDocker: CommandRunner = async (args) => ({ code: ["version", "ps", "image"].includes(args[0] ?? "") ? 0 : 1, stdout: args[0] === "version" ? "29.0.0" : args[0] === "image" ? "sha256:作り物\n" : "", stderr: "" });
    server.answers.push({ kind: "approval", answer_id: "01890a5d-ac96-774b-bcce-0000000000a1", container_id: id, repository: "acme/web", issue: 12, digest: "0".repeat(64), word: "approved", reason: null });
    server.unavailable.add(route);
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start({ sessionDocker });
    const timesOf = (suffix: string): number[] => times.filter((_at, i) => server.paths[i]!.endsWith(suffix));
    const gaps = (at: number[]): number[] => at.slice(1).map((value, i) => value - at[i]!);
    await h.runUntil(() => timesOf(route).length >= 3);
    await appendFile(path, jsonlLine(2));
    await h.runFor(200_000);
    expect(server.streams.get(key(CONTAINER_ID, "w-org"))!.toString("utf8")).toBe(jsonlLine(1) + jsonlLine(2));
    expect(Math.max(...gaps(timesOf("heartbeats/create")))).toBeLessThanOrEqual(72_000);
    // 通らない種類だけを、倍ずつ 60 秒まで空ける
    const failed = gaps(timesOf(route));
    for (const [i, gap] of failed.entries()) expect(gap).toBeGreaterThanOrEqual(Math.min(4_000 * 2 ** i, 60_000));
    expect(failed.length).toBeGreaterThanOrEqual(5);
    const logged = h.io.err.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line["msg"] === "send_failed");
    expect(logged.length).toBeGreaterThan(0);
    for (const line of logged) expect(line).toMatchObject({ kind: "answer_results", reason: "503" });
    // 直れば届く
    server.unavailable.clear();
    await h.runUntil(() => server.answerResults.length > 0, 200);
    expect(server.invalid).toBe(0);
  });

  it.each([["heartbeats/create", "local_messages/create"], ["local_messages/create", "heartbeats/create"]])("%s だけが 503 でも、%s は届く", async (broken, other) => {
    h = await createHarness({ server: { interval: 60 } });
    const { server } = h;
    const path = await addSession(h, "w-org", { content: jsonlLine(1) });
    h.start();
    await h.runUntil(() => chunkCount(h!) >= 1);
    server.unavailable.add(broken);
    await appendFile(path, jsonlLine(2));
    const before = server.paths.length;
    await h.runFor(200_000);
    const sent = server.paths.slice(before);
    expect(sent.some((p) => p.endsWith(other))).toBe(true);
    expect(sent.filter((p) => p.endsWith(broken)).length).toBeLessThanOrEqual(8);
  });
});

describe("runCommand: 休ませた PC の印の写し（#1721）", () => {
  const SESSION = "ses_01890a5d-ac96-774b-bcce-0000000000b1";
  const mark = (phase: "stopped" | "starting", generation: number) => ({ kind: "rest", generation, stopped_at: "2026-12-21T03:30:00.000Z", from: "pc", sessions: [SESSION], phase, left: [] });

  it("サーバーに届かない間に休ませて戻しても、つながった回のハートビートに今の印が載り、サーバーが受けたら戻している途中の印を消す", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const { server } = h;
    server.unavailable.add("heartbeats/create");
    await writeFile(join(h.dir, STOP_FILE), JSON.stringify(mark("stopped", 2)), { mode: 0o600 });
    h.start();
    await h.runUntil(() => server.paths.some((p) => p.endsWith("heartbeats/create")));
    // 届かない間に戻す（start が印を starting に書き換える）
    await writeFile(join(h.dir, STOP_FILE), JSON.stringify(mark("starting", 3)), { mode: 0o600 });
    server.unavailable.clear();

    await h.runUntil(() => server.heartbeats.length >= 1);
    expect(server.heartbeats[0]!.stop).toMatchObject({ phase: "starting", generation: 3, sessions: [SESSION] });
    await h.runUntil(() => !existsSync(join(h!.dir, STOP_FILE)));
    expect(await readStopMark(h.dir)).toBeNull();
  });

  it("フロントで押した「戻す」は、押したときの世代が今の印と違えば行わず、受けたと返して指示を消してもらう（#1769）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const { server } = h;
    await writeFile(join(h.dir, STOP_FILE), JSON.stringify(mark("stopped", 2)), { mode: 0o600 });
    const order = "0193a000-0000-7000-8000-000000000001";
    server.stopWanted = { kind: "start", order_id: order, generation: 1 };
    h.start();

    await h.runUntil(() => server.heartbeats.some((beat) => beat.stop_taken === order));
    expect(server.stopWanted).toBeNull();
    expect(await readStopMark(h.dir)).toMatchObject({ phase: "stopped", generation: 2 });
  });

  it("フロントで押した「休ませる」は、印を書いてから受けたと返し、以後のハートビートにフロントから止めた印を載せる（#1769）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const { server } = h;
    const order = "0193a000-0000-7000-8000-000000000002";
    server.stopWanted = { kind: "rest", order_id: order, force: false };
    h.start();

    await h.runUntil(() => server.heartbeats.some((beat) => beat.stop_taken === order));
    const taken = server.heartbeats.find((beat) => beat.stop_taken === order);
    expect(taken?.stop).toMatchObject({ kind: "rest", from: "front" });
    expect(server.stopWanted).toBeNull();
    expect(await readStopMark(h.dir)).toMatchObject({ kind: "rest", from: "front" });
  });

  it("休ませている間は毎回印を載せ、印を消さない", async () => {
    h = await createHarness({ server: { interval: 60 } });
    await writeFile(join(h.dir, STOP_FILE), JSON.stringify(mark("stopped", 2)), { mode: 0o600 });
    h.start();
    await h.runUntil(() => h!.server.heartbeats.length >= 2, 200);

    // 理由 user_stopped で、サーバーは連絡の途絶えの知らせを出さない
    for (const beat of h.server.heartbeats) expect(beat).toMatchObject({ stop: { phase: "stopped", generation: 2 }, offline_reason: "user_stopped" });
    expect(await readStopMark(h.dir)).toMatchObject({ phase: "stopped" });
  });

  it("常駐が止まる前の最後のハートビートにも印を載せる。載せないと、サーバーが休ませていないとみなして写しを消す（#1769）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    await writeFile(join(h.dir, STOP_FILE), JSON.stringify({ ...mark("stopped", 2), kind: "quit" }), { mode: 0o600 });
    h.start({ powerWatch: () => () => undefined });
    await h.runUntil(() => h!.server.heartbeats.length >= 1);
    const count = h.server.heartbeats.length;
    await h.stop();

    expect(h.server.heartbeats.slice(count)).toEqual([expect.objectContaining({ offline_reason: "user_stopped", stop: expect.objectContaining({ kind: "quit", phase: "stopped", generation: 2 }) })]);
  });
});

describe("runCommand: スリープ・時計のずれ・OS の終了（#1770）", () => {
  const logged = (harness: Harness, msg: string): number => harness.io.err.filter((line) => line.includes(`"${msg}"`)).length;

  it("スリープから戻ると（壁時計が 1 時間進む）、異常にせず、WebSocket をつなぎ直してすぐハートビートを送る", async () => {
    ws = await startSocketServer();
    h = await createHarness({ server: { interval: 60, socketUrl: ws.url } });
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 1 && ws!.open() === 1);
    await h.runFor(10_000);
    const [beats, connects] = [heartbeatCount(h), ws.connects.length];

    h.clock.advance(3_600_000);
    const woke = h.clock.now();
    await h.runUntil(() => ws!.connects.length > connects && heartbeatCount(h!) > beats);

    expect(h.clock.now() - woke).toBeLessThan(10_000);
    expect(logged(h, "clock_jumped")).toBe(1);
    expect(logged(h, "run_error")).toBe(0);
  });

  it("時計のずれ（clock_skew）で断られたら、止まらずに、OS が時計を合わせるのを待って送り直す", async () => {
    const skew = { status: 401, body: { reason: "dpop_invalid", detail: "clock_skew" } };
    let skewed = 1;
    h = await createHarness({ server: { interval: 60, respondWith: (kind) => (kind === "heartbeat" && skewed-- > 0 ? skew : undefined) } });
    h.start();
    await h.runUntil(() => heartbeatCount(h!) >= 1);
    const [first, second] = h.times;
    expect(second! - first!).toBeGreaterThanOrEqual(10_000);
    expect(logged(h, "clock_skew_waiting")).toBe(1);
  });

  it("時計のずれが 60 秒を過ぎても直らなければ、時計を合わせるよう出して止まる", async () => {
    const skew = { status: 401, body: { reason: "dpop_invalid", detail: "clock_skew" } };
    h = await createHarness({ server: { interval: 60, respondWith: (kind) => (kind === "heartbeat" ? skew : undefined) } });
    h.start();
    const tried = (): number[] => h!.times.filter((_, i) => h!.server.paths[i]?.endsWith("heartbeats/create"));
    // 最初の 1 回と、10 秒ずつ 5 回の送り直しの間は止まらない
    await h.runUntil(() => tried().length === 6);
    expect(tried().at(-1)! - tried()[0]!).toBe(50_000);
    // 6 回目の送り直しでも断られたら止まる
    h.clock.advance(10_000);
    expect(await h.finished()).toBe(1);
    expect(h.server.paths.filter((p) => p.endsWith("heartbeats/create"))).toHaveLength(7);
    expect(h.io.err.join("\n")).toContain("PC の時計を合わせてください");
  });

  /** 動いているセッション A のある Docker */
  const SESSION = "ses_01890a5d-ac96-774b-bcce-0000000000b1";
  const withSession = () => {
    const calls: string[][] = [];
    const sessionDocker: CommandRunner = async (args) => {
      calls.push([...args]);
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
      if (args[0] === "version") return ok("27.0.0\n");
      if (args[0] === "ps" && args.some((a) => a.includes("role=session"))) return ok(args.includes("--all") ? `${SESSION} running\n` : `${SESSION} acme/web\n`);
      return ok("");
    };
    return { calls, sessionDocker };
  };

  it("OS の終了（SIGTERM）では、動いているセッションを強制で止め、次の起動で再開するよう記録に残す", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const docker = withSession();
    const term = new AbortController();
    h.start({ sessionDocker: docker.sessionDocker, signal: term.signal });
    await h.runUntil(() => heartbeatCount(h!) >= 1);

    term.abort("SIGTERM");
    h.clock.advance(1);
    expect(await h.finished()).toBe(0);

    expect(docker.calls.filter((c) => c[0] === "exec" && c.includes("stop")).map((c) => [c[1], c.at(-1)])).toEqual([[`nd-${SESSION}`, "force"]]);
    expect(docker.calls.filter((c) => c[0] === "stop").map((c) => c[1])).toEqual([`nd-${SESSION}-docker`, `nd-${SESSION}`]);
    expect(await readRunning(h.dir)).toEqual([SESSION]);
  });

  it("OS の終了では、セッションを止め終えるのを待たずに、止まる理由を載せた最後のハートビートを送る", async () => {
    const term = new AbortController();
    let arrived = (): void => undefined;
    const goodbye = new Promise<void>((resolve) => (arrived = resolve));
    h = await createHarness({ server: { interval: 60, respondWith: (kind) => void (kind === "heartbeat" && term.signal.aborted && arrived()) } });
    const docker = withSession();
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const sessionDocker: CommandRunner = async (args, opts) => {
      if (args[0] === "exec" && args.includes("stop")) await held;
      return await docker.sessionDocker(args, opts);
    };
    h.start({ sessionDocker, signal: term.signal, powerWatch: () => () => undefined });
    await h.runUntil(() => heartbeatCount(h!) >= 1);

    term.abort("SIGTERM");
    // 時計は進めない。`run` はもう待ちに入らないので、進めると、セッションを止める期限が先に来て `runUntil` の落ち着き待ちが終わらなくなる
    await goodbye;
    expect(h.server.heartbeats.at(-1)?.offline_reason).toBe("shutdown");
    expect(docker.calls.filter((c) => c[0] === "stop")).toEqual([]);
    release();
    expect(await h.finished()).toBe(0);
    expect(docker.calls.filter((c) => c[0] === "stop").map((c) => c[1])).toEqual([`nd-${SESSION}-docker`, `nd-${SESSION}`]);
  });

  it("macOS: 案内する restart で起こし直しても、動いているセッションを止めない。その後の OS の終了では止める（#2101）", async () => {
    h = await createHarness({ server: { interval: 60 } });
    const support = join(h.root, "home/Library/Application Support");
    await mkdir(support, { recursive: true });
    await symlink(h.dir, join(support, "nd-runtime"));
    /** 常駐を起こし、`end` の間に SIGTERM を送り、止めたコンテナを返す */
    const stoppedBy = async (end: (sigterm: () => Promise<void>) => Promise<void>): Promise<(string | undefined)[]> => {
      const docker = withSession();
      const term = new AbortController();
      const beats = heartbeatCount(h!);
      h!.start({ sessionDocker: docker.sessionDocker, signal: term.signal });
      await h!.runUntil(() => heartbeatCount(h!) > beats);
      await end(async () => {
        term.abort("SIGTERM");
        h!.clock.advance(1);
        expect(await h!.finished()).toBe(0);
      });
      return docker.calls.filter((c) => c[0] === "stop").map((c) => c[1]);
    };

    const restarted = await stoppedBy(async (sigterm) => {
      const { io } = fakeIo({ home: join(h!.root, "home"), platform: "darwin" });
      io.exec = async (_command, args) => {
        // launchctl は、動いている常駐に SIGTERM を送り、終わるのを待つ
        if (args[0] === "kickstart") await sigterm();
        return { code: 0, output: "state = running" };
      };
      expect(await restartServiceCommand(io)).toBe(0);
    });
    expect(restarted).toEqual([]);

    expect(await stoppedBy(async (sigterm) => await sigterm())).toEqual([`nd-${SESSION}-docker`, `nd-${SESSION}`]);
  });

  it("インストールの入れ替えの止める合図と、Ctrl+C（SIGINT）では、セッションを止めない", async () => {
    for (const [reason, pending] of [["SIGTERM", true], ["SIGINT", false]] as const) {
      h = await createHarness({ server: { interval: 60 } });
      if (pending) await writeFile(join(h.dir, APPLY_PENDING_FILE), "");
      const docker = withSession();
      const term = new AbortController();
      h.start({ sessionDocker: docker.sessionDocker, signal: term.signal });
      await h.runUntil(() => heartbeatCount(h!) >= 1);
      term.abort(reason);
      h.clock.advance(1);
      expect(await h.finished()).toBe(0);
      expect(docker.calls.filter((c) => c[0] === "stop" || (c[0] === "exec" && c.includes("stop")))).toEqual([]);
      await h.cleanup();
    }
  });
});
