import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import { GIT_IDENTITY, ROOT, TIMEOUT, commitAll, fakeAccount, fakeToken, fakeWord, git, initRepo, makeTree, markedPython, pathHiding, pathWithPythons, type RunResult, tempDir, writeBytes } from "./support/leak-scan.ts";

// 手元の検査の結合テスト（.githooks/pre-commit と tools/checks/staged-leak-scan.sh。#474）。
// 一時のリポジトリに起点・本体・漏れの検査の部品と 2 つの規則を写し、core.hooksPath を .githooks にして、実際に git commit を打つ。
// gitleaks の実行ファイルを PATH から起こす（support/leak-scan.ts の beforeAll が確かめる）。
// 当てる値はすべて実行の時に生成した架空の値で、ソースには組み立ての手順だけを書く

/** 一時のリポジトリへ写す、手元の検査に要るファイルとディレクトリ（リポジトリの根からの相対パス） */
const COPIED = [
  ".githooks/pre-commit",
  "tools/checks/src/staged-covers.ts",
  "tools/checks/staged-leak-scan.sh",
  "tools/checks/leak-scan.sh",
  "tools/checks/leak_scan",
  "tools/checks/install-gitleaks.sh",
  "tools/checks/gitleaks-default.toml",
  ".gitleaks.toml",
];

/** 手元の検査が使う 2 つの規則（`staged-leak-scan.sh` の `RULE_FILES` と同じ順） */
const RULE_FILES = ["tools/checks/gitleaks-default.toml", ".gitleaks.toml"];

/** 当たりの無い src/clean.ts の中身 */
const CLEAN_FILE = "export const greeting = \"hello\";\n";

/** 手元の検査の部品を写したリポジトリを作り、フックを効かせずに 1 つ目のコミットにしてから core.hooksPath を .githooks にする */
function hookedRepo(): string {
  const root = makeTree({});
  for (const path of COPIED) {
    cpSync(join(ROOT, path), join(root, path), { recursive: true, filter: (src) => !src.includes("__pycache__") });
  }
  initRepo(root);
  commitAll(root, "base");
  git(root, "config", "core.hooksPath", ".githooks");
  return root;
}

/** フックを効かせて git commit を打つ。`LEAK_CHECK_PATTERN` はテストを打つ人の環境から引き継がず、`env` で渡したときだけ置く */
function commit(root: string, env: Record<string, string> = {}): RunResult {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "LEAK_CHECK_PATTERN"));
  const result = spawnSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "change"], {
    cwd: root,
    encoding: "utf8",
    env: { ...inherited, ...GIT_IDENTITY, ...env },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const head = (root: string) => git(root, "rev-parse", "HEAD");

/** ファイルを置いてステージする */
function stage(root: string, files: Record<string, string>): void {
  for (const [path, body] of Object.entries(files)) writeBytes(root, path, body);
  git(root, "add", "--", ...Object.keys(files));
}

/** commit が作られずに止まったこと */
function expectBlocked(root: string, before: string, result: RunResult): void {
  expect(result.status, result.output).not.toBe(0);
  expect(head(root)).toBe(before);
}

/** commit が作られて 0 で終わったこと */
function expectCommitted(root: string, before: string, result: RunResult): void {
  expect(result.status, result.output).toBe(0);
  expect(head(root)).not.toBe(before);
}

describe("ステージした内容に当たりがあれば commit を止める（#474 の 1・2）", () => {
  it(
    "許可に無い 12 桁の数字をステージすると、commit を作らずに止まり、規則とファイルの名前を出して値と行の残りを出さない",
    () => {
      const root = hookedRepo();
      const before = head(root);
      const account = fakeAccount();
      const rest = fakeWord();
      stage(root, { "src/settings.ts": `const id = "${account}"; // ${rest}\n` });
      const result = commit(root);
      expectBlocked(root, before, result);
      expect(result.output).toContain("nd-aws-account-id");
      expect(result.output).toContain("src/settings.ts");
      expect(result.output).not.toContain(account);
      expect(result.output).not.toContain(rest);
    },
    TIMEOUT,
  );

  it(
    "当たりの無い変更をステージすると、commit が作られて 0 で終わる",
    () => {
      const root = hookedRepo();
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root));
    },
    TIMEOUT,
  );

  it(
    "シンボリックリンクのリンク先の文字列に許可に無い 12 桁の数字があると、commit を作らずに止まり、値を出さない",
    () => {
      const root = hookedRepo();
      const before = head(root);
      const account = fakeAccount();
      mkdirSync(join(root, "src"), { recursive: true });
      symlinkSync(`../accounts/${account}/settings.ts`, join(root, "src", "link.ts"));
      git(root, "add", "--", "src/link.ts");
      const result = commit(root);
      expectBlocked(root, before, result);
      expect(result.output).toContain("nd-aws-account-id");
      expect(result.output).toContain("src/link.ts");
      expect(result.output).not.toContain(account);
    },
    TIMEOUT,
  );

  it(
    "リンク先の文字列に当たりの無いシンボリックリンクは、commit が作られて 0 で終わる",
    () => {
      const root = hookedRepo();
      const before = head(root);
      mkdirSync(join(root, "src"), { recursive: true });
      symlinkSync("../docs/readme.md", join(root, "src", "link.md"));
      git(root, "add", "--", "src/link.md");
      expectCommitted(root, before, commit(root));
    },
    TIMEOUT,
  );
});

