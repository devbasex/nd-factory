import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openLog, rotateLogs } from "../src/logs.ts";
import { TOKEN } from "./support.ts";

let root: string;
let dir: string;
let logs: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-logs-"));
  dir = join(root, "state");
  logs = join(dir, "logs");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-10T12:00:00Z");
const MB = 1024 * 1024;

async function logFile(name: string, size: number, mtimeMs: number): Promise<void> {
  await mkdir(logs, { recursive: true });
  const path = join(logs, name);
  await writeFile(path, Buffer.alloc(size, 0x61));
  await utimes(path, mtimeMs / 1000, mtimeMs / 1000);
}

/** 書き手の rotateLogs は待たずに走るので、ファイルの一覧が落ち着くまで待つ */
async function listLogs(): Promise<string[]> {
  await new Promise((resolve) => setTimeout(resolve, 20));
  return (await readdir(logs)).sort();
}

describe("rotateLogs", () => {
  it("8 日前のファイルが消え、6 日前のファイルが残る", async () => {
    await logFile("nd-runtime-2026-12-02.log", 10, NOW - 8 * DAY);
    await logFile("nd-runtime-2026-12-04.log", 10, NOW - 6 * DAY);
    await rotateLogs(dir, NOW);
    expect(await readdir(logs)).toEqual(["nd-runtime-2026-12-04.log"]);
  });

  it("合計 10 MB ちょうどは消さず、1 バイト超えると最も古いファイルが消える", async () => {
    await logFile("nd-runtime-2026-12-08.log", 5 * MB, NOW - 2 * DAY);
    await logFile("nd-runtime-2026-12-09.log", 5 * MB, NOW - DAY);
    await rotateLogs(dir, NOW);
    expect((await readdir(logs)).sort()).toEqual(["nd-runtime-2026-12-08.log", "nd-runtime-2026-12-09.log"]);
    await logFile("nd-runtime-2026-12-10.log", 1, NOW);
    await rotateLogs(dir, NOW);
    expect((await readdir(logs)).sort()).toEqual(["nd-runtime-2026-12-09.log", "nd-runtime-2026-12-10.log"]);
  });

  it("ファイルの無い logs/ と、logs/ の無い状態ディレクトリで何もしない", async () => {
    await rotateLogs(dir, NOW);
    await mkdir(logs, { recursive: true });
    await rotateLogs(dir, NOW);
    expect(await readdir(logs)).toEqual([]);
  });
});

describe("openLog", () => {
  it("1 行の JSON が今日のファイルに足され、秘密の形の値が伏せられる", async () => {
    const logger = openLog(dir, () => NOW);
    logger.warn("send_failed", { reason: "503", api_reason: TOKEN });
    logger.info("run_started", { version: "0.1.0" });
    const text = await readFile(join(logs, "nd-runtime-2026-12-10.log"), "utf8");
    const lines = text.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line["msg"])).toEqual(["send_failed", "run_started"]);
    expect(lines[0]).toMatchObject({ level: "warn", reason: "503" });
    expect(text).not.toContain(TOKEN.split(".")[2]!);
    expect(logger.failed()).toBe(false);
  });

  it("対応表に無い名前と項目、セッションの ID の無いセッションの行は、型の検査で落ちる", () => {
    const { warn } = openLog(dir, () => NOW);
    const wrong = (): void => {
      // @ts-expect-error 表に無い名前
      warn("no_such_line");
      // @ts-expect-error 表に無い項目
      warn("limited", { transcript_path: "/tmp/a.jsonl" });
      // @ts-expect-error session の行に session_id が無い
      warn("session_not_read", { reason: "unreadable" });
    };
    expect(wrong).toBeTypeOf("function");
  });

  it("日付が変わると次の日のファイルへ移る", async () => {
    let now = NOW;
    const logger = openLog(dir, () => now);
    logger.info("paused");
    now = NOW + DAY;
    logger.info("resumed");
    expect(await listLogs()).toEqual(["nd-runtime-2026-12-10.log", "nd-runtime-2026-12-11.log"]);
    expect(await readFile(join(logs, "nd-runtime-2026-12-11.log"), "utf8")).toContain('"msg":"resumed"');
  });

  it("5 MB を超えると番号の付いたファイルへ移る", async () => {
    await logFile("nd-runtime-2026-12-10.log", 5 * MB - 10, NOW);
    const logger = openLog(dir, () => NOW);
    logger.info("run_started", { version: "x".repeat(100) });
    expect(await listLogs()).toEqual(["nd-runtime-2026-12-10.1.log", "nd-runtime-2026-12-10.log"]);
    expect(await readFile(join(logs, "nd-runtime-2026-12-10.1.log"), "utf8")).toContain('"msg":"run_started"');
  });

  it("書けないときに投げず、書けなかったことを覚える", async () => {
    await writeFile(join(root, "file"), "");
    const logger = openLog(join(root, "file", "state"), () => NOW);
    expect(() => logger.warn("send_failed", { reason: "503" })).not.toThrow();
    expect(logger.failed()).toBe(true);
  });
});
