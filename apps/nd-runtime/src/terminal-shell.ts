import type { Duplex } from "node:stream";
import type { TerminalSize } from "@nd-factory/core/terminal-relay";
import type { CommandRunner } from "./command.ts";
import { type DockerPty, openDockerPty } from "./docker-engine.ts";
import { SESSION_USER } from "./docker-operations/area.ts";

// ターミナルパネルのシェルを、セッションのコンテナの中で起こし、子のプロセスごと終える（docs/nd-factory/terminal-panel.md の「コンテナの側」「切れたとき・閉じたとき」）

export type TerminalShell = DockerPty & {
  /** シェルと、同じセッション（setsid）の子のプロセスを終える。終え残したら投げる */
  end(): Promise<void>;
};

/** プロセス $1 の、始まった時刻（/proc/<PID>/stat の 22 番目）。名前に空白と括弧が入りうるので、最後の括弧の後ろから数える */
const STARTED = `started() { sed 's/.*) //' "/proc/$1/stat" 2>/dev/null | cut -d ' ' -f 20; }`;

// Docker の API が返す PID はコンテナの外の番号で、コンテナの中の kill には使えない。シェル自身に、中の PID を始めの 1 行で出させてから bash に替わる。
// 端末の口のある exec は新しいセッションで起きるので、この PID がセッションの番号になる。sh は BASH_ENV を読まないので、利用者の設定より先に 1 行目が出る
const START_SCRIPT = `${STARTED}; echo "$$ $(started $$)"; exec bash -l`;

// $1 はシェルの PID、$2 は始まった時刻。シェルが先に終わり、その番号を別のプロセスが使っていたら（時刻が違う）、何も終えない。
// シェルが無く子だけが残る間は、カーネルがその番号を使い回さない。止まったまま親に引き取られていないもの（Z）は、もう終わったと数える
const END_SCRIPT = `${STARTED}
ours() { now=$(started "$1"); [ -z "$now" ] || [ "$now" = "$2" ]; }
left() { ps -s "$1" -o stat= | grep -qv '^Z'; }
ours "$1" "$2" || exit 0
pkill -HUP -s "$1"
i=0
while left "$1" && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
left "$1" && ours "$1" "$2" || exit 0
pkill -KILL -s "$1"
sleep 0.2
! left "$1" || ! ours "$1" "$2"`;

const END_MS = 30_000;
const FIRST_LINE_MS = 30_000;
const FIRST_LINE_MAX = 200;

/** 流れの始めの 1 行を読み、残りを流れに戻す */
async function firstLine(stream: Duplex): Promise<string> {
  return await new Promise((resolve, reject) => {
    let head = Buffer.alloc(0);
    const settle = (run: () => void): void => {
      clearTimeout(timer);
      stream.off("data", onData).off("close", onClose);
      stream.pause();
      run();
    };
    const fail = (): void =>
      settle(() => {
        stream.destroy();
        reject(new Error("シェルが始まらない"));
      });
    const onClose = fail;
    const onData = (chunk: Buffer): void => {
      head = Buffer.concat([head, chunk]);
      const at = head.indexOf("\n");
      if (at === -1) return head.length > FIRST_LINE_MAX ? fail() : undefined;
      settle(() => {
        if (at + 1 < head.length) stream.unshift(head.subarray(at + 1));
        resolve(head.subarray(0, at).toString("utf8").trim());
      });
    };
    const timer = setTimeout(fail, FIRST_LINE_MS);
    stream.on("data", onData).on("close", onClose);
  });
}

/** コンテナの中のセッションの利用者で、folder に新しい対話の bash を起こす */
export async function openTerminalShell(docker: CommandRunner, container: string, folder: string, size: TerminalSize): Promise<TerminalShell> {
  const pty = await openDockerPty(docker, container, { user: SESSION_USER, command: ["sh", "-c", START_SCRIPT], workingDir: folder, env: ["TERM=xterm-256color", "COLORTERM=truecolor", "LANG=C.UTF-8"], size });
  const [, pid, started] = /^(\d+) (\d+)$/.exec(await firstLine(pty.stream)) ?? [];
  if (pid === undefined || started === undefined) {
    pty.stream.destroy();
    throw new Error("シェルの PID を読めない");
  }
  return {
    ...pty,
    end: async () => {
      const { code, stderr } = await docker(["exec", "--user", SESSION_USER, container, "sh", "-c", END_SCRIPT, "sh", pid, started], { timeoutMs: END_MS });
      // コンテナが先に止まっていれば、シェルも子も残っていない
      if (code !== 0 && !/is not running|No such container/i.test(stderr)) throw new Error("シェルを終えられない");
    },
  };
}
