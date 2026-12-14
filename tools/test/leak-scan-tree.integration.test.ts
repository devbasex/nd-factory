import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  SCRIPT,
  ND_CONFIG,
  DEFAULT_CONFIG,
  TIMEOUT,
  tempDir,
  hex,
  alnum,
  fakeWord,
  fakeToken,
  git,
  initRepo,
  makeRepo,
  scan,
  shownText,
  which,
  wrappedGitleaksPath,
  markedPython,
  pathWithPythons,
  SKIP_MESSAGE,
  UNSEARCHED_MESSAGE,
  HISTORY_MESSAGE,
  nul,
  elf,
  tokenLine,
  writeBytes,
  treeOf,
  addedAndRemoved,
  gitScan,
  hits,
  places,
  extendConfig,
  defaultWith,
  type ScanResult,
} from "./support/leak-scan.ts";

// 今の木の探し直しと、名前で外すファイルの結合テスト（tools/checks/leak-scan.sh）。
// 漏れの検査の結合テスト（tools/test/leak-scan*.integration.test.ts）のうち、今の木の探し直し・道具の版の確かめ・
// 名前で外すファイルの 3 つの `describe` を持つ。
// gitleaks の実行ファイルを PATH から起こす（support/leak-scan.ts の beforeAll が確かめる）。
// 当てる値はすべて実行の時に生成した架空の値で、ソースには組み立ての手順だけを書く

