# サーバーの詳細設計（#399）

入口は [design-detail.md](design-detail.md)、設計は [design.md](design.md) にある。受け入れ条件の番号は [requirements.md](requirements.md) のもの、決定 1〜14 は設計書のもの、決定 200〜221 と不変条件 I30〜I35 は [remote.md](../../docs/design/remote.md) のものである。

この文書は、API の関数（`apps/api/`）とスタック（`infra/`）の部品を持つ。手元のマシンのモジュール（登録・照合・ハートビート・WebSocket の接続・版の照合・要求の数の上限）、手元の会話のモジュール（チャンクとセッションの状態の受け取り・読み出し・保存の量の上限）、定期ジョブ（登録を解除したマシンと、消した利用者の分の削除）、スタックである。スキーマの正本と DPoP の部品は [design-detail-shared.md](design-detail-shared.md) にあり、ここには写さない。

## 手元のマシンのモジュール

満たす決定: 決定 1・3・5・7・11 と、量の上限・版の食い違い・置き場と一時停止の決定（設計書の決定の記録）、受け入れ条件 1・5・6

分け方の理由: [design-detail.md のモジュールマップ](design-detail.md#モジュールマップ) の分け方の理由のとおり。#7 は、このモジュールに `machine.lane_claims.create` とレーンの扱いとチームへの結び付けを足す。版の照合（`version.ts`）と量の上限の判定（`limits.ts`）は、行を読み書きしない関数として別のファイルに置き、境界の値を単体テストで確認する。照合の順は「経路 → 版 → token と proof → 要求の数 → 本文の形 → 経路ごとの処理（保存の量を含む）」に固定する。版を token の照合より先に見るのは、古い nd ランタイムの要求の形を読まずに 426 を返すためで、最小の版は秘密ではないので照合の前に返してよい。要求の数を token の照合の後に見るのは、数をマシンの行に持ち、マシンの行は照合で読むためである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createMachineHandlers` | `apps/api/src/modules/machines/index.ts` | 新設 | `(deps: MachineDeps) => Readonly<Record<string, Handler>>` | `machines.create`・`list`・`delete`・`machine_downloads.list` のハンドラーの表を組む |
| `createMachineHandler` | 同上 | 新設 | `(deps: MachineDeps, local: LocalMachineRoutes) => (event: HttpEvent) => Promise<HttpResponse>` | エンドポイント `machine` の要求を、経路・版（`checkRuntimeVersion`）・token と proof（`authenticateMachine`）・要求の数（`judgeRequestRate`）・本文の形の順に照合し、経路ごとの処理へ渡し、応答と操作の記録を書く。経路 `local_messages/create` では、`local.messagesCreate` が返した書き込みを `commitMachineRequest` の `also` に、返したマシンの行の列（保存した量）を `extra` に渡し、マシンの行の照合の書き込みと 1 回のトランザクションで確定させる。どの経路の照合の書き込みにも、`judgeRequestRate` が返した要求の数の列を重ねる |
| `machinesCreateHandler` | `registry.ts` | 新設 | `Handler` | 呼んだ人を持ち主にしてマシンの行（登録待ち）を作り、token と登録のコマンドを返す。チームの席も役割も見ない（remote.md の決定 218）。持ち主のマシンの数の行を読み、登録を解除していないマシンが上限（`limits.maxMachinesPerUser`）に達していれば、書かずに要素の 409 `machine_limit_reached` を返す |
| `machinesListHandler` | 同上 | 新設 | `Handler` | 主体が人のログインなら本人、委任なら委任した人を持ち主とし、`localReadAllowed` が偽なら空の一覧を返す（I30）。持ち主のパーティションの `MACHINE#` の行を問い合わせ、登録を解除していないマシンを返し、行ごとに `machineView` で状態・一時停止・量の上限の状態・版の古さ・置き場の一覧を導く |
| `machinesDeleteHandler` | 同上 | 新設 | `Handler` | 呼んだ人のマシンのときだけ、`buildRetire` の書き込みを 1 回で行い、その後に WebSocket の接続を切る（`DeleteConnection`。失敗はログに残して続ける） |
| `machineDownloadsListHandler` | 同上 | 新設 | `Handler` | 環境変数の配布物の URL・SHA-256・API の URL を返す |
| `authenticateMachine` | `machine-auth.ts` | 新設 | `(input: MachineRequestInput, deps: MachineDeps) => Promise<MachineAuth>` | token から持ち主とマシンの ID を読み、マシンの行を `readMachine` で読み、`verifyDpopRequest` で照合し、`DpopPort` をマシンの行と持ち主の操作の記録で満たす。HTTP の要求と WebSocket の `$connect` の両方から呼ぶ |
| `suspendMachine` | 同上 | 新設 | `(db: Db, key: RowKey, expectedVersion: number, nowMs: number) => Promise<boolean>` | 状態を「止めた」（理由 `token_reused`）にする条件付きの書き込み。条件に外れたら `false` |
| `heartbeatsCreate` | `heartbeats.ts` | 新設 | `(auth: MachineAuthOk, body: unknown, deps: MachineDeps, local: LocalMachineRoutes) => Promise<MachineReply>` | 照合の書き込みに、状態・版・最後のハートビートの時刻・キーの保存先・収集コンテナの状態（`collector_state`）・一時停止（`paused`）・置き場の一覧（`places`。`mergePlaces` で前の値と合わせる）・token の差し替えを重ねる。`local.buildSessionWrites` が返した手元の会話の行の書き込みと、`local.buildStatusWrites` が返したセッションの状態の行の書き込みを `commitMachineRequest` の `also` に渡し、同じトランザクションで書く。`paused` が真のハートビートは `sessions` と `statuses` が空で `places` を持たない（違えば 400）。`places` が無いハートビート（一時停止の間と、収集コンテナを使えなかった回）では、`mergePlaces` が前の値を保つ。応答に `local.intervalFor` の値と `socket_url` を入れ、登録待ちからの最初の応答には `owner_name` を入れる |
| `socketConnect` | `socket.ts` | 新設 | `(input: SocketConnectInput, deps: MachineDeps) => Promise<{ status: 200 \| 401 \| 409 \| 426 \| 429 \| 503 }>` | ヘッダ `ND-Runtime-Version` を `checkRuntimeVersion` で照合し、`authenticateMachine` で照合し、`judgeRequestRate` で要求の数を照合し、`jti` だけを記す照合の書き込み（token の差し替えとサーバーの nonce の前進をしない）と、接続の行の上書きを 1 回で行う |
| `readMachine` | `rows.ts` | 新設 | `(db: Db, userId: Id<"usr">, machineId: Id<"mch">) => Promise<MachineRow \| null>` | マシンの行を強整合で 1 回読む |
| `commitMachineRequest` | 同上 | 新設 | `(db: Db, row: MachineRow, accept: DpopAccept, extra: MachineRowPatch, also?: readonly TransactItem[]) => Promise<"ok" \| "conflict">` | 版と token の組と状態を条件に、`jti`・サーバーの nonce・token の差し替え・経路ごとの列を 1 回で書く（machine.md の書き込みの状態の条件の表）。`also` があれば同じトランザクションに足す |
| `buildRegister` | 同上 | 新設 | `(input: RegisterInput) => readonly TransactItem[]` | マシンの行（登録待ち）を「無いときだけ作る」書き込みと、持ち主のマシンの数の行（`USER#<持ち主>` / `MACHINE_COUNT`）の `active` を 1 足す書き込み（行が無ければ 0 から。条件は `active` が上限より小さいこと）にする |
| `buildRetire` | 同上 | 新設 | `(row: MachineRow, kind: "no_longer_used" \| "compromised" \| "owner_deleted", nowMs: number) => readonly TransactItem[]` | 状態を「登録解除」にし、削除待ちのフラグを作り、接続の行を消し、持ち主のマシンの数の行の `active` を 1 引く書き込みにする（マシンの行の版を条件にする）。`owner_deleted` は定期ジョブが利用者を消したときに使う |
| `checkRuntimeVersion` | `version.ts` | 新設 | `(header: string \| undefined, minVersion: SemVer) => { ok: true; version: SemVer } \| { ok: false; minVersion: SemVer }` | ヘッダ `ND-Runtime-Version` の値を semver（`MAJOR.MINOR.PATCH`。前リリースの印を含んでよい）として読み、最小の版以上なら通す。無い・読めない・下回るときは最小の版を返す。行を読み書きしない |
| `judgeRequestRate` | `limits.ts` | 新設 | `(row: MachineRow, nowMs: number, limitPerMinute: number) => { ok: true; patch: RatePatch } \| { ok: false; retryAfterSeconds: number }` | マシンの行の要求の数の窓（UTC の分の頭のミリ秒 `rate_window_start` と、その分に受けた要求の数 `rate_window_count`）を読み、同じ分で数が上限に達していれば拒み、次の分の頭までの秒（1〜60）を返す。通すときは、同じ分なら数に 1 を足し、分が替わっていれば窓を今の分にして数を 1 にする列を返す。行を読み書きしない |
| `machineView` | `limits.ts` | 新設 | `(row: MachineRow, limits: LocalLimits, nowMs: number) => MachineListRow` | `machines.list` の 1 行を作る。状態（600 秒の判定）・`paused`・`quota_state`（`storage_full`・`requests_limited`・`none`）・`stored_bytes_30d`・`max_stored_bytes`・`runtime_outdated`（`runtime_version` が最小の版より古いか）と `min_runtime_version`・`places` を返す（名前は [design-detail-shared.md](design-detail-shared.md#関数の仕様) の `machines.list` の行）。`quota_state` は、30 日の保存した量が上限以上なら `storage_full`、今の分の要求の数が上限に達していれば `requests_limited` |
| `mergePlaces` | `heartbeats.ts` | 新設 | `(prev: readonly PlaceRecord[], reported: readonly ReportedPlace[] \| undefined, nowMs: number) => readonly PlaceRecord[]` | ハートビートの置き場の一覧（コンテナの ID・名前・状態 `running`・`stopped`・`removed`）を前の値に重ねる。報告にあれば状態と名前と `last_seen_at` を書き、報告に無い前の置き場は `removed` にする（`removed_at` を残す）。`removed` から 30 日を過ぎた置き場と、33 個目からの古い置き場を落とす。`reported` が無い（収集コンテナが動いていない・Docker が使えない）ときは前の値をそのまま返す。ホスト（`host`）は持たない |
| `localLimitsOf` | `limits.ts` | 新設 | `(env: Readonly<Record<string, string \| undefined>>) => LocalLimits` | 環境変数 `LOCAL_MAX_STORED_BYTES`・`LOCAL_MAX_REQUESTS_PER_MINUTE`・`LOCAL_MAX_MACHINES_PER_USER`・`ND_RUNTIME_MIN_VERSION` を読み、無ければスキーマの正本の既定を使う。読めない値は起動で投げる |
| `createApiHandler` | `apps/api/src/entries/api-fn.ts` | 変更 | 変えない | 責務を足す: `rawPath` の頭が `/v1/machine/` なら `readHttpCall` を通さずに `deps.machine` へ渡す。ほかの経路は今のとおり |
| `defaultApiDeps` | 同上 | 変更 | 変えない | 責務を足す: `createMachineHandlers` と `createLocalHandlers` をハンドラーの表へ、`localTargetOf` を `ScopeReader` の `projectOfTarget` へ、`createMachineHandler` を `machine` へ入れる |
| `createSocketHandler` | `apps/api/src/entries/machine-socket-fn.ts` | 新設 | `(deps: MachineDeps) => (event: WebSocketEvent) => Promise<{ statusCode: number }>` | 経路のキーが `$connect` なら `socketConnect` を呼び（ヘッダは `event.headers` から読む）、`$default`（ping）なら何もせずに 200 を返す |

決めたことと理由:

- 登録の token の形は `ndfm_<利用者>.<マシン>.<秘密>` にする。token の頭から持ち主とマシンの ID を読み、マシンの行を 1 回で引ける
- 登録のコマンドは `node nd-runtime.mjs register --api <API の URL>` の形にし、token は標準入力で渡す。配布キーの公開鍵と起点の世代は #7 が足す
- 止めたキーの全マシンの行（machine.md の `MACHINEKEY#`）と 409 `machine_key_retired` は #7 に残す。この課題で止まったマシンは、登録を解除し、キーを作り直して登録し直す（`init --new-key`）。同じキーで登録し直せる隙は、#7 が入るまで残る（設計書の「影響と危険」）
- 検証の失敗と止めたことの通知は、通知の仕組み（`notices`）がまだ無いので、持ち主の操作の記録へ残す。通知の仕組みができた後に、持ち主の通知先へ足す
- `machines.delete` は `removal_kind` を受ける。`compromised` の扱いのうち止めたキーの行は #7 が足す
- `$connect` は応答で新しい token とサーバーの nonce を返せないので、token の差し替えとサーバーの nonce の前進をしない。`jti` は記す。nd ランタイムは直近 600 秒に送る要求を 301 本までに抑えており（[design-detail-nd-runtime.md の「nd ランタイム」](design-detail-nd-runtime.md#nd-ランタイム) の「起動のとき」）、`$connect` もこの 301 本に数える
- 接続の行は `$connect` のたびに上書きする。nd ランタイムは 1 台で 1 本しかつながないので、前の接続の行は新しい接続で置き換わる
- チームの席と役割は見ない。マシンをチームへ結ぶ形と、結んだマシンの席の条件は #7 が決める（remote.md の決定 218）
- 版の食い違い: nd ランタイムはどの要求（`$connect` を含む）にもヘッダ `ND-Runtime-Version` を載せる。サーバーは最小の版（`ND_RUNTIME_MIN_VERSION`）だけを持ち、上限は持たない（同じ反映の配布物より新しい nd ランタイムは来ない）。下回る要求は、token と proof を照合する前に 426 で返し、何も書かない。本文は `{ "type": "about:blank", "status": 426, "reason": "runtime_outdated", "min_version": "<版>" }`、ヘッダは `ND-Runtime-Min-Version`。最小の版の既定はスキーマの正本の定数 `ND_RUNTIME_MIN_VERSION` で、反映のたびの nd ランタイムの版にしない。nd ランタイムとの形の互換を外す変更を入れるときだけ、その変更と同じ PR で人が上げる。設置する人は設置の設定の `local.min_runtime_version` で上げられる（下げると、互換を外した古い nd ランタイムを受けてしまうので、既定より下げられない形にする）
- `machines.list` の `runtime_outdated` は、最後のハートビートで受けた `runtime_version` と最小の版を読むときに比べて導く。426 で拒んだことは書かない（拒んだ要求は照合の前なので、マシンの行を書けない）
- 要求の数の上限: マシンごとに UTC の 1 分ごとの固定の窓で、受けた要求（`$connect` を含む）を数える。数はマシンの行の列に持ち、照合の書き込み（`commitMachineRequest`。`$connect` は `jti` だけを記す書き込み）に重ねるので、要求ごとの書き込みは増えない。nd ランタイムは要求の間を 2 秒以上空けるので、正規の動きでは 1 分に 30 本までで、上限の 120 本には届かない。超えた要求は 429 と `Retry-After`（次の分の頭までの秒）で返し、何も書かない（`jti` も記さない。サーバーの nonce を進めていないので、待った後の要求は同じ nonce で通る。拒んだ要求を後から送り直されても、次に受けた要求でサーバーの nonce が進んだ後は 10 の行で拒まれる）。拒んだ要求は数に入れないので、拒むたびの書き込みは無い
- machine.md の 11 の行（600 秒に `jti` 450 個）は、要求の数の上限より先に当たる。1 分に 120 本を 4 分続けると 11 の行でマシンが止まる。要求の数の上限は、11 の行に当たる手前の短い山（1 分に 60〜120 本）を止める役で、止めるかどうかの判定は 11 の行のまま変えない
- マシンの数の上限: 持ち主ごとに、登録を解除していないマシン（登録待ちを含む）を 10 台までにする。数は持ち主のパーティションの数の行 `MACHINE_COUNT` の `active` に持ち、`buildRegister` が条件つきで足し、`buildRetire` が引く。超えたら要素の 409 `machine_limit_reached`（時間がたっても解けないので 429 にしない。`keepsAccess` の理由）。登録待ちのまま使わないマシンも数に入るので、R14 の一覧から登録を解除して枠を空ける
- 一時停止: `paused` が真のハートビートでは、マシンの行の `paused` を真にし、手元の会話の行とセッションの状態の行を書かず、`places` を前の値のまま保つ（それまでに受けた会話は消さず、一覧に出し続ける）。偽のハートビートで戻す。一時停止の間も、ハートビートで `online` を保つ
- 置き場: 置き場の一覧はマシンの行の `places` に持つ（収集コンテナが見たコンテナの ID・名前・状態・最後に見た時刻・消えた時刻）。手元の会話の行の置き場は、その会話のセッションファイルのコンテナの ID と名前（`buildSessionWrites`）で、表示のための情報であり認可に使わない（設計書の決定 13）。1 つの置き場の下の手元の会話の数を決め打ちしない

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `machinesCreateHandler` | フィンガープリントの形が違う | 写し間違い | 入力の形の検査 | 呼び出し元へ返す | 400 と入力欄の誤り | 入れ直す |
| `machinesDeleteHandler` | 無いマシン・ほかの人のマシン・すでに登録解除した | 2 回目の要求・持ち主でない | 持ち主のパーティションの行と `state` | 呼び出し元へ返す | 404 `not_found` | 無し |
| `machinesDeleteHandler` | 接続を切る要求の失敗 | 接続がもう無い・API Gateway の障害 | 管理 API の応答 | 既定値で続ける（ログの debug か warn） | 無し（登録解除は確定済み） | 接続は 2 時間で切れ、`$connect` は 2 の行で拒まれる |
| `authenticateMachine` | 判定テーブルの拒む行 | token・proof の誤り | `verifyDpopRequest` | 呼び出し元へ返す | 401 と理由。10 の行は `DPoP-Nonce` のヘッダに今のサーバーの nonce | 10 の行は送り直せる |
| `socketConnect` | 照合で拒む | token・proof・nonce の誤り | `authenticateMachine` | 呼び出し元へ返す | 接続を 401 で拒む（ヘッダで nonce を返せない） | nd ランタイムが次の HTTP の応答の後につなぎ直す |
| `socketConnect` | 照合の書き込みが条件に外れる | 同じマシンの HTTP の要求が先に書いた | DynamoDB の条件 | 呼び出し元へ返す | 409 で接続を拒む | nd ランタイムが待ってつなぎ直す |
| `createMachineHandler` | 本文が JSON でない・形が違う | 不正な送信 | 形の検査（照合の後） | 呼び出し元へ返す | 400 | nd ランタイムは送り直さず、ログに種類だけを書く |
| `createMachineHandler` | 知らない経路・POST でない | 誤った要求 | 経路の表 | 呼び出し元へ返す | 404・405 | 無し |
| `commitMachineRequest` | 条件に外れる | 同じマシンの別の要求が先に書いた | DynamoDB の条件 | 呼び出し元へ返す | 409 `token_conflict`（machine.md の決定 163） | nd ランタイムは待ってから同じ token で送り直す |
| `heartbeatsCreate` | 手元の会話の行の書き込みの障害 | DynamoDB の障害 | 書き込み | 止める（照合の書き込みと同じトランザクションなので、どちらも書かれない） | 503 | nd ランタイムが同じ token で次のハートビートを送る |
| `commitMachineRequest`（`also` つき） | トランザクションが取り消される | マシンの行の条件（状態・版・token の組）か、手元の会話の行の条件（版・行が無いこと）に外れた | DynamoDB の取り消しの理由（項目ごと） | 呼び出し元へ返す。マシンの行の条件で外れたときは行を読み直し、登録解除か止めた状態なら判定テーブルの 2 の行の 401、そうでなければ 409 `token_conflict`。手元の会話の行の条件で外れたときは 409 `token_conflict` | 401 か 409 | 401 は止める。409 は nd ランタイムが送り直す（チャンクの 2 回目は `duplicate` か `offset_gap`） |
| `machinesCreateHandler` | マシンの数が上限に達している | 登録を解除していないマシンが 10 台ある | `buildRegister` の数の行の条件 | 呼び出し元へ返す | 要素の 409 `machine_limit_reached`。R14 は「登録できるマシンは 10 台までです。使わないマシンの登録を解除してください」 | 登録を解除してから登録し直す |
| `createMachineHandler`・`socketConnect` | 版が古い・ヘッダが無い・読めない | 古い nd ランタイム | `checkRuntimeVersion`（照合の前） | 呼び出し元へ返す（何も書かない） | 426 `runtime_outdated` と `min_version`。`$connect` は 426 で接続を拒む | nd ランタイムは送るのを止め、`nd-runtime status` と画面に更新を促す。更新した後に送り直す |
| `createMachineHandler`・`socketConnect` | 要求の数が上限に達している | 暴走した nd ランタイム・乗っ取られたマシン | `judgeRequestRate`（照合の後） | 呼び出し元へ返す（何も書かない） | 429 `request_limit` と `Retry-After` | nd ランタイムは `Retry-After` の秒だけ待って送る。会話は手元の会話ログにあるので欠けない |
| `heartbeatsCreate` | `paused` が真で `sessions` か `statuses` が空でないか、`places` を持つ | nd ランタイムの誤り | 本文の形の検査 | 呼び出し元へ返す | 400 | nd ランタイムは送り直さず、ログに種類だけを書く |
| `localLimitsOf` | 環境変数が数でない・版が semver でない・最小の版が既定より低い | スタックの誤り | 関数の起動のとき | 止める（投げる） | 503（関数が起きない） | 設置の設定を直して反映し直す（設置の設定の形の検査で先に止まるので、ふつうは起きない） |
| `createApiHandler`・`createSocketHandler` | 中の処理が投げる | 想定の外の障害 | `try` | 止める | 503（今の `unavailable()`） | nd ランタイムが送り直す・つなぎ直す |

### 内部のデータと定数

列の名前と型の唯一の保存先は `packages/contracts/src/rows/local.ts` と `settings.ts` である（[design-detail-shared.md](design-detail-shared.md)）。このモジュールが足す列と値は次のとおりである。

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| マシンの行に足す列 | 型 | `rows/local.ts` の `machineRow` | `paused`（真偽。最後のハートビートの値。無ければ偽）・`places`（置き場の並び。要素は `container_id`・`container_name`・`state`（`running`・`stopped`・`removed`）・`last_seen_at`・`removed_at`。32 個まで。ホストは持たない）・`rate_window_start`（UTC の分の頭のミリ秒）・`rate_window_count`（その分に受けた要求の数）・`stored_bytes_by_day`（UTC の日付 `YYYY-MM-DD` から、その日に受けたチャンクの本文のバイト数への写像。31 個まで。手元の会話のモジュールが書く）・`status_keys`（セッションの状態の行のキー `<コンテナの ID>#<ラッパーの ID>` から、その行を最後に書いた時刻のミリ秒への写像。`LOCAL_STATUS_ROWS_MAX`（256）個まで。満ちたら最も前に書いたキーから入れ替える。手元の会話のモジュールが書く）。`removal_kind` に `owner_deleted` を足す |
| マシンの数の行の列 | 型 | `rows/local.ts` の `machineCountRow`（キー `USER#<持ち主>` / `MACHINE_COUNT`） | `user_id`・`active`（登録を解除していないマシンの数。0 以上） |
| `LocalLimits` | 型 | `apps/api/src/modules/machines/limits.ts` | `maxStoredBytes`・`maxRequestsPerMinute`・`maxMachinesPerUser`・`minRuntimeVersion` |
| `LOCAL_LIMIT_DEFAULTS` | 定数 | `packages/contracts/src/settings.ts` | 保存の量 1,073,741,824 バイト（1 GB。マシンごと、30 日の窓）・要求 120 本（マシンごと、1 分）・マシン 10 台（利用者ごと） |
| `ND_RUNTIME_MIN_VERSION` | 定数 | `packages/contracts/src/operations/machine-endpoint.ts` | この課題の最初の nd ランタイムの版（`apps/nd-runtime/package.json` の版と同じ値で始め、互換を外す変更のときだけ人が上げる） |
| `LOCAL_MAX_STORED_BYTES`・`LOCAL_MAX_REQUESTS_PER_MINUTE`・`LOCAL_MAX_MACHINES_PER_USER`・`ND_RUNTIME_MIN_VERSION` | 設定値 | API の関数と WebSocket の関数の環境変数（スタックが設置の設定の `local` から入れる） | 上の既定 |
| `RUNTIME_VERSION_HEADER` | 定数 | `machine-endpoint.ts` | `ND-Runtime-Version`（要求）。応答の最小の版は `ND-Runtime-Min-Version` |
| `PLACES_MAX` | 定数 | `heartbeats.ts` | 32 |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じマシンの 2 つの要求（HTTP と `$connect` を含む） | マシンの行 | `commitMachineRequest` の版と token の組の条件 | 負けた側は 409。nd ランタイムは要求を 1 本ずつ送り、`$connect` も同じ順番に並べるので、正規の動きでは起きない |
| nd ランタイムのリクエストと `machines.delete` | マシンの行 | 登録解除の書き込みも版を条件にする。チャンクとハートビートの手元の会話の行の書き込みは、マシンの行の状態・版を条件にした照合の書き込みと同じトランザクションで行う | 登録を解除した後の要求は 2 の行で 401。照合を通った後に登録を解除された要求は、トランザクションが取り消され、手元の会話の行もチャンクの行も書かない。そのため、削除待ちのフラグを消した後に会話の行が作り直されることは無い |
| 同じ持ち主の 2 つの `machines.create` | マシンの数の行 | 数の行の `active` の条件（上限より小さい）と足す書き込みを、マシンの行を作る書き込みと 1 回のトランザクションで行う | 上限の 1 つ手前で並んだ 2 つは、片方が 409 `machine_limit_reached` になる |
| `machines.create` と `machines.delete`（同じ持ち主） | マシンの数の行 | どちらも数の行を足す・引く更新式で書き、`machines.delete` はマシンの行の版を条件にする | 引く書き込みは条件を持たないので負けない。数が負にならないのは、登録解除は登録したマシンにだけ 1 回できるため |
| 要求の数の窓 | マシンの行の `rate_window_*` | `commitMachineRequest` の版の条件 | nd ランタイムは 1 本ずつ送るので並ばない。並んだときは負けた側が 409 `token_conflict` になり、数は勝った側の分だけ進む |
| `$connect` と `machines.delete` | 接続の行 | 接続の行の上書きは、マシンの行の照合の書き込みと同じトランザクションで行い、マシンの行の状態を条件にする | 登録を解除した後の `$connect` は 2 の行で拒まれ、接続の行を作らない |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `createMachineHandler`・`createSocketHandler` | 経路・マシンの ID・判定の行の番号・結果の状態・受けたチャンクの長さ | ログの info。401 は warn | token・proof・本文・会話ログのパス・接続 ID |
| `createMachineHandler`・`createSocketHandler` | 入口「手元のマシン」・操作の名前・件数（要求 1 回に 1 件） | 操作の記録（`db-audit` の持ち主の記録 `USER#<持ち主>`。保存期間は api.md の既定 1 年） | 本文・token |
| `authenticateMachine` | 止めたこと・理由 `token_reused` | ログの warn と持ち主の操作の記録 | 同上 |
| `createMachineHandler`・`createSocketHandler` | 426 の数（受けた版と最小の版）・429 の数（`request_limit`・`storage_limit` の別とマシンの ID） | ログの warn（426 は照合の前なのでマシンの ID を出さない）。操作の記録には書かない（照合の前の 426 は主体が決まらない。429 は記録の書き込みを増やさないため） | token・本文 |

429 を記録に書かないのは、拒むたびの書き込みを増やさないためである。上限に当たり続けていることは、ログの warn と `machines.list` の `quota_state` で分かる。

nd ランタイムのリクエストは、変化が無くても 1 回ごとに操作の記録へ 1 件を書く。読み取りを含むすべての要求を記録に残すと決めている（MVV の Value 4、overview.md の I9）ためである。見ていない間は 60 秒に 1 件ほどになる（設計書の決定 11）。

### 既存の部品の再利用

| 新設する関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `createMachineHandler` | `readHttpCall`・`writeHttpResponse`・`decodeHttpBody`（`packages/core/src/dispatch/http.ts`） | ファイルを読んだ | `writeHttpResponse` の problem の形と `decodeHttpBody` を使う。`readHttpCall` は本文を配列として読むので使えない |
| `machinesCreateHandler` | `newId`（`packages/core/src/ids.ts`）・委任の token の秘密の作り方・`machineToken`（`tokens.ts`） | ファイルを読んだ | ID は `newId("mch", clock)`。秘密の部分は委任の発行と同じ作り方（32 バイトの乱数の base64url） |
| `buildRegister`・`buildRetire`・`commitMachineRequest` | `conditional-write.ts` の `TransactItem`・条件 | 同上 | 使う |
| `authenticateMachine` | `authenticate`（`packages/core/src/auth/authenticate.ts`） | 同上 | 使えない（DPoP の入力を持たない）。照合は `verifyDpopRequest` を使う |
| `machinesDeleteHandler` | AWS SDK の API Gateway の管理 API のクライアント（`@aws-sdk/client-apigatewaymanagementapi`） | `apps/api/package.json` を読む（実装の最初に確認する） | 使う（未確認: 今の依存にあるか。無ければ足す） |
| `judgeRequestRate`・`buildRegister` | `conditional-write.ts` の更新式 `increment`（`from` つき） | ファイルを読んだ | 数の行の足し引きに使う |
| `machineView` の `quota_state` | `packages/core/src/usage-limit.ts` の `judgeUsage` | ファイルを読んだ | 使えない（チームの月の費用の判定で、マシンの保存の量と要求の数を持たない）。判定を行を読み書きしない関数に分ける形だけ倣う |
| `checkRuntimeVersion`・`machineView` の `runtime_outdated` | semver の比較 | npm の使う [node-semver](https://github.com/npm/node-semver)（`valid`・`compare`。2026-12-11 確認。`package-lock.json` に 7.8.6 が既にある）と、自前の小さな関数を比べた | node-semver を使う（`apps/api` の依存に足す）。自前の関数は SemVer 2.0.0 の前リリースの印の比べ・ビルドメタデータの扱いを書き直すことになり、`0.1.0+build.1` を読めないなどの抜けが出るため採らない。読めない版は `compareVersions` が `null` を返す形だけを自前に残す |
| `createMachineHandler` の 426・429 の本文 | `problemBody`（`packages/contracts/src/reasons.ts`） | ファイルを読んだ | 使えない（`strictObject` で `min_version` を持てず、理由のコードの並びに無い）。エンドポイント `machine` の誤りの形 `machineProblem` をスキーマの正本に置く（[design-detail-shared.md](design-detail-shared.md)） |

### 単体テストの観点

`apps/api/test/modules/machines.test.ts` と `apps/api/test/modules/machine-socket.test.ts` に置く。表は `apps/api/test/fake-store.ts` のフェイクのテーブルで持つ。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `machinesCreateHandler` | 持ち主のパーティションに登録待ちの行ができ、token が `machineToken` に合う。チームの席を持たない人でも呼べる | 冪等のキーの 2 回目は token が `null` | 委任からは 403 `human_only` |
| `machinesListHandler` | 呼んだ人のマシンだけが出る。フラグの立つ委任では委任した人のマシンが出る | 要求の検証を通った最後のハートビートから 600 秒ちょうどは `online`、601 秒で `offline`（remote.md の「マシンの状態」） | ほかの人のマシンが出ない。フラグの無い委任とオーガナイザー専用の委任では空の一覧 |
| `machinesDeleteHandler` | 登録を解除した後に削除待ちのフラグが立ち、接続の行が消え、接続を切る要求が出る | 接続の行が無いマシン | 2 回目は 404。ほかの人のマシンは 404 |
| `authenticateMachine` | 正しい proof で通る | — | ローテーション済みの token と正しい proof で「止めた」になり、次のリクエストが 401 `machine_suspended`。止めたことが持ち主の操作の記録に残る |
| `heartbeatsCreate` | 登録待ちから `online` へ移り、サーバーの nonce と差し替えた token と `owner_name` と `socket_url` を返し、手元の会話の行ができ、キーの保存先と収集コンテナの状態が行に残る。ホストと 2 つのコンテナのセッションファイルが、それぞれのコンテナの ID の手元の会話の行になる | 最初のハートビートで本文の公開鍵とフィンガープリントが合う | フィンガープリントが違えば 401 `dpop_invalid`。照合の後、書き込みの前に `machines.delete` を挟むと 401 `machine_deleted` になり、手元の会話の行が書かれない（チャンクの経路も同じく、チャンクの行と手元の会話の行が書かれない） |
| `socketConnect` | 正しい proof で接続の行ができ、`jti` が記され、サーバーの nonce と token は変わらない。要求の数が 1 進む | 2 回目の `$connect` で接続の行が新しい接続 ID に置き換わる | 登録を解除したマシン・古い nonce・偽の token で 401 になり、接続の行を作らない。ヘッダの版が古いと 426 で、マシンの行を読まない |
| `checkRuntimeVersion` | 最小の版と同じ版・新しい版が通る | `0.10.0` が `0.9.9` より新しい。`1.0.0-rc.1` が `1.0.0` より古い | ヘッダが無い・`1.0`・`v1.0.0` で拒み、最小の版を返す |
| `judgeRequestRate` | 同じ分の 1 本目から 120 本目まで通り、数が進む | 120 本目は通り、121 本目は拒む。分の頭ちょうどで窓が替わり 1 本目になる。分の頭の 1 ミリ秒前の `Retry-After` は 1 | 拒んだ要求で返す列が無い |
| `createMachineHandler`（照合の順） | — | — | 版の古い要求は、偽の token でも 426（401 にならない）。上限に達したマシンの要求は 429 で、マシンの行も操作の記録も書かれず、`jti` も記されない。待った後の同じ nonce の要求が通る |
| `machinesCreateHandler`（数） | 9 台のときに登録でき、数の行が 10 になる | 10 台のときは 409 `machine_limit_reached`。登録解除の後は登録できる。数の行が無い人の最初の登録で 1 になる | 上限の手前で並んだ 2 つの登録の片方だけが通る |
| `heartbeatsCreate`（一時停止・置き場） | `paused` が真でマシンの行の `paused` が真になり、手元の会話の行が書かれず、`places` が前の値のまま。偽で戻る | — | `paused` が真で `sessions` を持つか `places` を持つと 400 |
| `mergePlaces` | 報告のコンテナが `running`・`stopped` で残り、名前が変われば新しい名前になる | 報告から消えたコンテナが `removed` になり `removed_at` が付く。30 日ちょうどは残り、過ぎると落ちる。33 個目で最も古い `removed` から落ちる | 報告が無いときに前の値が変わらない |
| `machineView` | 状態・`paused`・版の古さが行の値から導かれる | 30 日の保存した量が上限ちょうどで `storage_full`。要求の数が上限ちょうどの分で `requests_limited`、次の分で `none` | 最小の版を上げると、前のハートビートの版のマシンが `runtime_outdated` になる |

## 手元の会話のモジュール

満たす決定: 決定 3・4・6・10・11・12・13・14・20 と、量の上限・セッションの状態・置き場の決定（設計書の決定の記録）、受け入れ条件 2・3・4・5・7、I30

分け方の理由: I30 の判定は `localReadAllowed` の 1 か所に置き、2 操作のハンドラーがどれもこれを呼ぶ。範囲が空の委任を手元の会話の外で拒む判定は、`core` の `requestReject` の 1 か所に置く（決定 6）。位置の判定は、行を読み書きしない `judgeOffset` に分け、組み合わせを単体テストで確認する。保存の量の数え方（`quota.ts`）も、行を読み書きしない関数に分ける。セッションの状態（`LocalSessionStatus`）は会話ログの外の小さなメタデータで、手元の会話の行と別の行に置く。手元の会話の行は、チャンクの受け取りが版を条件に書く行なので、状態の上書きをそこへ重ねると、状態だけが変わった要求でも版の競合が起きるためである。このモジュールは本文の中身を読まない。読むのはメタデータと、本文の長さと SHA-256 だけである（決定 4）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createLocalHandlers` | `apps/api/src/modules/local/index.ts` | 新設 | `(deps: LocalDeps) => Readonly<Record<string, Handler>>` | 2 操作のハンドラーの表を組む |
| `createLocalMachineRoutes` | 同上 | 新設 | `(deps: LocalDeps) => LocalMachineRoutes` | 手元のマシンのモジュールが照合の後に呼ぶ `messagesCreate`・`buildSessionWrites`・`buildStatusWrites`・`intervalFor`（`requestIntervalOf` に持ち主の ID と今の時刻を渡す）をまとめて返す。手元のマシンのモジュールは、どのルートの 2xx の応答にも、`intervalFor` が返した `request_interval_seconds` を入れる |
| `localTargetOf` | 同上 | 新設 | `(op: OperationDef) => Target \| null` | 2 操作の対象を `{ kind: "none" }` にする |
| `localReadAllowed` | `visibility.ts` | 新設 | `(principal: Principal, ownerId: Id<"usr">) => boolean` | 主体がそのマシンの会話を読めるかを、主体の種類ごとに決める（I30） |
| `localSessionsListHandler` | `reads.ts` | 新設 | `Handler` | 読めるマシンの手元の会話を返す。入力の `machine_id` があればそのマシンだけを読む。`container_id` と `session_id` が無ければ、マシンごとに本体の手元の会話の行（`readSessions`）とセッションの状態の行（`readStatuses`）を読む。両方があれば、その本体の行と、その下のサブエージェントの会話の行（`readSubagentSessions`）と、その状態の行だけを読む（決定 20）。行ごとに置き場（`place`。`{ kind, name }` で、`name` は行の `container_name`）と、マシンの行の `places` から導く置き場の状態 `place_state` と、セッションの状態（`status`・`status_received_at`。無ければ `null`）と、サブエージェントの印（`agent_id`・`parent_file_id`・`tool_use_id`。本体は `null`）を付けて返す。主体が人のログインなら `touchReadMark` を呼ぶ |
| `localMessagesListHandler` | 同上 | 新設 | `Handler` | マシンの行を読んで `localReadAllowed` へ渡し、読めれば、入力の `agent_id` があればそのサブエージェントの会話の、無ければ本体のチャンクの行を、`direction` の向きに 50 チャンクか本文の合計 4 MB の早い方まで読む。`newer` はカーソルの次から昇順に問い合わせ、`older` はカーソルの前から降順に問い合わせて、どちらも古い順に並べて返す。欠落範囲のマーカーには `gap_reason` を付ける。主体が人のログインなら `touchReadMark` を呼ぶ |
| `touchReadMark` | 同上 | 新設 | `(deps: LocalDeps, userId: Id<"usr">, nowMs: number) => Promise<void>` | 最終閲覧時刻の行を読み、保存した時刻が 10 秒より古いか行が無いときだけ、読んだ値を条件に今の時刻で上書きする（TTL は 1 日）。上書きの前の時刻が 30 秒より古いか行が無かったときは `wakeMachines` を呼ぶ。条件に外れた書き込みと障害は投げずにログの debug・warn に残す |
| `messagesCreate` | `accept.ts` | 新設 | `(auth: MachineAuthOk, body: unknown, deps: LocalDeps) => Promise<{ reply: MachineReply; writes: readonly TransactItem[]; machinePatch: StoredBytesPatch } \| { limited: { retryAfterSeconds: number } }>` | チャンクの並び（`chunkRequest`）の形を確認する。`judgeStorage` でマシンの 30 日の保存した量が上限に達していれば、何も書かずに `limited` を返す（手元のマシンのモジュールが 429 `storage_limit` と `Retry-After` にする）。並びに `statuses` があれば `buildStatusWrites` の書き込みを先に並びに入れる。チャンクごとに、メタデータと本文の長さ・SHA-256 を確認し、手元の会話の行と、その会話ログの ID の末尾の行（`readTail`）を読み、`judgeOffset` で決め、受けるチャンクは `buildAccept` の書き込みを並びに足す。足すとトランザクションの項目が 100 個か 4 MB を超えるチャンクからは足さず、`deferred` にする。チャンクごとの結果を並べた応答と、受けるチャンクの書き込みをまとめた並びと、`stored` にしたチャンクの本文のバイト数を今日の日付の箱に足したマシンの行の列（`addStoredBytes`）を返す。自分では書かない。手元のマシンのモジュールが、返した書き込みをマシンの行の照合の書き込みと 1 回のトランザクションで書く |
| `judgeOffset` | 同上 | 新設 | `(file: FileCursor \| undefined, tail: Uint8Array, env: ChunkEnvelope, gap: boolean) => OffsetVerdict` | 位置と、末尾の 4 KB（`tail`。末尾の行が無いか TTL を過ぎていれば空）の要約値から `accept`・`duplicate`・`gap`（`expected_offset`）・`changed`（`expected_offset`）のどれかを返す。行を読み書きしない |
| `judgeStorage` | `quota.ts` | 新設 | `(days: StoredBytesByDay, nowMs: number, limitBytes: number) => { ok: true } \| { ok: false; retryAfterSeconds: number }` | 今日を含む直近 30 日の箱の合計が上限以上なら拒み、次の UTC の 0 時までの秒を返す。上限より小さければ、この要求で上限を超える分（最大で 1 本の要求の 1 MB）も受ける |
| `addStoredBytes` | 同上 | 新設 | `(days: StoredBytesByDay, bytes: number, nowMs: number) => StoredBytesByDay` | 今日の日付の箱に `bytes` を足し、30 日より前の箱を落とした写像を返す |
| `storedBytesIn30Days` | 同上 | 新設 | `(days: StoredBytesByDay, nowMs: number) => number` | 今日を含む直近 30 日の箱の合計を返す（`judgeStorage` と `machineView` が使う） |
| `buildStatusWrites` | `rows.ts` | 新設 | `(machineId: Id<"mch">, statuses: readonly StatusItem[], known: ReadonlyMap<string, number>, nowMs: number) => { writes: readonly TransactItem[]; statusKeys: ReadonlyMap<string, number> }` | `known` はマシンの行の `status_keys` である。まず 30 日より前に書いたキーを落とす。要素（`container_id`・`session_id`・`status`）ごとに、セッションの状態の行（`MACHINE#<マシン>` / `STATUS#<コンテナの ID>#<ラッパーの ID>`）を条件なしで上書きする書き込みを返し、キーの書いた時刻を今にする。キーが無く、キーの数が `LOCAL_STATUS_ROWS_MAX`（256）に満ちていれば、最後に書いた時刻が最も古いキー（この要求で書くキーを除く）を落とし、その状態の行を消す書き込みを同じ並びに足してから、新しいキーを足す。どの要素も書かずに落とすことはない。返した `statusKeys` は、呼び出し元がマシンの行の照合の書き込みに重ねる。`status` はスキーマの正本の `parseLocalSessionStatus` で読み、知らない項目を落とした値を書く。TTL は今から 30 日 |
| `readSessions` | 同上 | 新設 | `(db: Db, machineId: Id<"mch">) => Promise<readonly LocalSessionRow[]>` | パーティション `MACHINE#<マシン>` の `SESSION#` で始まる行を読み、チャンクの行とサブエージェントの会話の行を除いて、本体の手元の会話の行だけを返す（下の決めたことの「手元の会話の一覧の読み方」） |
| `readSubagentSessions` | 同上 | 新設 | `(db: Db, machineId: Id<"mch">, containerId: string, sessionId: string) => Promise<readonly LocalSessionRow[]>` | `SESSION#<コンテナの ID>#<ラッパーの ID>#SUB#` で始まる行を、`readSessions` と同じ読み飛ばしで読み、サブエージェントの会話の行だけを返す。`SUBAGENT_LIST_MAX`（200）件で切り、最後にチャンクを受けた時刻の新しい順に返す |
| `readStatuses` | 同上 | 新設 | `(db: Db, machineId: Id<"mch">, nowMs: number) => Promise<ReadonlyMap<string, StatusRow>>` | パーティション `MACHINE#<マシン>` の `STATUS#` で始まる行を読み、`<コンテナの ID>#<ラッパーの ID>` から行への写像を返す。TTL を過ぎてまだ消えていない行は除く |
| `wakeMachines` | `wake.ts` | 新設 | `(deps: LocalDeps, ownerId: Id<"usr">) => Promise<number>` | 持ち主のパーティションの `CONNECTION#` の行を問い合わせ、接続ごとに `{"type":"wake"}` を送る。410（接続が無い）が返った接続の行は、接続 ID を条件に消す。送った数を返し、障害は投げずにログに残す |
| `readSession` | `rows.ts` | 新設 | `(db: Db, machineId: Id<"mch">, containerId: string, sessionId: string, agentId: string \| null) => Promise<LocalSessionRow \| null>` | 手元の会話の行（`agentId` があればそのサブエージェントの会話の行）を強整合で読む |
| `readTail` | 同上 | 新設 | `(db: Db, machineId: Id<"mch">, containerId: string, sessionId: string, fileId: string, nowMs: number) => Promise<TailRow \| null>` | その会話ログの ID の末尾の行を強整合で読む。TTL を過ぎてまだ消えていない行は `null` として返す |
| `buildAccept` | 同上 | 新設 | `(machineId: Id<"mch">, session: LocalSessionRow \| null, tail: TailRow \| null, envelope: ChunkEnvelope, body: Uint8Array \| null, nowMs: number) => readonly TransactItem[]` | 手元の会話の行の版を条件に、その会話ログの ID の次のオフセット・最後のチャンク・最後に受けた時刻（`last_at`）と連番を進め、本文つきのチャンクの行を作り、末尾の行を新しい末尾の 4 KB と、末尾の 4 KB の最も古いバイトを受けた時刻（`tail_since`）で上書きする書き込みにする。行とチャンクの行と末尾の行のキーは、引数の `machineId` とメタデータのコンテナの ID とラッパーの ID と会話ログの ID で組む。`machineId` は、`messagesCreate` が照合の結果の `auth`（token から読んだマシンの ID）から渡す。メタデータはマシンの ID を持たないためである。行が無い（`null`）ときは、メタデータのコンテナの ID とラッパーの ID と役割（サブエージェントの会話は、加えて `agent_id`・`parent_file_id`・`tool_use_id`）で行を「無いときだけ作る」書き込みにし、連番の初めの値を `nowMs` にする。サブエージェントの会話の行は `tool_use_id` が後から届いたときだけ、その列を書き足す。`tail` は `readTail` の結果で、`null` なら空の末尾の 4 KB として扱う。`last_at` が 30 日より前の ID と、新しい ID を受けて ID が 33 個になるときの最も古い ID（ID は 32 個まで持つ） を、手元の会話の行から落とし、その ID の末尾の行を消す書き込みを同じ並びに入れる。手元の会話の行の TTL は今から 30 日（このチャンクの行と同じ期限）、末尾の行の TTL は `tail_since` から 30 日にする |
| `buildSessionWrites` | 同上 | 新設 | `(db: Db, machineId: Id<"mch">, sessions: readonly HeartbeatSession[], nowMs: number) => Promise<readonly TransactItem[]>` | ハートビートのセッションファイル（コンテナの ID とラッパーの ID の組）ごとに手元の会話の行をまとめて強整合で読み、行ごとの書き込みを返す。自分では書かない。行があり TTL を過ぎていなければ、読んだ版を条件に名前・役割・起動の時刻・NDF のバージョン・コンテナの名前（`container_name`。ホストは無し）だけを書き、会話ログの ID ごとの位置の列（`files`）・連番・TTL は変えない。行が無いか TTL を過ぎていれば、`files` を空にして行を作り直し、版を 1 進め、TTL を今から 30 日にする。TTL を過ぎてまだ消えていない行では連番の次の値を残し、行が無いときは今の時刻のミリ秒の値から始める（下の「連番の決め方」） |
| `requestIntervalOf` | 同上 | 新設 | `(db: Db, ownerId: Id<"usr">, nowMs: number) => Promise<2 \| 60>` | 最終閲覧時刻の行を読み、30 秒以内なら 2、そうでなければ 60 を返す。読み取りの障害では 60 を返す |
| `requestReject` | `packages/core/src/authorize.ts` | 変更 | 変えない | 責務を足す: 委任の範囲の並びが空なら、操作が `LOCAL_READ_OPERATIONS` に無いときに `scope_insufficient`（403）を返す |

- `messagesCreate`
  - 事前条件: `auth` は照合を通ったマシンで、行の列 `state` が `online`。`suspended`・`deleted` のマシンと最初のハートビートの前の `pending` のマシンは、照合（`auth`）で拒まれてここへ来ない。画面に出る「offline」は列の値ではなく、最後のハートビートの時刻から導く表示なので、この条件に関わらない
  - 事後条件: `stored` のチャンクごとに、返した書き込みがマシンの行の照合の書き込みと一緒に確定すれば、チャンクの行が 1 行でき、その会話ログの ID の次のオフセットが `offset + length` に進み、末尾の行の末尾の 4 KB が「持っていた末尾の 4 KB（末尾の行が無いか TTL を過ぎていれば空）と本文をつないだものの最後の 4,096 バイト」になり、チャンクの行の連番が `max(next_seq, nowMs)` になり、`next_seq` がその値に 1 を足した値になっている。手元の会話の行が無かったときは、このチャンクで行ができている。`duplicate`・`offset_gap`・`log_changed`・`deferred` のチャンクの書き込みは返さない。並びのどのチャンクも `stored` でなければ、書き込みは空で、マシンの行の照合の書き込みだけが確定する
  - 副作用: 無し（テーブル `local` へは、手元のマシンのモジュールが書く）。操作の記録は手元のマシンのモジュールが `db-audit` へ書く（入口・操作の名前・長さだけ）

決めたことと理由:

- 本文の長さと SHA-256 は、受けたバイト列から求めてメタデータと照合する。合わないチャンクがあれば、要求の全体を 400 にする（転送の壊れは要求の全体に及びうるため）
- チャンクの並びは、同じ手元の会話（`container_id`・`session_id`・`agent_id` の組）を 1 つまでにする。1 つのトランザクションで同じ手元の会話の行を 2 回書けないためである。違反は要求の全体を 400 にする
- 位置と要約値の照合は、チャンクごとに独立に行う。`offset_gap` と `log_changed` は、そのチャンクの結果として返し、要求の全体を 409 にしない（設計書の決定 14）
- トランザクションの項目の数と大きさは、チャンクを並びの順に足しながら数える。マシンの行の照合の書き込みの 1 項目を先に数え、次のチャンクを足すと 100 個か 4 MB を超えるときは、そのチャンクと後ろのチャンクを `deferred` にする
- 末尾の要約値は、サーバーが受けたバイト列から求める（remote.md の「会話ログの照合」）。会話ログの ID ごとに、次のオフセットの直前の最大 4,096 バイトのバイト列（`tail`）を末尾の行に持つ。照合では `SHA-256(tail)` を `prev_tail_sha256` と比べ、受けたら `tail` と本文をつないだものの最後の 4,096 バイトを新しい `tail` にする。要約値でなくバイト列を持つのは、4,096 バイトより短いチャンクを受けたときに、前のバイト列が無いと次の要約値を求められないためである。チャンクを受けるたびに読み書きする末尾の行は、受ける ID の 1 行（4 KB まで）だけなので、ID の数が増えても 1 回の書き込みの量は増えない
- `tail` の長さが `min(次のオフセット, 4096)` に足りないとき（欠落範囲のマーカーの後と、行から落とした ID を `offset` > 0 で受け直した後と、末尾の行が TTL で消えた後）は、直前のバイト列がそろっていないので照合しない。受けた本文を `tail` に足していき、4,096 バイトにそろった後のチャンクから照合する
- `tail` は会話ログの本文の一部なので、チャンクの本文と同じく、受けてから 30 日を超えて残さない（設計書の決定 12 の「末尾の 4 KB の保存期間」）。一方、手元の会話の行の会話ログの ID ごとの次のオフセット・最後のチャンク・`last_at` は本文ではなく、会話の一覧（`local_sessions.list`）と送り直しの照合（`duplicate`）に、保存期間の中のチャンクがある限り要る。この 2 つを 1 つの行の TTL で消すと、`tail` の期限で会話の一覧と照合の情報まで消える。例えば同じラッパーで 1 日目に会話ログ A、29 日目に会話ログ B を送り、その後 PC を止めると、A の `tail` の期限（31 日目）で行が消え、59 日目まで残る B のチャンクを会話の一覧から開けなくなる。そこで `tail` を末尾の行に分け、TTL を次のように分ける
  - `last_at` だけで `tail` の期限を決めると、古い本文が残る。例えば 4 KB を受け、20 日後と 40 日後に同じ ID へ各 100 バイトを足すと、`last_at` は進むが、最初の 4 KB の大部分は `tail` に残り続ける。そこで、`tail` に残るバイトのうち最も古いものを受けた時刻を `tail_since` として末尾の行に持ち、末尾の行の TTL を `tail_since` から 30 日にする。上の例では、20 日後の書き込みで末尾の行の TTL が「最初の受信から 30 日」になり、40 日後のチャンクが来る前に末尾の行が TTL で消える。手元の会話の行は残る
  - チャンクを受けて `tail` を進めるとき、新しい `tail` がこのチャンクの本文だけでできていれば（本文が 4,096 バイト以上か、前の `tail` が空）、`tail_since` を今の時刻にする。前の `tail` のバイトが 1 バイトでも残るなら、`tail_since` は前の値のままにする。押し出された古いバイトの時刻は持たないので、実際より古い時刻を残すことになり、早めに捨てる側へ倒れる
  - DynamoDB が TTL を過ぎた行を実際に消すまでには遅れがある。`readTail` は TTL を過ぎた末尾の行を `null` として返し、`buildAccept` はそれを空の `tail` として扱う。`tail` が `min(次のオフセット, 4096)` に足りなくなるので、上の行のとおり照合せずに受け、4,096 バイトにそろった後のチャンクから照合を再開する。次のオフセットと最後のチャンクは手元の会話の行に残るので、重複と抜けの照合（`duplicate`・チャンクの結果 `offset_gap`）は続けられる
  - 手元の会話の行の TTL は、チャンクを受けるたびに今から 30 日にする。これは最後に受けたチャンクの行の TTL と同じなので、保存期間の中のチャンクがある間は行が残り、会話の一覧に出る。上の A と B の例では、行は B を受けた 29 日目から 30 日（59 日目）まで残る
  - ハートビートは TTL を延ばさず、`files` を書かない。`last_at` が 30 日より前の ID は、次のチャンクを受ける書き込み（`buildAccept`）で行から落とし、その ID の末尾の行も消す。その ID のチャンクの行もすべて TTL を過ぎているので、照合の情報を落としても重複を見分ける相手は無い。行が TTL を過ぎたら（最後のチャンクから 30 日）、その後のハートビート（`buildSessionWrites`）が `files` を空にして行を作り直す。TTL を過ぎてまだ消えていない行を `messagesCreate` が読んだときも、`files` が空の行として扱う。どちらの場合も、`tail_since` は最後のチャンクを受けた時刻より後にならないので、末尾の行もすべて TTL を過ぎている。落とした ID の続きは、行に無い ID として `offset` > 0 で受け、`tail` が 4,096 バイトにそろった後のチャンクから照合する（上の行と分岐の表）
- 連番の決め方: 行が TTL で消えた後に作り直しても、R17 が持つ前のカーソルより大きい連番を振るため、連番は「受けた時刻のミリ秒の値」を下限にする。チャンクを受けるたびに `max(next_seq, nowMs)` をそのチャンクの連番にし、`next_seq` をその値に 1 を足した値にする。行を新しく作るときは `next_seq` を `nowMs` から始める。行は、最後にチャンクを受けた後でしか TTL で消えないので、作り直した時刻のミリ秒の値は、前の行で振った連番より大きい。そのため、カーソルの形も R17 の読み直しの手順も変えずに、作り直した後のチャンクを前のカーソルの続きとして読める。値は 13 桁なので、キーの 0 詰めは 16 桁にする
- 新しいセッションの最初のチャンクが、そのセッションのハートビートより先に届くことがある。nd ランタイムは新しいセッションファイルを見つけると次の要求でハートビートを送るが、送っていないバイト列が先にあればチャンクを先に送るためである（[design-detail-nd-runtime.md の「nd ランタイム」](design-detail-nd-runtime.md#nd-ランタイム) の `nextSend`）。そのため、手元の会話の行が無くても `messagesCreate` は 409 にせず、`buildAccept` がメタデータのラッパーの ID と役割で行を作る。名前・起動の時刻・NDF のバージョンは次のハートビートで入り、それまでは画面の行の名前の決め方（設計書の R2 の行）で、パーサーが出した最後の人の発言を出す
- 重複の照合は、その会話ログの ID で最後に受けたチャンクの開始オフセット・長さ・SHA-256 とだけ比べる。nd ランタイムは要求を 1 本ずつ送る（窓 1）ので、重複しうるのは最後のチャンクだけである（設計書の決定 12）
- `role` は `organizer` と `conductor` のどちらも受ける。役割とコンテナの ID は画面に並べるための値で、読み出しの認可（`localReadAllowed`）には使わない（設計書の決定 13）
- `local_messages.list` の `next_cursor` は、50 チャンクを返したときか、本文の合計で切ったときだけ、`newer` なら返した最も新しい連番、`older` なら返した最も古い連番を入れ、ほかは `null` にする。`older` はフロントエンドが末尾のページから開き、「古い分を読む」で前へ足すための向きである（[フロントエンドの詳細設計の「読み込みの向きと範囲」](design-detail-frontend.md#読み込みの向きと範囲)）。本文の合計は復号したバイト数で数え、base64 で増えた応答が Lambda の応答の上限 6 MB に収まるようにする
- 読み出しの認可はマシンの行の `user_id`（持ち主）と主体だけで決め、チームの席を読まない（remote.md の決定 218）
- 手元の会話の一覧の読み方: チャンクの行のソートキーは、その手元の会話の行のソートキーの後ろに `#CHUNK#` を付けた形で、サブエージェントの会話の行は本体の行のソートキーの後ろに `#SUB#<エージェントの ID>` を付けた形である。ラッパーの ID に使える文字（英数字と `_`・`.`・`-`）はどれも `#` より後に並ぶ。そのため、パーティションの中では「本体の行、そのチャンクの行、そのサブエージェントの会話の行とチャンクの行、次の本体の行」の順に並ぶ。`readSessions` は、`SESSION#` で始まる最初の行を 1 件読み、次は「その行のソートキー + `#~`」より後ろから 1 件読む、を繰り返して、チャンクの行とサブエージェントの会話を読み飛ばす（1 つの本体の手元の会話につき 1 回の問い合わせ。1 台 50 本まで）。`readSubagentSessions` は `…#SUB#` より後ろから同じ読み飛ばしで読む。`begins_with("SESSION#")` で全部を読むと、30 日分のチャンク（マシンあたり最大 1 GB）を読むことになるためである
- 保存の量の数え方: 「30 日の窓の中のチャンクの合計」は、マシンの行の `stored_bytes_by_day`（UTC の日付ごとに `stored` にしたチャンクの本文のバイト数）の直近 30 日の箱の合計で数える。チャンクの行の TTL（受けてから 30 日）と同じ窓になる。数はチャンクを受ける書き込みと同じトランザクションのマシンの行の照合の書き込みに重ねるので、チャンクの行ごとに数える書き込みも、集計の読み取りも要らない。マシンの行の版を条件にした書き込みなので、数は受けたチャンクと必ず一致する。欠落範囲のマーカー・`duplicate`・`deferred`・セッションの状態の行は数えない。登録を解除したマシンの分は数えない（マシンの行ごと使われなくなる）
- 保存の量の上限に達したら、チャンクの経路の要求の全体を 429 `storage_limit` と `Retry-After`（次の UTC の 0 時までの秒）で返し、何も書かない。0 時を過ぎて 30 日より前の箱が窓から外れれば、次の要求が通る。上限より下なら、この要求で上限を超える分（最大 1 MB）も受ける（チャンクの途中で切らないため）。ハートビートは上限の間も受け、セッションの状態も書く（会話の本文ではなく、量が増えないため）
- セッションの状態（`LocalSessionStatus`）: nd ランタイムは、状態のファイルが変わった手元の会話の分だけ、チャンクの経路かハートビートの本文の `statuses`（16 個まで、1 つ 4 KB まで）に載せる。サーバーはセッションごとに最新の 1 つだけを行に上書きし、履歴を持たない。行の TTL は受けてから 30 日（会話の行と同じ期限）で、登録を解除したら定期ジョブがマシンの ID で消す。サーバーはスキーマの正本で読んで知らない項目を落とした値を書き、中身（モデルや料金の値）を判定に使わない。`statuses` の書き込みはチャンクより先にトランザクションへ入れ（状態の行の上書きと、入れ替えで消す行を合わせて最大 32 項目と 64 KB）、残りの枠でチャンクを数える（`deferred` の数え方）。手元の会話の行が無い会話の状態も書き、一覧には手元の会話の行がある会話の分だけを出す
- セッションの状態の行の数の上限: 状態の行は保存の量（1 GB）に数えないので、行の数そのものに上限を置く。マシンの行の `status_keys` に、そのマシンの状態の行のキーと最後に書いた時刻を持ち、30 日（行の TTL と同じ）より前に書いたキーを落としたうえで、キーが `LOCAL_STATUS_ROWS_MAX`（256）個に満ちていれば、最後に書いた時刻が最も古いキーの行を消してから、新しいキーの行を作る。数はマシンの行の版を条件にした照合の書き込みに重ねるので、読み取りは増えない。これが無いと、乗っ取られたマシンが 2 秒ごとのハートビートで毎回違うラッパーの ID を 16 個ずつ送り、1 日に 691,200 行の状態の行を作れる。入れ替えがあっても、1 台が持つ状態の行は 256 行（1 行 4 KB で 1 MB）を超えない
- 入れ替えで消えるのは、終わったセッションの状態の行である。キーはラッパーの ID ごとなので、セッションを起動するたびに新しいキーが増え、行は最後に書いてから 30 日残る。そのため、上限はその時点で動いているセッションの数でなく、30 日の間に起動したセッションの累計に掛かる。満ちたときに新しいキーを書かない作りにすると、オーガナイザーやレーンの起動と終了を繰り返した利用者は、上限を超えた後に起動したセッションの状態をずっと保存できず、要求は成功するので nd ランタイムも利用者も気づけない。最も前に書いたキーから入れ替えれば、新しく起動したセッションの状態は必ず保存される。動いているセッションの状態のファイルは、statusline が書き直すたびに（値が変わったときと 60 秒ごと）`updated_at` が変わるので、nd ランタイムはその都度送り直し、そのキーの書いた時刻が新しくなる。あるキーが消えるのは、そのキーより後に 256 個の別のキーが書かれたときで、1 台で同時に読むセッションは 50 本までなので、消えるのは終わったセッションか、長く書き直されていないセッションのキーになる。後者のキーが消えても、次に状態のファイルが書き直された回に nd ランタイムが送り直して行ができ直す（nd ランタイムは送った要約値を覚えているが、`updated_at` が変わるので要約値も変わる）。このため、送り直しのための仕組みは足さない。256 個は、1 日に 8 本のセッションを 30 日続けて起動しても入れ替えが起きない値である。入れ替えで状態の行が消えた、終わったセッションの R17 の見出しには、状態の項目を出さない（会話そのものは残る）
- 古い状態の判定（`updated_at` から 5 分）はフロントエンドが行う。サーバーは受けた時刻を `status_received_at` として添える
- 置き場の状態 `place_state`: ホスト（`host`）の会話は、マシンの状態（`online`・`offline`）をそのまま使う。コンテナの会話は、マシンの行の `places` のそのコンテナの `state`（`running`・`stopped`・`removed`）で、`places` に無ければ `unknown` にする。`removed` のコンテナの会話は、会話の行が TTL で消えるまで（最後のチャンクから 30 日）一覧に出し、R2 が消えたコンテナとして出す
- 一時停止の間（マシンの行の `paused` が真）も、それまでに受けた会話の行は一覧に出し続ける。一時停止の間に始まったセッションは、nd ランタイムがハートビートにもチャンクにも載せないので行ができず、出ない
- サブエージェントの会話（決定 20）: nd ランタイムは、本体の会話ログの隣の `<会話の ID>/subagents/agent-<エージェントの ID>.jsonl` を、本体と同じラッパーの ID と `agent_id` を持つ別の手元の会話として送る。サーバーは本体と同じ照合（`judgeOffset`）と保存の量の数え方で受け、行に `agent_id`・`parent_file_id`・`tool_use_id` を持つ。ハートビートの `sessions` には載らず、最初のチャンクで行ができる。TTL・削除・読み出しの認可は本体と同じで、`local_sessions.list` は本体を指定したときだけ返す（R2 の一覧には出さない）。名前・起動の時刻は持たず、`role` は本体のチャンクのメタデータの値をそのまま持つ

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `localSessionsListHandler`・`localMessagesListHandler` | 読めない主体・登録を解除したマシン・無いマシン | I30 | `localReadAllowed` と行の状態 | 呼び出し元へ返す（一覧は空、1 件を指す要素は 404 `not_found`） | 画面は「見つかりません」 | 無し |
| `messagesCreate` | 開始オフセットが次のオフセットより後、または前で最後のチャンクと違う | 抜け・nd ランタイムの位置の誤り | `judgeOffset` | 既定値で続ける（そのチャンクの結果にする。ほかのチャンクは受ける） | 200 と、そのチャンクの結果 `offset_gap` と `expected_offset` | nd ランタイムがその位置から切り直して送る |
| `messagesCreate` | `prev_tail_sha256` が `SHA-256(tail)` と違う | 会話ログが書き換わった | `judgeOffset` | 既定値で続ける（そのチャンクの結果にする） | 200 と、そのチャンクの結果 `log_changed` と `expected_offset` | nd ランタイムが世代を進め、0 から送る |
| `messagesCreate` | トランザクションの項目が 100 個か 4 MB を超える | 落とす ID の末尾の行が多いチャンクが重なった | 項目の数え上げ | 既定値で続ける（超えるチャンクから後ろを `deferred` にする） | 200 と、そのチャンクの結果 `deferred` | nd ランタイムが次の要求で送る |
| `messagesCreate` | 同じ手元の会話のチャンクが 2 つ・17 個以上・本文の合計が 1 MB を超える | nd ランタイムの誤り | 並びの検査 | 呼び出し元へ返す | 400 | nd ランタイムは送り直さず、ログに種類だけを書く |
| `messagesCreate` | 最後のチャンクと同じ | 応答を失った送り直し | `judgeOffset` | 既定値で続ける（`duplicate`） | 200 | 無し |
| `messagesCreate` | 本文の長さ・SHA-256 がメタデータと合わない | 転送の壊れ・誤り | 本文の照合 | 呼び出し元へ返す | 400 | nd ランタイムが同じ位置から読み直して送る |
| `messagesCreate` | 書き込みが条件に外れる | 同じ会話の別の要求が先に進めた | DynamoDB の条件 | 呼び出し元へ返す | 409 `token_conflict`（理由のコードは token の競合と同じものを使う） | nd ランタイムが token の競合と同じ扱いで送り直す（2 回目は `duplicate` か `offset_gap`） |
| `messagesCreate` | 書き込みの障害 | DynamoDB の障害 | 書き込み | 止める | 503 | nd ランタイムが送り直す |
| `touchReadMark` | 条件に外れる・書き込みの障害 | 10 秒以内の 2 回目・並んだ読み出し・DynamoDB の障害 | 書き込み | 既定値で続ける（読み出しの応答を変えず、起こさない） | 無し | 次の読み出しで書く |
| `wakeMachines` | 送る要求の失敗 | 接続が無い（410）・API Gateway の障害 | 管理 API の応答 | 既定値で続ける（410 なら接続の行を消す。ほかはログの warn） | 無し（遅れは最大で nd ランタイムの間隔） | 次の読み出しで 30 秒を過ぎていればまた起こす |
| `messagesCreate` | 30 日の保存した量が上限に達している | 大きな会話・暴走・乗っ取り | `judgeStorage` | 呼び出し元へ返す（何も書かない） | 429 `storage_limit` と `Retry-After`。R2・R14 のマシンに「送る量の上限に達しています」 | nd ランタイムは `Retry-After` まで待つ。会話は手元の会話ログにあるので、窓が空けば続きから送る |
| `buildStatusWrites` | 状態が形に合わない・4 KB を超える・17 個以上 | nd ランタイムかステータスラインの誤り | 本文の形の検査 | 呼び出し元へ返す | 400（要求の全体） | nd ランタイムは送り直さず、ログに種類だけを書く。チャンクは次の要求で状態を外して送る |
| `localSessionsListHandler` | 状態の行の読み取りの障害 | DynamoDB の障害 | 読み取り | 止める | 503 | 画面が次の読み出しで読み直す |
| `requestIntervalOf` | 読み取りの障害 | DynamoDB の障害 | 読み取り | 既定値で続ける（60 を返す） | 無し | 次のリクエストで読み直す |

### 分岐の条件と結果

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `localReadAllowed` | 人のログインで、利用者の ID が持ち主 | 読める |
| `localReadAllowed` | ふつうの委任で、委任した人が持ち主で、フラグ `localMachines`（委任の行の列 `scope_local_machines` を、認証が主体へ写したもの）が立つ | 読める |
| `localReadAllowed` | ふつうの委任で、フラグが立たない | 読めない |
| `localReadAllowed` | オーガナイザー専用の委任 | 読めない |
| `localReadAllowed` | 同じチームの人を含むほかの人・ほかの人の委任・ランナー・マシン・ほかの主体 | 読めない |
| `requestReject`（足す分） | 委任で、範囲の並びが空で、操作が `LOCAL_READ_OPERATIONS` にある | 今の判定へ進む（委任の種類 `read` の照合） |
| `requestReject`（足す分） | 委任で、範囲の並びが空で、操作が `LOCAL_READ_OPERATIONS` に無い | 403 `scope_insufficient` |
| `judgeOffset` | その `file_id` が行に無く、`offset` = 0 | `accept`（新しい ID） |
| `judgeOffset` | その `file_id` が行に無く、`offset` > 0 | `accept`（行から落とした ID とみなし、要約値を照合しない） |
| `judgeOffset` | `offset` = 次のオフセットで、`tail` の長さが `min(次のオフセット, 4096)` に足りない | `accept`（照合しない） |
| `judgeOffset` | `offset` = 次のオフセットで、`prev_tail_sha256` = `SHA-256(tail)` | `accept` |
| `judgeOffset` | `offset` = 次のオフセットで、`prev_tail_sha256` ≠ `SHA-256(tail)` | `changed`（チャンクの結果 `log_changed`） |
| `judgeOffset` | `offset` < 次のオフセットで、最後のチャンクと `offset`・`length`・`sha256` が同じ | `duplicate` |
| `judgeOffset` | `offset` < 次のオフセットで、最後のチャンクと違う | `gap`（チャンクの結果 `offset_gap`、`expected_offset` は次のオフセット） |
| `judgeOffset` | `offset` > 次のオフセット | `gap`（チャンクの結果 `offset_gap`） |
| `judgeOffset`（欠落範囲） | `gap: true` で、`offset` = 次のオフセット | `accept`（照合しない。`tail` を空にする） |
| `judgeOffset`（欠落範囲） | `gap: true` で、`offset` が次のオフセットと違う | 本文のあるチャンクと同じ位置の照合（`duplicate`・チャンクの結果 `offset_gap`） |
| `judgeStorage` | 直近 30 日の箱の合計 < 上限 | 受ける（この要求で超える分も受ける） |
| `judgeStorage` | 直近 30 日の箱の合計 ≥ 上限 | 拒む（429 `storage_limit`、`Retry-After` は次の UTC の 0 時まで） |
| `place` | 会話のコンテナの ID が `host` | `{ kind: "host", name: null }` |
| `place` | ほか | `{ kind: "container", name: <行の container_name か null> }` |
| `place_state` | 会話のコンテナの ID が `host` | マシンの状態（`online`・`offline`） |
| `place_state` | コンテナの ID がマシンの行の `places` にある | その `state`（`running`・`stopped`・`removed`） |
| `place_state` | `places` に無い | `unknown` |
| 一覧の `status` | 状態の行がある | 行の `status` と `received_at` |
| 一覧の `status` | 状態の行が無いか TTL を過ぎている・サブエージェントの会話の行 | `null` |
| `local_sessions.list` の範囲 | `container_id` と `session_id` が無い | 本体の行だけ（`readSessions`） |
| `local_sessions.list` の範囲 | `container_id` と `session_id` がある | その本体の行と、その下のサブエージェントの会話の行（`readSubagentSessions`） |
| `local_messages.list` の向き | `direction` が `newer`（既定） | カーソルの次から昇順。カーソルが無ければ最も古いチャンクから |
| `local_messages.list` の向き | `direction` が `older` | カーソルの前から降順に読み、古い順に並べ替えて返す。カーソルが無ければ最も新しいチャンクから |
| `requestIntervalOf` | 保存した時刻が今から 30 秒以内 | 2 |
| `requestIntervalOf` | 30 秒より前・行が無い | 60 |
| `touchReadMark` の呼び出し | 主体が人のログイン（本人） | 呼ぶ |
| `touchReadMark` の呼び出し | 主体が委任 | 呼ばない |
| `touchReadMark` の起こし | 上書きできて、前の時刻が 30 秒より古いか無い | `wakeMachines` を呼ぶ |
| `touchReadMark` の起こし | 上書きしなかった・前の時刻が 30 秒以内 | 起こさない |

オーガナイザー専用の委任は、`Principal` の型にまだ無い（#10 が「オーガナイザー専用」のフラグとして足す）。`localReadAllowed` には、このフラグが立つ委任を読めないとする分岐を今のうちに入れる。単体テストでは、このフラグを立てた主体をテストの中で作り、4 つの主体を通す（決定 6）。

### 内部のデータと定数

列の名前と型の唯一の保存先は `packages/contracts/src/rows/local.ts` である。

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| 手元の会話の行の列 | 型 | `rows/local.ts` の `localSessionRow` | `machine_id`・`session_id`・`name`・`role`・`started_at`・`ndf_version`・`files`（`file_id` から、`next_offset`・`last`（最後に受けたチャンクの `offset`・`length`・`sha256`）・`last_at` への写像。最大 32 個。設計書の決定 12。本文の一部（`tail`）は持たない）・`next_seq`（次に振る連番の下限。行を作った時刻のミリ秒の値から始める）・`last_chunk_at`・`version`・TTL の列（最後にチャンクを受けてから 30 日で、最後に受けたチャンクの行と同じ期限。ハートビートでは延ばさない。行を作り直したときは作り直した時刻から 30 日） |
| 末尾の行の列 | 型 | `tailRow` | `machine_id`・`session_id`・`file_id`・`tail`（Binary。次のオフセットの直前の最大 4,096 バイト）・`tail_since`（`tail` に残るバイトのうち最も古いものを受けた時刻）・TTL の列（`tail_since` から 30 日） |
| チャンクの行の列 | 型 | `chunkRow` | `machine_id`・`session_id`・`seq`・`file_id`・`offset`・`length`・`sha256`・`read_at`・`received_at`・`gap`・`body`（Binary。欠落範囲のマーカーでは持たない）・TTL の列（`received_at` から 30 日）。本文から作った値を持たない |
| 最終閲覧時刻の列 | 型 | `readMarkRow` | `user_id`・`read_at`・TTL の列（`read_at` から 1 日）。マシンの行とは別の行にし、マシンの行の条件付き書き込みと競合させない |
| 削除待ちのフラグの列 | 型 | `purgeMarkRow` | `machine_id`・`user_id`・`deleted_at`・`purge_pending`（スパースインデックス `purge-pending` のパーティションキー） |
| `CHUNK_LIMIT` | 定数 | `packages/contracts/src/operations/machine-endpoint.ts` | 262,144 バイト（256 KB） |
| `TAIL_BYTES` | 定数 | 同上 | 4,096 バイト |
| `RESPONSE_BODY_LIMIT` | 定数 | `reads.ts` | 4 MB（復号した本文の合計） |
| `READ_MARK_MIN_GAP` | 定数 | `reads.ts` | 10 秒 |
| `WATCHING_WINDOW` | 定数 | `rows.ts`・`reads.ts` | 30 秒 |
| セッションの状態の行の列 | 型 | `rows/local.ts` の `statusRow`（キー `MACHINE#<マシン>` / `STATUS#<コンテナの ID>#<ラッパーの ID>`） | `machine_id`・`container_id`・`session_id`・`status`（`LocalSessionStatus` の知らない項目を落とした値。4 KB まで）・`received_at`・TTL の列（`received_at` から 30 日） |
| `LOCAL_STATUS_ROWS_MAX` | 定数 | `modules/local/rows.ts` | 256（1 台のマシンが持てるセッションの状態の行の数。マシンの行の `status_keys` で数え、満ちたら最も前に書いたキーの行から入れ替える） |
| 手元の会話の行に足す列 | 型 | `localSessionRow` | `container_id`（ホストは `host`）・`container_name`（ハートビートのセッションの値。ホストとまだハートビートの無い行は無し）・`agent_id`・`parent_file_id`・`tool_use_id`（サブエージェントの会話の行だけ。本体の行は持たない。決定 20） |
| チャンクの行に足す列 | 型 | `chunkRow` | `gap_reason`（欠落範囲のマーカーの行だけ。`missing`・`paused`） |
| `STATUS_BATCH_MAX` | 定数 | `machine-endpoint.ts`（[design-detail-shared.md](design-detail-shared.md#内部のデータと定数)） | 16 |
| `LOCAL_STATUS_MAX_BYTES` | 定数 | `local-session-status.ts`（同上） | 4,096 バイト（JSON にしたときの UTF-8 の長さ） |
| `SUBAGENT_LIST_MAX` | 定数 | `reads.ts` | 200（1 つの本体の下に返すサブエージェントの会話の数） |
| `STORAGE_WINDOW_DAYS` | 定数 | `quota.ts` | 30 |
| `MACHINE_SOCKET_ENDPOINT` | 設定値 | API の関数の環境変数（スタックが合成で入れる） | 無し。WebSocket API の管理 API の URL |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じ会話の 2 つのチャンク（別々の要求） | 手元の会話の行の `files`・`next_seq` と末尾の行 | 手元の会話の行の版を条件にした 1 回のトランザクション（`buildAccept`）。末尾の行は、このトランザクションの中でだけ書くので、手元の会話の行の版の条件で一緒に守られる | 負けた側は送り直しで `duplicate` かチャンクの結果 `offset_gap` になる |
| フロントエンドの読み出しとエンドポイント `machine` の要求 | 最終閲覧時刻の行 | 書くのは `touchReadMark` の条件付き書き込みだけで、エンドポイント `machine` は読むだけ | 書き込みの負けは失敗にしない。並んだ 2 つの読み出しのうち勝った方だけが起こす |
| `wakeMachines` と `$connect` | 接続の行 | 410 の後の削除は、読んだ接続 ID を条件にする | 新しい接続で置き換わった行は消さない |
| チャンクの受け取りとハートビートの `buildSessionWrites` | 手元の会話の行 | `buildSessionWrites` は、ふだんは `files`・`next_seq`・TTL を書かず、ほかの列だけを読んだ版を条件に更新式で書く。行を作り直すときは版を 1 進める | 作り直しとチャンクが重なれば、版の条件で負けた側が 409 `token_conflict` になり、送り直しで `duplicate` か `offset_gap` になる |
| 同じ会話の状態の 2 つの上書き（別々の要求） | セッションの状態の行 | 取らない（最後に書いた要求の値が残る）。nd ランタイムは要求を 1 本ずつ送るので、後に送った値が後に確定する | 送り直しで同じ値を書いても結果は変わらない |
| セッションの状態の行の数 | マシンの行の `status_keys` | マシンの行の版を条件にした照合の書き込みに重ねる | 取り消されたトランザクションの分は数に入らない。版の条件で負けた要求は 409 で、送り直しで数え直す |
| チャンクの受け取りと保存の量の数 | マシンの行の `stored_bytes_by_day` | マシンの行の版を条件にした照合の書き込みに重ねる | 取り消されたトランザクションの分は数に入らない |
| チャンクの受け取り・ハートビートと `machines.delete` | マシンの行 | チャンクの行と手元の会話の行の書き込みを、マシンの行の状態と版を条件にした照合の書き込みと 1 回のトランザクションで行う（手元のマシンのモジュールの `commitMachineRequest` の `also`） | 登録を解除した後は 401。照合を通った後に登録を解除されたときは、トランザクションが取り消されて何も書かない。定期ジョブが消し終えた後に会話の行が作り直されない |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `messagesCreate` | マシンの ID・チャンクの数・結果ごとの数（`stored` など）・長さの合計・状態の数 | ログの info | 本文・会話ログのパス・`file_id` の元のパス・状態の中身（料金・アカウントの表示名・リポジトリ名） |
| `messagesCreate` | 保存の量の上限で拒んだこと・マシンの ID・30 日の合計 | ログの warn | 同上 |
| `localMessagesListHandler` | 返したチャンクの数・大きさ | ログの info と操作の記録（入口「画面」） | 本文 |
| `wakeMachines` | 持ち主の数ではなく、送った数と 410 の数 | ログの info | 利用者の ID・接続 ID |

### 既存の部品の再利用

| 新設する関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `localSessionsListHandler`・`localMessagesListHandler` | `okList`・`pageItem`（`packages/contracts`） | ファイルを読んだ | 使う |
| `localReadAllowed` | `authorize` の `visibility`（`packages/core/src/authorize.ts`） | 同上 | 使えない（委任のフラグとオーガナイザー専用の委任を見分けない） |
| `buildAccept` | `conditional-write.ts` の `TransactItem`・条件 | 同上 | 使う。Binary の列を書けるかを実装の最初に確認し、無ければ `Db` の値の型に足す（未確認） |
| `wakeMachines` | AWS SDK の API Gateway の管理 API のクライアントの `PostToConnection` | 手元のマシンのモジュールと同じ | 使う |
| `readSessions` | `Db.query` の `SortCondition` と `limit` | `packages/core/src/db.ts` を読んだ | 使う。「より後ろ」の条件（`>`）が `SortCondition` に無ければ足す（未確認: 実装の最初に型を確認する） |
| `buildStatusWrites` | `overwriteRow`（`row-codec.ts`）と `conditional-write.ts` の条件なしの書き込み | ファイルを読んだ | 使う |
| `createLocalHandlers`・`localTargetOf` | ハンドラーの表と認可の読み手の組み方（`api-fn.ts` の `defaultApiDeps`・`closedScope`） | ファイルを読んだ | 同じ形で組む |

### 単体テストの観点

`apps/api/test/modules/local.test.ts` に置く。表はフェイクのテーブル、管理 API はフェイクの送り先で持つ。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `localReadAllowed` | 持ち主本人のログイン・フラグ `localMachines` の立つふつうの委任が読める | — | 同じチームの人を含むほかの人・フラグの無い委任・オーガナイザー専用の委任が読めない |
| `requestReject`（`packages/core/test/authorize.test.ts`） | プロジェクトの並びが空でフラグの立つ委任が `LOCAL_READ_OPERATIONS` の 3 つを呼べる | プロジェクトの並びが 1 件以上ある委任は今のとおり | 操作の表のほかの全操作を表から並べて呼ぶと、どれも 403 か 404 |
| `touchReadMark`・`requestIntervalOf`・`wakeMachines` | 本人のログイン（委任でない）の読み出しの後、`requestIntervalOf` が 2 を返し、持ち主の接続へ `wake` が 1 回ずつ送られる | 読んでから 30 秒ちょうどは 2、31 秒で 60。10 秒以内の 2 回目は書かず、起こさない。前の時刻が 30 秒以内なら書いても起こさない | 委任の読み出しでは書かず、起こさない。410 の接続の行が消える。書き込みと送信の障害で読み出しの応答が変わらない。読み取りの障害で 60 |
| `buildSessionWrites` | 行があれば名前などだけが変わり、`files`・連番・TTL が変わらない | TTL を過ぎてまだ消えていない行と無い行で、`files` が空の行ができ TTL が今から 30 日になる。その後に落とした ID の続きを `offset` > 0 で送ると、照合せずに受け、`tail` が 4 KB にそろった後は照合する | 読んだ後に版が変わっていれば、トランザクションが取り消される |
| `localMessagesListHandler` | 連番の順に出る。本文が受けたバイト列と同じ。コンテナの ID が違う同じ名前のラッパーの会話が混ざらない。`agent_id` を渡すとそのサブエージェントの会話のチャンクだけが出て、本体のチャンクが混ざらない。`direction: "older"` とカーソル無しで最も新しい 50 チャンクが古い順に出て、`next_cursor` が最も古い連番になる。欠落範囲のマーカーに `gap_reason` が付く | 50 チャンクちょうどで `next_cursor` が入る。本文の合計が 4 MB を超える手前で切る。行が TTL で消えて作り直された後のチャンクが、前の行のカーソルの続きとして出る | 登録を解除したマシンは 404。ほかの人のマシンは 404 |
| `judgeStorage`・`addStoredBytes`・`storedBytesIn30Days` | 上限より下で受け、今日の箱が進む | 合計が上限ちょうどで拒む。上限の 1 バイト手前で 1 MB の要求を受ける。30 日前の箱は数え、31 日前の箱は落ちる。UTC の 0 時の 1 秒前の `Retry-After` が 1 | 空の写像で 0 |
| `messagesCreate`（量の上限） | `stored` のチャンクの本文のバイト数だけが今日の箱に足される | — | 上限に達したマシンのチャンクの要求で、チャンクの行もマシンの行も書かれず 429。同じマシンのハートビートは通る。`duplicate` と欠落範囲のマーカーで箱が増えない |
| `buildStatusWrites`（`messagesCreate`・`heartbeatsCreate` から） | 状態の行ができ、2 回目で上書きされ、行が 1 つのまま。知らない項目が落ちる。`status_keys` にキーが足される | 4 KB ちょうど。16 個ちょうど。状態と 16 個のチャンクを載せた要求で、状態がすべて書かれる | 4 KB を超える・17 個・オブジェクトでない状態で 400。`status_keys` が 256 個のとき、新しいキーの状態は書かれ、最後に書いた時刻が最も古いキーが `status_keys` から落ち、その状態の行を消す書き込みが同じ並びに入る。既にあるキーの状態は上書きされ、何も消さない。256 個のときに新しいキーを 16 個載せた要求で、同じ要求で書くキーを消さず、古い方から 16 個を消す。毎回違うキーを 16 個ずつ載せたハートビートを 20 回送っても、状態の行は 256 行を超えない。最後の要求で送ったキーの状態はすべて行にある。30 日より前のキーは落ち、新しいキーを受ける |
| `readSessions`・`readSubagentSessions` | ホストと 2 つのコンテナの 4 本の会話が、チャンクとサブエージェントの会話があっても 4 件だけ返り、問い合わせが 5 回。`readSubagentSessions` はその本体のサブエージェントの会話だけを返す | ラッパーの ID が `a` と `a-b` と `a.b` の会話が混ざらない（`a` のサブエージェントの会話が `a-b` に入らない）。チャンクが 0 件の会話。サブエージェントの会話が 201 本で 200 本だけ返る | — |
| `localSessionsListHandler`（置き場と状態） | 行ごとに `place`・`place_state` とセッションの状態が付く。`machine_id` で 1 台に絞れる。`container_id` と `session_id` を渡すと本体とサブエージェントの会話が返り、サブエージェントの会話に `agent_id`・`parent_file_id`・`tool_use_id` が付き、`status` が `null` | 状態の行が TTL を過ぎていれば `null`。`removed` のコンテナの会話が `place_state` `removed` で出る。一時停止のマシンの会話も出る | ほかの人のマシンの状態が出ない（I30） |
| `judgeOffset` | 位置と要約値が合えば `accept` | `offset` が 0 で空の要約値。行に無い ID で `offset` > 0 | 表の組み合わせごとに `duplicate`・`gap`・`changed` を返す |
| `messagesCreate` | チャンクが保存され、次のオフセットと `tail` が進む。ホストと 2 つのコンテナの 4 本の会話のチャンクをまとめた要求で、4 つとも `stored` になり、それぞれのコンテナの ID のパーティションのキーに行ができる。`conductor` のチャンクも `stored` になる。保存した本文が送ったバイト列と同じ（秘密の形の文字列・ツールの結果・UTF-8 の文字の途中で切れたバイト列を含む見本で） | 同じチャンクの 2 回目が `duplicate`。4,096 バイトより短いチャンクが続いても `tail` が元のファイルの直前の 4 KB と同じになる。欠落範囲のマーカーの後は `tail` が 4 KB にそろうまで照合しない。256 KB ちょうどのチャンク。33 個目の ID で最も古い ID が落ち、新しい ID が受けられる。`last_at` から 30 日ちょうどの ID は残り、30 日を過ぎた ID は次のチャンクの書き込みで落ちる。手元の会話の行が無いときの最初のチャンクで、引数の `machineId` のパーティションに行ができて `stored` になり、連番が `nowMs` になる。4 KB を受けた 20 日後と 40 日後に同じ ID へ 100 バイトずつ足すと、20 日後の書き込みで `tail_since` が最初の受信の時刻のまま残り、末尾の行の TTL が最初の受信から 30 日、手元の会話の行の TTL が 20 日後から 30 日になる。TTL を過ぎてまだ消えていない末尾の行は、`last_at` が新しくても空の `tail` として扱い、照合せずに受ける。1 日目に会話ログ A、29 日目に会話ログ B を受けると、手元の会話の行の TTL は 29 日目から 30 日になり、A の末尾の行だけが 31 日目に期限を迎える。その後に B の最後のチャンクを送り直すと `duplicate` になる。落とす ID の末尾の行が、同じ書き込みで消える | 「欠落範囲」のマーカーで本文の無い行ができ位置が進み、`gap_reason` が残る。サブエージェントの会話の最初のチャンクで `agent_id` を持つ行が本体の行と別にでき、本体の行の `files` が変わらない。位置が後・前で違うチャンクなら、そのチャンクの結果が `offset_gap` で、同じ要求のほかのチャンクは `stored`。要約値が違えば、そのチャンクの結果が `log_changed`。落とす ID の末尾の行が多く項目が 100 個を超える要求で、超えるチャンクから後ろが `deferred` になり、`deferred` のチャンクの行は書かれない（それより前のチャンクは `stored` として書かれる）。長さ・SHA-256 の違い・同じ手元の会話のチャンクが 2 つ・17 個で 400。インデックスに本文から作った値が無い |

## 定期ジョブ

満たす決定: 決定 7 と、利用者を消したときの決定（設計書の決定の記録）、設計書の非機能の運用・保守性の行

分け方の理由: 起点（`createScheduledHandler`）と仕事（`purgeDeletedUsers`・`purgeRetiredMachines`）を分け、後の課題が同じ関数へ仕事を足すときは起点の仕事の並びに 1 行を足すだけにする。1 つのマシンの分を消す処理（`purgeMachine`）を分けるのは、途中で失敗したマシンだけを次の回へ残すためである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `createScheduledHandler` | `apps/api/src/entries/scheduled-fn.ts` | 新設 | `(deps: ScheduledDeps) => (event: unknown, context: Context) => Promise<void>` | 仕事の並び（`purgeDeletedUsers`・`purgeRetiredMachines` の順）を順に呼び、1 つの仕事の失敗でほかの仕事を止めない。利用者の分を先にするのは、同じ回のうちに登録解除したマシンの会話を消し始めるためである |
| `purgeDeletedUsers` | 同上 | 新設 | `(deps: ScheduledDeps) => Promise<UserPurgeReport>` | インデックス `purge-pending` で利用者の削除待ちの行（ソートキー `PURGE_USER`）を引き、1 人ずつ `purgeUser` を呼び、24 時間を超えて残る件数を数える |
| `purgeUser` | 同上 | 新設 | `(deps: ScheduledDeps, userId: Id<"usr">, remainingMs: () => number) => Promise<"done" \| "partial">` | 持ち主のパーティション `USER#<利用者>` の行を読み、(1) 登録を解除していないマシンを `buildRetire`（`owner_deleted`）で 1 台ずつ登録解除し、接続を切る。(2) どのマシンにも削除待ちのフラグ（`MACHINE#<マシン>` / `PURGE`）が残っていなければ、パーティション `USER#<利用者>` の行（マシン・接続・最終閲覧時刻・マシンの数）を 25 件ずつ消し、最後に利用者の削除待ちの行を消す。フラグが残っていれば、マシンの会話は `purgeRetiredMachines` が消すので、次の回に回す（`"partial"`） |
| `purgeRetiredMachines` | 同上 | 新設 | `(deps: ScheduledDeps) => Promise<PurgeReport>` | インデックス `purge-pending` でフラグの立つマシン（ソートキー `PURGE`）を引き、1 つずつ `purgeMachine` を呼び、24 時間を超えて残る件数を数える |
| `purgeMachine` | 同上 | 新設 | `(deps: ScheduledDeps, machineId: Id<"mch">, remainingMs: () => number) => Promise<"done" \| "partial">` | パーティション `MACHINE#<マシン>` のフラグを除く行（手元の会話・末尾・チャンク）を 25 件ずつ消し、残りが無ければフラグを消す |

- `purgeMachine`
  - 事後条件: `"done"` のとき、パーティション `MACHINE#<マシン>` に行が無い
  - 副作用: テーブル `local` の行を消す

マシンの行（`USER#<持ち主>` / `MACHINE#<マシン>`）は、`purgeMachine` では消さない。machine.md のとおり登録を解除した後も残す。接続の行は `machines.delete` が同じトランザクションで消している。利用者を消したときだけ、`purgeUser` がマシンの行も消す（マシンの名前とキーのフィンガープリントは、消した利用者に結び付く値なので残さない。Value 5）。

利用者を消したときの受け渡し:

- 利用者のアカウントを消す操作は、この課題の外（全体の開発計画の #131「退会と削除」）が作る。その操作は、利用者の行を消すトランザクションに、テーブル `local` の利用者の削除待ちの行 `USER#<利用者>` / `PURGE_USER` を無いときだけ作る 1 項目を足す（`putIfAbsent`、`onConflict: "return_existing"`）。行の形（`userPurgeMarkRow`。`user_id`・`requested_at`・`purge_pending`）とキーの関数はスキーマの正本の `rows/local.ts` に置き、#131 はそれを使う。#131 が `apps/api/src/modules/machines/` を import することは無い
- 受け渡しを行にするのは、利用者の行を消すことと削除の依頼を 1 回のトランザクションで確定させ、どちらかだけが残ることを無くすためである。イベントの仕組み（EventBridge・DynamoDB Streams）を足さず、今の定期ジョブとスパースインデックス `purge-pending` で拾う
- 依頼から登録解除までは最大で定期ジョブの間隔（10 分）かかる。その間の nd ランタイムの要求は通りうるが、登録解除の後に会話の行ごと消すので、残らない。消した利用者は画面にサインインできないので、その間に会話を読まれることは無い
- #131 ができるまでは、運用の人が同じ行を書けば同じ処理が動く（手順は運用の文書）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `purgeMachine` | 消す途中の障害 | DynamoDB の障害 | 書き込み | 止める（フラグを残して `"partial"`） | 無し | 次の回が残りを消す |
| `purgeMachine` | 関数の残り時間が 30 秒を切る | 行が多い | `remainingMs` | 止める（フラグを残して `"partial"`） | 無し | 次の回が続きを消す |
| `purgeUser` | 登録解除の書き込みが条件に外れる | 同じ回にそのマシンの要求が先に書いた | DynamoDB の条件 | 既定値で続ける（そのマシンを次の回に回し、`"partial"`） | 無し | 次の回が読み直して登録解除する |
| `purgeUser` | 消す途中の障害・残り時間が 30 秒を切る | DynamoDB の障害・行が多い | 書き込み・`remainingMs` | 止める（削除待ちの行を残して `"partial"`） | 無し | 次の回が続きを消す |
| `purgeDeletedUsers` | 依頼から 24 時間を超えて残る | 削除処理が続けて失敗する | `requested_at` と今の時刻 | 既定値で続ける（件数をログの error に出す） | 運用の通知（ログの error を拾う警報） | 次の回も続ける |
| `purgeRetiredMachines` | フラグを立ててから 24 時間を超えて残る | 削除処理が続けて失敗する | `deleted_at` と今の時刻 | 既定値で続ける（件数をログの error に出す） | 運用の通知（ログの error を拾う警報） | 次の回も続ける |
| `createScheduledHandler` | 仕事が投げる | 想定の外の障害 | `try` | 既定値で続ける（ログの error、次の仕事へ） | 同上 | 次の回 |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 前の回が終わる前の次の回 | 同じマシンの行 | 取らない。消す処理は何度行っても同じ結果になる | フラグは残りが無いときだけ消すので、消し残らない |
| `purgeUser` と、そのマシンの nd ランタイムのリクエスト | マシンの行 | 登録解除はマシンの行の版を条件にする（`machines.delete` と同じ） | 負けたら次の回に読み直す。登録解除の後の要求は 2 の行で 401 |
| `purgeUser` と `purgeRetiredMachines`（同じ回・次の回） | マシンの削除待ちのフラグ | `purgeUser` は、フラグが 1 つでも残る間は `USER#` のパーティションを消さない | マシンの行を消す前に会話が消え終わる |
| 削除処理と nd ランタイムのリクエスト | 登録を解除したマシンの行 | 登録を解除したマシンの要求は 2 の行で 401 になり、何も書かない | 無し |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `purgeRetiredMachines` | 引いたマシンの数・消し終えた数・残した数・24 時間を超えた数 | ログの info。24 時間を超えた数が 1 以上なら error | マシンの名前・利用者の ID・本文 |
| `purgeDeletedUsers` | 引いた利用者の数・登録解除したマシンの数・消し終えた数・残した数・24 時間を超えた数 | ログの info。24 時間を超えた数が 1 以上なら error | 利用者の ID・マシンの名前・本文 |

### 既存の部品の再利用

| 新設する関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `createScheduledHandler` | `apps/api/src/entries/` の起点（`api-fn.ts`・`census.ts`） | `ls apps/api/src/entries` | 定期の起点は無い。ログと時計の作り方は `api-fn.ts` に倣う |
| `purgeRetiredMachines` | `Db.queryIndex`（`packages/core/src/db.ts`） | ファイルを読んだ | 使う |
| `purgeMachine` | `Db.query`・`Db.transactWrite` | 同上 | 使う |
| `purgeUser` | 手元のマシンのモジュールの `buildRetire` | この文書の「手元のマシンのモジュール」 | 使う（起点のファイルから `modules/machines` の入口を読む。モジュールどうしの import ではない） |

### 単体テストの観点

`apps/api/test/scheduled-fn.test.ts` に置く。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `purgeMachine` | 手元の会話とチャンクの行が消え、フラグが消える。マシンの行は残る | 行が 0 件。25 件ちょうど | 途中の障害でフラグが残り、次の呼び出しで残りが消える |
| `purgeRetiredMachines` | フラグの立つマシンだけを消す | 登録を解除してから 24 時間ちょうどは error を出さない | 24 時間を超えた件数が error に出る |
| `purgeUser` | 2 台のマシンを持つ利用者の削除待ちの行で、1 回目に 2 台が `owner_deleted` で登録解除され接続の行が消える。マシンの会話が消えた後の回に、`USER#` のパーティションの行と削除待ちの行が消える | マシンが 0 台の利用者は 1 回目で消し終える。登録待ちのマシンも登録解除する | 登録解除が条件に外れたマシンが次の回に回る。マシンのフラグが残る間はマシンの行が消えない |
| `purgeDeletedUsers` | 利用者の削除待ちの行だけを引き、マシンのフラグを引かない | 依頼から 24 時間ちょうどは error を出さない | 24 時間を超えた件数が error に出る |
| `createScheduledHandler` | 仕事を順に呼ぶ | — | 仕事が投げても関数は正常に終わる |

## スタック

満たす決定: 決定 1・3・5・7・10・11 と、量の上限・版の食い違い・利用者を消したときの決定（設計書の決定の記録）

分け方の理由: 量の上限と最小の版は、設置の設定（`settings.ts` の `local`）から `localValues` で既定を入れた値を読み、API の関数と WebSocket の関数の環境変数へ入れる。上限を変えるのは設置の設定を直して反映し直すときだけで、画面からは変えない。表は今の `ServiceTable` が `TABLES` の定義から作るので、`tables.ts` に `local` を足せば `app-stack.ts` は 1 行を足すだけになる。暗号化のキーだけは表の定義に持たず、`ServiceTable` の任意の引数で受ける。KMS のキー・WebSocket API・定期ジョブ・配布物は、`AppStack` のコンストラクターが長いので private のメソッドに分ける（今の `addGithubIdpFunction` に倣う）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `ndRuntimeDownloadName` | `infra/lib/naming.ts` | 新設 | `(sha256Hex: string) => string` | `downloads/nd-runtime-<SHA-256 の先頭 12 字>.mjs` を返す |
| `ServiceTable` のコンストラクター | `infra/lib/service-table.ts` | 変更 | 変えない（`ServiceTableProps` に任意の `encryptionKey` を足す） | 責務を足す: `encryptionKey` があれば、表の暗号化をそのキーのカスタマーマネージドキーにする |
| `AppStack` のコンストラクター | `infra/lib/app-stack.ts` | 変更 | 変えない（`AppStackProps` に任意の `ndRuntimeBundlePath` を足す） | 責務を足す: 表 `local`（専用の KMS のキー）・エンドポイント `machine` の経路（JWT の認可なし）・WebSocket API・定期ジョブ・配布物。`localValues(settings)` の値を、API の関数と WebSocket の関数の環境変数 `LOCAL_MAX_STORED_BYTES`・`LOCAL_MAX_REQUESTS_PER_MINUTE`・`LOCAL_MAX_MACHINES_PER_USER`・`ND_RUNTIME_MIN_VERSION` に入れる |
| `addLocalKey` | 同上 | 新設 | `(props: { names: Names }) => IKey` | 表 `local` を暗号化する KMS のキーを作る。キーの自動の入れ替えを有効にし、スタックを消してもキーを残す。使えるのは表を読み書きする関数のロールだけにする |
| `addMachineSocket` | 同上 | 新設 | `(props: { names: Names; table: ServiceTable; apiFunction: IFunction }) => { url: string; managementEndpoint: string }` | WebSocket API とステージを作り、`$connect` と `$default` を `machine-socket-fn` の関数へつなぐ。API の関数に接続を管理する権限（`execute-api:ManageConnections`）を与え、両方の関数に `MACHINE_SOCKET_URL`・`MACHINE_SOCKET_ENDPOINT` を渡す |
| `addLocalPurgeSchedule` | 同上 | 新設 | `(props: { table: ServiceTable; names: Names; socketEndpoint: string }) => NodejsFunction` | 定期ジョブの関数と、EventBridge Scheduler の 10 分ごとのスケジュールを作る。利用者を消したときに接続を切るため、関数に接続を管理する権限と `MACHINE_SOCKET_ENDPOINT` を与える |
| `localValues` | `packages/contracts/src/settings.ts` | 新設 | `(s: Settings) => LocalValues` | 設置の設定の `local`（`max_stored_mb_per_machine`・`max_requests_per_minute`・`max_machines_per_user`・`min_runtime_version`。どれも任意）に `LOCAL_LIMIT_DEFAULTS` と `ND_RUNTIME_MIN_VERSION` の既定を入れた値を返す |
| `addNdRuntimeDownload` | 同上 | 新設 | `(props: { bucket: IBucket; distribution: IDistribution; bundlePath: string }) => { url: string; sha256: string }` | バンドルしたファイルの SHA-256 を合成のときに求め、`/downloads/` へ置き、URL と値を返す |

- `addNdRuntimeDownload`
  - 事前条件: `npm run build:web` の前段で `apps/nd-runtime/dist/nd-runtime.mjs` ができている。そのために、`package.json` の `build:web` に `npm run build -w apps/nd-runtime` を前置きする
  - 副作用: 合成のときにファイルを読む。置き場所は画面の配信のバケットで、`prune: false` のまま古いファイルを残す

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `settingsSchema`（`local` の形） | 数が範囲の外（保存の量 1〜102,400 MB・要求 30〜6,000 本・マシン 1〜100 台）・版が semver でない・最小の版が `ND_RUNTIME_MIN_VERSION` より低い | 設置の設定の誤り | `parseSettings` | 止める | `npm run nd-setup -- diff` が設定のキーと理由を出して止まる | 設定を直してやり直す |
| `addNdRuntimeDownload` | バンドルしたファイルが無い | nd ランタイムをバンドルしていない | 合成 | 止める（合成で投げる） | `npm run nd-setup -- diff` と準備のステージが失敗する | `npm run build:web` を打ってやり直す |

`addLocalKey`・`addMachineSocket`・`addLocalPurgeSchedule` は、合成の時に失敗する入力を持たない。

### 既存の部品の再利用

| 新設する関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `addLocalPurgeSchedule` | `aws-cdk-lib/aws-scheduler` の `Schedule`・`ScheduleExpression.rate` と `aws-scheduler-targets` の `LambdaInvoke` | `infra/package.json` の `aws-cdk-lib` 2.277.0 | 使う（未確認: 2.277.0 で安定版であることを実装で型から確認する） |
| `addMachineSocket` | `aws-cdk-lib/aws-apigatewayv2` の `WebSocketApi`・`WebSocketStage` と `aws-apigatewayv2-integrations` の `WebSocketLambdaIntegration` | `infra/package.json` の `aws-cdk-lib` 2.277.0 | 使う（未確認: 実装で型から確認する）。名前は AGENTS.md の決まりのとおり実際の値をリポジトリに書かない |
| `addLocalKey`・`ServiceTable` | `aws-kms` の `Key` と `aws-dynamodb` の `TableEncryptionV2.customerManagedKey` | 同上 | 使う |
| `addNdRuntimeDownload` | `BucketDeployment`・`Source.asset`（今の `WebDeployment`） | `infra/lib/app-stack.ts` を読んだ | 使う。`destinationKeyPrefix` で `downloads/` に置く |
| `ndRuntimeDownloadName` | `naming.ts` の名前の関数 | ファイルを読んだ | 同じ形で足す |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `AppStack`（`infra/test/app-stack.test.ts`） | 表 `local` が TTL とインデックス `purge-pending` とカスタマーマネージドキーの暗号化を持つ。WebSocket API が `$connect` と `$default` を持ち、API の関数が接続を管理する権限を持つ。API の関数が `LOCAL_TABLE`・`MACHINE_SOCKET_URL`・`MACHINE_SOCKET_ENDPOINT`・`ND_RUNTIME_DOWNLOAD_URL`・`ND_RUNTIME_SHA256` を持つ。本文の S3 の保存先が無い | — | — |
| `ServiceTable` | `encryptionKey` を渡すとカスタマーマネージドキーになり、渡さなければ今のまま | — | — |
| `AppStack`（量の上限と版） | 設置の設定に `local` が無ければ、両方の関数の環境変数が既定の値になる。`local` の値を入れるとその値になる。定期ジョブの関数が接続を管理する権限を持つ | 要求 30 本・6,000 本ちょうどが通る | — |
| `settingsSchema`・`localValues`（`packages/contracts/test/settings.test.ts`） | `local` を省いた設定で既定が入る | 範囲の両端が通る | 範囲の外・`1.0`・既定より低い最小の版で落ちる |
| `ApiRoutes`（`infra/test/api-routes.test.ts`） | エンドポイント `machine` の 2 経路が JWT の認可を持たずに作られる | — | 知らないエンドポイントで投げる |
| `addLocalPurgeSchedule`（`infra/test/scheduled.test.ts`） | rate 10 分のスケジュールが定期ジョブの関数を指す | — | — |
| `addNdRuntimeDownload` | 置き場の名前が SHA-256 の先頭 12 字を持つ | — | ファイルが無いと合成で投げる |
