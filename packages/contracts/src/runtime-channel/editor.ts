import { z } from "zod";
import { idOf } from "../ids.ts";
import { githubRepo } from "../values.ts";
import { commandArgs, commandCwd, commandName } from "./command.ts";

// 通り道の形のうち、エディターの範囲。セッションのつなぎの仕事と、その下で使う、セッションのコンテナのコマンドかシェルと出し入れを続ける実行（ストリーム）を持つ

const terminalCount = z.int().min(1).max(1_000);
const terminalSize = { cols: terminalCount, rows: terminalCount };

// セッションのつなぎ（docs/nd-factory/detail/session-editor.md の「本体とコンテナの分け方」）。本体が付けた ID で開き、項目を送り、来た項目を受ける。
// 開いている間の状態は開いた側だけが持つので、4 つの仕事は同じ側に頼む
const linkId = z.int().min(1);
const linkTarget = z.discriminatedUnion("kind", [
  // エディターのファイルの操作
  z.strictObject({ kind: z.literal("files"), session_id: idOf("ses"), repository: githubRepo }),
  // 手元の Chrome の、コンテナの中の CDP の口
  z.strictObject({ kind: z.literal("browser"), session_id: idOf("ses"), connection_id: idOf("bcn") }),
  // ターミナルのシェル
  z.strictObject({ kind: z.literal("terminal"), session_id: idOf("ses"), folder: commandCwd, ...terminalSize }),
]);
export type SessionLinkTarget = z.infer<typeof linkTarget>;
// 項目 1 つの中身の上限（バイト）。base64 にして 1 行に載せても、通り道の 1 行の上限（64 MB）に収まる長さ
export const LINK_ITEM_MAX_BYTES = 45 * 1024 * 1024;
const linkItem = z.strictObject({
  channel: z.int().min(0).max(0xffff_ffff),
  // base64。長い文字を正規表現で確かめると止まりうるので、長さだけを見る。読めない字は捨てて読む
  data: z.string().max((LINK_ITEM_MAX_BYTES / 3) * 4),
  // 本体に知らせること。operated は手元の Chrome を操作する頼み、resize_failed はターミナルの大きさを変えられなかった
  note: z.enum(["operated", "resize_failed"]).optional(),
});
export type SessionLinkItem = z.infer<typeof linkItem>;
// つなぎが終わった。code はシェルの終了コード（シェルでないか、読めなければ null）
const linkEnd = z.strictObject({ code: z.int().nullable() });

export const JOBS = {
  // endpoint は Docker の接続先が UNIX ソケットでない、failed はほかの理由で開けなかった
  session_link_open: { params: z.strictObject({ link_id: linkId, target: linkTarget }), result: z.strictObject({ error: z.enum(["endpoint", "failed"]).nullable() }) },
  session_link_send: { params: z.strictObject({ link_id: linkId, item: linkItem }), result: z.null() },
  // 来るまで待つ。しばらく来なければ、空で返す
  session_link_receive: { params: z.strictObject({ link_id: linkId }), result: z.strictObject({ items: z.array(linkItem), end: linkEnd.nullable() }) },
  // 終わった後も 1 回頼む。clean が偽なら、シェルか子のプロセスを終え残した
  session_link_close: { params: z.strictObject({ link_id: linkId }), result: z.strictObject({ clean: z.boolean() }) },
} as const;

// ターミナルのつなぎへ送る項目の中身。番号（channel）は映す相手ごとに変え、出力と表示は、最後の attach の番号で返る
export const terminalControl = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("attach"), resumed: z.boolean(), ...terminalSize }),
  z.strictObject({ op: z.literal("detach") }),
  z.strictObject({ op: z.literal("input"), data: z.string() }),
  z.strictObject({ op: z.literal("resize"), ...terminalSize }),
]);
export type TerminalControl = z.infer<typeof terminalControl>;

// 1 回に運ぶ中身（base64）
const chunk = z.base64().max(1_400_000);
const streamId = z.int().min(1);

export const OPERATIONS = [
  // セッションのコンテナの中で、セッションの利用者としてコマンドを打ち、標準入出力を開いたままにする。
  // 標準エラーは読まない。`ndf` は、失敗の出力からシークレットの値を伏せられないので、ここでは打てない（session_exec で打つ）
  z.strictObject({ name: z.literal("session_stream_open"), session_id: idOf("ses"), command: commandName.refine((name) => name !== "ndf"), args: commandArgs, cwd: commandCwd.optional() }),
  // 標準入力へ書く。書き終えるまで答えない。end は、これで標準入力を閉じる
  z.strictObject({ name: z.literal("session_stream_write"), stream_id: streamId, data: chunk, end: z.boolean() }),
  // 標準出力の続きを読む。出るまで待つ
  z.strictObject({ name: z.literal("session_stream_read"), stream_id: streamId }),
  // セッションのコンテナの folder で、端末の口のある bash を起こす。コマンドと利用者は選べない。書く・読む・閉じるのは、上と同じ番号の操作で行う
  z.strictObject({ name: z.literal("session_terminal_open"), session_id: idOf("ses"), folder: commandCwd, ...terminalSize }),
  z.strictObject({ name: z.literal("session_terminal_resize"), stream_id: streamId, ...terminalSize }),
  // コマンドを止める。もう終わっていてもよい。シェルなら子のプロセスごと終え、終え残したら失敗にする
  z.strictObject({ name: z.literal("session_stream_close"), stream_id: streamId }),
] as const;

export const streamOpened = z.strictObject({ stream_id: streamId });
export type StreamOpened = z.infer<typeof streamOpened>;
// endpoint は、Docker の接続先が UNIX ソケットでない
export const terminalOpened = z.union([streamOpened, z.strictObject({ error: z.literal("endpoint") })]);
export type TerminalOpened = z.infer<typeof terminalOpened>;
// data が null なら、標準出力が終わった。コマンドの番号はもう使えない。シェルなら code に終了コードが付き、番号は閉じるまで残る
export const streamRead = z.strictObject({ data: chunk.nullable(), code: z.int().nullable().optional() });
export type StreamRead = z.infer<typeof streamRead>;
