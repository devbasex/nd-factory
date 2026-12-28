import { encodeTerminalEvent, encodeTerminalOutput, type TerminalEvent, type TerminalRequest, terminalRequest } from "@nd-factory/core/terminal-relay";

// ターミナルの中継の先の、nd ランタイムとシェルの偽（e2e のターミナルパネル）。打った文字を受けて、決めたコマンドにだけ答える。
// `less` と `vim` は、別の表示面（alternate screen）と矢印の切り替え（DECCKM）を本物と同じ符号で使う、小さい真似である

type Send = (data: Uint8Array) => void;
type Shell = { cols: number; rows: number; mode: "bash" | "less" | "vim" | "cat"; line: string; top: number; text: string; isInserting: boolean; send: Send };

const PROMPT = "\x1b[32mdev@web\x1b[0m:\x1b[34m/work/web\x1b[0m$ ";
const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";
/** `cat` が入力を受け始めたことの印 */
export const CAT_READY = "cat の入力待ち";
const LOG = Array.from({ length: 200 }, (_, i) => `${i + 1} 行目の記録`);

export type FakeShells = {
  /** 受けた要求の並び */
  readonly requests: TerminalRequest[];
  receive(channel: number, data: Uint8Array, send: Send): void;
  /** 今開いているシェルの数 */
  open(): number;
};

export function fakeShells(): FakeShells {
  const requests: TerminalRequest[] = [];
  // 切れても、ターミナルの ID ごとにシェルを残す
  const shells = new Map<string, Shell>();
  const channels = new Map<number, string>();

  const event = (shell: Shell, value: TerminalEvent): void => shell.send(encodeTerminalEvent(value));
  const print = (shell: Shell, text: string): void => shell.send(encodeTerminalOutput(new TextEncoder().encode(text)));
  const prompt = (shell: Shell): void => print(shell, PASTE_ON + PROMPT);

  const drawLess = (shell: Shell): void => print(shell, `\x1b[H\x1b[2J${LOG.slice(shell.top, shell.top + shell.rows - 1).join("\r\n")}\r\n\x1b[7m記録.txt\x1b[0m`);
  const drawVim = (shell: Shell): void => print(shell, `\x1b[H\x1b[2J${shell.text}${"\r\n\x1b[34m~\x1b[0m".repeat(shell.rows - 2)}\x1b[${shell.rows};1H${shell.isInserting ? "-- INSERT --" : shell.line}`);

  const run = (shell: Shell, id: string): void => {
    const line = shell.line;
    shell.line = "";
    print(shell, `\r\n${PASTE_OFF}`);
    if (line === "exit") {
      shells.delete(id);
      return event(shell, { event: "exit", reason: "exited", code: 0 });
    }
    if (line === "cat") {
      shell.mode = "cat";
      // 括弧つきの貼り付けを切る符号の後に出す。これが見えれば、端末も切り替えを読み終えている
      return print(shell, `${CAT_READY}\r\n`);
    }
    if (line.startsWith("less ") || line.startsWith("vim ")) {
      Object.assign(shell, { mode: line.startsWith("less") ? "less" : "vim", top: 0, text: "", isInserting: false });
      print(shell, "\x1b[?1049h\x1b[?1h");
      return shell.mode === "less" ? drawLess(shell) : drawVim(shell);
    }
    if (line.startsWith("echo ")) print(shell, `${line.slice("echo ".length)}\r\n`);
    if (line === "stty size") print(shell, `${shell.rows} ${shell.cols}\r\n`);
    if (line === "ls") print(shell, "\x1b[34m日本語のフォルダー\x1b[0m  \x1b[31m赤.txt\x1b[0m\r\n");
    prompt(shell);
  };
  const leave = (shell: Shell): void => {
    Object.assign(shell, { mode: "bash", line: "" });
    print(shell, "\x1b[?1l\x1b[?1049l");
    prompt(shell);
  };

  const type = (shell: Shell, id: string, data: string): void => {
    if (shell.mode === "less") {
      if (data === "q") return leave(shell);
      if (data === "\x1bOB") shell.top += 1;
      if (data === "\x1bOA") shell.top = Math.max(0, shell.top - 1);
      return drawLess(shell);
    }
    if (shell.mode === "vim") {
      if (data === "\x1b") shell.isInserting = false;
      else if (shell.isInserting) shell.text += data;
      else if (data === "i") shell.isInserting = true;
      else if (data === "\r" && shell.line === ":wq") return leave(shell);
      else shell.line += data;
      return drawVim(shell);
    }
    // 括弧つきの貼り付けは、実行せずに行に入れる
    if (data.startsWith("\x1b[200~")) {
      const pasted = data.slice("\x1b[200~".length, -"\x1b[201~".length);
      shell.line += pasted;
      return print(shell, pasted.replaceAll("\r", "\r\n"));
    }
    for (const char of data) {
      if (shell.mode === "cat" && char === "\x03") {
        shell.mode = "bash";
        print(shell, "^C\r\n");
        prompt(shell);
      } else if (shell.mode === "cat" && char === "\r") {
        print(shell, `\r\n受けた: ${shell.line}\r\n`);
        shell.line = "";
      } else if (char === "\r") run(shell, id);
      else {
        shell.line += char;
        print(shell, char);
      }
    }
  };

  return {
    requests,
    open: () => shells.size,
    receive(channel, data, send) {
      const request = terminalRequest(data);
      if (request === null) return;
      requests.push(request);
      if (request.op === "open") {
        const { terminal_id, cols, rows } = request;
        const before = shells.get(terminal_id);
        const shell: Shell = { ...(before ?? { mode: "bash", line: "", top: 0, text: "", isInserting: false }), cols, rows, send };
        shells.set(terminal_id, shell);
        channels.set(channel, terminal_id);
        return event(shell, { event: "opened", resumed: before !== undefined, screen: `${before === undefined ? "" : "続きの表示\r\n"}${PASTE_ON}${PROMPT}` });
      }
      const id = channels.get(channel);
      const shell = id === undefined ? undefined : shells.get(id);
      if (id === undefined || shell === undefined) return;
      if (request.op === "input") type(shell, id, request.data);
      else if (request.op === "resize") Object.assign(shell, { cols: request.cols, rows: request.rows });
      else shells.delete(id);
    },
  };
}
