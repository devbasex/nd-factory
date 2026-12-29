import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ROOT, TIMEOUT, countLine, fakeAccount, fakeToken, fakeWord, git, makeRepo, pick, secretScan, step, tempDir } from "./support/leak-scan.ts";

// 探し終えたコミットの記録（leak-scan-secret.sh の --record。#3401）の結合テスト。gitleaks の実行ファイルを PATH から起こす。
// 記録は探すコミットを減らすだけで、当たりと探し残しを成功にしないことを確かめる

const KEY = pick("0123456789abcdef", 64);

type Options = NonNullable<Parameters<typeof secretScan>[2]>;

/** 記録を 1 つ持つリポジトリ。scan は leak-check-push と同じ引数で打つ */
function recorded(files: Record<string, string> = { "docs/a.md": "はじめ\n" }) {
  const { root } = makeRepo(files, "first");
  const file = join(tempDir("leak-record-"), "record");
  const pattern = fakeWord();
  const scan = (options: Options = {}) => secretScan(root, ["git", "--count-only", "--record", file], { pattern, require: true, key: KEY, ...options });
  return { root, file, pattern, scan };
}

/** 規則ごとに、探したコミットの数。記録を使わずにすべて探したものは all */
function searched(output: string): Record<string, number | "all"> {
  const lines = output.matchAll(/^leak-scan-secret: (\S+): (?:(\d+) コミットを探す|記録を使わず)/gm);
  return Object.fromEntries([...lines].map(([, name, count]) => [name ?? "", count === undefined ? "all" : Number(count)]));
}

const everyRule = (count: number) => ({ default: count, "nd-factory": count, "nd-real-value": count });

/** 記録の、規則ごとのコミット */
const commitsOf = (file: string) => Object.fromEntries(readFileSync(file, "utf8").trim().split("\n").map((line) => [line.split(" ")[0], line.split(" ")[2]]));

/** 今のチェックアウトの漏れの検査だけを写したもの。規則と道具を書き換えて使う */
function copiedCheckout(): { root: string; script: string } {
  const root = tempDir("leak-checkout-");
  for (const path of [".gitleaks.toml", "tools/checks"]) cpSync(join(ROOT, path), join(root, path), { recursive: true });
  return { root, script: join(root, "tools", "checks", "leak-scan-secret.sh") };
}

