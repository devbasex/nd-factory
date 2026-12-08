# ログインの連携の解除（unlink）: 結果を知るための送り直しに、冪等キーの行を読むだけで答える経路の詳細設計（#158）

設計書は [issue-158-design.md](./issue-158-design.md)（決定・不変条件・答えの表・テスト設計の正）。この文書は、#158 の実装の Pull Request が触るファイルと関数だけを書く。

## モジュールマップ

触るファイルは次のとおりである。新設するファイルは無い。

```text
packages/contracts/
  src/operation.ts
  src/operations/marks.ts
  src/operations/users.ts
  test/operation.test.ts
  test/user-operations.test.ts
packages/core/
  src/idempotency.ts
  src/dispatch/dispatch.ts
  test/idempotency.test.ts
  test/dispatch.test.ts
  test/fixtures/dispatch.ts
docs/design/{api,screens,detail,data}.md
docs/glossary.md、docs/glossary/{glossary.json,identity.md}
issues/issue-4-requirements.md
```

依存の向き: `core` の `dispatch` が `idempotency` を読み、`core` が `contracts` を読む。逆の向きは無い。

分け方の理由: 冪等キーの行の読み方（期限・フィンガープリント・状態の順）は `idempotency` だけが持つため、読むだけの関数もそこに置く。状態をアイテムの結果へ変えるのは `dispatch` の役割である。

| パス | 種類 | 役割 1 文 | 依存する先 | クラスまたはモジュール | メソッドと最上位の関数 |
| --- | --- | --- | --- | --- | --- |
| `packages/contracts/src/operation.ts` | 変更 | 操作の定義が、結果の照会を表す項目の名前を持つ | `reasons` | `operation` | `defineOperation`（変更）、型 `OperationInput`・`OperationDef`（変更） |
| `packages/contracts/src/operations/marks.ts` | 変更 | 操作の一覧の表（`operations/*.ts` の定義）の行が、アイテムの形と一緒にその名前を渡せるようにする | `operation` | `marks` | 型 `OperationShape`（変更） |
| `packages/contracts/src/operations/users.ts` | 変更 | `logins.delete` に項目 `result_only`・理由のコード・項目の名前を足す | `marks` | `operations/users` | — |
| `packages/core/src/idempotency.ts` | 変更 | リースを取得せずに冪等キーの行を読む | `db`・`contracts` の行の定義 | `idempotency` | `readIdempotency`（新設） |
| `packages/core/src/dispatch/dispatch.ts` | 変更 | 結果の照会のアイテムを、ハンドラーを呼ばずに答える | `idempotency` | `dispatch` | `lookUpResult`（新設）、`prepare`（変更） |
| `packages/core/test/fixtures/dispatch.ts` | 変更 | テスト用の `logins.delete` に項目と項目の名前を足す | `operation` | — | — |
| `packages/contracts/test/operation.test.ts`・`user-operations.test.ts` | 変更 | 定義の検査と、アイテムの形・理由のコードを確かめる | `contracts` | — | — |
| `packages/core/test/idempotency.test.ts`・`dispatch.test.ts` | 変更 | 下の「単体テストの観点」 | `core` | — | — |
| `docs/design/api.md`・`screens.md`・`detail.md`・`data.md` | 変更 | 設計書の「構成要素」と「入出力のコントラクト」のとおり | — | — | — |
| `docs/glossary.md`・`docs/glossary/glossary.json`・`docs/glossary/identity.md` | 変更 | 「結果の照会」の語 | — | — | — |
| `issues/issue-4-requirements.md` | 変更 | 設計書の「影響と危険」の #4 の行 | — | — | — |

## 解除のアイテムの形と、操作の定義

満たす決定: 決定 1・5、受け入れ条件 1・10

分け方の理由: 項目の名前は操作の定義が宣言し（決定 5）、`dispatch` は操作の名前で分岐しない。項目の名前はアイテムの形に結びつくため、表の行の「形」の側（`OperationShape`）で渡す。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `defineOperation` | `packages/contracts/src/operation.ts` | 変更 | シグネチャは変えない（`OperationInput` に省略可能な `resultOnlyField?: string \| null` が増える） | 宣言した項目の名前を照らし、定義に `resultOnlyField`（省けば `null`）を持たせる |

型と値の変更は次のとおりである。

