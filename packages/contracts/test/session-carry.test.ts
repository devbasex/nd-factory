import { describe, expect, it } from "vitest";
import { isContainerActive, STOPPED_CONTAINER_STATES } from "../src/rows/local.ts";
import { CARRY_LIMITS, type CarryManifest, carryManifest, staysInWork } from "../src/session-carry.ts";
import { AT, id } from "./fixtures/rows.ts";

// 再開用のコピーの中身の形（docs/nd-factory/session-move.md の「コピーの中身の形」）

type First = Extract<CarryManifest, { part: "first" }>;
const SHA = "0".repeat(64);
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const file = (over: Partial<First["files"][number]> = {}): First["files"][number] => ({ kind: "ndf", path: "web/.ndf/handoff/organizer.md", bytes: 10, sha256: SHA, executable: false, ...over });
const facts = { format: 1, session_id: id("ses", 1), machine_id: id("mch", 9), generation: 3, created_at: AT, links: [], omitted: [] } as const;
const BUNDLE = ".nd/carry/web.bundle";
const first = (over: Partial<First> = {}) => ({
  part: "first",
  ...facts,
  conversations: [{ role: "organizer", conversation_id: "01935b4e-7c2a-4d10-8f3e-000000000001" }],
  repositories: [
    {
      directory: "web",
      repository: "acme/web",
      base: COMMIT,
      bundle: BUNDLE,
      worktrees: [{ path: "web/.worktrees/run/7", branch: "run/7", head: COMMIT, index: COMMIT, work: COMMIT, interrupted: false }],
      branches: [{ name: "run/7", commit: COMMIT }],
      stashes: [{ commit: COMMIT, message: "WIP" }],
    },
  ],
  files: [file({ kind: "git_bundle", path: BUNDLE }), file()],
  ...over,
});
const rest = (files: readonly unknown[]) => ({ part: "rest", ...facts, files });
const accepts = (value: unknown): boolean => carryManifest.safeParse(value).success;

describe("再開用のコピーの一覧", () => {
  it("最初の分は会話とリポジトリを持ち、後の分は持たない", () => {
    expect(accepts(first())).toBe(true);
    expect(accepts(rest([file({ kind: "transcript" })]))).toBe(true);
    expect(accepts({ ...first(), part: "rest" })).toBe(false);
  });

  it("ほかの分に入れる種類のファイルを断る", () => {
    expect(accepts(first({ files: [file({ kind: "git_bundle", path: BUNDLE }), file({ kind: "outside" })] }))).toBe(false);
    expect(accepts(rest([file({ kind: "conversation" })]))).toBe(false);
  });

  it.each(["/etc/passwd", "../etc/passwd", "web/../../etc/passwd", "web//a", ""])("/work の外を指しうるパス %j を断る", (path) => {
    expect(accepts(rest([file({ kind: "outside", path })]))).toBe(false);
  });

  it("/work の外を指すリンクを断り、中を指すリンクを通す", () => {
    expect(accepts(first({ links: [{ path: "web/.ndf/latest", target: "handoff/organizer.md" }] }))).toBe(true);
    expect(accepts(first({ links: [{ path: "web/.ndf/latest", target: "../../../etc/passwd" }] }))).toBe(false);
  });

  it("同じパスが 2 つあるものと、files に無い束を指すものを断る", () => {
    expect(accepts(first({ links: [{ path: BUNDLE, target: "web" }] }))).toBe(false);
    expect(accepts(first({ files: [file()] }))).toBe(false);
  });

  it("知らない形の版と、上限より多いファイルを断る", () => {
    expect(accepts({ ...first(), format: 2 })).toBe(false);
    const files = Array.from({ length: CARRY_LIMITS.files + 1 }, (_, i) => file({ kind: "transcript", path: `log/${i}` }));
    expect(accepts(rest(files.slice(1)))).toBe(true);
    expect(accepts(rest(files))).toBe(false);
  });
});

describe("staysInWork", () => {
  it.each([
    ["a/link", "b", true],
    ["a/link", "../b", true],
    ["a/link", "/work/b", true],
    ["a/link", "../../b", false],
    // 外へ出てから戻るもの・名前の頭だけが同じもの
    ["a/link", "../../work/b", false],
    ["a/link", "/work/../etc", false],
    ["a/link", "/workspace", false],
    ["a/link", "/etc", false],
    ["a/link", "/", false],
  ])("%s → %s は %s", (path, target, expected) => {
    expect(staysInWork(path, target)).toBe(expected);
  });
});

describe("移動済みのセッション", () => {
  it("動いているものに数えず、止まったものとして扱う", () => {
    expect(isContainerActive({ state: "moved", step: null })).toBe(false);
    expect(STOPPED_CONTAINER_STATES).toContain("moved");
  });
});
