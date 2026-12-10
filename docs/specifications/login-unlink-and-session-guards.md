# ログインの連携の解除とサインインを守る横断の部品

## 概要

ログインの連携の解除（`logins.delete`）とサインイン（`sessions.create`）・サインアウト（`sessions.delete`）が、同時に届いた要求や送り直しで状態を壊さないよう、スキーマの正本（`packages/contracts`）・横断の部品（`packages/core`）・アプリのスタック（`infra`）に次の 4 つの仕組みを置いている。

| 仕組み | 防ぐこと |
| --- | --- |
| 解除の予約と実行のリース | 2 つのログインの連携を同時に解除したときや、解除が途中で止まった後に、最後に残るログインの Cognito の利用者まで消すこと。作り直された同じ名前の Cognito の利用者に、古い削除が作用すること |
| 結果の照会 | 結果を知るための送り直しが、冪等キーの保持期限（24 時間）の後に届いて、新しい連携の解除として実行されること |
| サインアウトしたセッションの照合 | サインアウトしたセッションが、初めてのサインインを確定することと、保存済みのサインインの成功を受け取ること |
| 取り消しの行を残す長さと token の寿命 | サインアウトの送り直しを受け付ける間に取り消しの行が消え、1 回目と違う取り消しの時刻を返すこと |

