# nd ランタイムの詳細設計（#399）

入口は [design-detail.md](design-detail.md)、設計は [design.md](design.md) にある。決定 1〜14・20・21・23・24・26・27・28・30 は設計書のもの、決定 200〜221 は [remote.md](../../docs/design/remote.md) のものである。

この文書は、利用者の PC で動く nd ランタイム（`apps/nd-runtime/`）の部品を持つ。設置・登録・ハートビート・送信、端末キーの保管庫、開発コンテナの会話を集める収集コンテナ、状態の確認（`nd-runtime status`）と送るのを止める操作、NDF（ai-plugins）のラッパーと statusline との契約である。スキーマの正本と DPoP の部品は [design-detail-shared.md](design-detail-shared.md) にあり、ここには写さずリンクする。

## nd ランタイム

満たす決定: 決定 2・4・5・8・9・10・11・12・13・14・20・21・23・24・26・28・30、受け入れ条件 2・3・6・7・8

分け方の理由: 打つ場面ごとにファイルを分ける（`install`・`uninstall` は常駐サービス、`init` は端末キー、`register` は登録、`run` は常駐、`status`・`pause`・`resume` は状態の確認と一時停止）。どのコマンドも利用者の OS ユーザーで打ち、`main` が root で動いていることを見つけたら止める。セッションファイルとパスの確認（`sessions.ts`）と、会話ログのバイト列を読む部分（`tail.ts`）を分け、`tail.ts` は改行の位置だけを見て中身を読まない（決定 4）。要求を 1 本送る部分（`client.ts`）を 1 つにして、送る時刻・token の差し替え・サーバーの nonce・間隔・版と量の上限の応答（426・429）を 1 か所で扱う。WebSocket（`socket.ts`）は `wake` を受けて `run` に伝えるだけにする。何を送るかの選び方（`nextSend`）と、1 本の要求に載せるチャンクの選び方（`pickBatch`）は、時計と状態だけを受ける関数にして、単体テストで規則を確認する。開発コンテナの会話を集める部分は下の「[収集コンテナ](#収集コンテナ)」の節に、状態の確認と一時停止とログは「[状態の確認と送るのを止める操作](#状態の確認と送るのを止める操作)」の節に分ける。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `main` | `apps/nd-runtime/src/main.ts` | 新設 | `(argv: readonly string[], env: NodeJS.ProcessEnv) => Promise<number>` | `collect` のほかは root で動いていれば止め、`init`・`register`・`install`・`uninstall`・`run`・`status`・`pause`・`resume`・`collect`・`--version` を振り分け、終了コードを返す。`collect` は収集コンテナの中で `docker exec` から root で呼ばれる。状態ディレクトリ・端末キー・token に触れず、`/nd-relay` が無ければ終了コード 2 で止まる |
| `installPlan` | `src/install.ts` | 新設 | `(platform: NodeJS.Platform, paths: InstallPaths) => readonly InstallStep[]` | OS ごとに作るもの（状態ディレクトリと共有ディレクトリと権限・`nd-runtime.mjs` の写し・常駐サービスの設定のファイル・サービスを起こすコマンド）を並べる。副作用を持たない。`nd-runtime.mjs` の写しは、打った配布物と写しの SHA-256 が違えば置き換えるステップにし、置き換えたらサービスを起こし直すステップを足す |
| `installCommand` | 同上 | 新設 | `(opts: { yes: boolean; configDirs: readonly string[] }, io: Io) => Promise<number>` | 登録を終えていることを確認し、`installPlan` を表示し、確認を受けてから順に行う。完了済みのステップは飛ばす。`--config-dir`（`configDirs`）を受けたら、`state.json` の `extra_config_dirs` に足す（下の `hostProjectsRoot`）。写しを置き換えたら、状態ディレクトリの `outdated.json` を消す（決定 30 の更新の手順）。最後に `NDF_RELAY_EXPORT_DIR` の行を表示する |
| `uninstallCommand` | 同上 | 新設 | `(opts: { yes: boolean; purge: boolean }, io: Io) => Promise<number>` | サービスを止めて設定を消す。`purge` なら状態ディレクトリ（端末キーのファイルと状態とログ）も消す |
| `stateDir` | `src/state.ts` | 新設 | `(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string) => string` | Linux・WSL2 は `$XDG_STATE_HOME/nd-runtime/`（既定 `~/.local/state/nd-runtime/`）、macOS は `~/Library/Application Support/nd-runtime/` |
| `readState` | 同上 | 新設 | `(dir: string) => Promise<RuntimeState \| null>` | `state.json` を読み、形が違えば `null` |
| `writeState` | 同上 | 新設 | `(dir: string, state: RuntimeState) => Promise<void>` | 一時ファイルへ 0600 で書いてリネームする。ディレクトリが無ければ 0700 で作る |
| `acquireLock` | 同上 | 新設 | `(dir: string, opts?: { name?: string; waitMs?: number }) => Promise<() => Promise<void>>` | ロックのファイル（既定は `lock`。`name` で変える）を `open` の `wx` で作り（中身はプロセスの ID）、解く関数を返す。ロックのファイルがあり、中身のプロセスが無ければ、古いロックとして回収してから作り直す。回収は、回収用のファイル（`<name>.reclaim`）を `wx` で作れたプロセスだけが行う。回収用のファイルを持つ間にロックのファイルを読み直し、中身が同じ動いていないプロセスの ID のときだけ消し、回収用のファイルを消す。読み直したロックが無いか別のプロセスの ID なら、消さずに回収用のファイルだけを消す（下の「決めたことと理由」）。取れなければ、`waitMs`（既定 0）の間 20 ミリ秒ごとに作り直しを試み、それでも取れなければ投げる |
| `initCommand` | `src/keys.ts` | 新設 | `(dir: string, opts: { newKey: boolean; force: boolean }, io: Io) => Promise<number>` | `detectKeyStore` で保管庫を選び、`createDeviceKey` で端末キーを作り、公開鍵とキーの保存先を `state.json` に置き、フィンガープリントと保存先を出す。キーがすでにあるときは、machine.md の決定 163 の「キーを作り直す」の条件を満たすときだけ作り直す（「決めたことと理由」と異常系の表） |
| `registerCommand` | `src/register.ts` | 新設 | `(dir: string, opts: { api: string }, io: Io) => Promise<number>` | 接続先を表示して確認を受け、標準入力の token を受け、最初のハートビートを送る。応答の `owner_name` を「この PC の Claude Code の会話ログを画面で読めるのはこの人だけ」と表示して続けるかを問い、「続けない」を選ばれたら状態に「送らない」と書いて終わる（`run` は会話ログを送らない）。続けるなら `install` を打つよう案内する |
| `readSecretLine` | 同上 | 新設 | `(input: Readable) => Promise<string>` | 標準入力から 1 行を読み、端末なら入力を表示しない |
| `runCommand` | `src/run.ts` | 新設 | `(dir: string, io: Io) => Promise<number>` | ロックを取り、起動のときに `outdated.json` を確認（下の「決めたことと理由」）、`openLog` でログを開き、`connectWake` を始め、ホストのセッションファイル・status のファイル・会話ログ（本体と `listSubagentLogs` のサブエージェントの会話ログ）を監視し、`nextSend` が選んだ要求を 1 本ずつ送り、シグナルで止まる。チャンクの回の頭で `collectOnce` を 1 回呼び、開発コンテナの分を送っていないバイト列と status に足してから `pickBatch` で載せるチャンクを選ぶ。1 日に 1 回 `sweepOnce` を呼ぶ。回ごとに `writeRuntimeStatus` で手元の状態を書く。一時停止の印（`paused`）があれば、ハートビートのほかは送らない（決定 26） |
| `nextSend` | `src/schedule.ts`（`run.ts` から再び書き出す） | 新設 | `(s: SendView, nowMs: number) => { kind: "connect" \| "heartbeat" \| "chunk" \| "wait"; atMs: number }` | 次に送るもの（WebSocket の `$connect` を含む）と送ってよい時刻を決める。HTTP の要求と `$connect` を 1 本の列に並べる。429 の待ち（`SendView.blockedUntilMs`・`chunksBlockedUntilMs`）と一時停止（`SendView.paused`）を条件に含める |
| `pickBatch` | 同上 | 新設 | `(pending: readonly PendingChunk[], statuses: readonly PendingStatus[], limits: { maxChunks: number; maxBytes: number; maxStatuses: number }) => { chunks: readonly PendingChunk[]; statuses: readonly PendingStatus[] }` | 送っていないバイト列のある手元の会話（コンテナの ID とラッパーの ID の組）ごとに次のチャンクを 1 つずつ、最後に送った時刻の古い順に、`BATCH_MAX_CHUNKS` 個・本文の合計 `BATCH_BODY_LIMIT` まで選ぶ。前の要求で `deferred` になったチャンクを先にする（設計書の決定 14）。変わった status を `STATUS_BATCH_MAX`（16）個まで選ぶ（決定 21） |
| `sendSigned` | `src/client.ts` | 新設 | `(route: MachineRoute, body: unknown, ctx: ClientContext) => Promise<SendResult>` | 送る時刻をファイルへ書いてから、proof とヘッダ `ND-Runtime-Version`（自分の版）を付けて送り、応答の nonce と token と `request_interval_seconds` と `socket_url` を状態へ書く。426 は `{ outdated: min_version }`（本文の `min_version`、無ければヘッダ `ND-Runtime-Min-Version`）、429 は `{ limited: "request_limit" \| "storage_limit"; retryAfterSeconds }` として返す（決定 28・30） |
| `connectWake` | `src/socket.ts` | 新設 | `(ctx: ClientContext, onWake: () => void, hooks?: { onOpen?, onClosed?, pingMs? }) => { close: () => void; connected: () => boolean }` | `nextSend` が `connect` を選んだときに、`socket_url` へ token と proof（`htm` は `GET`）とヘッダ `ND-Runtime-Version` を付けて 1 本つなぐ。つなぐ要求もほかの要求と同じく送る時刻のファイルに書いてから送り、600 秒に 301 本の数に入れる。`wake` を受けたら `onWake` を呼ぶ。9 分ごとに ping を送る。切れたら `hooks.onClosed` で、つながっていたか・握手が拒まれたときの状態コードと `Retry-After` を知らせ、`run` が次につなぐまでの待ち（`wakeBackoffMs`。1 秒から 5 分までの指数。401 は次の HTTP の応答の後、429 は `Retry-After` の後、426 はつながない）を `nextSend` に渡す。握手のヘッダ（token・proof）と拒まれた状態コードを扱うため、組み込みの `WebSocket` でなく `ws` ライブラリでつなぐ（「[既存の部品の再利用](#既存の部品の再利用)」）。token と proof を平文で流さないよう、接続先は `wss:` だけを許す。テストの偽のサーバーのために、ループバック（`localhost`・`127.0.0.1`・`[::1]`）の `ws:` だけは許す。一時停止の間はつながない |
| `listSessions` | `src/sessions.ts` | 新設 | `(relayDir: string, containerId: string) => Promise<readonly (SessionNotice \| SkippedSession)[]>` | `sessions/*.json` のうち `*.status.json` を除くファイルを読み、形式の合うセッションファイルを、引数のコンテナの ID を付けて返す。役割は `organizer` と `conductor` のどちらも返す。`relay` が `false` のものは `noRelay: true` を付けて返す（送る側から外すのは `run`）。ファイルに書かれたコンテナの ID が引数と違うものは理由 `container_mismatch`、形の違うもの・読めないものは理由 `read_error` を付け、ラッパーの ID だけを持つ `SkippedSession` にして読まない側に回す。ホストでは `containerId` に `host` を、収集コンテナの中ではディレクトリ `/nd-relay/<コンテナの ID>/` の名前を渡す |
| `listSubagentLogs` | 同上 | 新設 | `(transcriptPath: string, projectsRoots: readonly string[]) => Promise<readonly SubagentLog[]>` | 本体の会話ログ `<ディレクトリ>/<会話の ID>.jsonl` の隣の `<ディレクトリ>/<会話の ID>/subagents/` から、名前が `agent-<エージェントの ID>.jsonl`（ID は `AGENT_ID_PATTERN`）のファイルを、変更の時刻の新しい順に `SUBAGENTS_MAX_PER_SESSION` 個まで返す。どのファイルも `checkTranscriptPath` で本体と同じ置き場の下か確認し、`subagents` のディレクトリと途中のディレクトリがリンクなら読まない。要素は実パス・エージェントの ID・`readAgentMeta` の `toolUseId`（無ければ `null`）。ディレクトリが無ければ空（決定 20） |
| `readAgentMeta` | 同上 | 新設 | `(path: string) => Promise<{ toolUseId: string \| null }>` | `agent-<エージェントの ID>.meta.json` を `O_NOFOLLOW` で 4,096 バイトまで読み、JSON の物の `toolUseId` が `^[A-Za-z0-9_-]{1,128}$` の文字列ならそれを返す。ほかの項目（説明・エージェントの種類・モデル）は読まず、送らない。読めなければ `null` |
| `readStatusFile` | 同上 | 新設 | `(path: string) => Promise<{ ok: true; value: unknown; sha256: string } \| { ok: false; reason: "missing" \| "status_too_large" \| "status_invalid" \| "symlink" }>` | `sessions/<ラッパーの ID>.status.json` を `O_NOFOLLOW` で開き、`LOCAL_STATUS_MAX_BYTES` までを読み、JSON の物なら値と、読んだバイト列の SHA-256 を返す。値は加工しない（形の検査はサーバーの `parseLocalSessionStatus`。決定 21） |
| `hostProjectsRoot` | 同上 | 新設 | `(configDir: string \| undefined, home: string, extra: readonly string[]) => Promise<{ ok: true; root: string } \| { ok: false; reason: "config_dir_not_allowed" \| "config_dir_missing" }>` | セッションファイルの `config_dir`（無ければ `<home>/.claude`）の実パスが、許す設定のディレクトリ（`<home>/.claude`・`<home>/.claude/ndf/accounts/<アカウント>` のすぐ下の 1 段・`extra`）のどれかと等しいかを確認し、`<config_dir>/projects` の実パスを返す（決定 23） |
| `checkTranscriptPath` | 同上 | 新設 | `(path: string, projectsRoots: readonly string[]) => Promise<{ ok: true; fileId: string; dev: number; ino: number } \| { ok: false; reason: string }>` | 実パス（realpath）が `projectsRoots` のどれかの下の `.jsonl` で、リンクでない通常のファイルかを確認し、ファイルの ID の前半（実パスの SHA-256 の先頭 16 字）と同一性（device と inode）・大きさ・実パスを返す。まだ無いファイルは理由 `missing`（読まない理由ではなく、会話ログがまだ書かれていない）。世代の番号をつなぐのは呼ぶ側 |
| `readChunk` | `src/tail.ts` | 新設 | `(path: string, offset: number) => Promise<{ bytes: Uint8Array; size: number } \| { shrunk: true; size: number } \| null>` | `O_NOFOLLOW` で開き、`offset` から最大 256 KB を読む。改行があれば最後の改行までを返し、改行が無く 256 KB を読めたらその 256 KB を返す（長い行をバイトで切る）。改行が無く 256 KB に満たなければ `null`（行の途中なので次の変化を待つ）。ファイルが `offset` より短いか、無ければ `shrunk`（無いときの `size` は 0） |
| `tailDigest` | 同上 | 新設 | `(path: string, end: number) => Promise<string>` | `end` の直前の 4,096 バイト（`end` が 4,096 より小さければ 0 からの全部）の SHA-256 を返す。`end` が 0 なら空の文字列 |
| `continuesFrom` | 同上 | 新設 | `(path: string, prev: { offset: number; tailSha256: string }) => Promise<boolean>` | 新しい会話ログが、前の会話ログの送信済みの範囲をそのまま頭に持つか（大きさが `prev.offset` 以上で、`tailDigest(path, prev.offset)` が `prev.tailSha256` と等しいか）を返す。アカウントを替えて会話を写して続けたときに、同じ会話ログの ID のまま続けるかの判定に使う（決定 23） |
| `watchFiles` | 同上 | 新設 | `(paths: readonly string[], onChange: () => void) => () => void` | `fs.watch` の通知と、1 秒ごとの大きさの確認で変化を通知する（ホストの会話ログ・セッションファイル・status のファイルと、状態ディレクトリの `paused`。開発コンテナの会話ログは送る回ごとの `collectOnce` で知る） |
| `bundle` | `scripts/bundle.ts` | 新設 | `() => Promise<void>` | esbuild で `src/main.ts` を `dist/nd-runtime.mjs` にバンドルする（Node.js 24 の ESM）。`helpers/se-helper.swift` を文字列として入れる。`package.json` の版を定数として入れる（ヘッダ `ND-Runtime-Version` の値） |

- `runCommand`
  - 副作用: ホストの共有ディレクトリの `sessions/` と、そこに載った会話ログを読む。収集コンテナへ `docker exec`（と、配布物が無ければ `docker cp`）を打つ。書くのは次の 4 つだけである。状態ディレクトリ（`state.json`・`send-at`・`runtime-status.json`・`logs/`・`outdated.json`・フラグファイル）。`ensureCollectorBundle` が収集コンテナの `/opt/nd-runtime/` に置く配布物の写し。`sweepOnce` が収集コンテナに頼む、消したコンテナのディレクトリの後片付け。API と WebSocket API へだけ HTTPS と WSS で送る
- `sendSigned`
  - 事後条件: 応答の 2xx の後は、状態のサーバーの nonce と token（差し替えたら新しい値）と送信済みのオフセットとリクエストの間隔が、応答の値になっている。426・429 の後は、状態を何も変えない（サーバーは何も書かないので、待った後に同じ token とサーバーの nonce で送り直せる）。ほかの応答では送信済みのオフセットを進めず、リクエストの間隔は最後に受けた値のままにする

決めたことと理由:

- 状態ファイルは `state.json`（接続先・マシンの ID・token・最後に受けたマシンの状態・端末キーの公開鍵とキーの保存先・サーバーの nonce・WebSocket の URL・`extra_config_dirs`・会話ログ（コンテナの ID・ラッパーの ID・実パスの組。サーバーが会話ログをラッパーの ID ごとに分けて持つので、別のラッパーで同じ会話ログを再開したときは記録を分け、0 から送る）ごとの会話ログの ID と世代・同一性・送信済みのオフセットと直前の 4 KB の要約値・手元の会話ごとに最後に送った status の要約値・会話ログごと（コンテナの ID と会話ログのファイル名の組）の一時停止で送らない範囲（`paused_ranges`）・最後の後片付けの時刻）、`send-at`（直近 600 秒に送った要求の時刻の並び。最後の要素が直前に送った時刻）、`lock` の 3 つにする。`send-at` を別のファイルにするのは、送るたびに書くので、`state.json` を書き直す回数を減らすためである。端末キーのファイルは保管庫ごとに `keystore.ts` が持つ。手元の状態の写し（`runtime-status.json`）・ログ（`logs/`）・一時停止の印（`paused`）・一時停止の記録（`pause-log.json`）・版の食い違いの印（`outdated.json`）は下の「[状態の確認と送るのを止める操作](#状態の確認と送るのを止める操作)」にある
- 最後に受けたマシンの状態は、`sendSigned` が応答ごとに書く。2xx なら `online`、401 `machine_deleted` なら `deleted`、401 `machine_suspended` なら `suspended` にする。`register` が token を受けた直後は `pending` にする。この課題では応答に署名が無い（#7 が足す）ので、TLS で受けた応答をそのまま使う
- `init --new-key` は、machine.md の決定 163 の「キーを作り直す」に従う。最後に受けた状態が `deleted` か `suspended` のとき（登録の token を持たないときを含む）だけ作り直す。それ以外では理由を出して止まり、キーを消さない。作り直すと、以後の要求が登録と違うキーの proof になり、判定テーブルの 4 の行で拒まれ続けるためである。`--new-key --force` は、マシンの ID を表示し、利用者が標準入力に同じ ID を打ち込んだときだけ作り直し、作り直した時刻とマシンの ID を状態ディレクトリの `rekey.log` に残す。決定 163 のもう 1 つの条件（消去の通知が残っている間は作り直さない）は、消去の通知の経路が無いので、この課題では当てない（#7 が足す）
- リクエストの間隔は、サーバーの応答の `request_interval_seconds` に従う（設計書の決定 11）。WebSocket がつながっていない間は、その値と 15 秒の小さい方を使う。起動の後にまだ受けていなければ 2 秒、2 秒より短い値と読めない値も 2 秒として扱う。間隔はメモリに持ち、起動のたびに 2 秒から始める
- 送信済みのオフセットは、サーバーの応答の `next_offset` で進める。nd ランタイム自身の数えより、サーバーの値を正とする（決定 12）
- チャンクを送るときは、`readChunk` の結果から `sha256`・`prev_tail_sha256`（`tailDigest(path, offset)`）を求めて付ける。`prev_tail_sha256` は送る時点のファイルから求めるので、送信済みの範囲が書き換わっていればサーバーの値と合わない
- 会話ログの世代は、`log_changed` を受けたとき・同一性（device と inode）が変わったとき・大きさが送信済みのオフセットより小さくなったときに 1 進め、新しい ID で 0 から送る。進める前の ID の読めなくなった範囲は、「欠落範囲」のマーカー（`gap_reason: "missing"`）で伝える
- 会話ログの置き場（決定 23）: 読む範囲は「Claude Code の設定のディレクトリ（ラッパーが包んだ Claude Code の `CLAUDE_CONFIG_DIR`、無ければ `~/.claude`）の下の `projects/`」である。NDF の relay はアカウントごとに `CLAUDE_CONFIG_DIR` を `~/.claude/ndf/accounts/<アカウント>` に替えるので、会話ログはその下の `projects/` に書かれる。アカウントの `projects` は `~/.claude/projects` へのリンクのこともあれば、アカウントだけの実のディレクトリのこともある（この環境で両方を確認した）。ホストのセッションファイルは `config_dir` を持ち、`run` は `hostProjectsRoot` で許す設定のディレクトリかを確認してから、その `projects` の実パスの下に会話ログがあることを `checkTranscriptPath` で確認する。許す設定のディレクトリを `~/.claude`・`~/.claude/ndf/accounts/<アカウント>`・`install --config-dir` で足したものに限るのは、セッションファイルの `config_dir` を書き換えられても、ホームのほかの場所の `.jsonl` を送らないためである
- アカウントを替えたときの会話の続き方（決定 23・remote.md の決定 219）: 手元の会話はラッパーの ID で区別するので、ラッパーがセッションファイルの `transcript_path` と `config_dir` を書き直しても、同じ手元の会話のチャンクとして並ぶ。会話ログの ID は実パスから作るので、アカウントの `projects` が `~/.claude/projects` へのリンクなら、パスの見かけが変わっても実パスは同じで、同じ会話ログの ID のまま続く。アカウントだけの `projects` へ会話を写して続けたときは実パスが変わる。このとき `run` は、前の会話ログの送信済みの範囲を `continuesFrom` で新しいファイルと照合し、頭が同じなら前の会話ログの ID と世代と送信済みのオフセットを新しい実パスへ引き継ぐ（サーバーから見ると同じ会話ログの続き。`prev_tail_sha256` の照合がそのまま効く）。頭が違えば、新しい会話ログの ID で 0 から送る
- ホストの共有ディレクトリ（`sessions/` と `in/` を含む親のディレクトリ。NDF の `NDF_RELAY_EXPORT_DIR` が指す場所と同じ。remote.md の「NDF に足す契約」）は、状態ディレクトリの下の `relay/` である。開発コンテナの共有ディレクトリは `/nd-relay/<コンテナの ID>/` で、nd ランタイムは収集コンテナを通してだけ読む（下の「[収集コンテナ](#収集コンテナ)」）
- status の運び方（決定 21）: `run` は手元の会話ごとに status のファイルを `readStatusFile` で読み、読んだバイト列の SHA-256 が最後に送った値と違うときだけ、`chunkRequest` の `statuses` に載せる。会話ログのバイト列が無くても、status だけが変わった回は `statuses` だけの要求を送る。見ていない間（間隔 60 秒）は、その回のまとめに乗る。status は会話ログのオフセットと関わらないので、送れなかった回は次の回にその時点のファイルを読み直して送る（古い値を貯めない）。`relay: false` のセッションと一時停止の間は読まない
- サブエージェントの会話（決定 20）: Claude Code は、サブエージェントの会話を本体の会話ログの隣の `<会話の ID>/subagents/agent-<エージェントの ID>.jsonl` に書く（この環境の Claude Code 2.1 系で確認した。本体の `Agent` の呼び出しの結果の行は `toolUseResult.agentId` を持ち、隣の `agent-<エージェントの ID>.meta.json` は呼び出しの `toolUseId` を持つ）。`run` は、セッションファイルの `transcript_path` が指す本体の会話ログごとに `listSubagentLogs` を呼び、見つけたファイルを、本体と同じ `container_id`・`session_id`・`role` に `agent_id`・`parent_file_id`（本体の会話ログの `file_id`）・`tool_use_id` を添えた別の手元の会話として、本体と同じ規則（オフセット・世代・欠落範囲のマーカー・`pickBatch` の 1 会話 1 チャンク）で送る。読む範囲は本体と同じ置き場（ホストは `hostProjectsRoot` の返した `projects`、開発コンテナは `containerProjectsRoots`）の下だけで、シンボリックリンクはたどらない。ハートビートの `sessions` には載せない。`relay: false` のセッションと一時停止の間は、本体と同じく読まない。本体の会話ログが替わったら、新しい本体の隣のディレクトリを読む（前の本体のサブエージェントの会話ログは、送り終えていればそれ以上読まない）
- `relay: false` のセッション（ラッパーの `--no-relay`。決定 26）: `run` はその会話ログ（サブエージェントの会話ログを含む）と status のファイルを開かず、ハートビートの `sessions` にも載せない。`nd-runtime status` には「送らない（--no-relay）」として出す
- 版の食い違い（決定 30）: `sendSigned` が 426 を受けたら、`run` は状態ディレクトリに `outdated.json`（`min_version`・受けた時刻・自分の版）を書き、ログに「nd ランタイムを更新してください」を出し、終了コード 4 で止まる。常駐サービスは終了コード 4 で起こし直さない（下の終了コード）。`run` は起動したときに `outdated.json` があれば、自分の版が `min_version` 以上ならそのファイルを消して続け、下回れば何も送らずに終了コード 0 で終わる（launchd に起こし直させないため）。更新は、画面から新しい `nd-runtime.mjs` を取り、`install` をもう一度打つ（写しを置き換え、`outdated.json` を消し、サービスを起こし直す）
- 量の上限（決定 28）: `sendSigned` が 429 を受けたら、`Retry-After` の秒（読めなければ 60 秒、86,400 秒を上限にする）だけ待つ。理由が `request_limit` なら、ハートビートと `$connect` を含むすべての要求をその間止める。`storage_limit`（`Retry-After` は次の UTC の 0 時まで）なら、チャンクの要求だけを止め、ハートビートは続け、変わった status はハートビートの `statuses` に載せる。どちらも送信済みのオフセットを進めないので、会話は手元の会話ログに残り、待ちの後に続きから送る。待っている間は `nd-runtime status` に上限の種類と再開の時刻を出す
- 常駐サービスの設定は、Linux・WSL2 は `~/.config/systemd/user/nd-runtime.service`（`ExecStart` に `install` を打った Node.js の絶対パスと、状態ディレクトリに写した `nd-runtime.mjs` の `run`）を書いて `systemctl --user enable --now` を打つ。macOS は `~/Library/LaunchAgents/` の plist を書いて `launchctl bootstrap gui/<uid>` を打つ

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `main` | root で動いている | `sudo` を付けた | 起動の時 | 止める | 「自分の OS ユーザーで打ってください」。終了コード 2 | 付けずに打つ |
| `installCommand` | 登録を終えていない | `register` の前に打った | `readState` | 止める | 「先に register を打ってください」。終了コード 1 | `register` を打つ |
| `installCommand` | 手順の途中で失敗 | `systemctl --user`・`launchctl` の失敗 | 子プロセスの終了コード | 止める（完了済みのステップは残し、何を済ませたかを出す） | 失敗した手順とコマンドの出力。終了コード 1 | 直してもう一度打つ（完了済みのステップは飛ばす）。運用の文書の対処（linger など）を見る |
| `installCommand` | `--config-dir` のパスが無い・ディレクトリでない | 打ち間違い | `realpath`・`lstat` | 止める（`state.json` を変えない） | 「設定のディレクトリが見つかりません」。終了コード 2 | 直してもう一度打つ |
| `initCommand` | すでにキーがある | 2 回目の `init` | `readState` | 止める | 「すでにキーがあります」と今のフィンガープリント。終了コード 1 | 作り直すなら `--new-key`（下の 2 行の条件に従う） |
| `initCommand` | `--new-key` で、マシンが登録解除か止めた状態だと分かっていない | 持ち主がまだ画面で登録を解除していない | `state.json` の最後に受けた状態 | 止める（キーを消さない） | 「このマシン（マシンの ID）は登録待ちか使用中です。先に画面で登録を解除してください。それでも作り直すときは `--new-key --force` を打ってください」。終了コード 1 | 画面で登録を解除した後、nd ランタイムが 401 `machine_deleted` を受けてからもう一度打つ |
| `initCommand` | `--new-key --force` で、打ち込んだマシンの ID が表示した ID と違う・入力が無い | 打ち間違い・確認を取りやめた | 標準入力の 1 行 | 止める（キーを消さない） | 「マシンの ID が一致しないので、キーを作り直しません」。終了コード 1 | もう一度打つ |
| `registerCommand` | token の形が違う | 写し間違い | `machineToken` の検査 | 止める | 「登録の token の形が違います」。終了コード 2 | 画面で登録し直す |
| `registerCommand` | 401 | フィンガープリントの違い・登録解除 | `sendSigned` | 止める | 401 の理由と、画面で登録し直す案内。終了コード 1 | 同上 |
| `registerCommand` | 426 | 古い配布物で登録した | `sendSigned` | 止める | 「nd ランタイムを更新してください（必要な版 <min_version>）」。終了コード 4 | 画面から新しい配布物を取ってもう一度打つ |
| `runCommand` | ロックを取れない | 別の `run` が動いている | `acquireLock` | 止める | ログに「別の nd ランタイムが動いています」。終了コード 1 | 片方を止める |
| `runCommand` | 役割が `organizer` のセッションファイルがホストにもコンテナにも無い | `ndf relay run` の外で起動している | `listSessions` | 既定値で続ける（レーンの会話は送り、`no_organizer` を真にする） | R2 のセクションに起動の仕方が出る | セッションファイルが現れたら読み始める |
| `hostProjectsRoot` | `config_dir` が許す設定のディレクトリでない・無い | セッションファイルの誤りか細工・`install --config-dir` で足していない設定のディレクトリ | 実パスの照合 | 既定値で続ける（そのセッションを読まない側に回す） | ログに理由の種類だけ。`nd-runtime status` に「読めない（config_dir_not_allowed）」と、`install --config-dir` の案内。ハートビートの `rejected_sessions` に数える | 足してから `install --config-dir` を打つ |
| `checkTranscriptPath` | 範囲の外・リンク・`.jsonl` でない | セッションファイルの誤りか、細工 | 実パス（realpath）の照合 | 既定値で続ける（そのラッパーを読まない） | ログに理由の種類だけ。次のハートビートの `rejected_sessions` で送り、持ち主の操作の記録に件数を残す。`nd-runtime status` に理由 | 無し |
| `readStatusFile` | 無い・4 KB を超える・JSON の物でない・リンク | statusline がまだ書いていない・形の誤り | 関数の中 | 既定値で続ける（その回の status を送らない。会話ログは送る） | `nd-runtime status` に理由（無いときは出さない） | statusline が書き直せば戻る |
| `continuesFrom` | 新しいファイルを読めない | 写している途中・権限 | `open` の失敗 | 既定値で続ける（`false`。新しい会話ログの ID で 0 から送る） | 画面で写した分が 2 回出ることがある | 無し |
| `readChunk` | ファイルが送信済みのオフセットより短い・消えた・置き換わった | Claude Code が古い会話ログを消した・書き直した | `shrunk`・`open` の `ENOENT`・同一性の変化 | 既定値で続ける（読めない範囲の「欠落範囲」のマーカー（`missing`）を送り、残りがあれば世代を進めた新しいファイルの ID として 0 から読む） | R17 に「この間の会話は手元に残っていません」 | 自動 |
| `sendSigned` | チャンクの結果 `log_changed` | 送信済みの範囲が書き換わった | 応答 | 既定値で続ける（世代を進めて 0 から送る） | 無し | 自動 |
| `sendSigned` | チャンクの結果 `offset_gap` | 位置の食い違い | 応答 | 既定値で続ける（応答の `expected_offset` から切り直して読む。その位置がもう読めなければ「欠落範囲」のマーカーを送る） | 無し | 自動 |
| `sendSigned` | つながらない・5xx | API の障害 | `fetch` | 再試行（送信済みのオフセットを進めず、最後に受けたリクエストの間隔を倍にして 60 秒まで延ばす） | ログに 1 分に 1 回まで | 自動 |
| `sendSigned` | 401 `use_dpop_nonce` | サーバーの nonce が古い | 応答 | 再試行（`DPoP-Nonce` の値で作り直し、間隔の後に送る） | 無し | 自動 |
| `sendSigned` | 401 `machine_suspended`・`machine_deleted`・`unauthorized` | 止めた・登録解除・token の誤り | 応答 | 止める | ログに理由と「画面で登録し直してください」。終了コード 3 | キーを作り直して登録し直す |
| `sendSigned` | 401 `dpop_invalid`（理由 `clock_skew`） | 手元の時計のずれ | 応答 | 止める | ログに「時計を合わせてください」。終了コード 1 | 時計を合わせて起動し直す |
| `sendSigned` | 401 `dpop_invalid`（ほか）・`dpop_replayed` | proof の不一致・`jti` の重なり | 応答 | 再試行（新しい `jti` で作り直す）。同じ 401 が 3 回続いたら止める | 止めるときだけログに理由。終了コード 3 | キーを作り直して登録し直す |
| `sendSigned` | 409 `token_conflict`・応答を受けられない | 並行の要求・応答の喪失 | 応答 | 再試行（machine.md の決定 163 の待ちの時間の後、同じ token で） | 無し | 自動 |
| `sendSigned` | 426 `runtime_outdated` | サーバーの受ける最小の版より古い | 応答 | 止める（`outdated.json` を書く） | ログと `nd-runtime status` に「nd ランタイムを更新してください（必要な版 <min_version>・今の版 <版>）」。R14 と R2 のマシンにも出る（サーバーが記録する）。終了コード 4 | 新しい配布物で `install` をもう一度打つ |
| `sendSigned` | 429 `request_limit`・`storage_limit` | 量の上限を超えた（暴走・長い出力の連続・上限の設定が小さい） | 応答 | 再試行（`Retry-After` の後。上の「決めたことと理由」） | ログに 1 回。`nd-runtime status` に上限の種類と再開の時刻。R14 と R2 のマシンに「送る量の上限に達しています」 | 自動 |
| `connectWake` | つながらない・401・409・426・切れた | 回線・nonce が古い・アイドル 10 分・接続の最長 2 時間・古い版 | WebSocket のイベント | 再試行（指数の待ち。401 は次の HTTP の応答で nonce を受けた後につなぐ。426 は HTTP の要求の 426 で止まるのを待つ） | 無し（つながらない間は間隔が 15 秒以下になる） | 自動 |

終了コードは、0 が正常、1 が手元で直せる失敗、2 が入力の形の誤り、3 が登録し直しの要る状態、4 が nd ランタイムの更新の要る状態とする。常駐サービスの設定は、終了コード 3 と 4 のときに再起動しないようにする。systemd の `--user` のサービスでは `RestartPreventExitStatus=3 4` を書く。macOS の launchd は終了コードで再起動を分けられないので、次のように組み合わせる。

- nd ランタイムは、終了コード 3 で終わる前に、状態ディレクトリに「登録し直しが要る」ことを示すフラグファイルを書く。終了コード 4 では `outdated.json` を書く
- LaunchAgent の設定は `KeepAlive` の `SuccessfulExit` を `false` にする（0 以外で終わったときだけ起こし直す）
- `run` は起動したときにフラグファイルがあるか、`outdated.json` があり自分の版が `min_version` を下回れば、何も送らずに終了コード 0 で終わる。launchd はそれ以上起こし直さない
- フラグファイルは、`register` が登録を終えたときに消す。`outdated.json` は、`install` が写しを置き換えたときと、`run` が自分の版で足りると確認したときに消す

### 分岐の条件と結果

`nextSend` は次の表の行を上から順に当て、最初に当たった行の結果を返す。

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `nextSend` | 前の要求（`$connect` を含む）から 2 秒たっていない | `wait`（`atMs` は前の要求の時刻 + 2 秒。要求と要求の間は常に 2 秒以上空ける） |
| `nextSend` | 429 `request_limit` の待ち（`blockedUntilMs`）が過ぎていない | `wait`（`atMs` は `blockedUntilMs`） |
| `nextSend` | 一時停止の間（`paused`） | 前のハートビートから 60 秒以上たっていれば `heartbeat`（`paused: true`、`sessions`・`statuses` は空、`places` は載せない）、そうでなければ `wait`。`connect` と `chunk` を選ばない |
| `nextSend` | WebSocket がつながっておらず、つなぎ直しの待ちが過ぎた | `connect` |
| `nextSend` | 前のハートビートから 70 秒以上たった | `heartbeat`（送っていないバイト列があっても送る） |
| `nextSend` | 前のハートビートから 60 秒以上たち、送っていないバイト列と変わった status が無いか、429 `storage_limit` の待ちの間 | `heartbeat`（変わった status があれば `statuses` に載せる） |
| `nextSend` | 429 `storage_limit` の待ち（`chunksBlockedUntilMs`）が過ぎていない | `wait`（`atMs` は待ちの終わりと次のハートビートの早い方） |
| `nextSend` | 前の要求がチャンクで、その回にたまったバイト列か `deferred` のチャンクがまだ残る | `chunk`（`pickBatch` で選び直し、2 秒ずつ空けて続けて送る） |
| `nextSend` | `wake` を受けてから、まだ要求を送っていない | 送っていないバイト列か変わった status があれば `chunk`、無ければ `heartbeat`（応答で 2 秒の間隔を受けるため） |
| `nextSend` | セッションファイル（役割が `organizer` と `conductor` のどちらでも。`relay: false` を除く）のうち、2xx の応答を受けたハートビートでまだ送っていないものがある | `heartbeat`（名前・起動の時刻・NDF のバージョンを手元の会話の行へ早く書くため。この行より上の行で先にチャンクを送ったときは、そのチャンクが手元の会話の行を作っている） |
| `nextSend` | 前の回からリクエストの間隔（2 秒か 60 秒。WebSocket がつながっていなければその値と 15 秒の小さい方）が過ぎた | `chunk`（新しい回を始める。回の頭で `collectOnce` を打ち、ホストと開発コンテナの送っていないバイト列と変わった status が無ければ、要求を送らずに次の回を待つ） |
| `nextSend` | どれにも当たらない | `wait`（`atMs` は次の回と次のハートビートの早い方。#400 が入力の読み取りを足す） |
| `hostProjectsRoot` | `config_dir` の実パスが `<home>/.claude` の実パス・`<home>/.claude/ndf/accounts/` の実パスのすぐ下のディレクトリ・`extra_config_dirs` の実パスのどれかと等しい | `<config_dir>/projects` の実パスを返す |
| `hostProjectsRoot` | セッションファイルに `config_dir` が無い | `<home>/.claude` として上の行を当てる |
| `hostProjectsRoot` | 上のどれにも等しくない・`projects` が無い | 通さない（`config_dir_not_allowed`・`config_dir_missing`） |
| `checkTranscriptPath` | 実パス（realpath）が `projectsRoots`（ホストは `hostProjectsRoot` の返した 1 つ、収集コンテナの中は `containerProjectsRoots` の返した並び）のどれかの下・拡張子 `.jsonl`・通常のファイル・`lstat` でリンクでない | 通す |
| `checkTranscriptPath` | 上のどれかに外れる | 通さない（理由の種類を返す） |
| `run`（会話ログが変わった） | セッションファイルの `transcript_path` の実パスが前と違い、前の会話ログに送信済みの範囲があり、`continuesFrom` が真 | 前の会話ログの ID と世代と送信済みのオフセットを新しい実パスへ引き継ぐ |
| `run`（会話ログが変わった） | 上の条件に外れる | 新しい実パスの会話ログの ID（世代 0）で 0 から送る |
| `run`（再開の後） | `pause-log.json` に再開の時刻を持つ記録が残り、会話ログのセッションの起動の時刻がその再開の時刻より前か、会話ログの記録があってセッションがすでに終わっている（サブエージェントの会話ログは本体のセッションに従う）。`run` が止まっている間に `pause` と `resume` を打った場合も同じ | 同じ会話ログのどの記録よりも先まで送ったオフセットから、記録を読んだ後に初めて見た大きさまでを送らない範囲にし、`state.json` の `paused_ranges` に書く。大きさをまだ見ていない間は、終わりを `null` にして、その会話ログの始まりから後ろを送らない。短くなった・置き換わった会話ログは、頭からを送らない範囲にする。範囲はラッパーの ID に結びつけないので、別のラッパーが同じ会話を `--resume` で開き直して 0 から送るときと、アカウントの切り替えの写しから送るときも当たる。範囲は「欠落範囲」のマーカー（`gap_reason: "paused"`。256 KB ごとに分ける）にして送り、その後ろから会話を送る。`run` が止まっていた間に、再開の後に書かれた分もこの範囲に入る（手元では止めていた間の終わりの位置を決められないため、送らない側に倒す） |
| `run`（再開の後に、見つけられなかった会話ログを探す） | 置き場の `projects` の下の `.jsonl` のうち、最後に書かれた時刻が止めた時刻より後で、作られた時刻が再開の時刻より前（作られた時刻が分からないものも含める）。止めている間に始まって終わり、セッションファイルから一度も見つけられなかった会話ログを含む | 同じ会話ログのどの記録よりも先まで送ったオフセット（記録が無ければ 0）から、今の大きさまでを送らない範囲にする。ホストは `listChangedLogs` で直に見る。開発コンテナは、変換していない記録が残る回の `collectOnce` で一覧（`changed_logs`）を受ける。一覧を受けられなかったコンテナは変換を終えず、次の回に見直す |
| `run`（一時停止の記録の変換） | 再開の時刻を持つ記録が `pause-log.json` に残る | 記録の置き場（ホストと、`collectOnce` で読めた開発コンテナ）ごとに、上の行の `paused_ranges` を `state.json` に書き終えるまで、その置き場のチャンクと status を送らない。書き終えた置き場を記録の `converted` に足し、ホストと `/nd-relay` の下のすべてのコンテナを終えたら記録を消す。`converted` の追加と記録の削除は `updatePauseLog` で行い、ロックの中で読み直した並びのうち、変換を終えたその記録だけを変える（ほかの記録は読み直した値のまま残す）。収集コンテナを使えない回は、開発コンテナの分の記録を残す |
| `readChunk` | 読んだ範囲に改行がある | 最後の改行までを返す |
| `readChunk` | 改行が無く、256 KB を読めた | 256 KB をそのまま返す（長い行をバイトで切る） |
| `readChunk` | 改行が無く、256 KB に満たない | `null`（行の途中なので次の変化を待つ） |

- 繰り返しの終わる条件: `run` は SIGINT・SIGTERM か、終了コード 3・4 の応答で止まる。止まるときはロックを解き、WebSocket を閉じ、`runtime-status.json` に止まった理由を書く
- 起動のとき: 送る時刻のファイル（`send-at`）を読み直し、最後の時刻から 2 秒が過ぎるまで待つ。直近 600 秒に送った本数（WebSocket の接続を含む）が 301 本に達していれば、下回るまで待つ。`register` は登録のコマンドを受けたときに `send-at` を空で作るので、登録の直後の最初のハートビートは待たずに送る。それ以外で `send-at` が無いか読めないか壊れているときは、最初の要求の前に 600 秒待つ（machine.md の決定 163 の「再起動の後も数を引き継ぐ」）

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `state.json` | 状態ファイル | 状態ディレクトリ（0600） | 上の「決めたことと理由」の 1 つ目の項目。`extra_config_dirs` は `install --config-dir` が足す設定のディレクトリの実パスの並び（既定は空） |
| 会話ログの記録 | 型 | `state.json` の中 | 実パスごとに `container_id`・`session_id`・`agent_id`（サブエージェントの会話ログだけ）・`parent_file_id`・`tool_use_id`・`file_id`（実パスの SHA-256 の先頭 16 字と世代。`continuesFrom` で引き継いだときは前の値）・`generation`・`dev`・`ino`・`sent_offset`・`tail_sha256`（送信済みのオフセットの直前の 4 KB の要約値）・`last_sent_at` |
| 一時停止で送らない範囲（`paused_ranges`） | 型 | `state.json` の中 | `container_id`・`name`（会話ログのファイル名）・`start`・`end`（この位置を含まない。大きさをまだ見ていなければ `null`）・`paths`（会話ログの記録が無いときだけ持つ、会話ログのパス）の並び。同じ会話ログの重なる範囲は 1 つにまとめる。送った後も残し、会話ログがどのパスにも無くなったか、コンテナのディレクトリが片付いたら消す（起動の後の最初の回と、1 日に 1 回見る）。開発コンテナの会話ログの大きさは、`collectOnce` の `cursors` に、どの会話ログよりも後ろの位置を入れて、本文を受けずに見る |
| status の記録 | 型 | `state.json` の中 | 手元の会話（コンテナの ID とラッパーの ID の組）ごとの、最後に送った status のファイルの SHA-256 |
| `paused` | 印のファイル | 状態ディレクトリ（0600） | 中身は止めた時刻。在る間は一時停止（決定 26） |
| `pause-log.json` | 一時停止の記録 | 状態ディレクトリ（0600） | 止めた時刻（`paused_at`）・再開の時刻（`resumed_at`）・変換を終えた置き場（`converted`）の組の並び。`pause` が足し、`resume` が再開の時刻を書き、`run` が送らない範囲へ変換し終えたら消す（決定 26）。どの書き換えも `updatePauseLog` でロックを取って行う。`run` が動いていなくても残る |
| `pause-log.lock` | ロックのファイル | 状態ディレクトリ（0600） | 中身は持ち主のプロセスの ID。`updatePauseLog` が `pause-log.json` を読み直して書くまでの間だけ在る |
| `lock.reclaim`・`pause-log.lock.reclaim` | 古いロックの回収用のファイル | 状態ディレクトリ（0600） | 中身は回収するプロセスの ID。`acquireLock` が古いロックを読み直して消すまでの間だけ在る |
| `outdated.json` | 印のファイル | 状態ディレクトリ（0600） | `min_version`・受けた時刻・自分の版（決定 30） |
| `runtime-status.json` | 状態の写し | 状態ディレクトリ（0600） | 下の「状態の確認と送るのを止める操作」の `writeRuntimeStatus` |
| `SUBAGENTS_MAX_PER_SESSION` | 定数 | `src/sessions.ts` | 64（1 つの本体の会話ログの隣から読むサブエージェントの会話ログの数。変更の時刻の新しい方から） |
| `RETRY_AFTER_DEFAULT_SECONDS` | 定数 | `src/client.ts` | 60（429 に `Retry-After` が無いか読めないとき） |
| `RETRY_AFTER_MAX_SECONDS` | 定数 | 同上 | 86,400（`storage_limit` の待ちは次の UTC の 0 時までなので、1 日を上限にする） |
| `ND_RUNTIME_VERSION` | 定数 | `scripts/bundle.ts` が入れる | `apps/nd-runtime/package.json` の版 |
| 終了コード | 定数 | `src/main.ts` | 0 正常・1 手元で直せる失敗・2 入力の形の誤り・3 登録し直しが要る・4 更新が要る |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 2 つの `run` | 状態ディレクトリ・token・`send-at` | `lock`（`acquireLock`） | 2 つ目はすぐ止まる |
| `run` と `status`・`pause`・`resume` | `runtime-status.json`・`paused`・`pause-log.json` | `runtime-status.json` と `paused` は取らず、一時ファイルからの名前の変更で書く。`status` は読むだけ。`pause-log.json` の書き換え（`pause` の記録の追加・`resume` の再開の時刻・`run` の `converted` の追加と記録の削除）は、どれも `updatePauseLog` が短時間のロック `pause-log.lock` を取り、ロックの中で読み直してから書く。読むだけなら取らない。`pause` は記録を足してから `paused` を作る。`resume` は再開の時刻を書いてから `paused` を消す | `run` は 1 秒ごとの確認か `fs.watch` の通知で `paused` と `pause-log.json` を読み直す。`resume` が `paused` を消す前に止まっても、`paused` が残るので送らない側に倒れる。`run` が変換の途中で止まっても、記録が残るので次の起動で続きを変換する。何度打っても同じ |
| `run` と `install`（更新） | `nd-runtime.mjs` の写し・`outdated.json` | `install` は写しを一時ファイルからの名前の変更で置き換え、その後に常駐サービスを起こし直す。動いている `run` は古いファイルを開いたまま止まる | 置き換えの途中で止まっても、次の `install` が SHA-256 の違いを見て置き換え直す |
| `run` とラッパー（セッションファイルの書き直し） | セッションファイル | ラッパーは一時ファイルからの名前の変更で書く。`run` は読むだけ | 書き直しの途中のファイルは読まない（名前の変更で入れ替わるため）。読んだ後に変わっても、次の回に読み直す |
| `run` と statusline | status のファイル | 同上 | 同上 |

### ログと記録の出力

| 出す場所 | 何を | どこへ | 出さないもの |
| --- | --- | --- | --- |
| `run` の起動・止まった理由・終了コード | 種類と理由 | `logs/`（`openLog`） | token・proof・サーバーの nonce |
| 読まなかったセッション | 理由の種類（`config_dir_not_allowed`・`outside_projects`・`symlink`・`not_jsonl`・`container_mismatch`・`outside_volume`・`read_error`・`status_too_large`・`status_invalid`）とラッパーの ID | `logs/` と `runtime-status.json` | 会話ログのパス（`runtime-status.json` にだけ置く）・会話の中身 |
| 送れなかった要求 | 経路・応答の状態と理由のコード（401・409・426・429・5xx）。同じ種類は 1 分に 1 回まで | `logs/` | 本文 |
| 収集コンテナの失敗 | `collector` の状態と `docker` の終了コード | `logs/`（1 分に 1 回まで） | `docker` の標準出力（会話のバイト列を含むため） |

### 既存の部品の再利用

| 新設する関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `sendSigned` | `createDpopProof`（[共有の詳細設計の「DPoP の部品」](design-detail-shared.md#dpop-の部品)）・`callHttp`（detail.md の「外部の呼び出しと再試行」） | 全体の詳細設計の nd ランタイムの節 | `createDpopProof` を使う。`callHttp` は、本文のバイト列と `DPoP-Nonce` のヘッダを扱えるかを実装の最初に確認し、扱えれば使う（未確認） |
| `sendSigned` | `RUNTIME_VERSION_HEADER`・`machineProblem`（[共有の詳細設計の「スキーマの正本」](design-detail-shared.md#スキーマの正本)） | この詳細設計 | ヘッダの名前と 426・429 の本文の形の検査に使う |
| `connectWake` | Node.js 24 の組み込みの `WebSocket` | Node.js 24 の標準の部品 | 使えない。接続の要求にヘッダ（token・proof）を付けられず、拒まれた握手の状態コード（401・426・429）も受け取れない |
| `connectWake` | `ws`（WebSocket のクライアントのライブラリ） | [ws の公式ドキュメント](https://github.com/websockets/ws/blob/master/doc/ws.md)（2026-12-12 確認） | 使う。`headers` で接続の要求にヘッダを付けられ、`unexpected-response` で拒まれた握手の状態コードとヘッダを受け取れる。ping・分割されたメッセージ・メッセージの大きさの上限（`maxPayload`）も扱える。`bundle` で 1 ファイルに束ねて同梱する |
| `initCommand` | jose の `calculateJwkThumbprint` | 設計書の決定 2 | 使う |
| `bundle` | esbuild（LIB2。`infra` が依存している） | 設計書の LIB2 | 使う。Swift のソースは esbuild の `text` のローダーで文字列にする |
| `installPlan` | 既存の設置の部品 | `infra/` の設置のコマンドを読んだ | 使えない（AWS へ反映する設置で、手元の OS の設定を扱わない）。自分で書く |
| `main`・`registerCommand`・`readSecretLine` | Node.js の `node:util` の `parseArgs`・`node:readline` | Node.js 24 の標準の部品 | 使う |
| `readState`・`writeState`・`acquireLock`・`updatePauseLog`・`readChunk`・`readStatusFile`・`hostProjectsRoot` | `node:fs/promises` の `open`（`wx`・`O_NOFOLLOW`）・`rename`・`realpath`・`lstat` | 同上 | 使う |
| `continuesFrom` | `tailDigest`（この節） | この詳細設計 | 使う（サーバーの `prev_tail_sha256` の照合と同じ 4 KB の要約値で判定する） |
| `watchFiles` | `node:fs` の `watch` | 同上 | 使う。通知の来ない OS とファイルシステムのため、1 秒ごとの大きさの確認を重ねる |

### 単体テストの観点

`apps/nd-runtime/test/` に置き、共有ディレクトリと会話ログは一時のディレクトリの偽のファイルで、API と WebSocket API は偽のサーバーで差し替える。`install` は、副作用を持たない `installPlan` を単体テストで確認し、実際の OS への適用は完了判定の手動の確認で見る。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `main` | サブコマンドを振り分ける（`status`・`pause`・`resume` を含む） | `collect` は root でも動く | `collect` のほかは root で動いていると終了コード 2。`/nd-relay` の無い所の `collect` は終了コード 2 |
| `installPlan` | Linux と macOS で、0700 の状態ディレクトリと共有ディレクトリ・`nd-runtime.mjs` の写し・常駐サービスの設定のファイル（systemd の `--user` のサービスか LaunchAgent の plist）・起こすコマンドが並ぶ。`sudo` を含むステップが無い。systemd の設定に `RestartPreventExitStatus=3 4` がある | 完了済みのステップを飛ばす。写しの SHA-256 が違えば置き換えと起こし直しのステップが並ぶ | 対応しない OS で投げる |
| `installCommand` | `--config-dir` を 2 つ受けると `extra_config_dirs` に 2 つ入る。写しを置き換えると `outdated.json` が消える | 同じ `--config-dir` の 2 回目で重ならない | 無いパスの `--config-dir` は終了コード 2 で `state.json` が変わらない |
| `stateDir` | Linux は `XDG_STATE_HOME` を使い、無ければ `~/.local/state/nd-runtime/`。macOS は `~/Library/Application Support/nd-runtime/` | — | — |
| `writeState` | 書いたファイルが 0600、ディレクトリが 0700 | — | 書けない場所で投げる |
| `acquireLock` | 取れて解ける | プロセスの無い古いロックを取り直す。2 つのプロセスが同じ古いロックを「持ち主がいない」と判定した後に、片方が回収して取り直してから、もう片方が回収に入る順序（判定と回収の間に止まる点を差し込んで並べる）で、後の側は先の側の新しいロックを消さず、待った後に投げる。ロックを持つのは常に 1 つ | 動いているプロセスのロックで投げる。持ち主のいない回収用のファイルが残っていれば、ロックを消さずに `waitMs` の後に投げる |
| `initCommand` | フィンガープリントとキーの保存先を出す。登録の token を持たない状態で `--new-key` を打つと作り直す | 最後に受けた状態が `deleted`（401 `machine_deleted`）か `suspended`（401 `machine_suspended`）なら `--new-key` で作り直し、前と違うフィンガープリントを出す。`--new-key --force` で表示したマシンの ID を打ち込むと作り直し、作り直したことを状態ディレクトリの記録に残す | `--new-key` を付けない 2 回目は終了コード 1。最後に受けた状態が登録待ち・`online` のときの `--new-key` は終了コード 1 で、キーのファイルと `state.json` が変わらない。`--force` でマシンの ID が違うか空なら終了コード 1 で、キーが変わらない |
| `registerCommand` | 接続先を表示し、最初のハートビートで `online` になり状態を書き、`owner_name` を表示する。要求にヘッダ `ND-Runtime-Version` が載る | 「続けない」を選ぶと「送らない」を書く | 形の違う token は 2、401 は 1、426 は 4 |
| `hostProjectsRoot` | 一時のホームで、`config_dir` が無いセッションは `<home>/.claude/projects` を返す。`<home>/.claude/ndf/accounts/a1`（`projects` が `<home>/.claude/projects` へのリンク）は `<home>/.claude/projects` の実パスを返す。`<home>/.claude/ndf/accounts/a2`（`projects` が実のディレクトリ）はその実パスを返す。`extra_config_dirs` のディレクトリも通す | アカウントの名前が 64 字。`config_dir` の末尾に `/` がある | `<home>/.claude/ndf/accounts/a1/sub`（2 段下）・`<home>`・`/tmp` の下・`..` を含むパス・アカウントのディレクトリへのリンクで外を指すものを通さない（`config_dir_not_allowed`）。`projects` が無ければ `config_dir_missing` |
| `checkTranscriptPath` | `hostProjectsRoot` の返した置き場の下の `.jsonl` と、`/nd-relay/<コンテナの ID>/projects/` と `/nd-relay/<コンテナの ID>/accounts/<名前>/projects/` の下の `.jsonl`（一時のディレクトリで作る）を通す。ファイルの ID が実パスから作られ、リンクを経た見かけのパスでも同じ ID になる | — | 範囲の外・`..` を含むパス・シンボリックリンク・`.jsonl` でないファイル・ほかのコンテナの `projects/` の下のパスを通さない |
| `listSessions` | 役割が `organizer` と `conductor` のセッションファイルを、引数のコンテナの ID を付けて返す。`*.status.json` を読まない。`relay: false` に `noRelay` が付く | コンテナの ID が書かれていないホストのセッションファイルは `host`。1 つの置き場に 3 つのセッションファイルがあれば 3 つ返す | 書かれたコンテナの ID がディレクトリと違うものを読まない側に回す |
| `readStatusFile` | statusline の見本のファイルの値と SHA-256 を返す | 4,096 バイトちょうどを読む | 4,097 バイトで `status_too_large`。JSON の配列・壊れた JSON で `status_invalid`。リンクで `symlink`。無ければ `missing` |
| `listSubagentLogs`・`readAgentMeta` | 一時のホームの本体の会話ログ `s1.jsonl` の隣の `s1/subagents/` に `agent-a1.jsonl` と `agent-a1.meta.json`（`toolUseId` つき）と `agent-a2.jsonl`（meta 無し）を置くと、2 つを返し、a1 に `toolUseId`、a2 に `null` が付く。meta の説明の文を返さない | 65 個のファイルで新しい 64 個。meta が 4,096 バイトちょうど | `subagents` がリンク・ファイルがリンク・`agent-` で始まらない名前・`.jsonl` でない・置き場の外を指すものを返さない。`subagents` が無ければ空。壊れた meta で `null` |
| `continuesFrom` | 前の会話ログをそのまま写して行を足したファイルで真 | 送信済みの範囲が 4,096 バイトより短い。大きさが送信済みのオフセットとちょうど同じ | 頭が違うファイル・送信済みのオフセットより短いファイルで偽 |
| `pickBatch` | 4 本の会話に送っていないバイト列があれば、4 つのチャンクを 1 つずつ選ぶ。`deferred` のチャンクを先にする。変わった status を選ぶ | 16 個ちょうど・本文の合計 1 MB ちょうど。17 本目の会話は次の要求に回る。同じ会話の 2 つ目のチャンクは選ばない。status が 16 個ちょうど | 送っていないバイト列も変わった status も無ければ空 |
| `readChunk`・`tailDigest` | 最後の改行までを返し、返したバイト列が元のファイルの同じ範囲と同じ。`tailDigest` が元のファイルの直前の 4 KB の値と合う | 改行がちょうど末尾。256 KB ちょうど。256 KB を超える 1 行が 256 KB ずつに切れ、つなぐと元の行と同じ。UTF-8 の文字の途中で切れる。`offset` が 4,096 より小さい | 改行が無く 256 KB に満たなければ `null`。ファイルが短くなれば `shrunk`。消えたか置き換わったファイルで、`run` が「欠落範囲」のマーカー（`missing`）を送り世代を進める |
| `nextSend` | 60 秒でハートビート、新しいバイト列か変わった status があれば `chunk`。送っていないバイト列がある間は、ハートビートを 70 秒まで後に回す。`wake` の後は 2 秒で送る。前のハートビートから 60 秒たっていなくても、新しいセッションファイルを見つけたら次の要求が `heartbeat` になる | 間隔が 2 秒・15 秒・60 秒のそれぞれでちょうどの時刻・59 秒と 60 秒。たまった分を 2 秒ずつ続けて送る。`wake` の直後でも前の要求から 2 秒は待つ。`connect` も 2 秒の間を空ける。429 の待ちの終わりちょうどで送る | 間隔が過ぎる前は `wait`。`request_limit` の待ちの間はハートビートも `wait`。`storage_limit` の待ちの間はハートビートだけを選ぶ。一時停止の間は `chunk` と `connect` を選ばない |
| `sendSigned` | 応答の nonce と token と `next_offset` と `request_interval_seconds` と `socket_url` を状態へ書く。2 秒より短い値と読めない値は 2 秒。どの要求にも `ND-Runtime-Version` が載る | `offset_gap` の後に `expected_offset` から読み直す。`log_changed` の後に世代を進めて 0 から送る。`Retry-After` が無い 429 は 60 秒、100,000 秒は 86,400 秒として待つ | つながらない・5xx で位置が進まない。`machine_suspended` などで終了コード 3。426 で `outdated.json` を書き終了コード 4。429 で位置と token が進まない |
| `connectWake` | 偽の WebSocket API につながり、`wake` で `onWake` が呼ばれる。つなぐ要求が送る時刻のファイルに入る | 9 分ごとに ping を送る | 切れると待ってつなぎ直す。401 の後は次の HTTP の応答を待つ |
| `runCommand` | 役割が `organizer` と `conductor` のセッションファイルが指す会話ログを読み、送ったバイト列が会話ログと同じ。偽の収集コンテナの開発コンテナの分も、同じ回の要求に `container_id` を付けて載る。status のファイルを書き換えると、次の回の要求の `statuses` にその値がそのまま載り、変えなければ載らない | セッションファイルが無いとき `no_organizer` を送る。WebSocket がつながらない間は 15 秒を上限にする。偽の収集コンテナが失敗した回の後も、ホストの分は送られ、次の回に開発コンテナの分が同じ位置から送られる。会話ログのバイト列が無く status だけが変わった回は、`chunks` が空の要求になる | セッションファイルのパスが範囲の外なら開かない。`relay: false` のセッションの会話ログと status のファイルを開かず、ハートビートにも載せない。共有ディレクトリと会話ログに書かない |
| `runCommand`（アカウントの切り替え） | 一時のホームで、ラッパーの ID が同じセッションファイルの `config_dir` と `transcript_path` を、アカウント a1 から a2 の置き場へ書き直す。a1 の `projects` が `<home>/.claude/projects` へのリンクで実パスが同じなら、同じ会話ログの ID のまま続きから送る。a2 の実のディレクトリへ会話を写して行を足したときも、前の会話ログの ID と送信済みのオフセットを引き継いで続きだけを送る。偽のサーバーで受けたバイト列をつなぐと、1 本の会話として元の行が重ならず欠けずに並ぶ | 写した直後で行がまだ足されていない（大きさが送信済みのオフセットと同じ） | 頭の違うファイルへ切り替えたときは、新しい会話ログの ID で 0 から送る |
| `runCommand`（版と上限） | 偽のサーバーが 426 を返すと、それ以上送らずに終了コード 4 で止まり、`outdated.json` に最小の版が入る。新しい版で起動すると `outdated.json` を消して送る | 偽のサーバーが 429 `storage_limit` と `Retry-After: 30` を返すと、30 秒の間チャンクを送らず、ハートビートは送る。30 秒の後に同じ位置から送る | 古い版のままで起動し直すと、何も送らずに終了コード 0 で終わる |
| `runCommand`（サブエージェント） | 本体の会話ログの隣に 2 つのサブエージェントの会話ログがあると、本体と同じ要求に、同じ `session_id` で `agent_id` の違う 3 つのチャンクが載り、サブエージェントの 2 つに `parent_file_id`（本体の `file_id`）が付く。ハートビートの `sessions` にサブエージェントは載らない | 本体の送っていないバイト列が無く、サブエージェントだけが増えた回も送る | `relay: false` のセッションのサブエージェントの会話ログを開かない |
| `runCommand`（一時停止） | `paused` を置くと、次の回からチャンクと status を送らず、60 秒ごとのハートビートが `paused: true` で `sessions`・`statuses` が空になり `places` を持たず、WebSocket を閉じる。消すと、止めている間に書かれた範囲が `gap_reason: "paused"` のマーカーになり、その後ろから送る | 再開の後に初めて見たセッションで、起動の時刻が再開より後のものはマーカーを作らず 0 から送る。マーカーが 256 KB ごとに分かれる。再開の後に別のラッパーで開き直すと、止めていた範囲だけがマーカーになり、その前と後ろは本文で届く。止めている間に終わったセッション（`run` が起き直した場合・開発コンテナ・アカウントの切り替えの写しを含む）も同じ。会話ログを消すと範囲も消える。開発コンテナの止めていた分が 1 回に読む量の上限を超えても、すべてマーカーになる | 止めている間に収集コンテナへ `docker exec` を打たない |

## 収集コンテナ

満たす決定: 決定 13・23・24、受け入れ条件 2・3・8

分け方の理由: 開発コンテナの会話ログは、ホストの nd ランタイムから直に開けない。名前つきボリューム `nd-relay` をマウントした収集コンテナの中で、nd ランタイムと同じ配布物を `collect` として動かし、ホストの `run` から `docker exec` で 1 回ずつ呼ぶ（設計書の決定 13）。収集コンテナとのやり取り（`collect.ts`）は、`docker` のコマンドを子プロセスで呼ぶ部分を引数の実行器に任せ、テストで偽の実行器に差し替える。収集コンテナの中で動く `collectCommand` は、ホストの `run` と同じ `listSessions`・`readStatusFile`・`checkTranscriptPath`・`readChunk`・`tailDigest` を使うので、パスの確認と切り方は 1 か所にある。

置き場（決定 24）: 1 台のマシンの下に、ホスト（`host`）と `/nd-relay` の下のコンテナ（コンテナの ID と名前）を置き場として並べる。置き場はハートビートの `places` と、チャンクのメタデータの `container_id` で伝える表示のための情報で、認可の単位ではない。1 つの置き場に、セッションファイルの数だけオーガナイザーとレーンが並ぶ。どのコードも、1 つの置き場のセッションを 1 つと決め打ちしない。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `collectOnce` | `apps/nd-runtime/src/collect.ts` | 新設 | `(ctx: CollectorContext, cursors: readonly Cursor[]) => Promise<CollectResult \| { unavailable: "not_running" \| "docker_unavailable" \| "not_used" }>` | `ensureCollectorBundle` の後、`docker exec -i <収集コンテナ> node /opt/nd-runtime/nd-runtime-<SHA-256 の先頭 12 字>.mjs collect` を 1 回打ち、標準入力に `collectRequest`（`op: "collect"`）を書き、標準出力の `collectResponse` を形の検査をしてから返す。10 秒で打ち切る。収集コンテナの名前は環境変数 `ND_RUNTIME_COLLECTOR`（既定 `nd-relay-collector`）。その名前のコンテナが無ければ `not_used`、止まっていれば `not_running`、`docker` を呼べなければ `docker_unavailable` を返す。`cursors` は、最後に送った時刻の古い会話ログから並べる |
| `ensureCollectorBundle` | 同上 | 新設 | `(ctx: CollectorContext) => Promise<void>` | 収集コンテナに `/opt/nd-runtime/nd-runtime-<SHA-256 の先頭 12 字>.mjs` が無ければ、`docker exec <収集コンテナ> mkdir -p /opt/nd-runtime` で置き先を作ってから、状態ディレクトリの `nd-runtime.mjs` を `docker cp` で入れる（`docker cp` は置き先の親ディレクトリを作らない）。名前に要約値を入れるので、ホストの nd ランタイムを入れ直すと別の名前になり、古い版を使わない |
| `dockerContainerStates` | 同上 | 新設 | `(ctx: CollectorContext) => Promise<ReadonlyMap<string, "running" \| "stopped"> \| null>` | `docker ps -a --no-trunc --format '{{.ID}} {{.State}}'` を 1 回打ち、Docker のコンテナの ID ごとの状態（`running` か、それ以外をまとめた `stopped`）を返す。`docker` を呼べなければ `null`。ハートビートの回（60 秒ごと）と `sweepOnce` だけが呼ぶ |
| `sweepOnce` | 同上 | 新設 | `(ctx: CollectorContext, nowMs: number) => Promise<readonly string[]>` | `dockerContainerStates` で Docker のコンテナの ID の並びを得て、`op: "sweep"` の `docker exec` を 1 回打ち、消したコンテナの ID の並びを返す。前の成功から 24 時間たっていなければ何もしない |
| `collectCommand` | 同上 | 新設 | `(root: string, stdin: Readable, stdout: Writable) => Promise<number>` | 収集コンテナの中でだけ動く。`op: "collect"` では、`root`（`/nd-relay`）の下のコンテナごとに、`container.json` の名前を読み、`listSessions` と `readStatusFile` を呼び、各セッションファイルのパスを `checkTranscriptPath(path, containerProjectsRoots(root, id))` で確認し、本体の会話ログごとに `listSubagentLogs` を呼んでサブエージェントの会話ログを並べ、`cursors` の会話ログごとに `readChunk` と `tailDigest` を呼んで、合計 `max_bytes` までの結果を `collectResponse` で書く。1 つのコンテナのディレクトリを読めなくても（権限・壊れたファイル）、そのコンテナのセッションに理由 `read_error` を付けて、ほかのコンテナは続ける。`op: "sweep"` では `sweepContainers` を呼ぶ。会話ログと共有ディレクトリに書かない |
| `containerProjectsRoots` | 同上 | 新設 | `(root: string, containerId: string) => Promise<readonly string[]>` | `<root>/<コンテナの ID>/projects` と、`<root>/<コンテナの ID>/accounts/<名前>/projects`（名前は `^[a-z0-9][a-z0-9_.-]{0,63}$`。リンクでない実のディレクトリだけ）の実パスの並びを返す（決定 23） |
| `sweepContainers` | 同上 | 新設 | `(root: string, dockerIds: ReadonlySet<string>, nowMs: number) => Promise<readonly string[]>` | `root` の下のコンテナのディレクトリごとに、`container.json` の Docker のコンテナの ID が `dockerIds` に無く、ディレクトリの下のどのファイルとディレクトリの変更の時刻（`lstat` の `mtime`）も `nowMs` から `SWEEP_AFTER_DAYS` 日より前のときだけ、そのディレクトリを消す（`rm` の再帰。シンボリックリンクはたどらず、リンクそのものを消す）。`container.json` が無いか読めないディレクトリは消さない。消したコンテナの ID を返す |

- `collectCommand`
  - 副作用: `/nd-relay` の下を読む。`op: "sweep"` のときだけ、条件に合うコンテナのディレクトリを消す。ネットワークを使わない

決めたことと理由:

- 開発コンテナの会話ログの「どこまで送ったか」は、ホストの会話ログと同じく `state.json` に持ち、`collectOnce` の `cursors` で渡す。収集コンテナは状態を持たない。新しく見つけたセッションファイルの会話ログは、次の回の `cursors` に、サーバーの次のオフセット（無ければ 0）から入れる
- `cursors` を最後に送った時刻の古い順に並べ、`collectCommand` はその順に `max_bytes` まで読む。1 つのコンテナの大きな増え分が、ほかのコンテナの会話を毎回押し出さないためである
- 収集コンテナが無い・止まっている・Docker を使えない間も、ホストの会話ログは送り続け、ハートビートの `collector` で状態を伝える。exec が失敗した回は、開発コンテナの分の位置を進めない
- 開発コンテナを 1 つ止めても、そのコンテナのディレクトリはボリュームに残り、セッションファイルの会話ログが増えないだけである。ほかのコンテナとホストの会話は、同じ回の exec と要求で届き続ける。止めたコンテナの置き場は、ハートビートの `places` の `last_seen_at` が進まなくなるだけで、消したコンテナの後片付け（30 日）までは R2 に残る
- 開発コンテナの会話ログの置き場（決定 23）: 開発コンテナの設置の手順は、`~/.claude/projects` を `/nd-relay/<コンテナの ID>/projects/` へのリンクにし、アカウントだけの実の `projects` を持つ relay のアカウント（`~/.claude/ndf/accounts/<アカウント>/projects`）を `/nd-relay/<コンテナの ID>/accounts/<アカウント>/projects/` へのリンクにする。`~/.claude/projects` へのリンクを持つアカウントは、リンクをたどると前者に着くので何もしない。セッションファイルの `transcript_path` は実パスなので、収集コンテナから同じパスで開ける。実パスが `/nd-relay/<コンテナの ID>/` の外なら、理由 `outside_volume`（設置の手順をもう一度打つ案内）で読まない側に回す。コンテナの中の `config_dir` は収集コンテナから開けないので、照合に使わず、`nd-runtime status` の表示にだけ使う
- 置き場の名前と状態: `container.json` は `docker_container_id` と `name`（設置の手順の `ND_RELAY_CONTAINER_NAME`、無ければコンテナのホスト名）を持つ。`collectResponse` の `containers` に名前を載せ、`run` がハートビートの `places` の `container_name` と、セッションの `container_name` にする。置き場の状態（`running`・`stopped`・`removed`）は、ハートビートの回に `dockerContainerStates` で得た Docker のコンテナの状態と `docker_container_id` を照合して決める（並びに無ければ `removed`、`container.json` が無ければ `running` として扱う）。名前と状態は表示にだけ使い、名前が無ければ画面はコンテナの ID を出す。ホストの置き場は `places` に載せない（サーバーと画面はホストの置き場を常に持つ）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `collectOnce` | 収集コンテナが無い・止まっている・`docker` を呼べない・10 秒で終わらない・出力の形が違う | 収集コンテナを起こしていない・Docker Desktop が止まっている | 子プロセスの終了コードと出力の検査 | 既定値で続ける（開発コンテナの分の位置を進めず、ホストの分は送る。ハートビートの `collector` に状態を入れる） | R14 と R2 に「コンテナの中の会話を集められません」。`nd-runtime status` に収集コンテナの状態。ログに 1 分に 1 回まで | 次の回に同じ位置から続ける |
| `ensureCollectorBundle` | `docker cp` の失敗 | 収集コンテナが止まっている | 子プロセスの終了コード | 既定値で続ける（`collectOnce` が `not_running` を返す） | 同上 | 次の回 |
| `sweepOnce`・`sweepContainers` | 消す途中の失敗 | ファイルの権限・Docker の障害 | 子プロセスの終了コード・`rm` の例外 | 既定値で続ける（消せた分だけ返し、ログの warn） | 無し | 24 時間後の次の回 |
| `collectCommand` | セッションファイルのパスが同じコンテナの置き場の外・リンク・`.jsonl` でない・コンテナの ID の不一致・`/nd-relay/<コンテナの ID>/` の外 | ほかのコンテナの細工か誤り・アカウントの `projects` をボリュームへ向けていない | `checkTranscriptPath`・`listSessions` | 既定値で続ける（そのセッションファイルを読まない側に回し、理由の種類だけを返す） | 次のハートビートの `rejected_sessions` に数える。`nd-runtime status` に理由（`outside_volume` なら設置の手順をもう一度打つ案内） | 設置の手順をもう一度打つ |
| `collectCommand` | 1 つのコンテナのディレクトリを読めない | 権限・壊れた `container.json`・消している途中 | `readdir`・`open` の例外 | 既定値で続ける（そのコンテナのセッションに `read_error`。ほかのコンテナは読む） | `nd-runtime status` にそのコンテナの理由 | 次の回 |

### 分岐の条件と結果

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `collectOnce` | `docker inspect <収集コンテナ>` が「無い」 | `not_used` |
| `run`（`places` の状態） | `container.json` の Docker のコンテナの ID が `dockerContainerStates` の並びにあり動いている・止まっている・並びに無い | `running`・`stopped`・`removed` |
| `run`（`places` の状態） | `container.json` が無い | `running`（前のハートビートの値があればそれ） |
| `run`（`places` の状態） | `dockerContainerStates` が `null`・`collectOnce` が `unavailable` を返した | その回のハートビートに `places` を載せない（サーバーは前の値を保つ） |
| `collectOnce` | 収集コンテナが止まっている | `not_running` |
| `collectOnce` | `docker` のコマンドが無いか、デーモンにつながらない | `docker_unavailable` |
| `collectCommand` | `max_bytes` に達した | 残りの `cursors` を読まずに返す（次の回はその会話ログが前に来る） |
| `containerProjectsRoots` | `accounts/<名前>` が形の外の名前・リンク | 並びに入れない |

### 既存の部品の再利用

| 新設する関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `collectOnce`・`ensureCollectorBundle`・`sweepOnce` | dockerode（Docker Engine API の Node.js のクライアント）と `docker` のコマンド | 設計書の決定 13 | dockerode は使わない（1 ファイルの配布物に依存が増え、Docker Desktop のソケットの場所と利用者の Docker の設定（context）を自分で扱うことになる）。`node:child_process` の `execFile` で `docker` のコマンドを呼び、利用者の設定をそのまま使う |
| `collectCommand` | `listSessions`・`readStatusFile`・`checkTranscriptPath`・`listSubagentLogs`・`readChunk`・`tailDigest`（上の「nd ランタイム」の節） | この詳細設計 | そのまま使う |

### 単体テストの観点

`apps/nd-runtime/test/collect.test.ts` と `apps/nd-runtime/test/run.test.ts` に置く。`/nd-relay` は一時のディレクトリに作る偽の `nd-relay`、`docker` は偽の実行器で差し替える。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `dockerContainerStates` | 偽の実行器の出力から、ID ごとに `running` と `stopped`（`exited`・`created`・`paused`）を返す | コンテナが 0 個で空 | `docker` が無ければ `null` |
| `collectOnce`・`ensureCollectorBundle` | 偽の `docker` の実行器に、`exec -i <収集コンテナ> node /opt/nd-runtime/nd-runtime-<要約値>.mjs collect` が 1 回だけ渡り、`cursors` が標準入力に入る。ファイルが無ければ先に `exec <収集コンテナ> mkdir -p /opt/nd-runtime` と `cp` が渡る | コンテナが 0 個・3 個でも `collect` の exec は 1 回 | コンテナが無ければ `not_used`、止まっていれば `not_running`、`docker` が無ければ `docker_unavailable`。10 秒で終わらなければ打ち切る。出力の形が違えば位置を進めない |
| `collectCommand` | 偽の `nd-relay` に 2 つのコンテナ（c1・c2）のディレクトリを作り、c1 に 2 つ、c2 に 1 つのセッションファイルと status のファイルを置くと、3 つのセッションファイルと status と `cursors` の会話ログの増えた分が、それぞれのコンテナの ID と `container.json` の名前を付けて返り、`prev_tail_sha256` が元のファイルの直前の 4 KB と合う。`accounts/<名前>/projects` の下の会話ログも読む | 合計が `max_bytes` を超える手前で止める。`cursors` の先の会話ログから読む | ほかのコンテナの `projects/` を指すセッションファイルとリンクを読まない。実パスが `/nd-relay/<コンテナの ID>/` の外なら `outside_volume`。c1 のディレクトリを読めなくしても、c2 の分は返る。会話ログと共有ディレクトリに書かない |
| `containerProjectsRoots` | `projects` と `accounts/a1/projects` の 2 つを返す | `accounts` が無ければ `projects` だけ | リンクの `accounts/a2`・形の外の名前を返さない |
| `sweepContainers`・`sweepOnce` | `container.json` のコンテナが並びに無く、どのファイルも 30 日を過ぎたディレクトリだけを消す | 29 日 23 時間のファイルを 1 つでも持つディレクトリは残る。30 日ちょうどを過ぎたら消す。前の成功から 24 時間たっていなければ何もしない | 並びにあるコンテナ・`container.json` の無いディレクトリを消さない。`projects/` の中のリンクの先を消さない |
| `runCommand`（ホストと 2 つのコンテナ） | ホストに 1 つ、偽の `nd-relay` の c1・c2 にそれぞれオーガナイザーのセッションファイルを置くと、1 つの要求に `host`・`c1`・`c2` の 3 つのチャンクが載り、ハートビートの `places` に c1 と c2 の 2 つの置き場が名前つきで並ぶ（ホストは載せない） | c1 に 2 つのオーガナイザーがあると、c1 の置き場の下に 2 つのセッションが並ぶ | c1 のコンテナを止めた形（c1 のセッションファイルを残したまま会話ログが増えない）にしても、`host` と `c2` の増えた分は届き続け、`places` の c1 の状態が `stopped` になる。偽の収集コンテナが c1 を読めなくても同じ |

## 状態の確認と送るのを止める操作

満たす決定: 決定 26・27・28・30

分け方の理由: 画面に会話が出ないときに、利用者が手元で原因を確認できるよう、`run` が回ごとに手元の状態の写し（`runtime-status.json`）を書き、`status` はそれを読んで出すだけにする。`status`・`pause`・`resume` は `run` のロック（`lock`）を取らず、`run` と別のプロセスで打てる。一時停止の記録（`pause-log.json`）は `pause`・`resume`・`run` の 3 つが書き換えるので、書き換えだけを短時間のロック（`pause-log.lock`）で 1 つずつにする（`updatePauseLog`）。一時停止はファイルの印（`paused`）で伝え、`run` が `watchFiles` で気づく。ログは `packages/core` の `createLogger` に、ファイルへ書く書き手を渡して使う。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `statusCommand` | `apps/nd-runtime/src/status.ts` | 新設 | `(dir: string, opts: { json: boolean }, io: Io) => Promise<number>` | `state.json`・`runtime-status.json`・`send-at`・`paused`・`outdated.json`・`lock` を読み、次を出す。登録の状態（マシンの ID・接続先・最後に受けたマシンの状態・キーの保存先）・常駐の状態（`run` が動いているか・版）・一時停止・版の食い違い・量の上限の待ち・最後に送った時刻と最後に 2xx を受けた時刻・置き場ごとのセッション（ラッパーの ID・名前・役割・「送っている」「送らない（--no-relay）」「読めない（理由）」・status の有無）・収集コンテナの状態と集めているコンテナ（ID・名前・状態（動いている・止まっている・消えた）・最後に変わった時刻）・ログの置き場。`--json` なら同じ中身を JSON で出す |
| `updatePauseLog` | 同上 | 新設 | `(dir: string, change: (records: readonly PauseRecord[]) => readonly PauseRecord[], opts?: { lockWaitMs?: number; malformed?: readonly PauseRecord[] }) => Promise<readonly PauseRecord[]>` | `pause-log.json` を書き換えるただ 1 つの入口。`acquireLock(dir, { name: "pause-log.lock", waitMs: 5000 })` で短時間のロックを取り、ロックの中で `pause-log.json` を読み直し、`change` に渡した結果を一時ファイルからの名前の変更で 0600 で書き、ロックを解く。結果が空の並びならファイルを消す。記録の追加（`pause`）・再開の時刻の設定（`resume`）・`converted` の更新と記録の削除（`run`）は、どれもこの関数を通す |
| `pauseCommand` | 同上 | 新設 | `(dir: string, io: Io) => Promise<number>` | `updatePauseLog` で `pause-log.json` に止めた時刻の記録を足してから、状態ディレクトリに `paused`（止めた時刻）を 0600 で書く。`paused` がすでにあれば何もしない |
| `resumeCommand` | 同上 | 新設 | `(dir: string, io: Io) => Promise<number>` | `updatePauseLog` で `pause-log.json` の再開の時刻の無い記録に今の時刻を書いてから、`paused` を消す。`paused` も再開の時刻の無い記録も無ければ何もしない。`pause-log.json` が壊れていれば、止めた時刻が 0 の記録に置き換えてから再開の時刻を書く（いつ止めたかが分からないので、まだ送っていない会話をすべて送らない側に倒す）。`run` が動いているかによらず同じで、記録は `run` が変換し終えるまで残る |
| `writeRuntimeStatus` | 同上 | 新設 | `(dir: string, snapshot: RuntimeSnapshot) => Promise<void>` | 手元の状態の写しを `runtime-status.json` に一時ファイルからの名前の変更で 0600 で書く。前と同じ中身なら書かない |
| `openLog` | `apps/nd-runtime/src/logs.ts` | 新設 | `(dir: string, now: () => number) => Logger` | `rotateLogs` を呼んでから、`logs/nd-runtime-<YYYY-MM-DD>.log` に 1 行の JSON を足す書き手を `createLogger` に渡して返す。日付が変わったとき・ファイルが 5 MB を超えたときに次のファイル（`nd-runtime-<日付>.<番号>.log`）へ移り、`rotateLogs` を呼ぶ |
| `rotateLogs` | 同上 | 新設 | `(dir: string, nowMs: number) => Promise<void>` | `logs/` の下の、変更の時刻が 7 日より前のファイルを消し、残りの合計が 10 MB を超えていれば古いファイルから消す |

決めたことと理由:

- 手元の状態の写し（`runtime-status.json`）は、会話の中身・token・proof・サーバーの nonce を持たない。会話ログのパスは手元の確認に要るので持つ（手元にだけ置き、サーバーへ送らない）
- 一時停止（決定 26）は、マシンの全体に掛かる。止めている間、`run` はチャンクと status を送らず、収集コンテナへ `docker exec` を打たず、WebSocket を閉じ、60 秒ごとのハートビートだけを `paused: true` と空の `sessions`・`statuses` で送り、`places` を載せない（違えばサーバーが 400 にする。サーバーは前の `places` を保つ）。画面はマシンに「一時停止中」を出す。それまでに受けた会話は一覧に出し続け、止めている間に始まったセッションは出さない（送らない以上、在ることも送らない）。再開したとき、止めている間に書かれた分（再開の時点で送っていなかった分）は送らず、`gap_reason: "paused"` の「欠落範囲」のマーカーにする。止める前に書かれて、まだ送っていなかった分（多くて 1 回の間隔の分）も、このマーカーに入る
- 一時停止の記録の書き換えは、`updatePauseLog` がロック `pause-log.lock` を取ってから、読み直し・書き換え・名前の変更までを行う。名前の変更だけでは、読んでから書くまでの間に別のプロセスが書いた記録を、後から書いた側が古い並びで上書きして消してしまう。たとえば `run` が記録を読み直した直後に `pause` が新しい記録を足すと、`run` の書き戻しでその記録が消え、続く `resume` が `paused` を消した後は、その停止の期間を欠落範囲にできず、止めていた間の会話を送ってしまう。ロックを持つのは 1 回の読み書きの間だけ（ミリ秒の単位）なので、待つのは 5 秒までとし、取れなければ書かずに失敗にする。ロックは `run` の `lock` と同じ `acquireLock` で作り、プロセスが落ちて残ったロックは、持ち主のプロセスが無いことを確かめて取り直す。ファイルのロックのライブラリ（proper-lockfile など）は、同じことを `acquireLock` が `open` の `wx` と下の回収用のファイルだけでできるので足さない
- 古いロックの回収は、回収用のファイル（`<name>.reclaim`）を `wx` で作れた 1 つのプロセスだけが行い、その中でロックを読み直して、判定したときと同じ動いていないプロセスの ID のときだけ消す。判定してすぐに消すと、2 つのプロセス（たとえば `run` と `pause`）が同じ古いロックを「持ち主がいない」と判定したとき、先に消して取り直した側の新しいロックを、後の側が消してしまう。すると 2 つが同時にロックを持ち、`run` の書き戻しが `pause` の新しい記録を消して、止めていた間の会話を送ってしまう。ロックのファイルを消せるのは、持ち主が解くときと、回収用のファイルを持つプロセスだけになる。古いロックがある間は誰も `wx` で新しいロックを作れないので、回収用のファイルを持つ間に読み直した中身は、消すまで変わらない。回収用のファイルは、読み直してから消すまでの短い間だけ在る。その間に回収するプロセスが落ちて残ったときは、自動で消さずに待って失敗にし、利用者に消してもらう（自動で消すと、同じ二重の回収が回収用のファイルで起きうる）。ロックの持ち主のプロセスの ID を OS が別のプロセスに使い直していると、古いロックを動いているとみなすが、このときも消さずに待って失敗にする（送らない側に倒す）
- 一時停止と再開の時刻は、`run` が動いていない間にも失われないよう、`pause` と `resume` が `pause-log.json` に書き、`run` が送らない範囲へ変換し終えるまで消さない。印のファイル（`paused`）の有無だけで伝えると、`run` が止まっている間に止めて再開したとき、次に起きた `run` は止めていた期間を知らず、その間の会話を通常の続きとして送ってしまう。`run` が止まっていた間に再開の後に書かれた分も送らない範囲に入るが、秘密を含みうる範囲を送るより、会話が欠ける方を選ぶ
- ログ（決定 27）は、利用者の状態ディレクトリの `logs/` に、7 日・合計 10 MB で回す。会話の中身・token・proof・会話ログのパスは書かない（読まなかった理由は種類だけ）。`createLogger` の伏せ字の規則をそのまま使う。起動の直後でログを開く前の失敗だけを標準エラーに出す（systemd の journal と launchd の出力先へ）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `statusCommand` | `state.json` が無い | `register` の前 | `readState` | 止める | 「まだ登録していません」。終了コード 1 | `init` と `register` を打つ |
| `statusCommand` | `runtime-status.json` が無いか古い（`lock` のプロセスが無い） | `run` が動いていない | `lock` のプロセスの ID の確認 | 既定値で続ける（登録の状態だけを出す） | 「nd ランタイムが動いていません」と、常駐サービスの確認の仕方（`systemctl --user status nd-runtime` か `launchctl print`）。終了コード 0 | サービスを起こす |
| `pauseCommand`・`resumeCommand` | 状態ディレクトリに書けない | 権限 | `writeFile`・`unlink` の例外 | 止める | 理由。終了コード 1 | 権限を直す |
| `updatePauseLog` | 5 秒待っても `pause-log.lock` を取れない | 持ち主のプロセスが動いたまま止まっている | `acquireLock` の例外 | 止める（`pause-log.json` も `paused` も変えない） | `pause`・`resume` は「一時停止の記録を書けません」。終了コード 1。`run` はログに種類だけを書き、変換を次の回に回す（記録が残るので、その置き場のチャンクと status は送らないまま） | 打ち直す。`run` は次の回に続きを変換する |
| `acquireLock` | 持ち主が落ちたロックを、動いているとみなして回収しない | 落ちたプロセスの ID を、OS が別の動いているプロセスに使い直した | 中身のプロセスの ID の生存の確認 | 待って失敗にする（ロックを消さない。`waitMs` の後に投げる） | 呼び出し元の行（`runCommand` の「ロックを取れない」・`updatePauseLog` の「5 秒待っても取れない」）と同じ | ロックのファイルのパスと持ち主の ID をログに書く。そのプロセスが別物だと確かめてからロックのファイルを消し、打ち直す |
| `acquireLock` | 回収用のファイル（`<name>.reclaim`）が残り、古いロックを回収できない | 回収するプロセスが、読み直してから消すまでの間に落ちた | 回収用のファイルの `wx` の失敗と、中身のプロセスの ID の生存の確認 | 待って失敗にする（回収用のファイルも自動では消さない。消すと、回収中の別のプロセスと二重に回収しうるため） | 同上。ログに回収用のファイルのパス | 回収用のファイルを消して打ち直す |
| `openLog`・`rotateLogs` | ログに書けない・消せない | ディスクが一杯・権限 | 書き手の例外 | 既定値で続ける（ログを落として送り続ける。`createLogger` の書き手の失敗は呼び手へ投げない） | `nd-runtime status` に「ログを書けません」 | 直れば次の行から書く |

### 単体テストの観点

`apps/nd-runtime/test/status.test.ts` と `apps/nd-runtime/test/logs.test.ts` に置く。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `statusCommand` | 偽の `runtime-status.json` から、置き場ごとに「送っている」「送らない（--no-relay）」「読めない（config_dir_not_allowed）」のセッションと、収集コンテナの状態と、最後に送った時刻を出す。`--json` が同じ中身を出す。出力に会話の中身と token が無い | 一時停止の間は「一時停止中」と止めた時刻。`outdated.json` があれば更新の案内と最小の版。429 の待ちの間は上限の種類と再開の時刻 | 登録の前は終了コード 1。`run` が動いていなければ「動いていません」 |
| `pauseCommand`・`resumeCommand` | `paused` ができて消え、`pause-log.json` に止めた時刻と再開の時刻の組が 1 つ残る。ファイルが 0600 | 2 回続けて打っても記録は 1 つ | 書けない場所で終了コード 1。`pause-log.json` に書けなければ `paused` を消さない。`pause-log.lock` を別のプロセスが持ったままなら、5 秒の後に終了コード 1 で、`paused` を変えない |
| `updatePauseLog`（書き換えの順序） | `run` の変換が `pause-log.json` を読み直した直後（`change` の中）に、別のプロセスの `pause` が新しい記録を足そうとすると、`pause` は `run` の書き戻しの後まで待ち、両方の結果が残る（変換を終えた記録は消え、新しい記録は残る）。続けて `resume` を打つと、残った新しい記録に再開の時刻が付き、次の `run` がその期間を `gap_reason: "paused"` のマーカーにする | `pause` と `resume` と `run` の変換を 20 回ずつ交互に並行して走らせても、記録が欠けず、同じ記録が 2 つにならない。持ち主のプロセスの無い `pause-log.lock` を取り直す | 持ち主のプロセスが動いているロックで、5 秒待った後に投げ、`pause-log.json` を変えない |
| `runCommand`（止まっている間の一時停止） | `run` を止めた状態で `pause`、会話ログへの追記、`resume` を行い、その後に `run` を起こすと、追記した範囲がチャンクとして送られず、`gap_reason: "paused"` のマーカーになる。変換を終えると `pause-log.json` の記録が消える | 変換の途中で `run` を止めて起こし直すと、記録が残っていて続きを変換し、追記した範囲を送らない | 偽の収集コンテナが使えない回は、ホストの分だけ変換して開発コンテナの会話ログのチャンクを送らず、記録を残す |
| `rotateLogs` | 8 日前のファイルが消え、6 日前のファイルが残る | 合計 10 MB ちょうどは消さない。10 MB を 1 バイト超えると最も古いファイルが消える | ファイルの無い `logs/` で何もしない |
| `openLog` | 1 行の JSON が今日のファイルに足される。秘密の形の値が伏せられる | 日付が変わると次のファイルへ移る。5 MB を超えると番号の付いたファイルへ移る | 書けないときに投げない |

## ai-plugins 側との契約

満たす決定: 決定 8・21・23・26、受け入れ条件 8

nd ランタイムが読む NDF のファイルと、そのファイルを書く NDF の部品の約束である。NDF の側は並列開発計画の ai-plugins のレーンで作り（remote.md の決定 207）、このリポジトリの単体テストは偽の共有ディレクトリでこの形を使う。どれも共有ディレクトリ（`NDF_RELAY_EXPORT_DIR`）の下に置き、置き換えは一時ファイルからの名前の変更で行う。

| ファイル・引数 | 書く者 | 読む者 | 中身 | 書けないとき | 互換 |
| --- | --- | --- | --- | --- | --- |
| `sessions/<ラッパーの ID>.json`（セッションファイル） | ラッパー（`ndf relay run` と conductor のラッパー） | nd ランタイム（`listSessions`。開発コンテナの分は収集コンテナを通して） | `session_id`（ラッパーの ID）・`name`・`role`・`started_at`・`ndf_version`・`container_id`（`NDF_RELAY_CONTAINER_ID` があるときだけ）・`transcript_path`（包んだ Claude Code の会話ログの実パス）・`config_dir`（包んだ Claude Code の設定のディレクトリ。子に渡す `CLAUDE_CONFIG_DIR`、無ければ `~/.claude` の絶対パス）・`relay`（`--no-relay` なら `false`。無ければ `true`）。#400 から答えを待つ問いの ID。会話の切り替えとアカウントの切り替えで `transcript_path` と `config_dir` を書き直し、ラッパーの ID は変えない。ラッパーが終わったら消す | 標準エラーに 1 回だけ理由を出し、包んだ Claude Code は止めずに動かし続ける | `config_dir` が無ければ nd ランタイムは `~/.claude` として扱う。`relay` が無ければ送る |
| `sessions/<ラッパーの ID>.status.json`（status のファイル） | NDF の statusline（`ndf-statusline.sh`） | nd ランタイム（`readStatusFile`） | [`LocalSessionStatus`](design-detail-shared.md#セッションの状態の形localsessionstatus) の形。statusline は、ラッパーが子へ渡す環境変数（共有ディレクトリ・ラッパーの ID・effort・アカウントの表示名）があるときだけ書き、無ければ書かない。`updated_at` のほかが変わったときか、60 秒ごとに上書きする。会話の中身・メールアドレス・作業ディレクトリのフルパスを書かない。4 KB まで。`relay: false` のラッパーの子でも書いてよい（nd ランタイムが読まない） | 書かずに続ける（statusline の表示は変えない） | 無ければ画面に status を出さない。知らない項目は落とす |
| `ndf relay run --no-relay`（と conductor のラッパーの同じ引数） | 利用者 | ラッパー | セッションファイルに `"relay": false` を書く。セッションファイル自体は書く（`nd-runtime status` で「送らない」と見せるため） | — | 指定しなければ今と同じ |
| 開発コンテナでの設定のディレクトリの `projects` | ラッパー | Claude Code・収集コンテナ | `NDF_RELAY_CONTAINER_ID` があり、包む Claude Code の `<config_dir>/projects` が無いとき、ラッパーは `$NDF_RELAY_EXPORT_DIR/accounts/<アカウント>/projects` を作ってリンクを張ってから Claude Code を起こす。すでにある（実のディレクトリかリンク）ときは触らない | 標準エラーに、開発コンテナの設置の手順をもう一度打つ案内を 1 回出し、Claude Code は起こす | ホストでは何もしない |
| アカウントを替えたときの会話の写し | ラッパー（relay のアカウントの切り替え） | nd ランタイム（`continuesFrom`） | 会話を別のアカウントの `projects` へ写して続けるときは、元の会話ログのバイト列を変えずに写す（頭が同じなら、nd ランタイムは同じ会話ログの続きとして送る） | — | 写し方が変われば、画面に写した分が 2 回出る |

`listSessions` が `*.status.json` を読まないのは、同じ `sessions/` に 2 種類のファイルを置くためである。ラッパーの ID の形（`^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`）は `.status` で終わる名前を作れるので、ラッパーの ID は `.status` で終わらないことを契約に含める（未確認: ai-plugins のレーンで決まる）。

statusline の入力の項目は、NDF 11.4.1 の `ndf-statusline.sh` が読む項目（`model.id`・`model.display_name`・`context_window.context_window_size`・`context_window.total_input_tokens`・`cost.total_cost_usd`・`rate_limits.five_hour.used_percentage`・`rate_limits.seven_day.used_percentage`・`version`・`workspace.current_dir`・`session_id`・`transcript_path`）で確認した。relay のアカウントは `CLAUDE_CONFIG_DIR` を `~/.claude/ndf/accounts/<アカウント>` にし、アカウントの `projects` は `~/.claude/projects` へのリンクか、アカウントだけの実のディレクトリであることを、この環境の relay で確認した。effort とアカウントの表示名を子へ渡す環境変数の名前は、ai-plugins のレーンで決まる（未確認）。

## 端末キーの保管庫

満たす決定: 決定 2・9、受け入れ条件 6・8

分け方の理由: 保管庫ごとの違いを `keystore.ts` の 1 か所に閉じ込め、ほかの部分は署名器（バイト列を受けて 64 バイトの署名を返す関数）だけを見る。どの保管庫も子プロセスで呼び、ネイティブの addon を使わない（決定 9）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `detectKeyStore` | `apps/nd-runtime/src/keystore.ts` | 新設 | `(platform: NodeJS.Platform, probe: KeyStoreProbe) => Promise<"secure_enclave" \| "tpm" \| "file">` | macOS で Apple Silicon かつヘルパーをビルドできれば `secure_enclave`、Linux で WSL2 でなく `/dev/tpmrm0` を読み書きでき `openssl` の `tpm2` のプロバイダが読み込めれば `tpm`、ほかは `file` を返す |
| `buildHelper` | 同上 | 新設 | `(dir: string, source: string) => Promise<string \| null>` | Swift のソースを状態ディレクトリへ書き、`swiftc` でビルドし、実行ファイルのパスを返す。`swiftc` が無いかビルドに失敗すれば `null` |
| `createDeviceKey` | 同上 | 新設 | `(store: KeyStoreKind, dir: string) => Promise<JWK>` | 保管庫ごとに P-256 のキーを作り、公開鍵の JWK を返す。`secure_enclave` はヘルパーの `create`（包まれたキーを 0600 のファイルへ）、`tpm` は `openssl genpkey -provider tpm2`（TPM のキーのファイルを 0600 で）、`file` は WebCrypto で作った秘密鍵を JWK で 0600 のファイルへ |
| `loadSigner` | 同上 | 新設 | `(store: KeyStoreKind, dir: string) => (data: Uint8Array) => Promise<Uint8Array>` | 保管庫ごとの署名器を返す。どの署名器も、受けたバイト列（JWS の署名入力）の SHA-256 に P-256 の ECDSA で署名する（ES256）。`secure_enclave` はヘルパーの `sign`（`signature(for:)` が SHA-256 を掛け、r と s の 64 バイトを返す）。`tpm` は、nd ランタイムが受けたバイト列の SHA-256（32 バイト）を求め、それを `openssl pkeyutl -provider tpm2 -provider default -sign -pkeyopt digest:sha256` の入力に渡し、返った DER を `derToRaw` で直す。`file` は WebCrypto の ECDSA（`{ name: "ECDSA", hash: "SHA-256" }`） |
| `derToRaw` | 同上 | 新設 | `(der: Uint8Array) => Uint8Array` | ECDSA の DER の署名を r と s を 32 バイトずつ並べた 64 バイトに直す |

`openssl pkeyutl -sign` は、ECDSA の入力を要約値として扱い、自分では SHA-256 を掛けない。JWS の署名入力をそのまま渡すと、ES256 の署名にならない（OpenSSL の版によって、先頭を切り詰めて署名するか、入力の長さで失敗する）。そのため `tpm` の署名器は、SHA-256 を nd ランタイムが求めてから渡す。偽の実行ファイルを使う単体テストではこの誤りを見つけられないので、TPM を使える Linux の実機で作った proof を `verifyDpopRequest` が通すことを、完了判定の手動の確認で見る（実装計画の完了の定義）

Swift のヘルパー（`helpers/se-helper.swift`）は、標準入出力だけで話す 3 つのサブコマンドを持つ。`create` は `SecureEnclave.P256.Signing.PrivateKey` を `AfterFirstUnlockThisDeviceOnly` のアクセス制御で作り、包まれたキー（`dataRepresentation`）を指定のファイルへ 0600 で書き、公開鍵を出す。`public` は包まれたキーから公開鍵を出す。`sign` は標準入力のバイト列に署名し、`rawRepresentation`（64 バイト）を出す。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `buildHelper` | `swiftc` が無い・ビルドの失敗 | Xcode のコマンドラインツールが無い | 子プロセスの終了コード | 既定値で続ける（`null`。保管庫は `file`） | `init` が「Secure Enclave を使えないので、端末キーをファイルに置きます」と理由を出す | ツールを入れて `init --new-key` から登録し直せば保管庫を使える |
| `createDeviceKey` | 保管庫でキーを作れない | ヘルパーの署名の条件・TPM の権限 | 子プロセスの終了コード | 既定値で続ける（`file` で作り直す） | 同上 | 同上 |
| `loadSigner` の署名器 | 署名できない | 画面のロックの前の起動・TPM の障害・キーのファイルが消えた | 子プロセスの終了コード | 呼び出し元へ投げる | `run` のログに「端末キーで署名できません」。終了コード 1（常駐サービスが起こし直す） | ログインの後か障害の後に自動で戻る。キーが消えていれば登録し直す |

### 単体テストの観点

`apps/nd-runtime/test/keystore.test.ts` に置く。子プロセスは偽の実行ファイルで差し替え、Secure Enclave と TPM の実機での動きは完了判定の手動の確認で見る。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `detectKeyStore` | macOS の Apple Silicon でヘルパーがあれば `secure_enclave`、Linux で `/dev/tpmrm0` と `tpm2` のプロバイダがあれば `tpm` | WSL2 は TPM の有無を見ずに `file` | Intel の Mac・`swiftc` が無い・TPM の権限が無いと `file` |
| `createDeviceKey`・`loadSigner` | `file` の署名器で作った proof を `verifyDpopRequest` が通す。キーのファイルが 0600。`tpm` の署名器が偽の `openssl` に渡す入力が、署名入力の SHA-256 の 32 バイトで、引数に `-pkeyopt digest:sha256` がある（偽の `openssl` は渡された 32 バイトにテスト用の鍵で署名した DER を返し、その proof を `verifyDpopRequest` が通す） | — | 偽のヘルパーが失敗すると投げる |
| `derToRaw` | 既知の DER の署名が r と s の 64 バイトになる | r か s の先頭が 0 で 31 バイト・符号の 0 で 33 バイト | 形の違う DER で投げる |

