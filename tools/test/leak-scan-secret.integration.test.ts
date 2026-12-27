import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { write } from "./support/temp-tree.ts";
import {
  ROOT,
  TIMEOUT,
  tempDir,
  makeTree,
  hex,
  fakeAccount,
  fakeWord,
  addedAndRemoved,
  fakeToken,
  git,
  commitAll,
  makeRepo,
  overlayConfig,
  scan,
  rulesByFile,
  listOutput,
  skipLine,
  forkRepo,
  countLine,
  secretScan,
  type RunResult,
} from "./support/leak-scan.ts";

// 木と履歴の取り出し（tools/checks/export-tree.sh）と、秘密を使う探し（tools/checks/leak-scan-secret.sh）の結合テスト。
// 漏れの検査の結合テスト（tools/test/leak-scan*.integration.test.ts）のうち、取り出しの 2 つの `describe` と、
// 秘密を使う探しと取り出した木と履歴の探しの 2 つの `describe` を持つ。
// gitleaks の実行ファイルを PATH から起こす（support/leak-scan.ts の beforeAll が確かめる）。
// 当てる値はすべて実行の時に生成した架空の値で、ソースには組み立ての手順だけを書く

const EXPORT_SCRIPT = join(ROOT, "tools", "checks", "export-tree.sh");

/**
 * `export-tree.sh` を子のプロセスで打ち、標準出力と標準エラーを合わせて返す。
 * 引数は木の取り出し・履歴の取り出し・照らすだけの 2 つ（`--verify`・`--verify-history`）のどれか。
 * `tmp` を渡せば、スクリプトの作業のディレクトリをそこに作らせる（残らないことを確かめるため）。
 * `umask` を渡せば、その umask で打つ（書いたファイルの権限が umask によらないことを確かめるため）
 */
