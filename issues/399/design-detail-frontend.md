# フロントエンドの詳細設計（#399）

入口: [design-detail.md](design-detail.md)・設計: [design.md](design.md)

この文書は、ブラウザで動く `apps/web` のうち、手元の会話を読む部分を決める。会話ログのパーサー（Claude Code の会話ログの行を表示単位へ写す）、描き方と守り（信頼しない入力として描く）、状態と性能（読み込みの向き・Web Worker・端末のキャッシュ・スクロール）、画面の部品（R2・R14・R17）、会話以外の情報（status）の見せ方、#400・#401 の問いのカードと入力欄の置き場所を持つ。status の形は [design-detail-shared.md](design-detail-shared.md)、`local_sessions.list`（置き場 `place`・`place_state`・`status`・`status_received_at`・サブエージェントの印 `agent_id`・`parent_file_id`・`tool_use_id`）と `machines.list`（`paused`・`quota_state`・`runtime_outdated`・`min_runtime_version`・`places`）の行の作り方は [design-detail-server.md](design-detail-server.md) にあり、ここでは写さずに使う。

## 部品の流れ

チャンクを受けてから画面に出るまでの部品のつながりを示す。会話ログの形式を読むのは `apps/web/src/transcript/` だけで、画面の部品は表示単位だけを読む（設計書の決定 4）。

```mermaid
flowchart LR
    A["local_messages.list<br/>2 秒ごと（見えている間）"] -->|チャンクのバイト列| H["useTranscript<br/>（画面の側）"]
    C[("端末のキャッシュ<br/>末尾の 200 チャンク・4 MB")] -->|開いた直後| H
    H -->|postMessage| W["transcript.worker.ts<br/>LineStore・classifyLine・foldEntries"]
    W -->|表示単位の並び| H
    H --> F["ConversationFlow<br/>末尾を追う・古い分を読む"]
    F --> U["UnitView<br/>種類ごとの描き方"]
    U -->|Markdown| D["DocumentBody<br/>構文木から React の要素"]
    U -->|画像を開いたとき| W
```

## 会話ログのパーサー

満たす決定: 決定 4・10・20、決定 15・17、受け入れ条件 3・4・7

分け方の理由: Claude Code の会話ログの形式を読むのは、このモジュールだけにする（決定 4）。チャンクは行の途中や UTF-8 の文字の途中で切れることがあるので、会話ログの ID と世代ごとにバイト列のままつなぎ、改行までそろってから 1 行として UTF-8 で読む（決定 10）。読む処理は 3 段に分ける。(1) `LineStore` がチャンクを行にする。(2) `classifyLine` が 1 行を 1 つの「行の項目」に分ける（前後の行を見ない）。(3) `foldEntries` が行の項目の並びを表示単位にまとめる（同じ `message.id` の行・ツールの呼び出しと結果の組・要約の境目）。(2) を 1 行で閉じるのは、形が変わったときに直す場所を 1 つの表に絞るためで、(3) は行の形を読まず、行の項目だけを読む。3 段とも DOM を使わず、Web Worker の中でも単体テストの中でも同じコードで動く。

### 確認した会話ログの形

この環境の `~/.claude/ndf/accounts/*/projects/` の下の会話ログ（Claude Code 2.1 系。本体 32,384 本とサブエージェントの 7,644 本）を、キーと `type` の種類と行の大きさだけ数えて確認した（中身は読み出していない）。設計に効いた点は次のとおりである。

| 点 | 確認した形 | 設計への効き方 |
| --- | --- | --- |
| 行の `type` | `user`・`assistant`・`system`・`attachment` のほかに、`message` を持たない内部の行が 30 種類以上ある（`last-prompt`・`queue-operation`・`file-history-snapshot`・`ai-title`・`custom-title`・`cost-state`・`permission-mode`・`api-request` の類など）。`attachment` は行の数で最も多い | 内部の行の表を持ち、画面では「内部の行 N 件」に畳む |
| 応答の分け書き | 1 つの応答（同じ `message.id`）が、内容のブロック 1 つずつの複数の行に分かれる。抜き出した 400 本で、2 行以上に分かれた `message.id` が約半分 | `message.id` で 1 つの応答にまとめる |
| 内容のブロック | `assistant` は `text`・`thinking`・`tool_use`、`user` は文字列か `text`・`tool_result`・`image` の並び。`tool_result` の `content` は文字列か `text`・`image`・`tool_reference` の並び | ブロックの種類ごとの描き方の表を持つ |
| 思考 | `thinking` のブロックの大半は本文が空で、`signature` だけを持つ | 本文が空なら「思考（中身は記録されていません）」の 1 行にする |
| サブエージェント | サブエージェントの会話は本体と別のファイル（`<会話の ID>/subagents/agent-<エージェントの ID>.jsonl`）にあり、行は `isSidechain: true` と `agentId` を持つ。本体の会話ログには、呼び出し（`tool_use` の `Agent`）と最後の報告（`tool_result`。行の `toolUseResult.agentId` にエージェントの ID）だけがある。隣の `agent-<エージェントの ID>.meta.json` は呼び出しの `toolUseId` を持つ | nd ランタイムがサブエージェントの会話ログを本体に従う別の手元の会話として送る（決定 20）。画面は本体の呼び出しのカードの位置に、そのサブエージェントの会話を畳んで出し、開くと読み出す。本体に `isSidechain` の行が混ざったときは `agentId` ごとに畳む |
| 内部の発言 | `user` の行のうち `isMeta: true` のもの（スキルの本文・注記の類）がある。`<command-name>` などの印で始まる文字列の発言がある | `isMeta` の行は内部の行にする。コマンドの印はコマンドの 1 行にする |
| 要約の境目 | `/compact` で、`system` の `subtype: "compact_boundary"` の行と、`isCompactSummary: true` の `user` の行（要約の本文）が続く | 境目の 1 行と、畳んだ要約にする |
| 大きい行 | 256 KB を超える行の大半（約 9 割）が画像を含む。最大の会話ログは約 29 MB、90 パーセンタイルは約 1.1 MB | 画像は開いたときだけ描く。読み込みは末尾から（決定 17） |
| 読めない行 | JSON として読めない行がまれにある（全体で 23 行） | `raw` にする |

### 行の種類ごとの写しの表

`classifyLine` は 1 行を次の行の項目（`LineEntry`）に分ける。上の行から順に当て、最初に当たった行で決める。

| 条件（行の形） | 行の項目 | `foldEntries` での扱い | 画面の出し方 |
| --- | --- | --- | --- |
| JSON として読めない | `raw`（理由 `bad_json`） | そのまま 1 単位 | 「読めない行」の見出しで、元の文を等幅で出す（20 行を超えたら畳む） |
| `isSidechain: true` | `sidechain`（`agentId` と、下の行の分け方で分けた中身） | 続く同じ `agentId` の行をまとめて 1 単位 | 「サブエージェントの会話（N 行）」に畳み、開くと中の単位を同じ描き方で出す |
| `type: "user"` かつ `isCompactSummary: true` | `compact_summary`（本文） | 直前の `compact_boundary` と 1 単位にする | 下の `compact_boundary` の行 |
| `type: "user"` かつ `isMeta: true` | `internal`（`type` と元の行） | 続く内部の行とまとめる | 「内部の行 N 件」に畳む |
| `type: "user"` で `message.content` が文字列で、`<command-name>` か `<local-command-stdout>` の印で始まる | `command`（コマンドの名前・引数・出力の文） | 続く出力と 1 単位 | 「コマンド /<名前> <引数>」の 1 行。出力は畳む |
| `type: "user"` で `message.content` が文字列 | `human`（文） | 1 単位 | 人の発言（右寄せ。文のまま、Markdown を描かない） |
| `type: "user"` で `message.content` が並び | ブロックごとに、`text` → `human` の文、`image` → `human` の画像、`tool_result` → `tool_result`（`tool_use_id`・`is_error`・中身）、ほか → `raw_block` | `tool_result` は同じ `tool_use_id` の呼び出しの単位へ付ける。呼び出しが読んだ範囲に無ければ単独の単位 | ツールの結果（下の「描き方と守り」） |
| `type: "assistant"` で `isApiErrorMessage: true` | `system`（水準 `error`・文） | 1 単位 | 中央の 1 行（注意の色） |
| `type: "assistant"` | `assistant_part`（`message.id`・`message.model`・行の `uuid`・ブロックの並び。ブロックは `text`・`thinking`・`tool_use`・ほか → `raw_block`） | 同じ `message.id` の単位へ、行の順にブロックを足す | AI の応答（左寄せ） |
| `type: "system"` で `subtype: "compact_boundary"` | `compact_boundary`（時刻・`compactMetadata` の前の大きさ） | 次の `compact_summary` と 1 単位 | 区切りの線と「ここまでの会話を要約しました」。要約の本文は畳み、開くと Markdown で出す |
| `type: "system"` で `level` が `error`・`warning` | `system`（水準・文） | 1 単位 | 中央の 1 行（`error` は警告の色、`warning` は注意の色） |
| `type: "system"`（ほか） | `internal` | 内部の行とまとめる | 「内部の行 N 件」 |
| `type: "summary"`（前の版の会話の題） | `internal` | 同上 | 同上 |
| `type` が内部の行の表にある（`attachment` と、`message` を持たない既知の種類） | `internal` | 同上 | 同上 |
| ほか（知らない `type`・`user` と `assistant` で `message` の形が違う） | `raw`（理由 `unknown_shape`） | そのまま 1 単位 | 「知らない形の行（type: <値>）」の見出しで、元の文を等幅で出す（20 行を超えたら畳む） |

- 内部の行の表は `classify.ts` の定数 `INTERNAL_TYPES` に置く。表に無い新しい `type` は `raw` で見える形で出るので、形が増えたことに画面で気づける。表に足すのは見えたことを確認してからにする
- 表示単位は元の行の文を持たず、元の行の参照（`SourceRef`。Worker が持つ行の番号の並び）だけを持つ。どの単位も「元の行を出す」の操作で、押したときに Worker へ問い合わせて元の行のとおりの文を受けて開く（決定 4 の「欠かさずに出す」）。元の行には画像の base64 が含まれるので、文を単位に入れると、更新のたびに画像の量に比例した構造化複製がメインスレッドへ起きる。参照だけにすれば、画像と同じく、開いたときにだけ受け渡す

### 単位へのまとめ方

