import { describe, expect, it } from "vitest";
import type { CommandRunner } from "../src/command.ts";
import { createOsNotifier, windowsToastScript } from "../src/os-notice.ts";

// PC の OS の通知（#1763。docs/nd-factory/disk-space.md の「PC の OS の通知」）。コマンドを打つ手を偽物に差し替え、渡す引数と、結果への反応を見る

type Calls = { command: string; args: readonly string[] }[];
/** コマンドごとの終了コード。無いコマンドは起動できない（ENOENT） */
function runners(codes: Record<string, number>, calls: Calls) {
  return (command: string): CommandRunner =>
    async (args) => {
      calls.push({ command, args });
      const code = codes[command];
      if (code === undefined) throw Object.assign(new Error(`${command} が無い`), { code: "ENOENT" });
      return { code, stdout: "", stderr: "" };
    };
}

const TITLE = `acme-pc のストレージ "; rm -rf ~ '`;
const BODY = "空き 3.4 GB。$(whoami)";

describe("createOsNotifier", () => {
  it("macOS は osascript に文を引数で渡し、スクリプトの文に埋めない", async () => {
    const calls: Calls = [];
    expect(await createOsNotifier("darwin", runners({ osascript: 0 }, calls))(TITLE, BODY)).toBe("shown");
    expect(calls).toEqual([{ command: "osascript", args: ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", TITLE, BODY] }]);
  });

  it("Linux のデスクトップは notify-send で出す", async () => {
    const calls: Calls = [];
    expect(await createOsNotifier("linux", runners({ "notify-send": 0 }, calls))(TITLE, BODY)).toBe("shown");
    expect(calls).toEqual([{ command: "notify-send", args: ["--app-name=nd-factory", TITLE, BODY] }]);
  });

  it("デスクトップの無い Linux は、ログインした端末へ wall で書き、それも無ければ出せないと返す", async () => {
    const calls: Calls = [];
    expect(await createOsNotifier("linux", runners({ "notify-send": 1, wall: 0 }, calls))(TITLE, BODY)).toBe("terminal");
    expect(calls.map((c) => c.command)).toEqual(["notify-send", "wall"]);
    expect(await createOsNotifier("linux", runners({}, []))(TITLE, BODY)).toBe("unavailable");
    expect(await createOsNotifier("linux", runners({ wall: 1 }, []))(TITLE, BODY)).toBe("failed");
  });

  it("WSL2 は powershell.exe で Windows のトーストを出し、相互運用を切っていれば Linux と同じ手当てに替える", async () => {
    const calls: Calls = [];
    expect(await createOsNotifier("wsl", runners({ "powershell.exe": 0 }, calls))(TITLE, BODY)).toBe("shown");
    expect(calls[0]?.args.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
    const fallback: Calls = [];
    expect(await createOsNotifier("wsl", runners({ wall: 0 }, fallback))(TITLE, BODY)).toBe("terminal");
    expect(fallback.map((c) => c.command)).toEqual(["powershell.exe", "wall"]);
  });

  it("トーストの文は base64 で渡し、PowerShell の文にそのまま現れない", () => {
    const script = windowsToastScript(TITLE, BODY);
    expect(script).not.toContain(TITLE);
    expect(script).not.toContain("$(whoami)");
    expect(script).toContain(Buffer.from(TITLE, "utf8").toString("base64"));
  });

  it("知らない OS では何も打たない", async () => {
    const calls: Calls = [];
    expect(await createOsNotifier(null, runners({ wall: 0 }, calls))(TITLE, BODY)).toBe("unavailable");
    expect(calls).toEqual([]);
  });
});
