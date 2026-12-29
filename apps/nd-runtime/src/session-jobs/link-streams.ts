import { Duplex } from "node:stream";
import type { DockerOperation } from "@nd-factory/contracts/runtime-channel";
import { type SessionLinkItem, streamOpened, streamRead, terminalOpened } from "@nd-factory/contracts/runtime-channel/editor";
import type { TerminalSize } from "@nd-factory/core/terminal-relay";
import type { SessionJobsDeps } from "./area.ts";

// セッションのつなぎと再開用のコピーの下で使う、出し入れを続ける実行。Docker の決めた操作（session_stream_*・session_terminal_*）を、Node の流れとして読み書きする

type Operate = SessionJobsDeps["operate"];

/** つなぎの中身が、本体へ返す口 */
export type LinkOutput = {
  push(item: SessionLinkItem): void;
  /** 本体が受け取らずに溜まっているか */
  busy(): boolean;
  /** 本体がまだ受け取っていない項目を捨てる */
  discard(): void;
  /** 中身が終わった。`code` はシェルの終了コード */
  end(code: number | null): void;
};
export type LinkWork = {
  receive(item: SessionLinkItem): void;
  /** 止める。シェルか子のプロセスを終え残したら投げる */
  close(): Promise<void>;
};
/** Docker の接続先が、シェルを開ける UNIX ソケットでない */
export class LinkEndpointError extends Error {}

/** 出力が出るか書き終えるまで待つ操作の上限。何も出ないシェルを切らないよう、タイマーに渡せる最も長い値（約 24 日）にする */
const WAIT_MS = 2 ** 31 - 1;
/** 開く・閉じる・大きさを変える操作を待つ長さ。本体の側のそれぞれの上限より長くする */
const CONTROL_MS = 3 * 60_000;
/** 1 回に書く長さ。base64 にして、操作の引数の上限に収まる */
const WRITE_BYTES = 1024 * 1024;

export type OperatedStream = {
  /** 途中で切れたのも、終わりと同じに `end` で知らせる。誤りは出さない */
  readonly stream: Duplex;
  /** 終わったシェルの終了コード */
  exitCode(): number | null;
  close(): Promise<void>;
};

/** `stream_id` の実行を、流れとして読み書きする */
export function operatedStream(operate: Operate, stream_id: number): OperatedStream {
  let exitCode: number | null = null;
  const read = async (): Promise<Buffer | null> => {
    const { data, code } = streamRead.parse(await operate({ name: "session_stream_read", stream_id }, WAIT_MS));
    exitCode = code ?? null;
    return data === null ? null : Buffer.from(data, "base64");
  };
  const write = async (chunk: Buffer): Promise<void> => {
    for (let at = 0; at < chunk.length; at += WRITE_BYTES) {
      await operate({ name: "session_stream_write", stream_id, data: chunk.subarray(at, at + WRITE_BYTES).toString("base64"), end: false }, WAIT_MS);
    }
  };
  const stream = new Duplex({
    read: () => void read().then((chunk) => stream.push(chunk), () => stream.push(null)),
    // 書けなくなったのは、読む側が終わりとして受ける
    write: (chunk: Buffer, _encoding, done) => void write(chunk).then(() => done(), () => done()),
    final: (done) => void operate({ name: "session_stream_write", stream_id, data: "", end: true }, WAIT_MS).then(() => done(), () => done()),
  });
  return {
    stream,
    exitCode: () => exitCode,
    close: async () => {
      stream.destroy();
      await operate({ name: "session_stream_close", stream_id }, CONTROL_MS);
    },
  };
}

/** セッションのコンテナの中でコマンドを打つ。打てなければ投げる */
export async function openCommand(operate: Operate, target: Omit<Extract<DockerOperation, { name: "session_stream_open" }>, "name">): Promise<OperatedStream> {
  const { stream_id } = streamOpened.parse(await operate({ name: "session_stream_open", ...target }, CONTROL_MS));
  return operatedStream(operate, stream_id);
}

export type OperatedTerminal = OperatedStream & { resize(size: TerminalSize): Promise<void> };

/** セッションのコンテナの中で、端末の口のあるシェルを起こす。起こせなければ投げる */
export async function openTerminal(operate: Operate, target: { readonly session_id: string; readonly folder: string } & TerminalSize): Promise<OperatedTerminal> {
  const opened = terminalOpened.parse(await operate({ name: "session_terminal_open", ...target }, CONTROL_MS));
  if ("error" in opened) throw new LinkEndpointError();
  const { stream_id } = opened;
  return { ...operatedStream(operate, stream_id), resize: async ({ cols, rows }) => void (await operate({ name: "session_terminal_resize", stream_id, cols, rows }, CONTROL_MS)) };
}
