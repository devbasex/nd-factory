// 会話ログのパーサーの型（設計は docs/nd-factory/detail/local-conversation.md）。
// Claude Code の会話ログの形式を読むのは apps/web/src/transcript/ だけにし、フロントの部品は表示単位（DisplayUnit）だけを読む
import type { AgentSender } from "@nd-factory/contracts/hook-notice";
import type { SecretsNotice } from "@nd-factory/contracts/secrets-notice";

// 欠落範囲の理由。missing は手元に残っていない範囲、paused は送るのを止めていた範囲
export type GapReason = "missing" | "paused";

// local_messages.list から受けたチャンク。body が null なら欠落範囲のマーカーで、length はその範囲の長さ
export type ChunkIn = {
  seq: number;
  fileId: string;
  generation: number;
  startOffset: number;
  length: number;
  body: Uint8Array | null;
  gapReason: GapReason | null;
  // 中継が切り替えた、続きの会話のもの
  continued?: true;
};

// LineStore が持つ 1 行。line は LineStore が振る行の番号（新しい方へ 0・1・2…、古い方へ -1・-2…）で、
// 表示単位の元の行の参照（SourceRef）と画像の参照（ImageRef）はこの番号を指す
// opens は、続きの会話の最初の行の印
type LinePosition = { line: number; seq: number; fileId: string; generation: number; opens?: true };
export type SourceLine = LinePosition & ({ text: string } | { gap: true; reason: GapReason });

// appendChunk が会話ログの ID ごとに持ち越す、改行がまだ来ていないバイト列
export type LineBuffer = { readonly pending: ReadonlyMap<string, Uint8Array> };

export type ImageRef = { line: number; path: readonly number[]; mediaType: string; bytes: number };
type SourceRef = { lines: readonly number[] };

export type ToolResultPart =
  | { type: "text"; text: string }
  | { type: "image"; ref: ImageRef }
  | { type: "raw_block"; json: string };
export type ToolResult = { isError: boolean; parts: readonly ToolResultPart[] };

export type AssistantBlock =
  | { type: "text"; text: string }
  // text が空なら、思考の中身は記録されていない
  | { type: "thinking"; text: string }
  // resultAgentId は結果の行の toolUseResult.agentId（findSubagent が使う）
  | { type: "tool_use"; id: string; name: string; input: unknown; result: ToolResult | null; resultAgentId: string | null }
  | { type: "raw_block"; json: string };

// unknown_type は表に無い type の行（畳んで出す）、unknown_shape は知っている type で形が違う行（発言かもしれないので開いたまま出す）
export type RawReason = "bad_json" | "unknown_shape" | "unknown_type";

// 裏の作業の終わり方。progress は、終わっていない作業の途中の知らせ
export type TaskNoticeStatus = "done" | "failed" | "stopped" | "progress";

// asks は、ツールの実行をまとめるために分けた応答の、元の応答に問い（AskUserQuestion）があること。lastAt は最後に足した行の時刻、outputTokens は会話ログに書かれた出力の token の数（書かれていなければ無い）
export type AssistantUnit = { kind: "assistant"; key: string; at: string | null; asks?: true; lastAt: string | null; model: string | null; outputTokens?: number; blocks: readonly AssistantBlock[]; source: SourceRef };

