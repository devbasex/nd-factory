import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { EditorFileEvent } from "@nd-factory/core/editor-files";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEditorFiles, type EditorFiles, editorFilesCommand } from "../src/editor-files.ts";

// エディターのファイルの操作の、コンテナの中の側（session-editor.md の「軽いエディターに替える」の「決めたこと」）。
// 本物の git の作業場所を一時の置き場に作り、作業場所の外（リンクの先・.git の中）を断ること、要約値が合うときだけ書くこと、検索と変わった知らせを確かめる

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

let place: string;
let root: string;
let outside: string;
let files: EditorFiles;
const events: EditorFileEvent[] = [];

beforeEach(async () => {
  place = await mkdtemp(join(tmpdir(), "nd-editor-files-"));
  root = join(place, "demo");
  outside = join(place, "outside");
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(outside);
  await writeFile(join(outside, "secret.txt"), "outside-content\n");
  await writeFile(join(root, "src/lib.ts"), "export const needle = 1;\n");
  await writeFile(join(root, "notes.txt"), "a needle line\n");
  await writeFile(join(root, ".env"), "TOKEN=needle-value\n");
  await writeFile(join(root, ".gitignore"), "ignored/\n");
  await mkdir(join(root, "ignored"));
  await writeFile(join(root, "ignored/needle.txt"), "needle\n");
  await symlink(join(outside, "secret.txt"), join(root, "out-link.txt"));
  await symlink(outside, join(root, "out-dir"));
  await symlink("src/lib.ts", join(root, "in-link.ts"));
  execFileSync("git", ["init", "-q", root]);
  execFileSync("git", ["-C", root, "add", "src/lib.ts", ".gitignore"]);
  events.length = 0;
  files = await createEditorFiles(root, { emit: (event) => events.push(event), watchMs: 20 });
});

afterEach(async () => {
  files.close();
  await rm(place, { recursive: true, force: true });
});

