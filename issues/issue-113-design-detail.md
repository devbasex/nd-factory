# 冪等キーの照合: 確定しなかった借りを、借りの期限の後に直したアイテムで取り直せるようにする詳細設計（#113）

設計書 [issue-113-design.md](./issue-113-design.md) の構成要素と構造を、ファイルと関数の粒度へ下ろした文書である。別ファイルにした理由は、シグネチャを変える既存の関数が 1 つあるためである（新設する関数 0・シグネチャを変える関数 1。`claimIdempotency` の引数 `claim` の型 `IdempotencyClaimInput` に、呼び手が必ず渡す項目 `retakeOnChange` を足す）。

## モジュールマップ

触るファイルだけのパッケージ・モジュール構成（`*` は新設。新設するファイルは無い）:

```text
packages/contracts/
  src/operation.ts                  変更: syncOutbound の項目と、読む操作が持つときの検査
  src/operations/marks.ts           変更: 列の外から足す印に syncOutbound を足す
  src/operations/users.ts           変更: logins.delete に syncOutbound を付ける
  src/operations/notices.ts         変更: notification_targets.test に syncOutbound を付ける
packages/core/
  src/idempotency.ts                変更: claimIdempotency の照合の順
  src/dispatch/dispatch.ts          変更: retakeOnChange を渡す。checkRequesterOf の検査
  src/dispatch/types.ts             変更: checkRequester のコメント
```

依存の向きは、`dispatch.ts` → `idempotency.ts` → `packages/contracts`（操作の定義と行の形）の一方向である。この向きは変えない。`idempotency.ts` は、これまでどおり操作の定義（`OperationDef`）を読まない。この設計では、取り直してよいかを新しい真偽の値 `retakeOnChange` で受ける（決定 3）。外へ働きかけるかという操作の意味は、`dispatch.ts` が `OperationDef` の `syncOutbound` から決めて渡す。

この設計は、借りごとに外へ働きかけ始めたかを記録しない。`syncOutbound` を持つ操作の借りは、働きかける前に止まったものも含めて、中身の違う送り直しで取り直さない。この扱いの理由と代償は、設計書の決定 1 にある。

分け方の理由: 決定 1（フラグを操作の定義に置く）・決定 3（冪等キーの部品に操作の意味を持たせない）。

| パス | 種類 | 役割 1 文 | 依存する先 | クラスまたはモジュール | メソッドと最上位の関数 |
| --- | --- | --- | --- | --- | --- |
| `packages/contracts/src/operation.ts` | 変更 | 操作の定義に `syncOutbound` を持たせ、読む操作が真を持つ定義を拒む | zod | モジュール | 型 `OperationInput`・`OperationDef`（項目を足す）、`defineOperation`（検査を足す） |
| `packages/contracts/src/operations/marks.ts` | 変更 | 表の列の外から足す印に `syncOutbound` を加える | `operation.ts` | モジュール | 型 `ExtraMarks`（`Pick` に項目を足す）、定数 `SYNC_OUTBOUND`（新設） |
| `packages/contracts/src/operations/users.ts` | 変更 | `logins.delete` を外へ働きかける操作にする | `marks.ts` | モジュール | 操作の表の行（関数は足さない） |
| `packages/contracts/src/operations/notices.ts` | 変更 | `notification_targets.test` を、アイテムの形がまだ決まっていないまま、外へ働きかける操作にする | `marks.ts` | モジュール | 操作の表の行（関数は足さない） |
| `packages/core/src/idempotency.ts` | 変更 | 行の状態・借りの期限・中身の比べから、`fresh`・`replay`・`in_progress`・`reused` を決める | `packages/contracts`（行の形）、`conditional-write.ts` | モジュール | `claimIdempotency`（変更）、型 `IdempotencyClaimInput`（項目を足す） |
| `packages/core/src/dispatch/dispatch.ts` | 変更 | 冪等キーの照合へ `retakeOnChange` を渡し、`syncOutbound` を持たない操作の要求元の照合を止める | `idempotency.ts`、`packages/contracts` | モジュール | `prepare`（渡す値を足すだけ）、`checkRequesterOf`（変更） |
| `packages/core/src/dispatch/types.ts` | 変更 | `HandlerContext.checkRequester` のコメントに、呼べる操作の条件を書く | 無し | モジュール | 型 `HandlerContext`（コメントだけ） |
| `packages/contracts/test/operation.test.ts`、`packages/core/test/idempotency.test.ts`、`packages/core/test/dispatch.test.ts`、`packages/core/test/fixtures/operations.ts` | 変更 | 下の「単体テストの観点」のテストと、テストの操作の定義への `syncOutbound` の追加 | 対象の各ファイル | テスト | 関数は足さない |
| `docs/design/api.md`、`docs/design/detail.md`、`docs/design/data.md`、`docs/specifications/contracts-and-core.md`、`docs/glossary/glossary.json`、`docs/glossary.md` | 変更 | 取り直せる条件と取り直せない場合を、コードのコメントと同じ言葉で書く。用語を足す | 無し | 文書 | 無し |