describe("今の木の探し直し（#98 の 3・4）", () => {
  it("NUL を含むファイル・ELF の頭・RTF の頭・名前に .br を含むファイルの値が、元のパスと行で当たる", () => {
    const root = treeOf({
      nulfile: nul(tokenLine()),
      "bin/elf": elf(tokenLine()),
      "doc.rtf.txt": `{\\rtf1 x}\n${tokenLine()}`,
      "log.browser.test.ts": tokenLine(),
    });
    const result = scan(root, ["dir", DEFAULT_CONFIG]);
    expect(result.status).toBe(1);
    expect(places(result)).toEqual([
      ["github-pat", "bin/elf", 2],
      ["github-pat", "doc.rtf.txt", 2],
      ["github-pat", "log.browser.test.ts", 1],
      ["github-pat", "nulfile", 2],
    ]);
    expect(result.output).not.toContain(UNSEARCHED_MESSAGE);
  }, TIMEOUT);

  it("木の根の 1 という名前のファイルと foo.zip という名前のテキストが、それぞれ当たる", () => {
    const root = treeOf({ "1": elf(tokenLine()), "foo.zip": tokenLine() });
    expect(places(scan(root, ["dir", DEFAULT_CONFIG]))).toEqual([
      ["github-pat", "1", 2],
      ["github-pat", "foo.zip", 1],
    ]);
  }, TIMEOUT);

  it("呼び出し元の GIT_DIR などがあっても、元のリポジトリに書き込まずに探し直す", () => {
    const { root } = makeRepo({ "docs/a.md": "中身\n" }, "first");
    writeBytes(root, "e", elf(tokenLine()));
    writeBytes(root, "a.bin", tokenLine());
    const state = () => [git(root, "rev-parse", "HEAD"), git(root, "for-each-ref"), readFileSync(join(root, ".git", "index")).toString("hex")];
    const before = state();
    const env = {
      ...process.env,
      GIT_DIR: join(root, ".git"),
      GIT_WORK_TREE: root,
      GIT_INDEX_FILE: join(root, ".git", "index"),
    };
    const result = scan(root, ["dir", DEFAULT_CONFIG], { env });
    expect(places(result)).toEqual([
      ["github-pat", "a.bin", 1],
      ["github-pat", "e", 2],
    ]);
    expect(state()).toEqual(before);
  }, TIMEOUT);

  it("パスだけの規則と規則単位のパスの許可が、飛ばされるファイルの元のパスに効く", () => {
    const rule = `[[rules]]\nid = "nd-test-p12"\ndescription = "p12"\npath = '''\\.p12'''\n`;
    const files = { "keys/a.p12": elf("x\n"), "keys/b.p12.gz": "text\n" };
    const result = scan(treeOf(files), ["dir", extendConfig(ND_CONFIG, rule)]);
    expect(places(result)).toEqual([
      ["nd-test-p12", "keys/a.p12", 0],
      ["nd-test-p12", "keys/b.p12.gz", 0],
    ]);
    expect(result.findings.map((f) => f.EndLine)).toEqual([0, 0]);
    const allowed = scan(treeOf(files), ["dir", extendConfig(ND_CONFIG, `${rule}\n[[rules.allowlists]]\npaths = ['''^keys/''']\n`)]);
    expect(allowed.status).toBe(0);
    expect(allowed.output).not.toContain(UNSEARCHED_MESSAGE);
  }, TIMEOUT);

  /** 2 回目の報告の当たりのうち、目印でないものを change で変えた写しを後ろに足す偽の gitleaks を置いた環境 */
  const repeatSecondFindings = (change: string) => ({
    ...process.env,
    PATH: wrappedGitleaksPath([
      `[[ "$tag" == 2 ]] && jq '. + [.[] | select(.RuleID != "leak-scan-marker") | ${change}]' "$report" >"$report.t" && mv "$report.t" "$report"`,
    ]),
  });
  const pathRules = ["a", "b"]
    .map((id) => `[[rules]]\nid = "nd-test-${id}"\ndescription = "${id}"\npath = '''\\.p12'''\n`)
    .join("\n");

  it("2 回目の行 0 の当たりは対象と規則の組ごとに 1 件にし、行のある当たりは重なっても残す", () => {
    const root = treeOf({ "keys/a.p12": elf(tokenLine()), "keys/b.p12.gz": "text\n" });
    const result = scan(root, ["dir", defaultWith(pathRules)], { env: repeatSecondFindings(".") });
    expect(places(result)).toEqual([
      ["github-pat", "keys/a.p12", 2],
      ["github-pat", "keys/a.p12", 2],
      ["nd-test-a", "keys/a.p12", 0],
      ["nd-test-a", "keys/b.p12.gz", 0],
      ["nd-test-b", "keys/a.p12", 0],
      ["nd-test-b", "keys/b.p12.gz", 0],
      ["pkcs12-file", "keys/a.p12", 0],
    ]);
    expect(result.output).not.toContain(UNSEARCHED_MESSAGE);
  }, TIMEOUT);

  it.each([
    ["パスが違う", '.File = "other"'],
    ["コミットが違う", `.Commit = "${"0".repeat(40)}"`],
  ])("2 回目の行 0 の当たりは、%sだけの重なりも、規則とメールが同じなら先の 1 件にする", (_label, change) => {
    const config = extendConfig(ND_CONFIG, pathRules);
    const result = scan(treeOf({ "keys/a.p12": elf("x\n") }), ["dir", config], { env: repeatSecondFindings(change) });
    expect(result.status).toBe(1);
    expect(hits(result)).toEqual([
      ["nd-test-a", "keys/a.p12", ""],
      ["nd-test-b", "keys/a.p12", ""],
    ]);
    expect(result.output).toContain(UNSEARCHED_MESSAGE);
  }, TIMEOUT);

  it("コミットを条件にする許可は今の木には効かず、Commit は空になる", () => {
    const token = fakeToken();
    const config = defaultWith(
      `[[rules]]\nid = "github-pat"\n[[rules.allowlists]]\ncondition = "AND"\ncommits = ["${hex(40)}"]\nregexes = ['''${token}''']\n`,
    );
    const result = scan(treeOf({ e: elf(`token ${token}\n`) }), ["dir", config]);
    expect(hits(result)).toEqual([["github-pat", "e", ""]]);
  }, TIMEOUT);

  it("報告が壊れていても、飛ばしたファイルの当たりを出す", () => {
    const env = { ...process.env, PATH: wrappedGitleaksPath(['[[ "$tag" == 1 ]] && printf "{" >"$report"']) };
    const result = scan(treeOf({ e: elf(tokenLine()) }), ["dir", DEFAULT_CONFIG], { env });
    expect(result.status).toBe(1);
    expect(result.output).toContain("gitleaks の報告を読めない");
    expect(places(result)).toEqual([["github-pat", "e", 2]]);
  }, TIMEOUT);

  it("1 回目と 2 回目の両方に当たりがあっても、失敗の行を出さない", () => {
    const result = scan(treeOf({ "a.md": tokenLine(), e: elf(tokenLine()) }), ["dir", DEFAULT_CONFIG]);
    expect(result.status).toBe(1);
    expect(result.findings).toHaveLength(2);
    expect(result.output).not.toContain(SKIP_MESSAGE);
    expect(result.output).not.toContain(UNSEARCHED_MESSAGE);
  }, TIMEOUT);

  it("--paths を渡しても、当たった値と trace の行を出さない", () => {
    const values = [fakeToken(), fakeToken()];
    const result = scan(treeOf({ "a.md": `token ${values[0]}\n`, e: elf(`token ${values[1]}\n`) }), ["dir", DEFAULT_CONFIG]);
    expect(result.findings).toHaveLength(2);
    expect(values.filter((value) => shownText(result).includes(value))).toEqual([]);
    expect(result.output).not.toMatch(/ (DBG|TRC) /);
    expect(result.output).not.toContain("leaks found");
  }, TIMEOUT);

  /** 偽の gitleaks が 2 回目（か 1 回目の記録）を壊す。当たりの無い飛ばされるファイルだけの木で 1 になる */
  it.each([
    ["2 回目の終了コードが 2", '[[ "$tag" == 2 ]] && status=2'],
    ["2 回目の報告が無い", '[[ "$tag" == 2 ]] && rm -f "$report"'],
    ["2 回目の報告が配列でない", '[[ "$tag" == 2 ]] && echo "{}" >"$report"'],
    ["2 回目の報告が空（目印が無い）", '[[ "$tag" == 2 ]] && { echo "[]" >"$report"; status=0; }'],
    [
      "2 回目の当たりが対象に無いパス",
      `[[ "$tag" == 2 ]] && sed -i 's/"File": "e"/"File": "other"/' "$report"`,
    ],
    ["2 回目が飛ばす", `[[ "$tag" == 2 ]] && echo "4:08PM DBG skipping binary file path=e" >&2`],
    ["2 回目が command aborted", `[[ "$tag" == 2 ]] && echo "4:08PM DBG command aborted: x" >&2`],
    ["1 回目に知らない skipping の行", `[[ "$tag" == 1 ]] && echo "4:08PM DBG skipping file: new reason path=e" >&2`],
    ["1 回目に path を読めない行", `[[ "$tag" == 1 ]] && echo "4:08PM DBG skipping binary file" >&2`],
  ])("探し直しの失敗（%s）は、当たりが無くても固定の行で 1", (_label, line) => {
    const name = fakeWord();
    const root = treeOf({ e: elf("x\n"), [`${name}.md`]: "中身\n" });
    expect(scan(root, ["dir", DEFAULT_CONFIG]).status).toBe(0);
    const result = scan(root, ["dir", DEFAULT_CONFIG], { paths: false, env: { ...process.env, PATH: wrappedGitleaksPath([line]) } });
    expect(result.status).toBe(1);
    expect(result.findings).toEqual([]);
    expect(result.output).toContain(UNSEARCHED_MESSAGE);
    expect(result.output).not.toContain(name);
  }, TIMEOUT);

  it("2 回目の目印だけを除くと失敗する", () => {
    const drop = `[[ "$tag" == 2 ]] && jq 'map(select(.RuleID != "leak-scan-marker"))' "$report" >"$report.t" && mv "$report.t" "$report"`;
    const result = scan(treeOf({ e: elf("x\n") }), ["dir", DEFAULT_CONFIG], { env: { ...process.env, PATH: wrappedGitleaksPath([drop]) } });
    expect(result.status).toBe(1);
    expect(result.output).toContain(UNSEARCHED_MESSAGE);
  }, TIMEOUT);

  /** 2 回目の報告を jq の式で加工する偽の gitleaks の行 */
  const editSecondReport = (filter: string) =>
    `[[ "$tag" == 2 ]] && jq '${filter}' "$report" >"$report.t" && mv "$report.t" "$report"`;

  it.each([
    ["番号を引けないメール", '.Email = "ops@example.com"', "e", /^[0-9a-f]{40}$/],
    ["写しと違うパス", '.File = "other"', "other", /^[0-9a-f]{40}$/],
    ["写しと違うコミット", `.Commit = "${"0".repeat(40)}"`, "e", /^0{40}$/],
  ])("2 回目の当たりが%sなら、目印がそろっていても、報告の値を戻さずに出して固定の行で 1", (_label, change, file, commit) => {
    const env = {
      ...process.env,
      PATH: wrappedGitleaksPath([editSecondReport(`map(if .RuleID == "github-pat" then ${change} else . end)`)]),
    };
    const result = scan(treeOf({ e: elf(tokenLine()) }), ["dir", DEFAULT_CONFIG], { env });
    expect(result.status).toBe(1);
    expect(places(result)).toEqual([["github-pat", file, 2]]);
    expect(result.findings[0]?.Commit).toMatch(commit);
    expect(result.output).toContain(UNSEARCHED_MESSAGE);
  }, TIMEOUT);

  it("2 回目に対象と一致しない目印が余分にあると、その目印は当たりにせず、固定の行で 1", () => {
    const add = editSecondReport('. + [(.[] | select(.RuleID == "leak-scan-marker") | .Email = "ops@example.com")]');
    const result = scan(treeOf({ e: elf(tokenLine()) }), ["dir", DEFAULT_CONFIG], {
      env: { ...process.env, PATH: wrappedGitleaksPath([add]) },
    });
    expect(result.status).toBe(1);
    expect(hits(result)).toEqual([["github-pat", "e", ""]]);
    expect(result.output).toContain(UNSEARCHED_MESSAGE);
  }, TIMEOUT);

  it("2 回目が警告を出すと、当たりは元のパスに戻して出し、警告の行でなく探し直しの固定の行で 1", () => {
    const env = { ...process.env, PATH: wrappedGitleaksPath([`[[ "$tag" == 2 ]] && echo "4:08PM WRN something" >&2`]) };
    const result = scan(treeOf({ e: elf(tokenLine()) }), ["dir", DEFAULT_CONFIG], { env });
    expect(result.status).toBe(1);
    expect(hits(result)).toEqual([["github-pat", "e", ""]]);
    expect(result.output).toContain(UNSEARCHED_MESSAGE);
    expect(result.output).not.toContain(SKIP_MESSAGE);
  }, TIMEOUT);

  it("対象外の行（ディレクトリの許可・設定のファイル・規則の許可・空のファイル・シンボリックリンク・skipping finding）だけなら 0", () => {
    const root = treeOf({ empty: "", "a.md": "中身\n", "keys/e": elf("x\n") });
    symlinkSync("a.md", join(root, "link"));
    writeFileSync(
      join(root, "cfg.toml"),
      `[extend]\npath = "${ND_CONFIG}"\n\n[[rules]]\nid = "nd-test-a"\ndescription = "a"\nregex = '''zz-noth[i]ng'''\n[[rules.allowlists]]\npaths = ['''a\\.md''']\n`,
    );
    const result = scan(root, ["dir", join(root, "cfg.toml")]);
    expect(result.findings).toEqual([]);
    expect(result.status).toBe(0);
  }, TIMEOUT);

  it("既定の全体の許可のパス条件を外せなければ、全体の許可が外すファイルがあると 1", () => {
    const real = wrappedGitleaksPath([]);
    rmSync(join(real.split(":")[0] ?? "", "gitleaks.default.toml"));
    const result = scan(treeOf({ "a.bin": "x\n" }), ["dir", DEFAULT_CONFIG], { env: { ...process.env, PATH: real } });
    expect(result.status).toBe(1);
    expect(result.output).toContain(UNSEARCHED_MESSAGE);
  }, TIMEOUT);

  it("python3 が無ければ、探しの固定の行で 1", () => {
    const bin = tempDir("leak-nopython-");
    for (const name of ["bash", "git", "dirname"]) symlinkSync(which(name), join(bin, name));
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    for (const [mode, message] of [["dir", UNSEARCHED_MESSAGE], ["git", HISTORY_MESSAGE]] as const) {
      const result = spawnSync(join(bin, "bash"), [SCRIPT, mode, ND_CONFIG], { cwd: root, encoding: "utf8", env: { PATH: bin } });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
    }
  }, TIMEOUT);
});