- `OperationDef` に `readonly resultOnlyField: string | null`。`idempotencyKey` の次に置く（項目の並びは生成物の JSON の順になる）
- `OperationShape` の `Pick` に `"resultOnlyField"`
- `operations/users.ts`: `LOGIN_DELETE_ITEM` に `result_only: z.literal(true).optional()`。`logins.delete` の形に `resultOnlyField: "result_only"` と、`reasons` の `{ code: "result_unknown", status: 409, when: "always" }`。`npm run generate` で生成物を作り直す

`reasons` の配列は、#106 の実装も `login_delete_in_progress` を足す。後から入る側が 2 件を並べる。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `defineOperation` | 冪等キーを持たない操作が項目の名前を宣言した | 操作の一覧の表の行の誤り | `defineOperation` | `fail` で投げる（モジュールの読み込みで落ちる） | 利用者には届かない。テストと生成が落ちる | 定義を直す |
| `defineOperation` | 宣言した名前の項目がアイテムの形に無い | 操作の一覧の表の行の誤り | `defineOperation`（`schemasAt`。形が未定なら照らさない） | 同上 | 同上 | 同上 |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `defineOperation` | 宣言した名前が定義に載り、省くと `null` | 形が未定の行は名前の有無を照らさない | 冪等キーの無い操作の宣言と、アイテムに無い項目の宣言が投げる |
| `logins.delete` の形 | `result_only: true` と省略の両方を受ける | `result_only: false` は形に通らない | 理由のコードの一覧に `result_unknown` がある |

## 冪等キーの行を読むだけの関数

満たす決定: 決定 2、受け入れ条件 2・3・6・9

分け方の理由: 既存の `claimIdempotency` は行を書いてから読むため、読むだけの経路を引数で切り替えると、書き込みの有無が呼び方で変わる。別の関数にして、書き込みを持たないことを関数の単位で保つ（K1）。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `readIdempotency` | `packages/core/src/idempotency.ts` | 新設 | `(db: Db, claim: IdempotencyClaimInput, clock: Clock, log?: Logger) => Promise<IdempotencyLookup>` | 冪等キーの行を強整合で 1 回読み、4 つの状態のどれかを返す |

```ts
export type IdempotencyLookup =
  | { readonly kind: "replay"; readonly result: ItemResult }
  | { readonly kind: "in_progress" }
  | { readonly kind: "reused" }
  | { readonly kind: "unknown" };
```

- `readIdempotency`
  - 事前条件: `claim.fingerprint` は、結果の照会の項目を除いたアイテムのフィンガープリント
  - 事後条件: どの戻り値でも例外でも、冪等キーの行は変わらない
  - 副作用: `db-idempotency` の強整合の読みが 1 回

### 分岐の条件と結果

上から順に当てる。順は `claimIdempotency` と同じ（期限、フィンガープリント、状態、リースの期限）である。

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `readIdempotency` | 行が無い | `unknown` |
| `readIdempotency` | 保持期限（`expire_at`）を過ぎた（フィンガープリントの違いを問わない） | `unknown` |
| `readIdempotency` | フィンガープリントが違う | `reused` |
| `readIdempotency` | 済みの行 | `replay`（保存したアイテムの結果。成功でも失敗でも） |
| `readIdempotency` | リースの行で期限の前 | `in_progress` |
| `readIdempotency` | リースの行で期限を過ぎた | `unknown` |

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `readIdempotency` | 行を読めない形 | 行の版の読み手が拒んだ | `readRow` | `IdempotencyRowError` を投げる（`claimIdempotency` と同じ） | 要求全体の 503 `unavailable` | 何も書いていない。送り直せる |
| `readIdempotency` | 表に届かない | DynamoDB の失敗 | `db.get` の例外 | 呼び出し元へ投げる | 要求全体の 503 `unavailable` | 同上 |

行を読めないときに `unknown` を返さないのは、結果が残っているのに「確認できない」と答えると、画面が送り直しをやめるためである。

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `readIdempotency` | 操作の名前と結果の種類。行を読めないときは理由 | info（読めないときは warn） | 冪等キーの値・フィンガープリント・保存した結果 |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `readIdempotency` | `claimIdempotency`・`idempotencyKeyOf`・`isPast`・`readRow` | `packages/core/src/idempotency.ts` を読んだ | `idempotencyKeyOf`・`isPast`・`readRow` を使う。`claimIdempotency` は最初にリースを書くため使えない |
| `readIdempotency` | `@aws-lambda-powertools/idempotency` の `getRecord` | 設計書の「外部の調査」の LIB1 | 使わない（設計書の理由） |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `readIdempotency` | 済みの行の成功と失敗がそのまま `replay` になる | リースの期限ちょうどの前後で `in_progress` と `unknown`、保持期限ちょうどの前後で `replay` と `unknown`。どの場合も書き込みが 0 回で行が変わらない | 行が無ければ `unknown`、フィンガープリントが違えば `reused`、読めない行と表の失敗は投げる |