## 操作の定義のフラグ `syncOutbound`

満たす決定: 決定 1・2、受け入れ条件 4・7

分け方の理由: 決定 1。フラグは `OperationDef` の項目で、`defineOperation` が既定（偽）を入れて検査する。`marks.ts` の表の列に足さず、列の外から足す印（`ExtraMarks`）に足す。アイテムの形がまだ決まっていない行（`notification_targets.test`）にも付けるためである。`OperationInput` では省ける項目、`OperationDef` では必須の項目にする。項目の位置は `secretInput` の次に置く（同じファイルに項目を足す #111 の `sameTarget` と行が重ならないため）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `defineOperation` | `packages/contracts/src/operation.ts` | 変更 | `<N, I, R>(def: OperationInput<N, I, R>) => OperationDef<N, I, R>`（`OperationInput` に省ける `syncOutbound?: boolean` が増えるだけ） | `syncOutbound` に既定の偽を入れ、読む操作が真を持つ定義を例外にする |

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `defineOperation` | 読む操作が `syncOutbound` を真にしている | 操作の表の誤り | `def.access === "read"` と `syncOutbound` の組を、ほかの印の検査と同じ並びで見る | `OperationDefinitionError`（診断は操作の名前と「読む操作は外へ働きかける印を持たない」だけ）を投げる。モジュールの読み込みで落ちる | `npm run check` が落ちる | 定義を直せば通る |

## 冪等キーの照合 `claimIdempotency`

満たす決定: 決定 1・3、受け入れ条件 1〜6

分け方の理由: 決定 3。取り直してよいかは、`claimIdempotency` に操作の定義を渡さず、`IdempotencyClaimInput` の `retakeOnChange: boolean`（必須）で渡す。省ける項目にしないのは、呼び手が値を入れ忘れて、取り直しの扱いが気づかないまま片方に固まるのを防ぐためである。判定の順の入れ替えは、関数を分けずに `claimIdempotency` の中の分岐だけを並べ替える。取り直し（`takeOver`）と置き換えの条件は今のまま使う。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `claimIdempotency` | `packages/core/src/idempotency.ts` | 変更 | `(db: Db, claim: IdempotencyClaimInput, clock: Clock, log?: Logger) => Promise<IdempotencyClaim>`（`IdempotencyClaimInput` に必須の `retakeOnChange: boolean` を足す。戻り値の種類は同じ） | 行の状態と借りの期限の判定を中身の比べより先に行い、確定しなかった借りの期限の後は、中身が違っても `retakeOnChange` が真なら取り直す |

- `claimIdempotency`
  - 事前条件: `claim.retakeOnChange` は、呼び手（`dispatch`）が `!op.syncOutbound` で決めた値である
  - 事後条件: 戻り値が `fresh` のとき、冪等の表の行は `claim` の指紋と、新しい借りの期限と、読んだ行の世代（`incarnation`）を持つ。`reused`・`in_progress`・`replay` のとき、行を書き換えない
  - 副作用: 冪等の表への条件付きの書き込みと、強い整合の読み込み（今と同じ）

### 分岐の条件と結果

この設計では、判定を次の表の上から順に当てる。これまでは、中身の違い（表の 5・7・10 の `reused`）を行の状態と借りの期限より先に見ていた。

| # | 行の状態 | 中身 | `retakeOnChange` | 結果 |
| --- | --- | --- | --- | --- |
| 1 | 行が無い（書き込みが通る） | — | — | `fresh` |
| 2 | 条件が外れた後に行が消えていた | — | — | `in_progress` |
| 3 | 行の期限（`expire_at`）を過ぎている | —（見ない） | — | 取り直す |
| 4 | 済み | 同じ | — | `replay` |
| 5 | 済み | 違う | — | `reused` |
| 6 | 借りで、借りの期限の前 | 同じ | — | `in_progress` |
| 7 | 借りで、借りの期限の前 | 違う | — | `reused` |
| 8 | 借りで、借りの期限の後 | 同じ | — | 取り直す |
| 9 | 借りで、借りの期限の後 | 違う | 真 | 取り直す |
| 10 | 借りで、借りの期限の後 | 違う | 偽 | `reused` |

表の「取り直す」は、読んだ `version` と行の世代を条件に、`claim` の指紋を持つ新しい借りの行全体で置き換えることである。勝てば `fresh`、条件が外れれば `in_progress` を返す（今と同じ）。借りの期限ちょうど（`lease_until` が今と等しい）は「期限の後」に入れる（今の `isPast` と同じ）。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `claimIdempotency` | 期限の後に中身の違う送り直しで、`retakeOnChange` が偽 | 外へ働きかける操作の借りへの送り直し | 上の表の 10 | 呼び出し元へ `reused` を返す | アイテムの 422 `idempotency_key_reused` | 行を書き換えない。24 時間のあいだ、再実行しても同じ（#94 が扱いを決める） |
| `claimIdempotency` | 取り直しの置き換えが条件で外れる | 同時の別の送り直しが先に取り直した | `takeOver` の `writeAtomically` の結果 | `in_progress` を返す（今と同じ） | アイテムの 409 `in_progress` | 行は先に取り直した側のもの。時を置いて送り直せる |