describe("道具の版の確かめ", () => {
  /** name の代わりに body を打つ起動スクリプトを PATH の先頭に置いた環境 */
  const shadowed = (name: string, body: string) => {
    const bin = tempDir("leak-oldtool-");
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
    return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
  };

  it("3.11 以上の Python がどこにも無ければ、探しの固定の行と入れ方を出して 1", () => {
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    const env = { ...process.env, PATH: pathWithPythons({ python3: "exit 1", "python3.9": "exit 0", "python3.14": "exit 1" }) };
    for (const [mode, message] of [["dir", UNSEARCHED_MESSAGE], ["git", HISTORY_MESSAGE]] as const) {
      const result = spawnSync("bash", [SCRIPT, mode, ND_CONFIG], { cwd: root, encoding: "utf8", env });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(result.stderr).toContain("tomllib を読み込める python3（3.11 以上）が無い");
      expect(result.stderr).toContain("python3 の入れ方:");
    }
  }, TIMEOUT);

  it("python3 が古いか無くても、PATH の python3.<番号> のうち使えて番号が最も大きいもので探す（#603）", () => {
    const root = treeOf({ "a.md": tokenLine() });
    for (const old of [{ python3: "exit 1" }, {}] as Record<string, string>[]) {
      const chosen = join(tempDir("python-marker-"), "ran");
      const PATH = pathWithPythons({ ...old, "python3.12": `exec '${which("python3")}' "$@"`, "python3.14": markedPython(chosen), "python3.15": "exit 1" });
      const result = scan(root, ["dir", DEFAULT_CONFIG], { env: { ...process.env, PATH } });
      expect(result.status, result.output).toBe(1);
      expect(places(result)).toEqual([["github-pat", "a.md", 1]]);
      // 選ぶときの確かめと本体の 2 回以上
      expect(readFileSync(chosen, "utf8").split("ran").length - 1).toBeGreaterThanOrEqual(2);
    }
  }, TIMEOUT);

  it("python3 が 3.11 以上なら、python3.<番号> を探さずそれで探す（#603）", () => {
    const [used, other] = [join(tempDir("python-marker-"), "ran"), join(tempDir("python-marker-"), "ran")];
    const PATH = pathWithPythons({ python3: markedPython(used), "python3.99": markedPython(other) });
    const result = scan(treeOf({ "a.md": "中身\n" }), ["dir", DEFAULT_CONFIG], { env: { ...process.env, PATH } });
    expect(result.status, result.output).toBe(0);
    expect(existsSync(used)).toBe(true);
    expect(existsSync(other)).toBe(false);
  }, TIMEOUT);

  it("git が 2.40 より古ければ、履歴の探しは固定の行で 1", () => {
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    const env = shadowed("git", `[[ "$1" == --version ]] && { echo "git version 2.39.5"; exit 0; }\nexec '${which("git")}' "$@"`);
    const result = spawnSync("bash", [SCRIPT, "git", ND_CONFIG], { cwd: root, encoding: "utf8", env });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(HISTORY_MESSAGE);
    expect(result.stderr).toContain("git が 2.40 より古い");
  }, TIMEOUT);
});

