import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  applyHooksAction,
  decideHooksAction,
  mainHooksPath,
  readHooksState,
  type GitResult,
  type GitRun,
} from "../checks/src/hooks-path.ts";
import { useTempTree } from "./support/temp-tree.ts";

// フックの設定のスクリプトの単体テスト（#474）。偽の git と一時のディレクトリだけを使い、子プロセスを起こさない

const { tempDir } = useTempTree("hooks-path-");

type Call = readonly string[];

/** 引数の先頭の語で答えを選ぶ偽の git。呼ばれた引数を `calls` に残す */
function fakeGit(answers: Record<string, GitResult>): { git: GitRun; calls: Call[] } {
  const calls: Call[] = [];
  const git: GitRun = (_cwd, args) => {
    calls.push(args);
    return answers[args.join(" ")] ?? { status: 1, stdout: "" };
  };
  return { git, calls };
}

const ok = (stdout = ""): GitResult => ({ status: 0, stdout });

/** フックのディレクトリに名前のファイルを置き、`--git-path hooks` の答えにする偽の git の答え */
function hooksDirAnswers(names: string[], hooksPath?: string): Record<string, GitResult> {
  const dir = tempDir("hooks-dir-");
  for (const name of names) writeFileSync(join(dir, name), "");
  return {
    "--version": ok("git version 2"),
    "rev-parse --is-inside-work-tree": ok("true\n"),
    ...(hooksPath === undefined ? {} : { "config --get core.hooksPath": ok(`${hooksPath}\n`) }),
    "rev-parse --git-path hooks": ok(`${dir}\n`),
  };
}

describe("decideHooksAction", () => {
  it("git が無いときは書かず、理由を 1 行出す", () => {
    const action = decideHooksAction({ kind: "no-git" });
    expect(action.write).toBe(false);
    expect(action.lines).toEqual(["hooks-path: git が無いので、手元の検査を設定しなかった"]);
  });

  it("作業ツリーでないときは書かず、理由を 1 行出す", () => {
    const action = decideHooksAction({ kind: "not-work-tree" });
    expect(action.write).toBe(false);
    expect(action.lines).toEqual(["hooks-path: git の作業ツリーでないので、手元の検査を設定しなかった"]);
  });

  it("すでに .githooks のときは書かず、行も出さない", () => {
    expect(decideHooksAction({ kind: "configured", hooksPath: ".githooks" })).toEqual({ write: false, lines: [] });
  });

  it("ほかの値のときは書かず、2 つの手順と pre-commit の扱いを案内する", () => {
    const action = decideHooksAction({ kind: "configured", hooksPath: "custom-hooks" });
    expect(action.write).toBe(false);
    const text = action.lines.join("\n");
    expect(text).toContain("git config --local leakcheck.chainedHooksPath custom-hooks");
    expect(text).toContain("git config --local core.hooksPath .githooks");
    expect(text).toContain("手元の検査が動かない");
    expect(text).toContain("pre-commit");
  });

  it("空白や引用符を含む値は、値全体が 1 つの引数になるようクォートして案内する", () => {
    const spaced = decideHooksAction({ kind: "configured", hooksPath: "custom hooks" }).lines.join("\n");
    expect(spaced).toContain("git config --local leakcheck.chainedHooksPath 'custom hooks'\n");
    const quoted = decideHooksAction({ kind: "configured", hooksPath: `it's "hooks"` }).lines.join("\n");
    expect(quoted).toContain(`git config --local leakcheck.chainedHooksPath 'it'\\''s "hooks"'\n`);
    const dollar = decideHooksAction({ kind: "configured", hooksPath: "$HOME/hooks" }).lines.join("\n");
    expect(dollar).toContain("git config --local leakcheck.chainedHooksPath '$HOME/hooks'\n");
  });

  it("./.githooks や絶対パスは .githooks と同じと見ず、案内を出す", () => {
    expect(decideHooksAction({ kind: "configured", hooksPath: "./.githooks" }).lines.length).toBeGreaterThan(0);
    expect(decideHooksAction({ kind: "configured", hooksPath: "/somewhere/.githooks" }).write).toBe(false);
  });

  it("既存のフックがあるときは書かず、名前と手順を案内する", () => {
    const action = decideHooksAction({ kind: "unset", existingHooks: ["commit-msg", "pre-commit"] });
    expect(action.write).toBe(false);
    const text = action.lines.join("\n");
    expect(text).toContain("commit-msg");
    expect(text).toContain("pre-commit");
    expect(text).toContain("git config --local core.hooksPath .githooks");
  });

  it("既存のフックが無いときは書くと決める", () => {
    expect(decideHooksAction({ kind: "unset", existingHooks: [] })).toEqual({
      write: true,
      lines: ["hooks-path: core.hooksPath を .githooks にした。commit のたびに漏れの検査が動く"],
    });
  });
});

