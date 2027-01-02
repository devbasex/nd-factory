import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// CI と開発の道具の版の固定（#1364）。固定はどれも、Renovate が新しい版の Pull Request で上げるか、使うたびに最新を解く例外のどちらかにする。
// 固定を新しく足して、そのどちらにも当たらなければ落ちる。決まりと例外の理由は docs/nd-factory/detail/ci.md の「道具とイメージの版」にある
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const RENOVATE_PATH = ".github/renovate.json";

/** 見つけた版の固定。`start`・`end` は固定の値そのものの、ファイルの中の位置 */
export type Pin = { file: string; kind: string; value: string; line: string; start: number; end: number };

/** 版の固定の書き方。1 つ目の組が固定の値そのもの */
const PIN_PATTERNS: { kind: string; pattern: RegExp }[] = [
  { kind: "commit", pattern: /\b([0-9a-f]{40})\b/g },
  { kind: "checksum", pattern: /\b([0-9a-f]{64})\b/g },
  { kind: "version-variable", pattern: /\b[A-Z][A-Z0-9_]*VERSION\b["']?\s*[=:]\s*["']?(v?\d+(?:\.\d+)+)/g },
  { kind: "package-version", pattern: /(?<![\w/.@-])((?:@[a-z0-9-]+\/)?[a-z0-9][\w.-]*@v?\d+\.\d+\.\d+)/g },
  { kind: "action-tag", pattern: /\buses:\s*([^\s@#]+@(?![0-9a-f]{40}\b)[^\s#]+)/g },
  { kind: "release-url", pattern: /(releases\/download\/v?\d+\.\d+[\w.-]*)/g },
  { kind: "image-tag", pattern: /(?:\bimage:\s*|^FROM\s+(?:--platform=\S+\s+)?)([\w./-]+:[\w.-]*\d[\w.-]*)/gm },
];

/** 探すファイル（CI と開発の道具の定義）。セッションのコンテナ（apps/nd-runtime/）は #1363 が受け持つ */
export function isScanned(file: string): boolean {
  if (file.startsWith(".github/") || file === ".node-version" || file === "ndf-pin.json" || file === "docs/nd-factory/help-page.json" || file === "package.json") return true;
  if (/^docs\/operations\/[^/]+\.ya?ml$/.test(file)) return true;
  if (file === "apps/api/src/modules/connectors/browser/Dockerfile") return true;
  if (!file.startsWith("tools/") || file.startsWith("tools/test/")) return false;
  return /\.(sh|py|ya?ml|ts)$/.test(file) || /(^|\/)Dockerfile[^/]*$/.test(file) || file.endsWith("/package.json");
}

/** `text` の中の版の固定。`.node-version` は中身の全体を 1 つの固定にする */
export function findPins(file: string, text: string): Pin[] {
  const lineOf = (start: number) => {
    const end = text.indexOf("\n", start);
    return text.slice(text.lastIndexOf("\n", start - 1) + 1, end === -1 ? text.length : end);
  };
  if (file === ".node-version") {
    const value = text.trim();
    const start = text.indexOf(value);
    return [{ file, kind: "node-version", value, line: value, start, end: start + value.length }];
  }
  return PIN_PATTERNS.flatMap(({ kind, pattern }) =>
    [...text.matchAll(pattern)].map((match) => {
      const value = match[1] ?? "";
      const start = (match.index ?? 0) + match[0].lastIndexOf(value);
      return { file, kind, value, line: lineOf(start).trim(), start, end: start + value.length };
    }),
  );
}

/** Renovate の設定のうち、このテストが読む鍵 */
export type RenovateConfig = {
  enabledManagers?: string[];
  customManagers?: { managerFilePatterns?: string[]; matchStrings?: string[]; datasourceTemplate?: string; depNameTemplate?: string; packageNameTemplate?: string }[];
  packageRules?: { enabled?: boolean; matchPackageNames?: string[]; matchDepNames?: string[]; matchManagers?: string[]; allowedVersions?: string; groupName?: string; versioning?: string }[];
};

/** Renovate の `/…/` の形の正規表現を、JavaScript の正規表現にする */
function renovateRegex(source: string, flags = ""): RegExp {
  const slashed = /^\/(.*)\/$/.exec(source);
  return new RegExp(slashed ? (slashed[1] ?? "") : source, flags);
}

/** package.json の別名の依存（`"別名": "npm:本当の名前@版"`）のうち、Renovate の規則が別名を名指して上げるものか */
function managedNpmAlias(pin: Pin, config: RenovateConfig): boolean {
  const alias = /^"([^"]+)":\s*"npm:/.exec(pin.line)?.[1];
  if (alias === undefined || !(config.enabledManagers ?? []).includes("npm")) return false;
  // Renovate は規則を上から順に当て、後に当たった値を使う
  const rule = (config.packageRules ?? []).findLast(
    ({ enabled, matchManagers, matchPackageNames, matchDepNames }) =>
      enabled !== undefined && (matchManagers?.includes("npm") ?? true) && matchPackageNames === undefined && (matchDepNames?.includes(alias) ?? true),
  );
  return rule?.enabled ?? true;
}

/** Renovate が上げる固定か。customManagers の正規表現が値を含んで当たるか、github-actions・nodenv・npm の別名が受け持つ形か */
export function managedByRenovate(pin: Pin, text: string, config: RenovateConfig): boolean {
  const managers = config.enabledManagers ?? [];
  if (pin.kind === "node-version") return managers.includes("nodenv");
  if (pin.kind === "commit" && /^\.github\/workflows\/[^/]+\.ya?ml$/.test(pin.file) && new RegExp(`\\buses:\\s*[^\\s@#]+@${pin.value}\\b`).test(pin.line)) {
    return managers.includes("github-actions");
  }
  if (pin.file === "package.json" && managedNpmAlias(pin, config)) return true;
  if (!managers.includes("custom.regex")) return false;
  return (config.customManagers ?? []).some(
    (manager) =>
      (manager.managerFilePatterns ?? []).some((source) => renovateRegex(source).test(pin.file)) &&
      (manager.matchStrings ?? []).some((source) =>
        [...text.matchAll(renovateRegex(source, "g"))].some((match) => (match.index ?? 0) <= pin.start && pin.end <= (match.index ?? 0) + match[0].length),
      ),
  );
}

/**
 * Renovate が上げない固定の例外。行に `line` を含む固定を許す。理由と「何に合わせた最新か」は
 * docs/nd-factory/detail/ci.md の「道具とイメージの版」の例外の表と同じにする
 */
export const PIN_EXCEPTIONS: { file: string; line: string; reason: string }[] = [
  {
    file: "tools/mock-viewer/Dockerfile",
    line: "FROM node:24-alpine",
    reason: "手元でだけ組むモックのビューアー。組むたびに 24 系の最新を取る（Lambda の Node.js のメジャー版に合わせる）",
  },
  {
    file: "apps/api/src/modules/connectors/browser/Dockerfile",
    line: "FROM public.ecr.aws/lambda/nodejs:24",
    reason: "ブラウザーの関数の土台。組むたびに 24 系の最新を取る（ほかの Lambda の Node.js のメジャー版に合わせる）",
  },
];

/** Renovate が上げず、例外にも無い固定を `<ファイル>: <行>` で返す */
export function unmanagedPins(files: { file: string; text: string }[], config: RenovateConfig): string[] {
  return files.flatMap(({ file, text }) =>
    findPins(file, text)
      .filter((pin) => !managedByRenovate(pin, text, config))
      .filter((pin) => !PIN_EXCEPTIONS.some((exception) => exception.file === pin.file && pin.line.includes(exception.line)))
      .map((pin) => `${pin.file}: ${pin.line}`),
  );
}

function trackedFiles(): string[] {
  const result = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ls-files が失敗した: ${result.stderr}`);
  return result.stdout.split("\n").filter(Boolean);
}

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const renovate = JSON.parse(read(RENOVATE_PATH)) as RenovateConfig;

/** `allowedVersions` を持つ規則のうち、`name` を名指す規則の値 */
function allowedVersionsOf(match: (rule: NonNullable<RenovateConfig["packageRules"]>[number]) => boolean): string | undefined {
  return renovate.packageRules?.find((rule) => match(rule) && rule.allowedVersions !== undefined)?.allowedVersions;
}

describe("版の固定を見つける", () => {
  const config: RenovateConfig = {
    enabledManagers: ["github-actions", "custom.regex"],
    customManagers: [{ managerFilePatterns: ["/^tools/a\\.sh$/"], matchStrings: ["TOOL_VERSION=(?<currentValue>\\d+\\.\\d+\\.\\d+)"] }],
  };
  const sha = "a".repeat(40);

  it.each<[string, string, string]>([
    ["ワークフローの外の動作の SHA", ".github/workflows/x.yml", `      - uses: acme/action@${sha} # v1.0.0\n`],
    ["customManagers が読む版の変数", "tools/a.sh", "TOOL_VERSION=1.2.3\n"],
  ])("Renovate が上げる固定は当たらない: %s", (_label, file, text) => {
    expect(findPins(file, text)).not.toEqual([]);
    expect(unmanagedPins([{ file, text }], config)).toEqual([]);
  });

  it.each<[string, string, string]>([
    ["customManagers が読まないファイルの版の変数", "tools/b.sh", "TOOL_VERSION=1.2.3\n"],
    ["要約値で固定した、読まれないイメージ", ".github/workflows/x.yml", `    image: acme/tool:1.2@sha256:${"b".repeat(64)}\n`],
    ["版のタグで呼ぶ動作", ".github/workflows/x.yml", "      - uses: acme/action@v1.2.3\n"],
    ["コミットで取る別のリポジトリ", ".github/workflows/x.yml", `          ref: ${sha}\n`],
    ["版で入れる npm のパッケージ", "tools/x/Dockerfile", "RUN npm install acme-tool@1.2.3\n"],
    ["版の数字で取る配布の資産", "tools/a.sh", "curl -O https://example.com/releases/download/v1.2.3/tool.tar.gz\n"],
    ["版のタグで取るイメージ", "tools/x/Dockerfile", "FROM acme/base:1.2\n"],
  ])("Renovate が上げない固定は当たる: %s", (_label, file, text) => {
    expect(unmanagedPins([{ file, text }], config)).not.toEqual([]);
  });

  it("customManagers が当たっても、固定の値を含まない当たりでは許さない", () => {
    const text = `TOOL_VERSION=1.2.3\nSUM=${"c".repeat(64)}\n`;
    expect(unmanagedPins([{ file: "tools/a.sh", text }], config)).toEqual([`tools/a.sh: SUM=${"c".repeat(64)}`]);
  });

  it(".node-version は nodenv を使うときだけ許す", () => {
    const file = { file: ".node-version", text: "24.1.0\n" };
    expect(unmanagedPins([file], { enabledManagers: ["nodenv"] })).toEqual([]);
    expect(unmanagedPins([file], {})).toEqual([".node-version: 24.1.0"]);
  });
});

