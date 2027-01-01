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
/** 見えない端末がまだ描いていない出力の上限（バイト）。超えたらシェルの出力を読むのを止める。つなぎ直した直後は、この分がまとめて送られる */
const UNDRAWN_MAX = 128 * 1024;
/** 読むのを止めた後、再び読めるかを見る間隔 */
const RESUME_MS = 10;
/** Ctrl+C の文字 */
const INTERRUPT = "\x03";
/** 読むのを止めてからこの長さの間は、出力が詰まっているとみなす。詰まっている間も、続きを少しずつ読むためである */
const BACKLOG_MS = 1_000;
/** 詰まっている間の Ctrl+C の後、続けてこの回数（RESUME_MS ごと）見ても出力が無ければ、残りを読み終えたとみなす。時刻で計ると、プロセスが少し止まっただけで取り違える */
const SKIP_QUIET_TICKS = 10;
/** Ctrl+C で止まらないコマンドでも、この回数で表示を送り直し、続きを映す */
const SKIP_MAX_TICKS = 300;
/** 相手へ送る項目 1 つの長さ（バイト）。まとめて読んだ出力も、この長さごとに、送ってよいかを確かめられる */
const ITEM_BYTES = 16 * 1024;

export async function openTerminalLink(operate: SessionJobsDeps["operate"], { session_id, folder, cols, rows }: Extract<SessionLinkTarget, { kind: "terminal" }>, out: LinkOutput): Promise<LinkWork> {
  const shell = await openTerminal(operate, { session_id, folder, cols, rows });
  const { stream } = shell;
  // 読めない並びの診断を書かせない。縮まないファイルの cat では 1 MB ごとに数千件になり、書き終えるまで描くのも打鍵を受けるのも待つ
  const screen = new headless.Terminal({ cols, rows, scrollback: SCROLLBACK, allowProposedApi: true, logLevel: "off" });
  const serializer = new serializeAddon.SerializeAddon();
  screen.loadAddon(serializer);
  /** 映している相手の番号。だれにも映していなければ null */
  let seat: number | null = null;
  /** 表示を送り終えるまでに出た出力。送り終えていれば null */
  let held: Buffer[] | null = null;
  let undrawn = 0;
  let isOver = false;
  let resumeTimer: ReturnType<typeof setTimeout> | undefined;
  /** 出力を相手へ送らず、見えない端末にだけ流している間の時計。送っていれば null */
  let skipTimer: ReturnType<typeof setTimeout> | null = null;
  let pausedAt = -Infinity;
  /** 続けて出力の無かった回数 */
  let quietTicks = 0;
  /** まだ Docker へ送っていない、最後に受けた大きさ。無ければ null */
  let nextSize: { readonly channel: number; readonly size: TerminalSize } | null = null;
  let isResizing = false;
  const push = (channel: number, data: Uint8Array): void => out.push({ channel, data: Buffer.from(data).toString("base64") });

  const pushOutput = (channel: number, chunk: Buffer): void => {
    for (let at = 0; at < chunk.length; at += ITEM_BYTES) push(channel, encodeTerminalOutput(chunk.subarray(at, at + ITEM_BYTES)));
  };

  // 出力の多いコマンドで溜め込まないよう、相手か見えない端末が追いつくまで読まない。読まなければ端末の口が詰まり、コマンドの側が待つ
  const flow = (): void => {
    clearTimeout(resumeTimer);
    if (isOver) return;
    if (undrawn <= UNDRAWN_MAX && (seat === null || skipTimer !== null || !out.busy())) return void stream.resume();
    stream.pause();
    pausedAt = performance.now();
    resumeTimer = setTimeout(flow, RESUME_MS);
  };
  // 続けて送ると Docker に届く順が入れ替わり、前の大きさで上書きされうる。前の変更の返事を待ってから、最後に受けた大きさだけを送る
  const sendSizes = async (): Promise<void> => {
    if (isResizing) return;
    isResizing = true;
    while (nextSize !== null && !isOver) {
      const { channel, size } = nextSize;
      nextSize = null;
      await shell.resize(size).catch(() => out.push({ channel, data: "", note: "resize_failed" }));
    }
    isResizing = false;
  };
  const setSize = (channel: number, size: TerminalSize): void => {
    screen.resize(size.cols, size.rows);
    nextSize = { channel, size };
    void sendSizes();
  };
  /** ここまでに受けた出力を描き終えたところの表示を送り、その後の出力を続ける */
  const sendScreen = (channel: number, resumed: boolean): void => {
    const waiting: Buffer[] = [];
    held = waiting;
    screen.write("", () => {
      if (isOver || held !== waiting) return;
      push(channel, encodeTerminalEvent({ event: "opened", resumed, screen: serializer.serialize() }));
      held = null;
      for (const chunk of waiting) pushOutput(channel, chunk);
    });
    flow();
  };
  const stopSkip = (): void => {
    if (skipTimer !== null) clearTimeout(skipTimer);
    skipTimer = null;
  };
  // 詰まっている間の Ctrl+C では、Docker の側にも残る出力を全部送ると、入力待ちが届くまで長くかかる。残りは見えない端末にだけ流し、
  // 読み終えたところの表示を送り直す。つなぎ直したときと同じなので、表示も、その間に打ったコマンドの結果も欠けない
  const skipBacklog = (channel: number): void => {
    if (skipTimer !== null || held !== null || (!stream.isPaused() && performance.now() - pausedAt > BACKLOG_MS)) return;
    out.discard();
    quietTicks = 0;
    let ticks = 0;
    const check = (): void => {
      ticks += 1;
      quietTicks = stream.isPaused() ? 0 : quietTicks + 1;
      if (ticks < SKIP_MAX_TICKS && quietTicks < SKIP_QUIET_TICKS) return void (skipTimer = setTimeout(check, RESUME_MS));
      skipTimer = null;
      sendScreen(channel, true);
    };
    skipTimer = setTimeout(check, RESUME_MS);
    flow();
  };
  const attach = (channel: number, resumed: boolean, size: TerminalSize): void => {
    stopSkip();
    seat = channel;
    setSize(channel, size);
    sendScreen(channel, resumed);
  };

  stream.on("data", (chunk: Buffer) => {
    if (isOver) return;
    undrawn += chunk.length;
    screen.write(chunk, () => void (undrawn -= chunk.length));
    quietTicks = 0;
    if (held !== null) held.push(chunk);
    else if (seat !== null && skipTimer === null) pushOutput(seat, chunk);
    flow();
  });
  stream.once("end", () => {
    // 見えない端末にだけ流していた出力を、終わったことより先に届ける
    if (skipTimer !== null && seat !== null) {
      stopSkip();
      sendScreen(seat, true);
    }
    screen.write("", () => out.end(shell.exitCode()));
  });

  return {
    receive: ({ channel, data }) => {
      const control = terminalControl.parse(JSON.parse(Buffer.from(data, "base64").toString("utf8")));
      switch (control.op) {
        case "attach":
          return attach(channel, control.resumed, control);
        case "detach":
          stopSkip();
          seat = null;
          held = null;
          return flow();
        case "input":
          if (control.data.includes(INTERRUPT)) skipBacklog(channel);
          return void stream.write(control.data);
        case "resize":
          return setSize(channel, control);
      }
    },
    close: async () => {
      isOver = true;
      clearTimeout(resumeTimer);
      stopSkip();
      await shell.close().finally(() => screen.dispose());
    },
  };
}
