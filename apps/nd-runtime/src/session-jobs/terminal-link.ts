import { type SessionLinkTarget, terminalControl } from "@nd-factory/contracts/runtime-channel/editor";
import { encodeTerminalEvent, encodeTerminalOutput, type TerminalSize } from "@nd-factory/core/terminal-relay";
import serializeAddon from "@xterm/addon-serialize";
import headless from "@xterm/headless";
import type { SessionJobsDeps } from "./area.ts";
import { type LinkOutput, type LinkWork, openTerminal } from "./link-streams.ts";

// セッションのつなぎのうち、ターミナルのシェル（docs/nd-factory/terminal-panel.md の「コンテナの側」「切れたとき・閉じたとき」）。
// 出力を見えない端末（@xterm/headless）にも流しておき、映す相手が替わるたびに、その端末の表示を送り直して続ける。
// どのターミナルを開いてよいか・だれに映すか・切れたシェルをいつ終えるかは、本体の session-terminals.ts が決める

/** 見えない端末に残す過去の行の数 */
const SCROLLBACK = 1_000;
/** 見えない端末がまだ描いていない出力の上限（バイト）。超えたらシェルの出力を読むのを止める */
const UNDRAWN_MAX = 1024 * 1024;
/** 読むのを止めた後、再び読めるかを見る間隔 */
const RESUME_MS = 10;

export async function openTerminalLink(operate: SessionJobsDeps["operate"], { session_id, folder, cols, rows }: Extract<SessionLinkTarget, { kind: "terminal" }>, out: LinkOutput): Promise<LinkWork> {
  const shell = await openTerminal(operate, { session_id, folder, cols, rows });
  const { stream } = shell;
  const screen = new headless.Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true });
  const serializer = new serializeAddon.SerializeAddon();
  screen.loadAddon(serializer);
  /** 映している相手の番号。だれにも映していなければ null */
  let seat: number | null = null;
  /** 表示を送り終えるまでに出た出力。送り終えていれば null */
  let held: Buffer[] | null = null;
  let undrawn = 0;
  let isOver = false;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  const push = (channel: number, data: Uint8Array): void => out.push({ channel, data: Buffer.from(data).toString("base64") });

  // 出力の多いコマンドで溜め込まないよう、相手か見えない端末が追いつくまで読まない。読まなければ端末の口が詰まり、コマンドの側が待つ
  const flow = (): void => {
    clearTimeout(resumeTimer);
    if (isOver) return;
    if (undrawn <= UNDRAWN_MAX && (seat === null || !out.busy())) return void stream.resume();
    stream.pause();
    resumeTimer = setTimeout(flow, RESUME_MS);
  };
  const setSize = (channel: number, size: TerminalSize): void => {
    screen.resize(size.cols, size.rows);
    shell.resize(size).catch(() => out.push({ channel, data: "", note: "resize_failed" }));
  };
  const attach = (channel: number, resumed: boolean, size: TerminalSize): void => {
    seat = channel;
    const waiting: Buffer[] = [];
    held = waiting;
    setSize(channel, size);
    // ここまでに受けた出力を描き終えたところの表示を送り、その後の出力を続ける
    screen.write("", () => {
      if (isOver || held !== waiting) return;
      push(channel, encodeTerminalEvent({ event: "opened", resumed, screen: serializer.serialize() }));
      held = null;
      for (const chunk of waiting) push(channel, encodeTerminalOutput(chunk));
    });
    flow();
  };

  stream.on("data", (chunk: Buffer) => {
    if (isOver) return;
    undrawn += chunk.length;
    screen.write(chunk, () => void (undrawn -= chunk.length));
    if (held !== null) held.push(chunk);
    else if (seat !== null) push(seat, encodeTerminalOutput(chunk));
    flow();
  });
  stream.once("end", () => out.end(shell.exitCode()));

  return {
    receive: ({ channel, data }) => {
      const control = terminalControl.parse(JSON.parse(Buffer.from(data, "base64").toString("utf8")));
      switch (control.op) {
        case "attach":
          return attach(channel, control.resumed, control);
        case "detach":
          seat = null;
          held = null;
          return flow();
        case "input":
          return void stream.write(control.data);
        case "resize":
          return setSize(channel, control);
      }
    },
    close: async () => {
      isOver = true;
      clearTimeout(resumeTimer);
      await shell.close().finally(() => screen.dispose());
    },
  };
}
