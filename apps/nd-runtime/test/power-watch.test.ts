import { describe, expect, it } from "vitest";
import type { StreamProcess } from "../src/command.ts";
import { powerEventOf, powerWatchCommand, sleptBetween, startPowerWatch } from "../src/power-watch.ts";

// スリープとシャットダウンを先に知る（#1763。docs/nd-factory/disk-space.md の「連絡が途絶えたとき」）。子のプロセスは偽物に差し替える

describe("powerEventOf", () => {
  it("logind の信号と、macOS・WSL2 の見張りの行を読み、戻った知らせは読まない", () => {
    expect(powerEventOf("/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (true,)")).toBe("sleep");
    expect(powerEventOf("/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForShutdown (true,)")).toBe("shutdown");
    expect(powerEventOf("/org/freedesktop/login1: org.freedesktop.login1.Manager.PrepareForSleep (false,)")).toBeNull();
    expect(powerEventOf("nd-power:sleep\r")).toBe("sleep");
    expect(powerEventOf("nd-power:shutdown")).toBe("shutdown");
  });
});

describe("sleptBetween", () => {
  it("見回りの間が 5 分を超えたら、その間をスリープとみる", () => {
    expect(sleptBetween(0, 5 * 60_000)).toBeNull();
    expect(sleptBetween(0, 5 * 60_000 + 1)).toEqual({ fromMs: 0, atMs: 5 * 60_000 + 1 });
  });
});

describe("powerWatchCommand", () => {
  it("Linux は systemd-inhibit の delay の錠の中で gdbus の見張りを動かす", () => {
    expect(powerWatchCommand("linux")).toMatchObject({ command: "systemd-inhibit", args: expect.arrayContaining(["--mode=delay", "gdbus", "monitor", "--system"]) });
    expect(powerWatchCommand("darwin").command).toBe("osascript");
    expect(powerWatchCommand("wsl").command).toBe("powershell.exe");
  });
});

describe("startPowerWatch", () => {
  function fakeChild() {
    let listener: (text: string) => void = () => undefined;
    let exit: (code: number) => void = () => undefined;
    const process: StreamProcess & { killed: boolean } = {
      killed: false,
      onOutput: (l) => (listener = l),
      write: () => undefined,
      kill: () => {
        process.killed = true;
        exit(137);
      },
      exited: new Promise<number>((resolve) => (exit = resolve)),
    };
    return { process, say: (text: string) => listener(text) };
  }

  it("止まる知らせを受けたら理由を送らせ、Linux は送り終えてから子を止めて待たせる錠を放す", async () => {
    const child = fakeChild();
    const events: string[] = [];
    let sent: () => void = () => undefined;
    const stop = startPowerWatch({
      os: "linux",
      streamOf: () => () => child.process,
      onEvent: async (event) => {
        events.push(event);
        await new Promise<void>((resolve) => (sent = resolve));
      },
      onSlept: () => undefined,
      now: () => 0,
      logger: { info: () => undefined, warn: () => undefined },
    });
    child.say("/org/freedesktop/login1: org.freedesktop.login1.Manager.Prepare");
    child.say("ForSleep (true,)\n");
    expect(events).toEqual(["sleep"]);
    expect(child.process.killed).toBe(false);
    sent();
    await new Promise((resolve) => setImmediate(resolve));
    expect(child.process.killed).toBe(true);
    stop();
  });

  it("OS が分からなければ子を起こさない", () => {
    let started = false;
    const stop = startPowerWatch({
      os: null,
      streamOf: () => () => {
        started = true;
        return fakeChild().process;
      },
      onEvent: async () => undefined,
      onSlept: () => undefined,
      now: () => 0,
      logger: { info: () => undefined, warn: () => undefined },
    });
    expect(started).toBe(false);
    stop();
  });
});
