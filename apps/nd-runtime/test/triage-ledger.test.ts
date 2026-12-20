import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { triageAskText } from "@nd-factory/contracts/triage";
import { createClock } from "@nd-factory/core/clock";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import type { Io } from "../src/io.ts";
import { ndApprovalsStatsCommand } from "../src/triage-ledger.ts";

// `nd-approvals stats`（docs/nd-factory/detail/decisions.md の「バトラーに替える」の効果を測る手順、#1447）。
// 捌きの控えとバトラーの会話の記録から、捌きの数・人へ出した数・期限切れの数・頼み 1 つあたりの費用を出す

const NOW = new Date("2026-12-19T12:00:00.000Z");
const digestOf = (n: number): string => n.toString(16).padStart(64, "0");

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "nd-runtime-ledger-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const ledgerPath = () => join(dir, "ledger.jsonl");
const projectsDir = () => join(dir, "claude", "ndf", "accounts", "g1", "projects");
const entry = (digest: string, action: string, at: string) => ({ at, digest, issue: "acme/web#34", action, word: action === "answer" ? "reply" : null, reason: "理由" });

/** 頼む文（仕組みが組む文と同じ形）を受けた行と、その応答の行 */
const askLine = (digest: string, at: string, triager: "butler" | "organizer" = "butler") =>
  JSON.stringify({
    type: "user",
    timestamp: at,
    message: { role: "user", content: triageAskText({ issuer: "worker", gate: "ask", title: "検証環境を足すか", repository: "acme/web", issue: "#34", digest, triager, until: at, answerable: true, withdrawable: true }) },
  });
const replyLine = (id: string, usage: object) => JSON.stringify({ type: "assistant", timestamp: NOW.toISOString(), message: { id, role: "assistant", content: [], usage } });

/** 実物（NDF 12.4.23）の `ndf relay ls` の行の形。`transcript` は無く、`session_id` を持つ */
const relayRow = (name: string, sessionId: string, cwd = "/work/web") => ({ args: [], background: false, cwd, moved: false, name, pid: 100, reason: null, registered: "2026-12-19T00:00:00Z", role: null, running: true, seat: name, session_id: sessionId, state: "idle", turn_done: true, version: "12.4.23" });
const BUTLER_ID = "11111111-1111-4111-8111-111111111111";
const OLD_BUTLER_ID = "22222222-2222-4222-8222-222222222222";
const ORGANIZER_ID = "33333333-3333-4333-8333-333333333333";

/** NDF のアカウントの下の会話の記録の置き場に、会話の記録を置く。書いた時刻は mtime */
async function putTranscript(sessionId: string, lines: string[], mtime: Date = NOW, folder = "-work-web") {
  const path = join(projectsDir(), folder, `${sessionId}.jsonl`);
  await mkdir(join(projectsDir(), folder), { recursive: true });
  await writeFile(path, lines.join("\n"));
  await utimes(path, mtime, mtime);
}

/** `ndf relay ls` の偽。rows を items として返す */
const relayLs =
  (rows: object[]): CommandRunner =>
  async () => ({ code: 0, stdout: JSON.stringify({ status: "ok", items: rows, metrics: {} }), stderr: "" });

async function stats(args: string[], ndf: CommandRunner) {
  const out: string[] = [];
  const err: string[] = [];
  const io = { out: (line: string) => out.push(line), err: (line: string) => err.push(line) } as unknown as Io;
  const code = await ndApprovalsStatsCommand(args, io, ndf, { ledgerPath: ledgerPath(), clock: createClock(() => NOW.getTime()), projectsDirs: [join(dir, "claude", "projects"), projectsDir()] });
  return { code, out, err, text: out.join("\n") };
}

