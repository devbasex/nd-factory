import { appendFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CommandResult } from "../src/command.ts";
import type { TitleRecord } from "../src/state.ts";
import { isShortReply, scanTitle, type SkipRange } from "../src/title-source.ts";
import { createTitleManager, TITLE_INTERVAL_MS, type TitleLog, type TitleManager } from "../src/titles.ts";

// 会話のタイトルの決め方（machine-conversations.md の「会話のタイトル」）。会話ログは一時のファイル、モデルは偽物、時計は手で進める。タイトルは作り物

const START = Date.parse("2026-12-10T01:00:00Z");
const MINUTE = 60_000;

let root: string;
let path: string;
let nowMs: number;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-runtime-titles-"));
  path = join(root, "w-org.jsonl");
  nowMs = START;
  await writeFile(path, "");
});
afterEach(() => rm(root, { recursive: true, force: true }));

const line = (value: unknown): string => `${JSON.stringify(value)}\n`;
const user = (content: unknown, over: Record<string, unknown> = {}): string => line({ type: "user", timestamp: new Date(nowMs).toISOString(), message: { role: "user", content }, ...over });
const reply = (text: string, stop_reason: string | null = "end_turn"): string => line({ type: "assistant", timestamp: new Date(nowMs).toISOString(), message: { role: "assistant", stop_reason, content: [{ type: "text", text }] } });
const aiTitle = (title: string): string => line({ type: "ai-title", aiTitle: title, sessionId: "w-org" });
const customTitle = (title: string): string => line({ type: "custom-title", customTitle: title, sessionId: "w-org" });
/** 形に合った出力。`structured_output` は、Claude Code が JSON Schema に合うと確かめたときだけ付く */
const made = (title: string): CommandResult => ({ code: 0, stdout: JSON.stringify({ type: "result", is_error: false, result: JSON.stringify({ title }), structured_output: { title } }), stderr: "" });
/** 形に合わず、文だけが返った出力 */
const prose = (result: string): CommandResult => ({ code: 0, stdout: JSON.stringify({ type: "result", is_error: false, result }), stderr: "" });

type Called = { args: readonly string[]; input: string };
type World = { titles: TitleManager; calls: Called[]; problems: string[]; changes: () => number; title: () => string | null | undefined; poll: (over?: Partial<TitleLog>, enabled?: boolean) => Promise<void> };

/** `answers` は、モデルが順に返す値。関数なら投げる・終了コードを変えるのに使う */
function world(answers: (string | (() => CommandResult))[] = [], over: { records?: TitleRecord[]; containerId?: string } = {}): World {
  const containerId = over.containerId ?? "c0";
  const calls: Called[] = [];
  const problems: string[] = [];
  let changes = 0;
  const titles = createTitleManager({
    records: over.records ?? [],
    now: () => nowMs,
    scan: async (requests) => new Map(await Promise.all(requests.map(async (r) => [r.path, await scanTitle(r.path, r.scan, r.containerId, r.skip)] as const))),
    runnerOf: () => async (args, opts) => {
      calls.push({ args, input: opts?.input ?? "" });
      const answer = answers.shift();
      if (answer === undefined) throw new Error("呼びすぎ");
      return typeof answer === "string" ? made(answer) : answer();
    },
    onChange: () => void (changes += 1),
    onProblem: (reason) => void problems.push(reason),
  });
  const poll: World["poll"] = async (log = {}, enabled = true) => {
    nowMs += MINUTE;
    const { size } = await stat(path);
    titles.poll([{ containerId, sessionId: "w-org", configDir: undefined, path, size, working: false, usage: null, skip: [], ...log }], enabled);
    await titles.idle();
  };
  return { titles, calls, problems, changes: () => changes, title: () => titles.titleOf(containerId, "w-org"), poll };
}