describe("readHooksState", () => {
  it("git が起動できなければ no-git", () => {
    const { git } = fakeGit({ "--version": { status: null, stdout: "" } });
    expect(readHooksState("/x", git)).toEqual({ kind: "no-git" });
  });

  it("作業ツリーの中でなければ not-work-tree", () => {
    const { git } = fakeGit({ "--version": ok(), "rev-parse --is-inside-work-tree": { status: 128, stdout: "" } });
    expect(readHooksState("/x", git)).toEqual({ kind: "not-work-tree" });
  });

  it("core.hooksPath に値があれば configured", () => {
    const { git } = fakeGit(hooksDirAnswers([], ".githooks"));
    expect(readHooksState("/x", git)).toEqual({ kind: "configured", hooksPath: ".githooks" });
  });

  it("値が無ければ unset で、.sample でない項目を昇順で持つ", () => {
    const { git } = fakeGit(hooksDirAnswers(["pre-commit", "commit-msg", "pre-push.sample"]));
    expect(readHooksState("/x", git)).toEqual({ kind: "unset", existingHooks: ["commit-msg", "pre-commit"] });
  });

  it(".sample だけのときは空の一覧", () => {
    const { git } = fakeGit(hooksDirAnswers(["pre-commit.sample"]));
    expect(readHooksState("/x", git)).toEqual({ kind: "unset", existingHooks: [] });
  });

  it("フックのディレクトリが無いときは空の一覧", () => {
    const answers = hooksDirAnswers([]);
    answers["rev-parse --git-path hooks"] = ok(`${join(tempDir("none-"), "missing")}\n`);
    const { git } = fakeGit(answers);
    expect(readHooksState("/x", git)).toEqual({ kind: "unset", existingHooks: [] });
  });

  it("フックのパスがファイルのとき（ENOTDIR）は空の一覧", () => {
    const dir = tempDir("notdir-");
    writeFileSync(join(dir, "hooks"), "");
    const answers = hooksDirAnswers([]);
    answers["rev-parse --git-path hooks"] = ok(`${join(dir, "hooks")}\n`);
    const { git } = fakeGit(answers);
    expect(readHooksState("/x", git)).toEqual({ kind: "unset", existingHooks: [] });
  });

  it("フックのパスの途中がファイルのとき（ENOTDIR）は空の一覧", () => {
    const dir = tempDir("notdir-parent-");
    writeFileSync(join(dir, "file"), "");
    const answers = hooksDirAnswers([]);
    answers["rev-parse --git-path hooks"] = ok(`${join(dir, "file", "hooks")}\n`);
    const { git } = fakeGit(answers);
    expect(readHooksState("/x", git)).toEqual({ kind: "unset", existingHooks: [] });
  });

  it("ENOENT と ENOTDIR のほかのエラー（ELOOP）は投げ直す", () => {
    const dir = tempDir("loop-");
    const loop = join(dir, "hooks");
    symlinkSync(loop, loop);
    const answers = hooksDirAnswers([]);
    answers["rev-parse --git-path hooks"] = ok(`${loop}\n`);
    const { git } = fakeGit(answers);
    expect(() => readHooksState("/x", git)).toThrow(expect.objectContaining({ code: "ELOOP" }));
  });

  it("投げ直したエラーは mainHooksPath が捕まえ、設定できなかった行を出して 0 を返す", () => {
    const dir = tempDir("loop-main-");
    const loop = join(dir, "hooks");
    symlinkSync(loop, loop);
    const answers = hooksDirAnswers([]);
    answers["rev-parse --git-path hooks"] = ok(`${loop}\n`);
    const { git, calls } = fakeGit(answers);
    const out: string[] = [];
    expect(mainHooksPath("/x", git, (line) => out.push(line))).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^hooks-path: 手元の検査を設定できなかった（.*ELOOP.*）$/);
    expect(calls).not.toContainEqual(["config", "--local", "core.hooksPath", ".githooks"]);
  });
});