| 場面 | まとめ方 |
| --- | --- |
| 同じ `message.id` の行 | 最初に出た位置に 1 つの `assistant` の単位を作り、後の行のブロックを行の順に足す。間に別の行（ツールの結果など）が挟まっても、同じ単位へ足す。同じ `uuid` の行が 2 回来たら、2 回目を捨てる（重なったチャンクを 2 回描かない） |
| ツールの呼び出しと結果 | `tool_use` の `id` から単位の中の位置を引く表を持ち、`tool_result` の `tool_use_id` で同じ呼び出しのカードへ付ける。結果の無い呼び出しは「結果を待っています」、呼び出しの無い結果は単独の「ツールの結果」の単位にする。古い分を読んで呼び出しが現れたら、まとめ直す（下の「状態と性能」） |
| 内部の行 | 続く `internal` を 1 つの「内部の行 N 件」の単位にまとめる。間に別の単位が入ったら区切る |
| サブエージェント | 本体の `tool_use` の名前が `Agent`（前の版は `Task`）なら、「サブエージェント: <description>」のカードにし、結果（最後の報告）を Markdown で出す。カードの中に、そのサブエージェントの会話（`local_sessions.list` のサブエージェントの会話の行。下の `findSubagent` で結ぶ）を畳んで置き、開くと `local_messages.list`（`agent_id` つき）で読み、本体と同じパーサーと描き方で出す。サブエージェントの会話の中の `Agent` の呼び出しも、同じ形で入れ子に出す。結ぶ行が無ければ（送る前・30 日で消えた）、カードに「サブエージェントの会話はまだ届いていません」を添える。本体に `isSidechain` の行が混ざっていれば、続く同じ `agentId` の行を 1 つの単位に畳む |
| `/compact` | `compact_boundary` と続く `compact_summary` を 1 つの単位にする。要約の後も同じ流れに続けて出す。要約の前の単位は消さない |
| 会話ログの切り替え | チャンクの会話ログの ID が前のチャンクと変わったら（ラッパーの会話の切り替え・アカウントを替えて写した会話・世代を進めた会話ログ）、「会話ログが切り替わりました」の区切りの 1 行を入れ、1 本の流れとして続ける（remote.md の決定 219、決定 209）。世代を進めたとき（書き換え）は「手元の会話ログが書き換えられたので、最初から読み直しています」を添える |
| 欠落範囲のマーカー | 本文の無いチャンクを `gap` の単位にし、`gap_reason` が `missing` なら「この間の会話は手元に残っていません」、`paused` なら「この間は送るのを止めていました」を出す。その会話ログの ID の残りのバイト列を捨てる |

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createLineStore` | `apps/web/src/transcript/line-store.ts` | 新設 | `(limits: { maxBytes: number }) => LineStore` | 会話ログの ID と世代ごとの残りのバイト列と、読み終えた行の並びを持つ入れ物を作る |
| `LineStore.append` | 同上 | 新設 | `(chunks: readonly ChunkIn[]) => { added: readonly SourceLine[] }` | 新しい方のチャンクを連番の順に足し、改行までそろった行を UTF-8 で読んで返す。欠落範囲のマーカーは `gap` の行として返す |
| `LineStore.prepend` | 同上 | 新設 | `(chunks: readonly ChunkIn[]) => { added: readonly SourceLine[] }` | 古い方のページのチャンクを前に足す。前に持っていた「頭の切れ端」（最初のチャンクの、最初の改行より前のバイト列）をつないで行にする |
| `LineStore.trim` | 同上 | 新設 | `(keep: "newer" \| "older") => { droppedBefore: number \| null; droppedAfter: number \| null }` | 持つ行のバイト数の合計が上限を超えたら、読み込んだ向きと反対の端から落とし、落とした境目の連番を返す。`append` の後は `newer` を渡して古い行から落とし（`droppedBefore`）、`prepend` の後は `older` を渡して新しい行から落とす（`droppedAfter`）。今読み込んだ範囲を落とさない |
| `appendChunk` | `apps/web/src/transcript/read-chunk.ts` | 新設 | `(buffer: LineBuffer, chunk: { fileId: string; body: Uint8Array }) => { buffer: LineBuffer; lines: readonly string[] }` | 会話ログの ID ごとの残りのバイト列にチャンクを足し、改行までそろった行を UTF-8 で読んで返し、残りを次へ持ち越す（`LineStore` の中で使う） |
| `classifyLine` | `apps/web/src/transcript/classify.ts` | 新設 | `(line: SourceLine) => LineEntry` | 1 行を写しの表のとおりに行の項目へ分ける。元の行の参照を `source`（`SourceRef`）に持たせる。元の行の文は Worker の `LineStore` だけが持つ |
| `foldEntries` | `apps/web/src/transcript/fold.ts` | 新設 | `(entries: readonly LineEntry[]) => readonly DisplayUnit[]` | 行の項目の並びを、まとめ方の表のとおりに表示単位の並びにする。同じ入力からは同じ並びを返す（毎回、持っている行の全体から作り直す） |
| `findSubagent` | `apps/web/src/transcript/subagent.ts` | 新設 | `(call: { id: string; resultAgentId: string \| null }, rows: readonly LocalSessionRow[]) => LocalSessionRow \| null` | 本体の `Agent` の呼び出しに当たるサブエージェントの会話の行を返す。`tool_use_id` が呼び出しの `id` と等しい行を先に、無ければ `agent_id` が結果の行の `toolUseResult.agentId` と等しい行を返す。どちらも無ければ `null` |
| `lastHumanUtterance` | 同上 | 新設 | `(units: readonly DisplayUnit[]) => string \| null` | 最後の人の発言の文（`human` の単位。コマンドと内部の行を除く）を返す（R2 の行の名前に使う） |
| `toDisplayUnits` | `apps/web/src/transcript/read-chunk.ts` | 外す | — | 前の版の詳細設計の関数。`classifyLine` と `foldEntries` に分けた |

- `classifyLine`
  - 事後条件: どの行の項目の文も、元の行の中の値をそのまま持つ（切り詰め・置き換えをしない）。`raw` の文は元の行と同じ。投げない
- `foldEntries`
  - 事後条件: 入力のどの行の項目も、どれかの単位に入る（捨てない。重なった `uuid` の 2 回目だけを除く）
- `LineStore.prepend`
  - 事前条件: 渡すページは、持っている最も古いチャンクの直前までの連続した範囲。最初のチャンクの開始オフセットが 0 なら、頭の切れ端は無い

型は `apps/web/src/transcript/types.ts` に置く。

```ts
type ChunkIn = { seq: number; fileId: string; generation: number; startOffset: number; length: number /* 本文のバイト数。欠落範囲ならその範囲の長さ */; body: Uint8Array | null /* null は欠落範囲 */; gapReason: "missing" | "paused" | null };
type SourceLine = { seq: number; fileId: string; generation: number; text: string } | { seq: number; fileId: string; gap: true; reason: "missing" | "paused" };
type DisplayUnit =
  | { kind: "human"; key: string; at: string | null; text: string; images: readonly ImageRef[]; source: SourceRef }
  | { kind: "command"; key: string; at: string | null; name: string; args: string; output: string | null; source: SourceRef }
  | { kind: "assistant"; key: string; at: string | null; model: string | null; blocks: readonly AssistantBlock[]; source: SourceRef }
  | { kind: "tool_result"; key: string; at: string | null; result: ToolResult; source: SourceRef }
  | { kind: "compact"; key: string; at: string | null; summary: string | null; source: SourceRef }
  | { kind: "system"; key: string; at: string | null; level: "error" | "warning"; text: string; source: SourceRef }
  | { kind: "internal"; key: string; count: number; types: readonly string[]; source: SourceRef }
  | { kind: "sidechain"; key: string; agentId: string; units: readonly DisplayUnit[]; source: SourceRef }
  | { kind: "raw"; key: string; reason: "bad_json" | "unknown_shape"; type: string | null; text: string }
  | { kind: "file_switch"; key: string; rewritten: boolean }
  | { kind: "gap"; key: string; reason: "missing" | "paused" };
type AssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string /* 空なら中身は記録されていない */ }
  | { type: "tool_use"; id: string; name: string; input: unknown; result: ToolResult | null; resultAgentId: string | null /* 結果の行の toolUseResult.agentId */ }
  | { type: "raw_block"; json: string };
