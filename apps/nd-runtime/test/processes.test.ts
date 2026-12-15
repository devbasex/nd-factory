import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import { parseProcStat, processStart } from "../src/processes.ts";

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