`logins.delete`・`sessions.create`・`sessions.delete`・`users.get` のハンドラーと画面は、利用者とチームの課題（ [#4](https://github.com/devbasex/nd-factory/issues/4) ）が実装する。この文書は、今のコードにある部品と、ハンドラーがその部品をどう使うかの契約を書く。手順の全体（解除の手順の (1)〜(4)・付け替え・画面の扱い）は、全体の設計の文書が正である（「関連リンク」）。

## 用語

語の意味は [用語集](../glossary.md) に従う。「ログインの連携の解除」「解除の予約」「結果の照会」は用語集にある。用語集に無い語のうち、この文書で使うものは次のとおりである。

| 語 | 意味 |
| --- | --- |
| 実行のリース | 解除の予約の中にある、Cognito を呼んでよい実行を 1 つに限る期限付きの権利。予約の行の `attempt_id`・`lease_key`・`lease_until` で表す |
| 実行の ID | `dispatch` がアイテムの処理を始めるときに作る UUID（`HandlerContext.attemptId`）。同じアイテムの確定の組み直しでハンドラーを呼び直すときだけ同じ値を渡す |
| 要求元の件 | `dispatch` が人の書き込みに足す、要求を送ったセッションの照合の件。人は対応の行と取り消しの行の 2 件、まだ結んでいない人の `sessions.create` は取り消しの行の 1 件 |
| 対応の行 | Cognito の主体の対応の行（`COGNITO#<sub>` / `COGNITO`） |
| 取り消しの行 | セッションの取り消しの行（`COGNITO#<sub>` / `REVOKED#<origin_jti>`） |
| まだ結んでいない人 | 対応の行を持たず、`sessions.create` だけを呼べる主体（`Principal` の `newcomer`） |

## 構成要素と責務

| 要素 | ファイル | 責務 |
| --- | --- | --- |
| API の関数の時間の値 | `packages/contracts/src/api-timing.ts` の `API_FUNCTION_TIMING` | 関数のタイムアウトと、実行のリースの長さを作る 3 つの長さを持つ |
| token の寿命 | `packages/contracts/src/tokens.ts` の `REFRESH_TOKEN_LIFETIME_MS`・`ACCESS_TOKEN_LIFETIME_MS` | アプリのクライアントの refresh token と access token の寿命を持つ |
| 解除の予約の行 | `packages/contracts/src/rows/users.ts` の `loginDeleteRow`・`loginDeleteKey`・`loginDeleteCodec`、`tables.ts` の `login_delete` | 予約の行の形・キー・読み書きの定義を持つ |
| 操作の定義 | `packages/contracts/src/operations/users.ts`・`operation.ts`・`operations/marks.ts` | `logins.delete` の `result_only` と理由のコード、`users.get` の `delete_pending`、操作の定義の `resultOnlyField` を持つ |
| リースの長さ | `packages/core/src/idempotency.ts` の `IDEMPOTENCY_LEASE_MS`・`LOGIN_DELETE_LEASE_MS` | 2 つのリースの長さを `API_FUNCTION_TIMING` から作る |
| 冪等キーの行を読むだけの関数 | `packages/core/src/idempotency.ts` の `readIdempotency` | リースを取得せずに冪等キーの行を読み、4 つの状態を返す |
| 取り消しの行を残す長さ | `packages/core/src/auth/authenticate.ts` の `SESSION_REVOKED_KEEP_MS`・`SESSION_REVOKED_KEEP_MARGIN_MS` | 2 つの寿命・猶予・余裕の和を持つ |
| `dispatch` の照合と冪等キーの段 | `packages/core/src/dispatch/dispatch.ts`・`types.ts` | 要求元の件と予約の件を 1 つのトランザクションで打つ。実行の ID を作る。確定しない戻り値と結果の照会を扱う。サインアウトしたセッションを照合する |
| アプリのスタック | `infra/lib/app-stack.ts` | API の関数のタイムアウトと、画面のアプリのクライアントの token の寿命を、上の定数で指定する |

## 背景

解除の手順の確保（最後のログインを残す条件）は Cognito の利用者を消した後に確定していたため、同時の解除と途中で止まった解除を止められなかった。結果を知るための送り直しが新しい連携の解除にならない条件は画面の側にしか無く、サインアウトの照合は認証の時点にしか無く、取り消しの行を残す長さはサインアウトの猶予を数えていなかった。それぞれの解き方の判断は次のとおりである。

| 判断 | 理由 |
| --- | --- |
| 予約を利用者の行と別の行にし、要求元の件と同じトランザクションで条件付きで取る | 最後のログインを残す条件は利用者の単位で決まる。利用者の行は多くの書き込みが全体を置き換えるため、同じ行に列を足すと予約が消えるか、無関係な書き込みを組み直しへ巻き込む |
| 予約は期限で消さず、実行のリースだけに期限を持たせる | 止まった解除の削除が済んだかは行から分からない。予約が期限で消えると、その間に別のログインの連携を解除でき、最後の Cognito の利用者が消える |
| リースの保持者を冪等キーではなく実行の ID で表す | 同じ冪等キーの送り直しと同じ実行の中の組み直しは、冪等キーでは区別できない。送り直しが期限の前に引き継ぐと、網の中で遅れた前の削除が作り直された利用者を消し得る |
| リースの長さを、タイムアウト・署名の有効期間（5 分）・処理の余裕（1 分）・時計のずれの余裕（1 分）の和にし、スタックと同じ定数から作る | `AdminDeleteUser` などは利用者の名前しか受けず、`sub` で作用を限れない。前の保持者の要求が引き継ぎの前に届いて処理を終えるか拒まれるよう、待つ長さで順序を作る |
| 結果の照会を、アイテムの項目 `result_only` で表す | 画面は要求が API に届く時点を決められない。項目にすれば、操作の表・認可・冪等キーの区切りは `logins.delete` のまま使える |
| 結果の照会はリースを取らず、取り直さない | 照会がリースを取り直すと、利用者が結果を見る前に連携の解除が進む |
| まだ結んでいない人の取り消しの照合を、ハンドラーではなく `dispatch` が足す | 人の書き込みの照合は既に `dispatch` が足しており、同じ場所に置けばハンドラーが照合を忘れても確定に入る |
| 保存済みの成功を返す前の照合は `sessions.create` だけに掛け、主体は問わない | サインインの成功は画面がセッションの開始として扱う。ほかの操作の保存済みの結果は、返してもセッションに新しい権限を渡さない |
| 照合に失敗したサインインは 409 `state_mismatch` にする | 人の `sessions.create` の同じ照合の失敗と同じ結果にし、画面の扱いを 1 つにする |
| 取り消しの行を残す長さを、2 つの寿命と猶予の和に余裕の 1 日を足した長さにする | そのセッションの最後の access token の期限はサインインから最大 30 日 15 分後で、サインアウトの送り直しはそこから 30 日受け付ける。余裕は時計のずれと `exp` の丸めを吸収する |
| スタックがすべてのアプリのクライアントの寿命を定数で指定し、合成の結果で全件を検査する | CDK の既定の access token の寿命は 60 分で、指定しなければ計算に使う 15 分より長くなる |

AWS の文書で裏付けられない 2 つの前提を置いている。前提 P1 は、AWS が受け付けた Cognito の要求が処理の余裕（1 分）の内に処理を終えること。前提 P2 は、リースを引き継ぐ実行（Lambda）の時計が、AWS の時計より時計のずれの余裕（1 分）を超えて進まないことである。どちらかが破れると、作り直された利用者に古い削除が作用する順序を止められない。

## 対象範囲

- 含む: 上の構成要素の表のコードと、そのテスト
- 含まない: `logins.delete`・`sessions.create`・`sessions.delete`・`users.get` のハンドラー、連携の解除で使う Cognito を呼ぶアダプター、画面の自分の設定（R14）とサインイン（R1）の扱い。これらは #4 が実装する（「外部連携」に渡す契約を書く）

## 仕様

### 集約

| 集約 | 根 | 書き換えてよいもの |
| --- | --- | --- |
| 利用者 | 利用者の行。ログインの組・IdP の主体の一意の行・対応の行・解除の予約を含む | `logins.delete`・`logins.create`・`sessions.create` のハンドラーと `dispatch` |
| セッション（Cognito の `sub` とセッションの識別子の組） | 取り消しの行 | `sessions.delete` のハンドラーだけが書く。`dispatch` は照合だけを行う |
| 冪等キーの行 | 冪等キーの行 | `dispatch` の冪等キーの部品。結果の照会は読むだけ |

### 常に成り立つ条件

| # | 条件 | 縛るテスト |
| --- | --- | --- |
| L1 | 解除の予約は利用者に 1 つだけで、予約を持ち、実行のリースの期限の前にいる要求だけが Cognito の利用者に働きかける | `packages/core/test/dispatch.test.ts`（予約の件が条件を満たさなければ何も書かない） |
| L2 | 予約を新しく取るトランザクションと確定のトランザクションは、`login_count` が 2 以上であることを条件に持つ | #4 のハンドラーのテスト |
| L3 | 予約があるログインは、付け替えで結び直さない | #4 のハンドラーのテスト |
| L4 | 実行のリースの長さは、合成される API の関数のタイムアウト・署名の有効期間・処理の余裕・時計のずれの余裕の和である | `packages/core/test/idempotency.test.ts`・`infra/test/app-stack.test.ts` |
| L5 | 予約の行は、予約したログインの連携の解除を確定するトランザクションでだけ消える。期限の列と TTL の列を持たない | `packages/contracts/test/rows.test.ts` |
| L6 | 1 つのリースの間に、`AdminUserGlobalSignOut` と `AdminDeleteUser` をそれぞれ 1 回だけ送り、SDK の自動の再試行で送り直さない | #4 の Cognito を呼ぶアダプターのテスト |
| L7 | 連携の解除で使う Cognito のクライアントは `disableClockSkewCorrection: true` で作り、署名の時刻を `lease_until` と同じ時計（`Date.now()`）で数える | #4 の Cognito を呼ぶアダプターのテスト |
| K1 | `result_only` が真のアイテムは、冪等キーの行がどの状態でも、行を作らず、更新せず、取り直さず、ハンドラーを呼ばない | `packages/core/test/dispatch.test.ts`・`idempotency.test.ts` |
| K2 | 結果の照会は、保存済みの結果があり保持期限の前のときだけ、保存された結果（成功かアイテムの失敗）をそのまま返す | 同上 |
| K3 | フィンガープリントは `result_only` を除いて作る | `packages/core/test/dispatch.test.ts` |
| S1 | 取り消しの行があるセッションの `sessions.create` は、確定せず、保存済みの成功も返さない（主体によらない） | `packages/core/test/dispatch.test.ts` |
| S2 | まだ結んでいない人の確定の条件に、対応の行があることを含めない | 同上 |
| R1 | 取り消しの行を残す長さは、refresh token の寿命・access token の寿命・サインアウトの猶予の和より長い | `packages/core/test/auth.test.ts` |
| R2 | 合成したすべてのアプリのクライアントの 2 つの寿命が、定数と同じである | `infra/test/app-stack-login.test.ts` |

### 外へ働きかける直前の照合（`checkRequester`）

ハンドラーは `HandlerContext.checkRequester` を 2 つの呼び方で使う（型 `CheckRequester`）。呼べるのは、操作の定義がリクエストの中で外へ働きかける操作の印（`syncOutbound`。[スキーマの正本と横断の部品の操作の表](./contracts-and-core.md#操作の表)）を持つ操作のハンドラーだけである。印を持たない操作のハンドラーが呼ぶと、`dispatch` は照合を打たず、操作の名前を `error` のログに出し、要求全体の 503 `unavailable` にする。例外は控えてから投げるため、ハンドラーが例外を握っても 503 になる。印の付け忘れを最初の呼び出しで止めるためである（印を持たない操作の確定しなかった借りは、借りの期限の後に中身の違う送り直しで取り直されるため、外へ働きかけると働きかけが 2 回起こりうる）。

| 呼び方 | 動作 | 戻り値 |
| --- | --- | --- |
| 引数なし | 要求元の件だけを 1 つのトランザクションで打つ。照合の要らない主体と操作では打たない | 条件を満たせば `true`、満たさなければ `false` |
| 件の並び `writes` を渡す | 要求元の件と渡した件を 1 つのトランザクションで打つ。1 件でも条件を満たさなければ、どの件も書かない | `RequesterVerdict` |

```ts
export type RequesterVerdict =
  | { readonly kind: "committed" }
  | { readonly kind: "requester_failed" }
  | { readonly kind: "write_failed"; readonly failed: readonly number[] };
```

- `failed` は渡した `writes` の中の番号（0 始まり、小さい順）である
- 要求元の件と同じ行を指す件は、`mergeByRow` が条件を AND でつないだ 1 件にまとめる。要求を送ったセッション自身のログインの連携を解除するとき、要求元の対応の行と解除するログインの対応の行が同じ行になる。まとめた 1 件が条件を満たさなければ `requester_failed` を返す
- `requester_failed` と `false` のときは、ハンドラーの戻り値によらず `dispatch` がアイテムを 409 `state_mismatch` にし、何も確定しない（冪等キーの済みの行も書かない）
- `write_failed` のアイテムの結果はハンドラーが決める
- 渡した件どうしが同じ行を指すと、`writeAtomically` が `WriteSpecError` で断り、要求全体の 503 `unavailable` になる
- 表に届かないときは、例外を控えて要求全体の 503 `unavailable` にする。ハンドラーが例外を握っても `dispatch` が止める。トランザクションが確定した後に応答を失った場合を含むため、件が確定したかどうかは分からない

`mergeByRow` は確定の組み立て（`compose`）と同じ関数で、同じ行を指す件のうち片方が照合（`check`）のものを 1 件にまとめ、件ごとの持ち主を残す。

### 実行の ID と、結果を確定しない戻り値

- `prepare` がアイテムごとに `uuid` の `v4` で実行の ID を 1 つ作り、`handle` に渡す。確定の組み直しの呼び直しは、`Handled` に持たせた同じ値で呼ぶ。同じ冪等キーの送り直しと次のアイテムは別の値になる
- ハンドラーが `HandlerOutput` に `unsettled: true` を返すと、`dispatch` はアイテムを 409 `in_progress` にする。`result`・`writes`・`conflicts` を読まず、状態の書き込み・アイテムの記録の行・冪等キーの済みの行を書かず、冪等キーのリースも解放しない。冪等キーのリース（`IDEMPOTENCY_LEASE_MS`）の後に同じ冪等キーで送り直すと、ハンドラーがもう一度呼ばれる

`handle` の戻り値の判定は、上から順に当てる。

| 条件 | 結果 |
| --- | --- |
| `checkRequester` が表に届かなかった | 控えた例外を投げる（要求全体の 503） |
| 要求元の照合に失敗した | 409 `state_mismatch` |
| 戻り値の `unsettled` が `true` | 409 `in_progress` |
| ほか | `checkOutput` で戻り値の形を照らし、確定へ進む |

### 解除の予約とリースの長さ

予約の行の列と、書き方の条件は次のとおりである。条件を組むのは #4 のハンドラーで、`dispatch` は渡された件を打つだけである。

| 書き方 | 条件 |
| --- | --- |
| 新しく取る | 行が無いこと |
| 引き継ぐ（別の実行） | `lease_until` が今より前であること。冪等キーが同じかどうかは問わない |
| 延長する（同じ実行の組み直し） | `attempt_id` が自分の実行の ID であること。`attempt_id` は変えない |
| 消す（解除の確定） | `attempt_id` が自分の実行の ID であること |

新しく取るときを除き、どの書き方も `idp`・`subject`・`cognito_sub` が自分の値と同じことを条件に持つ。

リースの長さは次の値である。

| 定数 | ファイル | 値 |
| --- | --- | --- |
| `API_FUNCTION_TIMING` | `packages/contracts/src/api-timing.ts` | `functionTimeoutSeconds: 10`・`signedRequestMaxAgeSeconds: 300`・`processingMarginSeconds: 60`・`clockSkewMarginSeconds: 60` |
| `LOGIN_DELETE_LEASE_MS` | `packages/core/src/idempotency.ts` | 4 つの和 × 1000（430,000。7 分 10 秒） |
| `IDEMPOTENCY_LEASE_MS` | `packages/core/src/idempotency.ts` | `functionTimeoutSeconds` の 2 倍 × 1000（20,000） |

アプリのスタックは API の関数のタイムアウトを `Duration.seconds(API_FUNCTION_TIMING.functionTimeoutSeconds)` で指定する。DB の用意の関数のタイムアウト（`DB_PREP_TIMING`）は別の定数である。

### 結果の照会

`logins.delete` のアイテムは、省略可能な `result_only`（`true` だけを受ける。`false` は 400 `item_invalid`）を持つ。操作の定義は、結果の照会を表す項目の名前を `resultOnlyField` で宣言する（`logins.delete` は `"result_only"`、ほかの操作は `null`）。`defineOperation` は、冪等キーを持たない操作が宣言したときと、宣言した名前の項目がアイテムの形に無いとき（形が未定の操作を除く）に、モジュールの読み込みで投げる。

`dispatch` の冪等キーの段（`claimItem`）は次の順に進む。

1. 冪等キーが無ければアイテムの 400 `item_invalid`
2. `op.resultOnlyField` の項目を、値の有無によらず除いたアイテムでフィンガープリントを作る（K3）
3. その項目が `true` なら `lookUpResult` の結果を返す。リースを取得せず、ハンドラーを呼ばない（K1）
4. ほかは `claimIdempotency` でリースを取りに行く（リースの期限の後に中身の違う送り直しを取り直してよいかを `retakeOnChange: !op.syncOutbound` で渡す。`logins.delete` は外へ働きかける操作のため偽で、中身の違う送り直しは 422 `idempotency_key_reused`）

`readIdempotency` は冪等キーの行を強整合で 1 回読み、上から順に当てて状態を返す。`lookUpResult` がアイテムの結果に変える。

| 冪等キーの行 | `readIdempotency` | アイテムの結果 |
| --- | --- | --- |
| 無い | `unknown` | 409 `result_unknown` |
| 保持期限（`expire_at`）を過ぎた（フィンガープリントの違いを問わない） | `unknown` | 409 `result_unknown` |
| フィンガープリントが違う | `reused` | 422 `idempotency_key_reused` |
| 済みの行 | `replay` | 保存した結果をそのまま返す（成功でも失敗でも）。返した番号を控え、全部か無かでその要求のアイテムが確定しなくても置き換えない |
| リースの行で期限の前 | `in_progress` | 409 `in_progress` |
| リースの行で期限を過ぎた | `unknown` | 409 `result_unknown` |

- どの結果でも、冪等キーの行と状態の行を書かず、アイテムの記録の行も書かない。要求の要約の行は、ほかの要求と同じく `finish` が書く
- 行を読めない形（`IdempotencyRowError`）と表の失敗は投げ、要求全体の 503 `unavailable` にする。`unknown` と答えると、結果が残っているのに送り手が送り直しをやめるためである
- `readIdempotency` のログは、操作の名前と結果の種類だけを info で出す

### サインアウトしたセッションの照合

`revocationKeyOf` が、要求のセッションの取り消しの行のキーを組む。人は `cognitoSub` と `sessionId`、まだ結んでいない人は `login.cognitoSub` と `login.sessionId` から組み、ほかの主体は `null` を返す。

| 時点 | 対象 | 照合 |
| --- | --- | --- |
| 確定のトランザクション（`requesterGuards`） | 人の書く操作（`sessions.delete` を除く） | 対応の行が主体の利用者と `bound_auth_time` を指すことと、取り消しの行が無いことの 2 件 |
| 同上 | まだ結んでいない人の `sessions.create` | 取り消しの行が無いことの 1 件だけ。対応の行の存在は条件にしない（S2） |
| 保存済みの成功を返す前（`signedOut`） | `sessions.create` の保存済みの成功（主体によらない） | 取り消しの行を強整合で読む。行があれば `expire_at` によらず 409 `state_mismatch` にし、保存済みの成功を返さない |

- 確定の照合に失敗したときは、既存の `verdictOf` がアイテムを 409 `state_mismatch` にする
- 保存済みの失敗と、ほかの操作の保存済みの結果は読まない
- `signedOut` の読みが失敗したら要求全体の 503 `unavailable` にする。この経路は何も書いていないため、同じ冪等キーで送り直せる
- 判定の時点はこの読みである。読みの後に確定したサインアウトは、画面が成功を受けたときの照合で捨てる（[画面の文書のサインアウトで消す](../design/screens.md#サインアウトで消す)）

### 取り消しの行を残す長さと token の寿命

| 定数 | ファイル | 値 |
| --- | --- | --- |
| `REFRESH_TOKEN_LIFETIME_MS` | `packages/contracts/src/tokens.ts` | 2,592,000,000（30 日） |
| `ACCESS_TOKEN_LIFETIME_MS` | 同上 | 900,000（15 分） |
| `SESSION_DELETE_EXPIRED_GRACE_MS` | `packages/core/src/auth/authenticate.ts` | 2,592,000,000（30 日）。`sessions.delete` が期限を過ぎた access token を受け付ける猶予 |
| `SESSION_REVOKED_KEEP_MARGIN_MS` | 同上 | 86,400,000（1 日） |
| `SESSION_REVOKED_KEEP_MS` | 同上 | 上の 4 つの和（5,271,300,000。61 日 15 分） |

- 取り消しの行の `expire_at` は、取り消しの時刻（`revoked_at`）に `SESSION_REVOKED_KEEP_MS` を足した時刻である。行を書くのは #4 の `sessions.delete` のハンドラーである
- 認証は、取り消しの行があれば `expire_at` によらずセッションを断つ
- アプリのスタックの画面のアプリのクライアント（`WebClient`）は、`accessTokenValidity` と `refreshTokenValidity` を 2 つの寿命の定数で指定する。アプリのクライアントを足すときも同じ定数で指定する（R2 のテストが全件を検査する）

## データ・設定

| 表 | パーティションキー / ソートキー | 列 | 書き方 |
| --- | --- | --- | --- |
| `db-users` | `USER#<利用者>` / `LOGIN_DELETE` | `user_id`・`idp`・`subject`（解除するログイン）・`cognito_sub`（予約を取ったときのログインの組の行の値）・`reserved_at`・`attempt_id`（UUID）・`lease_key`（UUID。リースを取得した要求の冪等キー）・`lease_until`・`schema_version`・`version`・`incarnation` | 上書きの行（`overwriteRow`）。TTL の列（`expire_at`）を持たない。行の種類の名前は `login_delete` |

`users.get` の結果のログインは `delete_pending`（真偽値、必須）を持つ。そのログインの連携の解除の予約があれば真である。

`logins.delete` の理由のコードに次の 2 つがある。

| 理由のコード | 状態コード | 意味 |
| --- | --- | --- |
| `login_delete_in_progress` | 409 | 別のログインの予約がある（結果の分からない解除を含む）か、同じログインの連携を別の要求が解除している最中のため、Cognito を呼ばずに終わった。連携の解除は確定していない |
| `result_unknown` | 409 | 結果の照会だけが返す。保存済みの結果が無く、連携の解除が確定したかを API は答えられない |

設定のファイルから受ける値は無い。長さと寿命はどれも定数である。

## 外部連携

| 相手 | 向き | 中身 |
| --- | --- | --- |
| #4 の `logins.delete` のハンドラー | 部品を使う | `ctx.attemptId`・`ctx.checkRequester(writes)`・`unsettled`・`loginDeleteCodec`・`LOGIN_DELETE_LEASE_MS`・理由のコード `login_delete_in_progress`。予約の行を強整合で読み、予約の件を `checkRequester` へ渡し、`committed` のときだけ Cognito を呼ぶ。同じログインのリースを、同じ冪等キーの前の実行が期限の前に持つとき（`attempt_id` が違い `lease_key` が自分の冪等キー）は `unsettled: true` を返す |
| #4 の `sessions.create` のハンドラー | 部品を使う | `loginDeleteKey`（付け替えの確定に予約が無いことの照合を足す）。まだ結んでいない人が、別の要求が先に結んだ同じ `sub` の一意の行を読んだときは、`auth_time` が `bound_auth_time` より前なら 409 `state_mismatch`、前でなければ対応の行の `ConditionCheck` を返して既にある利用者の成功にする。取り消しの行の照合はハンドラーが足さない |
| #4 の `sessions.delete` のハンドラー | 定数を使う | 取り消しの行の `expire_at` を `SESSION_REVOKED_KEEP_MS` で書く |
| #4 の `users.get` のハンドラーと画面 | 部品を使う | `loginDeleteCodec` と応答の `delete_pending`。画面は送り直しをすべて `result_only` つきで送り、409 `result_unknown` を「解除の結果は確認できなかった」の分岐で扱う |
| ダミーの送り手（`packages/contracts/src/client.ts`） | 未対応 | `dummyReplayOf`・`replayCheckOf` はアイテム全体からフィンガープリントを作り、結果の照会を扱わない。`result_only` を送る画面のコードを #4 が実装するときに、`resultOnlyField` を除き、記録が無ければ `result_unknown` を返す形にする |
| Amazon Cognito | スタックが指定する | 画面のアプリのクライアントの `AccessTokenValidity`・`RefreshTokenValidity` と単位（`TokenValidityUnits`） |
| AWS Lambda | スタックが指定する | API の関数の `Timeout` |

## エラー処理

| 場面 | 結果 | 書くもの | 送り直し |
| --- | --- | --- | --- |
| `checkRequester` が表に届かない | 要求全体の 503 `unavailable` | 分からない（確定していることがある） | 冪等キーのリースの後に同じ冪等キーで送り直せる。ハンドラーは予約の行を強整合で読み直して扱いを決める |
| 要求元の照合に失敗 | アイテムの 409 `state_mismatch` | 無し（冪等キーの済みの行も書かない） | 冪等キーのリースの期限の後に取り直せる |
| `unsettled: true` | アイテムの 409 `in_progress` | 無し。リースも解放しない | 冪等キーのリースの後に同じ冪等キーで送り直すとハンドラーが呼ばれる |
| 結果の照会で冪等キーの行を読めない | 要求全体の 503 `unavailable` | 無し | 同じアイテムを送り直せる |
| `signedOut` の読みが失敗 | 要求全体の 503 `unavailable` | 無し | 同じ冪等キーで送り直せる |

## セキュリティ

- 連携の解除は人だけの操作（`human_only`）で、委任の token と MCP のツールからは呼べない。`result_only` を足しても MCP の側に影響は無い
- 結果の照会も、形と認可の判定を通った後に冪等キーの行を読む
- `readIdempotency` のログに、冪等キーの値・フィンガープリント・保存した結果を出さない

## 運用

- 連携の解除が途中で止まると、利用者が同じログインを改めて解除するまで、ほかのログインの連携を解除できず、止まったログインでのサインイン（付け替え）も 409 になる。改めて解除しても、実行のリースの期限（7 分 10 秒）までは 409 `login_delete_in_progress` になる
- 連携の解除が途中で止まっている利用者の Cognito の利用者を、運用者が手で消さない。予約の外の操作は予約で直列にできない
- 前提 P1 が破れたかは、CloudTrail の削除の時刻と解除の確定の時刻を比べると分かる。前提 P2 のずれの大きさは、Lambda の記録の時刻と CloudTrail の時刻を比べると分かる
- Cognito が署名の時刻から 5 分を過ぎた要求を必ず拒むかは未確認である。#4 の実装の後、検証環境で署名の時刻を 5 分より前にずらした `AdminGetUser` を送って確かめる
- 関数の時計が AWS の時計と 5 分以上ずれた実行環境では、補正を切った Cognito の要求が拒まれ、連携の解除は 503 になる。予約は残り、作り直された利用者には作用しない

## テスト観点

| 観点 | テスト |
| --- | --- |
| `checkRequester` に予約の件を渡すと、要求元の件と同じトランザクションで打ち、先に予約の行があれば `write_failed` と番号を返して何も書かない。要求元の件が条件を満たさなければ予約を書かず `requester_failed`。引数なしの呼び出しは `boolean` を返す | `packages/core/test/dispatch.test.ts` |
| 要求元の対応の行と同じ行を指す件は 1 件にまとめて通り、まとめた件が条件を満たさなければ `requester_failed` | 同上 |
| 引き継ぐ件は `lease_until` の前なら条件を満たさず、後なら通る。延長する件は `attempt_id` が同じなら期限の前でも通り、違えば冪等キーが同じでも条件を満たさない | 同上 |
| 擬似の表がトランザクションを確定した後に通信の例外を投げると 503 で止まり、予約の行は残る | 同上 |
| ハンドラーが UUID の `attemptId` を受け、組み直しの呼び直しでは同じ値、送り直しと次のアイテムでは別の値になる | 同上 |
| `unsettled` は 409 `in_progress` で、書き込みも済みの行も書かず、冪等キーのリースの後の送り直しでハンドラーが呼ばれる | 同上 |
| 結果の照会は、行が無い・リースの期限を過ぎて結果が無い・保持期限を過ぎたときに 409 `result_unknown` で、ハンドラーを呼ばず、冪等キーの行と状態の行を書かず、要約の行だけを書く。リースの期限の前は 409 `in_progress`。保存した成功と失敗をそのまま返す。`result_only` の有無だけが違う照会は 1 回目の結果を返し、対象の違う照会は 422 | `packages/core/test/dispatch.test.ts`・`dispatch-claim.test.ts` |
| `readIdempotency` の状態が、リースの期限と保持期限のちょうどの前後で切り替わり、どの場合も書き込みが 0 回。読めない行と表の失敗は投げる | `packages/core/test/idempotency.test.ts` |
| まだ結んでいない人の `sessions.create` の確定に取り消しの行の照合が 1 件入り、行があれば初めてのサインインも付け替えも 409 `state_mismatch`。対応の行が無くても取り消しの行が無ければ通る | `packages/core/test/dispatch.test.ts` |
| `sessions.create` の同じ冪等キーの送り直しは、取り消しの行があると主体によらず保存済みの成功を返さず 409。行が無ければ初回の結果を返す | 同上 |
| `LOGIN_DELETE_LEASE_MS` が 4 つの和（430,000）、`IDEMPOTENCY_LEASE_MS` がタイムアウトの 2 倍（20,000） | `packages/core/test/idempotency.test.ts` |
| 合成した API の関数の `Timeout` が `functionTimeoutSeconds` と同じ | `infra/test/app-stack.test.ts` |
| サインインの直後に取り消したセッションの行が、最後の access token の期限に猶予を足した時刻の 1 秒前より後まで残る。`SESSION_REVOKED_KEEP_MS` が 4 つの定数の和 | `packages/core/test/auth.test.ts` |
| 合成したすべての `AWS::Cognito::UserPoolClient` の 2 つの寿命が、単位で換算して定数と同じ | `infra/test/app-stack-login.test.ts` |
| 予約の行のキーが `USER#<利用者>` / `LOGIN_DELETE` で、`login_delete` の行の種類に当たり、`expire_at` を持たない | `packages/contracts/test/rows.test.ts` |
| `logins.delete` の理由のコードに `login_delete_in_progress` と `result_unknown` があり、`result_only` は省略か `true` だけを受ける。`users.get` のログインが `delete_pending` を持つ | `packages/contracts/test/user-operations.test.ts` |
| 結果の照会の項目の宣言が定義に載り、冪等キーの無い操作の宣言とアイテムに無い項目の宣言は投げる | `packages/contracts/test/operation.test.ts` |

ハンドラーを通す振る舞い（同時の解除で Cognito を呼ぶのが 1 回だけ・作り直された利用者を遅れた削除が消さない順序・場面ごとの結果の結合テスト・画面の照合）は、[利用者とチームの 18 操作](users-and-teams.md#テスト観点) と [利用者とチームの画面](users-and-teams-screens.md#テスト観点) のテスト観点にある。

## 関連リンク

- [データの文書の Cognito の主体の対応の行](../design/data.md#cognito-の主体の対応の行)（解除の手順・付け替え・予約の行）
- [データの文書の初めてのサインインと送り直しの取り消しの照合](../design/data.md#初めてのサインインと送り直しの取り消しの照合)
- [データの文書のセッションの取り消しの行](../design/data.md#セッションの取り消しの行)
- [API の文書の冪等キー](../design/api.md#冪等キー) と [エラーの形](../design/api.md#エラーの形)
- [詳細設計の冪等キー](../design/detail.md#冪等キー)
- [画面の文書のサインアウトで消す](../design/screens.md#サインアウトで消す)
- [スキーマの正本と横断の部品](./contracts-and-core.md)
- 課題: ログインの連携を同時に解除する（ [#106](https://github.com/devbasex/nd-factory/issues/106) ）、サインアウトしたセッションの初めてのサインイン（ [#107](https://github.com/devbasex/nd-factory/issues/107) ）、取り消しの行を残す長さ（ [#108](https://github.com/devbasex/nd-factory/issues/108) ）、結果を知るための送り直し（ [#158](https://github.com/devbasex/nd-factory/issues/158) ）
