import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { randomInt } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, expect } from "vitest";
import { requireBinary } from "./require-binary.ts";
import { useTempTree } from "./temp-tree.ts";

// 漏れの検査の結合テスト（tools/test/leak-scan*.integration.test.ts）が 2 つ以上のファイルで使う部品。
// どのファイルからも読まない部品は export しない（npm run knip が落ちる）。
// gitleaks の実行ファイルを PATH から起こす。`spawnSync("gitleaks", …)` は文字どおり残す（knip が実行ファイルの使用を拾い、
// knip.jsonc の ignoreBinaries と突き合わせる）。最上位の useTempTree と beforeAll は、これを読むテストのファイルごとに登録される

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

export const SCRIPT = join(ROOT, "tools", "checks", "leak-scan.sh");

export const ND_CONFIG = join(ROOT, ".gitleaks.toml");

export const DEFAULT_CONFIG = join(ROOT, "tools", "checks", "gitleaks-default.toml");

export const TIMEOUT = 60_000;

/** 許可に書いた作り物の値と印。生成した値がこれらを含まないことを確かめてから木に置く */
const ALLOWED_MARKS = ["123456789012", "210987654321", "EXAMPLE", "acme", "example.com", "00000000-0000-7000-8000-"];

type Finding = { RuleID: string; File: string; StartLine: number; EndLine: number; Commit: string };

export type ScanResult = { status: number | null; output: string; reportText: string | null; findings: Finding[] };

export const { tempDir, makeTree } = useTempTree("leak-scan-");

beforeAll(() => {
  requireBinary(spawnSync("gitleaks", ["version"], { encoding: "utf8" }), "gitleaks が PATH に無い。leak-check のジョブと同じ固定の版を置いて打つ");
});

export function pick(chars: string, length: number): string {
  return Array.from({ length }, () => chars[randomInt(chars.length)]).join("");
}

/** 生成した値が許可の印を含まず、形が合うことを確かめて返す */
export function fake(make: () => string, shape: RegExp): string {
  for (;;) {
    const value = make();
    if (!ALLOWED_MARKS.some((mark) => value.includes(mark))) {
      expect(value).toMatch(shape);
      return value;
    }
  }
}

export const digits = (length: number) => pick("0123456789", length);

export const lower = (length: number) => pick("abcdefghijklmnopqrstuvwxyz", length);

export const hex = (length: number) => pick("0123456789abcdef", length);

export const alnum = (length: number) => pick("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", length);

/** 架空の AWS のアカウント ID（許可の値に合わない 12 桁） */
export const fakeAccount = () => fake(() => digits(12), /^[0-9]{12}$/);

/** 架空の語（`nd` と小文字 10 字） */
export const fakeWord = () => fake(() => `nd${lower(10)}`, /^nd[a-z]{10}$/);

/** 架空の token（gitleaks の既定の規則 `github-pat` の形だけ合わせたもの） */
export const fakeToken = () => fake(() => `${"ghp"}_${alnum(36)}`, /^ghp_[0-9A-Za-z]{36}$/);

// CI のランナーは git の利用者の設定を持たないので、作り物の名前とメールを環境変数で渡す
export const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "acme",
  GIT_AUTHOR_EMAIL: "ops@example.com",
  GIT_COMMITTER_NAME: "acme",
  GIT_COMMITTER_EMAIL: "ops@example.com",
};

/** git を打ち、失敗しても投げずに結果を返す */
export function gitResult(cwd: string, ...args: string[]): SpawnSyncReturns<string> {
  return spawnSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...GIT_IDENTITY },
  });
}