describe("名前で外すファイル（#98 の決定 6）", () => {
  it("追跡していない依存のディレクトリは当てず、追跡したもの・vendor・img は木と履歴で当たる", () => {
    const untracked = makeRepo({ "a.md": "中身\n" }, "first").root;
    writeBytes(untracked, "node_modules/p/i.js", tokenLine());
    expect(scan(untracked, ["dir", DEFAULT_CONFIG]).status).toBe(0);

    const files = {
      "node_modules/p/i.js": tokenLine(),
      "bower_components/p/i.js": tokenLine(),
      "vendor/acme/a.bin": tokenLine(),
      "img/logo.png": tokenLine(),
      "docs/gitleaks.toml.md": tokenLine(),
      "gitleaks.toml.d/x": tokenLine(),
      "docs/verification-metadata.xml": tokenLine(),
    };
    const expected = Object.keys(files).sort().map((path) => ["github-pat", path, 1]);
    const tracked = treeOf(files);
    initRepo(tracked);
    git(tracked, "add", "-A", "-f");
    git(tracked, "commit", "-q", "-m", "add");
    expect(places(scan(tracked, ["dir", DEFAULT_CONFIG]))).toEqual(expected);
    const { root, base } = addedAndRemoved(files);
    expect(places(gitScan(root, DEFAULT_CONFIG, base))).toEqual(expected);
    // Git のリポジトリでないディレクトリでは、依存のディレクトリの下も除かない
    expect(places(scan(treeOf({ "node_modules/p/i.js": tokenLine() }), ["dir", DEFAULT_CONFIG]))).toEqual([
      ["github-pat", "node_modules/p/i.js", 1],
    ]);
  }, TIMEOUT);

  it.each([["既定の規則", DEFAULT_CONFIG], ["nd-factory の規則", ND_CONFIG]])("%s で、.git の中の値は当てず、名前が似た追跡ファイルの値は当てる（#605）", (_, config) => {
    const line = `${tokenLine()}arn:aws:s3:::${fakeWord()}/key\n`;
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    writeBytes(root, ".git/objects/pack/pack-x.pack", line);
    const clean = scan(root, ["dir", config]);
    expect(clean.status, clean.output).toBe(0);
    for (const path of [".github/x.md", ".gitx", "git/x.md"]) writeBytes(root, path, line);
    const result = scan(root, ["dir", config]);
    expect(result.status).toBe(1);
    expect([...new Set(places(result).map(([, path]) => path))]).toEqual([".github/x.md", ".gitx", "git/x.md"]);
  }, TIMEOUT);

  it("ファイル名を条件にする規則が、外れたディレクトリと名前でアーカイブと見なす所でも当たる", () => {
    const password = alnum(24);
    const body = `<configuration>\n<packageSourceCredentials>\n<add key="ClearTextPassword" value="${password}" />\n</packageSourceCredentials>\n</configuration>\n`;
    const files = { "gitleaks.toml.d/NuGet.config": body };
    const expected = [["nuget-config-password", "gitleaks.toml.d/NuGet.config", 3]];
    expect(places(scan(treeOf(files), ["dir", DEFAULT_CONFIG]))).toEqual(expected);
    const { root, base } = addedAndRemoved(files);
    expect(places(gitScan(root, DEFAULT_CONFIG, base))).toEqual(expected);
    expect(places(scan(treeOf({ "acme.gem/NuGet.config": body }), ["dir", DEFAULT_CONFIG]))).toEqual([
      ["nuget-config-password", "acme.gem/NuGet.config", 3],
    ]);
  }, TIMEOUT);

  it("pnpm-lock.yaml の Kubernetes の Secret の形が、木と履歴で元のパスで当たる", () => {
    const files = {
      "pnpm-lock.yaml": `apiVersion: v1\nkind: Secret\nmetadata:\n  name: x\ndata:\n  password: ${randomBytes(24).toString("base64")}\n`,
    };
    const secrets = (result: ScanResult) => places(result).filter(([rule]) => rule === "kubernetes-secret-yaml");
    const expected = [["kubernetes-secret-yaml", "pnpm-lock.yaml", 2]];
    expect(secrets(scan(treeOf(files), ["dir", DEFAULT_CONFIG]))).toEqual(expected);
    const { root, base } = addedAndRemoved(files);
    expect(secrets(gitScan(root, DEFAULT_CONFIG, base))).toEqual(expected);
  }, TIMEOUT);

  it("ディレクトリを限った規則単位の許可が、探し直しでも元のパスに効く", () => {
    const line = tokenLine();
    const config = defaultWith(`[[rules]]\nid = "github-pat"\n[[rules.allowlists]]\npaths = ['''^docs/allowed/''']\n`);
    const files = { "docs/allowed/a.bin": line, "docs/other/a.bin": line };
    expect(places(scan(treeOf(files), ["dir", config]))).toEqual([["github-pat", "docs/other/a.bin", 1]]);
    const { root, base } = addedAndRemoved(files);
    expect(places(gitScan(root, config, base))).toEqual([["github-pat", "docs/other/a.bin", 1]]);
  }, TIMEOUT);

  it("外れたディレクトリの空のファイルは通し、読めないファイルは失敗にする", () => {
    const root = treeOf({ "gitleaks.toml.d/empty": "", "gitleaks.toml.d/a": "中身\n" });
    expect(scan(root, ["dir", DEFAULT_CONFIG]).status).toBe(0);
    if (process.getuid?.() === 0) return;
    writeBytes(root, "gitleaks.toml.d/closed", "x\n");
    chmodSync(join(root, "gitleaks.toml.d/closed"), 0o000);
    const result = scan(root, ["dir", DEFAULT_CONFIG]);
    expect(result.status).toBe(1);
    expect(result.output).toContain(UNSEARCHED_MESSAGE);
  }, TIMEOUT);
});
