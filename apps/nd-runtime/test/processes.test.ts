import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";
import type { CommandResult } from "../src/command.ts";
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

  it("macOS では ps の時刻を、時刻帯と言語を決めて読む。ps が失敗したときは、無いと言わずに投げる", async () => {
    const calls: string[][] = [];
    const read = (result: Partial<CommandResult>) =>
      processStart(12, "darwin", async (args) => {
        calls.push([...args]);
        return { code: 0, stdout: "", stderr: "", ...result };
      });
    expect(await read({ stdout: "Ss+  Thu Dec 10 01:00:00 2026    \n" })).toBe("Thu Dec 10 01:00:00 2026");
    expect(calls[0]).toEqual(["TZ=UTC", "LC_ALL=C", "ps", "-p", "12", "-o", "stat=,lstart="]);
    expect(await read({ stdout: "Z    Thu Dec 10 01:00:00 2026\n" })).toBeNull();
    expect(await read({ code: 1 })).toBeNull();
    await expect(read({ code: 1, stderr: "ps: not permitted" })).rejects.toThrow();
  });
});