describe("applyHooksAction", () => {
  it("write が真なら git config --local core.hooksPath .githooks を 1 回打ち、行を返す", () => {
    const { git, calls } = fakeGit({ "config --local core.hooksPath .githooks": ok() });
    const lines = applyHooksAction("/x", { write: true, lines: ["書いた"] }, git);
    expect(lines).toEqual(["書いた"]);
    expect(calls).toEqual([["config", "--local", "core.hooksPath", ".githooks"]]);
  });

  it("write が偽なら git を起動せず、行をそのまま返す", () => {
    const { git, calls } = fakeGit({});
    expect(applyHooksAction("/x", { write: false, lines: ["案内"] }, git)).toEqual(["案内"]);
    expect(calls).toEqual([]);
  });

  it("git config が失敗したら、書けなかった行を返す", () => {
    const { git } = fakeGit({ "config --local core.hooksPath .githooks": { status: 1, stdout: "" } });
    const lines = applyHooksAction("/x", { write: true, lines: ["書いた"] }, git);
    expect(lines).toEqual([
      "hooks-path: core.hooksPath を書けなかったので、手元の検査は動かない。git config --local core.hooksPath .githooks を打つ",
    ]);
  });
});

describe("mainHooksPath", () => {
  it("unset なら書いたことを出して 0 を返す", () => {
    const { git, calls } = fakeGit({ ...hooksDirAnswers([]), "config --local core.hooksPath .githooks": ok() });
    const out: string[] = [];
    expect(mainHooksPath("/x", git, (line) => out.push(line))).toBe(0);
    expect(out).toEqual(["hooks-path: core.hooksPath を .githooks にした。commit のたびに漏れの検査が動く"]);
    expect(calls).toContainEqual(["config", "--local", "core.hooksPath", ".githooks"]);
  });

  it("git が無いときは理由を出して 0 を返す", () => {
    const { git } = fakeGit({ "--version": { status: null, stdout: "" } });
    const out: string[] = [];
    expect(mainHooksPath("/x", git, (line) => out.push(line))).toBe(0);
    expect(out).toEqual(["hooks-path: git が無いので、手元の検査を設定しなかった"]);
  });

  it("想定外の例外は捕まえ、設定できなかった行を出して 0 を返す", () => {
    const git: GitRun = () => {
      throw new Error("壊れた");
    };
    const out: string[] = [];
    expect(mainHooksPath("/x", git, (line) => out.push(line))).toBe(0);
    expect(out).toEqual(["hooks-path: 手元の検査を設定できなかった（壊れた）"]);
  });

  it("フックのディレクトリを辿れなくても 0 で終える", () => {
    const dir = tempDir("unreadable-");
    mkdirSync(join(dir, "f"));
    const answers = hooksDirAnswers([]);
    answers["rev-parse --git-path hooks"] = ok(`${join(dir, "f", "x")}\n`);
    const { git } = fakeGit(answers);
    expect(mainHooksPath("/x", git, () => undefined)).toBe(0);
  });
});
