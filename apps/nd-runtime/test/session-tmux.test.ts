import { spawnSync } from "node:child_process";
import { mkdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { root, useSessionRoot } from "./fixtures/session-root.ts";

useSessionRoot();

/** 手元の tmux。無いマシンでは、設定を読ませるテストを飛ばす */
const hasTmux = spawnSync("tmux", ["-V"]).status === 0;
/** 端末（pty）から attach して F8 を押し、出たシェルの場所と、tmux の外かを書く。tmux の中のままなら、sleep が動いているので何も返らず 1 で終わる */
const F8_SCRIPT = String.raw`
import os, pty, re, select, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp("tmux", ["tmux", "-L", "ndf-lanes", "attach", "-t", "session"])
os.read(fd, 65536)
seen = b""
for key in [b"\x1b[19~"] + [b'echo "<$PWD $(test -z "$TMUX" && echo outside)>"\n'] * 100:
    os.write(fd, key)
    while select.select([fd], [], [], 0.1)[0]:
        try:
            seen += os.read(fd, 65536)
        except OSError:
            sys.exit(1)
        found = re.search(rb"<([^<>$]+)>", seen)
        if found:
            print(found.group(1).decode())
            sys.exit(0)
sys.exit(1)
`;
describe("tmux.conf（#844）", () => {
  it.skipIf(!hasTmux)("tmux がエラーなく読み、マウス操作が有効で、ドラッグの後も選択を残して Ctrl+C でコピーする", () => {
    const conf = fileURLToPath(new URL("../session/tmux.conf", import.meta.url));
    const tmux = (...args: string[]): string => {
      const result = spawnSync("tmux", ["-S", join(root, "tmux"), ...args], { encoding: "utf8", env: { PATH: env["PATH"] ?? "", LANG: "C.UTF-8" } });
      expect([result.status, result.stderr]).toEqual([0, ""]);
      return result.stdout.trim();
    };
    tmux("-f", "/dev/null", "new-session", "-d", "sleep 60");
    try {
      tmux("source-file", conf);
      expect(["mouse", "history-limit", "default-terminal"].map((name) => tmux("show-options", "-gv", name))).toEqual(["on", "100000", "tmux-256color"]);
      expect(["set-clipboard", "focus-events"].map((name) => tmux("show-options", "-sv", name))).toEqual(["on", "on"]);
      expect(tmux("show-options", "-s", "terminal-overrides")).toContain("xterm-256color:Tc");
      for (const table of ["copy-mode", "copy-mode-vi"]) {
        const keys = tmux("list-keys", "-T", table);
        expect(keys).toMatch(/ C-c +send-keys -X copy-selection-and-cancel/);
        expect(keys).not.toContain("MouseDragEnd1Pane");
      }
    } finally {
      tmux("kill-server");
    }
  });

  it.skipIf(!hasTmux || spawnSync("python3", ["-V"]).status !== 0)("F8 を押すと、つないだ端末が会話の作業フォルダーのシェルになり、会話のセッションは残る（#1071）", async () => {
    const conf = fileURLToPath(new URL("../session/tmux.conf", import.meta.url));
    const work = join(root, "web");
    await mkdir(work, { recursive: true });
    const opts = { encoding: "utf8", env: { PATH: env["PATH"] ?? "", LANG: "C.UTF-8", TERM: "xterm-256color", HOME: root, TMUX_TMPDIR: root } } as const;
    const tmux = (...args: string[]) => spawnSync("tmux", ["-L", "ndf-lanes", ...args], opts);
    expect(tmux("-f", conf, "new-session", "-d", "-s", "session", "-c", work, "sleep 60").status).toBe(0);
    try {
      // 端末（pty）から attach して F8 を送り、シェルに変わった同じ端末でコマンドを打つ
      const out = spawnSync("python3", ["-c", F8_SCRIPT], { ...opts, cwd: root, timeout: 20_000 });
      expect([out.status, out.stderr]).toEqual([0, ""]);
      expect(out.stdout.trim()).toBe(`${await realpath(work)} outside`);
      expect(tmux("list-sessions", "-F", "#{session_name} #{session_attached}").stdout.trim()).toBe("session 0");
    } finally {
      tmux("kill-server");
    }
  });
});
