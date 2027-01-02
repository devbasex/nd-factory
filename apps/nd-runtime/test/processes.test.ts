import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { parseProcStat, processStart, treeCpuMs } from "../src/processes.ts";

describe("processStart", () => {
  it("同じプロセスはいつも同じ印を返し、終わると null になる", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    const first = await processStart(child.pid!);
    expect(first).not.toBeNull();
    expect(await processStart(child.pid!)).toBe(first);
    child.kill("SIGKILL");
    await once(child, "exit");
    expect(await processStart(child.pid!)).toBeNull();
  });

  it("/proc の stat は、名前に空白と括弧があっても読み、片付けを待つプロセスは無いものとする", () => {
    const stat = (state: string) => `12 (a) b (c) ${state} ${"0 ".repeat(18)}345 0`;
    expect(parseProcStat(stat("S"))).toEqual({ pid: 12, started: "345" });
    expect(parseProcStat(stat("Z"))).toBeNull();
    expect(parseProcStat("")).toBeNull();
  });
});

describe("treeCpuMs", () => {
  /** CPU を 300 ミリ秒使い、then を行う */
  const burn = (then = ""): string[] => ["-e", `while (process.cpuUsage().user < 300_000); ${then}`];

  it("終わった子と、動いている子とその下の子が使った CPU の時間も数える", async () => {
    const before = await treeCpuMs(process.pid);
    spawnSync(process.execPath, burn());
    const ended = await treeCpuMs(process.pid);
    expect(ended - before).toBeGreaterThanOrEqual(280);

    // 子は待つだけで、CPU を使うのはその下の子。使い終わると 1 行出す
    const grandchild = JSON.stringify(burn("console.log('done'); setInterval(() => {}, 1000);"));
    const child = spawn(process.execPath, ["-e", `const c = require("node:child_process").spawn(process.execPath, ${grandchild}, { stdio: ["ignore", "inherit", "ignore"] }); process.on("SIGTERM", () => { c.kill(); process.exit(); });`], { stdio: ["ignore", "pipe", "ignore"] });
    await once(child.stdout, "data");
    expect((await treeCpuMs(child.pid!))).toBeGreaterThanOrEqual(280);
    expect((await treeCpuMs(process.pid)) - ended).toBeGreaterThanOrEqual(280);
    child.kill("SIGTERM");
    await once(child, "exit");
  });

  it("プロセスが無ければ、0 でなく失敗にする", async () => {
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    await expect(treeCpuMs(pid)).rejects.toThrow("読めない");
  });
});