describe("検査の対象はステージした変更だけ（#474 の 7）", () => {
  it(
    "ステージしていない変更・未追跡のファイル・変更していないファイルの当たりでは止まらない",
    () => {
      const root = hookedRepo();
      writeBytes(root, "old.txt", `id ${fakeAccount()}\n`);
      writeBytes(root, "tracked.txt", "clean\n");
      git(root, "add", "-A");
      git(root, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "old");
      const before = head(root);
      writeBytes(root, "tracked.txt", `id ${fakeAccount()}\n`);
      writeBytes(root, "untracked.txt", `id ${fakeAccount()}\n`);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root));
    },
    TIMEOUT,
  );

  it(
    "作業ツリーで値を消しても、ステージした内容に値が残っていれば止まる",
    () => {
      const root = hookedRepo();
      const before = head(root);
      stage(root, { "src/settings.ts": `id ${fakeAccount()}\n` });
      writeBytes(root, "src/settings.ts", "id removed\n");
      const result = commit(root);
      expectBlocked(root, before, result);
      expect(result.output).toContain("src/settings.ts");
    },
    TIMEOUT,
  );

  it(
    "ステージで値を消したファイルは、作業ツリーに値があっても止まらない",
    () => {
      const root = hookedRepo();
      const before = head(root);
      stage(root, { "src/settings.ts": "id removed\n" });
      writeBytes(root, "src/settings.ts", `id ${fakeAccount()}\n`);
      expectCommitted(root, before, commit(root));
    },
    TIMEOUT,
  );
});

describe("2 つの規則で探し、秘密を使わない（#474 の 9）", () => {
  it(
    "既定の規則だけに当たる値で止まる",
    () => {
      const root = hookedRepo();
      const before = head(root);
      const token = fakeToken();
      stage(root, { "src/token.ts": `const token = "${token}";\n` });
      const result = commit(root);
      expectBlocked(root, before, result);
      expect(result.output).toContain("github-pat");
      expect(result.output).toContain("src/token.ts");
      expect(result.output).not.toContain(token);
    },
    TIMEOUT,
  );

  it(
    "ステージした .gitleaks.toml に足した規則で止まり、規則のファイル自身は探さない",
    () => {
      const root = hookedRepo();
      const before = head(root);
      const word = fakeWord();
      const rules = `${readFileSync(join(root, ".gitleaks.toml"), "utf8")}\n[[rules]]\nid = "nd-test-word"\ndescription = "テストの語"\nregex = '''${word}'''\n`;
      stage(root, { ".gitleaks.toml": rules, "src/word.ts": `const w = "${word}";\n` });
      const result = commit(root);
      expectBlocked(root, before, result);
      expect(result.output).toContain("nd-test-word");
      expect(result.output).toContain("src/word.ts");
      expect(result.output).not.toContain(word);
    },
    TIMEOUT,
  );

  it(
    "環境に LEAK_CHECK_PATTERN があっても読まない",
    () => {
      const root = hookedRepo();
      const before = head(root);
      const word = fakeWord();
      stage(root, { "src/word.ts": `const w = "${word}";\n` });
      expectCommitted(root, before, commit(root, { LEAK_CHECK_PATTERN: word }));
    },
    TIMEOUT,
  );

  it(
    "ステージで規則のファイルを消すと止まる",
    () => {
      const root = hookedRepo();
      const before = head(root);
      rmSync(join(root, ".gitleaks.toml"));
      git(root, "add", "-A");
      stage(root, { "src/clean.ts": CLEAN_FILE });
      const result = commit(root);
      expectBlocked(root, before, result);
      expect(result.output).toContain(".gitleaks.toml");
    },
    TIMEOUT,
  );

  it("本体の RULE_FILES が ci.yml の leak-check の規則の組と一致する（#474 の 12）", () => {
    const body = readFileSync(join(ROOT, "tools", "checks", "staged-leak-scan.sh"), "utf8");
    const declared = /^RULE_FILES=\(([^)]*)\)$/m.exec(body)?.[1]?.trim().split(/\s+/);
    expect(declared).toEqual(RULE_FILES);
    const ci = readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8");
    const job = ci.slice(ci.indexOf("  leak-check:\n"), ci.indexOf("  leak-check-push:\n"));
    const used = [...job.matchAll(/tools\/checks\/leak-scan\.sh dir (\S+)/g)].map((match) => match[1]);
    expect(used).toEqual(RULE_FILES);
  });
});

/** `PATH` の中で実行ファイル `name` を持つ最初のディレクトリ */
function dirHolding(name: string): string {
  const found = (process.env.PATH ?? "").split(delimiter).find((dir) => dir !== "" && existsSync(join(dir, name)));
  if (found === undefined) throw new Error(`${name} が PATH に無い`);
  return found;
}

/** 本体の bash で動く `curl` を置いたディレクトリ（本物の取得をさせない） */
function fakeCurlDir(script: string): string {
  const dir = tempDir("fake-curl-");
  writeFileSync(join(dir, "curl"), `#!/usr/bin/env bash\n${script}\n`, { mode: 0o755 });
  return dir;
}

/** gitleaks と隣の設定だけが見えず、取得が必ず失敗する `PATH` */
const pathWithoutGitleaks = () =>
  `${fakeCurlDir("exit 22")}${delimiter}${pathHiding((name) => name === "gitleaks" || name === "gitleaks.default.toml")}`;

