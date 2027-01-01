import { describe, expect, it } from "vitest";

import { isCommentOnly } from "../checks/src/comment-only.ts";
import { changedFiles, connectorBrowserLine, isOutsideE2e, scopeLine, type GitResult, type GitRun } from "../checks/src/e2e-scope.ts";

// e2e を打つかを決めるスクリプトの単体テスト（#1779・#2031）。偽の git だけを使い、子プロセスを起こさない

/** 決まった答えを返す偽の git。呼ばれた引数を `calls` に残す */
function fakeGit(answer: GitResult): { git: GitRun; calls: (readonly string[])[] } {
  const calls: (readonly string[])[] = [];
  const git: GitRun = (args) => {
    calls.push(args);
    return answer;
  };
  return { git, calls };
}

const listed = (...paths: string[]): GitResult => ({ status: 0, stdout: paths.map((path) => `${path}\0`).join("") });

type Side = { mode?: string; text: string | null };

/** 変わったファイルごとの前後の中身を返す偽の git。`null` は、そのファイルが無いことを表す */
function repoGit(files: Record<string, { before: Side; after: Side }>): GitRun {
  const blobs = new Map<string, string>();
  const describeSide = ({ mode = "100644", text }: Side, id: string) => {
    if (text === null) return { mode: "000000", id: "0000" };
    blobs.set(id, text);
    return { mode, id };
  };
  const raw = Object.entries(files).map(([path, { before, after }], index) => {
    const old = describeSide(before, `old${String(index)}`);
    const now = describeSide(after, `new${String(index)}`);
    const status = before.text === null ? "A" : after.text === null ? "D" : "M";
    return `:${old.mode} ${now.mode} ${old.id} ${now.id} ${status}\0${path}\0`;
  });
  return (args) => {
    if (args[0] === "diff") return { status: 0, stdout: raw.join("") };
    const text = blobs.get(args.at(-1) ?? "");
    return text === undefined ? { status: 128, stdout: "" } : { status: 0, stdout: text };
  };
}

const edited = (before: string, after: string) => ({ before: { text: before }, after: { text: after } });
const codeEdit = edited("const a = 1;", "const a = 2;");
const commentEdit = edited("// 旧い名前\nconst a = 1;\n", "// フロント\nconst a = 1;\n");

describe("isOutsideE2e", () => {
  // e2e が読まない置き場（#1779 の文書と、#1824 で広げた置き場）
  it.each([
    "docs/nd-factory/detail/ci.md",
    "docs/nd-factory/glossary.json",
    "README.md",
    ".ndf/policy.md",
    ".ndf/project.json",
    "infra/lib/app-stack.ts",
    "apps/api/test/modules/users.test.ts",
    "apps/nd-runtime/test/wording.test.ts",
    "apps/web/test/i18n.test.ts",
    "apps/browser-extension/test/extension.test.ts",
    "packages/contracts/test/rows.test.ts",
    "packages/core/test/clock.test.ts",
    "tools/checks/src/e2e-scope.ts",
    "tools/test/ci-definition.test.ts",
    ".github/workflows/docs-pages.yml",
    ".github/renovate.json",
    ".claude/skills/x/SKILL.md",
    "knip.jsonc",
  ])("%s は e2e の外", (path) => {
    expect(isOutsideE2e(path)).toBe(true);
  });

  // e2e が読む置き場と、決められない置き場（打つ側に倒す）
  it.each([
    "apps/web/src/app.tsx",
    "apps/web/e2e/support/network.ts",
    "apps/web/playwright.config.ts",
    "apps/web/docs/x.ts",
    "apps/browser-extension/src/background.ts",
    "apps/browser-extension/public/manifest.json",
    "apps/browser-extension/e2e/origin.spec.ts",
    "apps/api/src/modules/local/index.ts",
    "apps/nd-runtime/src/main.ts",
    "apps/nd-runtime/package.json",
    "packages/contracts/src/operations.ts",
    "packages/contracts/generated/dummy/users.get.json",
    "packages/core/src/clock.ts",
    "tools/test/support/temp-root.ts",
    ".github/workflows/ci.yml",
    ".github/actions/setup/action.yml",
    "package.json",
    "package-lock.json",
    ".node-version",
    "tsconfig.base.json",
    "unknown-new-place/x.ts",
  ])("%s は e2e が読むか、決められない", (path) => {
    expect(isOutsideE2e(path)).toBe(false);
  });
});

