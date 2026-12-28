// ターミナルパネル（docs/nd-factory/terminal-panel.md の「運ぶ道」）の、中継に載せる形。ブラウザーが項目の種類 terminal（RELAY_KINDS.terminal）で要求を送り、
// nd ランタイムが同じ番号（channel）で返す。番号はターミナル 1 つに 1 つ振る。中身は運び方が暗号化するので、中継には暗号文しか見えない。
// フロントでも動くよう node: の組み込みを読まない

/** ターミナルの数（設計の値） */
export const TERMINAL_LIMITS = {
  maxCols: 1_000,
  maxRows: 1_000,
  /** 1 回に打つ文字（貼り付けを含む）の長さの上限 */
  maxInputChars: 1024 * 1024,
} as const;

export type TerminalSize = { readonly cols: number; readonly rows: number };

/** ブラウザーからの要求。open は、新しく開くときも、切れた後に続きから使うときも送る。close はシェルを終える */
export type TerminalRequest =
  | ({ readonly op: "open"; readonly terminal_id: string } & TerminalSize)
  | { readonly op: "input"; readonly data: string }
  | ({ readonly op: "resize" } & TerminalSize)
  | { readonly op: "close" };

/** シェルが終わった理由。exited はシェルが自分で終わった、closed は閉じた、expired は切れたまま待つ時間を過ぎた、stopped は nd ランタイムが止まる、taken は別の接続が同じターミナルを開いた（シェルは続く） */
export type TerminalExitReason = "exited" | "closed" | "expired" | "stopped" | "taken";
/** 開かなかった理由。unknown は API が渡していない ID、ended はもう終わったターミナル、endpoint は Docker の接続先が UNIX ソケットでない、invalid は要求の形が違う、failed はほかの失敗 */
export type TerminalRefusal = "unknown" | "ended" | "endpoint" | "invalid" | "failed";

/** nd ランタイムからの知らせ。opened の screen は、開いた時点の表示と過去の行を端末に書ける文字にしたもの（続きなら、切れていた間の出力も入る） */
export type TerminalEvent =
  | { readonly event: "opened"; readonly resumed: boolean; readonly screen: string }
  | { readonly event: "exit"; readonly reason: TerminalExitReason; readonly code: number | null }
  | { readonly event: "refused"; readonly reason: TerminalRefusal };

const isCount = (value: unknown, max: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;

/** 項目の中身を要求として読む。形が違えば null */
export function terminalRequest(data: Uint8Array): TerminalRequest | null {
  let value: Record<string, unknown> | null;
  try {
    value = JSON.parse(new TextDecoder().decode(data)) as Record<string, unknown> | null;
  } catch {
    return null;
  }
  const { op, terminal_id, cols, rows, data: text } = value ?? {};
  switch (op) {
    case "open":
      return typeof terminal_id === "string" && isCount(cols, TERMINAL_LIMITS.maxCols) && isCount(rows, TERMINAL_LIMITS.maxRows) ? { op, terminal_id, cols, rows } : null;
    case "resize":
      return isCount(cols, TERMINAL_LIMITS.maxCols) && isCount(rows, TERMINAL_LIMITS.maxRows) ? { op, cols, rows } : null;
    case "input":
      return typeof text === "string" && text.length <= TERMINAL_LIMITS.maxInputChars ? { op, data: text } : null;
    case "close":
      return { op };
    default:
      return null;
  }
}

// nd ランタイムからの項目は、頭の 1 バイトで、出力のバイト列と知らせの JSON を分ける。出力は文字の途中で切れることがあるので、文字に直さずに運ぶ
const OUTPUT = 0;
const EVENT = 1;

const tagged = (tag: number, body: Uint8Array): Uint8Array => {
  const out = new Uint8Array(body.length + 1);
  out[0] = tag;
  out.set(body, 1);
  return out;
};

export const encodeTerminalOutput = (bytes: Uint8Array): Uint8Array => tagged(OUTPUT, bytes);
export const encodeTerminalEvent = (event: TerminalEvent): Uint8Array => tagged(EVENT, new TextEncoder().encode(JSON.stringify(event)));

/** nd ランタイムからの項目の中身を読む。出力ならバイト列、知らせならその値。知らない頭なら null */
export function decodeTerminalReply(data: Uint8Array): Uint8Array | TerminalEvent | null {
  if (data[0] === OUTPUT) return data.subarray(1);
  return data[0] === EVENT ? (JSON.parse(new TextDecoder().decode(data.subarray(1))) as TerminalEvent) : null;
}
