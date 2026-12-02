import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  ND_CONFIG,
  DEFAULT_CONFIG,
  TIMEOUT,
  tempDir,
  pick,
  lower,
  fakeWord,
  fakeToken,
  git,
  commitAll,
  makeRepo,
  scan,
  shownText,
  rulesByFile,
  which,
  fakePath,
  wrappedGitleaksPath,
  UNSEARCHED_MESSAGE,
  HISTORY_MESSAGE,
  forkRepo,
  countLine,
  secretScan,
  nul,
  elf,
  tokenLine,
  writeBytes,
  treeOf,
  addedAndRemoved,
  step,
  gitScan,
  hits,
  places,
  defaultWith,
} from "./support/leak-scan.ts";

// 履歴のバイナリと、読み終えたことの確かめの結合テスト（tools/checks/leak-scan.sh）。
// 漏れの検査の結合テスト（tools/test/leak-scan*.integration.test.ts）のうち、履歴のバイナリと読み終えたことの確かめの
// `describe` を持つ。
// gitleaks の実行ファイルを PATH から起こす（support/leak-scan.ts の beforeAll が確かめる）。
// 当てる値はすべて実行の時に生成した架空の値で、ソースには組み立ての手順だけを書く

/**
 * 既定の規則 `generic-api-key` の除外の語（stopwords。小文字に直した値に含むと外す）を作れない文字だけの値。
 * 母音・y・h・m・t・v・x・0 を除く（`html`・`md5`・`vpn`・`xxxxxx`・`000000` などを作らない）。
 * 英数のすべての文字から選ぶと、40 字で 1% ほどが除外の語を含んで当たらない
 */
const genericSecret = (length: number) => pick("BCDFGJKLNPQRSWZbcdfgjklnpqrswz123456789", length);