describe("changedFiles・scopeLine", () => {
  it("基点と先端の分岐点からの差を NUL 区切りで読む", () => {
    const { git, calls } = fakeGit(listed("docs/a.md", "名前 に 空白.md"));
    expect(changedFiles(git, "base1", "head1")).toEqual(["docs/a.md", "名前 に 空白.md"]);
    expect(calls).toEqual([["diff", "--name-only", "-z", "base1...head1"]]);
  });

  it("e2e の外のファイルだけの変更なら打たず、1 つでも e2e が読むコードの変更があれば打つ", () => {
    expect(scopeLine(repoGit({ "docs/a.md": codeEdit, "infra/lib/app-stack.ts": codeEdit }), "b", "h")).toBe("e2e=false");
    expect(scopeLine(repoGit({ "docs/a.md": codeEdit, "apps/web/src/app.tsx": codeEdit }), "b", "h")).toBe("e2e=true");
  });

  it("e2e が読む置き場のファイルがどれもコメントだけの変更なら打たず、1 つでもコードが変われば打つ", () => {
    expect(scopeLine(repoGit({ "packages/contracts/src/a.ts": commentEdit, "apps/api/src/b.ts": commentEdit, "docs/a.md": codeEdit }), "b", "h")).toBe("e2e=false");
    expect(scopeLine(repoGit({ "packages/contracts/src/a.ts": commentEdit, "apps/api/src/b.ts": codeEdit }), "b", "h")).toBe("e2e=true");
  });

  it.each([
    ["足した", { before: { text: null }, after: { text: "// a\n" } }],
    ["消した", { before: { text: "// a\n" }, after: { text: null } }],
    ["実行の権限を変えた", { before: { text: "// a\n" }, after: { text: "// b\n", mode: "100755" } }],
  ])("%s ファイルは、中身がコメントだけでも打つ", (_label, change) => {
    expect(scopeLine(repoGit({ "apps/web/src/a.ts": change }), "b", "h")).toBe("e2e=true");
  });

  it("名前の変更は、消したファイルと足したファイルに分けて読む", () => {
    const calls: (readonly string[])[] = [];
    const moved = repoGit({ "apps/web/src/a.ts": { before: { text: "x" }, after: { text: null } }, "docs/a.ts": { before: { text: null }, after: { text: "x" } } });
    const git: GitRun = (args) => {
      calls.push(args);
      return moved(args);
    };
    expect(scopeLine(git, "b", "h")).toBe("e2e=true");
    expect(calls).toEqual([["diff", "--raw", "--no-abbrev", "--no-renames", "-z", "b...h"]]);
  });

  it("中身を読めないファイルがあれば打つ", () => {
    const readable = repoGit({ "apps/web/src/a.ts": commentEdit });
    expect(scopeLine((args) => (args[0] === "diff" ? readable(args) : { status: null, stdout: "" }), "b", "h")).toBe("e2e=true");
  });

  it("変わったファイルが 0 件なら、決められないので打つ", () => {
    expect(scopeLine(repoGit({}), "b", "h")).toBe("e2e=true");
  });

  it("基点が空（push・定期・手動の実行）なら git を読まずに e2e=true", () => {
    const { git, calls } = fakeGit(listed("docs/a.md"));
    expect(scopeLine(git, "", "")).toBe("e2e=true");
    expect(calls).toEqual([]);
  });

  it("git が失敗したら例外にし、e2e を飛ばさない", () => {
    expect(() => scopeLine(fakeGit({ status: 128, stdout: "" }).git, "b", "h")).toThrow("git diff が終了コード 128 で失敗した（b...h）");
    expect(() => scopeLine(fakeGit({ status: null, stdout: "" }).git, "b", "h")).toThrow("終了コード null");
  });
});

