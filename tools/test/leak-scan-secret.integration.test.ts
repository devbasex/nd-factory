import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { write } from "./support/temp-tree.ts";
import {
  TIMEOUT,
  tempDir,
  makeTree,
  fakeAccount,
  fakeWord,
  addedAndRemoved,
  fakeToken,
  git,
  commitAll,
  makeRepo,
  skipLine,
  countLine,
  secretScan,
} from "./support/leak-scan.ts";

// 秘密を使う探し（tools/checks/leak-scan-secret.sh）の結合テスト。
// gitleaks の実行ファイルを PATH から起こす（support/leak-scan.ts の beforeAll が確かめる）。
// 当てる値はすべて実行の時に生成した架空の値で、ソースには組み立ての手順だけを書く

const EMPTY_SECRET_LINE = "leak-scan-secret: 秘密 LEAK_CHECK_PATTERN が空なので .gitleaks.toml だけで探す";

/** 今のコミットの木だけを、`.git/` を含まないディレクトリへ書き出した出力先 */
function checkedOutTree(root: string): string {
  const out = tempDir("secret-tree-");
  git(root, "checkout-index", "-a", `--prefix=${out}/`);
  return out;
}

describe("秘密を使う探し（leak-scan-secret.sh）", () => {
  it("途中のコミットで足して後で消した値を git --range が当て、件数の行を出し、正規表現と値を出さない", () => {
    const realWord = fakeWord();
    const { root, head: base } = makeRepo({ "docs/a.md": "はじめ\n" }, "base");
    write(root, "docs/a.md", `はじめ\n名前 ${realWord}\n`);
    commitAll(root, "add");
    write(root, "docs/a.md", "はじめ\n");
    commitAll(root, "remove");
    const result = secretScan(root, ["git", "--range", `${base}..HEAD`], { pattern: realWord, require: true });
    expect(result.status).toBe(1);
    expect(result.output).toContain("leak-scan: 当たり nd-real-value file-1:2");
    expect(result.output).toContain(countLine(1));
    expect(result.output).not.toContain(realWord);
  }, TIMEOUT);

  it("分岐点より前から在るファイルの、範囲で変えていない行の値を dir <木> が当てる", () => {
    const realWord = fakeWord();
    const { root } = makeRepo({ "docs/old.md": `名前 ${realWord}\n` }, "base");
    write(root, "docs/new.md", "足した\n");
    commitAll(root, "add");
    const result = secretScan(tempDir("secret-cwd-"), ["dir", root], { pattern: realWord });
    expect(result.status).toBe(1);
    expect(result.output).toContain(countLine(1));
    expect(result.output).not.toContain(realWord);
  }, TIMEOUT);

  it("当たりが 0 件なら 0 で終え、0 件の行を出す。木を省くと今のディレクトリを探す", () => {
    const root = makeTree({ "docs/a.md": "中身\n" });
    expect(secretScan(root, ["dir"], { pattern: fakeWord() })).toEqual({ status: 0, output: `${countLine(0)}\n` });
  }, TIMEOUT);

  it("既定の規則だけに当たる値で 1 回目が 1 を返しても、2 回目も打ち、件数の行を出す", () => {
    const root = makeTree({ "docs/token.md": `token ${fakeToken()}\n`, "docs/a.md": `名前 ${fakeWord()}\n` });
    const realWord = fakeWord();
    write(root, "docs/b.md", `名前 ${realWord}\n`);
    const result = secretScan(root, ["dir"], { pattern: realWord });
    expect(result.status).toBe(1);
    expect(result.output).toContain("leak-scan: 当たり github-pat");
    expect(result.output).toContain("leak-scan: 当たり nd-real-value");
    expect(result.output).toContain(countLine(1));
  }, TIMEOUT);

  it("範囲を読めないと 0 以外で終える", () => {
    const { root } = makeRepo({ "docs/a.md": "中身\n" }, "base");
    const result = secretScan(root, ["git", "--range", `${"0".repeat(40)}..HEAD`], { pattern: fakeWord() });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("leak-scan-secret: nd-real-value の件数を読めない");
  }, TIMEOUT);

  it.each([
    ["知らない対象", ["tree"]],
    ["git に木", ["git", "."]],
    ["dir に --range", ["dir", ".", "--range", "a..b"]],
    ["やめた対象 history", ["history", "."]],
    ["--count-only と --details", ["dir", ".", "--count-only", "--details"]],
    ["知らない引数", ["dir", ".", "--paths"]],
  ])("引数の誤り（%s）で 2", (_label, args) => {
    const root = makeTree({ "a.md": "中身\n" });
    const result = secretScan(root, args, { pattern: fakeWord() });
    expect(result.status).toBe(2);
    expect(result.output).toContain("leak-scan-secret: 使い方");
  });

  it("無い木はパスを出さずに 2", () => {
    const realWord = fakeWord();
    const root = makeTree({});
    const result = secretScan(root, ["dir", join(root, realWord)], { pattern: fakeWord() });
    expect(result).toEqual({ status: 2, output: "leak-scan-secret: 探す木のディレクトリが無い\n" });
  });

  it("秘密が空で必須でなければ、空のときの行を出して .gitleaks.toml だけで探し、件数の行を出さない", () => {
    const root = makeTree({ "docs/a.md": "中身\n" });
    expect(secretScan(root, ["dir"])).toEqual({ status: 0, output: `${EMPTY_SECRET_LINE}\n` });
    expect(secretScan(root, ["dir", "--count-only"])).toEqual({ status: 0, output: `${EMPTY_SECRET_LINE}\n` });
  }, TIMEOUT);

  it("秘密が空で必須なら探さずに 1", () => {
    const root = makeTree({ "docs/a.md": `アカウント ${fakeAccount()}\n` });
    expect(secretScan(root, ["dir"], { require: true })).toEqual({
      status: 1,
      output: "leak-scan-secret: 秘密 LEAK_CHECK_PATTERN が無い（必須にしている）\n",
    });
  });

  it.each([
    ["'''", (word: string) => `${word}'''`],
    ["改行", (word: string) => `${word}\n${word}`],
  ])("%s を含む秘密で 1 になり、秘密の値を出さない", (_label, make) => {
    const realWord = fakeWord();
    const root = makeTree({ "docs/a.md": "中身\n" });
    const result = secretScan(root, ["dir"], { pattern: make(realWord) });
    expect(result).toEqual({ status: 1, output: "leak-scan-secret: 秘密 LEAK_CHECK_PATTERN に ''' と改行を含めない\n" });
  });

  it("--count-only では、nd-real-value の当たりは件数だけを出し、既定の規則の当たりは今の形で出す", () => {
    const realWord = fakeWord();
    const { root } = makeRepo({ "docs/token.md": `token ${fakeToken()}\n`, [`docs/${realWord}.md`]: `名前 ${realWord}\n` }, "first");
    // dir は書き出した木を探す（.gitleaks.toml は既定の全体の許可を読まないので、作り物のリポジトリの .git/ の索引も探す）
    for (const args of [["dir", checkedOutTree(root), "--count-only"], ["git", "--count-only"]]) {
      const result = secretScan(root, args, { pattern: realWord, require: true });
      expect(result.status).toBe(1);
      expect(result.output).toContain("leak-scan: 当たり github-pat file-1:1");
      expect(result.output).not.toContain("nd-real-value file-");
      expect(result.output).toContain(countLine(1));
      expect(result.output).not.toContain(realWord);
    }
  }, TIMEOUT);

  it("探す木の中の .gitleaks.toml を読まず、チェックアウトの設定で探す", () => {
    // 探す木の .gitleaks.toml は規則を 1 つも持たない。読まれれば nd-factory の規則の当たりが消える
    const root = makeTree({ ".gitleaks.toml": 'title = "empty"\n', "docs/a.md": `アカウント ${fakeAccount()}\n` });
    const result = secretScan(root, ["dir"], { pattern: fakeWord() });
    expect(result.status).toBe(1);
    expect(result.output).toContain("leak-scan: 当たり nd-aws-account-id file-");
  }, TIMEOUT);

  it.each<[string, (realWord: string) => string, string, number]>([
    ["既定の規則", () => `token ${fakeToken()}`, "leak-scan: 当たり github-pat file-1:1", 0],
    [".gitleaks.toml", () => `アカウント ${fakeAccount()}`, "leak-scan: 当たり nd-aws-account-id file-1:1", 0],
    ["実際の値の規則", (realWord) => `名前 ${realWord}`, countLine(1), 1],
  ])("過去のコミットだけにある値を、範囲を渡さない git --count-only が%sで当てて 1 で終える", (_label, line, shown, count) => {
    const realWord = fakeWord();
    const { root } = addedAndRemoved({ "docs/a.md": `${line(realWord)}\n` });
    const tree = tempDir("secret-tree-");
    git(root, "checkout-index", "-a", `--prefix=${tree}/`);
    expect(secretScan(root, ["dir", tree, "--count-only"], { pattern: realWord, require: true }).status).toBe(0);
    const result = secretScan(root, ["git", "--count-only"], { pattern: realWord, require: true });
    expect(result.status).toBe(1);
    expect(result.output).toContain(shown);
    expect(result.output).toContain(countLine(count));
    expect(result.output.match(/当たり [a-z]/g) ?? []).toHaveLength(1 - count);
    expect(result.output).not.toContain(realWord);
  }, TIMEOUT);

  it("木の根に .gitleaksignore があると 2 で、件数を読めない行を出す", () => {
    const root = makeTree({ "docs/a.md": "中身\n", ".gitleaksignore": "x\n" });
    const result = secretScan(root, ["dir"], { pattern: fakeWord() });
    expect(result.status).toBe(2);
    expect(result.output).toContain("leak-scan-secret: nd-real-value の件数を読めない");
  }, TIMEOUT);

  describe("--count-only で、nd-real-value の探しの失敗を件数とは別の行で出す", () => {
    const FAILED_LINE = "leak-scan-secret: nd-real-value の探しが失敗した";
    /**
     * nd-real-value だけの設定で打たれたときだけ、当たり 1 件を報告に書いて 1 で終える偽の gitleaks。
     * warn が真なら、そのときに読めない対象を飛ばした警告も出す。ほかの設定では当たり無しで 0 で終える
     */
    const fakePath = (warn: boolean, realWord: string) => {
      const bin = tempDir("secret-fake-bin-");
      const body = [
        "#!/usr/bin/env bash",
        'report=""; config=""',
        'while (($# > 0)); do case "$1" in --report-path) report="$2"; shift 2 ;; --config) config="$2"; shift 2 ;; *) shift ;; esac; done',
        `if grep -qF 'id = "nd-real-value"' "$config" && ! grep -qF '[extend]' "$config"; then`,
        `  ${warn ? `printf '%s\\n' '${skipLine(`docs/${realWord}.md`)}' >&2` : ":"}`,
        `  printf '[{"RuleID":"nd-real-value","File":"docs/a.md","StartLine":1,"EndLine":1,"Commit":""}]' >"$report"`,
        "  exit 1",
        "fi",
        "printf '[]' >\"$report\"",
        "exit 0",
      ].join("\n");
      writeFileSync(join(bin, "gitleaks"), `${body}\n`, { mode: 0o755 });
      return `${bin}:${process.env.PATH ?? ""}`;
    };

    it("当たりと読み飛ばしが同時に起きると、件数の行と失敗の行の両方を出し、飛ばしたファイルの名前を出さない", () => {
      const realWord = fakeWord();
      const root = makeTree({ "docs/a.md": "中身\n" });
      const result = secretScan(root, ["dir", "--count-only"], { pattern: fakeWord(), path: fakePath(true, realWord) });
      expect(result.status).toBe(1);
      expect(result.output).toContain(countLine(1));
      expect(result.output).toContain(FAILED_LINE);
      expect(result.output).not.toContain(realWord);
    }, TIMEOUT);

    it("当たりだけなら、失敗の行を出さない", () => {
      const root = makeTree({ "docs/a.md": "中身\n" });
      const result = secretScan(root, ["dir", "--count-only"], { pattern: fakeWord(), path: fakePath(false, fakeWord()) });
      expect(result.status).toBe(1);
      expect(result.output).toContain(countLine(1));
      expect(result.output).not.toContain(FAILED_LINE);
    }, TIMEOUT);
  });

  it("当たり 2 件で 2 件の行を出す", () => {
    const realWord = fakeWord();
    const root = makeTree({ "docs/a.md": `名前 ${realWord}\n`, "docs/b.md": `名前 ${realWord}\n` });
    const result = secretScan(root, ["dir", "--count-only"], { pattern: realWord });
    expect(result.status).toBe(1);
    expect(result.output).toContain(countLine(2));
  }, TIMEOUT);

  it("--details では実際のファイルの名前を出し、無ければ file-<番号> に替える", () => {
    const realWord = fakeWord();
    const root = makeTree({ [`docs/${realWord}.md`]: "中身 nd-detail-marker\n" });
    const pattern = "nd-detail-marker";
    expect(secretScan(root, ["dir", "--details"], { pattern }).output).toContain(`docs/${realWord}.md`);
    const hidden = secretScan(root, ["dir"], { pattern });
    expect(hidden.status).toBe(1);
    expect(hidden.output).toContain("leak-scan: 当たり nd-real-value file-1:1");
    expect(hidden.output).not.toContain(realWord);
  }, TIMEOUT);

  describe("--count-only の出力が当たった場所によって変わらない", () => {
    // 既定の規則に当たる行を 1 つ置き、その行と、別のファイルの行に当たる作り物の正規表現で探す
    const repo = () => {
      const marks = { same: fakeWord(), other: fakeWord(), second: fakeWord() };
      const { root } = makeRepo(
        {
          "docs/token.md": `token ${fakeToken()} ${marks.same}\n`,
          "docs/other.md": `名前 ${marks.other}\n名前 ${marks.second}\n`,
        },
        "first",
      );
      return { root, marks };
    };
    // dir は書き出した木を探す（作り物のリポジトリの .git/ を探さない）
    const argsOf = (mode: "dir" | "git", root: string) =>
      mode === "dir" ? ["dir", checkedOutTree(root), "--count-only"] : ["git", "--count-only"];

    for (const mode of ["dir", "git"] as const) {
      it(`${mode} で、同じ行に当たる正規表現と別のファイルに当たる正規表現の出力が同じで、当たらなければ件数の行だけが違う`, () => {
        const { root, marks } = repo();
        const args = argsOf(mode, root);
        const a = secretScan(root, args, { pattern: marks.same });
        const b = secretScan(root, args, { pattern: marks.other });
        const c = secretScan(root, args, { pattern: fakeWord() });
        expect(a.status).toBe(1);
        expect(a).toEqual(b);
        expect(c.status).toBe(1);
        expect(c.output.replace(countLine(0), countLine(1))).toBe(a.output);
        expect(c.output).not.toBe(a.output);
      }, TIMEOUT);

      it(`${mode} で、2 件が同じ行に在っても別のファイルに在っても出力が同じ`, () => {
        const { root, marks } = repo();
        const args = argsOf(mode, root);
        const sameLine = secretScan(root, args, { pattern: `${marks.same}|ghp_` });
        const otherFile = secretScan(root, args, { pattern: `${marks.other}|${marks.second}` });
        expect(sameLine.output).toContain(countLine(2));
        expect(sameLine).toEqual(otherFile);
      }, TIMEOUT);
    }
  });
});
