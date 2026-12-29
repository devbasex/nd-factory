import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { flatJson, json } from "../../packages/contracts/scripts/generate.ts";
import { write } from "./support/temp-tree.ts";
import {
  SCRIPT,
  ND_CONFIG,
  DEFAULT_CONFIG,
  TIMEOUT,
  makeTree,
  pick,
  fake,
  digits,
  lower,
  hex,
  fakeAccount,
  fakeWord,
  fakeToken,
  gitResult,
  git,
  initRepo,
  commitAll,
  makeRepo,
  overlayConfig,
  scan,
  shownText,
  rulesByFile,
  fakePath,
  wrappedGitleaksPath,
  skipLine,
  SKIP_MESSAGE,
  HISTORY_MESSAGE,
  forkRepo,
  treeOf,
  addedAndRemoved,
  step,
  gitScan,
  hits,
  type ScanResult,
} from "./support/leak-scan.ts";

// gitleaks の設定（.gitleaks.toml と tools/checks/gitleaks-default.toml）と、除外を効かなくするスクリプト
// tools/checks/leak-scan.sh が漏れを落とすことを確かめる（#1 の決定 3、受け入れ条件 1・2・3）。
// gitleaks の実行ファイルを PATH から起こす。`leak-check` のジョブが固定の版を置いてから打つ。
// 当てる値はすべて実行の時に生成した架空の値で、ソースには組み立ての手順だけを書く。
// 漏れの検査の結合テスト（tools/test/leak-scan*.integration.test.ts）のうち、このファイルは規則と出力の `describe` を持つ

/** スクリプトが報告に残す項目。当たった行・伏せた値・コミットの本文と作者を残さない */
const REPORT_KEYS = ["Commit", "EndLine", "File", "RuleID", "StartLine"];

/** 報告の当たりが持つ項目の名前（重ねず並べたもの） */
function reportKeys(result: ScanResult): string[] {
  return [...new Set(result.findings.flatMap((f) => Object.keys(f)))].sort();
}

/**
 * 架空の端点の資源の部分の作り方とサービスの部分。実行の時に繋ぐ（ソースに端点の形を書かず、今の木の探しに当たらない）
 */
const ENDPOINTS: [() => string, string][] = [
  [() => lower(10), "execute-api.us-west-2.amazonaws.com"],
  [() => lower(26), "lambda-url.us-west-2.on.aws"],
  [() => `d${lower(13)}`, "cloudfront.net"],
  [() => `${lower(8)}-login`, "auth.us-west-2.amazoncognito.com"],
  [() => `${lower(8)}.${lower(12)}.us-west-2`, "rds.amazonaws.com"],
  [() => lower(12), "s3.amazonaws.com"],
  [() => `nd-${lower(10)}`, "s3.us-west-2.amazonaws.com"],
  [() => `nd-${lower(10)}`, "s3-us-west-2.amazonaws.com"],
  [() => `nd-${lower(10)}`, "s3.dualstack.us-west-2.amazonaws.com"],
  [() => `nd-${lower(10)}`, "s3-website-us-west-2.amazonaws.com"],
];

/** 架空の値（許可に合わず、nd-factory の規則に合う）を規則ごとに `docs/` の下のファイルへ置いた木 */
function leakTree(realWord: string) {
  const account = fakeAccount();
  const arnAccount = fakeAccount();
  const role = fakeWord();
  const bucket = fake(() => `nd-${lower(12)}`, /^[a-z0-9-]+$/);
  const resources = [fake(() => `vpc-${hex(17)}`, /^vpc-[0-9a-f]{17}$/), fake(() => `sg-${hex(8)}`, /^sg-[0-9a-f]{8}$/)];
  const endpoints = ENDPOINTS.map(([resource, service]) =>
    fake(() => `${resource()}.${service}`, /^[a-z0-9.-]+\.(?:amazonaws\.com|on\.aws|cloudfront\.net|amazoncognito\.com)$/),
  );
  const files = {
    "docs/account.md": `作り物でないアカウント ${account} の行\n`,
    "docs/arn.md": `役割 arn:aws:iam::${arnAccount}:role/${role}\n`,
    "docs/s3.md": `置き場 arn:aws:s3:::${bucket}/key\n`,
    "docs/resource.md": resources.map((id) => `資源 ${id}\n`).join(""),
    "docs/endpoint.md": endpoints.map((host) => `端点 https://${host}/path\n`).join(""),
    "docs/real.md": `環境の名前 ${realWord} の行\n`,
  };
  return { files, values: [account, arnAccount, role, bucket, ...resources, ...endpoints, realWord] };
}

const ND_RULES_BY_FILE = {
  "docs/account.md": ["nd-aws-account-id"],
  "docs/arn.md": ["nd-aws-account-id", "nd-aws-arn"],
  "docs/s3.md": ["nd-aws-arn-s3"],
  "docs/resource.md": ["nd-aws-resource-id", "nd-aws-resource-id"],
  "docs/endpoint.md": Array.from({ length: ENDPOINTS.length }, () => "nd-aws-endpoint"),
};