describe("isCommentOnly", () => {
  it.each([
    ["行のコメントの言い換え", "a.ts", "const a = 1; // 旧い名前", "const a = 1; // フロント"],
    ["JSDoc を足す", "a.ts", "export type A = { b: string };", "/** 形 */\nexport type A = {\n  /** 名前 */\n  b: string };"],
    ["コメントを消し、字下げと空行を変える", "a.ts", "function f() {\n  /* a */ return 1;\n}", "\nfunction f() {\n\n    return 1;\n}\n"],
    ["JSX の子のコメント", "a.tsx", "const a = <p>\n  {/* 旧い名前 */}\n  <b />\n</p>;", "const a = <p>\n  {/* フロント */}\n  <b />\n</p>;"],
    ["JSX の子にコメントを足す", "a.tsx", "const a = <p>\n  <b />\n</p>;", "const a = <p>\n  {/* a */}\n  <b />\n</p>;"],
    ["CSS のコメントと空白", "a.css", "/* 旧い名前 */\n.a .b { color: red; }", ".a  /* x */ .b {\n  color: red /* 赤 */;\n}\n"],
  ])("%s は、コメントと空白だけの変更", (_label, path, before, after) => {
    expect(isCommentOnly(path, before, after)).toBe(true);
  });

  it.each([
    ["式の値", "a.ts", "const a = 1;", "const a = 2;"],
    ["前に付く演算子", "a.ts", "f(-a);", "f(+a);"],
    ["型", "a.ts", "let a: string;", "let a: number;"],
    ["改行で変わる return の値", "a.ts", "function f() { return 1 }", "function f() { return\n1 }"],
    ["コメントに見える文字列", "a.ts", 'const a = "// 旧い名前";', 'const a = "// フロント";'],
    ["テンプレートの中のコメントに見える文字", "a.ts", "const a = `/* 旧い名前 */ ${b}`;", "const a = `/* フロント */ ${b}`;"],
    ["テストの名前", "a.spec.ts", 'test("旧い名前を開く", () => {});', 'test("フロントを開く", () => {});'],
    ["コードをコメントにする", "a.ts", "f();", "// f();"],
    ["表示する文", "a.tsx", "const a = <p>旧い名前</p>;", "const a = <p>フロント</p>;"],
    ["表示に出る空白", "a.tsx", "const a = <p>a <b /></p>;", "const a = <p>a<b /></p>;"],
    ["コメントに見える表示の文", "a.tsx", "const a = <p>// 旧い名前</p>;", "const a = <p>// フロント</p>;"],
    ["束ねる道具への指示", "a.ts", "import(/* @vite-ignore */ a);", "import(a);"],
    ["起動の行", "a.ts", "#!/usr/bin/env node\nf();", "#!/usr/bin/env bash\nf();"],
    ["CSS の値", "a.css", ".a { color: red; }", ".a { color: blue; }"],
    ["CSS の子孫を選ぶ空白", "a.css", ".a .b { color: red; }", ".a.b { color: red; }"],
    ["CSS のコメントに見える文字列", "a.css", '.a { content: "/* a */"; }', '.a { content: "/* b */"; }'],
    ["CSS のコメントに見える url", "a.css", ".a { background: url(/*a*/x.png); }", ".a { background: url(/*b*/x.png); }"],
  ])("%s の変更は、コメントだけではない", (_label, path, before, after) => {
    expect(isCommentOnly(path, before, after)).toBe(false);
  });

  it.each([
    ["種類を知らない", "a.sh", "# a", "# b"],
    ["TypeScript として解析できない", "a.ts", "const = ; // a", "const = ; // b"],
    ["CSS として解析できない", "a.css", ".a { /* a */", ".a { /* b */"],
    ["UTF-8 として読めない", "a.ts", "// \uFFFD", "// a"],
  ])("%s ファイルは決められないので、コメントだけとしない", (_label, path, before, after) => {
    expect(isCommentOnly(path, before, after)).toBe(false);
  });
});

describe("connectorBrowserLine（ブラウザーの関数の結合テストを打つか。#3819）", () => {
  it.each([
    "apps/api/src/modules/connectors/browser/run.ts",
    "apps/api/src/modules/connectors/login.ts",
    "apps/api/src/entries/connector-browser-fn.ts",
    "apps/api/test/connector-browser.integration.test.ts",
    "apps/api/package.json",
    "packages/contracts/src/connector-login.ts",
    ".github/workflows/ci.yml",
  ])("%s を変えたら、関わらないファイルと一緒でも打つ", (path) => {
    expect(connectorBrowserLine(repoGit({ "docs/a.md": codeEdit, [path]: codeEdit }), "b", "h")).toBe("connector_browser=true");
  });

  it("関わるファイルを消しても打つ", () => {
    expect(connectorBrowserLine(repoGit({ "apps/api/src/modules/connectors/browser/run.ts": { before: { text: "const a = 1;" }, after: { text: null } } }), "b", "h")).toBe("connector_browser=true");
  });

  it("関わらないファイルだけか、関わるファイルのコメントだけの変更なら打たない", () => {
    const git = repoGit({ "apps/web/src/app.tsx": codeEdit, "apps/api/src/modules/local/index.ts": codeEdit, "package-lock.json": codeEdit, "apps/api/src/modules/connectors/login.ts": commentEdit });
    expect(connectorBrowserLine(git, "b", "h")).toBe("connector_browser=false");
  });

  it("定期・手動の回（基点が空）では打たない", () => {
    expect(connectorBrowserLine(repoGit({ "apps/api/src/modules/connectors/login.ts": codeEdit }), "", "")).toBe("connector_browser=false");
  });

  it("git が失敗したら、打たないと答えずに投げる", () => {
    expect(() => connectorBrowserLine(fakeGit({ status: 128, stdout: "" }).git, "b", "h")).toThrow();
  });
});