describe("履歴のバイナリと読み終えたことの確かめ（#98 の 2・4）", () => {
  it("NUL を含むファイル・ELF の頭・-diff を付けたファイルの、途中のコミットの値が当たる", () => {
    const { root, base } = forkRepo();
    const added = step(root, { nulfile: nul(tokenLine()), e: elf(tokenLine()), "t.dat": tokenLine(), ".gitattributes": "t.dat -diff\n" });
    step(root, { nulfile: null, e: null, "t.dat": null, ".gitattributes": null });
    const result = gitScan(root, DEFAULT_CONFIG, base);
    expect(result.status).toBe(1);
    expect(hits(result)).toEqual([
      ["github-pat", "e", added],
      ["github-pat", "nulfile", added],
      ["github-pat", "t.dat", added],
    ]);
  }, TIMEOUT);

  it("要求の事象 2 の blob.bin が、履歴と今の木で元のパスで当たる", () => {
    const secret = `aws_secret_access_key = "${genericSecret(40)}"\n`;
    const files = { "text.txt": secret, "blob.bin": nul(secret) };
    const { root, base, added } = addedAndRemoved(files);
    expect(hits(gitScan(root, DEFAULT_CONFIG, base))).toEqual([
      ["generic-api-key", "blob.bin", added],
      ["generic-api-key", "text.txt", added],
    ]);
    expect(rulesByFile(scan(treeOf(files), ["dir", DEFAULT_CONFIG]).findings)["blob.bin"]).toEqual(["generic-api-key"]);
  }, TIMEOUT);

  it("同じ行の 2 つの秘密は 2 件、バイナリに足した 1 つの秘密は 1 件", () => {
    const { root, base } = forkRepo();
    step(root, { one: nul(tokenLine()), two: nul(`${fakeToken()} ${fakeToken()}\n`) });
    expect(gitScan(root, DEFAULT_CONFIG, base).findings.map((f) => f.File).sort()).toEqual(["one", "two", "two"]);
  }, TIMEOUT);

  it.each(["a.dat", "a.bin"])("旧い値の残る %s の別の行を変えるコミットは当たらず、足したコミットだけが当たる", (name) => {
    const token = fakeToken();
    const { root, base } = forkRepo();
    const added = step(root, { [name]: nul(`token ${token}\nfirst\n`) });
    step(root, { [name]: nul(`token ${token}\nsecond\n`) });
    expect(gitScan(root, DEFAULT_CONFIG, added).status).toBe(0);
    expect(hits(gitScan(root, DEFAULT_CONFIG, base))).toEqual([["github-pat", name, added]]);
    const config = defaultWith(
      `[[rules]]\nid = "github-pat"\n[[rules.allowlists]]\ncondition = "AND"\ncommits = ["${added}"]\nregexes = ['''${token}''']\n`,
    );
    expect(gitScan(root, config).status).toBe(0);
  }, TIMEOUT);

  it.each(["a.dat", "a.bin"])("元のコミットを条件にする許可が、%s の写しの探しにも効く", (name) => {
    const token = fakeToken();
    const { root, base } = forkRepo();
    const x = step(root, { [name]: nul(`token ${token}\n`) });
    step(root, { [name]: null });
    const y = step(root, { [name]: nul(`token ${token}\n`) });
    const config = defaultWith(
      `[[rules]]\nid = "github-pat"\n[[rules.allowlists]]\ncondition = "AND"\ncommits = ["${x}"]\nregexes = ['''${token}''']\n`,
    );
    expect(hits(gitScan(root, config, base))).toEqual([["github-pat", name, y]]);
    expect(scan(root, ["git", config, "--range", `${base}..${x}`]).status).toBe(0);
  }, TIMEOUT);

  const pairRule = `[[rules]]\nid = "nd-test-pair"\ndescription = "隣り合う 2 行"\nregex = '''nd-first-half\\nnd-second-half'''\n`;

  it.each(["a.dat", "a.bin"])("%s で、行を足して成立する秘密と、行の削除だけで成立する秘密が当たる", (name) => {
    const config = defaultWith(pairRule);
    const { root, base } = forkRepo();
    step(root, { [name]: nul("nd-first-half\n") });
    const completed = step(root, { [name]: nul("nd-first-half\nnd-second-half\n") });
    step(root, { [name]: null });
    expect(hits(gitScan(root, config, base))).toEqual([["nd-test-pair", name, completed]]);

    const other = forkRepo();
    step(other.root, { [name]: nul("nd-first-half\nbetween\nnd-second-half\n") });
    const joined = step(other.root, { [name]: nul("nd-first-half\nnd-second-half\n") });
    step(other.root, { [name]: null });
    expect(hits(gitScan(other.root, config, other.base))).toEqual([["nd-test-pair", name, joined]]);

    const old = forkRepo();
    const before = step(old.root, { [name]: nul("nd-first-half\nnd-second-half\nextra\n") });
    step(old.root, { [name]: nul("nd-first-half\nnd-second-half\n") });
    expect(gitScan(old.root, config, before).status).toBe(0);
  }, TIMEOUT);

  it.each(["a.dat", "a.bin"])("%s の真ん中の版にだけある値が当たる", (name) => {
    const { root, base } = forkRepo();
    step(root, { [name]: nul("one\n") });
    const middle = step(root, { [name]: nul(`one\n${tokenLine()}`) });
    step(root, { [name]: nul("one\n") });
    expect(hits(gitScan(root, DEFAULT_CONFIG, base))).toEqual([["github-pat", name, middle]]);
  }, TIMEOUT);

  it("途中のコミットの .gitattributes だけが付ける -diff も、そのコミットの属性で読む", () => {
    const config = defaultWith(pairRule);
    const { root, base } = forkRepo();
    step(root, { "t.txt": "nd-first-half\n" });
    const marked = step(root, { "t.txt": "nd-first-half\nnd-second-half\n", ".gitattributes": "t.txt -diff\n" });
    step(root, { "t.txt": null, ".gitattributes": null });
    expect(hits(gitScan(root, config, base))).toEqual([["nd-test-pair", "t.txt", marked]]);
  }, TIMEOUT);

  it("サブモジュールを同じパスのバイナリに置き換えたコミットを探せる", () => {
    for (const [body, status] of [[nul("x\n"), 0], [nul(tokenLine()), 1]] as const) {
      const { root, head } = makeRepo({ "a.md": "中身\n" }, "first");
      git(root, "update-index", "--add", "--cacheinfo", `160000,${head},sub`);
      git(root, "commit", "-q", "-m", "sub");
      const base = git(root, "rev-parse", "HEAD");
      git(root, "rm", "-q", "--cached", "sub");
      writeBytes(root, "sub", body);
      const replaced = commitAll(root, "replace");
      const result = gitScan(root, DEFAULT_CONFIG, base);
      expect(result.status).toBe(status);
      expect(result.findings.map((f) => f.Commit)).toEqual(status === 0 ? [] : [replaced]);
    }
  }, TIMEOUT);

  /** 空白と日本語の名前・引用が要る名前・名前の変更・マージ・モードだけの変更・空のファイルを持つ秘密の無い範囲 */
  function variedRepo(): { root: string; base: string } {
    const { root, head: base } = makeRepo({ "空白 と 日本語.md": "一\n", "q\"uote.md": "一\n", "old.md": "中身\n", "run.sh": "echo\n" }, "base");
    git(root, "checkout", "-q", "-b", "side");
    step(root, { "side.md": "side\n", "空白 と 日本語.md": "二\n", "q\"uote.md": "二\n", "empty": "" });
    git(root, "checkout", "-q", "main");
    git(root, "mv", "old.md", "new.md");
    chmodSync(join(root, "run.sh"), 0o755);
    step(root, { "main.md": "no newline" });
    git(root, "merge", "-q", "--no-ff", "--no-commit", "side");
    step(root, { "merged.md": "merged\n", "main.md": "changed" });
    return { root, base };
  }

  it("いろいろな形の変更を含む秘密の無い範囲は 0 で、目印は出力にも報告にも出ない", () => {
    const { root, base } = variedRepo();
    for (const config of [ND_CONFIG, DEFAULT_CONFIG]) {
      const result = gitScan(root, config, base);
      expect(result.status).toBe(0);
      expect(result.findings).toEqual([]);
      expect(shownText(result)).not.toContain("leak-scan-marker");
      expect(result.output).not.toContain("leaks found");
    }
    expect(gitScan(root, ND_CONFIG).status).toBe(0);
  }, TIMEOUT);

  it("利用者の Git の設定が色と見出しの形を変えても探せる", () => {
    const { root, base } = variedRepo();
    const globalConfig = join(tempDir("leak-gitconfig-"), "config");
    writeFileSync(globalConfig, "[color]\n\tui = always\n\tdiff = always\n[diff]\n\tnoprefix = true\n");
    const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig };
    expect(gitScan(root, ND_CONFIG, base, { env }).status).toBe(0);
    const added = step(root, { "t.md": `x\n${tokenLine()}`, "t.bin": tokenLine() });
    expect(places(gitScan(root, DEFAULT_CONFIG, base, { env }))).toEqual([
      ["github-pat", "t.bin", 1],
      ["github-pat", "t.md", 2],
    ]);
    expect(gitScan(root, DEFAULT_CONFIG, base, { env }).findings.map((f) => f.Commit)).toEqual([added, added]);
  }, TIMEOUT);

  it("渡した設定のファイルを変えるコミットは、その差分を探さず、失敗にもしない", () => {
    const { root, base } = forkRepo();
    step(root, { ".gitleaks.toml": `${readFileSync(ND_CONFIG, "utf8")}\n# ${"arn:aws:s3"}:::nd-${lower(10)}\n` });
    const result = gitScan(root, join(root, ".gitleaks.toml"), base);
    expect(result.status).toBe(0);
    expect(result.findings).toEqual([]);
  }, TIMEOUT);

  /** `log -p` の出力か終了コードを壊す偽の git */
  const fakeGit = (filter: string, status = "$?") => {
    const real = which("git");
    return fakePath("git", [
      "#!/usr/bin/env bash",
      `if [[ " $* " == *" log "* && " $* " == *" -p "* ]]; then`,
      `  "${real}" "$@" | ${filter}`,
      `  exit ${status}`,
      "fi",
      `exec "${real}" "$@"`,
    ]);
  };

  it.each([
    ["パッチから 1 つのファイルの差分を丸ごと除く", "awk '/^diff --git /{skip = index($0, \"b.md\") > 0} /^commit /{skip = 0} !skip'", "0"],
    ["hunk の行の数を多くする", "sed 's/^@@ -0,0 +1 @@/@@ -0,0 +1,9 @@/'", "0"],
    ["内部の git log が途中で 0 以外", "cat", "3"],
  ])("%s と、当たりが無くても履歴の固定の行で 1", (_label, filter, status) => {
    const { root, base } = forkRepo();
    step(root, { "a.md": "一\n", "b.md": "二\n" });
    expect(gitScan(root, ND_CONFIG, base).status).toBe(0);
    const result = gitScan(root, ND_CONFIG, base, { paths: false, env: { ...process.env, PATH: fakeGit(filter, status) } });
    expect(result.status).toBe(1);
    expect(result.findings).toEqual([]);
    expect(result.output).toContain(HISTORY_MESSAGE);
    expect(result.output).not.toContain("b.md");
  }, TIMEOUT);

  /**
   * `cat-file --batch` が bad の blob で失敗する偽の git。失敗したプロセスはその後の要求にも答えないので、
   * 後の blob を読めるのは、読み手を作り直したときだけになる
   */
  const brokenBlobGit = (bad: string) =>
    fakePath("git", [
      "#!/usr/bin/env python3",
      "import os, subprocess, sys",
      `real = ${JSON.stringify(which("git"))}`,
      'if sys.argv[1:] != ["cat-file", "--batch"]:',
      "    os.execv(real, [real, *sys.argv[1:]])",
      "broken = False",
      "for line in sys.stdin.buffer:",
      `    broken = broken or line.strip() == b"${bad}"`,
      '    answer = line.strip() + b" missing\\n" if broken else subprocess.run([real, *sys.argv[1:]], input=line, capture_output=True, check=True).stdout',
      "    sys.stdout.buffer.write(answer)",
      "    sys.stdout.buffer.flush()",
    ]);

  it("変更後の blob を読めなければ、その対象は中を探さず、読み手を作り直して後の対象を探し、履歴の固定の行で 1", () => {
    const { root, base } = forkRepo();
    const added = step(root, { "a.gz": gzipSync(tokenLine()), "b.gz": gzipSync(tokenLine()) });
    const env = { ...process.env, PATH: brokenBlobGit(git(root, "rev-parse", `${added}:a.gz`)) };
    const result = gitScan(root, DEFAULT_CONFIG, base, { env });
    expect(result.status).toBe(1);
    expect(result.output).toContain(HISTORY_MESSAGE);
    expect(hits(result)).toEqual([["github-pat", "b.gz!b", added]]);
  }, TIMEOUT);

  it("変更前の blob を読めなければ、変更後の blob の当たりを帰属させずに出し、読み手を作り直して後の対象を探し、履歴の固定の行で 1", () => {
    const token = fakeToken();
    const { root } = forkRepo();
    const added = step(root, { "a.dat": nul(`token ${token}\nfirst\n`) });
    const changed = step(root, { "a.dat": nul(`token ${token}\nsecond\n`), "b.gz": gzipSync(tokenLine()) });
    const env = { ...process.env, PATH: brokenBlobGit(git(root, "rev-parse", `${added}:a.dat`)) };
    const result = gitScan(root, DEFAULT_CONFIG, added, { env });
    expect(result.status).toBe(1);
    expect(result.output).toContain(HISTORY_MESSAGE);
    expect(hits(result)).toEqual([
      ["github-pat", "a.dat", changed],
      ["github-pat", "b.gz!b", changed],
    ]);
  }, TIMEOUT);

  const dropMarker = (tag: string, select: string) =>
    `[[ "$tag" == ${tag} ]] && jq '([.[] | select(.RuleID == "leak-scan-marker"${select})] | first) as $one | map(select(. != $one))' "$report" >"$report.t" && mv "$report.t" "$report"`;

  it.each([
    ["1 回目の目印を 1 件除く", dropMarker("1", "")],
    ["写しの目印を 1 件除く", dropMarker("2", "")],
    ["写しが command aborted", `[[ "$tag" == 2 ]] && echo "4:08PM DBG command aborted: x" >&2`],
    ["写しの報告が無い", '[[ "$tag" == 2 ]] && rm -f "$report"'],
  ])("%s と、履歴の固定の行だけを出して 1", (_label, line) => {
    const { root, base } = forkRepo();
    step(root, { "a.md": "一\n", n: nul("x\n"), "z.bin": "y\n" });
    expect(gitScan(root, DEFAULT_CONFIG, base).status).toBe(0);
    const result = gitScan(root, DEFAULT_CONFIG, base, { env: { ...process.env, PATH: wrappedGitleaksPath([line]) } });
    expect(result.status).toBe(1);
    expect(result.findings).toEqual([]);
    expect(result.output).toContain(HISTORY_MESSAGE);
    expect(result.output).not.toContain(UNSEARCHED_MESSAGE);
  }, TIMEOUT);

  it("同じ写しのパスの 2 つの対象で、片方の目印だけを除くと 1", () => {
    const { root, base } = forkRepo();
    step(root, { "a.bin": "一\n" });
    step(root, { "a.bin": "二\n" });
    const result = gitScan(root, DEFAULT_CONFIG, base, { env: { ...process.env, PATH: wrappedGitleaksPath([dropMarker("2", "")]) } });
    expect(result.status).toBe(1);
    expect(result.output).toContain(HISTORY_MESSAGE);
  }, TIMEOUT);

  it("マージのコミットは親ごとに目印を確かめる", () => {
    const { root, head: base } = makeRepo({ "a.md": "一\n二\n三\n四\n五\n" }, "base");
    git(root, "checkout", "-q", "-b", "side");
    const side = step(root, { "a.md": "side\n二\n三\n四\n五\n" });
    git(root, "checkout", "-q", "main");
    step(root, { "a.md": "一\n二\n三\n四\nmain\n" });
    git(root, "merge", "-q", "--no-ff", "-m", "merge", "side");
    expect(gitScan(root, ND_CONFIG, base).status).toBe(0);
    const drop = `[[ "$tag" == 1 ]] && jq 'map(select((.Match | contains("-${side}-")) | not))' "$report" >"$report.t" && mv "$report.t" "$report"`;
    const result = gitScan(root, ND_CONFIG, base, { env: { ...process.env, PATH: wrappedGitleaksPath([drop]) } });
    expect(result.status).toBe(1);
    expect(result.output).toContain(HISTORY_MESSAGE);
  }, TIMEOUT);

  it("別のコミットの全体の許可の行を、除外の根拠にしない", () => {
    const { root, base } = forkRepo();
    const a = step(root, { "a.md": "一\n" });
    const b = step(root, { "a.md": "二\n" });
    for (const line of [`commit=${a} path=a.md`, "path=a.md"]) {
      const after = [
        '[[ "$tag" == 1 ]] && {',
        `  jq 'map(select(.Commit != "${b}"))' "$report" >"$report.t" && mv "$report.t" "$report"`,
        `  echo "4:08PM TRC skipping file: global allowlist ${line}" >&2`,
        "}",
      ];
      const result = gitScan(root, ND_CONFIG, base, { env: { ...process.env, PATH: wrappedGitleaksPath(after) } });
      expect(result.status).toBe(1);
      expect(result.output).toContain(HISTORY_MESSAGE);
    }
  }, TIMEOUT);

  it("非公開の探しの --count-only は、当たりと履歴の失敗が同時なら失敗の行も出す", () => {
    const realWord = fakeWord();
    const { root, base } = forkRepo();
    step(root, { "a.md": `名前 ${realWord}\n`, n: nul("x\n") });
    const path = wrappedGitleaksPath(['[[ "$tag" == 2 ]] && rm -f "$report"']);
    const result = secretScan(root, ["git", "--range", `${base}..HEAD`, "--count-only"], { pattern: realWord, path });
    expect(result.status).toBe(1);
    expect(result.output).toContain(countLine(1));
    expect(result.output).toContain("leak-scan-secret: nd-real-value の探しが失敗した");
  }, TIMEOUT);
});
