import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WAKE_LINE } from "@nd-factory/contracts/hook-notice";
import { describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { awaitsChoice, choiceKind, closableNotice, commandTerminal, interruptResponse, settleTerminal, terminalAwaitsChoice, terminalDraft, typeCommand, wakeConversation } from "../src/terminal.ts";

const DIALOG = [" Try the new fullscreen renderer?", "", "   Flicker-free output", "", " ❯ 1. Yes", "   2. Not now", ""].join("\n");
// Claude Code 2.1.349 の、フォルダの信頼の画面
const TRUST = ["──────────", " Accessing workspace:", "", " ❯ No, exit", "   Yes, I trust this folder", "", " enter to confirm · esc to cancel"].join("\n");
const PROMPT = ["───────", "❯ ", "───────", "  auto mode on"].join("\n");
// 2026-12-17 に新しいセッションの始めに出たお知らせ（#973）
const AUTOCOMPACT = ["Autocompact now defaults to 400k tokens", "❯ Apply (all models)", "  Apply (Opus 5.5 only)", "  Keep 1M", "enter to confirm · esc to close"].join("\n");
// Claude Code のツールの許可の確認
const PERMISSION = ["│ Bash command", "│   rm -rf build", "│ Do you want to proceed?", "│ ❯ 1. Yes", "│   2. No, and tell Claude what to do differently (esc)", "", " Esc to cancel"].join("\n");

describe("端末が選択画面の答えを待っているか", () => {
  it("番号の付いた選択肢を指していれば、枠の中でも、どの番号でも、待っている", () => {
    expect(awaitsChoice(DIALOG)).toBe(true);
    expect(awaitsChoice("│ Do you want to proceed?\n│   1. Yes\n│ ❯ 2. No")).toBe(true);
  });

  it("番号の無い選択肢でも、決めるキーの案内が続けば、待っている。入力欄の罫線をはさめば、待っていない（#903）", () => {
    expect(awaitsChoice(TRUST)).toBe(true);
    expect(awaitsChoice(`❯ 前の発言\n\n${TRUST}`)).toBe(true);
    expect(awaitsChoice(`❯ 前の発言\n● enter to confirm と出ます\n${PROMPT}`)).toBe(false);
    expect(awaitsChoice(`${PROMPT}\n  enter to view tasks`)).toBe(false);
    expect(awaitsChoice("❯ 前の発言\n\n● 進めます")).toBe(false);
  });

  it("入力欄が出ていれば、その上に番号の並ぶ発言があっても、待っていない", () => {
    expect(awaitsChoice(PROMPT)).toBe(false);
    expect(awaitsChoice(`❯ 1. テストを足す\n  2. 直す\n\n● 進めます\n${PROMPT}`)).toBe(false);
    expect(awaitsChoice("● 手順:\n  1. 直す\n  2. 試す")).toBe(false);
    expect(awaitsChoice("")).toBe(false);
  });

  it("端末を読めなければ、待っているとしない", async () => {
    expect(await terminalAwaitsChoice(async () => ({ code: 0, stdout: DIALOG, stderr: "" }), "organizer")).toBe(true);
    expect(await terminalAwaitsChoice(async () => ({ code: 1, stdout: DIALOG, stderr: "" }), "organizer")).toBe(false);
    expect(await terminalAwaitsChoice(async () => Promise.reject(new Error("ETIMEDOUT")), "organizer")).toBe(false);
  });
});

describe("選択画面の種類（#2504）", () => {
  // 別の PC で再開した会話で出る、アカウントの確認。見出しのほかの文と選択肢は作り物
  const ACCOUNT = ["──────────", " This session belongs to another account", " ops@example.com", "", " ❯ Continue", "   Change login", "", " enter to confirm · esc to cancel"].join("\n");

  it.each([
    ["account", ACCOUNT],
    ["trust", TRUST],
    ["trust", "Do you trust the files in this folder?\n❯ 1. Yes, proceed\n  2. No, exit"],
    ["permission", PERMISSION],
    ["permission", "Do you want to make this edit to app.ts?\n❯ 1. Yes\n  2. No"],
    ["other", DIALOG],
    [null, PROMPT],
  ])("%s と見分ける", (kind, screen) => {
    expect(choiceKind(screen)).toBe(kind);
  });

  it("コマンドや前の会話にほかの種類の語があっても、選択肢に近い問いで決める", () => {
    const command = ["──────────", " Bash command", "   This session belongs to another account", "   Yes, I trust this folder", " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again for: echo this session belongs to another account", "   3. No"].join("\n");
    expect(choiceKind(command)).toBe("permission");
    expect(choiceKind(`Do you want to proceed?\n──────────\n${DIALOG}`)).toBe("other");
  });
});

describe("閉じてよいお知らせを Esc で閉じる（#973）", () => {
  it("決めるキーの案内が esc to close の選択画面は、文言を知らない版のお知らせでも閉じてよい", () => {
    expect(closableNotice(AUTOCOMPACT)).toBe(true);
    expect(closableNotice(`❯ 前の発言\n\n● 進めます\n───────\n${AUTOCOMPACT.replace("Autocompact now defaults to 400k tokens", "Try the new memory view")}`)).toBe(true);
  });

  it("ツールの許可・フォルダの信頼の確認と、閉じ方の分からない画面は閉じない", () => {
    expect(closableNotice(PERMISSION)).toBe(false);
    expect(closableNotice(TRUST)).toBe(false);
    expect(closableNotice(TRUST.replace("esc to cancel", "esc to close"))).toBe(false);
    expect(closableNotice(["Allow Claude to use the browser?", "❯ 1. Yes", "  2. No", "enter to confirm · esc to close"].join("\n"))).toBe(false);
    expect(closableNotice(DIALOG)).toBe(false);
    expect(closableNotice(`${PROMPT}\n  esc to close`)).toBe(false);
  });

  /** 端末の画面を持ち、Esc を送ると `closed` の画面に変わる tmux。targets は、読むか送った tmux のセッションの名前 */
  const terminalOf = (screen: string, closed: string | null, sendCode = 0) => {
    const keys: string[] = [];
    const targets: string[] = [];
    const tmux: CommandRunner = async (args) => {
      targets.push(args[args.indexOf("-t") + 1]!);
      if (args.includes("send-keys")) {
        keys.push(args.at(-1)!);
        if (sendCode === 0 && closed !== null) screen = closed;
        return { code: sendCode, stdout: "", stderr: "" };
      }
      return { code: 0, stdout: screen, stderr: "" };
    };
    return { tmux, keys, targets };
  };
  const noWait = async (): Promise<void> => {};

  it("お知らせは Esc を 1 回送って閉じ、入力欄に変われば、答えを待っていないとする", async () => {
    const { tmux, keys } = terminalOf(AUTOCOMPACT, PROMPT);
    expect(await settleTerminal(tmux, "organizer", noWait)).toBeNull();
    expect(keys).toEqual(["Escape"]);
  });

  it("閉じても閉じきれなかったときと、Esc を送れなかったときは、答えを待っているとして人へ回す", async () => {
    expect(await settleTerminal(terminalOf(AUTOCOMPACT, null).tmux, "organizer", noWait)).toBe("other");
    expect(await settleTerminal(terminalOf(AUTOCOMPACT, PROMPT, 1).tmux, "organizer", noWait)).toBe("other");
  });

  it("許可と信頼の確認には何も送らず、答えを待っているとする", async () => {
    for (const [screen, kind] of [[PERMISSION, "permission"], [TRUST, "trust"], [DIALOG, "other"]] as const) {
      const { tmux, keys } = terminalOf(screen, PROMPT);
      expect(await settleTerminal(tmux, "organizer", noWait)).toBe(kind);
      expect(keys).toEqual([]);
    }
  });

  // 2026-12-19 にバトラーの端末で止まっていた案内（Claude Code 2.1.353）
  const CLOUD_MEMORY = ["Turn on cloud memory for local sessions?", "❯ Turn on", "  Not now", "enter to select · esc to close"].join("\n");

  it("バトラーの端末も、オーガナイザーと同じ決まりで、esc to close の案内は Esc を 1 回送って閉じる（#1473）", async () => {
    expect(closableNotice(CLOUD_MEMORY)).toBe(true);
    const { tmux, keys, targets } = terminalOf(CLOUD_MEMORY, PROMPT);
    expect(await settleTerminal(tmux, "butler", noWait)).toBeNull();
    expect(keys).toEqual(["Escape"]);
    expect(new Set(targets)).toEqual(new Set(["butler"]));
  });

  it("バトラーの端末の許可と信頼の確認には何も送らず、答えを待っているとする（#1473）", async () => {
    for (const [screen, kind] of [[PERMISSION, "permission"], [TRUST, "trust"]] as const) {
      const { tmux, keys, targets } = terminalOf(screen, PROMPT);
      expect(await settleTerminal(tmux, "butler", noWait)).toBe(kind);
      expect(await terminalAwaitsChoice(tmux, "butler")).toBe(true);
      expect(keys).toEqual([]);
      expect(new Set(targets)).toEqual(new Set(["butler"]));
    }
  });
});

describe("応答を Esc で止める（#765）", () => {
  const notice = { containerId: "ses_01890a5d-ac96-774b-bcce-0000000000a1", sessionId: "w-org", process: { pid: 4242, started: "900" } };
  const ending = (code: number) => async () => ({ code, stdout: "", stderr: "" });

  it("会話の作業の印とプロセスを渡し、止めた・もう終わっていた・届かなかったを分ける", async () => {
    let given: readonly string[] = [];
    const result = await interruptResponse(async (args) => {
      given = args;
      return { code: 0, stdout: "", stderr: "" };
    }, notice);
    expect(result).toBe("delivered");
    expect(given.slice(-2)).toEqual([`/nd-relay/${notice.containerId}/sessions/w-org.working`, "4242"]);
    expect(await interruptResponse(ending(3), notice)).toBe("failed");
    expect(await interruptResponse(ending(1), notice)).toBeNull();
    expect(await interruptResponse(async () => Promise.reject(new Error("ETIMEDOUT")), notice)).toBeNull();
  });

  it("プロセスの分からない会話には、何も打たない", async () => {
    const { process: _unknown, ...rest } = notice;
    expect(await interruptResponse(async () => Promise.reject(new Error("打った")), rest)).toBeNull();
  });
});

describe("許す命令を端末へ打ち込む（#1492）", () => {
  // Claude Code 2.1.353 の空の入力欄（`❯` の後は NBSP）と、書きかけのある入力欄
  const RULE_LINE = "─".repeat(40);
  const EMPTY = [" Claude Code v2.1.353", RULE_LINE, "❯\u00a0", RULE_LINE, "  Opus 5.5 · effort medium", "  ⏵⏵ auto mode on (shift+tab to cycle)"].join("\n");
  const DRAFT = [RULE_LINE, "❯ hello draft", RULE_LINE, "  auto mode on"].join("\n");
  const MULTILINE = [RULE_LINE, "❯\u00a0", "  2 行目の書きかけ", RULE_LINE].join("\n");
  const notice = { containerId: "ses_01890a5d-ac96-774b-bcce-0000000000a1", sessionId: "w-org", process: { pid: 4242, started: "900" } };
  const screenOf = (screen: string): CommandRunner => async () => ({ code: 0, stdout: screen, stderr: "" });

  it("入力欄の書きかけを見分け、欄の見つからない表示は分からないとする", () => {
    expect(terminalDraft(EMPTY)).toBe(false);
    expect(terminalDraft(PROMPT)).toBe(false);
    expect(terminalDraft(DRAFT)).toBe(true);
    expect(terminalDraft(MULTILINE)).toBe(true);
    expect(terminalDraft(DIALOG)).toBeNull();
  });

  it("空の入力欄なら打てる。書きかけは draft、選択肢を出している表示と読めない表示は待つ", async () => {
    expect(await commandTerminal(screenOf(EMPTY))).toBe("ready");
    expect(await commandTerminal(screenOf(DRAFT))).toBe("draft");
    expect(await commandTerminal(screenOf(TRUST))).toBe("wait");
    expect(await commandTerminal(async () => ({ code: 1, stdout: "", stderr: "" }))).toBe("wait");
  });

  // Claude Code 2.1.358 の問い（AskUserQuestion）の表示。other は「ほかの回答」の欄の行
  const question = (other: string, box: readonly string[] = [], head = "Ask · 方針", keys = "↑/↓ to navigate · enter to submit · esc to cancel") =>
    ["❯ 前の発言", RULE_LINE, `  ${head}`, "  どちらにしますか", "    1. 進める", "       すぐ始める", "  ❯ 2. 待つ", "       明日にする", `    ${other}`, `  ${keys}`, ...box].join("\n");
  it.each([
    ["ほかの回答の欄に書いた文", question("3. 途中の回答"), "draft"],
    ["複数選べる問いの、ほかの回答の欄に書いた文", question("3. [✔] 途中の回答"), "draft"],
    ["書いている間に問いが出て、下に残った入力欄の文", question("3. Type something else", [RULE_LINE, "❯ 途中の文", RULE_LINE]), "draft"],
    ["番号で始まる、下に残った入力欄の文", question("3. Type something else", [RULE_LINE, "❯ 1. 途中の文", RULE_LINE]), "draft"],
    ["何も書いていない問い", question("3. Type something else"), "wait"],
    ["何も書いていない、複数選べる問い", question("3. [ ] Type something else"), "wait"],
    ["形を確かめていない、メモの欄のある問い", question("3. 三つ目", [], "Ask · 方針", "↑/↓ to navigate · n to add notes · esc to cancel"), "wait"],
    ["送る前の確かめ", [RULE_LINE, "  Ask  方針 ✔   次 ✔   Submit", "  方針:  進める", "  ❯ 1. Submit answers", "    2. Cancel", "  ↑/↓ to navigate · enter to select · esc to cancel"].join("\n"), "wait"],
    ["問いでない選択の表示", [RULE_LINE, " Bash command", " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again", "   3. No"].join("\n"), "wait"],
  ])("問いの表示の書きかけを見分ける: %s", async (_, screen, expected) => {
    expect(await commandTerminal(screenOf(screen))).toBe(expected);
  });

  // Claude Code 2.1.337 の、選択肢に見本が付く問いの表示（作り物の API につないで取った）。note はメモの欄、keys は下の案内
  const NOTE_KEYS = ["Enter to select · ↑/↓ to navigate · n to add notes · Esc to cancel"];
  const previewed = (note: readonly string[], keys: readonly string[] = NOTE_KEYS, indent = " ".repeat(34)) =>
    [
      "❯ hello",
      "",
      RULE_LINE,
      " ☐ Plan",
      "",
      "Which one do you want?",
      "",
      `❯ 1. Go now${indent.slice(11)}┌──────────────────┐`,
      `  2. Wait${indent.slice(9)}│ sample Go now    │`,
      `${indent}│ line two         │`,
      `${indent}└──────────────────┘`,
      "",
      ...note.map((line) => `${indent}${line}`),
      "",
      RULE_LINE,
      "  Chat about this",
      "",
      ...keys,
      "",
    ].join("\n");
  it.each([
    ["書いたメモ", previewed(["Notes: 途中のメモ"]), "draft"],
    ["折り返した長いメモ", previewed(["Notes: a long memo that goes on and", "       on well past the width of", "       this narrow terminal, 1."]), "draft"],
    ["複数の問いの、折り返した案内の上のメモ", previewed(["Notes: x"], ["Enter to select · ↑/↓ to navigate · n to add", "notes · Tab to switch questions · Esc to cancel"]), "draft"],
    ["欄を選ぶ前", previewed(["Notes: press n to add notes"]), "wait"],
    ["欄を選ぶ前で、案内が折り返した", previewed(["Notes: press n to add", "       notes"]), "wait"],
    ["欄を選んで、何も書いていない", previewed(["Notes: Add notes on this design…"]), "wait"],
    ["欄を選んで何も書かず、案内が切れた", previewed(["Notes: Add notes on th…"]), "wait"],
    ["欄の見つからない表示", previewed(["Memo: 途中のメモ"]), "wait"],
    ["下の案内が違う表示", previewed(["Notes: 途中のメモ"], ["Enter to select · Esc to cancel"]), "wait"],
  ])("メモの欄のある問いの書きかけを見分ける（#3669）: %s", async (_, screen, expected) => {
    expect(await commandTerminal(screenOf(screen))).toBe(expected);
  });

  it("会話に載った問いの写しの下に空の入力欄があれば、書きかけとしない（#3669）", async () => {
    expect(await commandTerminal(screenOf(`${previewed(["Notes: 途中のメモ"])}\n${EMPTY}`))).toBe("ready");
  });

  it("作業の印とプロセスと命令の 1 行を渡し、打った・作業の途中・端末が無い・結果が分からないを分ける", async () => {
    let given: readonly string[] = [];
    const result = await typeCommand(async (args) => {
      given = args;
      return { code: 0, stdout: "", stderr: "" };
    }, notice, "/compact 決めたことを残す");
    expect(result).toBe("typed");
    expect(given.slice(-3)).toEqual([`/nd-relay/${notice.containerId}/sessions/w-org.working`, "4242", "/compact 決めたことを残す"]);
    expect(given[1]).toContain("send-keys -t session -l --");
    const ending = (code: number) => async () => ({ code, stdout: "", stderr: "" });
    expect(await typeCommand(ending(3), notice, "/clear")).toBe("busy");
    expect(await typeCommand(ending(1), notice, "/clear")).toBe("missing");
    expect(await typeCommand(ending(4), notice, "/clear")).toBe("half");
    expect(await typeCommand(async () => Promise.reject(new Error("ETIMEDOUT")), notice, "/clear")).toBe("half");
  });

  it("プロセスの分からない会話には、何も打たない", async () => {
    const { process: _unknown, ...rest } = notice;
    expect(await typeCommand(async () => Promise.reject(new Error("打った")), rest, "/clear")).toBe("missing");
  });
});

// NOTE: 現状固定（#1822 のリファクタリングの前に、端末へ打つシェルの手順の振る舞いを固定する）。
// 偽の tmux を PATH に置き、本物の sh で手順を動かす。会話のプロセスはこのテストのプロセス、端末のプロセスはその親にする
describe.skipIf(process.platform !== "linux")("端末へ打つシェルの手順（現状固定）", () => {
  /** 偽の tmux。端末のプロセスは pane、Escape を受けたら印のファイルを消す。sleep も偽物で待たず、startsAfter 回目に印を置く（応答の始まりの代わり） */
  async function runScript(call: (sh: CommandRunner, marker: string, pid: number) => Promise<unknown>, opts: { pane: number; marker: boolean; startsAfter?: number }): Promise<{ result: unknown; keys: string[] }> {
    const dir = await mkdtemp(join(tmpdir(), "nd-terminal-"));
    try {
      const log = join(dir, "keys.log");
      const marker = join(dir, "working");
      if (opts.marker) await writeFile(marker, "1");
      await writeFile(
        join(dir, "tmux"),
        `#!/bin/sh\nshift 2\ncase "$1" in display-message) echo ${opts.pane} ;; send-keys) echo "$*" >> "${log}"; case "$*" in *Escape*) rm -f "${marker}" ;; esac ;; esac\n`,
      );
      await chmod(join(dir, "tmux"), 0o755);
      await writeFile(join(dir, "sleep"), `#!/bin/sh\necho . >> "${dir}/sleeps"\n[ "$(wc -l < "${dir}/sleeps")" -ne ${opts.startsAfter ?? 0} ] || echo 2 > "${marker}"\n`);
      await chmod(join(dir, "sleep"), 0o755);
      const sh: CommandRunner = (args) =>
        new Promise((resolve) => {
          const replaced = args.map((a) => (a.endsWith(".working") ? marker : a));
          execFile("sh", replaced, { env: { ...process.env, PATH: `${dir}:${process.env["PATH"] ?? ""}` } }, (error, stdout, stderr) =>
            resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr }),
          );
        });
      const result = await call(sh, marker, process.pid);
      const keys = (await readFile(log, "utf8").catch(() => "")).split("\n").filter((line) => line !== "");
      return { result, keys };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const notice = { containerId: "ses_01890a5d-ac96-774b-bcce-0000000000a1", sessionId: "w-org", process: { pid: process.pid, started: "900" } };

  it("応答を止める手順は、会話のプロセスが端末の下にあれば、さかのぼりを抜けてから Esc を送り、印が消えれば止めたとする", async () => {
    const ran = await runScript((sh) => interruptResponse(sh, notice), { pane: process.ppid, marker: true });
    expect(ran).toEqual({ result: "delivered", keys: ["send-keys -t session -X cancel", "send-keys -t session Escape"] });
  });

  it("応答を止める手順は、会話のプロセスが端末の下に無ければ何も送らず、印が無ければもう終わっていたとする", async () => {
    expect(await runScript((sh) => interruptResponse(sh, notice), { pane: 999_999_999, marker: true })).toEqual({ result: null, keys: [] });
    expect(await runScript((sh) => interruptResponse(sh, notice), { pane: process.ppid, marker: false })).toEqual({ result: "failed", keys: [] });
  });

  it("渡ったばかりの文の応答は、始まる印を待ってから止める。上限を過ぎても始まらなければ、何も打たずに、止めるものが無かったとする（#2375）", async () => {
    const stopStarting = (sh: CommandRunner) => interruptResponse(sh, notice, true);
    expect(await runScript(stopStarting, { pane: process.ppid, marker: false, startsAfter: 3 })).toEqual({ result: "delivered", keys: ["send-keys -t session -X cancel", "send-keys -t session Escape"] });
    expect(await runScript(stopStarting, { pane: process.ppid, marker: false })).toEqual({ result: "failed", keys: [] });
  });

  it("命令を打つ手順は、会話のプロセスが端末の下にあり印が無ければ、さかのぼりを抜けて文字のまま打ってから Enter を打つ", async () => {
    const ran = await runScript((sh) => typeCommand(sh, notice, "/compact 残す"), { pane: process.ppid, marker: false });
    expect(ran).toEqual({ result: "typed", keys: ["send-keys -t session -X cancel", "send-keys -t session -l -- /compact 残す", "send-keys -t session Enter"] });
  });

  it("命令を打つ手順は、作業の途中なら打たず、会話のプロセスが端末の下に無ければ何も送らない", async () => {
    expect(await runScript((sh) => typeCommand(sh, notice, "/clear"), { pane: process.ppid, marker: true })).toEqual({ result: "busy", keys: [] });
    expect(await runScript((sh) => typeCommand(sh, notice, "/clear"), { pane: 999_999_999, marker: false })).toEqual({ result: "missing", keys: [] });
  });
});

// 偽の tmux は入力欄の文をファイルに持ち、2026-12-30 に Claude Code 2.1.358 で見た形（折り返した行は 2 字下げ、欄の頭は `❯` と NBSP）で出す
describe.skipIf(process.platform !== "linux")("会話を起こす手順（#3633）", () => {
  type Terminal = {
    /** 始めの入力欄の文 */
    box?: string;
    /** 入力欄の代わりに出す表示 */
    screen?: string;
    /** 起こす行を打った瞬間に、人が打った文字（前と後ろ） */
    before?: string;
    after?: string;
    /** 起こす行を打った瞬間に、会話が自分で動き出すか */
    starts?: boolean;
    /** 始めからある印 */
    marks?: readonly ("idle" | "busy" | "working")[];
    /** 端末のプロセス。無ければ会話のプロセスの親 */
    pane?: number;
    /** 役の端末が無いか */
    ended?: boolean;
    role?: "organizer" | "butler";
    action?: "wake" | "look" | "clear";
    pid?: number | null;
  };
  const conversation = { containerId: "ses_01890a5d-ac96-774b-bcce-0000000000a1", sessionId: "w-org" };

  async function wake({ box = "", marks = [], pane = process.ppid, role = "organizer", action = "wake", pid = process.pid, ...given }: Terminal = {}) {
    const dir = await mkdtemp(join(tmpdir(), "nd-wake-"));
    try {
      const at = (name: string): string => join(dir, name);
      await writeFile(at("box"), box);
      for (const mark of marks) await writeFile(at(`w-org.${mark}`), "1");
      await writeFile(
        at("tmux"),
        `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
const given = ${JSON.stringify(given)};
const args = process.argv.slice(4);
const box = readFileSync("${at("box")}", "utf8");
const set = (text) => writeFileSync("${at("box")}", text);
if (args[0] === "has-session") process.exit(given.ended ? 1 : 0);
if (args[0] === "display-message") console.log(${pane});
if (args[0] === "capture-pane") {
  const rule = "─".repeat(40);
  const lines = box.match(/.{1,38}/gu) ?? [""];
  console.log(given.screen ?? ["● 前の応答", rule, ...lines.map((line, i) => (i === 0 ? "❯\u00a0" : "  ") + line), rule, "  auto mode on"].join("\\n"));
}
if (args[0] === "send-keys") {
  appendFileSync("${at("keys")}", args.slice(1).join(" ") + "\\n");
  if (args.includes("-l")) {
    set(box + (given.before ?? "") + args.at(-1) + (given.after ?? ""));
    if (given.starts) writeFileSync("${at("w-org.busy")}", "1");
  }
  if (args.includes("BSpace")) set([...box].slice(0, -Number(args[args.indexOf("-N") + 1])).join(""));
  if (args.includes("Enter")) set("");
}
`,
      );
      await writeFile(at("sleep"), "#!/bin/sh\n");
      for (const name of ["tmux", "sleep"]) await chmod(at(name), 0o755);
      let passed: readonly string[] = [];
      const sh: CommandRunner = (args) =>
        new Promise((resolve) => {
          passed = args;
          const here = args.map((arg) => (arg.startsWith("/nd-relay/") ? at(arg.split("/").at(-1) ?? "") : arg));
          execFile("sh", here, { env: { ...process.env, PATH: `${dir}:${process.env["PATH"] ?? ""}` } }, (error, stdout, stderr) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr }));
        });
      const result = await wakeConversation(sh, { ...conversation, ...(pid === null ? {} : { process: { pid, started: "900" } }) }, role, action);
      const keys = existsSync(at("keys")) ? (await readFile(at("keys"), "utf8")).trimEnd().split("\n") : [];
      return { result, keys, box: await readFile(at("box"), "utf8"), passed };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  const CANCEL = "-t session -X cancel";
  const TYPED = `-t session -l -- ${WAKE_LINE}`;
  const ENTER = "-t session Enter";
  const ERASE = `-t session -N ${[...WAKE_LINE].length} BSpace`;

  it("入力欄が空なら、決まった起こす行だけを打ち、折り返した表示でも同じ文と読んでから Enter を打つ", async () => {
    const { result, keys, box, passed } = await wake();
    expect([result, keys, box]).toEqual(["woken", [CANCEL, TYPED, ENTER], ""]);
    expect(passed.slice(3, 6)).toEqual([`/nd-relay/${conversation.containerId}/sessions/w-org.working`, String(process.pid), `/nd-relay/${conversation.containerId}/messages/w-org`]);
  });

  it("バトラーの会話は、バトラーの端末へ打つ", async () => {
    expect((await wake({ role: "butler" })).keys).toEqual([CANCEL, TYPED, ENTER].map((keys) => keys.replace("session", "butler")));
  });

  it.each([
    ["人の書きかけがある", { box: "人の書きかけ" }, "draft"],
    ["起こす行の後ろに人の文が続く", { box: `${WAKE_LINE}続けて` }, "draft"],
    ["番号の付いた選択の表示", { screen: DIALOG }, "choice"],
    ["番号の無い選択の表示", { screen: TRUST }, "choice"],
    ["入力欄が見つからない", { screen: "● 起動しています" }, "unreadable"],
    ["応答の途中", { marks: ["working"] }, "working"],
    ["文を待つ hook が居る", { marks: ["idle"] }, "awake"],
    ["作業を始めている", { marks: ["busy"] }, "awake"],
    ["会話のプロセスが端末の下に無い", { pane: 999_999_999 }, "elsewhere"],
    ["会話のプロセスが無い", { pid: 999_999_999 }, "gone"],
    ["会話のプロセスが分からない", { pid: null }, "gone"],
    ["役の端末が無い", { ended: true, pid: null }, "ended"],
    ["様子だけを見る", { action: "look" }, "waiting"],
  ] as const satisfies readonly (readonly [string, Terminal, string])[])("%s ときは、キーを 1 つも打たない", async (_, terminal, expected) => {
    const { result, keys } = await wake(terminal);
    expect([result, keys]).toEqual([expected, []]);
  });

  it("Enter の前で切れて起こす行だけが残っていれば、書きかけとみなさず Enter だけを打つ", async () => {
    expect(await wake({ box: WAKE_LINE })).toMatchObject({ result: "woken", keys: [ENTER], box: "" });
  });

  it("打つ瞬間に人の文字が前に混ざったら、Enter を打たず、起こす行だけを消して人の文字を残す", async () => {
    expect(await wake({ before: "人の文" })).toMatchObject({ result: "draft", keys: [CANCEL, TYPED, ERASE], box: "人の文" });
  });

  it("打つ瞬間に人の文字が後ろに続いたら、Enter も消すキーも打たない", async () => {
    expect(await wake({ after: "人の文" })).toMatchObject({ result: "draft", keys: [CANCEL, TYPED], box: `${WAKE_LINE}人の文` });
  });

  it("打った直後に会話が自分で動き出したら、Enter を打たずに起こす行を消す", async () => {
    expect(await wake({ starts: true })).toMatchObject({ result: "awake", keys: [CANCEL, TYPED, ERASE], box: "" });
  });

  it("諦めるときは、残った起こす行だけを消し、人の書きかけには触らない", async () => {
    expect(await wake({ box: WAKE_LINE, action: "clear" })).toMatchObject({ result: "waiting", keys: [ERASE], box: "" });
    expect(await wake({ box: "人の書きかけ", action: "clear" })).toMatchObject({ result: "waiting", keys: [] });
  });

  it("手順を行えなかったか、知らない終了コードなら、見分けられないとする", async () => {
    const notice = { ...conversation, process: { pid: 1, started: "1" } };
    expect(await wakeConversation(async () => Promise.reject(new Error("ETIMEDOUT")), notice, "organizer", "wake")).toBe("unreadable");
    expect(await wakeConversation(async () => ({ code: 1, stdout: "", stderr: "container is not running" }), notice, "organizer", "wake")).toBe("unreadable");
  });
});