describe("nd-factory の規則（.gitleaks.toml）", () => {
  it("架空の値を docs/ に置いた木で、.gitleaks.toml の規則がそれぞれ当たる", () => {
    const realWord = fakeWord();
    const root = makeTree(leakTree(realWord).files);
    const result = scan(root, ["dir", ND_CONFIG]);
    expect(result.status).toBe(1);
    expect(rulesByFile(result.findings)).toEqual(ND_RULES_BY_FILE);
  }, TIMEOUT);

  it("重ねた設定では .gitleaks.toml の規則に加えて、重ねた規則の語が当たる", () => {
    const realWord = fakeWord();
    const root = makeTree(leakTree(realWord).files);
    const result = scan(root, ["dir", overlayConfig(realWord)]);
    expect(result.status).toBe(1);
    expect(rulesByFile(result.findings)).toEqual({ ...ND_RULES_BY_FILE, "docs/real.md": ["nd-real-value"] });
  }, TIMEOUT);

  it("報告と標準出力・標準エラーに当てた値が現れない", () => {
    const realWord = fakeWord();
    const { files, values } = leakTree(realWord);
    const root = makeTree(files);
    const result = scan(root, ["dir", overlayConfig(realWord)]);
    expect(result.findings.length).toBeGreaterThan(0);
    const shown = shownText(result);
    expect(values.filter((value) => shown.includes(value))).toEqual([]);
    expect(result.output).toContain("leak-scan: 当たり nd-aws-arn docs/arn.md:1");
    expect(reportKeys(result)).toEqual(REPORT_KEYS);
  }, TIMEOUT);

  it("--paths を渡さなければ、ファイルの名前に入った秘密の値を記録と報告に出さず、名前の順の番号に替える", () => {
    const realWord = fakeWord();
    const root = makeTree({
      [`docs/${realWord}.md`]: `環境の名前 ${realWord} の行\n`,
      "docs/account.md": `アカウント ${fakeAccount()}\n`,
    });
    const result = scan(root, ["dir", overlayConfig(realWord)], { paths: false });
    expect(result.status).toBe(1);
    const shown = shownText(result);
    expect(shown).not.toContain(realWord);
    expect(shown).not.toContain("docs/");
    expect(result.findings.map((f) => [f.RuleID, f.File, f.StartLine]).sort()).toEqual([
      ["nd-aws-account-id", "file-1", 1],
      ["nd-real-value", "file-2", 1],
    ]);
    expect(result.output).toContain("leak-scan: 当たり nd-real-value file-2:1");
    expect(result.output).toContain("--paths");
    expect(reportKeys(result)).toEqual(REPORT_KEYS);
  }, TIMEOUT);

  it("1 つの行に別の規則の値が並んでも、どの当たりの出力にも行の残りが現れない", () => {
    const realWord = fakeWord();
    const account = fakeAccount();
    const role = fakeWord();
    const vpc = fake(() => `vpc-${hex(17)}`, /^vpc-[0-9a-f]{17}$/);
    const values = [account, role, vpc, realWord];
    const root = makeTree({ "docs/line.md": `役割 arn:aws:iam::${account}:role/${role} 資源 ${vpc} 名前 ${realWord}\n` });
    const result = scan(root, ["dir", overlayConfig(realWord)]);
    expect(result.status).toBe(1);
    expect(result.findings.map((f) => [f.RuleID, f.File, f.StartLine]).sort()).toEqual([
      ["nd-aws-account-id", "docs/line.md", 1],
      ["nd-aws-arn", "docs/line.md", 1],
      ["nd-aws-resource-id", "docs/line.md", 1],
      ["nd-real-value", "docs/line.md", 1],
    ]);
    const shown = shownText(result);
    expect(values.filter((value) => shown.includes(value))).toEqual([]);
    expect(shown).not.toContain("role/");
  }, TIMEOUT);

  it("隣り合う 12 桁を 1 文字の区切りでそれぞれ当て、英数字に接した数と作り物の値は当てない", () => {
    const lines = [
      ...[",", ";", " ", "\t", "|", ":", "/", "-", "_"].map((sep) => [fakeAccount(), fakeAccount(), fakeAccount()].join(sep)),
      `123456789012,${fakeAccount()}`,
      `${fakeAccount()},123456789012,210987654321`,
      `00000000-0000-7000-8000-${digits(12)},${fakeAccount()}`,
      `spr_00000000-0000-7000-8000-${digits(12)}`,
      `x${fakeAccount()} ${fakeAccount()}x ${digits(13)}`,
      `prod_${fakeAccount()} ${fakeAccount()}_role`,
    ];
    const root = makeTree({ "docs/list.md": `${lines.join("\n")}\n` });
    const result = scan(root, ["dir", ND_CONFIG]);
    const perLine: Record<number, number> = {};
    for (const f of result.findings) perLine[f.StartLine] = (perLine[f.StartLine] ?? 0) + 1;
    // 区切りごとに 3 件。作り物の値と UUID の最後の組は数えず、英数字に接した数と 13 桁は当てない
    expect(perLine).toEqual({ 1: 3, 2: 3, 3: 3, 4: 3, 5: 3, 6: 3, 7: 3, 8: 3, 9: 3, 10: 1, 11: 1, 12: 1, 15: 2 });
    expect(result.findings.filter((f) => f.StartLine === 9).map((f) => f.RuleID).sort()).toEqual([
      "nd-aws-account-id",
      "nd-aws-account-id",
      "nd-aws-account-id-joined",
    ]);
  }, TIMEOUT);

  it("文書の区切り（<…> の自動のリンク・波括弧）に接した実際の名前を、置き場所の記号として許さない", () => {
    const host = fake(() => `d${lower(13)}`, /^d[a-z]{13}$/);
    const bucket = fake(() => `nd-${lower(10)}`, /^nd-[a-z]{10}$/);
    const regional = fake(() => `nd-${lower(10)}`, /^nd-[a-z]{10}$/);
    const root = makeTree({
      "docs/autolink.md": `端点 <${host}.${"cloudfront.net"}>\n`,
      "docs/brace.md": `置き場 {arn:aws:s3:::${bucket}}\n`,
      "docs/s3-autolink.md": `端点 <https://${regional}.${"s3.us-west-2.amazonaws.com"}/key>\n`,
      "docs/arn-autolink.md": `役割 <arn:aws:iam::${fakeAccount()}:role/${lower(8)}>\n`,
    });
    const result = scan(root, ["dir", ND_CONFIG]);
    expect(result.status).toBe(1);
    expect(rulesByFile(result.findings)).toEqual({
      "docs/autolink.md": ["nd-aws-endpoint"],
      "docs/brace.md": ["nd-aws-arn-s3"],
      "docs/s3-autolink.md": ["nd-aws-endpoint"],
      "docs/arn-autolink.md": ["nd-aws-account-id", "nd-aws-arn"],
    });
  }, TIMEOUT);

  it.each([
    ["(.gitleaks.toml)", () => ND_CONFIG],
    ["(重ねた設定)", () => overlayConfig(`nd${lower(10)}`)],
  ])("作り物の値だけの木では当たらない %s", (_label, config) => {
    const uuidTail = digits(12);
    const root = makeTree({
      "docs/fake.md": [
        "アカウント 123456789012 と別のアカウント 210987654321",
        "役割 arn:aws:iam::123456789012:role/acme-deploy",
        `作り物の UUID spr_00000000-0000-7000-8000-${uuidTail}`,
        `13 桁の数 ${digits(13)}`,
        "置き場 arn:aws:s3:::<bucket> と arn:aws:s3:::${AssetsBucket} と arn:aws:s3:::amzn-s3-demo-bucket",
        `端点 https://amzn-s3-demo-bucket.${"s3.us-west-2.amazonaws.com"} と amzn-s3-demo-bucket.${"s3.amazonaws.com"}`,
        "端点 https://<api-id>.execute-api.<region>.amazonaws.com と https://${ApiId}.execute-api.${AWS::Region}.amazonaws.com",
        "端点 https://acme-cognito-login.auth.us-west-2.amazoncognito.com と https://EXAMPLE1234.cloudfront.net",
        "端点 https://<prefix>-<environment>-login.auth.<リージョン>.amazoncognito.com",
        "端点 https://<bucket>.s3.<region>.amazonaws.com と ${AssetsBucket}.s3.${AWS::Region}.amazonaws.com と <bucket>.s3-us-west-2.amazonaws.com",
        "端点 https://s3.us-west-2.amazonaws.com/acme-assets と 置き場 arn:aws:s3:::<bucket>/key と 役割 arn:aws:iam::123456789012:role/${RoleName}",
        "",
      ].join("\n"),
    });
    const result = scan(root, ["dir", config()]);
    expect(result.findings).toEqual([]);
    expect(result.status).toBe(0);
  }, TIMEOUT);

  it("どの UUID でも最後の組の 12 桁は当てず、UUID の形でない 12 桁は当てる", () => {
    const uuid = (upper: boolean) => {
      const h = (n: number) => (upper ? hex(n).toUpperCase() : hex(n));
      return `${h(8)}-${h(4)}-${h(4)}-${h(4)}-${digits(12)}`;
    };
    const root = makeTree({
      "apps/ids.test.ts": [
        `const id = "${uuid(false)}";`,
        `const upper = "${uuid(true)}";`,
        `const prefixed = "ses_${uuid(false)}_x";`,
        "",
      ].join("\n"),
      "docs/not-uuid.md": [`3 組だけ ${hex(4)}-${hex(4)}-${hex(4)}-${fakeAccount()}`, `区切りの後 ${hex(8)}:${fakeAccount()}`, ""].join("\n"),
    });
    const result = scan(root, ["dir", ND_CONFIG]);
    expect(rulesByFile(result.findings)).toEqual({ "docs/not-uuid.md": ["nd-aws-account-id", "nd-aws-account-id"] });
  }, TIMEOUT);

  it("可逆の WebP に現れる 3 の並びは木と履歴で当てず、WebP のほかの 12 桁と、ほかのファイルの 3 の並びは当てる（#3415）", () => {
    // 並びは、両端の 1 桁だけが別の数字になりうる。値はソースに書かず、実行の時に繋ぐ
    const threes = "3".repeat(10);
    const runs = [`3${threes}3`, `0${threes}3`, `2${threes}3`, `3${threes}7`];
    const binary = (values: string[]) =>
      Buffer.concat(values.flatMap((value) => [Buffer.from([0x00, 0x99, 0x0e]), Buffer.from(value), Buffer.from([0xf3, 0x00, 0x0a])]));
    const files = {
      "docs/run.webp": binary(runs),
      "docs/account.webp": binary([fakeAccount()]),
      "docs/run.md": `アカウント ${runs[0]}\n`,
      "docs/run.webp.md": `アカウント ${runs[1]}\n`,
    };
    const expected = {
      "docs/account.webp": ["nd-aws-account-id"],
      "docs/run.md": ["nd-aws-account-id"],
      "docs/run.webp.md": ["nd-aws-account-id"],
    };
    expect(rulesByFile(scan(treeOf(files), ["dir", ND_CONFIG]).findings)).toEqual(expected);
    const { root, base } = addedAndRemoved(files);
    expect(rulesByFile(gitScan(root, ND_CONFIG, base).findings)).toEqual(expected);
  }, TIMEOUT);

  it("package-lock.json の名前のファイルに置いた 12 桁も当たる（既定の全体の許可を読まない）", () => {
    const root = makeTree({ "package-lock.json": `{ "account": "${fakeAccount()}" }\n` });
    const result = scan(root, ["dir", ND_CONFIG]);
    expect(rulesByFile(result.findings)).toEqual({ "package-lock.json": ["nd-aws-account-id"] });
  }, TIMEOUT);

  it("生成物の JSON に並ぶ整数の上限値は、区切って読む位置をどうずらしても当たらない（#557）", () => {
    // 上限値の 1 行（22 バイト）より多くずらし、約 100 KB の区切りを行のどの位置にも当てる
    const shifts = Array.from({ length: 32 }, (_, i) => i);
    const value = (shift: number) => ({
      pad: "x".repeat(shift),
      groups: Array.from({ length: 20 }, () => Array.from({ length: 400 }, () => Number.MAX_SAFE_INTEGER)),
    });
    const tree = (text: (v: unknown) => string) => treeOf(Object.fromEntries(shifts.map((s) => [`${s}.json`, text(value(s))])));
    // 空行の無い JSON では当たる（この入力で区切りが数の途中に来ることの確かめ）
    const plain = scan(tree((v) => JSON.stringify(v, null, 2)), ["dir", ND_CONFIG]);
    expect(new Set(plain.findings.map((f) => f.RuleID))).toEqual(new Set(["nd-aws-account-id"]));
    for (const text of [json, flatJson]) {
      const result = scan(tree(text), ["dir", ND_CONFIG]);
      expect(result.findings, text.name).toEqual([]);
      expect(result.status, result.output).toBe(0);
    }
  }, TIMEOUT);
});