describe("npm の別名の依存", () => {
  const file = { file: "package.json", text: '    "acme-alias": "npm:acme@1.2.3",\n' };
  const off = { matchManagers: ["npm"], enabled: false };
  const on = { matchManagers: ["npm"], matchDepNames: ["acme-alias"], enabled: true };

  it("別名を名指して上げる規則が後にあるときだけ許す", () => {
    expect(unmanagedPins([file], { enabledManagers: ["npm"], packageRules: [off, on] })).toEqual([]);
    expect(unmanagedPins([file], { enabledManagers: ["npm"], packageRules: [off] })).toHaveLength(1);
    expect(unmanagedPins([file], { enabledManagers: ["npm"], packageRules: [on, off] })).toHaveLength(1);
    expect(unmanagedPins([file], { enabledManagers: [], packageRules: [on] })).toHaveLength(1);
  });
});

describe("CI と開発の道具の版", () => {
  it("どの固定も、Renovate が上げるか、理由つきの例外にある", () => {
    const files = trackedFiles()
      .filter(isScanned)
      .map((file) => ({ file, text: read(file) }));
    expect(files.length).toBeGreaterThan(0);
    expect(unmanagedPins(files, renovate)).toEqual([]);
  });

  it("例外は、どれも今ある固定に当たる（使わなくなった例外を残さない）", () => {
    const pins = PIN_EXCEPTIONS.map(({ file }) => file).flatMap((file) => findPins(file, read(file)));
    expect(PIN_EXCEPTIONS.filter((exception) => !pins.some((pin) => pin.file === exception.file && pin.line.includes(exception.line)))).toEqual([]);
  });

  it("Node.js のメジャー版は、Lambda の実行環境・.node-version・Renovate の上限・モックのビューアーでそろう", () => {
    const runtimes = new Set(
      ["infra/lib/node-function.ts", "infra/lib/pipeline-stack.ts"].flatMap((file) => [...read(file).matchAll(/Runtime\.NODEJS_(\d+)_X/g)].map((match) => match[1])),
    );
    expect(runtimes.size).toBe(1);
    const [major] = [...runtimes];
    expect(read(".node-version").trim()).toMatch(new RegExp(`^${major}\\.\\d+\\.\\d+$`));
    expect(allowedVersionsOf((rule) => rule.matchManagers?.includes("nodenv") === true)).toBe(`/^${major}\\./`);
    expect(read("tools/mock-viewer/Dockerfile")).toMatch(new RegExp(`^FROM node:${major}-alpine$`, "m"));
  });

  it("ヘルプの NDF の commit と tag を、正式版のタグごとに、ndf-pin.json とは別の Pull Request で上げる", () => {
    const managersOf = (file: string) => (renovate.customManagers ?? []).filter(({ managerFilePatterns = [] }) => managerFilePatterns.some((source) => renovateRegex(source).test(file)));
    const [help, ...others] = managersOf("docs/nd-factory/help-page.json");
    const [pin] = managersOf("ndf-pin.json");
    expect(others).toEqual([]);

    const { source } = JSON.parse(read("docs/nd-factory/help-page.json")) as { source: { repository: string; commit: string; tag: string } };
    const found = renovateRegex(help?.matchStrings?.[0] ?? "").exec(read("docs/nd-factory/help-page.json"))?.groups;
    expect({ ...found }).toEqual({ currentDigest: source.commit, currentValue: source.tag });
    expect([help?.datasourceTemplate, help?.packageNameTemplate]).toEqual(["github-tags", source.repository]);

    // Renovate は依存の名前ごとに Pull Request を分け、groupName が同じなら 1 つにまとめる。版の規則は、パッケージの名前で両方に当たる
    expect(help?.depNameTemplate).not.toBe(pin?.depNameTemplate);
    const rules = (renovate.packageRules ?? []).filter(({ matchPackageNames, matchManagers }) => matchManagers === undefined && matchPackageNames?.includes(source.repository));
    expect(rules.map(({ groupName }) => groupName)).toEqual([undefined]);
    const versioning = new RegExp((rules[0]?.versioning ?? "").replace(/^regex:/, ""));
    expect([source.tag, `${source.tag}-rc.1`, "mcp-x--v1.2.3"].map((tag) => versioning.test(tag))).toEqual([true, false, false]);
  });

  it("Renovate は既定のブランチへ出す Pull Request を、CI が通ったときだけ自分でマージする", () => {
    const config = renovate as RenovateConfig & { automerge?: unknown; platformAutomerge?: unknown; baseBranches?: unknown; baseBranchPatterns?: unknown; ignoreTests?: unknown };
    expect([config.automerge, config.platformAutomerge, config.ignoreTests]).toEqual([true, false, undefined]);
    expect([config.baseBranches, config.baseBranchPatterns]).toEqual([undefined, undefined]);
  });
});