/** 人の発言と、終わった返答を 1 往復足す */
async function turn(text: string, answer = "見本: 終わりました"): Promise<void> {
  nowMs += 1_000;
  await appendFile(path, user(text) + reply(answer));
}

describe("会話ログに書かれたタイトル", () => {
  it("続きの会話は、前の会話で人が付けた名前を引き継ぎ、自分に付けた名前があればそれを使う", async () => {
    const w = world();
    await appendFile(path, customTitle("見本: 請求の直し"));
    await w.poll({ sessionId: "w-before" });
    await writeFile(path, "");
    await w.poll({ path });
    expect([w.title(), w.titles.titleOf("c0", "w-org", ["w-before"])]).toEqual([null, "見本: 請求の直し"]);
    await appendFile(path, customTitle("見本: 別の名前"));
    await w.poll();
    expect(w.titles.titleOf("c0", "w-org", ["w-before"])).toBe("見本: 別の名前");
  });

  it("人が付けた名前・作ったタイトル・Claude Code の要約の順に使う", async () => {
    const w = world(["検索の速度の調査"]);
    expect(w.title()).toBeUndefined();
    await w.poll();
    expect(w.title()).toBeNull();
    await appendFile(path, aiTitle("ログイン画面の改善"));
    await w.poll();
    expect(w.title()).toBe("ログイン画面の改善");
    await turn("検索が遅い理由を調べてください");
    await w.poll();
    expect(w.title()).toBe("検索の速度の調査");
    await appendFile(path, customTitle("人が付けた名前"));
    await w.poll();
    expect(w.title()).toBe("人が付けた名前");
  });

  it("読み始める前に書かれたタイトルも使い、人が付けた名前のある会話ではモデルを呼ばない", async () => {
    await writeFile(path, aiTitle("古い要約") + user("見本: 最初の話題です") + customTitle("前の名前") + customTitle("今の名前") + reply("見本"));
    const w = world();
    await w.poll();
    expect(w.title()).toBe("今の名前");
    await turn("見本: 新しい話題を始めます");
    await w.poll();
    expect(w.calls).toEqual([]);
  });

  it("セッションのコンテナが渡す名前は人が付けた名前にせず、その後も人が付けた名前を残す", async () => {
    await writeFile(path, aiTitle("要約") + customTitle("session"));
    const container = world([], { containerId: "ses_0190a0b0-0000-7000-8000-000000000001" });
    await container.poll();
    expect(container.title()).toBe("要約");
    await appendFile(path, customTitle("人が付けた名前") + customTitle("session"));
    await container.poll();
    expect(container.title()).toBe("人が付けた名前");
    // ほかの場所の会話では、人が session と付けることもある
    const host = world();
    await host.poll();
    expect(host.title()).toBe("session");
  });

  it("改行は空白にし、長いタイトルは 200 字で切る", async () => {
    await writeFile(path, aiTitle(`1 行目\n2 行目${"あ".repeat(300)}`));
    const w = world();
    await w.poll();
    expect(w.title()).toMatch(/^1 行目 2 行目あ+$/);
    expect(w.title()).toHaveLength(200);
  });

  it("一時停止で送らない範囲の行は使わない", async () => {
    const shown = aiTitle("見せてよい要約");
    await writeFile(path, shown + aiTitle("止めた間の要約"));
    const skip: SkipRange[] = [{ start: Buffer.byteLength(shown), end: (await stat(path)).size }];
    const w = world();
    await w.poll({ skip });
    expect(w.title()).toBe("見せてよい要約");
  });

  it("書きかけの行は、書き終わってから使う。置き換わった会話ログは頭から読み直す", async () => {
    const whole = aiTitle("後の要約");
    await writeFile(path, aiTitle("前の要約") + whole.slice(0, 20));
    const w = world();
    await w.poll();
    await w.poll();
    expect(w.title()).toBe("前の要約");
    await appendFile(path, whole.slice(20));
    await w.poll();
    expect(w.title()).toBe("後の要約");
    await writeFile(path, line({ type: "mode" }));
    await w.poll();
    expect(w.title()).toBeNull();
  });
});

