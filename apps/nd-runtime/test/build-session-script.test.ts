import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildSessionScript } from "../scripts/build-session-script.ts";

const PARTS = {
  "head.sh": 'fail() { echo "$2" >&2; exit "$1"; }\n',
  "shared/words.sh": "word=こんにちは\n",
  "guides/0200-last.sh": "# 後の案内\ntell_last() { echo x; }\n",
  "commands/stop.sh": "stop) echo 止めた ;;\n",
};

let dir: string | undefined;
afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

async function place(files: Readonly<Record<string, string>>): Promise<string> {
  dir = await mkdtemp(join(tmpdir(), "session-script-"));
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(dir, "parts", path)), { recursive: true });
    await writeFile(join(dir, "parts", path), text);
  }
  return dir;
}

describe("buildSessionScript（#2852）", () => {
  it("コミットした session.sh が、断片から組み立てたものと一致する", async () => {
    await expect(buildSessionScript("check")).resolves.toBeUndefined();
  });

  it("部品・案内・コマンドの断片を 1 つずつ置くと、ほかのファイルを変えずに手順へ入り、案内は番号の順に出る", async () => {
    const work = await place({
      ...PARTS,
      "guides/0100-first.sh": '# 先の案内\ntell_first() { echo "$word $1/$2/$3"; }\n',
      "commands/guide.sh": '# 案内を出す\nguide | say)\n  session_guide 相談 "" butler\n  ;;\n',
    });
    await expect(buildSessionScript("check", work)).rejects.toThrow("生成物が古い");
    await buildSessionScript("write", work);
    await expect(buildSessionScript("check", work)).resolves.toBeUndefined();
    const run = (command: string): string => execFileSync("bash", [join(work, "session.sh"), command], { encoding: "utf8", stdio: "pipe" });
    expect(run("guide")).toBe("こんにちは 相談//butler\nx\n");
    expect(run("say")).toBe(run("guide"));
    expect(run("stop")).toBe("止めた\n");
    expect(() => run("unknown")).toThrow("知らない手順: unknown");
    expect((await readFile(join(work, "session.sh"), "utf8")).split("\n")[0]).toBe("#!/bin/bash");
  });

  it.each([
    ["コマンドの名前がファイルの名前と違う", { "commands/start.sh": "begin) echo x ;;\n" }, "start.sh"],
    ["コマンドの枝が閉じていない", { "commands/start.sh": "start) echo x\n" }, "start.sh"],
    ["別名がほかのコマンドと重なる", { "commands/start.sh": "start | stop) echo x ;;\n" }, "stop"],
    ["案内の関数の名前がファイルの名前と違う", { "guides/0100-first.sh": "# 案内\ntell_other() { echo x; }\n" }, "tell_first"],
    ["同じ名前の案内が 2 つある", { "guides/0300-last.sh": "# 案内\ntell_last() { echo y; }\n" }, "tell_last"],
    ["案内のファイルに番号が無い", { "guides/first.sh": "# 案内\ntell_first() { echo x; }\n" }, "first.sh"],
    ["最後の行に改行が無い", { "shared/words.sh": "word=x" }, "words.sh"],
  ])("%sなら、黙って落とさず組み立てを止める", async (_, files, message) => {
    const work = await place({ ...PARTS, ...(files as Record<string, string>) });
    await expect(buildSessionScript("write", work)).rejects.toThrow(message);
  });
});