describe("既定の規則（tools/checks/gitleaks-default.toml）", () => {
  it("根に nd-factory の規則だけの .gitleaks.toml がある木でも、dir の探しで架空の token が既定の規則で当たる", () => {
    const root = makeTree({ ".gitleaks.toml": readFileSync(ND_CONFIG, "utf8"), "docs/token.md": `token ${fakeToken()}\n` });
    const result = scan(root, ["dir", DEFAULT_CONFIG]);
    expect(result.status).toBe(1);
    expect(rulesByFile(result.findings)).toEqual({ "docs/token.md": ["github-pat"] });
  }, TIMEOUT);

  it("根に nd-factory の規則だけの .gitleaks.toml がある木でも、git の探しで架空の token が既定の規則で当たる", () => {
    const { root } = makeRepo({ ".gitleaks.toml": readFileSync(ND_CONFIG, "utf8"), "docs/token.md": `token ${fakeToken()}\n` }, "token");
    const result = scan(root, ["git", DEFAULT_CONFIG]);
    expect(result.status).toBe(1);
    expect(rulesByFile(result.findings)).toEqual({ "docs/token.md": ["github-pat"] });
  }, TIMEOUT);

  it("設定を渡さずにスクリプトを打つと、探さずに失敗する", () => {
    const root = makeTree({ "docs/token.md": `token ${fakeToken()}\n` });
    const result = spawnSync("bash", [SCRIPT, "dir"], { cwd: root, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("設定");
    expect(result.stdout).not.toContain("leaks found");
    expect(result.stderr).not.toContain("leaks found");
  }, TIMEOUT);
});

describe("履歴の探し", () => {
  it("途中のコミットで足して後で消した値が、分岐点からの git の探しで当たる", () => {
    const { root, head: base } = makeRepo({ "docs/a.md": "はじめ\n" }, "base");
    write(root, "docs/a.md", `はじめ\nアカウント ${fakeAccount()}\n`);
    const added = commitAll(root, "add");
    write(root, "docs/a.md", "はじめ\n");
    commitAll(root, "remove");
    expect(scan(root, ["dir", ND_CONFIG]).findings).toEqual([]);
    const result = scan(root, ["git", ND_CONFIG, "--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.findings.map((f) => [f.RuleID, f.File, f.Commit])).toEqual([["nd-aws-account-id", "docs/a.md", added]]);
    expect(result.output).toContain(`leak-scan: 当たり nd-aws-account-id docs/a.md:2 ${added}`);
  }, TIMEOUT);

  it("git の探しの出力と報告に、当たったコミットの本文が現れない", () => {
    const root = makeTree({ "docs/a.md": "はじめ\n" });
    initRepo(root);
    const subject = fakeWord();
    write(root, "docs/a.md", `はじめ\nアカウント ${fakeAccount()}\n`);
    commitAll(root, `add ${subject}`);
    const result = scan(root, ["git", ND_CONFIG]);
    expect(result.status).toBe(1);
    expect(result.findings.map((f) => f.RuleID)).toEqual(["nd-aws-account-id"]);
    expect(shownText(result)).not.toContain(subject);
  }, TIMEOUT);

  it("マージのコミットの競合の解消でだけ足して後で消した値が、マージのコミットの当たりとして報告される", () => {
    const { root, head: base } = makeRepo({ "docs/a.md": "はじめ\n" }, "base");
    git(root, "checkout", "-q", "-b", "side");
    write(root, "docs/a.md", "枝の側\n");
    commitAll(root, "side");
    git(root, "checkout", "-q", "main");
    write(root, "docs/a.md", "主の側\n");
    commitAll(root, "main");
    // 競合させ、解消の中でだけ値を足す
    const merge = gitResult(root, "merge", "-q", "side");
    expect(merge.status).not.toBe(0);
    write(root, "docs/a.md", `主の側\n枝の側\nアカウント ${fakeAccount()}\n`);
    git(root, "add", "-A");
    // CI の git は競合のマージのメッセージを空にし得るので、メッセージを明示する
    git(root, "commit", "-q", "-m", "merge the side branch");
    const mergeCommit = git(root, "rev-parse", "HEAD");
    // 競合を解いたコミットがマージのコミット（親が 2 つ）であること
    expect(git(root, "rev-list", "--parents", "-n", "1", "HEAD").split(" ")).toHaveLength(3);
    write(root, "docs/a.md", "主の側\n枝の側\n");
    commitAll(root, "remove");
    expect(scan(root, ["dir", ND_CONFIG]).findings).toEqual([]);
    const result = scan(root, ["git", ND_CONFIG, "--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.findings.map((f) => [f.RuleID, f.File, f.Commit])).toContainEqual([
      "nd-aws-account-id",
      "docs/a.md",
      mergeCommit,
    ]);
  }, TIMEOUT);

  it("途中のコミットで足して後で消した token が、分岐点からの git の探しで既定の規則に当たる", () => {
    const { root, head: base } = makeRepo({ "docs/a.md": "はじめ\n" }, "base");
    write(root, "docs/a.md", `はじめ\ntoken ${fakeToken()}\n`);
    const added = commitAll(root, "add");
    write(root, "docs/a.md", "はじめ\n");
    commitAll(root, "remove");
    expect(scan(root, ["dir", DEFAULT_CONFIG]).findings).toEqual([]);
    const result = scan(root, ["git", DEFAULT_CONFIG, "--range", `${base}..HEAD`]);
    expect(result.status).toBe(1);
    expect(result.findings.map((f) => [f.RuleID, f.File, f.Commit])).toEqual([["github-pat", "docs/a.md", added]]);
  }, TIMEOUT);

  it("git で読めない範囲を渡すと、当たり無しで通さずに失敗する", () => {
    const { root } = makeRepo({ "docs/a.md": `アカウント ${fakeAccount()}\n` }, "base");
    const result = scan(root, ["git", ND_CONFIG, "--range", `${"0".repeat(40)}..HEAD`]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("範囲");
    expect(result.reportText).toBeNull();
  }, TIMEOUT);
});

/**
 * 診断にファイルの名前を載せる偽の gitleaks を置いた PATH を返す（v8.30.1 の dir は読めないファイルの診断などに名前を載せる。
 * 実物で起こす条件は実行の環境に依るので、出力の扱いだけを偽の実行ファイルで確かめる）。本物を打った後に診断の行を足す
 */
function fakeGitleaksPath(diagnostic: string, stderrLine = `4:08PM INF stderr ${diagnostic}`, trailingLines = 0): string {
  return wrappedGitleaksPath([
    `echo "stdout ${diagnostic}"`,
    `printf '%s\\n' '${stderrLine}' >&2`,
    `for ((i = 0; i < ${trailingLines}; i++)); do echo "filler line $i of the scan log, no level word here" >&2; done`,
  ]);
}

describe("gitleaks の生の出力", () => {
  for (const mode of ["dir", "git"] as const) {
    it(`${mode} の探しで、--paths を渡さなければ gitleaks の標準出力と標準エラーに載ったファイルの名前を出さない`, () => {
      const realWord = fakeWord();
      const { root } = makeRepo({ "a.md": "中身\n" }, "first");
      const env = { ...process.env, PATH: fakeGitleaksPath(`docs/${realWord}.md`) };
      const hidden = scan(root, [mode, ND_CONFIG], { paths: false, env });
      expect(hidden.status).toBe(0);
      expect(hidden.output).not.toContain(realWord);
      const shown = scan(root, [mode, ND_CONFIG], { env });
      expect(shown.status).toBe(0);
      expect(shown.output).toContain(`INF stderr docs/${realWord}.md`);
    }, TIMEOUT);
  }
});

/** gitleaks v8.30.1 が当たりのあるときに標準エラーへ出す件数の 1 行（色の制御の列を含む実物の形） */
function gitleaksCountLine(count: number): string {
  const esc = "\u001b";
  return `${esc}[90m4:08PM${esc}[0m ${esc}[31mWRN${esc}[0m ${esc}[1mleaks found: ${count}${esc}[0m`;
}

describe("読めずに飛ばした対象", () => {
  for (const mode of ["dir", "git"] as const) {
    it(`${mode} の探しで、gitleaks が警告を出して 0 で終えても、当たり無しとして通さず、ファイルの名前を出さない`, () => {
      const realWord = fakeWord();
      const { root } = makeRepo({ "a.md": "中身\n" }, "first");
      const env = { ...process.env, PATH: fakeGitleaksPath("中身", skipLine(`docs/${realWord}.md`)) };
      const hidden = scan(root, [mode, ND_CONFIG], { paths: false, env });
      expect(hidden.status).toBe(1);
      expect(hidden.output).toContain(SKIP_MESSAGE);
      expect(hidden.output).not.toContain(realWord);
      const shown = scan(root, [mode, ND_CONFIG], { env });
      expect(shown.status).toBe(1);
      expect(shown.output).toContain(SKIP_MESSAGE);
    }, TIMEOUT);
  }

  it("gitleaks が当たりで出す WRN の件数の行（時刻 WRN leaks found: <件数>）だけなら、警告か誤りと見なさない", () => {
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    const env = { ...process.env, PATH: fakeGitleaksPath("中身", gitleaksCountLine(2)) };
    const result = scan(root, ["dir", ND_CONFIG], { paths: false, env });
    expect(result.status).toBe(0);
    expect(result.output).not.toContain(SKIP_MESSAGE);
  }, TIMEOUT);

  it("飛ばした対象の警告の末尾がたまたま件数の行と同じ文言でも、当たり無しとして通さない", () => {
    const realWord = fakeWord();
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    // 色を外すと「4:08PM WRN skipping file: ... path=docs/<語> WRN leaks found: 2」になり、末尾が件数の行と同じになる
    const env = { ...process.env, PATH: fakeGitleaksPath("中身", skipLine(`docs/${realWord} WRN leaks found: 2`)) };
    const result = scan(root, ["dir", ND_CONFIG], { paths: false, env });
    expect(result.status).toBe(1);
    expect(result.output).toContain(SKIP_MESSAGE);
    expect(result.output).not.toContain(realWord);
  }, TIMEOUT);

  it("警告の後にパイプの容量を超える出力が続いても、当たり無しとして通さない", () => {
    const realWord = fakeWord();
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    // 1 行が約 50 バイトで 1 万行（約 500KB）。パイプの容量（Linux の既定は 64KiB）を超える
    const env = { ...process.env, PATH: fakeGitleaksPath("中身", skipLine(`docs/${realWord}.md`), 10000) };
    const result = scan(root, ["dir", ND_CONFIG], { paths: false, env });
    expect(result.status).toBe(1);
    expect(result.output).toContain(SKIP_MESSAGE);
    expect(result.output).not.toContain(realWord);
  }, TIMEOUT);

  // root は権限によらず読めるので、実物の gitleaks で飛ばさせられない
  it.skipIf(process.getuid?.() === 0)("dir の探しで、読めないファイルとディレクトリがあれば実物の gitleaks でも失敗する", () => {
    const root = makeTree({ "a.md": "中身\n", "c.md": "中身\n", "sec/b.md": "中身\n" });
    chmodSync(join(root, "c.md"), 0o000);
    chmodSync(join(root, "sec"), 0o000);
    try {
      const result = scan(root, ["dir", DEFAULT_CONFIG], { paths: false });
      expect(result.status).toBe(1);
      expect(result.output).toContain(SKIP_MESSAGE);
      expect(result.output).not.toContain("c.md");
    } finally {
      chmodSync(join(root, "sec"), 0o755);
      chmodSync(join(root, "c.md"), 0o644);
    }
  }, TIMEOUT);
});

describe("除外の拒み", () => {
  const allowLine = () => `アカウント ${fakeAccount()} # gitleaks:allow\n`;

  it("dir の探しで、値の行に gitleaks:allow だけを付けた値が対象の規則の当たりとして報告される", () => {
    const root = makeTree({ "docs/allow.md": allowLine() });
    const result = scan(root, ["dir", ND_CONFIG]);
    expect(result.status).toBe(1);
    expect(rulesByFile(result.findings)).toEqual({ "docs/allow.md": ["nd-aws-account-id"] });
  }, TIMEOUT);

  it("git の探しで、値の行に gitleaks:allow だけを付けた値が対象の規則の当たりとして報告される", () => {
    const { root } = makeRepo({ "docs/allow.md": allowLine() }, "allow");
    const result = scan(root, ["git", ND_CONFIG]);
    expect(result.status).toBe(1);
    expect(rulesByFile(result.findings)).toEqual({ "docs/allow.md": ["nd-aws-account-id"] });
  }, TIMEOUT);

  it("dir の探しで、根に追跡していない .gitleaksignore を置くと、名前を示して探さずに失敗する", () => {
    const root = makeTree({ "docs/a.md": `アカウント ${fakeAccount()}\n`, ".gitleaksignore": "docs/a.md:nd-aws-account-id:1\n" });
    const result = scan(root, ["dir", ND_CONFIG]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(".gitleaksignore");
    expect(result.reportText).toBeNull();
  }, TIMEOUT);

  it("git の探しで、根に追跡している .gitleaksignore を置くと、名前を示して探さずに失敗する", () => {
    const { root } = makeRepo({ "docs/a.md": `アカウント ${fakeAccount()}\n`, ".gitleaksignore": "docs/a.md:nd-aws-account-id:1\n" }, "ignore");
    const result = scan(root, ["git", ND_CONFIG]);
    expect(result.status).not.toBe(0);
    expect(result.output).toContain(".gitleaksignore");
    expect(result.reportText).toBeNull();
  }, TIMEOUT);
});

/** `--paths` を渡さないときに、gitleaks の生の出力を伏せたことを知らせる固定の 1 行 */
const HIDDEN_NOTE = "leak-scan: gitleaks の出力はファイルの名前を含み得るので伏せた。手元で同じ引数に --paths を足して打つと出る";
/** `--paths` を渡さないときに、当たりのファイルの名前を伏せたことを知らせる固定の 1 行 */
const NAMES_NOTE = "leak-scan: ファイルの名前は伏せた。手元で同じ引数に --paths を足して打つと出る";

/**
 * 標準エラーへ `stderrLine` を出し、報告に `report` を書き（`null` なら書かない）、`exitCode` で終える偽の gitleaks を置いた PATH を返す
 */
function fakeGitleaksReportPath(stderrLine: string, report: string | null, exitCode: number): string {
  return fakePath("gitleaks", [
    "#!/usr/bin/env bash",
    'report=""',
    'while (($# > 0)); do if [[ "$1" == --report-path ]]; then report="$2"; shift 2; else shift; fi; done',
    `printf '%s\\n' '${stderrLine}' >&2`,
    ...(report === null ? [] : [`printf '%s' '${report}' >"$report"`]),
    `exit ${exitCode}`,
  ]);
}

/** スクリプトを打ち、終了コードと、標準出力・標準エラーそれぞれの `leak-scan:` で始まる行を返す */
function scanLines(cwd: string, args: string[], env: NodeJS.ProcessEnv): { status: number | null; stdout: string[]; stderr: string[] } {
  const result = spawnSync("bash", [SCRIPT, ...args], { cwd, encoding: "utf8", env });
  const lines = (text: string) => text.split("\n").filter((line) => line.startsWith("leak-scan:"));
  return { status: result.status, stdout: lines(result.stdout), stderr: lines(result.stderr) };
}

describe("生の出力を伏せた知らせ", () => {
  for (const mode of ["dir", "git"] as const) {
    it(`${mode} の探しで報告を読めなければ、--paths を渡さないときだけ、読めない行の直後に伏せた知らせを 1 行出して 1 で終える`, () => {
      const realWord = fakeWord();
      const { root } = makeRepo({ "a.md": "中身\n" }, "first");
      const env = { ...process.env, PATH: fakeGitleaksReportPath(`stderr docs/${realWord}.md`, null, 3) };
      const hidden = scanLines(root, [mode, ND_CONFIG], env);
      expect(hidden.status).toBe(1);
      expect(hidden.stdout).toEqual([]);
      const history = mode === "git" ? [HISTORY_MESSAGE] : [];
      expect(hidden.stderr).toEqual([
        "leak-scan: gitleaks の報告を読めない（終了コード 3）",
        HIDDEN_NOTE,
        ...history,
        ...(mode === "git" ? [NAMES_NOTE] : []),
      ]);
      const shown = scanLines(root, [mode, ND_CONFIG, "--paths"], env);
      expect(shown.status).toBe(1);
      expect(shown.stderr).toEqual(["leak-scan: gitleaks の報告を読めない（終了コード 3）", ...history]);
    }, TIMEOUT);
  }

  it("報告が配列でなくても、--paths を渡さなければ読めない行の直後に伏せた知らせを出す", () => {
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    const env = { ...process.env, PATH: fakeGitleaksReportPath("stderr 中身", "{}", 0) };
    const result = scanLines(root, ["dir", ND_CONFIG], env);
    expect(result.status).toBe(1);
    expect(result.stderr).toEqual(["leak-scan: gitleaks の報告を読めない（終了コード 0）", HIDDEN_NOTE]);
  }, TIMEOUT);

  it("警告か誤りが出れば、--paths を渡さないときだけ、警告か誤りの行の直後に伏せた知らせを 1 行出して 1 で終える", () => {
    const realWord = fakeWord();
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    const env = { ...process.env, PATH: fakeGitleaksReportPath(skipLine(`docs/${realWord}.md`), "[]", 0) };
    const hidden = scanLines(root, ["dir", ND_CONFIG], env);
    expect(hidden.status).toBe(1);
    expect(hidden.stdout).toEqual([]);
    expect(hidden.stderr).toEqual([`${SKIP_MESSAGE}。読めずに飛ばした対象があり得るので、当たり無しとして通さない`, HIDDEN_NOTE]);
    const shown = scanLines(root, ["dir", ND_CONFIG, "--paths"], env);
    expect(shown.status).toBe(1);
    expect(shown.stderr).toEqual([`${SKIP_MESSAGE}。読めずに飛ばした対象があり得るので、当たり無しとして通さない`]);
  }, TIMEOUT);

  it("警告か誤りと当たりが同時なら、--paths を渡さないとき、警告か誤りの行・伏せた知らせ・件数の行・名前を伏せた知らせの順に出す", () => {
    const realWord = fakeWord();
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    const report = JSON.stringify([
      { RuleID: "nd-aws-account-id", File: `docs/${realWord}.md`, StartLine: 2, EndLine: 2, Commit: "", Match: "x", Secret: "y" },
    ]);
    const env = { ...process.env, PATH: fakeGitleaksReportPath(skipLine(`docs/${realWord}.md`), report, 1) };
    const hidden = scanLines(root, ["dir", ND_CONFIG], env);
    expect(hidden.status).toBe(1);
    expect(hidden.stdout).toEqual(["leak-scan: 当たり nd-aws-account-id file-1:2"]);
    expect(hidden.stderr).toEqual([
      `${SKIP_MESSAGE}。読めずに飛ばした対象があり得るので、当たり無しとして通さない`,
      HIDDEN_NOTE,
      "leak-scan: 当たり 1 件",
      NAMES_NOTE,
    ]);
    const shown = scanLines(root, ["dir", ND_CONFIG, "--paths"], env);
    expect(shown.status).toBe(1);
    expect(shown.stdout).toEqual([`leak-scan: 当たり nd-aws-account-id docs/${realWord}.md:2`]);
    expect(shown.stderr).toEqual([`${SKIP_MESSAGE}。読めずに飛ばした対象があり得るので、当たり無しとして通さない`, "leak-scan: 当たり 1 件"]);
  }, TIMEOUT);

  it("報告を読めて警告か誤りが無ければ、--paths を渡さなくても伏せた知らせを出さない", () => {
    const { root } = makeRepo({ "a.md": "中身\n" }, "first");
    const env = { ...process.env, PATH: fakeGitleaksReportPath("stderr 中身", "[]", 0) };
    const result = scanLines(root, ["dir", ND_CONFIG], env);
    expect(result.status).toBe(0);
    expect(result.stdout).toEqual([]);
    expect(result.stderr).toEqual([]);
  }, TIMEOUT);
});

// ここから #98: サービスの token、絞った許可

const base64url = (length: number) => pick("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_", length);

/** token の中の ID（16 進 12 字）。全部が数字になると nd-aws-account-id も当たるので、1 字目を英字にする */
const idHex = () => `${pick("abcdef", 1)}${hex(11)}`;

/** 架空の委任の token（`ndfd_`）か手元のマシンの登録の token（`ndfm_`）かミッションの証明（`ndfs_`） */
const serviceToken = (head: "ndfd" | "ndfm" | "ndfs") =>
  fake(() => `${head}_usr_${idHex()}.id_${idHex()}.${base64url(43)}`, /^ndf[dms]_usr_[0-9a-f]{12}\.id_[0-9a-f]{12}\.[0-9A-Za-z_-]{43}$/);

describe("サービスの token（#98 の 1）", () => {
  it("委任の token と登録の token とミッションの証明が、今の木と途中のコミットの両方で当たる", () => {
    const files = { "docs/d.md": `${serviceToken("ndfd")}\n`, "docs/m.md": `${serviceToken("ndfm")}\n`, "docs/s.md": `${serviceToken("ndfs")}\n` };
    const tree = scan(treeOf(files), ["dir", ND_CONFIG]);
    expect(tree.status).toBe(1);
    expect(rulesByFile(tree.findings)).toEqual({ "docs/d.md": ["nd-delegation-token"], "docs/m.md": ["nd-machine-token"], "docs/s.md": ["nd-mission-token"] });
    const { root, base, added } = addedAndRemoved(files);
    const history = gitScan(root, ND_CONFIG, base);
    expect(history.status).toBe(1);
    expect(hits(history)).toEqual([
      ["nd-delegation-token", "docs/d.md", added],
      ["nd-machine-token", "docs/m.md", added],
      ["nd-mission-token", "docs/s.md", added],
    ]);
  }, TIMEOUT);
});

describe("絞った許可（#98 の 5・決定 5）", () => {
  const S3 = "s3.amazonaws.com";
  const cognito = "auth.us-west-2.amazoncognito.com";
  const s3Arn = "arn:aws:s3:::";
  const iam = `arn:aws:iam::${"123456789012"}:`;
  const word = () => `nd${lower(10)}`;

  it("main の履歴の旧い値の許可は、並べたコミットの外では効かない", () => {
    const { root, base } = forkRepo();
    step(root, { "e.md": `https://acme-bucket.s3.${"us-west-2.amazonaws.com"}/p\n${s3Arn}acme-assets\n` });
    expect(rulesByFile(gitScan(root, ND_CONFIG, base).findings)).toEqual({ "e.md": ["nd-aws-arn-s3", "nd-aws-endpoint"] });
  }, TIMEOUT);

  it("サービス名と DNS の接尾辞に大文字を混ぜた端点も当たる", () => {
    const endpoints = [
      `${word()}.${"Execute-API.us-west-2.AmazonAWS.com"}`,
      `${word()}.${"Lambda-URL.us-west-2.On.AWS"}`,
      `d${lower(13)}.${"CloudFront.NET"}`,
      `${word()}.${"Auth.us-west-2.AmazonCognito.COM"}`,
      `${word()}.${lower(12)}.us-west-2.${"RDS.AmazonAWS.com"}`,
      `${word()}.${"S3.US-West-2.AMAZONAWS.COM"}`,
    ];
    const root = makeTree({ "e.md": endpoints.map((host) => `https://${host}/p\n`).join("") });
    const result = scan(root, ["dir", ND_CONFIG]);
    expect(result.findings.filter((f) => f.RuleID === "nd-aws-endpoint").map((f) => f.StartLine).sort((a, b) => a - b)).toEqual(endpoints.map((_, i) => i + 1));
    expect(result.status).toBe(1);
  }, TIMEOUT);

  it("実際の名前になり得る端点・置き場・ARN・資源の ID は当たる", () => {
    const endpoints = [
      `data-example.com-logs.${S3}`,
      `real-<env>.${S3}`,
      `${word()}.example.com.${"s3-website-us-west-2.amazonaws.com"}`,
      `${word()}-EXAMPLE-${word()}.${"cloudfront.net"}`,
      `EXAMPLE1234.${"execute-api.us-west-2.amazonaws.com"}`,
      `acme-${word()}.${S3}`,
      `acme-${word()}-login.${cognito}`,
      // infra のテストが組み立てる端点と同じ値
      `${["acme", "test", "login"].join("-")}.${cognito}`,
      `amzn-s3-demo-${word()}-${word()}-s3alias.${S3}`,
    ];
    const buckets = ["data-example.com-logs", `acme-${word()}`, `amzn-s3-demo-${word()}-${word()}-s3alias`, `real-${word()}`];
    const arns = [
      `${iam}role/${word()}`,
      `${iam}role/acme-${word()}`,
      `${iam}role/${word()}-EXAMPLE`,
      `${iam}role/${word()}.example.com`,
      `${iam}role/<name>-${word()}`,
    ];
    const root = makeTree({
      "e.md": endpoints.map((host) => `https://${host}/p\n`).join(""),
      "s.md": buckets.map((name) => `${s3Arn}${name}\n`).join(""),
      "a.md": arns.map((arn) => `${arn}\n`).join(""),
      "r.md": `vpc-${["1234", "5678", "9012"].join("")}${hex(5)}\n`,
    });
    const result = scan(root, ["dir", ND_CONFIG]);
    const lines = (rule: string) => result.findings.filter((f) => f.RuleID === rule).map((f) => f.StartLine).sort((a, b) => a - b);
    expect(lines("nd-aws-endpoint")).toEqual(endpoints.map((_, i) => i + 1));
    expect(lines("nd-aws-arn-s3")).toEqual(buckets.map((_, i) => i + 1));
    expect(lines("nd-aws-arn")).toEqual(arns.map((_, i) => i + 1));
    expect(lines("nd-aws-resource-id")).toEqual([1]);
  }, TIMEOUT);
});