describe("nd-approvals stats", () => {
  it("控えの直近の日数の行から、返しの種類ごとの捌きの数を出し、バトラーがいなければ期限切れと費用を「まだ無い」と出す", async () => {
    const rows = [entry(digestOf(1), "answer", "2026-12-18T00:00:00.000Z"), entry(digestOf(2), "escalate", "2026-12-17T00:00:00.000Z"), entry(digestOf(3), "withdraw", "2026-12-16T00:00:00.000Z"), entry(digestOf(4), "answer", "2026-12-01T00:00:00.000Z")];
    await writeFile(ledgerPath(), `${rows.map((row) => JSON.stringify(row)).join("\n")}\n壊れた行\n`);
    const { code, text } = await stats(["--days", "7"], relayLs([relayRow("session", ORGANIZER_ID)]));
    expect(code).toBe(0);
    expect(text).toContain("捌いた数: 3（自分で回答 1・人へ出した 1・取り下げ 1）");
    expect(text).toContain("人へ出した数: 1");
    expect(text).toContain("期限切れの数: まだ無い（バトラーがいない）");
    expect(text).toContain("頼み 1 つあたりの費用: まだ無い（バトラーがいない）");
  });

  it("控えもバトラーの会話も無ければ、どれも 0 か「まだ無い」で出す", async () => {
    const { code, text } = await stats([], async () => ({ code: 1, stdout: "", stderr: "ndf が無い" }));
    expect(code).toBe(0);
    expect(text).toContain("捌いた数: 0");
    expect(text).toMatch(/頼み 1 つあたりの費用: まだ無い/);
  });

  it("transcript の無い実物の行の session_id から、アカウントの下のバトラーの会話の記録を探し、控えに返しの無い期限切れの頼みを数え、頼み 1 つあたりの使用量の中央値と最大を出す", async () => {
    // 頼み 3 つ: 1 は捌いた、2 は期限（10 分）を過ぎても返しが無い、3 はまだ期限の前
    await writeFile(ledgerPath(), `${JSON.stringify(entry(digestOf(1), "answer", "2026-12-19T10:05:00.000Z"))}\n`);
    const transcript = [
      askLine(digestOf(1), "2026-12-19T10:00:00.000Z"),
      replyLine("msg_1", { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1_000, output_tokens: 50 }),
      // 同じ応答が内容のかたまりごとに何行も出ても、1 回だけ数える
      replyLine("msg_1", { input_tokens: 10, cache_creation_input_tokens: 100, cache_read_input_tokens: 1_000, output_tokens: 50 }),
      replyLine("msg_2", { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 1_000, output_tokens: 50 }),
      askLine(digestOf(2), "2026-12-19T11:00:00.000Z"),
      replyLine("msg_3", { input_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 3_000, output_tokens: 300 }),
      askLine(digestOf(3), "2026-12-19T11:55:00.000Z"),
      replyLine("msg_4", { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 500, output_tokens: 10 }),
    ];
    // 作業フォルダの名前と違うフォルダでも、会話の ID で探す
    await putTranscript(BUTLER_ID, transcript, NOW, "-work-elsewhere");
    const { code, text } = await stats([], relayLs([relayRow("session", ORGANIZER_ID), relayRow("butler", BUTLER_ID)]));
    expect(code).toBe(0);
    expect(text).toContain("捌いた数: 1（自分で回答 1・人へ出した 0・取り下げ 0）");
    expect(text).toContain("人へ出した数: 1（取り次ぎ 0・期限切れ 1）");
    expect(text).toContain("期限切れの数: 1");
    expect(text).toContain("頼み 3 件");
    // 入力は 20・40・5 なので中央値 20・最大 40。出力は 100・300・10 なので中央値 100・最大 300
    expect(text).toMatch(/中央値 入力 20・キャッシュの書き込み 0・キャッシュの読み取り 2000・出力 100／最大 入力 40・キャッシュの書き込み 100・キャッシュの読み取り 3000・出力 300/);
  });

  it("期間の中でバトラーの会話が切り替わっても、前の会話の頼みを数える", async () => {
    await putTranscript(OLD_BUTLER_ID, [askLine(digestOf(1), "2026-12-19T09:00:00.000Z"), replyLine("msg_1", { input_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 10 })], new Date("2026-12-19T09:30:00.000Z"));
    await putTranscript(BUTLER_ID, [askLine(digestOf(2), "2026-12-19T11:00:00.000Z"), replyLine("msg_2", { input_tokens: 30, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 30 })]);
    // 期間（1 日）より前に書き終えた会話は読まない
    await putTranscript("44444444-4444-4444-8444-444444444444", [askLine(digestOf(3), "2026-12-10T09:00:00.000Z")], new Date("2026-12-10T09:30:00.000Z"));
    const { text } = await stats(["--days", "1"], relayLs([relayRow("butler", BUTLER_ID)]));
    expect(text).toContain("期限切れの数: 2");
    expect(text).toContain("頼み 2 件");
    expect(text).toMatch(/最大 入力 30/);
  });

  it("バトラーはいるが頼みが無いときは「この期間にバトラーへの頼みが無い」と出し、「会話がまだ無い」とは出さない", async () => {
    // 記録がまだ無い会話と、頼みの無い会話のどちらでも
    for (const lines of [null, [replyLine("msg_1", { input_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 })]]) {
      if (lines !== null) await putTranscript(BUTLER_ID, lines);
      const { text } = await stats([], relayLs([relayRow("butler", BUTLER_ID)]));
      expect(text).toContain("期限切れの数: 0");
      expect(text).toContain("頼み 1 つあたりの費用: まだ無い（この期間にバトラーへの頼みが無い）");
      expect(text).not.toContain("会話がまだ無い");
    }
  });

  it("同じ作業フォルダのオーガナイザーの会話の頼みを、バトラーの頼みに数えない", async () => {
    await putTranscript(ORGANIZER_ID, [askLine(digestOf(1), "2026-12-19T10:00:00.000Z", "organizer"), replyLine("msg_1", { input_tokens: 99, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 99 })]);
    await putTranscript(BUTLER_ID, [askLine(digestOf(2), "2026-12-19T11:00:00.000Z"), replyLine("msg_2", { input_tokens: 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 5 })]);
    const { text } = await stats([], relayLs([relayRow("session", ORGANIZER_ID), relayRow("butler", BUTLER_ID)]));
    expect(text).toContain("期限切れの数: 1");
    expect(text).toContain("頼み 1 件");
    expect(text).not.toMatch(/入力 99/);
  });

  it.each([[["--days", "0"]], [["--days", "x"]], [["--weeks", "1"]]])("日数の誤りは 2 で終わる: %j", async (args) => {
    expect((await stats(args, relayLs([]))).code).toBe(2);
  });
});