type ToolResult = { isError: boolean; parts: readonly ({ type: "text"; text: string } | { type: "image"; ref: ImageRef } | { type: "raw_block"; json: string })[] };
type ImageRef = { line: number; path: readonly number[]; mediaType: string; bytes: number };
type SourceRef = { lines: readonly number[] /* Worker の LineStore が持つ行の番号 */ };
```

連番は並び順と読み出しのカーソルにだけ使い、バイト列が続いているかの判定には使わない。サーバーは連番を受けた時刻のミリ秒の値を下限に振るので（[design-detail-server.md の「手元の会話のモジュール」](design-detail-server.md#手元の会話のモジュール)の連番の決め方）、正常に届くチャンクでも番号は飛ぶ。続いているかは、同じ会話ログの ID と世代のチャンクの開始オフセットと長さで判定し、欠落範囲のマーカーも同じオフセットと長さで範囲を埋める。

単位の `key` は、最初の行の連番と行の中の位置から作る（同じ行から同じ値。React の `key` に使う）。画像は単位に中身を持たず、`ImageRef`（行の位置とブロックの位置）だけを持つ。元の行の文も同じく単位に持たず、`SourceRef`（行の位置）だけを持つ。どちらの中身も開いたときに Worker から受ける（下の「状態と性能」）。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `classifyLine` | JSON として読めない | 会話ログの破損・形式の変化 | `JSON.parse` | 既定値で続ける（`raw`） | 「読めない行」と元の文 | 無し |
| `classifyLine` | 知らない形 | Claude Code の形の変化 | 写しの表の照合 | 既定値で続ける（`raw`） | 「知らない形の行（type: <値>）」と元の文 | `classify.ts` の表を直す |
| `classifyLine` | 知っている `type` の中に知らないブロック | 新しいブロックの種類 | ブロックの種類の照合 | 既定値で続ける（`raw_block`） | 単位の中に、そのブロックの JSON を等幅で出す | 同上 |
| `appendChunk` | 改行がまだ来ない | 長い行の途中のチャンク | 残りのバイト列 | 既定値で続ける（持ち越す） | 次のチャンクが来るまで、その行は出ない | 無し |
| `LineStore.append` | バイト列が続かない（同じ会話ログの ID と世代で、新しいチャンクの開始オフセットが、持っている最後のチャンクの「開始オフセット + 長さ」と違う） | 読み出しの取りこぼし | 会話ログの ID と世代ごとの、持っている終わりのオフセットとの比較 | 止める（その会話ログの ID の残りのバイト列を捨て、画面に読み直しを頼む） | 自動の読み直し（利用者には出さない） | 自動 |
| `LineStore.prepend` | 頭の切れ端がつながらない | 古い方のページが連続していない | 同じ会話ログの ID と世代で、ページの最後のチャンクの「開始オフセット + 長さ」と、持っている最初のチャンクの開始オフセットの比較 | 止める（切れ端を `raw`（`bad_json`）として出す） | 「読めない行」 | 無し |
| `foldEntries` | 結果の `tool_use_id` に当たる呼び出しが無い | 呼び出しが読んでいない古い範囲にある | 呼び出しの表 | 既定値で続ける（単独の「ツールの結果」） | 「ツールの結果（呼び出しはこれより前にあります）」 | 古い分を読むと、まとめ直す |

### 分岐の条件と結果

| 条件 | 結果 |
| --- | --- |
| `user` の文字列が `<command-name>` で始まる | `command`。名前は `<command-name>` の中、引数は `<command-args>` の中。印は文字列として切り出すだけで、HTML として読まない |
| `user` の文字列が `<local-command-stdout>` で始まる | 直前の `command` の出力にする。直前が `command` でなければ単独の `command`（名前は空） |
| `thinking` の本文が空 | `{ type: "thinking", text: "" }`。描くときに「中身は記録されていません」にする |
| `tool_use` の名前が `Agent` か `Task` | 描くときにサブエージェントのカードにする（行の項目は普通の `tool_use`）。結果の行の `toolUseResult.agentId` が文字列なら、`foldEntries` が呼び出しの `resultAgentId` に写す（`findSubagent` が使う） |
| `tool_use` の名前が `AskUserQuestion` で結果が無い | 描くときに問いのカードの置き場所にする（#400 が中身を作る。下の「問いのカードと入力欄」） |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `INTERNAL_TYPES` | 定数 | `transcript/classify.ts` | `attachment`・`summary`・`last-prompt`・`queue-operation`・`file-history-snapshot`・`file-history-delta`・`ai-title`・`custom-title`・`agent-name`・`mode`・`permission-mode`・`cost-state`・`tools-used`・`pr-link`・`session-owner`・`continued-in`・`derived-from`・`relocated`・`worktree-state` と、`api-request` で始まる種類。確認した版（2.1 系）の見本の行で足し引きする |
| `COMMAND_TAGS` | 定数 | 同上 | `<command-name>`・`<command-message>`・`<command-args>`・`<local-command-stdout>`・`<local-command-stderr>` |
| `AGENT_TOOL_NAMES` | 定数 | `transcript/fold.ts` | `Agent`・`Task` |
| 持つ行の上限 | 定数 | `transcript/line-store.ts` | 元の行のバイト数の合計 24 MB（下の「状態と性能」） |

### ログと記録の出力

パーサーは会話の中身をログに出さない。`raw` を作ったときも、件数と理由（`bad_json`・`unknown_shape`）と `type` の値だけを、画面のログ（`@nd-factory/core/log` の `warn`）に 1 つの会話につき 1 回出す。元の行の文・ファイルのパス・ツールの入力は出さない。

### 既存の部品の再利用

| 新設する関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `appendChunk` | `TextDecoder`（`stream: true`） | 標準 | 使う。会話ログの ID ごとに 1 つの `TextDecoder` を持ち、`stream: true` で文字の途中の切れ目をつなぐ |
| `classifyLine`・`foldEntries` | `packages/core` に会話ログを読む部品 | `ls packages/core/src` | 無い。決定 4 のとおり `apps/web/src/transcript/` に置く |
| `foldEntries` の要約 | `apps/web/src/offline/conversation.ts`（R15 の会話の重ね合わせ） | ファイルを読んだ | 使わない。R15 の項目はサービスの行で、会話ログの形と別 |

### 単体テストの観点

`apps/web/test/transcript/*.test.ts` に置く（vitest。DOM を使わない）。固定データは `apps/web/test/fixtures/transcript/claude-code-2.1.jsonl` に置き、実際の会話ログの行のキーと `type` とブロックの形を写し、値をすべて作り物に置き換えた見本にする（会話の文・パス・ID・アカウントは作り物。アカウント `123456789012`・リージョン `us-west-2`・接頭辞 `acme`・メール `ops@example.com` の決まりに従う）。見本の各行に、何の形かを示す作り物の文（「見本: 応答の 2 行目」など）を入れる。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `appendChunk` | 3 行のチャンクから 3 行が出る | 1 行が 3 つのチャンクに分かれ、UTF-8 の文字の途中で切れても、つないだ 1 行が元の行と同じ。会話ログの ID が違うチャンクは別々につなぐ | — |
| `LineStore` | `append` で新しい行、`prepend` で古い行が前に足される | 開始オフセットが 0 でないページの最初の切れ端は、`prepend` で古いページが来るまで出ない。`trim("newer")` で上限を 1 バイト超えると古い行から落ち、境目の連番を返す。`trim("older")` では新しい行から落ち、今 `prepend` したページの行は残る。欠落範囲のマーカーが `gap` の行になる。連番が約 2,000 ずつ飛んでも、同じ会話ログの ID と世代でオフセットと長さが続いていれば、チャンクをまたぐ行を 1 行に読む | 同じ会話ログの ID と世代で、開始オフセットが持っている終わりと違うと読み直しを頼む |
| `classifyLine` | 写しの表の各行の見本が、表のとおりの行の項目になり、文が元の値と同じ | 秘密の形の文字列を含む行がそのまま出る。`thinking` の本文が空の見本。`content` が文字列と並びの両方の見本 | 知らない `type` と壊れた JSON が `raw` で元の行のまま出る。知らないブロックが `raw_block` になる |
| `foldEntries` | 同じ `message.id` の 3 行（`thinking`・`text`・`tool_use`）が 1 単位になる。結果が呼び出しのカードへ付く。`compact_boundary` と要約が 1 単位になる。会話ログの ID が変わると区切りが入る | 呼び出しと結果の間に別の応答の行が挟まる。同じ `uuid` の行が 2 回来ると 1 回だけ出る。呼び出しの無い結果が単独の単位になり、古い行を前に足して作り直すとカードへ付く。内部の行が続くと 1 単位、間に発言があると 2 単位 | `isSidechain` の行が本体に混ざると `agentId` ごとに畳まれる |
| `lastHumanUtterance` | 最後の人の発言を返す | コマンドと `isMeta` の行は数えない。人の発言が無ければ `null` | — |
| `findSubagent`（`apps/web/test/transcript/subagent.test.ts`） | `tool_use_id` の合う行を返す | `tool_use_id` の無い行は、結果の `toolUseResult.agentId` で結ぶ。両方の手掛かりが違う行を指せば `tool_use_id` を先にする | どちらも合わなければ `null`。ほかのラッパーのサブエージェントの会話の行を返さない |

## 描き方と守り

満たす決定: 決定 4、決定 16・18、受け入れ条件 7

分け方の理由: 会話の中身は、プロンプトの注入でも書ける、信頼しない入力として扱う。HTML の文字列を作らず、すべて React の要素として描く（`dangerouslySetInnerHTML`・`innerHTML` を使わない）。Markdown は、今の `DocumentBody`（`apps/web/src/ui/document-body.tsx`）の「構文木の許した節だけを React の要素にする」形をそのまま使い、サニタイズのライブラリを足さない（決定 16）。単位の種類ごとの描き方は `UnitView` 1 つにまとめ、ツールの出力の畳み方と差分の色は純粋な関数に分けて単体テストで縛る。

### 種類ごとの描き方

| 単位・ブロック | 描き方 | 畳み方 |
| --- | --- | --- |
| 人の発言（`human`） | 右寄せ。文を `white-space: pre-wrap` の文字として出す（Markdown を描かない。R15 の人の項目と同じ） | 40 行を超えたら 40 行と「残り N 行を表示」 |
| 人の発言の画像 | 下の「画像」 | 下の「画像」 |
| AI の応答の文（`text`） | 左寄せ。`DocumentBody` で Markdown を描く（リンクの決まりは下の表の `app-or-https-confirm`） | 畳まない |
| 思考（`thinking`） | 「思考」の見出しで畳む。開くと文を `pre-wrap` の文字として出す（Markdown を描かない）。本文が空なら「思考（中身は記録されていません）」の 1 行だけで、開く操作を出さない | 既定で畳む |
| ツールの呼び出し（`tool_use`） | 1 行の要約（ツールの名前と、`Bash` はコマンドの 1 行目・`Read`・`Edit`・`Write` はファイルのパス・`Grep`・`Glob` はパターン・`WebFetch` は URL の文字（リンクにしない）・ほかは名前だけ）と、結果の状態（成功・エラー・待っている）。開くと入力を整形した JSON のコードの枠で出す。`Edit` は `old_string` と `new_string` を「変更前」「変更後」の 2 つのコードの枠で出す | 既定で畳む。エラーの結果を持つ呼び出しは、要約に警告の色のバッジを出す（畳んだまま） |
| ツールの結果の文 | 等幅のコードの枠。差分の形（下の分岐）なら行ごとに色を付ける | 20 行か 2,000 字を超えたら、頭の 20 行（2,000 字まで）と「残り N 行を表示」。開いた後は全部を出す |
| サブエージェントのカード | 「サブエージェント: <description>」。結果（最後の報告）は `DocumentBody` で Markdown を描く。中に、サブエージェントの会話を畳んだ 1 行（読んだ後は「発言 N 件・ツール N 回」を添える）を置き、開くと本体と同じ `UnitView` で描く | 既定で畳む。サブエージェントの会話は開くまで読まない |
| `command` | 「コマンド /<名前> <引数>」の 1 行。出力は等幅のコードの枠 | 出力は既定で畳む |
| `compact` | 区切りの線と「ここまでの会話を要約しました」。要約は `DocumentBody` | 要約は既定で畳む |
| `system` | 中央の 1 行。`error` は警告の色、`warning` は注意の色 | 畳まない |
| `internal` | 「内部の行 N 件」。開くと各行の元の文を等幅で出す | 既定で畳む |
| `raw`・`raw_block` | 見出し（「読めない行」か「知らない形の行（type: <値>）」）と、元の文を等幅で出す | 20 行を超えたら畳む |
| `file_switch`・`gap` | 中央の 1 行の区切り（`gap` の文は理由ごと。上の「単位へのまとめ方」） | 畳まない |
| どの単位にも | 単位のメニューに「元の行を出す」（押したときに `SourceLoader` で `source` の行の文を Worker から受け、等幅で出す。行が上限で落ちていれば「この行は持っていません。古い分を読むと出せます」） | 既定で閉じる |

- コードの枠に色付け（シンタックスハイライト）はしない。ライブラリを足さずに等幅で出す
- 時刻は単位の頭に `TimeText`（24 時間以内は相対の時刻）で出す。時刻の無い単位は出さない
- 等幅の枠は、今の `DocumentBody` のコードと同じく、横にはみ出す分を枠の中でスクロールさせる（`nd-scroll` と `tabIndex={0}`）。画面の幅を広げない

### 画像

| 形 | 描き方 |
| --- | --- |
| `source.type` が `base64` で、`media_type` が `image/png`・`image/jpeg`・`image/gif`・`image/webp` | 「画像（<種類>・<大きさ>）」の行と「画像を表示」のボタン。押すと Worker から `Blob` を受け、`URL.createObjectURL` の URL で `<img>` を出す（高さ 320 px まで、押すと原寸）。単位が画面から外れたら（アンマウント）URL を `revokeObjectURL` で外す |
| `media_type` が `image/svg+xml` か、上の 4 つの外 | 描かない。「画像（<種類>。この画面では描きません）」の行だけ |
| `source.type` が `url` など、外の資源を指す | 読み込まない。「外の画像（読み込みません）: <URL の文字>」の行だけ（リンクにしない） |

画像を既定で描かないのは、256 KB を超える行の大半が画像で、描くとメモリと描画の時間の多くを画像が占めるためである。`<img>` の中の SVG と画像はスクリプトを動かさないが、SVG は外の資源を読める形を持つので、外す。

### リンクの扱い

`DocumentBody` の `LinkPolicy` に `app-or-https-confirm` を足し、R17 の Markdown はこの決まりで描く。

| 解析した後の URL | 描き方 |
| --- | --- |
| アプリと同じオリジンで、パスが画面マップに合う | 画面の中のリンク（今の `app` と同じ） |
| `https:` で、ホストが `localhost`・`127.0.0.1`・`[::1]`・`*.localhost` でない | 押せる形にし、押すと確認のダイアログ（「外のサイトを開きます」と URL の全体を文字で出す。「開く」「やめる」）を出す。「開く」で `window.open(href, "_blank", "noopener,noreferrer")` |
| ほか（`http:`・`javascript:`・`data:`・`file:`・`vbscript:`・相対の URL で画面マップに合わない・手元のマシンのホスト・解析できない） | リンクにせず、文字だけを出す |

確認を挟むのは、手元の会話にはツールの結果として外から来た文が混ざり、見た目の文と行き先の違うリンクを置けるためである。R15（`app-or-github`）と違い、手元の会話は行き先を GitHub に絞れない（文書・課題の管理・社内の URL が出る）ので、広く許して確認で守る。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `UnitView` | `apps/web/src/screens/local/unit-view.tsx` | 新設 | `(props: { unit: DisplayUnit; images: ImageLoader }) => JSX.Element` | 単位の種類ごとの描き方の表のとおりに描く |
| `ToolCallCard` | `apps/web/src/screens/local/tool-view.tsx` | 新設 | `(props: { block: Extract<AssistantBlock, { type: "tool_use" }>; images: ImageLoader; subagents: SubagentSource }) => JSX.Element` | ツールの呼び出しの要約・入力・結果を畳んで出す。サブエージェントと問いの置き場所を分ける |
| `SubagentCard` | 同上 | 新設 | `(props: { block: Extract<AssistantBlock, { type: "tool_use" }>; images: ImageLoader; subagents: SubagentSource }) => JSX.Element` | サブエージェントのカード。`subagents.find`（`findSubagent`）で行を引き、開いたときだけ `subagents.open(row)` で読み出しを始め、受けた単位を `UnitView` で描く。閉じたら読み出しを止める |
| `toolSummary` | 同上 | 新設 | `(name: string, input: unknown) => string` | ツールの名前と入力から 1 行の要約を作る。入力の形が違えば名前だけ |
| `ToolOutput` | 同上 | 新設 | `(props: { result: ToolResult; images: ImageLoader }) => JSX.Element` | 結果の文を畳み、差分の色を付け、画像を「画像を表示」の形で出す |
| `foldText` | `apps/web/src/screens/local/text-fold.ts` | 新設 | `(text: string, limit: { lines: number; chars: number }) => { head: string; restLines: number }` | 頭の部分と、残りの行の数を返す。上限に収まれば `restLines` は 0 |
| `diffLineKind` | 同上 | 新設 | `(line: string) => "add" \| "del" \| "hunk" \| "plain"` | 差分の 1 行の種類を返す |
| `looksLikeDiff` | 同上 | 新設 | `(text: string) => boolean` | 頭の 5 行に `diff --git`・`--- `・`+++ `・`@@ ` の行があれば真 |
| `ImageView` | `apps/web/src/screens/local/image-view.tsx` | 新設 | `(props: { image: ImageRef; images: ImageLoader }) => JSX.Element` | 画像の表のとおりに出し、押したときだけ読み、外れたら URL を外す |
| `isDrawableImage` | 同上 | 新設 | `(mediaType: string) => boolean` | 描く 4 つの種類なら真 |
| `resolveLink` | `apps/web/src/ui/document-body.tsx` | 変更 | 変えない（`policy` に `app-or-https-confirm` を足す） | 責務を足す: `app-or-https-confirm` で、手元のマシンのホストを外した `https:` を `{ kind: "confirm", href }` で返す |
| `DocumentBody` | 同上 | 変更 | 変えない（`links` に `app-or-https-confirm` を受ける） | 責務を足す: `confirm` のリンクを、押すと `ExternalLinkDialog` を開く要素にする |
| `ExternalLinkDialog` | `apps/web/src/ui/external-link-dialog.tsx` | 新設 | `(props: { href: string; onClose: () => void }) => JSX.Element` | 今の `ConfirmDialog` で、URL の全体を文字で出し、「開く」で新しいタブを `noopener,noreferrer` で開く |

- `ImageLoader` は `{ load(ref: ImageRef): Promise<Blob> }`。下の `useTranscript` が Worker への問い合わせとして作る
- `SourceLoader` は `{ load(ref: SourceRef): Promise<readonly string[] | null> }`（行が落ちていれば `null`）。`ImageLoader` と同じく `useTranscript` が Worker への問い合わせとして作る
- `SubagentSource` は `{ find(call): LocalSessionRow | null; open(row): SubagentStream }`。`LocalSession` が、`local_sessions.list` の行（本体を指定して読んだサブエージェントの会話の行）と `useTranscript` の流れ（`stream`）から作る

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `ImageView` | 画像を読めない・描けない | base64 が壊れている・Worker が落ちた・`<img>` の `error` | `load` の失敗と `onError` | 既定値で続ける | 「画像を描けませんでした」 | 「画像を表示」をもう 1 度押せる |
| `ToolCallCard` | 入力が JSON に戻せない | 循環を持たない値なので起きない想定。起きたら | `JSON.stringify` の例外 | 既定値で続ける | 入力の代わりに元の行を出す | 無し |
| `DocumentBody` | Markdown の解析が投げる | 想定しない入力 | `fromMarkdown` の例外 | 既定値で続ける（文を `pre-wrap` の文字で出す） | 文がそのまま出る | 無し |
| `ExternalLinkDialog` | 新しいタブを開けない | ブラウザのポップアップの止め | `window.open` が `null` | 既定値で続ける | URL を選んで写せる文字として出したまま閉じない | 利用者が写して開く |

### 分岐の条件と結果

| 条件 | 結果 |
| --- | --- |
| ツールの結果の文が `looksLikeDiff` で真 | 行ごとに `diffLineKind` の色（追加・削除・塊の見出し）を付ける。色は CSS のクラスだけで、文は変えない |
| 結果の `is_error` が真 | 結果の枠を警告の色にし、要約のバッジを「エラー」にする |
| `tool_use` の結果がまだ無い | 要約のバッジを「結果を待っています」 |
| `tool_use` の名前が `Agent`・`Task` | サブエージェントのカード |
| `tool_use` の名前が `AskUserQuestion` | 問いのカードの置き場所（#399 は問いの文と選択肢を読むだけの形で出す） |
| Markdown の節が `html` | 描かない（今の `DocumentBody` のまま） |
| Markdown の節が `image`・`imageReference` | 外の資源を読まず、代わりの文だけ（今の `DocumentBody` のまま） |

### 単体テストの観点

`apps/web/test/local-render.test.tsx` に置く（vitest と今の `test/support/render.tsx`）。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `UnitView` | 写しの表の見本の単位ごとに、種類ごとの描き方の表のとおりの要素が出る（人の発言は文字、応答は Markdown の要素、思考・ツール・内部の行は畳んだ形） | 本文が空の思考に開く操作が無い。秘密の形の文字列がそのまま文字で出る | — |
| XSS の見本（`UnitView` と `DocumentBody`） | 人の発言・応答の文・ツールの結果・思考・知らない形の行・コマンドの引数のそれぞれに、`<script>alert(1)</script>`・`<img src=x onerror=alert(1)>`・`<svg onload=alert(1)>`・`[押す](javascript:alert(1))`・`[押す](data:text/html,<script>alert(1)</script>)`・`<a href="javascript:alert(1)">押す</a>`・`<iframe src="https://example.com">` を入れた見本で、描いた DOM に `script`・`iframe`・`svg`・`img`（画像の表の外）の要素が無く、どの要素にも `on` で始まる属性が無く、`href` が `javascript:`・`data:` の要素が無い。文は文字として出る | `JAVASCRIPT:`・前後の空白・タブ・改行を混ぜた `java\tscript:` の見本も同じ | — |
| `resolveLink`（`app-or-https-confirm`） | `https://example.com/a` が `confirm`、画面マップのパスが `app` | `https://localhost:3000`・`https://127.0.0.1`・`https://acme.localhost` が `null`。`http://example.com` が `null` | 解析できない URL が `null` |
| `ExternalLinkDialog` | 「開く」で `window.open` が `noopener,noreferrer` 付きで呼ばれ、「やめる」で呼ばれない | URL の全体が文字で出る | `window.open` が `null` でダイアログを閉じない |
| `foldText` | 21 行で頭の 20 行と残り 1 | 20 行ちょうど・2,000 字ちょうどで畳まない。1 行が 2,001 字で畳む | — |
| `diffLineKind`・`looksLikeDiff` | `+`・`-`・`@@` の行の種類 | `+++`・`---` の見出しの行を追加・削除と数えない | 差分でない文で偽 |
| `ImageView`・`isDrawableImage` | 押すまで `<img>` が無い。押すと `blob:` の URL の `<img>` が出て、アンマウントで `revokeObjectURL` が呼ばれる | `image/svg+xml` で `<img>` を出さない | 読めないと「画像を描けませんでした」 |
| `toolSummary` | `Bash`・`Read`・`Edit`・`Grep`・`WebFetch` の要約 | 入力が無い・形が違うと名前だけ | — |

## 状態と性能

満たす決定: 決定 10・11、決定 17・19、受け入れ条件 3・4

分け方の理由: 会話ログは数十 MB になる（確認した最大は約 29 MB）。頭から全部を読むと、スマートフォンで最初の表示まで数十秒かかり、JSON の解析で画面が固まる。そこで、(1) 開いたときは末尾のページから読み、古い分は「古い分を読む」で前へ足す。(2) 行の解析と単位へのまとめを Web Worker で行い、画面の側は単位の並びを受けて描くだけにする。(3) 持つ量に上限を置き、超えたら読み込んだ向きと反対の端から落とす（新しい分を足したら古い方から、古い分を足したら新しい方から）。行の仮想化（画面に見える分だけ DOM を作る）はしない。畳んだ中身を開くまで描かないことと、CSS の `content-visibility: auto` で、画面の外の単位の描画を省く（決定 19）。

### 読み込みの向きと範囲

| 場面 | 読み方 |
| --- | --- |
| 開いた直後（端末のキャッシュがある） | 端末のキャッシュの末尾の分（下の上限）を先に Worker へ渡して描き、続けて `local_messages.list` をキャッシュの最後の連番から読む |
| 開いた直後（キャッシュが無い） | `local_messages.list` を「新しい方の端から 1 ページ」（`direction: "older"`・カーソル無し。50 チャンクか 4 MB の早い方）で読み、描く。続けて 2 秒ごとに、持っている最後の連番から新しい方へ読む |
| 「古い分を読む」 | 持っている最も古い連番より前を、`direction: "older"` で 1 ページ読み、`LineStore.prepend` で前に足す。押した位置のスクロールを保つ |
| 開いている間 | `useForegroundPolling` で 2 秒ごとに新しい方へ読む（見えている間だけ。決定 11）。新しい方の行を落としている間（`trimmedAfter` がある間）は、新しい方へ読まない |
| 新しい方の行を落とした（古い分を読んで上限を超えた） | 流れの下端に「新しい分を読む」と「最新へ戻る」を出す。「新しい分を読む」は、持っている最後の連番より後を `direction: "newer"` で 1 ページ読み、`append` で足す（上限を超えれば古い方から落とす）。持っている範囲が最新の端に届いたら 2 秒ごとの読み出しに戻る。「最新へ戻る」は、その流れを `reset` し、開いた直後と同じく最新の 1 ページから読み直す |
| サブエージェントの会話を開いた | 本体と同じく、`agent_id` を付けた `local_messages.list` を `direction: "older"`・カーソル無しで 1 ページ読み、開いている間は 2 秒ごとに新しい方へ読む。閉じたら読み出しを止める（決定 20） |

`direction`（`newer` 既定・`older`）と `agent_id` は `local_messages.list` の入力にある（形は [design-detail-shared.md の「スキーマの正本」](design-detail-shared.md#スキーマの正本)、読み方は [design-detail-server.md の「手元の会話のモジュール」](design-detail-server.md#手元の会話のモジュール)）。

### Web Worker

| 項目 | 取り決め |
| --- | --- |
| 置き場 | `apps/web/src/transcript/transcript.worker.ts`。Vite の `new Worker(new URL("./transcript.worker.ts", import.meta.url), { type: "module" })` で束ねる。Service Worker の事前の保存の一覧に、束ねた Worker のファイルを入れる（`scripts/build-sw.ts` が拾うことを、オフラインの e2e で確認する） |
| 数 | 開いている R17 ごとに 1 つ。R17 を離れたら `terminate` する。開いたサブエージェントの会話は、同じ Worker の中の別の流れ（`stream` に `agent_id`）として持ち、同時に開ける流れは `OPEN_SUBAGENTS_MAX`（3）までにする（4 つ目を開くと、最も前に開いた流れを閉じて畳む）。R2 の行の名前（最後の人の発言）は Worker を使わず、端末のキャッシュの末尾の数チャンクだけを画面の側で `LineStore`・`classifyLine` に通す（量が小さいため） |
| 送る要求 | `{ type: "append", stream, chunks }`・`{ type: "prepend", stream, chunks }`・`{ type: "image", stream, ref, id }`・`{ type: "source", stream, ref, id }`・`{ type: "close", stream }`・`{ type: "reset" }`（`stream` は本体なら `main`、サブエージェントの会話なら `agent_id`） |
| 返す値 | `{ type: "units", stream, units, oldestSeq, hasOlder, trimmedBefore, trimmedAfter }`（単位の並びの全体。`foldEntries` は毎回全体から作り直す）・`{ type: "image", id, blob }`・`{ type: "source", id, lines }`（`lines` は元の行の文の並び。行が落ちていれば `null`）・`{ type: "error", code }` |
| 単位の受け渡し | 構造化複製で送る。画像の中身と元の行の文は単位に入れない（`ImageRef`・`SourceRef` だけ）ので、送る量は画面に出す文の量に比例する。同じ単位は同じ `key` を持ち、React は `key` で差分だけを描き直す |
| 落ちたとき | `error` の事象で Worker を作り直し、端末のキャッシュと `local_messages.list` から読み直す。2 回続けて落ちたら、画面の側で同じ関数を動かす（下の `createInlineTranscript`） |
| Worker を作れない環境 | `typeof Worker === "undefined"`（単体テストの jsdom を含む）では、同じ関数を画面の側で動かす `createInlineTranscript` を使う |

### 持つ量の上限

| 置き場 | 上限 | 超えたとき |
| --- | --- | --- |
| Worker の行（`LineStore`） | 元の行のバイト数の合計 24 MB（本体とサブエージェントの会話の流れの合計。超えたら、開いているサブエージェントの会話の流れの古い行から先に落とす） | `append` で超えたら古い行から落として `trimmedBefore` を返し、画面の流れの頭に「古い分を読む」を出し直す。`prepend` で超えたら新しい行から落として `trimmedAfter` を返し、流れの下端に「新しい分を読む」と「最新へ戻る」を出す（上の「読み込みの向きと範囲」）。どちらも、今読み込んだページは落とさない。落とした分はサーバーから読み直せる |
| 画面の側の単位の並び | Worker が返した並び（上の上限から決まる） | — |
| 開いた画像 | 同時に 20 枚 | 最も前に開いた画像の URL を外し、「画像を表示」に戻す |
| 端末のキャッシュ（写しの種類 `local-messages`） | 1 つの手元の会話につき、新しい方の 200 チャンクかつ本文の合計 4 MB | 古い方から落とす。キャッシュの分より前は、つながっていれば「古い分を読む」で読め、つながっていなければ「これより前は、つながると読めます」を出す |

- 24 MB は、確認した 90 パーセンタイル（約 1.1 MB）の会話を全部持ち、最大（約 29 MB）の会話の大半を持てる値で、解析した後の値（元の 2〜3 倍）を含めてスマートフォンのタブのメモリに収まる大きさとして置く。e2e の大きな会話で、Worker の使うメモリを `performance.measureUserAgentSpecificMemory` が使えるブラウザ（Chromium）で測り、値を見直す
- 端末のキャッシュに本文の合計の上限を足すのは、今の写しの上限が項目の数（200）だけで、手元の会話の 200 チャンクは最大 50 MB になり、暗号化した 1 件の写しとして重すぎるためである。今の `limited`（`cache-store.ts`）に、項目ごとの大きさを数える任意の上限 `maxBytes` を足す

### スクロール

| 場面 | 動き |
| --- | --- |
| 開いた直後 | 末尾へ送る |
| 新しい単位が来た・末尾の単位が伸びた | 流れが末尾に付いている（下端から 48 px 以内）ときだけ末尾へ送る。付いていないときは送らず、流れの下端の上に「新しい発言 N 件」のボタンを出す。押すと末尾へ送ってボタンを消す |
| 古い分を前へ足した | 前に足す前に見えていた最初の単位の位置を保つ（`overflow-anchor` に頼らず、足す前と後の高さの差だけ `scrollTop` を戻す） |
| 畳んだ単位を開いた | 送らない |
| 利用者が上へ遡っている間 | 新しい単位が来ても位置を変えない |

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `useTranscript` | `apps/web/src/transcript/use-transcript.ts` | 新設 | `(sessionKey: string) => { units: readonly DisplayUnit[]; hasOlder: boolean; append(chunks: readonly ChunkIn[]): void; prepend(chunks: readonly ChunkIn[]): void; images: ImageLoader; sources: SourceLoader; openStream(agentId: string): SubagentStream; failed: boolean }` | 会話ごとに Worker を作って渡し、単位の並びを受けて状態にする。`openStream` はサブエージェントの会話の流れ（同じ形の `units`・`append`・`prepend`・`close`）を同じ Worker の中に開く。`sessionKey` が変わったら作り直し、アンマウントで `terminate` する |
| `createInlineTranscript` | 同上 | 新設 | `() => TranscriptEngine` | Worker と同じ要求と返す値を、画面の側の関数呼び出しで行う |
| `handleWorkerMessage` | `apps/web/src/transcript/transcript.worker.ts` | 新設 | `(engine: TranscriptEngine, message: WorkerRequest) => WorkerReply` | Worker の中の振り分け。`LineStore`・`classifyLine`・`foldEntries` を呼ぶ |
| `createTranscriptEngine` | `apps/web/src/transcript/engine.ts` | 新設 | `(limits: { maxBytes: number }) => TranscriptEngine` | `LineStore` と行の項目の並び（解析した結果を行ごとに持ち、作り直しで解析し直さない）を持ち、要求に答える |
| `ConversationFlow` | `apps/web/src/screens/conversation.tsx` | 新設 | `(props: { label: string; items: readonly { key: string; node: ReactNode }[]; onLoadOlder: (() => void) \| null; followKey: string \| null }) => JSX.Element` | 会話の流れの入れ物。末尾に付いているかを見て送り、「新しい発言 N 件」と「古い分を読む」を出す。前に足したときに位置を保つ。R15 の `Conversation` と R17 の両方が使う |
| `useFollowTail` | 同上 | 新設 | `(flow: RefObject<HTMLElement>, followKey: string \| null) => { atEnd: boolean; unseen: number; jumpToEnd(): void }` | 末尾に付いているかを `scroll` の事象で保ち、付いていない間に増えた単位を数える |
| `Conversation` | 同上 | 変更 | 変えない | 責務を移す: 流れの入れ物（スクロールと「古い分を読む」）を `ConversationFlow` に任せる |
| `limited` | `apps/web/src/offline/cache-store.ts` | 変更 | 変えない | 責務を足す: 種類の定義に `maxBytes` があれば、項目の `body` の長さの合計が上限に収まるまで古い方から落とす |

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `useTranscript` | Worker が落ちる | メモリの不足・想定しない例外 | `error` の事象 | 再試行（作り直して読み直す。2 回目からは画面の側で動かす） | 読み直しの間「読み込んでいます」 | 自動 |
| `useTranscript` | Worker を作れない | 古いブラウザ・テストの環境 | `typeof Worker` | 既定値で続ける（画面の側で動かす） | 無し | 無し |
| `ConversationFlow` | 古い分の読み出しが失敗 | 回線 | `onLoadOlder` の失敗 | 再試行（利用者が押し直す） | 「古い分を読めませんでした」とボタン | 押し直せる |
| `limited` | 1 チャンクが上限を超える | 256 KB のチャンクで起きない。起きたら | 大きさの比較 | 既定値で続ける（新しい 1 チャンクは残す） | 無し | 無し |

### 並行と排他

- 1 つの R17 の Worker への要求は、画面の側で 1 本の列にし、前の `units` を受けてから次の `append` を送る（`prepend` と `append` の入れ違いで連番の順を崩さない）。待っている間に来た `append` のチャンクは 1 つにまとめて送る
- 2 秒ごとの読み出しの応答が、前の読み出しより後に届いたら（連番が持っている最後以下）、そのチャンクを捨てる
- 同じ会話を 2 つのタブで開いたときは、それぞれが自分の Worker と読み出しを持つ。端末のキャッシュへの書き込みは、今の `commitGuarded` の照合に任せる

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `TRANSCRIPT_MAX_BYTES` | 定数 | `transcript/engine.ts` | 24 MB |
| `OPEN_SUBAGENTS_MAX` | 定数 | 同上 | 3（同時に開けるサブエージェントの会話の流れ） |
| `OPEN_IMAGES_MAX` | 定数 | `screens/local/image-view.tsx` | 20 |
| `FOLLOW_SLACK_PX` | 定数 | `screens/conversation.tsx` | 48 |
| 畳むしきい値 | 定数 | `screens/local/text-fold.ts` | ツールの結果 20 行か 2,000 字、人の発言 40 行、知らない形の行 20 行 |
| 写しの種類 `local-messages` | 定数 | `apps/web/src/offline/snapshot-kinds.ts` | `{ operations: ["local_messages.list"], limit: 200, maxBytes: 4 * 1024 * 1024 }` |
| 写しの種類 `local-sessions` | 定数 | 同上 | `{ operations: ["machines.list", "local_sessions.list"] }` |
| 読み出しの間隔 | 定数 | `screens/local/local-session.tsx` | 2,000 ミリ秒（remote.md の決定 205） |

### ログと記録の出力

Worker の失敗は、`code`（`worker_crashed`・`worker_unavailable`）と会話の単位の数だけを画面のログに出す。会話の文・ファイルのパスは出さない。

### 既存の部品の再利用

| 新設する関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `useTranscript` | Web Worker を使う今の部品 | `grep -rn "new Worker" apps/web/src` | 無い。Service Worker（`src/sw/`）は別のもの |
| `ConversationFlow`・`useFollowTail` | `Conversation` の末尾へ送る処理（`conversation.tsx` の `latestKey` の `useEffect`） | ファイルを読んだ | 入れ物ごと `ConversationFlow` に移し、末尾に付いているときだけ送る形に直す。R15 の今の動き（開くと最新へ送る）は保つ |
| 仮想化 | `@tanstack/react-virtual`・`react-virtuoso` | 下の決定 19 | 使わない |
| `limited` | `cache-store.ts` の件数の上限 | ファイルを読んだ | 大きさの上限を足して使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `createTranscriptEngine`・`handleWorkerMessage`（`apps/web/test/transcript/engine.test.ts`） | `append`・`prepend` の後に返す単位の並びが、同じ行を 1 度に渡したときと同じ。`stream` の違う要求が混ざらず、`close` でその流れの行が消える | `append` で上限を超えると古い行が落ち `trimmedBefore` が返る。30 MB の会話で末尾の 24 MB を持った後に `prepend` で古いページを足すと、足したページが残り、新しい行が落ちて `trimmedAfter` が返る。続けて `prepend` すると、さらに前のページが読める。`trimmedAfter` の後に `reset` して最新のページを読むと、`trimmedAfter` が消える。4 つ目のサブエージェントの会話の流れを開くと、最も前に開いた流れが閉じる。画像の要求に `Blob` が返り、種類が `media_type` と同じ。画像の base64 を含む行を足しても、`units` のどの単位にも base64 の文字列が入らない。`source` の要求に元の行の文がそのまま返り、上限で落ちた行には `null` が返る | 壊れた base64 の画像の要求に `error` |
| `useTranscript`（`apps/web/test/local-session.test.tsx`） | jsdom（Worker が無い）で画面の側で動き、単位が出る | `sessionKey` が変わると前の単位が消える | 偽の Worker が `error` を出すと作り直し、2 回目で画面の側へ移る |
| `ConversationFlow`・`useFollowTail` | 末尾に付いているときに足すと末尾へ送る | 下端から 48 px 離れているときに足すと送らず「新しい発言 1 件」が出て、押すと末尾へ送る。前に足すと見えていた単位の位置が変わらない | — |
| `limited` | `maxBytes` の無い種類は今のまま | 合計がちょうど上限で落とさない。1 バイト超えると最も古い 1 件を落とす | — |

e2e（大きな会話での表示の時間の上限など）は、設計書のテスト設計に置く。

## 画面

満たす決定: 決定 4・5・6・10・11・13・20、決定 22・25、受け入れ条件 1・3・4・5・9

分け方の理由: R17 の会話の流れは、R15 と共通の入れ物 `ConversationFlow` に、`UnitView` で描いた単位を入れて出す。2 秒ごとの読み出しは `useForegroundPolling` に分け、R2 のセクションと R17 から使う。R2 の「手元のマシン」のセクションは、マシン → 置き場（ホスト・各コンテナ）→ オーガナイザーとレーン の 3 段で、まとめ方を純粋な関数 `groupSessions` に分ける。1 つの置き場に複数のオーガナイザーがあっても並ぶ形にし、1 つと決め打ちしない。マシンの状態の文言（つながっていない・一時停止・量の上限・版の食い違い・収集コンテナ）は `machineNotices` 1 つで決め、R2・R14・R17 が同じ文言を出す。登録と登録解除は R14（`me.tsx`）の「手元のマシン」のセクションに置き、R11（`execution.tsx`）からは手元のマシンの一覧（ダミー）を外す（remote.md の決定 218）。R2 の行を選ぶと、どの幅でも R17 へ移る（R2 の右の段（サービスのオーガナイザーの会話）には出さない。決定 25）。PC とタブレットの R17 は、左に R2 と同じ一覧の段（開いた行を選んだ形）、右に手元の会話の 2 段にし、一覧の別の行を選ぶと右の会話が置き換わる（R15 と同じ。remote.md の「画面」とモックの `R17Tablet`・`R17Pc`）。スマートフォンの R17 は会話だけを出し、上の帯の「一覧」で R2 へ戻る。

### 画面の大きさごとの並び

区切りの幅は今の 640 px と 1024 px（screens.md の決定 26）。部品は CSS だけで形を変える。

| 部分 | スマートフォン（640 px 未満） | タブレット（640〜1024 px） | PC（1024 px 以上） |
| --- | --- | --- | --- |
| R2 の「手元のマシン」のセクション | 1 段。マシンごとの枠。枠の見出し（点・名前・最後に受けた時刻・マシンの状態の文言）の下に、置き場の小見出し（「ホスト」かコンテナの名前とコンテナの ID の頭 12 字）を置き、その下にセッションのカードを並べる。カードは 1 行目に名前、2 行目に「手元」と役割のバッジと最後に受けた時刻、3 行目にコンテキストの使用率（と 80% 以上の利用上限の注意）、4 行目に最後の人の発言（モックの `R02Phone`） | 左の一覧の段の中に、スマートフォンと同じ枠とカードを出す（モックの `R02Tablet`） | 同じ（モックの `R02Pc`） |
| R17 の全体 | 会話だけ。上の帯の「一覧」で R2 へ戻る | 左に R2 と同じ一覧の段（開いた行を選んだ形）、右に会話（モックの `R17Tablet`） | 同じ（モックの `R17Pc`） |
| R17 の見出し | 1 行目: 一覧へ戻る・名前・役割のバッジ・状態。2 行目: 置き場（マシンの名前 › 「ホスト」かコンテナの名前）・リポジトリとブランチ・最後に受けた時刻。3 行目: status。幅に収まらなければ 2 行に折り返す。末尾に「詳しく」 | 3 行とも出す。status は折り返す | 同じ。本文の幅の上限 1200 px の中で、status を 1 行に並べる |
| R17 の流れ | 左右 16 px。人の発言は幅の 85% まで | 左右 24 px | 左右 32 px。単位の幅の上限 72 文字相当（`72ch`）。コードの枠は流れの幅まで |
| 「新しい発言 N 件」 | 下の帯（ナビゲーション）の上に固定 | 流れの下端に固定 | 同じ |
| #400 の問いの帯・#401 の入力欄の置き場所 | 下の帯の上に固定（入力欄は #401 から） | 流れの下端に固定 | 同じ |

- どの幅でも横にはみ出さない（e2e の 360・768・1280 px）。長い URL・コード・パスは枠の中で折り返すかスクロールさせる
- 押せる要素は 44 px 以上（screens.md の決定 25）。畳む見出しのボタンも同じ

### 状態ごとの見せ方

| 状態 | R2 のセクション | R17 |
| --- | --- | --- |
| 読み込み中（キャッシュが無い） | 今の `Loading` | 今の `Loading`（流れの場所） |
| 読み込み中（キャッシュがある） | キャッシュの分を出し、帯は出さない | キャッシュの分を出し、見出しに「最後に読んだ時刻 <時刻>」 |
| 画面の端末がつながっていない | 今の `OfflineBanner`。キャッシュの分を出す | 同じ。流れの頭に「これより前は、つながると読めます」 |
| マシンがつながっていない（ハートビートが途絶えた） | マシンの見出しの点を灰色にし、文言「マシンとつながっていません（最後に受けた時刻 <時刻>）。手元の Claude Code が止まったとは限りません」 | 見出しの下に同じ文言 |
| マシンが一時停止中（`nd-runtime pause`。`machines.list` の `paused`） | 点を灰色にし、「一時停止中です。手元で `nd-runtime resume` を打つと送り始めます」。それまでに受けた会話の行は出し続ける | 見出しの下に同じ文言 |
| 送る量の上限に達した（`machines.list` の `quota_state` が `storage_full` か `requests_limited`） | 「送る量の上限に達しています。手元の会話ログは残っているので、上限が戻ると続きから届きます」（注意の色） | 見出しの下に同じ文言 |
| nd ランタイムの版が古い（426。`machines.list` の `runtime_outdated`） | 「nd ランタイムを更新してください（<`min_runtime_version`> 以上が要ります）。更新するまで会話は届きません」と、R14 の手順へのリンク（警告の色） | 見出しの下に同じ文言とリンク |
| 収集コンテナが動いていない・Docker を使えない | remote.md の文言の表の文 | 開いた会話がコンテナの中なら、見出しの下に同じ文 |
| 送らない設定のセッション（`--no-relay`）と、一時停止中に始まったセッション | 出さない（在ることも送られない）。セクションの末尾に「送らない設定（`--no-relay`）で起動したセッションと、一時停止中に始まったセッションはここに出ません」 | — |
| セッションの行が無い（マシンはある） | マシンの見出しの下に「まだ会話がありません。`ndf relay run` で起動したオーガナイザーとレーンの会話がここに出ます」 | — |
| 自分のマシンが無い | セクションを出さない（R14 の登録の案内はセクションの外） | — |
| 会話の行が空（チャンクがまだ無い・内部の行だけ） | — | 流れの場所に「まだ発言がありません」 |
| 404（登録解除・本人でない） | — | 今の `EmptyState` の `notFound` |
| 止まっているコンテナ・消えたコンテナ（後片付けの前。`local_sessions.list` の `place_state` が `stopped`・`removed`） | 置き場の小見出しに「止まっている」のバッジと「最後に受けた時刻 <時刻>。会話は <日付> まで読めます」。会話がサーバーに残る間（最後のチャンクから 30 日）出し、消えたら出さない | 見出しに同じバッジ |
| 欠落範囲のマーカー | — | 理由ごとの区切りの 1 行（`missing`: 「この間の会話は手元に残っていません」、`paused`: 「この間は送るのを止めていました」） |

### キーボードと読み上げ

| 対象 | 扱い |
| --- | --- |
| R2 の 3 段 | マシンを `h3`、置き場を `h4` の見出しにし、セッションの行を `ul` の `li` の中のリンクにする。点の色には文字（「オンライン」「つながっていません」「一時停止中」）を `aria-label` で添え、色だけで状態を伝えない |
| R17 の流れ | 今の R15 と同じく `ol` に `tabIndex={0}` を付け、キーボードでスクロールできるようにする。新しい単位が来ても流れ自身は読み上げない（`aria-live` を付けない）。代わりに「新しい発言 N 件」のボタンの文を `role="status"` の領域に出し、増えたことだけを読み上げる。フォーカスは動かさない |
| 畳む操作 | `<button aria-expanded aria-controls>`（今の `Collapsible` と同じ形）。見出しの文に種類と要約を入れる（例: 「ツール Bash: npm test、成功」） |
| 単位 | 各単位を `li` の中の `article` にし、`aria-label` に種類と時刻を入れる（「AI の応答 14:02」）。人の発言と応答を、位置だけでなく文で見分けられるようにする |
| 画像 | `alt` は「ツールの結果の画像（<種類>）」。画像の中の文は読めない |
| ショートカット | 1 文字のショートカットは持たない（screens.md の決定 27）。`End` と `Home` はブラウザの流れのスクロールのまま |
| 色 | 注意（80% 以上）・警告（95% 以上）・古い値は、色に加えて文字（「注意」「上限が近い」「<n> 分前の値」）でも出す |

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `LocalSession` | `apps/web/src/screens/local/local-session.tsx` | 新設 | `(props: { client: RouteClient<"R17">; io: ScreenIo; machineId: string; containerId: string; sessionId: string }) => JSX.Element` | R17。見出し（`LocalSessionHeader`）・マシンの状態の文言・流れ（`ConversationFlow` と `UnitView`）・問いの帯と入力欄の置き場所（`LocalSessionSlots`）を並べる。端末のキャッシュを先に出し、`useForegroundPolling` で 2 秒ごとに `local_sessions.list`（`container_id` と `session_id` を渡し、本体とサブエージェントの会話の行を受ける）と `local_messages.list` を読み、チャンクを `useTranscript` に渡す。サブエージェントの会話の行から `SubagentSource` を作り、`UnitView` へ渡す。役割が `conductor` なら入力欄の場所に「レーンの会話は読むだけです」を出す |
| `LocalSessionHeader` | 同上 | 新設 | `(props: { machine: MachineRow; session: LocalSessionRow; now: number }) => JSX.Element` | 名前・役割のバッジ・置き場（マシンの名前 › 「ホスト」かコンテナの名前）・`SessionStatusBar`・最後に受けた時刻を出す |
| `useForegroundPolling` | `apps/web/src/screens/shared/foreground-polling.ts` | 新設 | `(read: () => Promise<void>, intervalMs: number) => { lastReadAt: number \| null; online: boolean }` | `document.visibilityState` が `visible` の間だけ間隔ごとに読む。`visibilitychange` で `hidden` になったらタイマーを止め、`visible` に戻ったらすぐ 1 回読んでから間隔の読み出しを再開する。マウントのときに `visible` ならすぐ 1 回読む。ウィンドウのフォーカス（`focus`・`blur`）は見ない（設計書の決定 11）。前の読み出しが終わるまで次を始めない |
| `LocalMachinesSection` | `apps/web/src/screens/local/local-machines.tsx` | 新設 | `(props: { client: RouteClient<"R2">; io: ScreenIo }) => JSX.Element` | R2 の「手元のマシン」のセクション。`machines.list` と `local_sessions.list` を読み、`groupSessions` で 3 段にして `MachineGroup` で出す。自分のマシンが無ければ何も出さない。`organizers.tsx` の `OrganizersScreen` から、サービスのオーガナイザーの一覧の前に置く |
| `MachineGroup` | 同上 | 新設 | `(props: { group: MachineGroupData; now: number }) => JSX.Element` | マシンの見出し（点・名前・最後に受けた時刻・`machineNotices` の文言）と、置き場ごとの `PlacementGroup` を出す |
| `PlacementGroup` | 同上 | 新設 | `(props: { placement: PlacementData; now: number }) => JSX.Element` | 置き場の小見出し（「ホスト」かコンテナの名前、「止まっている」のバッジ、コンテナの区別が表示のためのものだという注記）と、セッションの行（役割のバッジ・名前・最後に受けた時刻・`SessionStatusHint`）を出す。行は R17 へのリンク |
| `groupSessions` | `apps/web/src/screens/local/group-sessions.ts` | 新設 | `(machines: readonly MachineRow[], sessions: readonly LocalSessionRow[], names: ReadonlyMap<string, string>) => readonly MachineGroupData[]` | マシン → 置き場 → セッションにまとめる。`agent_id` のある行（サブエージェントの会話）は入れない。マシンは名前の順。置き場は `host` を先に、ほかはコンテナの名前（無ければ ID）の順。置き場の中はオーガナイザーを先に、レーンを後に、それぞれ最後に受けた時刻の新しい順。行の名前はラッパーの名前、無ければ `names`（端末のキャッシュから出した最後の人の発言）、それも無ければ起動の時刻 |
| `placementLabel` | 同上 | 新設 | `(placement: { kind: "host" } \| { kind: "container"; id: string; name: string \| null }) => { text: string; title: string }` | 「ホスト」か、コンテナの名前（無ければ ID の頭 12 字）。`title` にコンテナの ID の全体 |
| `machineNotices` | `apps/web/src/screens/local/machine-notices.ts` | 新設 | `(machine: MachineRow, now: number) => readonly { key: MessageKey; tone: "note" \| "warn"; values?: Record<string, string> }[]` | 状態ごとの見せ方の表のマシンの行（つながっていない・一時停止・量の上限・版・収集コンテナ）を、出す順に返す。版の食い違いを先に、つながっていないを次に置く |
| `LocalMachinesSettings` | `apps/web/src/screens/me.tsx` | 新設 | `(props: { client: RouteClient<"R14">; io: ScreenIo }) => JSX.Element` | R14 の「手元のマシン」のセクション。自分のマシンの一覧（名前・点・最後のハートビート・キーの保存先・収集コンテナの状態・`machineNotices` の文言・集めている置き場の一覧（`local_sessions.list` を置き場でまとめ、最後に受けた時刻を添える））・登録のダイアログを開くボタン・登録解除の確認を出す。キーの保存先が `file` なら理由の候補を添える |
| `RegisterMachineDialog` | 同上 | 新設 | `(props: { client: RouteClient<"R14">; downloads: readonly Download[]; onClose: () => void }) => JSX.Element` | 登録の 3 ステップ（中身は設計書の「入出力のコントラクト」の画面の表の R14 の行）を順に出し、token を 1 度だけ出す。手順 (3) の後に、開発コンテナを使う人向けに、収集コンテナを起こすコマンドと、開発コンテナの定義に足す数行と、設置の手順（`packages/contracts/data/nd-relay-container-setup.sh` の中身。手で写さず読み込む）を出す |
| 手元のマシンの一覧の部品 | `apps/web/src/screens/execution.tsx` | 変更 | — | 外す（`machines.*` を R11 の操作から外す） |

- `RegisterMachineDialog`
  - 事後条件: ダイアログを閉じたら、token を画面の状態から消している。token を端末のキャッシュ（ブラウザの IndexedDB）と localStorage に書かない
- `groupSessions`
  - 事後条件: 入力のどのセッションの行も、ちょうど 1 つの置き場に入る。同じ置き場に同じ名前のラッパーが複数あっても、別の行で出る（ラッパーの ID で見分ける）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `LocalSession` | 読み出しが 404 | 登録解除・本人でない | 応答 | 止める（読み出しを止める） | 「見つかりません」 | 無し |
| `LocalSession` | つながらない | フロントエンドの端末の回線 | `useForegroundPolling` | 再試行（次の間隔） | 端末のキャッシュの分と最後に読んだ時刻 | 自動 |
| `LocalSession` | セッションの行が一覧に無い | セッションが 30 日で消えた・別のマシンの経路 | `local_sessions.list` の応答 | 止める | 「見つかりません」 | 無し |
| `LocalMachinesSection` | 読み出しが失敗 | 回線・5xx | 応答 | 再試行（次の間隔） | 今の `ReloadFailedNotice` とキャッシュの分 | 自動 |
| `RegisterMachineDialog` | 配布物の値が無い | スタックが配布物を置いていない | `machine_downloads.list` の応答 | 止める（手順 (1) を出さない） | 「nd ランタイムのファイルを用意できていません」 | 反映の後に開き直す |
| `machineNotices` | 知らない状態の値 | サーバーが新しい値を返した | 値の照合 | 既定値で続ける（その値の文言を出さない） | 無し | 画面を直す |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| R17 の行 | 定数 | `apps/web/src/routes/route-table.ts` | `["R17", "/m/:machineId/c/:containerId/sessions/:sessionId", "main", "localSession", true, "organizers"]` |
| ルートごとの操作 | 生成物 | `route-operations.generated.ts` | R14 に `machines.list`・`machines.create`・`machines.delete`・`machine_downloads.list`・`local_sessions.list`、R2 に `machines.list`・`local_sessions.list`、R17 に `machines.list`・`local_sessions.list`・`local_messages.list`。R11 から `machines.*` を外す |
| 置き場の ID の短い形 | 定数 | `screens/local/group-sessions.ts` | コンテナの ID の頭 12 字 |

### 既存の部品の再利用

| 新設する関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `useForegroundPolling` | `useVisibleReload`（`apps/web/src/screens/shared/visible-reload.ts`） | ファイルを読んだ | 使わない。`useVisibleReload` はそろえ方の間隔のタイマーの中で `visibilityState` を見るだけで、`visible` に戻ったときにすぐ読まず、隠れている間もタイマーが動く。`useForegroundPolling` は `visibilitychange` を受けて止め・再開する |
| `LocalSession`・`LocalMachinesSection` | 端末のキャッシュ（`apps/web/src/offline/cache-store.ts`）と `read-state.tsx`・`Loading`・`EmptyState`・`OfflineBanner`・`ReloadFailedNotice`・`StatusBadge`・`TimeText` | `ls apps/web/src/offline`・`ls apps/web/src/ui`・`ls apps/web/src/screens/shared` | 使う（写しの種類を足すだけ） |
| `MachineGroup`・`PlacementGroup` | `DataList`（`apps/web/src/ui/data-list.tsx`） | `ls apps/web/src/ui` | 使う。タブレットと PC の列の表に使う |
| `LocalMachinesSettings`・`RegisterMachineDialog` | `execution.tsx` の今の手元のマシンの一覧の状態の表示（`MACHINE_STATES`）・`settings-parts.tsx`・`form.ts`・`ConfirmDialog` | `execution.tsx` を読んだ | 状態の表示は `execution.tsx` から `screens/local/` へ移し、R2・R14・R17 で使う。ほかは使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `ConversationFlow`（R15 の今のテスト） | R15 の今の会話の画面のテストがそのまま通る | — | — |
| `useForegroundPolling`（`apps/web/test/foreground-polling.test.tsx`） | `visible` の間は 2 秒ごとに読む。マウントのときに `visible` ならすぐ 1 回読む | `visibilitychange` で `hidden` にすると、その後の間隔で読まない（フェイクのタイマーで 10 秒進めても 0 回）。`visible` に戻すと、間隔を待たずにすぐ 1 回読み、その後 2 秒ごとに戻る。マウントのときに `hidden` なら読まない。`blur` だけでは止まらない。前の読み出しが終わるまで次を始めない | 読み出しの失敗で止まらない。アンマウントでタイマーとリスナーを外す |
| `groupSessions`（`apps/web/test/local-machines.test.ts`） | ホストと 2 つのコンテナのセッションが 3 つの置き場に分かれ、ホストが先 | 1 つの置き場に 2 つのオーガナイザーと 1 つのレーンで、オーガナイザー 2 つが先。別の置き場の同じ名前のラッパーが別の行。名前の無いラッパーが最後の人の発言、それも無ければ起動の時刻 | 置き場の無い行（古い形）がホストに入る |
| `placementLabel` | 「ホスト」・コンテナの名前 | 名前が無ければ ID の頭 12 字 | — |
| `machineNotices` | 状態ごとの見せ方の表の各行の文言 | 一時停止と量の上限が同時なら両方を表の順で | 知らない値で何も足さない |
| `LocalMachinesSection`（`apps/web/test/local-machines.test.tsx`） | 自分のマシンの下に「ホスト」と 2 つのコンテナの見出しが出て、見出しの下にオーガナイザーとレーンの行が出る。行から R17（経路にコンテナの ID）を開く | 自分のマシンが無ければセクションを出さない。会話の行が無いマシンに「まだ会話がありません」。止まっているコンテナに「止まっている」のバッジと最後に受けた時刻 | 収集コンテナが `docker_unavailable` で文言が出る |
| `LocalSession`（`apps/web/test/local-session.test.tsx`） | 見出しに置き場と status が出る。足したチャンクが末尾に出る。`Agent` の呼び出しのカードを開くと、`agent_id` を付けた `local_messages.list` が呼ばれ、サブエージェントの会話の単位がカードの中に出る。閉じると読み出しが止まる | `conductor` で「レーンの会話は読むだけです」。欠落範囲のマーカーで「この間の会話は手元に残っていません」、`gap_reason` が `paused` なら「この間は送るのを止めていました」。結ぶ行の無い呼び出しに「サブエージェントの会話はまだ届いていません」。会話ログの ID が変わると区切りの 1 行 | 404 で「見つかりません」。一時停止・量の上限・版の文言 |
| `LocalMachinesSettings`・`RegisterMachineDialog`（`apps/web/test/me-screen.test.tsx`） | 3 つの手順が順に出る。開発コンテナ向けの手順に、収集コンテナのコマンドと設置の手順の中身が出る。閉じると token が消える。一覧にキーの保存先と、集めている置き場と最後に受けた時刻が出る | キーの保存先が `file` で理由の候補が出る。収集コンテナの状態が `not_running` で文言が出る。版が古いマシンに「nd ランタイムを更新してください」 | 配布物の値が無いと手順 (1) を出さない |
| ルートの表（`apps/web/test/route-table.test.ts`） | 17 本を前提にし、生成物と一致する | — | 本数が食い違うと落ちる |

## 会話以外の情報の見せ方

満たす決定: 決定 22

分け方の理由: status（モデル・effort・コンテキストの使用率・料金・利用上限・Claude Code の版・リポジトリとブランチ・アカウントの表示名・更新した時刻）は、会話ログの外から来る小さな値で、会話のパーサーを通さない。形は [design-detail-shared.md](design-detail-shared.md) の `LocalSessionStatus` で、`local_sessions.list` の行が最新の 1 つを持つ。画面は欠けた項目を出さず、並べ方・しきい値・古さの判定を純粋な関数 `statusCells` に置き、R17 の見出しと R2 の行が同じ関数を使う。

### 出す所と並び

| 出す所 | 並び（statusline と同じ順） |
| --- | --- |
| R17 の見出しの status の行（3 行目） | モデルの表示名・effort・コンテキストの使用率（%）・料金（そのセッションの米ドル）・5 時間の利用上限の使用率・7 日の利用上限の使用率・更新した時刻（remote.md の「画面」の会話の見出しの並び。モックの `R17Pc`）。リポジトリとブランチは 2 行目（置き場の後ろ）に出す。Claude Code の版とアカウントの表示名は「詳しく」を開いたときに出す |
| R2 のセッションの行 | 「コンテキスト <n>%」（status があれば常に出し、80% 以上で注意の色）と、5 時間か 7 日の使用率が 80% 以上のときだけ、高い方の「利用上限 5 時間 <n>%」か「利用上限 7 日 <n>%」 |

### しきい値と古さ

| 値 | 普通 | 注意 | 警告 |
| --- | --- | --- | --- |
| コンテキストの使用率 | 80% 未満 | 80% 以上 | 95% 以上 |
| 利用上限（7 日・5 時間） | 80% 未満 | 80% 以上 | 95% 以上 |

- 使用率は `context.used_percentage` をそのまま使う（画面で窓の大きさから計算し直さない）。数は整数に切り捨てて出す
- 古さ: `updated_at` から 5 分を過ぎたら、status の行の全体を薄い色にし、「<n> 分前の値」を添える。R2 の行の注意は、古い値では色を付けず「（古い値）」を添える。`updated_at` が無い status は古い値として扱う
- 料金は今の `MoneyText` で米ドルの小数 2 桁にする
- 時刻の比較に使う「今」は、画面の今の時計（`ScreenIo` の `now`）を使い、端末の時計のずれは見ない（ずれが大きいと古さの判定がずれることを未確認の点に残す）

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `statusCells` | `apps/web/src/screens/local/session-status.ts` | 新設 | `(status: LocalSessionStatus \| null, now: number) => { cells: readonly StatusCell[]; stale: boolean }` | 並びの表のとおりに、ある項目だけを並べ、しきい値の調子を付ける。`StatusCell` は `{ id: "model" \| "effort" \| "context" \| "cost" \| "limit_5h" \| "limit_7d" \| "updated" \| "workspace" \| "version" \| "account"; text: string; tone: "plain" \| "note" \| "warn" }`。`workspace` は 2 行目に、`version` と `account` は「詳しく」に出す |
| `statusHints` | 同上 | 新設 | `(status: LocalSessionStatus \| null, now: number) => readonly StatusCell[]` | R2 の行に出す値（コンテキストの使用率と、80% 以上のときだけ高い方の利用上限）を返す |
| `SessionStatusBar` | `apps/web/src/screens/local/session-status-view.tsx` | 新設 | `(props: { status: LocalSessionStatus \| null; now: number }) => JSX.Element \| null` | R17 の見出しの status の行。項目が 1 つも無ければ描かない |
| `SessionStatusHint` | 同上 | 新設 | `(props: { status: LocalSessionStatus \| null; now: number }) => JSX.Element \| null` | R2 の行の注意。無ければ描かない |

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `statusCells` | 項目の型が違う・範囲の外（負の数・100 を超える使用率） | 書き手の不具合 | 契約の定義の検査（`packages/contracts` の `LocalSessionStatus` で読んだ後）と範囲の比較 | 既定値で続ける（その項目を出さない） | 無し | 無し |
| `statusCells` | status が無い | statusline が書いていない・古い NDF | `null` | 既定値で続ける | 見出しに status の行を出さない | 無し |

### 単体テストの観点

`apps/web/test/session-status.test.ts` に置く。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `statusCells` | 全部の項目がある見本で、並びの表の順に出る | 79.9% が普通、80% が注意、95% が警告。`updated_at` からちょうど 5 分で古くなく、5 分と 1 ミリ秒で古い。欠けた項目は出ない | 101% と負の数の使用率を出さない。status が `null` で空 |
| `statusHints` | コンテキストの使用率が常に出て、利用上限は 80% 以上のときだけ高い方が出る | 利用上限がどちらも 80% 未満ならコンテキストだけ。5 時間と 7 日が同じ値なら 5 時間。古い値で調子が `plain` | — |
| `SessionStatusBar` | R17 の見出しに文字で出る（色だけでない） | 項目が無ければ描かない | — |

statusline が書いたファイルが R17 の見出しに出るまでの e2e は、設計書のテスト設計に置く。

## 問いのカードと入力欄の置き場所

満たす決定: 決定 31

この課題では、#400（問いへの答え）と #401（会話を送る）が中身を作る場所と形だけを決め、ボタンと送る処理は作らない。

| 部品 | 置き場所 | 形 | #399 で作るもの |
| --- | --- | --- | --- |
| 問いのカード | 流れの中の、`AskUserQuestion` の `tool_use` の単位の位置（`ToolCallCard` が名前で分ける）。権限の確認は #400 が会話ログの形を確認してから同じ置き場所に足す | 枠つきのカード。問いの文・選択肢（`input.questions[].options[].label` を文字で）・自由入力の欄の場所・「待ち」と「取り下げる」のバッジの場所。結果（`tool_result`）があれば「答えた」にする | 問いの文と選択肢を読むだけの形で出す（押せない）。カードの部品 `QuestionCard` の props の形だけ決め、ボタンは #400 |
| 開いている問いの帯 | 流れの下端に固定（スマートフォンは下の帯の上）。開いている問い（結果の無い `AskUserQuestion`）があり、そのカードが画面に見えていないときだけ出す | 「答えを待つ問いがあります」と、押すとカードへ送るボタン | 作らない（#400） |
| 入力欄 | 流れの下端に固定。R15 の `Composer` の形から種類の選択を除いたもの（本文・送る）。送った文は人の発言の単位に「待ち」「取り下げる」のバッジで出す | — | 置き場所の要素（`LocalSessionSlots` の `composer`）だけ。#399 は `organizer` の役割で空、`conductor` で「レーンの会話は読むだけです」 |

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `LocalSessionSlots` | `apps/web/src/screens/local/local-session.tsx` | 新設 | `(props: { role: "organizer" \| "conductor"; questionBar: ReactNode; composer: ReactNode }) => JSX.Element` | 流れの下端の固定の領域。#399 は `questionBar` と `composer` に `null` を渡す |
| `QuestionCard` | `apps/web/src/screens/local/question-card.tsx` | 新設 | `(props: { block: Extract<AssistantBlock, { type: "tool_use" }>; answer: ReactNode \| null }) => JSX.Element` | 問いの文と選択肢を文字で出す。`answer` は #400 が答えの操作を入れる場所で、#399 は `null` |

単体テスト: `QuestionCard` は、`AskUserQuestion` の見本で問いの文と選択肢が文字で出て、押せる要素が無いこと。結果のある見本で「答えた」が出ること（`apps/web/test/local-render.test.tsx`）。