function exportTree(cwd: string, args: string[], { tmp, umask }: { tmp?: string; umask?: string } = {}): RunResult {
  const command = umask === undefined ? [EXPORT_SCRIPT, ...args] : ["-c", `umask ${umask} && exec bash "$0" "$@"`, EXPORT_SCRIPT, ...args];
  const result = spawnSync("bash", command, {
    cwd,
    encoding: "utf8",
    env: tmp === undefined ? process.env : { ...process.env, TMPDIR: tmp },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** blob のバイト列（属性による加工なし） */
function blobOf(root: string, object: string): Buffer {
  const result = spawnSync("git", ["cat-file", "blob", object], { cwd: root });
  if (result.status !== 0) throw new Error(`git cat-file blob ${object} が失敗した`);
  return result.stdout;
}

/** 木のファイルの項目（モード 100644・100755・120000）のパスと blob */
function fileEntries(root: string, commit: string): { path: string; sha: string }[] {
  return git(root, "ls-tree", "-r", "-z", "--full-tree", commit)
    .split("\0")
    .filter((line) => line !== "")
    .map((line) => {
      const [meta = "", path = ""] = line.split("\t");
      const [mode = "", , sha = ""] = meta.split(" ");
      return { mode, path, sha };
    })
    .filter((entry) => ["100644", "100755", "120000"].includes(entry.mode))
    .map(({ path, sha }) => ({ path, sha }));
}

/** `input` を `git mktree` に渡して木を作り、その名前を返す（失敗なら投げる） */
function mktree(root: string, input: string, ...options: string[]): string {
  const tree = spawnSync("git", ["mktree", ...options], { cwd: root, input, encoding: "utf8" });
  if (tree.status !== 0) throw new Error("git mktree が失敗した");
  return tree.stdout.trim();
}

/** `git mktree` で 1 つの項目を持つ木を作り、`dir` の下に置いたコミットを作る（git の作業ツリーでは作れないパスのため） */
function commitCraftedTree(root: string, dir: string, name: string, parent?: string): string {
  const blob = storeBlob(root, "");
  const inner = mktree(root, `100644 blob ${blob}\t${name}\n`);
  const outer = mktree(root, `040000 tree ${inner}\t${dir}\n`);
  return commitTree(root, outer, "crafted", parent);
}

/** 木 `tree` を `message` でコミットにし（`parent` があれば親にする）、その名前を返す */
function commitTree(root: string, tree: string, message: string, parent?: string): string {
  return git(root, "commit-tree", tree, ...(parent === undefined ? [] : ["-p", parent]), "-m", message);
}

/** 倉庫に無い blob の名前（`git cat-file blob` が失敗する） */
function missingBlob(): string {
  return hex(40);
}

/**
 * `git mktree --missing` で根に `entries`（名前と blob）だけを置いた木を作り、コミットにする。
 * 倉庫に無い blob も置ける（blob を書く手順の失敗を起こすため）
 */
function commitFlatTree(root: string, entries: [name: string, blob: string, mode?: string][], parent?: string): string {
  const input = entries.map(([name, blob, mode = "100644"]) => `${mode} blob ${blob}\t${name}\n`).join("");
  const tree = mktree(root, input, "--missing");
  return commitTree(root, tree, "flat", parent);
}

/** 中身を blob として倉庫に書き、名前を返す */
function storeBlob(root: string, body: string): string {
  const result = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: body, encoding: "utf8" });
  if (result.status !== 0) throw new Error("git hash-object が失敗した");
  return result.stdout.trim();
}

describe("木の取り出し（export-tree.sh）", () => {
  it("属性で中身を変える .gitattributes を持つコミットを、ファイルの数と blob のバイト列のまま取り出す", () => {
    const { root, head } = makeRepo(
      {
        ".gitattributes": "* export-ignore\nsubst.txt export-subst\ncrlf.txt text eol=crlf\nident.txt ident\n",
        "subst.txt": "版 $Format:%H$\n",
        "crlf.txt": "一\n二\n",
        "ident.txt": "$Id$\n",
        "docs/a.md": "中身\n",
      },
      "attributes",
    );
    const out = join(tempDir("export-out-"), "tree");
    const result = exportTree(root, [head, out]);
    expect(result).toEqual({ status: 0, output: "" });
    const entries = fileEntries(root, head);
    expect(listOutput(out)).toEqual({ files: entries.map((entry) => entry.path).sort(), others: 0 });
    for (const entry of entries) expect(readFileSync(join(out, entry.path))).toEqual(blobOf(root, entry.sha));
  }, TIMEOUT);

  it("出力先が無ければ作り、空のディレクトリを渡しても取り出す", () => {
    const { root, head } = makeRepo({ "a.md": "中身\n" }, "first");
    expect(exportTree(root, [head, join(tempDir("export-out-"), "new", "tree")]).status).toBe(0);
    expect(exportTree(root, [head, tempDir("export-empty-")]).status).toBe(0);
  }, TIMEOUT);

  it("空でない出力先・ファイルの出力先・読めないコミットで 2", () => {
    const { root, head } = makeRepo({ "a.md": "中身\n" }, "first");
    const full = makeTree({ "x.md": "x\n" });
    expect(exportTree(root, [head, full])).toEqual({ status: 2, output: "export-tree: 出力先が空のディレクトリでない\n" });
    expect(exportTree(root, [head, join(full, "x.md")]).status).toBe(2);
    expect(exportTree(root, ["0".repeat(40), join(tempDir("export-out-"), "tree")])).toEqual({
      status: 2,
      output: "export-tree: コミットを読めない\n",
    });
    expect(exportTree(root, [head]).output).toContain("使い方");
  }, TIMEOUT);

  it("export-ignore を付けたファイルにだけ置いた作り物の値が、取り出した木の探しで当たる", () => {
    const realWord = fakeWord();
    const { root, head } = makeRepo(
      { ".gitattributes": "docs/hidden.md export-ignore\n", "docs/hidden.md": `名前 ${realWord}\n`, "docs/a.md": "中身\n" },
      "hidden",
    );
    const out = join(tempDir("export-out-"), "tree");
    expect(exportTree(root, [head, out]).status).toBe(0);
    const result = scan(out, ["dir", overlayConfig(realWord)]);
    expect(result.status).toBe(1);
    expect(rulesByFile(result.findings)).toEqual({ "docs/hidden.md": ["nd-real-value"] });
  }, TIMEOUT);

  it("シンボリックリンクはリンク先の文字列を中身とする普通のファイルになり、サブモジュールは書かない", () => {
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    symlinkSync("../../outside", join(root, "link"));
    git(root, "add", "link");
    git(root, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
    // 作業ツリーにサブモジュールが無いので、git add -A を打たずに索引のままコミットする
    git(root, "commit", "-q", "-m", "link and submodule");
    const head = git(root, "rev-parse", "HEAD");
    expect(git(root, "ls-tree", head, "sub")).toContain("160000 commit");
    const out = join(tempDir("export-out-"), "tree");
    expect(exportTree(root, [head, out]).status).toBe(0);
    expect(listOutput(out)).toEqual({ files: ["a.md", "link"], others: 0 });
    expect(readFileSync(join(out, "link"), "utf8")).toBe("../../outside");
    expect(lstatSync(join(out, "link")).mode & 0o777).toBe(0o644);
  }, TIMEOUT);

  it("実行できるファイル（100755）も、深い階層のファイルも、中身のまま umask によらず 0644 の普通のファイルとして書く", () => {
    const { root } = makeRepo({ "run.sh": "#!/bin/sh\necho 一\n", "a/b/c/d.md": "深い\n" }, "first");
    chmodSync(join(root, "run.sh"), 0o755);
    const head = commitAll(root, "exec");
    expect(git(root, "ls-tree", head, "run.sh")).toContain("100755 blob");
    const out = join(tempDir("export-out-"), "tree");
    expect(exportTree(root, [head, out], { umask: "077" })).toEqual({ status: 0, output: "" });
    expect(listOutput(out)).toEqual({ files: ["a/b/c/d.md", "run.sh"], others: 0 });
    expect(readFileSync(join(out, "run.sh"), "utf8")).toBe("#!/bin/sh\necho 一\n");
    expect(readFileSync(join(out, "a", "b", "c", "d.md"), "utf8")).toBe("深い\n");
    for (const file of ["run.sh", "a/b/c/d.md"]) expect(lstatSync(join(out, file)).mode & 0o777).toBe(0o644);
  }, TIMEOUT);

  it("倉庫に無い blob の項目で、その項目の番号を示す「木を書き出せない」の 1 になり、診断と作業のディレクトリを残さない", () => {
    const realWord = fakeWord();
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    const commit = commitFlatTree(root, [
      ["a.md", storeBlob(root, "中身\n")],
      [`${realWord}.md`, missingBlob()],
      ["z.md", storeBlob(root, "後\n")],
    ]);
    const tmp = tempDir("export-tmp-");
    const result = exportTree(root, [commit, join(tempDir("export-out-"), "tree")], { tmp });
    expect(result).toEqual({ status: 1, output: "export-tree: 木を書き出せない（2 番目）\n" });
    expect(readdirSync(tmp)).toEqual([]);
  }, TIMEOUT);

  it.each([[".."], [".git"], [".GIT"]])("%s の部分を持つ項目の木で 1 になり、項目のパスを出さない", (name) => {
    const realWord = fakeWord();
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    const commit = commitCraftedTree(root, realWord, name);
    const result = exportTree(root, [commit, join(tempDir("export-out-"), "tree")]);
    expect(result).toEqual({ status: 1, output: "export-tree: 木に取り出せない項目がある（1 番目）\n" });
  }, TIMEOUT);

  // root は権限によらず書けるので、mkdir -p を失敗させられない
  it.skipIf(process.getuid?.() === 0)("書けない出力先で 1 になり、作り物の値と診断を出さず、作業のディレクトリを残さない", () => {
    const realWord = fakeWord();
    const { root, head } = makeRepo({ [`${realWord}/a.md`]: "中身\n" }, "first");
    const out = tempDir("export-ro-");
    const tmp = tempDir("export-tmp-");
    chmodSync(out, 0o555);
    try {
      const result = exportTree(root, [head, out], { tmp });
      expect(result).toEqual({ status: 1, output: "export-tree: 木を書き出せない（1 番目）\n" });
      expect(readdirSync(tmp)).toEqual([]);
    } finally {
      chmodSync(out, 0o755);
    }
  }, TIMEOUT);

  describe("--verify", () => {
    const exported = () => {
      const { root, head } = makeRepo({ "a.md": "中身\n", "docs/b.md": "別の中身\n" }, "first");
      const out = join(tempDir("export-out-"), "tree");
      expect(exportTree(root, [head, out]).status).toBe(0);
      return { root, head, out };
    };

    it("取り出したままの出力先で 0", () => {
      const { root, head, out } = exported();
      expect(exportTree(root, ["--verify", head, out])).toEqual({ status: 0, output: "" });
    }, TIMEOUT);

    it.each<[string, (out: string) => void]>([
      ["ファイルを 1 つ消す", (out) => rmSync(join(out, "docs", "b.md"))],
      ["中身を 1 バイト替える", (out) => writeFileSync(join(out, "a.md"), "中身!")],
      ["ファイルを 1 つ足す", (out) => writeFileSync(join(out, "c.md"), "足した\n")],
      ["シンボリックリンクを足す", (out) => symlinkSync("a.md", join(out, "link"))],
    ])("%s と 1", (_label, breakOutput) => {
      const { root, head, out } = exported();
      breakOutput(out);
      expect(exportTree(root, ["--verify", head, out])).toEqual({
        status: 1,
        output: "export-tree: 取り出した木が元の木と一致しない\n",
      });
    }, TIMEOUT);
  });
});

/** NUL を含み、作り物の値を中に持つバイト列 */
function binaryWith(word: string): Buffer {
  return Buffer.concat([Buffer.from([0x89, 0x00, 0x01, 0x02]), Buffer.from(`name=${word}`), Buffer.from([0x00, 0xff, 0x0a])]);
}

describe("履歴の取り出し（export-tree.sh --history）", () => {
  it("途中のコミットで足して後で消したパスの名前と、NUL を含むファイルの中身を書く", () => {
    const realWord = fakeWord();
    const { root, base } = forkRepo();
    write(root, `docs/${realWord}.md`, "中身\n");
    write(root, `${realWord}-dir/a.md`, "中身\n");
    writeFileSync(join(root, "bin.dat"), binaryWith(realWord));
    commitAll(root, "add");
    rmSync(join(root, "docs"), { recursive: true });
    rmSync(join(root, `${realWord}-dir`), { recursive: true });
    rmSync(join(root, "bin.dat"));
    write(root, "keep.md", "残す\n");
    const head = commitAll(root, "remove");
    const out = join(tempDir("history-out-"), "history");
    const result = exportTree(root, ["--history", base, head, out]);
    expect(result).toEqual({ status: 0, output: "" });
    const { files, others } = listOutput(out);
    expect(others).toBe(0);
    const paths = files.filter((file) => file.startsWith("paths/")).map((file) => readFileSync(join(out, file), "utf8"));
    expect(paths.sort()).toEqual(["keep.md", "bin.dat", `${realWord}-dir/a.md`, `docs/${realWord}.md`, "bin.dat", `${realWord}-dir/a.md`, `docs/${realWord}.md`].sort());
    expect(readFileSync(join(out, "layers", "1", "bin.dat"))).toEqual(binaryWith(realWord));
    expect(readFileSync(join(out, "binary-text", "1", "bin.dat"), "latin1")).toBe(`\x89\n\n\nname=${realWord}\n\xff\n`);
    expect(files.filter((file) => file.startsWith("binary-text/"))).toEqual(["binary-text/1/bin.dat"]);
  }, TIMEOUT);

  it("範囲の中のマージのコミットの差も読む", () => {
    const { root, base } = forkRepo();
    git(root, "checkout", "-q", "-b", "side");
    write(root, "side.md", "枝\n");
    commitAll(root, "side");
    git(root, "checkout", "-q", "main");
    write(root, "main.md", "主\n");
    commitAll(root, "main");
    git(root, "merge", "-q", "--no-ff", "--no-commit", "side");
    write(root, "merge-only.md", "マージでだけ足した\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "merge");
    const head = git(root, "rev-parse", "HEAD");
    write(root, "x.md", "x\n");
    rmSync(join(root, "merge-only.md"));
    const tip = commitAll(root, "remove");
    const out = join(tempDir("history-out-"), "history");
    expect(exportTree(root, ["--history", base, tip, out]).status).toBe(0);
    expect(readFileSync(join(out, "layers", "1", "merge-only.md"), "utf8")).toBe("マージでだけ足した\n");
    expect(head).not.toBe(tip);
  }, TIMEOUT);

  it("範囲が空なら 3 つの空のディレクトリを書いて 0", () => {
    const { root, base } = forkRepo();
    const out = join(tempDir("history-out-"), "history");
    expect(exportTree(root, ["--history", base, base, out])).toEqual({ status: 0, output: "" });
    expect(readdirSync(out).sort()).toEqual(["binary-text", "layers", "paths"]);
    expect(listOutput(out)).toEqual({ files: [], others: 0 });
    expect(exportTree(root, ["--verify-history", base, base, out]).status).toBe(0);
  }, TIMEOUT);

  it("同じパスを 3 つのコミットで変えると層 1〜3 に 1 つずつ入り、同じ組は 1 回だけ書く", () => {
    const { root, base } = forkRepo();
    for (const body of ["一\n", "二\n", "三\n", "一\n"]) {
      write(root, "a.md", body);
      commitAll(root, body);
    }
    const head = git(root, "rev-parse", "HEAD");
    const out = join(tempDir("history-out-"), "history");
    expect(exportTree(root, ["--history", base, head, out]).status).toBe(0);
    const layers = listOutput(join(out, "layers")).files;
    expect(layers).toEqual(["1/a.md", "2/a.md", "3/a.md"]);
    expect(layers.map((file) => readFileSync(join(out, "layers", file), "utf8")).sort()).toEqual(["一\n", "三\n", "二\n"]);
  }, TIMEOUT);

  it("途中のコミットで a をファイルからディレクトリに変えると、a と a/b が別の層に入る", () => {
    const { root, base } = forkRepo();
    write(root, "a", "ファイル\n");
    commitAll(root, "file");
    rmSync(join(root, "a"));
    write(root, "a/b", "ディレクトリの中\n");
    const head = commitAll(root, "dir");
    const out = join(tempDir("history-out-"), "history");
    expect(exportTree(root, ["--history", base, head, out]).status).toBe(0);
    expect(listOutput(join(out, "layers")).files).toEqual(["1/a/b", "2/a"].sort());
  }, TIMEOUT);

  it("サブモジュールの項目はパスの名前だけを書く", () => {
    const { root, base } = forkRepo();
    git(root, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},sub`);
    git(root, "commit", "-q", "-m", "submodule");
    const head = git(root, "rev-parse", "HEAD");
    const out = join(tempDir("history-out-"), "history");
    expect(exportTree(root, ["--history", base, head, out]).status).toBe(0);
    expect(listOutput(out).files).toEqual(["paths/1"]);
    expect(readFileSync(join(out, "paths", "1"), "utf8")).toBe("sub");
  }, TIMEOUT);

  it("実行できるファイル（100755）と深い階層のファイルを、層に中身のまま umask によらず 0644 の普通のファイルとして書く", () => {
    const { root, base } = forkRepo();
    write(root, "run.sh", "#!/bin/sh\necho 一\n");
    chmodSync(join(root, "run.sh"), 0o755);
    write(root, "a/b/c/d.md", "深い\n");
    const head = commitAll(root, "exec");
    expect(git(root, "ls-tree", head, "run.sh")).toContain("100755 blob");
    const out = join(tempDir("history-out-"), "history");
    expect(exportTree(root, ["--history", base, head, out], { umask: "077" })).toEqual({ status: 0, output: "" });
    expect(listOutput(join(out, "layers")).files).toEqual(["1/a/b/c/d.md", "1/run.sh"]);
    expect(readFileSync(join(out, "layers", "1", "run.sh"), "utf8")).toBe("#!/bin/sh\necho 一\n");
    expect(readFileSync(join(out, "layers", "1", "a", "b", "c", "d.md"), "utf8")).toBe("深い\n");
    for (const file of ["run.sh", "a/b/c/d.md"]) expect(lstatSync(join(out, "layers", "1", file)).mode & 0o777).toBe(0o644);
  }, TIMEOUT);

  it("倉庫に無い blob の組で、パスの番号でなく組の番号を示す「履歴の項目を書き出せない」の 1 になり、診断と作業のディレクトリを残さない", () => {
    const { root, base } = forkRepo();
    const missing = missingBlob();
    // 古いコミット: m.md（倉庫に無い blob）と x.md を足す。新しいコミット: ok.md を足し、x.md を消す。
    // 新しい順に読むので、パスは ok.md・x.md（消した）・m.md・x.md、組は ok.md・m.md・x.md の順になり、m.md は組の 2 番目
    const first = commitFlatTree(root, [["m.md", missing], ["x.md", storeBlob(root, "消す\n")]], base);
    const head = commitFlatTree(root, [["m.md", missing], ["ok.md", storeBlob(root, "足す\n")]], first);
    const tmp = tempDir("export-tmp-");
    const result = exportTree(root, ["--history", base, head, join(tempDir("history-out-"), "history")], { tmp });
    expect(result).toEqual({ status: 1, output: "export-tree: 履歴の項目を書き出せない（2 番目）\n" });
    expect(readdirSync(tmp)).toEqual([]);
  }, TIMEOUT);

  it("読めない範囲で 2", () => {
    const { root, base } = forkRepo();
    const out = join(tempDir("history-out-"), "history");
    expect(exportTree(root, ["--history", base, "0".repeat(40), out])).toEqual({
      status: 2,
      output: "export-tree: 履歴の範囲を読めない\n",
    });
  }, TIMEOUT);

  it.each([[".."], [".git"]])("%s の部分を持つパスを途中のコミットで足すと 1 になり、パスを出さない", (name) => {
    const realWord = fakeWord();
    const { root, base } = forkRepo();
    const crafted = commitCraftedTree(root, realWord, name, base);
    const out = join(tempDir("history-out-"), "history");
    expect(exportTree(root, ["--history", base, crafted, out])).toEqual({
      status: 1,
      output: "export-tree: 履歴の項目を書き出せない（1 番目）\n",
    });
  }, TIMEOUT);

  describe("--verify-history", () => {
    const written = () => {
      const realWord = fakeWord();
      const { root, base } = forkRepo();
      write(root, `docs/${realWord}.md`, "中身\n");
      writeFileSync(join(root, "bin.dat"), binaryWith(realWord));
      commitAll(root, "add");
      write(root, `docs/${realWord}.md`, "変えた中身\n");
      const head = commitAll(root, "change");
      const out = join(tempDir("history-out-"), "history");
      expect(exportTree(root, ["--history", base, head, out]).status).toBe(0);
      return { root, base, head, out, realWord };
    };
    const MISMATCH = { status: 1, output: "export-tree: 取り出した履歴が元の履歴と一致しない\n" };

    it("書いたままの出力先で 0", () => {
      const { root, base, head, out } = written();
      expect(exportTree(root, ["--verify-history", base, head, out])).toEqual({ status: 0, output: "" });
    }, TIMEOUT);

    it.each<[string, (out: string, word: string) => void]>([
      ["paths/ のファイルの中身を替える", (out) => writeFileSync(join(out, "paths", "1"), "別のパス")],
      ["paths/ のファイルを 1 つ消す", (out) => rmSync(join(out, "paths", "3"))],
      ["layers/ のファイルの中身を替える", (out, word) => writeFileSync(join(out, "layers", "1", "docs", `${word}.md`), "替えた\n")],
      ["layers/ のファイルを 1 つ消す", (out, word) => rmSync(join(out, "layers", "2", "docs", `${word}.md`))],
      ["binary-text/ のファイルを 1 つ消す", (out) => rmSync(join(out, "binary-text", "1", "bin.dat"))],
      ["binary-text/ のファイルの中身を替える", (out) => writeFileSync(join(out, "binary-text", "1", "bin.dat"), "替えた\n")],
      ["3 つのディレクトリのほかにファイルを足す", (out) => writeFileSync(join(out, "extra"), "足した\n")],
    ])("%s と 1", (_label, breakOutput) => {
      const { root, base, head, out, realWord } = written();
      breakOutput(out, realWord);
      expect(exportTree(root, ["--verify-history", base, head, out])).toEqual(MISMATCH);
    }, TIMEOUT);

    it("作り物の値を名前に含む layers/ のファイルを消すと、固定の知らせだけを出し、作業のディレクトリを残さない", () => {
      const { root, base, head, out, realWord } = written();
      rmSync(join(out, "layers", "1", "docs", `${realWord}.md`));
      const tmp = tempDir("export-tmp-");
      const result = exportTree(root, ["--verify-history", base, head, out], { tmp });
      expect(result).toEqual(MISMATCH);
      expect(result.output).not.toContain(realWord);
      expect(readdirSync(tmp)).toEqual([]);
    }, TIMEOUT);
  });
});

const EMPTY_SECRET_LINE = "leak-scan-secret: 秘密 LEAK_CHECK_PATTERN が空なので .gitleaks.toml だけで探す";

/**
 * 共通のコミットから base と head を分け、base の側で `git merge --no-ff` して 2 つの親のマージコミットを作る。
 * `common` は共通のコミットのファイル、`base` と `head` はそれぞれの枝で置き換えるファイル
 */
function mergeRepo(
  base: Record<string, string>,
  head: Record<string, string>,
  common: Record<string, string> = {},
): { root: string; baseSha: string; headSha: string; mergeSha: string } {
  const { root } = makeRepo(common, "common");
  git(root, "checkout", "-q", "-b", "head");
  for (const [path, body] of Object.entries(head)) write(root, path, body);
  const headSha = commitAll(root, "head");
  git(root, "checkout", "-q", "main");
  for (const [path, body] of Object.entries(base)) write(root, path, body);
  const baseSha = commitAll(root, "base");
  git(root, "merge", "-q", "--no-ff", "-m", "merge", "head");
  const mergeSha = git(root, "rev-parse", "HEAD");
  return { root, baseSha, headSha, mergeSha };
}

/** コミットの木を取り出した出力先 */
function exportedTree(root: string, commit: string): string {
  const out = join(tempDir("secret-tree-"), "tree");
  expect(exportTree(root, [commit, out]).status).toBe(0);
  return out;
}

/** 範囲の履歴を取り出した出力先 */
function exportedHistory(root: string, base: string, head: string): string {
  const out = join(tempDir("secret-history-"), "history");
  expect(exportTree(root, ["--history", base, head, out]).status).toBe(0);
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
    ["history で木を省く", ["history"]],
    ["dir に --range", ["dir", ".", "--range", "a..b"]],
    ["history に --range", ["history", ".", "--range", "a..b"]],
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
    const { root, head } = makeRepo({ "docs/token.md": `token ${fakeToken()}\n`, [`docs/${realWord}.md`]: `名前 ${realWord}\n` }, "first");
    // dir は取り出した木を探す（.gitleaks.toml は既定の全体の許可を読まないので、作り物のリポジトリの .git/ の索引も探す）
    for (const args of [["dir", exportedTree(root, head), "--count-only"], ["git", "--count-only"]]) {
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
      const { root, head } = makeRepo(
        {
          "docs/token.md": `token ${fakeToken()} ${marks.same}\n`,
          "docs/other.md": `名前 ${marks.other}\n名前 ${marks.second}\n`,
        },
        "first",
      );
      return { root, head, marks };
    };
    // dir は取り出した木を探す（作り物のリポジトリの .git/ を探さない）
    const argsOf = (mode: "dir" | "git", root: string, head: string) =>
      mode === "dir" ? ["dir", exportedTree(root, head), "--count-only"] : ["git", "--count-only"];

    for (const mode of ["dir", "git"] as const) {
      it(`${mode} で、同じ行に当たる正規表現と別のファイルに当たる正規表現の出力が同じで、当たらなければ件数の行だけが違う`, () => {
        const { root, head, marks } = repo();
        const args = argsOf(mode, root, head);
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
        const { root, head, marks } = repo();
        const args = argsOf(mode, root, head);
        const sameLine = secretScan(root, args, { pattern: `${marks.same}|ghp_` });
        const otherFile = secretScan(root, args, { pattern: `${marks.other}|${marks.second}` });
        expect(sameLine.output).toContain(countLine(2));
        expect(sameLine).toEqual(otherFile);
      }, TIMEOUT);
    }
  });
});

describe("取り出した木と履歴の探し（export-tree.sh と leak-scan-secret.sh）", () => {
  it("base と head を合わせた後の木でだけ当たる値が、マージコミットの木の探しで当たる", () => {
    const first = fakeWord();
    const second = fakeWord();
    const pattern = `(?s)${first}.{0,40}${second}`;
    const common = { "docs/a.md": "一\n二\n三\n四\n五\n" };
    const { root, baseSha, headSha, mergeSha } = mergeRepo(
      { "docs/a.md": `${first}\n二\n三\n四\n五\n` },
      { "docs/a.md": `一\n二\n${second}\n四\n五\n` },
      common,
    );
    expect(git(root, "rev-list", "--parents", "-n", "1", mergeSha).split(" ")).toEqual([mergeSha, baseSha, headSha]);
    expect(secretScan(root, ["dir", exportedTree(root, baseSha)], { pattern }).output).toContain(countLine(0));
    expect(secretScan(root, ["dir", exportedTree(root, headSha)], { pattern }).output).toContain(countLine(0));
    const merged = secretScan(root, ["dir", exportedTree(root, mergeSha)], { pattern });
    expect(merged.status).toBe(1);
    expect(merged.output).toContain(countLine(1));
  }, TIMEOUT);

  it("途中のコミットで足して後で消した、作り物の値を名前に含むファイルとディレクトリのパスが history で当たる", () => {
    const realWord = fakeWord();
    const { root, base } = forkRepo();
    write(root, `docs/${realWord}.md`, "中身\n");
    write(root, `${realWord}-dir/a.md`, "中身\n");
    commitAll(root, "add");
    rmSync(join(root, "docs"), { recursive: true });
    rmSync(join(root, `${realWord}-dir`), { recursive: true });
    write(root, "keep.md", "残す\n");
    const head = commitAll(root, "remove");
    const out = exportedHistory(root, base, head);
    expect(secretScan(root, ["dir", exportedTree(root, head)], { pattern: realWord }).status).toBe(0);
    const result = secretScan(root, ["history", out], { pattern: realWord });
    expect(result.status).toBe(1);
    expect(result.output).toContain("leak-scan-secret: 履歴 paths を探す");
    expect(result.output).toContain("leak-scan-secret: 履歴 layers/1 を探す");
    expect(result.output).toContain(countLine(4));
    expect(result.output).not.toContain(realWord);
  }, TIMEOUT);

  it("途中のコミットで足して後で消した、NUL を含み作り物の値を中に持つファイルが binary-text で当たる", () => {
    const realWord = fakeWord();
    const { root, base } = forkRepo();
    writeFileSync(join(root, "bin.dat"), binaryWith(realWord));
    commitAll(root, "add");
    rmSync(join(root, "bin.dat"));
    const head = commitAll(root, "remove");
    const out = exportedHistory(root, base, head);
    expect(secretScan(root, ["git", "--range", `${base}..${head}`], { pattern: realWord }).output).toContain(countLine(1));
    const result = secretScan(root, ["history", out], { pattern: realWord, require: true });
    expect(result.status).toBe(1);
    // layers/ の元のファイル（gitleaks がそのまま読める分）と binary-text/ の両方で当たる
    expect(result.output).toContain("leak-scan-secret: 履歴 binary-text/1 を探す\nleak-scan: 当たり nd-real-value file-1:");
    expect(result.output).toContain(countLine(2));
  }, TIMEOUT);

  it("既定の規則がファイルの名前だけで当てるファイルを途中で足して消すと、history で当たる", () => {
    const { root, base } = forkRepo();
    write(root, "keys/client.p12", "中身\n");
    commitAll(root, "add");
    rmSync(join(root, "keys"), { recursive: true });
    const head = commitAll(root, "remove");
    const result = secretScan(root, ["history", exportedHistory(root, base, head), "--details"], { pattern: fakeWord() });
    expect(result.status).toBe(1);
    expect(result.output).toContain("keys/client.p12");
  }, TIMEOUT);

  it("既定の全体の許可がパスで外すファイル（img/logo.png）の値も、名前を変えずに history で当たる", () => {
    const { root, base } = forkRepo();
    write(root, "img/logo.png", `token ${fakeToken()}\n`);
    commitAll(root, "png");
    rmSync(join(root, "img"), { recursive: true });
    const head = commitAll(root, "remove");
    const result = secretScan(root, ["history", exportedHistory(root, base, head), "--details"], { pattern: fakeWord() });
    expect(result.status).toBe(1);
    expect(result.output).toContain("leak-scan: 当たり github-pat img/logo.png:1");
  }, TIMEOUT);

  it("history に export-tree.sh の範囲が空の出力先を渡すと、引数の誤りにならずに 0", () => {
    const { root, base } = forkRepo();
    const result = secretScan(root, ["history", exportedHistory(root, base, base)], { pattern: fakeWord() });
    expect(result).toEqual({ status: 0, output: `leak-scan-secret: 履歴 paths を探す\n${countLine(0)}\n` });
  }, TIMEOUT);
});
