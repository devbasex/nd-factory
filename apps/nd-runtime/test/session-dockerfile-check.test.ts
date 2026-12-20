import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sessionDockerfileCommand } from "../src/session-dockerfile-check.ts";

// コンテナの中の AI が Pull Request の前に打つ、プロジェクトの Dockerfile の守りの検査（session-images.md の「編集のしかた」）

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "nd-session-dockerfile-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const check = async (text: string | null) => {
  const file = join(root, "session.Dockerfile");
  if (text !== null) await writeFile(file, text);
  const out: string[] = [];
  const err: string[] = [];
  const code = await sessionDockerfileCommand(file, { out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out, err, file };
};

describe("session-dockerfile", () => {
  it("守りに通れば 0 で終わる", async () => {
    expect(await check("ARG ND_SESSION_IMAGE\nFROM ${ND_SESSION_IMAGE}\nRUN true\n")).toMatchObject({ code: 0, out: [expect.stringContaining("通りました")] });
  });

  it("外れた行と決まりを出し、1 で終わる", async () => {
    const { code, out, file } = await check("FROM debian:bookworm\nONBUILD RUN true\n");
    expect(code).toBe(1);
    expect(out).toEqual([`${file}:1: FROM は \${ND_SESSION_IMAGE}（共通のイメージ）か、前の段の名前に限ります`, `${file}:2: ONBUILD は使えません`]);
  });

  it("読めなければ 1 で終わる", async () => {
    expect(await check(null)).toMatchObject({ code: 1, err: [expect.stringContaining("読めません")] });
  });
});