/** gitleaks のキャッシュの無いホームで、gitleaks が見えない環境 */
const envWithoutGitleaks = () => ({ HOME: tempDir("no-gitleaks-home-"), PATH: pathWithoutGitleaks() });

/**
 * 実際の gitleaks の代わりの実行ファイルを置いたディレクトリを先頭に足した `PATH`。
 * `script` はシェルの本体で、`REAL` に実際の gitleaks のパスが入る。`neighborConfig` が真なら隣に既定の設定を置く
 */
function pathWithFakeGitleaks(script: string, neighborConfig = true): string {
  const holder = dirHolding("gitleaks");
  const dir = tempDir("fake-gitleaks-");
  writeFileSync(join(dir, "gitleaks"), `#!/usr/bin/env bash\nREAL=${JSON.stringify(join(holder, "gitleaks"))}\n${script}\n`);
  chmodSync(join(dir, "gitleaks"), 0o755);
  if (neighborConfig) copyFileSync(join(ROOT, "tools", "checks", "gitleaks-default.toml"), join(dir, "gitleaks.default.toml"));
  return `${dir}${delimiter}${process.env.PATH ?? ""}`;
}

describe("検査の道具が足りない手元では止まり、足りないものと入れ方を出す（#474 の 5）", () => {
  it(
    "gitleaks が PATH に無いと、commit を作らずに止まり、gitleaks の名前と入れ方を出す",
    () => {
      const root = hookedRepo();
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      const result = commit(root, envWithoutGitleaks());
      expectBlocked(root, before, result);
      expect(result.output).toContain("gitleaks");
      expect(result.output).toMatch(/install-gitleaks\.sh|gitleaks_8\.\d+\.\d+_|対応していない/);
    },
    TIMEOUT,
  );

  it(
    "gitleaks の隣に gitleaks.default.toml が無いと止まり、その名前を出す",
    () => {
      const root = hookedRepo();
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      const result = commit(root, { PATH: pathWithFakeGitleaks('exec "$REAL" "$@"', false) });
      expectBlocked(root, before, result);
      expect(result.output).toContain("gitleaks.default.toml");
    },
    TIMEOUT,
  );

  it(
    "tomllib を読み込める python3 が無いと止まり、python3 の名前と入れ方を出す",
    () => {
      const root = hookedRepo();
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      const result = commit(root, { PATH: pathWithPythons() });
      expectBlocked(root, before, result);
      expect(result.output).toContain("python3");
      expect(result.output).toContain("3.11");
    },
    TIMEOUT,
  );

  it(
    "python3 が古くても PATH に python3.14 があれば、それで検査が動く（#603）",
    () => {
      const root = hookedRepo();
      const marker = join(tempDir("python-marker-"), "ran");
      const env = { PATH: pathWithPythons({ python3: "exit 1", "python3.14": markedPython(marker) }) };
      const before = head(root);
      stage(root, { "src/settings.ts": `id ${fakeAccount()}\n` });
      const blocked = commit(root, env);
      expectBlocked(root, before, blocked);
      expect(blocked.output).toContain("nd-aws-account-id");
      stage(root, { "src/settings.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root, env));
      expect(existsSync(marker)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "python3 が 3.11 以上なら、python3.<番号> を探さずそれを使う（#603）",
    () => {
      const root = hookedRepo();
      const marker = join(tempDir("python-marker-"), "ran");
      const other = join(tempDir("python-marker-"), "ran");
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root, { PATH: pathWithPythons({ python3: markedPython(marker), "python3.99": markedPython(other) }) }));
      expect(existsSync(marker)).toBe(true);
      expect(existsSync(other)).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "足りないものが 2 つあるときは 2 つとも出す",
    () => {
      const root = hookedRepo();
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      const result = commit(root, { ...envWithoutGitleaks(), PATH: pathWithPythons(undefined, pathWithoutGitleaks()) });
      expectBlocked(root, before, result);
      expect(result.output).toContain("gitleaks");
      expect(result.output).toContain("python3");
    },
    TIMEOUT,
  );

  it(
    "gitleaks のバージョンが固定と違うと、警告を出して続け、commit は作られる",
    () => {
      const root = hookedRepo();
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      const script = 'if [ "$1" = version ]; then echo 9.9.9; exit 0; fi\nexec "$REAL" "$@"';
      const result = commit(root, { PATH: pathWithFakeGitleaks(script) });
      expectCommitted(root, before, result);
      expect(result.output).toContain("9.9.9");
    },
    TIMEOUT,
  );
});

describe("探し終えられなかったときは止まる（#474 の 6）", () => {
  it(
    ".gitleaksignore をステージすると（leak-scan.sh が 2 で終わる）、当たりが無くても止まる",
    () => {
      const root = hookedRepo();
      const before = head(root);
      stage(root, { ".gitleaksignore": "ignored\n", "src/clean.ts": CLEAN_FILE });
      const result = commit(root);
      expectBlocked(root, before, result);
      expect(result.output).toContain("終了コード 2");
    },
    TIMEOUT,
  );

  it(
    "gitleaks が失敗して leak-scan.sh が 1 で終わると、当たりが無くても止まる",
    () => {
      const root = hookedRepo();
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      const script = 'if [ "$1" = version ]; then exec "$REAL" "$@"; fi\nexit 3';
      const result = commit(root, { PATH: pathWithFakeGitleaks(script) });
      expectBlocked(root, before, result);
      expect(result.output).toContain("終了コード 1");
    },
    TIMEOUT,
  );
});

describe("ステージした変更が削除だけなら探さずに通す（#474 の 8）", () => {
  it(
    "削除だけの commit は、検査の道具が無くても止まらない",
    () => {
      const root = hookedRepo();
      writeBytes(root, "old.txt", "old\n");
      git(root, "add", "-A");
      git(root, "-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "old");
      const before = head(root);
      git(root, "rm", "-q", "old.txt");
      expectCommitted(root, before, commit(root, envWithoutGitleaks()));
    },
    TIMEOUT,
  );
});

/** つなぐ先の `pre-commit` を `dir` に置く。動くと `marker` に印を書き、`exitCode` で終わる。`stageFile` があれば、それをステージしてから終わる */
function putChainedHook(dir: string, marker: string, exitCode: number, stageFile?: string): void {
  mkdirSync(dir, { recursive: true });
  const stageLine = stageFile === undefined ? "" : `git add -- ${JSON.stringify(stageFile)}\n`;
  writeFileSync(join(dir, "pre-commit"), `#!/usr/bin/env bash\necho ran >> ${JSON.stringify(marker)}\n${stageLine}exit ${exitCode}\n`);
  chmodSync(join(dir, "pre-commit"), 0o755);
}

const gitHooksDir = (root: string) => join(root, ".git", "hooks");

describe("前から使っていた pre-commit をつなぎ、両方の結果で止める（#474 の 11）", () => {
  it(
    "(1) フックのディレクトリの pre-commit が 1 で終わると、当たりが無くても commit が止まる",
    () => {
      const root = hookedRepo();
      const before = head(root);
      const marker = join(tempDir("chain-marker-"), "ran");
      putChainedHook(gitHooksDir(root), marker, 1);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectBlocked(root, before, commit(root));
      expect(existsSync(marker)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "(2) その pre-commit が 0 で終わっても、当たりがあれば止まる",
    () => {
      const root = hookedRepo();
      const before = head(root);
      const marker = join(tempDir("chain-marker-"), "ran");
      putChainedHook(gitHooksDir(root), marker, 0);
      stage(root, { "src/settings.ts": `id ${fakeAccount()}\n` });
      const result = commit(root);
      expectBlocked(root, before, result);
      expect(result.output).toContain("nd-aws-account-id");
      expect(existsSync(marker)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "(3) どちらも通れば commit が作られ、pre-commit が動いた印が残る",
    () => {
      const root = hookedRepo();
      const before = head(root);
      const marker = join(tempDir("chain-marker-"), "ran");
      putChainedHook(gitHooksDir(root), marker, 0);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root));
      expect(existsSync(marker)).toBe(true);
    },
    TIMEOUT,
  );

  describe("(4) leakcheck.chainedHooksPath に置いたディレクトリの pre-commit", () => {
    it(
      "1 で終わると止まり、0 で終わって当たりがあっても止まり、どちらも通れば commit が作られる",
      () => {
        const root = hookedRepo();
        const dir = join(tempDir("chain-dir-"), "hooks");
        const marker = join(tempDir("chain-marker-"), "ran");
        git(root, "config", "--local", "leakcheck.chainedHooksPath", dir);
        // 共有の git ディレクトリの pre-commit は、設定があるときは起動されない
        putChainedHook(gitHooksDir(root), join(tempDir("unused-marker-"), "ran"), 1);

        const before = head(root);
        putChainedHook(dir, marker, 1);
        stage(root, { "src/clean.ts": CLEAN_FILE });
        expectBlocked(root, before, commit(root));
        expect(existsSync(marker)).toBe(true);

        putChainedHook(dir, marker, 0);
        git(root, "reset", "-q");
        stage(root, { "src/settings.ts": `id ${fakeAccount()}\n` });
        expectBlocked(root, before, commit(root));

        git(root, "reset", "-q");
        rmSync(join(root, "src", "settings.ts"));
        stage(root, { "src/clean.ts": CLEAN_FILE });
        expectCommitted(root, before, commit(root));
      },
      TIMEOUT,
    );
  });

  it(
    "(5) 前からの pre-commit が当たりのあるファイルをステージすると止まる（手元の検査はつなぐ先の後に動く）",
    () => {
      const root = hookedRepo();
      const before = head(root);
      const marker = join(tempDir("chain-marker-"), "ran");
      writeBytes(root, "src/settings.ts", `id ${fakeAccount()}\n`);
      putChainedHook(gitHooksDir(root), marker, 0, "src/settings.ts");
      stage(root, { "src/clean.ts": CLEAN_FILE });
      const result = commit(root);
      expectBlocked(root, before, result);
      expect(result.output).toContain("src/settings.ts");
    },
    TIMEOUT,
  );

  it(
    "(6) leakcheck.chainedHooksPath が .githooks を指しても、起点が自分を呼び続けずに終わり、検査は動く",
    () => {
      const root = hookedRepo();
      git(root, "config", "--local", "leakcheck.chainedHooksPath", ".githooks");
      const before = head(root);
      stage(root, { "src/settings.ts": `id ${fakeAccount()}\n` });
      expectBlocked(root, before, commit(root));
      git(root, "reset", "-q");
      rmSync(join(root, "src", "settings.ts"));
      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root));
    },
    TIMEOUT,
  );

  it(
    "(6) leakcheck.chainedHooksPath が起点へのシンボリックリンクを指しても、自分を呼び続けずに終わり、検査は動く",
    () => {
      const root = hookedRepo();
      const dir = join(tempDir("chain-link-"), "hooks");
      mkdirSync(dir, { recursive: true });
      symlinkSync(join(root, ".githooks", "pre-commit"), join(dir, "pre-commit"));
      git(root, "config", "--local", "leakcheck.chainedHooksPath", dir);
      const before = head(root);
      stage(root, { "src/settings.ts": `id ${fakeAccount()}\n` });
      expectBlocked(root, before, commit(root));
      git(root, "reset", "-q");
      rmSync(join(root, "src", "settings.ts"));
      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root));
    },
    TIMEOUT,
  );

  it(
    "(7) core.hooksPath が ~/ で始まる値でも、案内どおりに控えると、そのディレクトリの pre-commit が動き、1 で終わると止まる",
    () => {
      const root = hookedRepo();
      const home = tempDir("chain-home-");
      const marker = join(tempDir("chain-marker-"), "ran");
      putChainedHook(join(home, "custom-hooks"), marker, 1);
      git(root, "config", "--local", "leakcheck.chainedHooksPath", "~/custom-hooks");
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectBlocked(root, before, commit(root, { HOME: home }));
      expect(existsSync(marker)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "設定のディレクトリが無いときは、手元の検査だけが動いて通る",
    () => {
      const root = hookedRepo();
      git(root, "config", "--local", "leakcheck.chainedHooksPath", join(tempDir("chain-gone-"), "missing"));
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root));
    },
    TIMEOUT,
  );
});

/** 設定のスクリプトを写した、フックの設定の前のリポジトリ（core.hooksPath を置かない） */
function repoBeforeHooksSetup(): string {
  const root = hookedRepo();
  git(root, "config", "--unset", "core.hooksPath");
  mkdirSync(join(root, "tools/checks/src"), { recursive: true });
  copyFileSync(join(ROOT, "tools/checks/src/hooks-path.ts"), join(root, "tools/checks/src/hooks-path.ts"));
  commitAll(root, "hooks-path");
  return root;
}

/** 設定のスクリプトを `npm ci` の prepare と同じ形（node で直に起動）で打つ */
function runHooksSetup(cwd: string): RunResult {
  const result = spawnSync("node", ["tools/checks/src/hooks-path.ts"], { cwd, encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** 保存された core.hooksPath を読む（support の git は -c で /dev/null を重ねるので使わない） */
function storedHooksPath(root: string): string {
  return spawnSync("git", ["config", "--get", "core.hooksPath"], { cwd: root, encoding: "utf8" }).stdout.trim();
}

describe("npm ci の prepare でフックを設定し、clone 先の根と worktree の両方で働く（#474 の 3）", () => {
  it(
    "設定のスクリプトを打つと core.hooksPath が .githooks になり、根で当たりは止まり、当たりの無い変更は通る",
    () => {
      const root = repoBeforeHooksSetup();
      const setup = runHooksSetup(root);
      expect(setup.status, setup.output).toBe(0);
      expect(storedHooksPath(root)).toBe(".githooks");

      const before = head(root);
      stage(root, { "src/settings.ts": `id ${fakeAccount()}\n` });
      expectBlocked(root, before, commit(root));
      git(root, "reset", "-q", "--hard");

      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root));
    },
    TIMEOUT,
  );

  it(
    "設定のスクリプトを打った後に作った worktree でも、当たりは止まり、当たりの無い変更は通る",
    () => {
      const root = repoBeforeHooksSetup();
      expect(runHooksSetup(root).status).toBe(0);
      const worktree = join(tempDir("hooks-worktree-"), "wt");
      git(root, "worktree", "add", "-q", "-b", "feature", worktree);

      const before = head(worktree);
      stage(worktree, { "src/settings.ts": `id ${fakeAccount()}\n` });
      expectBlocked(worktree, before, commit(worktree));
      git(worktree, "reset", "-q", "--hard");

      stage(worktree, { "src/clean.ts": CLEAN_FILE });
      expectCommitted(worktree, before, commit(worktree));
    },
    TIMEOUT,
  );

  it(
    "git の作業ツリーでない場所で打っても 0 で終わり、理由を出す",
    () => {
      const dir = tempDir("hooks-no-git-");
      mkdirSync(join(dir, "tools/checks/src"), { recursive: true });
      copyFileSync(join(ROOT, "tools/checks/src/hooks-path.ts"), join(dir, "tools/checks/src/hooks-path.ts"));
      const result = spawnSync("node", ["tools/checks/src/hooks-path.ts"], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, GIT_CEILING_DIRECTORIES: join(dir, "..") },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("hooks-path:");
    },
    TIMEOUT,
  );

  it(
    "core.hooksPath がほかの値なら上書きせず、手元の検査が動かないことを出して 0 で終わる",
    () => {
      const root = repoBeforeHooksSetup();
      git(root, "config", "--local", "core.hooksPath", "custom-hooks");
      const setup = runHooksSetup(root);
      expect(setup.status, setup.output).toBe(0);
      expect(storedHooksPath(root)).toBe("custom-hooks");
      expect(setup.output).toContain("手元の検査が動かない");
    },
    TIMEOUT,
  );
});

/** `uname -s` と `uname -m` に決まった値を返す `uname` を置いたディレクトリ（入れ方の案内を OS と CPU で固定する） */
function fakeUnameDir(os: string, arch: string): string {
  const dir = tempDir("fake-uname-");
  writeFileSync(join(dir, "uname"), `#!/usr/bin/env bash\ncase "$1" in -s) echo ${os} ;; -m) echo ${arch} ;; *) echo ${os} ;; esac\n`);
  chmodSync(join(dir, "uname"), 0o755);
  return dir;
}

/** 本体を git commit を通さずに直に打ち、終了コードと標準出力と標準エラーを分けて返す */
function runStagedScan(root: string, path: string): { status: number | null; stdout: string; stderr: string } {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "LEAK_CHECK_PATTERN"));
  const result = spawnSync("bash", ["tools/checks/staged-leak-scan.sh"], {
    cwd: root,
    encoding: "utf8",
    env: { ...inherited, ...GIT_IDENTITY, HOME: tempDir("staged-scan-home-"), PATH: path },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** 当たりの無いファイルをステージした、手元の検査の部品を写したリポジトリ */
function stagedCleanRepo(): string {
  const root = hookedRepo();
  stage(root, { "src/clean.ts": CLEAN_FILE });
  return root;
}

const NOT_INSTALLED_LINE = "staged-leak-scan: gitleaks を自動で置けなかった";
const NO_GITLEAKS_LINE = "staged-leak-scan: gitleaks が PATH に無い";
const noNeighborLine = (dir: string) => `staged-leak-scan: gitleaks の隣（${dir}）に gitleaks.default.toml が無い`;
const NO_PYTHON_LINE = "staged-leak-scan: tomllib を読み込める python3（3.11 以上）が無い";
const LINUX_PYTHON_HINT = "  python3 の入れ方: 配布のパッケージか pyenv で 3.11 以上を入れ、python3 か python3.<番号> を置いたディレクトリを PATH に足す";
const STOPPED_LINE = "staged-leak-scan: 検査の道具が足りないので commit を止めた。上の案内で入れてから commit し直す";
const LINUX_INSTALL_HINT = "  gitleaks の入れ方: tools/checks/install-gitleaks.sh <置く先> を打ち、置く先を PATH に足す";
const releaseHint = (version: string, asset: string) =>
  `  gitleaks の入れ方: GitHub の gitleaks のリリース v${version} から gitleaks_${version}_${asset}.tar.gz と gitleaks_${version}_checksums.txt を取り、チェックサムを照合してから gitleaks を取り出す。同じタグの config/gitleaks.toml を gitleaks.default.toml の名前で同じディレクトリに置き、そのディレクトリを PATH に足す`;
const UNSUPPORTED_HINT = (os: string, arch: string) =>
  `  gitleaks の入れ方: 手元の検査はこの OS と CPU（${os} ${arch}）に対応していない。WSL2 か Linux か macOS で commit する`;
const VERSION_PLACEHOLDER = "<バージョン。tools/checks/install-gitleaks.sh の GITLEAKS_VERSION を見る>";

/** 写したリポジトリの install-gitleaks.sh から固定のバージョンを読む */
function pinnedVersionOf(root: string): string {
  const version = /^GITLEAKS_VERSION=([0-9][0-9.]*)$/m.exec(readFileSync(join(root, "tools/checks/install-gitleaks.sh"), "utf8"))?.[1];
  if (version === undefined) throw new Error("GITLEAKS_VERSION が読めない");
  return version;
}

/** 実際の gitleaks を隣の設定なしで置いたディレクトリ（中身は実際の gitleaks へ渡すだけ） */
function gitleaksWithoutNeighborDir(): string {
  const path = pathWithFakeGitleaks('exec "$REAL" "$@"', false);
  return path.split(delimiter)[0] ?? "";
}

describe("check_tools の gitleaks が無いときと隣の設定が無いときの出力を固定する（I-009 の前）", () => {
  it(
    "gitleaks が無いと（Linux x86_64）、自動で置けなかった行に続けて、名前の行・install-gitleaks.sh の案内・止めた行を出して 1 で終わる",
    () => {
      const root = stagedCleanRepo();
      const result = runStagedScan(root, `${fakeUnameDir("Linux", "x86_64")}${delimiter}${pathWithoutGitleaks()}`);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr.endsWith(`${NOT_INSTALLED_LINE}\n${NO_GITLEAKS_LINE}\n${LINUX_INSTALL_HINT}\n${STOPPED_LINE}\n`), result.stderr).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "gitleaks が無いと（Darwin arm64）、固定のバージョンを入れたリリースの案内を出す",
    () => {
      const root = stagedCleanRepo();
      const version = pinnedVersionOf(root);
      const result = runStagedScan(root, `${fakeUnameDir("Darwin", "arm64")}${delimiter}${pathWithoutGitleaks()}`);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toBe(`${NO_GITLEAKS_LINE}\n${releaseHint(version, "darwin_arm64")}\n${STOPPED_LINE}\n`);
    },
    TIMEOUT,
  );

  it(
    "gitleaks が無いと（対応しない OS）、対応していない旨の案内を出す",
    () => {
      const root = stagedCleanRepo();
      const result = runStagedScan(root, `${fakeUnameDir("FreeBSD", "amd64")}${delimiter}${pathWithoutGitleaks()}`);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toBe(`${NO_GITLEAKS_LINE}\n${UNSUPPORTED_HINT("FreeBSD", "amd64")}\n${STOPPED_LINE}\n`);
    },
    TIMEOUT,
  );

  it(
    "gitleaks が無く python3 も足りないと、gitleaks の 2 行・python3 の 2 行・止めた行の順に出す",
    () => {
      const root = stagedCleanRepo();
      const result = runStagedScan(root, `${fakeUnameDir("Linux", "x86_64")}${delimiter}${pathWithPythons(undefined, pathWithoutGitleaks())}`);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr.endsWith(`${NO_GITLEAKS_LINE}\n${LINUX_INSTALL_HINT}\n${NO_PYTHON_LINE}\n${LINUX_PYTHON_HINT}\n${STOPPED_LINE}\n`), result.stderr).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "隣の設定が無いと（Linux x86_64）、そのディレクトリを入れた行・install-gitleaks.sh の案内・止めた行の 3 行だけを出して 1 で終わる",
    () => {
      const root = stagedCleanRepo();
      const dir = gitleaksWithoutNeighborDir();
      const result = runStagedScan(root, `${fakeUnameDir("Linux", "x86_64")}${delimiter}${dir}${delimiter}${process.env.PATH ?? ""}`);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toBe(`${noNeighborLine(dir)}\n${LINUX_INSTALL_HINT}\n${STOPPED_LINE}\n`);
    },
    TIMEOUT,
  );

  it(
    "隣の設定が無いと（Linux aarch64）、install-gitleaks.sh の案内を出す（#977）",
    () => {
      const root = stagedCleanRepo();
      const dir = gitleaksWithoutNeighborDir();
      const result = runStagedScan(root, `${fakeUnameDir("Linux", "aarch64")}${delimiter}${dir}${delimiter}${process.env.PATH ?? ""}`);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toBe(`${noNeighborLine(dir)}\n${LINUX_INSTALL_HINT}\n${STOPPED_LINE}\n`);
    },
    TIMEOUT,
  );

  it(
    "隣の設定が無く固定のバージョンを読めないと（Darwin x86_64）、バージョンの所に読む場所の案内を入れる",
    () => {
      const root = stagedCleanRepo();
      rmSync(join(root, "tools/checks/install-gitleaks.sh"));
      const dir = gitleaksWithoutNeighborDir();
      const result = runStagedScan(root, `${fakeUnameDir("Darwin", "x86_64")}${delimiter}${dir}${delimiter}${process.env.PATH ?? ""}`);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toBe(`${noNeighborLine(dir)}\n${releaseHint(VERSION_PLACEHOLDER, "darwin_x64")}\n${STOPPED_LINE}\n`);
    },
    TIMEOUT,
  );

  it(
    "隣の設定が無く python3 も足りないと、隣の設定の 2 行・python3 の 2 行・止めた行の順に出す",
    () => {
      const root = stagedCleanRepo();
      const dir = gitleaksWithoutNeighborDir();
      const result = runStagedScan(root, `${fakeUnameDir("Linux", "x86_64")}${delimiter}${dir}${delimiter}${pathWithPythons()}`);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toBe(`${noNeighborLine(dir)}\n${LINUX_INSTALL_HINT}\n${NO_PYTHON_LINE}\n${LINUX_PYTHON_HINT}\n${STOPPED_LINE}\n`);
    },
    TIMEOUT,
  );
});

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/**
 * gitleaks の無い手元。取得は作り物の配布の資産を写すだけの `curl` に替え、チェックサムのファイルは作り物の資産の要約値で作る。
 * `tamper` が `archive` なら、チェックサムのファイルの値を資産に合わせない。`onFetch` は資産を写す前に動く bash で、`$url` と `$target`（バージョンごとのディレクトリ）を使える
 */
function machineWithoutGitleaks({ os = "Linux", arch = "x86_64", tamper = "", onFetch = "" } = {}) {
  const root = hookedRepo();
  const assets = tempDir("gitleaks-assets-");
  const home = tempDir("gitleaks-home-");
  const gitleaksCache = join(home, ".cache", "nd-factory", "gitleaks");
  const cache = join(gitleaksCache, arch === "aarch64" || arch === "arm64" ? "linux_arm64" : "linux_x64");
  const version = pinnedVersionOf(root);
  const target = join(cache, version);
  const fetched = join(assets, "fetched");
  writeFileSync(join(assets, "gitleaks"), `#!/usr/bin/env bash\nexec ${JSON.stringify(join(dirHolding("gitleaks"), "gitleaks"))} "$@"\n`, { mode: 0o755 });
  copyFileSync(join(ROOT, "tools", "checks", "gitleaks-default.toml"), join(assets, "config"));
  expect(spawnSync("tar", ["-czf", join(assets, "archive"), "-C", assets, "gitleaks"]).status).toBe(0);
  const sum = tamper === "archive" ? "0".repeat(64) : sha256(join(assets, "archive"));
  writeFileSync(join(assets, "sums"), ["linux_x64", "linux_arm64"].map((asset) => `${sum}  gitleaks_${version}_${asset}.tar.gz\n`).join(""));

  const curl = fakeCurlDir(`url="\${@: -1}"; target=${JSON.stringify(target)}
echo "$url" >> ${JSON.stringify(fetched)}
${onFetch}
case "$url" in *.tar.gz) asset=archive ;; *_checksums.txt) asset=sums ;; *) asset=config ;; esac
cp ${JSON.stringify(assets)}/"$asset" "$3"`);
  const env = { HOME: home, PATH: [curl, fakeUnameDir(os, arch), pathWithoutGitleaks()].join(delimiter) };
  const fetches = () => (existsSync(fetched) ? readFileSync(fetched, "utf8").trim().split("\n") : []);
  return { root, env, gitleaksCache, cache, target, assets, fetches };
}

describe("gitleaks の無い Linux x86_64 と aarch64 では、固定の版をキャッシュに置いて検査する（#892 #977）", () => {
  it.each([
    { arch: "x86_64", asset: "linux_x64" },
    { arch: "aarch64", asset: "linux_arm64" },
  ])(
    "$arch: 1 回目は $asset の資産を CPU ごとのキャッシュに置いてから検査が動き、2 回目は取得しない",
    ({ arch, asset }) => {
      const { root, env, gitleaksCache, cache, target, fetches } = machineWithoutGitleaks({ arch });
      const before = head(root);
      stage(root, { "src/settings.ts": `id ${fakeAccount()}\n` });
      const blocked = commit(root, env);
      expectBlocked(root, before, blocked);
      expect(blocked.output).toContain("nd-aws-account-id");
      expect(readdirSync(gitleaksCache)).toEqual([asset]);
      expect(readdirSync(cache)).toEqual([basename(target)]);
      expect(fetches()).toHaveLength(3);
      expect(fetches()[0]).toMatch(new RegExp(`/gitleaks_[0-9.]+_${asset}\\.tar\\.gz$`));
      expect(fetches()[1]).toMatch(/\/gitleaks_[0-9.]+_checksums\.txt$/);

      stage(root, { "src/settings.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root, env));
      expect(fetches()).toHaveLength(3);
    },
    TIMEOUT,
  );

  it(
    "配布元が一度だけ 503 を返しても、どの取得も curl の再試行で取り直し、検査が動く（#2782）",
    () => {
      // 本物の curl は --retry があるときだけ 503 を取り直す。待ちを挟まないよう、その成否だけを真似る
      const onFetch = `[[ " $* " == *" --retry "* ]] || { echo "curl: (22) The requested URL returned error: 503" >&2; exit 22; }`;
      const { root, env, fetches } = machineWithoutGitleaks({ onFetch });
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root, env));
      expect(fetches()).toHaveLength(3);
    },
    TIMEOUT,
  );

  it.each([
    { name: "取得に失敗する", options: { onFetch: "exit 22" } },
    { name: "実行ファイルがチェックサムのファイルの値と合わない", options: { tamper: "archive" } },
  ])(
    "$name と、当たりが無くても commit を止めて入れ方を示し、キャッシュに何も残さない",
    ({ options }) => {
      const { root, env, cache, fetches } = machineWithoutGitleaks(options);
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      const result = commit(root, env);
      expectBlocked(root, before, result);
      expect(result.output).toContain(LINUX_INSTALL_HINT);
      expect(fetches()).not.toHaveLength(0);
      expect(readdirSync(cache)).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "取得の間はバージョンごとのディレクトリを作らず、並べて打った commit が先に置き終えたら、それを使う",
    () => {
      // 最後の取得（既定の設定）のときに、別の commit が置き終えた状態を作る。実行ファイルを取り出した後でも、置く先はまだ無い
      const onFetch = `[[ -e "$target" ]] && { echo early >&2; exit 1; }
if [[ "$url" == */config/gitleaks.toml ]]; then mkdir "$target"; cp "$(dirname "$3")/gitleaks" "$target/"; cp "$OTHER_CONFIG" "$target/gitleaks.default.toml"; touch "$target/other"; fi`;
      const { root, env, cache, target, assets } = machineWithoutGitleaks({ onFetch });
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      expectCommitted(root, before, commit(root, { ...env, OTHER_CONFIG: join(assets, "config") }));
      expect(readdirSync(cache)).toEqual([basename(target)]);
      expect(existsSync(join(target, "other"))).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "中身の欠けたバージョンごとのディレクトリは使わず、commit を止めて場所を示す",
    () => {
      const { root, env, target } = machineWithoutGitleaks();
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "gitleaks"), "partial", { mode: 0o755 });
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      const result = commit(root, env);
      expectBlocked(root, before, result);
      expect(result.output).toContain(`${target} に置けない`);
    },
    TIMEOUT,
  );

  it.each([
    { os: "Darwin", arch: "arm64" },
    { os: "Darwin", arch: "x86_64" },
  ])(
    "$os $arch では取得せずに commit を止める",
    ({ os, arch }) => {
      const { root, env, gitleaksCache, fetches } = machineWithoutGitleaks({ os, arch });
      const before = head(root);
      stage(root, { "src/clean.ts": CLEAN_FILE });
      const result = commit(root, env);
      expectBlocked(root, before, result);
      expect(result.output).not.toContain(NOT_INSTALLED_LINE);
      expect(fetches()).toEqual([]);
      expect(existsSync(gitleaksCache)).toBe(false);
    },
    TIMEOUT,
  );
});
