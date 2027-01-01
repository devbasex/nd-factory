import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callerRole } from "../src/caller-role.ts";
import { type CommandRunner, createCommandRunner } from "../src/command.ts";
import { addFakeProcess, type FakeProcess } from "./fixtures/fake-proc.ts";

// 依頼のファイルを開いているプロセスから、依頼を出した会話の役を決める。手順は本物の sh で動かし、`/proc` だけを作り物に読み替える

let root: string;
let proc: string;
let request: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "caller-role-"));
  proc = join(root, "proc");
  request = join(root, "a.request");
  await mkdir(proc);
  await writeFile(request, "{}");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const shell = createCommandRunner("sh");
const sh: CommandRunner = async (args, opts) => await shell(args.map((arg) => (arg === "/proc" ? proc : arg)), opts);

const ORGANIZER = { pid: 100, started: "1000" };
const BUTLER = { pid: 200, started: "2000" };
const CONVERSATIONS = [
  { role: "organizer", process: ORGANIZER },
  { role: "butler", process: BUTLER },
  { role: "conductor", process: { pid: 300, started: "3000" } },
  // 前の版の hook が書いた、プロセスの分からない会話
  { role: "organizer" },
] as const;

const claude = (pid: number, parent = 1): FakeProcess => ({ pid, parent, args: ["/usr/local/bin/claude", "--append-system-prompt", "/x/bin/start.py run 1 の話"] });
const bash = (pid: number, parent: number): FakeProcess => ({ pid, parent, args: ["/bin/bash", "-c", "nd-settings show"] });
const settings = (pid: number, parent: number): FakeProcess => ({ pid, parent, args: ["/usr/local/bin/node", "/opt/nd-runtime.mjs", "nd-settings", "show"] });
const python = (pid: number, parent: number, ...args: string[]): FakeProcess => ({ pid, parent, args: ["/venv/bin/python", "-P", ...args] });

/** chain の先頭が依頼のファイルを開いているときの役 */
async function roleOf(...chain: FakeProcess[]) {
  for (const [i, one] of chain.entries()) await addFakeProcess(proc, one, i === 0 ? { files: ["/dev/null", request, request] } : {});
  return await callerRole(sh, request, CONVERSATIONS);
}

describe("依頼を出した会話の役", () => {
  it.each([
    ["オーガナイザー", 100, "organizer"],
    ["バトラー", 200, "butler"],
    ["コンダクター", 300, "other"],
  ])("%s の会話のシェルから出した依頼は、その会話の役で決める", async (_name, pid, role) => {
    expect(await roleOf(settings(900, 800), bash(800, pid), claude(pid))).toBe(role);
  });

  it.each<[string, FakeProcess[]]>([
    ["オーガナイザーが起動した ndf run のワーカー", [settings(900, 800), bash(800, 700), claude(700, 600), python(600, 500, "/ndf/bin/start.py", "run", "12"), bash(500, 100), claude(100)]],
    ["オーガナイザーが起動した ndf run の中のコマンド", [settings(900, 600), python(600, 500, "/ndf/bin/start.py", "run", "12"), bash(500, 100), claude(100)]],
    ["run_module で起動した ndf run の中のコマンド", [settings(900, 600), python(600, 100, "-c", "run_module('ndf')", "/ndf/src", "run", "12"), claude(100)]],
    ["オーガナイザーの下の ndf supervisor の中のコマンド", [settings(900, 600), python(600, 100, "/ndf/bin/start.py", "supervisor", "--detached"), claude(100)]],
    ["レフェリー", [settings(900, 700), claude(700, 600), python(600, 1, "/ndf/bin/start.py", "relay", "run", "--name", "secretary-judge-acme")]],
    ["オーガナイザーのシェルから始めた、一覧に無い Claude Code", [settings(900, 700), claude(700, 100), claude(100)]],
    ["Node.js で動く Claude Code", [settings(900, 700), { pid: 700, parent: 100, args: ["node", "/lib/@anthropic-ai/claude-code/cli.js"] }, claude(100)]],
    ["オーガナイザーの下のほかの AI の CLI", [settings(900, 700), { pid: 700, parent: 100, args: ["node", "/usr/local/bin/codex"] }, claude(100)]],
    ["番号は同じで、始まった時刻の違う Claude Code", [settings(900, 100), { ...claude(100), started: "9" }]],
    ["切り離されて、Claude Code に届かないもの", [settings(900, 800), bash(800, 1), claude(100)]],
    ["親が読めないもの", [settings(900, 800)]],
  ])("%s は other になる", async (_name, chain) => {
    expect(await roleOf(...chain)).toBe("other");
  });

  it("名前に括弧や空白を含むプロセスでも、親を取り違えない", async () => {
    expect(await roleOf(settings(900, 800), { ...bash(800, 200), comm: "x) S 100 (y" }, claude(100), claude(200))).toBe("butler");
  });

  it("依頼のファイルを開いているプロセスが 0 個か 2 個以上なら other になる", async () => {
    await addFakeProcess(proc, claude(100));
    await addFakeProcess(proc, settings(900, 100));
    expect(await callerRole(sh, request, CONVERSATIONS)).toBe("other");
    expect(await roleOf(settings(901, 100))).toBe("organizer");
    expect(await roleOf(settings(902, 100))).toBe("other");
  });

  it("コンテナの中を読めなければ other になる", async () => {
    expect(await callerRole(async () => ({ code: 1, stdout: "100 1000", stderr: "" }), request, CONVERSATIONS)).toBe("other");
    expect(await callerRole(async () => Promise.reject(new Error("ETIMEDOUT")), request, CONVERSATIONS)).toBe("other");
  });
});
