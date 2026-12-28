import { describe, expect, it } from "vitest";
import { EDITOR_FILE_LIMITS, editorFileRequest, editorPathOf, isSecretFile, renamedEditorPath, splitEditorPath } from "../src/editor-files.ts";

// エディターのファイルの操作の要求の形（session-editor.md の「軽いエディターに替える」の「決めたこと」）

const SHA = "a".repeat(64);

describe("ファイルの操作の要求", () => {
  it("名前の変更のほかの 6 つの操作の形を受ける。一覧の空の path は作業場所の根", () => {
    const good = [
      { op: "list", path: "" },
      { op: "list", path: "src" },
      { op: "read", path: "src/a.ts" },
      { op: "write", path: "src/a.ts", content: "x", base: SHA },
      { op: "write", path: "src/new.ts", content: "", base: null },
      { op: "find", query: "lib" },
      { op: "grep", query: "needle" },
      { op: "watch", paths: ["src/a.ts", ".worktrees/run/1/src/a.ts"] },
    ];
    for (const value of good) expect(editorFileRequest(value), JSON.stringify(value)).toEqual(value);
  });

  it("サブリポジトリのファイルは /<owner>/<name>/ から始まる path で受ける。根を受けるのは一覧だけで、上の階層へは出られない", () => {
    const good = [
      { op: "list", path: "/acme/api" },
      { op: "list", path: "/acme/api/src" },
      { op: "read", path: "/acme/api/src/a.ts" },
      { op: "write", path: "/acme/.github/a.ts", content: "x", base: null },
      { op: "watch", paths: ["src/a.ts", "/acme/api/src/a.ts"] },
    ];
    for (const value of good) expect(editorFileRequest(value), JSON.stringify(value)).toEqual(value);
    const bad = ["/acme/api", "/acme/api/", "/acme", "/", "//acme/api/a", "/acme/../a.ts", "/../etc/a", "/acme/api/../web/a.ts", "/acme/api/-rf", "/acme/api//a", "/acme/api/a\nb"];
    for (const path of bad) expect(editorFileRequest({ op: "read", path }), path).toBeNull();
    for (const path of ["/", "/acme", "/acme/..", "/acme/api/"]) expect(editorFileRequest({ op: "list", path }), path).toBeNull();
  });

  it("リポジトリの path は、分けると元のリポジトリと相対の path に戻る", () => {
    for (const path of ["", "src/a.ts"]) expect(splitEditorPath(editorPathOf("acme/api", path))).toEqual({ repo: "acme/api", path });
    expect(splitEditorPath("acme/api/a.ts")).toEqual({ repo: null, path: "acme/api/a.ts" });
  });

  it("作業場所の外を指す path・要約値の無い保存・空の検索・知らない操作は受けない", () => {
    const bad = [
      null,
      { op: "read", path: "../etc/passwd" },
      { op: "read", path: "/etc/passwd" },
      { op: "read", path: "src/../../x" },
      { op: "read", path: "-rf" },
      { op: "list", path: "." },
      { op: "write", path: "a.ts", content: "x" },
      { op: "write", path: "a.ts", content: "x", base: "abc" },
      { op: "write", path: "a.ts", content: 1, base: null },
      { op: "find", query: "  " },
      { op: "grep", query: "a\nb" },
      { op: "grep", query: "x".repeat(EDITOR_FILE_LIMITS.maxQueryChars + 1) },
      { op: "watch", paths: ["../x"] },
      { op: "watch", paths: Array.from({ length: EDITOR_FILE_LIMITS.maxWatched + 1 }, (_, i) => `f${i}`) },
      { op: "delete", path: "a.ts" },
    ];
    for (const value of bad) expect(editorFileRequest(value), JSON.stringify(value)).toBeNull();
  });

  // NOTE: 現状固定（#1728 のリファクタリングの前に、要求の形の読み方を今の出力で固定する）。根拠は仕様でなく今の出力
  it("余分な欄を落とし、物でない値・操作の無い値・形の違う欄は受けない（現状固定）", () => {
    expect(editorFileRequest({ op: "read", path: "a.ts", extra: 1 })).toEqual({ op: "read", path: "a.ts" });
    expect(editorFileRequest({ op: "list", path: "", content: "x" })).toEqual({ op: "list", path: "" });
    expect(editorFileRequest({ op: "write", path: "a.ts", content: "x", base: null, query: "q" })).toEqual({ op: "write", path: "a.ts", content: "x", base: null });
    expect(editorFileRequest({ op: "find", query: "q", path: "a.ts" })).toEqual({ op: "find", query: "q" });
    expect(editorFileRequest({ op: "watch", paths: [], path: "a.ts" })).toEqual({ op: "watch", paths: [] });
    const bad = ["read", 1, [], {}, { path: "a.ts" }, { op: "list" }, { op: "list", path: 1 }, { op: "read" }, { op: "write", content: "x", base: null }, { op: "find" }, { op: "grep", query: 1 }, { op: "watch" }, { op: "watch", paths: "a.ts" }, { op: "watch", paths: [1] }];
    for (const value of bad) expect(editorFileRequest(value), JSON.stringify(value)).toBeNull();
  });

  it("名前の変更は、同じフォルダーの中の新しい path になる。サブリポジトリのファイルも同じ", () => {
    expect(renamedEditorPath("notes.txt", "memo.md")).toBe("memo.md");
    expect(renamedEditorPath("src/lib.ts", ".env")).toBe("src/.env");
    expect(renamedEditorPath("/acme/api/notes.txt", "名前 1.txt")).toBe("/acme/api/名前 1.txt");
    expect(editorFileRequest({ op: "rename", path: "src/lib.ts", name: "main.ts", base: null })).toEqual({ op: "rename", path: "src/lib.ts", name: "main.ts" });
  });

  it.each([
    ["空", ""],
    ["/ を含む", "a/b"],
    ["上の階層", "../x"],
    ["制御文字を含む", "a\nb"],
    ["DEL を含む", "a\u007fb"],
    ["- で始まる", "-rf"],
    [".", "."],
    ["..", ".."],
    [".git", ".git"],
    ["255 バイトを超える", "a".repeat(256)],
    ["字数は少ないが 255 バイトを超える", "あ".repeat(86)],
  ])("名前の変更は、受けない名前（%s）を断る", (_, name) => {
    expect(renamedEditorPath("src/lib.ts", name)).toBeNull();
    expect(editorFileRequest({ op: "rename", path: "src/lib.ts", name })).toBeNull();
  });

  it("名前の変更は、255 バイトちょうどの名前を受け、作業場所の外の path・名前の無い要求・長すぎて開けない path になる名前を断る", () => {
    expect(renamedEditorPath("src/lib.ts", "あ".repeat(85))).toBe(`src/${"あ".repeat(85)}`);
    for (const value of [{ op: "rename", path: "../x", name: "a" }, { op: "rename", path: "a.ts" }, { op: "rename", path: "a.ts", name: 1 }, { op: "rename", path: `${"d/".repeat(500)}a`, name: "b".repeat(100) }]) expect(editorFileRequest(value), JSON.stringify(value)).toBeNull();
  });

  it("秘密を含みうるファイルの名前を見分ける", () => {
    for (const path of [".env", "app/.env.local", "certs/server.pem", "id_ed25519", ".npmrc"]) expect(isSecretFile(path), path).toBe(true);
    for (const path of ["src/env.ts", "README.md", "keys.ts"]) expect(isSecretFile(path), path).toBe(false);
  });
});