export type DisplayUnit =
  // fromScreen は、端末で打ったのでなく nd-factory のフロントから人が送った文。agent は、人でなく nd-factory の仕組み（エージェント）が組んで送った文で、fromScreen とは同時に付かない
  // attached は、まだ会話に載っていない文に添えた画像の枚数。フロントだけが付ける
  | { kind: "human"; key: string; at: string | null; text: string; images: readonly ImageRef[]; fromScreen?: true; agent?: AgentSender; attached?: number; source: SourceRef }
  | { kind: "command"; key: string; at: string | null; name: string; args: string; output: string | null; source: SourceRef }
  | AssistantUnit
  // 続いたツールの実行を 1 行にまとめたもの。描くときに shownUnits だけが作り、units はツールの実行だけの応答
  | { kind: "tool_group"; key: string; at: string | null; units: readonly AssistantUnit[] }
  | { kind: "tool_result"; key: string; at: string | null; result: ToolResult; source: SourceRef }
  | { kind: "compact"; key: string; at: string | null; summary: string | null; source: SourceRef }
  | { kind: "system"; key: string; at: string | null; level: "error" | "warning"; text: string; source: SourceRef }
  // 裏の作業の行。name は 1 行に出す作業の名前、summary は Claude Code が書いた要約の全文、body は開いて読む報告か途中の知らせ
  | { kind: "task_notice"; key: string; at: string | null; status: TaskNoticeStatus; name: string; summary: string; body: string | null; source: SourceRef }
  // シークレットを渡した知らせ。text は AI に届いた文で、送った文の照合だけに使い、描かない
  | ({ kind: "secrets_notice"; key: string; at: string | null; text: string; source: SourceRef } & SecretsNotice)
  | { kind: "internal"; key: string; count: number; types: readonly string[]; source: SourceRef }
  | { kind: "sidechain"; key: string; agentId: string; units: readonly DisplayUnit[]; source: SourceRef }
  | { kind: "raw"; key: string; reason: RawReason; type: string | null; text: string }
  | { kind: "file_switch"; key: string; rewritten: boolean }
  // 中継が続きの会話へ切り替えた所。handover は、続きの会話へ最初に渡した引継ぎの文
  | { kind: "relay_switch"; key: string; at: string | null; handover: string | null; source: SourceRef }
  // 中継が同じ会話を起動し直して送った文。人の発言ではない
  | { kind: "relay_prompt"; key: string; at: string | null; text: string; source: SourceRef }
  // nd ランタイムが会話を起こすために端末へ打った行（起こす行）。人の発言ではない
  | { kind: "wake"; key: string; at: string | null; source: SourceRef }
  | { kind: "gap"; key: string; reason: GapReason };

// user の行の内容のブロックを分けたもの
export type UserPart =
  | { type: "text"; text: string }
  | { type: "image"; ref: ImageRef }
  | { type: "tool_result"; toolUseId: string; result: ToolResult }
  | { type: "raw_block"; json: string };

// 行の項目に共通の値。line・seq・fileId・generation は元の行の位置、uuid は重なったチャンクの 2 回目を捨てるのに使う
type EntryBase = LinePosition & { uuid: string | null; at: string | null };

// classifyLine の結果（1 行を写しの表で分けた「行の項目」）。foldEntries はこの形だけを読み、行の形を読まない
export type LineEntry = EntryBase &
  (
    | { kind: "raw"; reason: RawReason; type: string | null; text: string }
    | { kind: "sidechain"; agentId: string; inner: LineEntry }
    | { kind: "compact_summary"; text: string }
    // relayPrompt は、次の発言が中継の送った文だという印
    | { kind: "internal"; type: string; relayPrompt?: true }
    | { kind: "command"; name: string; args: string }
    | { kind: "command_output"; text: string }
    | { kind: "wake" }
    | { kind: "human"; text: string; fromScreen?: true; agent?: AgentSender }
    | { kind: "user_blocks"; parts: readonly UserPart[]; resultAgentId: string | null }
    | { kind: "system"; level: "error" | "warning"; text: string }
    | { kind: "task_notice"; status: TaskNoticeStatus; name: string; summary: string; body: string | null }
    | ({ kind: "secrets_notice"; text: string } & SecretsNotice)
    | { kind: "assistant_part"; messageId: string; model: string | null; outputTokens?: number; blocks: readonly AssistantBlock[] }
    | { kind: "compact_boundary"; preTokens: number | null }
    | { kind: "gap"; reason: GapReason }
  );

// findSubagent が読む、local_sessions.list の手元の会話の行の値（design-detail-shared.md の local_sessions.list）
export type LocalSessionRow = {
  machine_id: string;
  container_id: string;
  session_id: string;
  agent_id: string | null;
  parent_file_id: string | null;
  tool_use_id: string | null;
};