## 要求の中の借りと要求元の照合 `dispatch`

満たす決定: 決定 2・3、受け入れ条件 1・4

分け方の理由: 決定 2・3。`prepare` は `claimIdempotency` へ渡す入力に `retakeOnChange: !op.syncOutbound` を足すだけで、仕様の表に書かない。要求元の照合（`checkRequesterOf`）は、照合の前にフラグを見る検査を 1 つ足す。フラグを付け忘れた操作のハンドラーが外へ働きかけるのを、最初の呼び出しで止めるためである（設計書の決定 2）。検査は `requesterGuards`（照合の 2 件を組む）の中でなく `checkRequesterOf` に置く。`requesterGuards` は主体の種類で空を返す関数で、フラグの検査を混ぜると、主体の種類によって検査が抜けるためである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `checkRequesterOf` | `packages/core/src/dispatch/dispatch.ts` | 変更 | `(c: Ctx, state: RequesterCheck) => Promise<boolean>`（同じ） | ハンドラーが外へ働きかける直前の要求元の照合を打つ。`syncOutbound` を持たない操作が呼んだら、照合を打たず要求全体を 503 にする |

- `checkRequesterOf`
  - 事前条件: `c.op.syncOutbound` が真である（偽なら下の異常系）
  - 事後条件: `syncOutbound` が偽の操作では、冪等の表と状態の表のどちらへも書き込みを打たない
  - 副作用: 照合の 2 件のトランザクション（今と同じ）。`syncOutbound` が偽の操作では `error` のログだけ

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `checkRequesterOf` | `syncOutbound` を持たない操作が呼んだ | ハンドラーの実装と操作の定義の食い違い（コードの誤り） | `checkRequesterOf` の先頭で `c.op.syncOutbound` を見る | 止める。`state.halted` へ `halt(503, "unavailable")` を控えてから投げる。ハンドラーが例外を握っても、`handle` が控えた値を投げ直し、要求全体を 503 にする | 要求全体の 503 `unavailable` | 照合は打たない。借りの行は残る（この操作は `syncOutbound` を持たないため、期限の後の送り直しで取り直せる）。コードを直さない限り同じ |

設計書の決定に無い扱いとして、投げる前に `state.halted` へ控える（表に届かないときの 503 と同じ経路）。ハンドラーの `try` が例外を握っても、要求全体の 503 が失われないためである。

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `checkRequesterOf` | 「`syncOutbound` を持たない操作のハンドラーが要求元の照合を呼んだ」と操作の名前 | error（コードの誤りのため） | 主体の ID・照合の値 |

## 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `claimIdempotency` | 借りの行を置いて時計を借りの期限の後へ進め、`retakeOnChange` が真で中身の違う送り直しが `fresh` を返し、行が送り直しの指紋の借りになる（受け入れ条件 1）。中身が同じ送り直しは取り直す（3）。済みの行は `replay`。借りの期限の前の中身が同じ送り直しは `in_progress` | 中身の違う送り直しは、借りの期限の 1 ミリ秒前なら `reused` で行を書き換えず（2）、期限ちょうどは期限の後の扱い。済みの行は借りの期限を過ぎても中身が違えば `reused`（5）。行の期限（24 時間）を過ぎた行は、状態と中身によらず取り直す | `retakeOnChange` が偽で期限の後に中身が違うと `reused`（4。上の異常系の 1 行目）。中身の違う 2 つの送り直しが同じ古い行を読んでから置き換えると、1 つが `fresh`、もう 1 つが `in_progress`。1 つが置き換えた後に読むと、中身が先と違えば `reused`、同じなら `in_progress`（6。2 行目） |
| `checkRequesterOf`（`dispatch` 経由） | `syncOutbound` を持つ `logins.delete` の本物の定義で、ハンドラーが呼ぶと照合の 2 件を打つ | 照合が外れると、そのアイテムは 409 `state_mismatch`（今と同じ） | `syncOutbound` を持たない操作のハンドラーが呼ぶと、要求全体の 503 `unavailable` で、照合のトランザクションを打たない。ハンドラーが例外を握っても 503 になる。これとは別の場面として、`syncOutbound` を持つ本物の `logins.delete` に Cognito の呼び出しを数える偽物を組み、1 回目で要求全体の 503 にして借りを残し、期限の後に中身の違う送り直しを送ると 422 で、偽物が 2 回目に呼ばれない（4） |
| `defineOperation` | `syncOutbound` を省くと偽になる。書く操作と、アイテムの形がまだ決まっていない操作は真を持てる | — | 読む操作が真を持つ定義は `OperationDefinitionError` |