## `dispatch` の冪等キーの処理

満たす決定: 決定 1・2・5、受け入れ条件 3・7・9・10・11

分け方の理由: これまでの `prepare` は「リースを取ってハンドラーへ進む」経路だけを持っていた。この変更で足す結果の照会はハンドラーへ進まないため、状態からアイテムの結果への変換を `lookUpResult` に分ける。フィンガープリントから項目を除くのは数行のため、`prepare` の中に書く。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `lookUpResult` | `packages/core/src/dispatch/dispatch.ts` | 新設 | `(c: Ctx, index: number, claim: IdempotencyClaimInput) => Promise<ItemResult>` | `readIdempotency` の状態をアイテムの結果にする |
| `prepare` | `packages/core/src/dispatch/dispatch.ts` | 変更 | シグネチャは変えない | フィンガープリントを `op.resultOnlyField` の項目を除いて作り、その項目が `true` なら `lookUpResult` を返す |

`prepare` は次の順に進む。

1. 形と認可の判定、冪等キーの有無の確認は今のとおりである。結果の照会も認可を通った後に読む
2. `op.resultOnlyField` が `null` でなければ、その項目を除いたアイテムでフィンガープリントを作る。値の有無によらず除くため、1 回目と照会のフィンガープリントは同じになる（K3）
3. その項目が `true` なら `lookUpResult` の戻り値を返す。リースを取得せず、`c.taken` に足さず、`handle` を呼ばない（K1）
4. ほかは今のとおり `claimIdempotency` へ進む

要求の本文で同じ対象のアイテムの重なりを見る検査（`bodyFaultOf`）は変えない。同じ要求に照会と照会でないアイテムが並んでも、照会は連携の解除を起こさないため、この検査を変える必要は無い。

### 分岐の条件と結果

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `lookUpResult` | `replay` | `c.replayed` に番号を足し、保存した結果をそのまま返す |
| `lookUpResult` | `in_progress` | 409 `in_progress` |
| `lookUpResult` | `reused` | 422 `idempotency_key_reused` |
| `lookUpResult` | `unknown` | 409 `result_unknown` |

どの結果もアイテムの記録の行を書かず、要求の要約の行は今のとおり `finish` が書く。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `lookUpResult` | 冪等キーの行を読めない | `readIdempotency` の例外 | `try` | 止める（`halt(503, "unavailable")`） | 要求全体の 503 `unavailable` | 何も書いていない。同じアイテムを送り直せる |
| `prepare` | 照会に冪等キーが無い | アイテムの形の誤り | 今の冪等キーの有無の確認 | 呼び出し元へ返す | アイテムの 400 `item_invalid` | 直して送る |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `lookUpResult` | `prepare` の `claimed.kind` の分岐、`failure`、`halt` | `dispatch.ts` を読んだ | `failure` と `halt` を使う。`prepare` の分岐は `fresh` を持ち、`unknown` を持たないため共有しない |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `prepare`・`lookUpResult` | 1 回目の後の照会が同じ結果を返し、ハンドラーを呼ばない。保存した 409 の失敗もそのまま返す | 行が無いとき、リースの期限が切れても結果が無いとき、保持期限を過ぎたときは 409 `result_unknown` で、冪等キーの行と状態の行（利用者・ログイン・対応の行）を書かず、要求の要約の行だけを書く。リースの期限の前は 409 `in_progress` | 対象の違う照会は 422。表の失敗は 503。`result_only` の無い要求は今のテストのまま実行される |

## 画面の解除の手順と、API の文書

満たす決定: 決定 3・4、受け入れ条件 4・5

分け方の理由: この 2 つは設計書の「構成要素」のとおり文書の変更で、#158 の実装にコードは無い。画面のコードは #4 が実装する。

#4 へ渡すことが 1 つある。これまでのダミーの送り手の再送の照合（`packages/contracts/src/client.ts` の `dummyReplayOf` と `replayCheckOf`）は、アイテム全体からフィンガープリントを作り、結果の照会を扱わない。そのままで `result_only` を付けた要求を送ると、API と違う答え（422）になる。これまで `result_only` を送る画面のコードは無いため、#158 では変えない。#4 が画面の解除の手順を実装するときに、`resultOnlyField` をフィンガープリントから除き、記録が無ければ `result_unknown` を返すようにする。