describe("一覧と読む", () => {
  it("一覧はフォルダーを先に並べ、.git を出さず、外を指すリンクは outside として出す", async () => {
    const reply = await files.handle({ op: "list", path: "" });
    expect(reply).toMatchObject({ ok: true });
    const entries = "entries" in reply ? reply.entries : [];
    expect(entries.map((one) => one.name)).not.toContain(".git");
    expect(entries.filter((one) => one.kind === "directory").map((one) => one.name)).toEqual(["ignored", "src"]);
    expect(entries).toEqual(expect.arrayContaining([{ name: "out-link.txt", kind: "outside" }, { name: "out-dir", kind: "outside" }, { name: "in-link.ts", kind: "file" }, { name: "notes.txt", kind: "file" }]));
  });

  it("読むと中身と中身の SHA-256 を返す。中を指すリンクは開ける", async () => {
    expect(await files.handle({ op: "read", path: "src/lib.ts" })).toEqual({ ok: true, content: "export const needle = 1;\n", sha256: sha("export const needle = 1;\n") });
    expect(await files.handle({ op: "read", path: "in-link.ts" })).toMatchObject({ ok: true, content: "export const needle = 1;\n" });
  });

  it("10 MB を超えるファイルと、文字でないファイルは開かない", async () => {
    await writeFile(join(root, "big.txt"), Buffer.alloc(10 * 1024 * 1024 + 1, 0x61));
    await writeFile(join(root, "image.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
    expect(await files.handle({ op: "read", path: "big.txt" })).toEqual({ ok: false, error: "too_large" });
    expect(await files.handle({ op: "read", path: "image.bin" })).toEqual({ ok: false, error: "binary" });
  });
});

describe("作業場所の外を断る", () => {
  it("外を指すリンク・外のフォルダーへのリンクの下・.git の中は、読まない", async () => {
    for (const path of ["out-link.txt", "out-dir/secret.txt", ".git/config"]) expect(await files.handle({ op: "read", path }), path).toEqual({ ok: false, error: "outside" });
    expect(await files.handle({ op: "list", path: "out-dir" })).toEqual({ ok: false, error: "outside" });
  });

  it("外を指すリンクへは書かず、外のファイルは変わらない", async () => {
    expect(await files.handle({ op: "write", path: "out-link.txt", content: "overwritten", base: sha("outside-content\n") })).toEqual({ ok: false, error: "outside" });
    expect(await files.handle({ op: "write", path: "out-dir/new.txt", content: "x", base: null })).toEqual({ ok: false, error: "outside" });
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("outside-content\n");
  });

  it("壊れたリンクは開かない", async () => {
    await symlink(join(place, "missing"), join(root, "broken"));
    expect(await files.handle({ op: "read", path: "broken" })).toMatchObject({ ok: false });
    expect(await files.handle({ op: "write", path: "broken", content: "x", base: null })).toEqual({ ok: false, error: "outside" });
  });
});

describe("保存は中身の要約値が合うときだけ書く", () => {
  it("読んだときの要約値が今の中身と合えば書き、新しい要約値を返す", async () => {
    const reply = await files.handle({ op: "write", path: "notes.txt", content: "edited\n", base: sha("a needle line\n") });
    expect(reply).toEqual({ ok: true, sha256: sha("edited\n") });
    expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("edited\n");
  });

  it("読んだ後に大きさの同じ中身へ書き換えられていたら、書かずに今の要約値を返す", async () => {
    await writeFile(join(root, "notes.txt"), "A NEEDLE LINE\n");
    expect(await files.handle({ op: "write", path: "notes.txt", content: "mine\n", base: sha("a needle line\n") })).toEqual({ ok: false, error: "conflict", sha256: sha("A NEEDLE LINE\n") });
    expect(await readFile(join(root, "notes.txt"), "utf8")).toBe("A NEEDLE LINE\n");
  });

  it("新しいファイル（要約値 null）は、無いときだけ作る", async () => {
    expect(await files.handle({ op: "write", path: "src/new.ts", content: "new\n", base: null })).toEqual({ ok: true, sha256: sha("new\n") });
    expect(await files.handle({ op: "write", path: "src/new.ts", content: "again\n", base: null })).toEqual({ ok: false, error: "conflict", sha256: sha("new\n") });
  });
});

describe("検索", () => {
  it("名前の検索は、git が追うファイルと .gitignore に当たらない新しいファイルから探す", async () => {
    expect(await files.handle({ op: "find", query: "LIB" })).toEqual({ ok: true, paths: ["src/lib.ts"] });
    const all = await files.handle({ op: "find", query: "." });
    expect("paths" in all ? all.paths : []).not.toContain("ignored/needle.txt");
  });

  it("中身の検索は .gitignore に従い、秘密を含みうるファイルを結果に出さない", async () => {
    const reply = await files.handle({ op: "grep", query: "needle" });
    expect(reply).toMatchObject({ ok: true });
    const matches = "matches" in reply ? reply.matches : [];
    expect(matches.map((one) => one.path).sort()).toEqual(["notes.txt", "src/lib.ts"]);
    expect(matches.find((one) => one.path === "notes.txt")).toEqual({ path: "notes.txt", line: 1, text: "a needle line" });
    expect(await files.handle({ op: "grep", query: "no-such-word-anywhere" })).toEqual({ ok: true, matches: [] });
  });
});

describe("サブリポジトリ", () => {
  let api: string;
  let multi: EditorFiles;
  const OTHERS = [{ repo: "acme/api", cloned: true }, { repo: "acme/ui", cloned: true }, { repo: "acme/later", cloned: false }];
  const repositories = async () => [["acme/demo", "demo"], ["acme/api", "api"], ["acme/ui", "ui"], ["acme/later", "later"]].map(([repo, name]) => ({ repo: repo!, root: join(place, name!) }));

  beforeEach(async () => {
    api = join(place, "api");
    for (const name of ["api", "ui"]) {
      await mkdir(join(place, name, "src"), { recursive: true });
      await writeFile(join(place, name, "src/lib.ts"), `export const needle = "${name}";\n`);
      await writeFile(join(place, name, ".env"), "TOKEN=needle-value\n");
      execFileSync("git", ["init", "-q", join(place, name)]);
    }
    multi = await createEditorFiles(root, { emit: (event) => events.push(event), watchMs: 20, repositories });
  });
  afterEach(() => multi.close());

  it("主リポジトリの一覧の答えに、ほかのリポジトリと clone の有無を添える。主リポジトリだけなら添えない", async () => {
    expect(await multi.handle({ op: "list", path: "" })).toMatchObject({ ok: true, others: OTHERS });
    const alone = await createEditorFiles(root, { emit: () => undefined, repositories: async () => [{ repo: "acme/demo", root }] });
    expect(await alone.handle({ op: "list", path: "" })).not.toHaveProperty("others");
  });

  it("同じ path のファイルを 3 つのリポジトリから読み、書いたリポジトリのファイルだけが変わる", async () => {
    expect(await multi.handle({ op: "list", path: "/acme/api" })).toMatchObject({ ok: true, entries: [{ name: "src", kind: "directory" }, { name: ".env", kind: "file" }] });
    for (const [path, content] of [["src/lib.ts", "export const needle = 1;\n"], ["/acme/api/src/lib.ts", 'export const needle = "api";\n'], ["/acme/ui/src/lib.ts", 'export const needle = "ui";\n']] as const) {
      expect(await multi.handle({ op: "read", path }), path).toMatchObject({ ok: true, content });
    }
    expect(await multi.handle({ op: "write", path: "/acme/api/src/lib.ts", content: "saved\n", base: sha('export const needle = "api";\n') })).toMatchObject({ ok: true });
    expect(await Promise.all(["demo", "api", "ui"].map((name) => readFile(join(place, name, "src/lib.ts"), "utf8")))).toEqual(["export const needle = 1;\n", "saved\n", 'export const needle = "ui";\n']);
  });

  it("名前と中身の検索は、clone のあるリポジトリをすべて探し、どのリポジトリでも秘密を含みうるファイルを中身の検索から除く", async () => {
    expect(await multi.handle({ op: "find", query: "lib" })).toMatchObject({ ok: true, paths: ["src/lib.ts", "/acme/api/src/lib.ts", "/acme/ui/src/lib.ts"] });
    const reply = await multi.handle({ op: "grep", query: "needle" });
    expect("matches" in reply ? reply.matches.map((one) => one.path).sort() : []).toEqual(["/acme/api/src/lib.ts", "/acme/ui/src/lib.ts", "notes.txt", "src/lib.ts"]);
  });

  it("検索の数の上限はリポジトリごとで、1 つのリポジトリの結果がほかを押し出さない", async () => {
    await writeFile(join(root, "many.txt"), "needle\n".repeat(300));
    const reply = await multi.handle({ op: "grep", query: "needle" });
    const paths = "matches" in reply ? reply.matches.map((one) => one.path) : [];
    expect(paths.filter((path) => !path.startsWith("/"))).toHaveLength(200);
    expect(paths).toContain("/acme/ui/src/lib.ts");
  });

  it("プロジェクトに無いリポジトリ・clone の無いリポジトリ・.git の中・ほかのリポジトリや外を指すリンクは断る", async () => {
    await symlink(join(outside, "secret.txt"), join(api, "out-link.txt"));
    await symlink(join(root, "notes.txt"), join(api, "main-link.txt"));
    const refused = ["/acme/unknown/a.txt", "/acme/later/a.txt", "/acme/demo/notes.txt", "/acme/api/.git/config", "/acme/api/out-link.txt", "/acme/api/main-link.txt"];
    for (const path of refused) {
      expect(await multi.handle({ op: "read", path }), path).toEqual({ ok: false, error: "outside" });
      expect(await multi.handle({ op: "write", path, content: "x", base: null }), path).toEqual({ ok: false, error: "outside" });
    }
    expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("outside-content\n");
    // リポジトリを渡さなければ、サブリポジトリの path はどれも断る
    expect(await files.handle({ op: "read", path: "/acme/api/src/lib.ts" })).toEqual({ ok: false, error: "outside" });
  });

  it("clone の場所が外を指すリンクなら、clone とみなさない", async () => {
    await symlink(outside, join(place, "later"));
    execFileSync("git", ["init", "-q", outside]);
    expect(await multi.handle({ op: "list", path: "" })).toMatchObject({ others: OTHERS });
    expect(await multi.handle({ op: "read", path: "/acme/later/secret.txt" })).toEqual({ ok: false, error: "outside" });
  });

  it("変わった知らせは、変わったリポジトリの path で届く", async () => {
    await multi.handle({ op: "watch", paths: ["src/lib.ts", "/acme/api/src/lib.ts"] });
    await writeFile(join(api, "src/lib.ts"), "changed by ai\n");
    await vi.waitFor(() => expect(events).toEqual([{ event: "changed", path: "/acme/api/src/lib.ts", sha256: sha("changed by ai\n") }]), { timeout: 5_000, interval: 10 });
  });
});

describe("変わった知らせ", () => {
  it("見張るファイルが大きさの同じ中身へ書き換えられても知らせ、自分の保存では知らせない", async () => {
    expect(await files.handle({ op: "watch", paths: ["notes.txt"] })).toEqual({ ok: true });
    await files.handle({ op: "write", path: "notes.txt", content: "b needle line\n", base: sha("a needle line\n") });
    await writeFile(join(root, "notes.txt"), "c needle line\n");
    await vi.waitFor(() => expect(events).toContainEqual({ event: "changed", path: "notes.txt", sha256: sha("c needle line\n") }), { timeout: 5_000, interval: 10 });
    expect(events.filter((one) => one.sha256 === sha("b needle line\n"))).toEqual([]);
  });
});

describe("editor-files のコマンド", () => {
  it("1 行 1 つの JSON で要求を受け、同じ番号で答える。形の違う要求は invalid で答える", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines: string[] = [];
    output.on("data", (chunk: Buffer) => lines.push(...chunk.toString("utf8").split("\n").filter((one) => one !== "")));
    const done = editorFilesCommand(root, input, output, async () => []);
    input.write(`${JSON.stringify({ id: 3, op: "read", path: "src/lib.ts" })}\n`);
    input.write(`${JSON.stringify({ id: 4, op: "read", path: "../outside/secret.txt" })}\n`);
    input.end();
    expect(await done).toBe(0);
    const replies = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(replies).toEqual(expect.arrayContaining([expect.objectContaining({ id: 3, ok: true, content: "export const needle = 1;\n" }), { id: 4, ok: false, error: "invalid" }]));
  });
});