describe("今の状況のタイトル", () => {
  it("話題が変わると新しいタイトルになり、材料には直近の発言と返答だけを渡す", async () => {
    const w = world(["ログイン画面の改善", "検索の速度の調査"]);
    await w.poll();
    for (const n of [1, 2, 3, 4]) await turn(`見本: ログイン画面を直す ${n}`);
    await w.poll();
    expect(w.title()).toBe("ログイン画面の改善");
    expect(w.calls[0]!.input).not.toContain("直す 1");
    nowMs += TITLE_INTERVAL_MS;
    await turn("次は検索が遅い理由を調べてください", "見本: 索引がありません");
    await w.poll();
    expect(w.title()).toBe("検索の速度の調査");
    expect(w.calls[1]!.input).toContain("ログイン画面の改善");
    expect(w.calls[1]!.input).toContain("次は検索が遅い理由を調べてください");
    expect(w.calls[1]!.input).toContain("索引がありません");
    expect(w.changes()).toBeGreaterThanOrEqual(2);
  });

  it("短い発言だけが増えても呼ばず、前のタイトルを保つ", async () => {
    const w = world(["ログイン画面の改善"]);
    await turn("ログイン画面を直してください");
    await w.poll();
    nowMs += TITLE_INTERVAL_MS;
    for (const text of ["OK", "続けて", "はい、お願いします。"]) await turn(text);
    await w.poll();
    expect(w.title()).toBe("ログイン画面の改善");
    expect(w.calls).toHaveLength(1);
  });

  it("10 分に 1 回までにし、空けている間に増えた発言は、間隔が明けてから使う", async () => {
    const w = world(["1 つ目の題", "2 つ目の題"]);
    await turn("見本: 1 つ目の話題です");
    await w.poll();
    await turn("見本: 2 つ目の話題です");
    for (let i = 0; i < 8; i += 1) await w.poll();
    expect(w.calls).toHaveLength(1);
    await w.poll();
    await w.poll();
    expect(w.calls).toHaveLength(2);
    expect(w.title()).toBe("2 つ目の題");
  });

  it("nd ランタイムを起こす前から動きの無い会話と、発言の増えていない会話では呼ばない", async () => {
    await turn("見本: 前からある話題です");
    nowMs += MINUTE;
    const w = world(["新しい題"]);
    await w.poll();
    nowMs += TITLE_INTERVAL_MS;
    await w.poll();
    expect(w.calls).toEqual([]);
    await turn("見本: 起こした後の話題です");
    await w.poll();
    for (let i = 0; i < 30; i += 1) await w.poll();
    expect(w.calls).toHaveLength(1);
  });

  it("返答の途中と、使用率が上限に近いときは呼ばない", async () => {
    const w = world(["見本の題"]);
    nowMs += 1_000;
    await appendFile(path, user("見本: 調べてください") + reply("見本: 調べます", "tool_use"));
    await w.poll();
    expect(w.calls).toEqual([]);
    await appendFile(path, reply("見本: 分かりました"));
    await w.poll({ working: true });
    await w.poll({ usage: 90 });
    expect(w.calls).toEqual([]);
    await w.poll({ usage: 89 });
    expect(w.title()).toBe("見本の題");
  });

  it.each([
    ["呼べない", (): CommandResult => { throw Object.assign(new Error("見本: 秘密の話題"), { code: "ETIMEDOUT" }); }],
    ["ログインしていない", (): CommandResult => ({ code: 1, stdout: JSON.stringify({ is_error: true, result: "Not logged in" }), stderr: "" })],
    ["読めない出力", (): CommandResult => ({ code: 0, stdout: "見本", stderr: "" })],
  ])("%sときは、前のタイトルか要約のままにし、次の発言まで呼び直さない。知らせる理由に会話の中身を入れない", async (_, fail) => {
    const w = world([fail, "検索の速度の調査", fail]);
    await writeFile(path, aiTitle("要約"));
    await turn("見本: 1 つ目の話題です");
    await w.poll();
    expect(w.title()).toBe("要約");
    nowMs += TITLE_INTERVAL_MS;
    await w.poll();
    expect(w.calls).toHaveLength(1);
    await turn("見本: 2 つ目の話題です");
    await w.poll();
    nowMs += TITLE_INTERVAL_MS;
    await turn("見本: 3 つ目の話題です");
    await w.poll();
    expect(w.title()).toBe("検索の速度の調査");
    expect(w.problems).toEqual(["call_failed", "call_failed"]);
  });

  const PREAMBLE = "読書会の案内メールの作成へ話題が変わったので、前のタイトルは使えません。新しいタイトルを作ります。";
  it("モデルが前置きの文を書いても、決めた形の中のタイトルだけを使う", async () => {
    const title = "社内読書会案内メール";
    const w = world([() => ({ code: 0, stdout: JSON.stringify({ is_error: false, result: `${PREAMBLE}\n\n${title}`, structured_output: { title } }), stderr: "" })]);
    await turn("見本: 読書会の案内メールを作ってください");
    await w.poll();
    expect(w.title()).toBe(title);
  });

  it.each([
    ["前置きとタイトルの文だけの出力", prose(`${PREAMBLE}\n\n社内読書会案内メール`)],
    ["タイトルの欄に前置きが入った複数行", made("話題が変わりました\n社内読書会案内メール")],
    ["タイトルの欄に前置きが入った 1 行", made("新しいタイトルを作ります。 社内読書会案内メール")],
    ["長すぎるタイトル", made("あ".repeat(61))],
    ["空白だけのタイトル", made(" ")],
  ])("%sは使わず、前のタイトルを残し、次の発言ではまた作る", async (_, output) => {
    const w = world(["家計簿の集計", () => output, "社内読書会案内メール"]);
    await turn("見本: 家計簿を集計してください");
    await w.poll();
    nowMs += TITLE_INTERVAL_MS;
    await turn("見本: 読書会の案内メールを作ってください");
    await w.poll();
    expect(w.title()).toBe("家計簿の集計");
    expect(w.problems).toEqual(["call_failed"]);
    nowMs += TITLE_INTERVAL_MS;
    await turn("見本: 案内メールに日時を足してください");
    await w.poll();
    expect(w.title()).toBe("社内読書会案内メール");
  });

  it("止める設定では呼ばず、前に作ったタイトルも使わない", async () => {
    await writeFile(path, aiTitle("要約"));
    const w = world([], { records: [{ container_id: "c0", session_id: "w-org", title: "前に作った題", asked_at: START - MINUTE, called_at: START - MINUTE }] });
    await turn("見本: 新しい話題です");
    await w.poll();
    expect(w.title()).toBe("前に作った題");
    nowMs += TITLE_INTERVAL_MS;
    await w.poll({}, false);
    expect(w.title()).toBe("要約");
    expect(w.calls).toEqual([]);
  });

  it("起き直した後も、前に作ったタイトルと呼んだ時刻を引き継ぐ", async () => {
    const before = world(["前に作った題"]);
    await turn("見本: 前の話題です");
    await before.poll();
    const after = world([], { records: [...before.titles.records()] });
    await turn("見本: すぐ後の話題です");
    await after.poll();
    expect(after.title()).toBe("前に作った題");
    expect(after.calls).toEqual([]);
  });

  it("画面から送った文とコマンドに添えた文を人の発言に数え、機械の書いた行は数えない", async () => {
    const w = world(["見本の題"]);
    nowMs += 1_000;
    const machine = [
      user("見本: 要約の行", { isCompactSummary: true }),
      user("見本: 内部の行", { isMeta: true }),
      user("見本: 副の会話", { isSidechain: true }),
      user("<local-command-stdout>見本の出力</local-command-stdout>"),
      user([{ type: "tool_result", tool_use_id: "t1", content: "見本の結果" }]),
      user([{ type: "text", text: "[Request interrupted by user]" }]),
    ];
    await appendFile(path, machine.join("") + reply("見本"));
    await w.poll();
    expect(w.calls).toEqual([]);
    const notice = '<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "nd-runtime hook wait": （nd-factory の画面から送った）\n見本: 画面からの話題\n</system-reminder>';
    const midway = `${JSON.stringify({ type: "attachment", attachment: { type: "hook_additional_context", hookEvent: "PostToolBatch", content: ["（nd-factory の画面から送った）\n見本: 途中の話題"] } })}\n`;
    // nd-factory の仕組みが組んだ文は、開発者の発言にしない（#1085）
    const agent = '<task-notification>\n<summary>見本</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "nd-runtime hook wait": （nd-factory が送った依頼。人が書いた文ではない。出所: 「会話に対処を頼む」を ops が押した）\n見本: 決まった依頼\n</system-reminder>';
    const agentMidway = `${JSON.stringify({ type: "attachment", attachment: { type: "hook_additional_context", hookEvent: "PostToolBatch", content: ["（nd-factory が送った依頼。人が書いた文ではない。出所: 「会話に対処を頼む」）\n見本: 途中の決まった依頼"] } })}\n`;
    await appendFile(path, user(notice) + midway + user(agent) + agentMidway + user("<command-name>/fix</command-name>\n<command-args>見本: 直す所</command-args>") + reply("見本"));
    await w.poll();
    expect(w.calls[0]!.input).toContain("# 開発者の発言\n見本: 画面からの話題\n");
    expect(w.calls[0]!.input).toContain("# 開発者の発言\n見本: 途中の話題\n");
    expect(w.calls[0]!.input).toContain("# 開発者の発言\n見本: 直す所\n");
    expect(w.calls[0]!.input).not.toContain("見本: 決まった依頼");
    expect(w.calls[0]!.input).not.toContain("見本: 途中の決まった依頼");
    expect(w.calls[0]!.input).not.toContain("<");
  });

  it("会話として残らず、hook もツールも動かない起動のしかたで、その会話のアカウントで呼ぶ", async () => {
    const w = world(["見本の題"]);
    await turn("見本: 話題です。どうしますか");
    await w.poll({ configDir: "/home/acme/.claude/ndf/accounts/main" });
    const { args } = w.calls[0]!;
    expect(args.slice(0, 3)).toEqual(["CLAUDE_CONFIG_DIR=/home/acme/.claude/ndf/accounts/main", "ND_RUNTIME_NO_RELAY=1", "claude"]);
    expect(args).toEqual(expect.arrayContaining(["--print", "--safe-mode", "--no-session-persistence", "--strict-mcp-config"]));
    expect(args[args.indexOf("--tools") + 1]).toBe("");
    expect(args[args.indexOf("--model") + 1]).toBe("haiku");
    expect(JSON.parse(args[args.indexOf("--json-schema") + 1]!)).toMatchObject({ $schema: "http://json-schema.org/draft-07/schema#", type: "object", required: ["title"], additionalProperties: false });
    // 会話の中身は、ほかのプロセスから見える引数に入れない
    expect(args.join("\n")).not.toContain("見本: 話題です");
  });
});

describe("isShortReply", () => {
  it.each(["OK", "ok!", "続けて", "はい、お願いします。", "了解です", "go ahead", "1", "👍"])("%s は短い返事", (text) => expect(isShortReply(text)).toBe(true));
  it.each(["ログインを直して", "検索が遅い", "fix the login page"])("%s は短い返事でない", (text) => expect(isShortReply(text)).toBe(false));
});
