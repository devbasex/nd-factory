import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { contentDigest } from "../../src/development/content-digest.ts";

const file = (path: string, text: string) => ({ path, bytes: new TextEncoder().encode(text) });
const hex = (text: string) => createHash("sha256").update(text).digest("hex");

describe("渡す中身の要約値", () => {
  it("ファイルごとの SHA-256 とパスを、パスの順に並べて取った SHA-256 で、渡す順によらない", () => {
    const [a, b] = [file("files/docs/a.md", "要求"), file("issues/1.md", "依頼")];
    const expected = hex(`${hex("要求")} files/docs/a.md\n${hex("依頼")} issues/1.md\n`);
    expect(contentDigest([a, b])).toBe(expected);
    expect(contentDigest([b, a])).toBe(expected);
  });

  it("中身・パス・ファイルの数のどれが変わっても、違う値になる", () => {
    const of = (...files: ReturnType<typeof file>[]) => contentDigest(files);
    const before = of(file("files/a.md", "1"), file("files/b.md", "2"));
    const after = [of(file("files/a.md", "1"), file("files/b.md", "3")), of(file("files/a.md", "1"), file("files/c.md", "2")), of(file("files/a.md", "1")), of(file("files/a.md", "2"), file("files/b.md", "1"))];
    expect(new Set([before, ...after]).size).toBe(5);
  });
});