export function git(cwd: string, ...args: string[]): string {
  const result = gitResult(cwd, ...args);
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} が失敗した: ${result.stderr}`);
  return result.stdout.trim();
}

export function initRepo(root: string): void {
  git(root, "init", "-q", "-b", "main");
}

export function commitAll(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "-q", "--allow-empty", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

/** 木を作って git の倉庫にし、全部を 1 つ目のコミットにする。木の根とそのコミットを返す */
export function makeRepo(files: Record<string, string>, message: string): { root: string; head: string } {
  const root = makeTree(files);
  initRepo(root);
  return { root, head: commitAll(root, message) };
}

/** 設定の中身を、`prefix` で始まる一時のディレクトリの `name` に書き、そのパスを返す */
function writeTempConfig(prefix: string, name: string, content: string): string {
  const path = join(tempDir(prefix), name);
  writeFileSync(path, content);
  return path;
}

/**
 * `leak-check` のジョブが組むのと同じ重ねた設定（`.gitleaks.toml` を `[extend] path` で読み、規則 `nd-real-value` を足す）を
 * 一時のディレクトリに書く
 */
export function overlayConfig(pattern: string): string {
  return writeTempConfig(
    "leak-overlay-",
    "gitleaks.toml",
    `[extend]\npath = "${ND_CONFIG}"\n\n[[rules]]\nid = "nd-real-value"\ndescription = "CI の秘密 LEAK_CHECK_PATTERN の実際の値"\nregex = '''${pattern}'''\n`,
  );
}

/**
 * スクリプトを子のプロセスで打ち、報告を木の外の一時のファイルに受ける。
 * 規則とファイルの組を照らすため既定で `--paths` を渡す（CI のジョブは渡さない。伏せる側は `paths: false` で確かめる）
 */
export function scan(
  cwd: string,
  args: string[],
  { paths = true, env }: { paths?: boolean; env?: NodeJS.ProcessEnv } = {},
): ScanResult {
  const reportPath = join(tempDir("leak-report-"), "report.json");
  const extra = paths ? ["--paths"] : [];
  const result = spawnSync("bash", [SCRIPT, ...args, ...extra, "--report", reportPath], {
    cwd,
    encoding: "utf8",
    ...(env === undefined ? {} : { env }),
  });
  const reportText = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : null;
  const findings = reportText === null ? [] : (JSON.parse(reportText) as Finding[]);
  return { status: result.status, output: `${result.stdout}${result.stderr}`, reportText, findings };
}

/** 利用者に見える全部（出力と報告を繋いだもの） */
export function shownText(result: ScanResult): string {
  return `${result.output}${result.reportText ?? ""}`;
}

/** ファイルごとの当てた規則の id */
export function rulesByFile(findings: Finding[]): Record<string, string[]> {
  const byFile: Record<string, string[]> = {};
  for (const finding of findings) (byFile[finding.File] ??= []).push(finding.RuleID);
  for (const rules of Object.values(byFile)) rules.sort();
  return byFile;
}

/** PATH から実行ファイルを引く（偽の実行ファイルを PATH の先頭に置く前の本物） */
export function which(name: string): string {
  const found = spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" });
  if (found.status !== 0) throw new Error(`${name} が PATH に無い`);
  return found.stdout.trim();
}

/** 偽の実行ファイル `name` を置いた PATH を返す。`extra` は隣に置くファイル（名前と中身） */
export function fakePath(name: string, body: string[], extra: Record<string, string> = {}): string {
  const bin = tempDir("leak-fake-bin-");
  writeFileSync(join(bin, name), `${body.join("\n")}\n`, { mode: 0o755 });
  for (const [file, content] of Object.entries(extra)) writeFileSync(join(bin, file), content);
  return `${bin}:${process.env.PATH ?? ""}`;
}

/** `path` のうち `hidden` に当たる名前を持つディレクトリを、それを除いたシンボリックリンクの束に替えた `PATH` */
export function pathHiding(hidden: (name: string) => boolean, path = process.env.PATH ?? ""): string {
  return path
    .split(delimiter)
    .map((dir) => {
      const names = existsSync(dir) ? readdirSync(dir) : [];
      if (!names.some(hidden)) return dir;
      const stand = tempDir("leak-path-hiding-");
      for (const name of names) if (!hidden(name)) symlinkSync(join(dir, name), join(stand, name));
      return stand;
    })
    .join(delimiter);
}

/**
 * 端末に入っている Python をすべて隠し、`tools` の名前の実行ファイル（値は bash の本体）を先頭に置いた `PATH`。
 * 既定では、3.11 より古い `python3` だけが見える
 */
export function pathWithPythons(tools: Record<string, string> = { python3: "exit 1" }, path?: string): string {
  const bin = tempDir("leak-pythons-");
  for (const [name, body] of Object.entries(tools)) writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  return `${bin}${delimiter}${pathHiding((name) => name.startsWith("python3"), path)}`;
}

/** 起動されるたびに `marker` へ印を書き、本物の `python3` を打つ bash の本体 */
export const markedPython = (marker: string) => `echo ran >> '${marker}'\nexec '${which("python3")}' "$@"`;

/** gitleaks の隣の既定の設定のファイル（偽の gitleaks を置くときは隣に写す） */
const defaultConfigBeside = () => ({ "gitleaks.default.toml": readFileSync(join(dirname(which("gitleaks")), "gitleaks.default.toml"), "utf8") });

/**
 * 本物の gitleaks を打ち、`after`（bash の行）で報告か記録を加工して、本物の終了コードで終える偽の gitleaks を置いた PATH を返す。
 * `after` では、`$report`（報告のパス）・`$sub`（dir か git）・`$source`・`$tag`（報告の番号。1 回目か 2 回目か）・`$status` を使える
 */
export function wrappedGitleaksPath(after: string[]): string {
  return fakePath(
    "gitleaks",
    [
      "#!/usr/bin/env bash",
      'sub="$1"; source="$2"; report=""; args=("$@")',
      'while (($# > 0)); do if [[ "$1" == --report-path ]]; then report="$2"; shift 2; else shift; fi; done',
      'tag="${report##*report-}"; tag="${tag%.json}"',
      "status=0",
      `"${which("gitleaks")}" "\${args[@]}" || status=$?`,
      ...after,
      'exit "$status"',
    ],
    defaultConfigBeside(),
  );
}

/** gitleaks v8.30.1 が読めない対象を飛ばすときの標準エラーの 1 行（色の制御の列を含む実物の形） */
export function skipLine(path: string): string {
  const esc = "\u001b";
  return `${esc}[90m4:08PM${esc}[0m ${esc}[33mWRN${esc}[0m ${esc}[1mskipping file: permission denied${esc}[0m ${esc}[36mpath=${esc}[0m${path}`;
}

export const SKIP_MESSAGE = "leak-scan: gitleaks が警告か誤りを出した";

export const UNSEARCHED_MESSAGE = "leak-scan: gitleaks が中身を読まずに飛ばしたファイルを探せなかった";

export const HISTORY_MESSAGE = "leak-scan: 履歴を最後まで探し終えたことを確かめられなかった";

export type RunResult = { status: number | null; output: string };

/** 出力先の普通のファイルの相対パス（並べたもの）と、普通のファイルでもディレクトリでもない物の数 */
export function listOutput(dir: string): { files: string[]; others: number } {
  const files: string[] = [];
  let others = 0;
  for (const name of readdirSync(dir, { recursive: true, encoding: "utf8" })) {
    const stat = lstatSync(join(dir, name));
    if (stat.isFile()) files.push(name);
    else if (!stat.isDirectory()) others += 1;
  }
  return { files: files.sort(), others };
}

/** 空の木を作って git の倉庫にし、空のコミットを 1 つだけ作る。木の根とそのコミット（分岐点）を返す */
export function forkRepo(): { root: string; base: string } {
  const root = makeTree({});
  initRepo(root);
  return { root, base: commitAll(root, "base") };
}

const SECRET_SCRIPT = join(ROOT, "tools", "checks", "leak-scan-secret.sh");

export const countLine = (count: number) => `leak-scan-secret: nd-real-value: ${count} 件`;

/**
 * `leak-scan-secret.sh` を子のプロセスで打ち、標準出力と標準エラーを合わせて返す。
 * 秘密と必須の指定は引数からだけ渡し、テストを打つ人の環境の値を引き継がない。script は、規則か道具を変えた別のチェックアウトの同じスクリプト
 */
export function secretScan(
  cwd: string,
  args: string[],
  { pattern, require, path, key, script }: { pattern?: string; require?: boolean; path?: string; key?: string; script?: string } = {},
): RunResult {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("LEAK_CHECK_")),
  );
  if (path !== undefined) env.PATH = path;
  if (pattern !== undefined) env.LEAK_CHECK_PATTERN = pattern;
  if (require === true) env.LEAK_CHECK_REQUIRE_PATTERN = "1";
  if (key !== undefined) env.LEAK_CHECK_RECORD_KEY = key;
  const result = spawnSync("bash", [script ?? SECRET_SCRIPT, ...args], { cwd, encoding: "utf8", env });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** 先頭に NUL を持つバイト列の後ろに本文を置く */
export const nul = (text: string) => Buffer.concat([Buffer.from([0, 1, 2, 10]), Buffer.from(text)]);

/** ELF の頭を持つバイト列（gitleaks の dir が中身を読まずに飛ばす）。本文は 2 行目から。種類の判定には 52 バイトより長い頭が要る */
export const elf = (text: string) => Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), Buffer.alloc(64), Buffer.from(`\n${text}`)]);

export const tokenLine = () => `token ${fakeToken()}\n`;

export function writeBytes(root: string, path: string, body: Buffer | string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
}

export function treeOf(files: Record<string, Buffer | string>): string {
  const root = makeTree({});
  for (const [path, body] of Object.entries(files)) writeBytes(root, path, body);
  return root;
}

/** 空のコミットの後に files を足し、次のコミットで消した履歴 */
export function addedAndRemoved(files: Record<string, Buffer | string>): { root: string; base: string; added: string } {
  const { root, base } = forkRepo();
  for (const [path, body] of Object.entries(files)) writeBytes(root, path, body);
  git(root, "add", "-A", "-f");
  git(root, "commit", "-q", "-m", "add");
  const added = git(root, "rev-parse", "HEAD");
  for (const path of Object.keys(files)) rmSync(join(root, path));
  commitAll(root, "remove");
  return { root, base, added };
}

/** コミットを 1 つ足す。値が null のファイルは消す */
export function step(root: string, files: Record<string, Buffer | string | null>): string {
  for (const [path, body] of Object.entries(files)) {
    if (body === null) rmSync(join(root, path));
    else writeBytes(root, path, body);
  }
  return commitAll(root, "step");
}

export const gitScan = (root: string, config: string, base?: string, options?: Parameters<typeof scan>[2]) =>
  scan(root, ["git", config, ...(base === undefined ? [] : ["--range", `${base}..HEAD`])], options);

export const hits = (result: ScanResult) => result.findings.map((f) => [f.RuleID, f.File, f.Commit]).sort();

export const places = (result: ScanResult) => result.findings.map((f) => [f.RuleID, f.File, f.StartLine]).sort();

/** `[extend] path` で base を読み、extra を足した設定 */
export function extendConfig(base: string, extra: string): string {
  const path = join(tempDir("leak-extend-"), "gitleaks.toml");
  writeFileSync(path, `[extend]\npath = "${base}"\n\n${extra}`);
  return path;
}

/** 既定の規則の設定の写しに extra を足した設定（`useDefault` を直に持つ形のまま） */
export function defaultWith(extra: string): string {
  const path = join(tempDir("leak-default-"), "gitleaks-default.toml");
  writeFileSync(path, `${readFileSync(DEFAULT_CONFIG, "utf8")}\n${extra}`);
  return path;
}