describe("探し終えたコミットの記録（--record）", () => {
  it("初めはすべてのコミットを探し、次は足したコミットだけを、足していなければ何も探さずに成功する", () => {
    const { root, scan } = recorded();
    step(root, { "docs/b.md": "二つ目\n" });
    const first = scan();
    expect(first.status).toBe(0);
    expect(searched(first.output)).toEqual(everyRule(2));
    step(root, { "docs/c.md": "三つ目\n" });
    expect(searched(scan().output)).toEqual(everyRule(1));
    const last = scan();
    expect(last.status).toBe(0);
    expect(searched(last.output)).toEqual(everyRule(0));
    expect(last.output).toContain(countLine(0));
  }, TIMEOUT);

  it("マージで入った枝のコミットも、途中の回を飛ばしていても探す", () => {
    const { root, scan } = recorded();
    git(root, "checkout", "-q", "-b", "side");
    step(root, { "docs/side.md": `token ${fakeToken()}\n` });
    step(root, { "docs/side.md": null });
    git(root, "checkout", "-q", "main");
    step(root, { "docs/b.md": "二つ目\n" });
    expect(scan().status).toBe(0);
    git(root, "merge", "-q", "--no-ff", "-m", "merge", "side");
    step(root, { "docs/c.md": "三つ目\n" });
    const result = scan();
    expect(result.status).toBe(1);
    expect(result.output).toContain("leak-scan: 当たり github-pat");
    expect(searched(result.output)).toEqual(everyRule(4));
  }, TIMEOUT);

  it.each<[string, (pattern: string) => string]>([
    ["既定の規則", () => `token ${fakeToken()}`],
    [".gitleaks.toml", () => `アカウント ${fakeAccount()}`],
    ["実際の値の規則", (pattern) => `名前 ${pattern}`],
  ])("%sに当たるコミットが履歴に残る間は、当たりの無いコミットを足しても失敗し続ける", (_label, line) => {
    const { root, scan, pattern } = recorded();
    expect(scan().status).toBe(0);
    step(root, { "docs/hit.md": `${line(pattern)}\n` });
    expect(scan().status).toBe(1);
    step(root, { "docs/hit.md": null });
    expect(scan().status).toBe(1);
    step(root, { "docs/c.md": "当たりは無い\n" });
    const result = scan();
    expect(result.status).toBe(1);
    expect(result.output).not.toContain(pattern);
  }, TIMEOUT);

  it("実際の値の正規表現を変えると、変える前に探したコミットも探し直して当てる", () => {
    const later = fakeWord();
    const { root, scan } = recorded({ "docs/a.md": `名前 ${later}\n` });
    step(root, { "docs/a.md": "消した\n" });
    expect(scan().status).toBe(0);
    const result = scan({ pattern: later });
    expect(result.status).toBe(1);
    expect(result.output).toContain(countLine(1));
    expect(searched(result.output)).toEqual({ default: 0, "nd-factory": 0, "nd-real-value": 2 });
  }, TIMEOUT);

  it.each<[string, string, Record<string, number>]>([
    ["既定の規則", "tools/checks/gitleaks-default.toml", { default: 2, "nd-factory": 0, "nd-real-value": 0 }],
    [".gitleaks.toml", ".gitleaks.toml", { default: 0, "nd-factory": 2, "nd-real-value": 0 }],
  ])("%sに規則を足すと、変える前に探したコミットも探し直して当てる", (_label, config, counts) => {
    const word = fakeWord();
    const { root, scan } = recorded({ "docs/a.md": `名前 ${word}\n` });
    step(root, { "docs/a.md": "消した\n" });
    const checkout = copiedCheckout();
    expect(scan({ script: checkout.script }).status).toBe(0);
    appendFileSync(join(checkout.root, config), `\n[[rules]]\nid = "added-rule"\ndescription = "足した規則"\nregex = '''${word}'''\n`);
    const result = scan({ script: checkout.script });
    expect(result.status).toBe(1);
    expect(result.output).toContain("leak-scan: 当たり added-rule");
    expect(searched(result.output)).toEqual(counts);
  }, TIMEOUT);

  it("gitleaks の実行ファイルか探すスクリプトが変わると、どの規則もすべて探し直す", () => {
    const { scan } = recorded();
    const checkout = copiedCheckout();
    expect(scan({ script: checkout.script }).status).toBe(0);
    appendFileSync(join(checkout.root, "tools", "checks", "leak_scan", "history.py"), "\n# 変えた\n");
    expect(searched(scan({ script: checkout.script }).output)).toEqual(everyRule(1));
    expect(searched(scan({ script: checkout.script }).output)).toEqual(everyRule(0));

    const real = spawnSync("bash", ["-c", "command -v gitleaks"], { encoding: "utf8" }).stdout.trim();
    const bin = tempDir("leak-gitleaks-");
    cpSync(join(dirname(real), "gitleaks.default.toml"), join(bin, "gitleaks.default.toml"));
    writeFileSync(join(bin, "gitleaks"), `#!/usr/bin/env bash\nexec "${real}" "$@"\n`);
    chmodSync(join(bin, "gitleaks"), 0o755);
    const result = scan({ script: checkout.script, path: `${bin}:${process.env.PATH ?? ""}` });
    expect(result.status).toBe(0);
    expect(searched(result.output)).toEqual(everyRule(1));
  }, TIMEOUT);

  it("記録したコミットがリポジトリに無いか、記録が壊れていれば、すべて探し直す", () => {
    const { file, scan } = recorded();
    expect(scan().status).toBe(0);
    const good = readFileSync(file, "utf8");
    for (const broken of [good.replaceAll(/[0-9a-f]{40}$/gm, "0".repeat(40)), good.replaceAll(/[0-9a-f]{40}$/gm, "HEAD"), "壊れた\n"]) {
      writeFileSync(file, broken);
      const result = scan();
      expect(result.status).toBe(0);
      expect(searched(result.output)).toEqual(everyRule(1));
    }
  }, TIMEOUT);

  it("鍵が無ければ、実際の値の規則は記録せずに毎回すべて探し、ほかの規則は続きだけを探す", () => {
    const { root, file, pattern, scan } = recorded();
    expect(scan({ key: "" }).status).toBe(0);
    expect(Object.keys(commitsOf(file)).sort()).toEqual(["default", "nd-factory"]);
    step(root, { "docs/hit.md": `名前 ${pattern}\n` });
    const result = scan({ key: "" });
    expect(result.status).toBe(1);
    expect(result.output).toContain(countLine(1));
    expect(searched(result.output)).toEqual({ default: 1, "nd-factory": 1, "nd-real-value": "all" });
  }, TIMEOUT);

  it("記録には、正規表現も鍵も書かず、鍵が違えば印も違う", () => {
    const { file, pattern, scan } = recorded();
    const markOf = () => /^nd-real-value (\S+)/m.exec(readFileSync(file, "utf8"))?.[1];
    scan();
    const mark = markOf();
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(pattern);
    expect(text).not.toContain(KEY);
    scan({ key: pick("0123456789abcdef", 64) });
    expect(markOf()).not.toBe(mark);
  }, TIMEOUT);

  it("短い鍵は、探さずに 1 で終え、鍵を出さない", () => {
    const { file, scan } = recorded();
    const key = pick("0123456789abcdef", 31);
    const result = scan({ key });
    expect(result.status).toBe(1);
    expect(result.output).toContain("LEAK_CHECK_RECORD_KEY が短い");
    expect(result.output).not.toContain(key);
    expect(existsSync(file)).toBe(false);
  });

  it("長い履歴は区切って探し、当たりより前の区切りまでを記録するが、実際の値の規則では当たりのある区切りを記録に残さない", () => {
    const { root, file, pattern, scan } = recorded();
    const empty = (count: number) => {
      for (let index = 0; index < count; index += 1) git(root, "commit", "-q", "--allow-empty", "-m", "empty");
    };
    empty(199);
    const firstStop = git(root, "rev-parse", "HEAD");
    step(root, { "docs/hit.md": `名前 ${pattern}\ntoken ${fakeToken()}\n` });
    empty(199);
    step(root, { "docs/second.md": `名前 ${pattern}\n` });
    const head = git(root, "rev-parse", "HEAD");
    const result = scan();
    expect(result.status).toBe(1);
    expect(result.output).toContain(countLine(2));
    expect(commitsOf(file)).toEqual({ default: firstStop, "nd-factory": head, "nd-real-value": undefined });
    expect(searched(scan().output)).toEqual({ default: 201, "nd-factory": 0, "nd-real-value": 401 });
  }, TIMEOUT);

  it.each([
    ["dir", ["dir", "--count-only", "--record", "r"]],
    ["--count-only なし", ["git", "--record", "r"]],
    ["--range と同時", ["git", "--count-only", "--range", "HEAD", "--record", "r"]],
  ])("--record の引数の誤り（%s）で 2", (_label, args) => {
    const { root } = recorded();
    expect(secretScan(root, args, { pattern: fakeWord() }).status).toBe(2);
  });
});
