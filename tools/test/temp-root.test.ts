import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTempRoot, processStart } from "./support/temp-root.ts";
import { useTempTree } from "./support/temp-tree.ts";

const MODULE = new URL("./support/temp-root.ts", import.meta.url).href;
// globalSetup を打って一時ファイルを書き、止められるまで待つ別の実行。標準入力が閉じたら、後始末をして終わる
const RUN = `
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import setup from ${JSON.stringify(MODULE)};
const teardown = setup();
writeFileSync(join(process.env.TMPDIR, "left.txt"), "x");
console.log(JSON.stringify([process.env.TMPDIR, process.env.ND_TEST_MEMORY_DIR ?? null]));
process.stdin.on("end", teardown).resume();
`;

const { tempDir } = useTempTree("temp-root-");
const children: ChildProcess[] = [];
let base: string;

beforeEach(() => {
  base = tempDir("temp-root-");
});

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

async function startRun(): Promise<{ child: ChildProcess; root: string; memory: string | null }> {
  const child = spawn(process.execPath, ["--input-type=module", "-e", RUN], {
    env: { ...process.env, TMPDIR: base },
    stdio: ["pipe", "pipe", "inherit"],
  });
  children.push(child);
  const [line] = (await once(child.stdout!, "data")) as [Buffer];
  const [root, memory] = JSON.parse(line.toString("utf8")) as [string, string | null];
  return { child, root, memory };
}

async function kill(child: ChildProcess): Promise<void> {
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

describe("テストの実行ごとの一時ファイルの置き場", () => {
  it("この実行の一時領域は、実行ごとの置き場の下にある", () => {
    expect(tmpdir()).toMatch(/[/\\]nd-test-\d+-[0-9a-z]+-\w{6}$/);
  });

  it("途中で SIGKILL した実行の置き場は、次の実行の始めに消える", async () => {
    const killed = await startRun();
    await kill(killed.child);
    expect(existsSync(join(killed.root, "left.txt"))).toBe(true);

    const next = await startRun();
    expect(readdirSync(base)).toEqual([basename(next.root)]);
    if (killed.memory !== null) expect(existsSync(killed.memory)).toBe(false);
    next.child.stdin!.end();
    await once(next.child, "exit");
  });

  it("動いている別の実行の置き場は消えず、その実行の終わりに消える", async () => {
    const other = await startRun();
    const mine = createTempRoot(base);
    expect(existsSync(join(other.root, "left.txt"))).toBe(true);
    if (other.memory !== null) expect(existsSync(other.memory)).toBe(true);

    other.child.stdin!.end();
    await once(other.child, "exit");
    expect(readdirSync(base)).toEqual([basename(mine)]);
    if (other.memory !== null) expect(existsSync(other.memory)).toBe(false);
  });

  it("同じ PID が別のプロセスに使い回されていても、起動の時刻が違えば消える", () => {
    const start = processStart(process.pid)!;
    const reused = join(base, `nd-test-${process.pid}-${start}0-abcDEF`);
    const alive = join(base, `nd-test-${process.pid}-${start}-abcDEF`);
    for (const dir of [reused, alive]) mkdirSync(dir);
    const mine = createTempRoot(base);
    expect(dirname(mine)).toBe(base);
    expect(existsSync(reused)).toBe(false);
    expect(existsSync(alive)).toBe(true);
  });

  it("名前の形が違う物は消さない", () => {
    mkdirSync(join(base, "nd-test-mine"));
    writeFileSync(join(base, "other.txt"), "x");
    const mine = createTempRoot(base);
    expect(readdirSync(base).sort()).toEqual([basename(mine), "nd-test-mine", "other.txt"].sort());
  });
});
