# ログインの連携の解除（unlink）: Cognito を呼ぶ前に解除の予約を取るための部品の詳細設計（#106）

設計書は [issue-106-design.md](./issue-106-design.md)（決定・不変条件・処理の流れ・テスト設計の正）。この文書は、#106 の実装の Pull Request が触るファイルと関数だけを書く。この設計で足す「解除の予約」は、ログインの連携を解除する要求が Cognito を呼ぶ前に、利用者ごとに 1 つだけ取る行である。予約の中の「実行のリース（lease）」は、Cognito を呼んでよい実行を 1 つに限る期限付きの権利で、どの実行が持つかと期限を表す（どちらも設計書の「用語」）。#4 は、`logins.delete` などのハンドラーと画面を実装する課題である。

## モジュールマップ

`*` は新設である。

```text
packages/contracts/
  package.json
  src/api-timing.ts *
  src/rows/users.ts
  src/tables.ts
  src/operations/users.ts
  test/rows.test.ts
  test/fixtures/rows.ts
  test/user-operations.test.ts
packages/core/
  src/idempotency.ts
  src/dispatch/types.ts
  src/dispatch/dispatch.ts
  test/idempotency.test.ts
  test/dispatch.test.ts
infra/
  lib/app-stack.ts
  test/app-stack.test.ts
docs/design/{data,api,detail,screens}.md
docs/glossary.md、docs/glossary/{glossary.json,identity.md}
issues/issue-4-requirements.md
```

この変更の後の依存の向き: `infra` と `packages/core` が `packages/contracts` を読む。`packages/contracts` はどちらも読まず、`infra` は `packages/core` を読まない。`core` の中は `dispatch` が `idempotency` を読む向きだけで、循環は無い。

分け方の理由: 関数のタイムアウトはスタックと core の両方が読むため、スキーマの正本の独立したファイルに置く（決定 5）。リースの長さの定数は、同じタイムアウトから導く `IDEMPOTENCY_LEASE_MS` と並べて `idempotency.ts` に置く。テストが 2 つの定数を同じ場所で確かめられ、#4 のハンドラーは公開済みのパス `@nd-factory/core/idempotency` から読める。

| パス | 種類 | 役割 1 文 | 依存する先 | クラスまたはモジュール | メソッドと最上位の関数 |
| --- | --- | --- | --- | --- | --- |
| `packages/contracts/src/api-timing.ts` | 新設 | API の関数のタイムアウトと、それに足して実行のリースの長さを作る 3 つの長さ（署名の有効期間・処理の余裕・時計のずれの余裕）を持つ | 無し | `api-timing` | 定数 `API_FUNCTION_TIMING`（新設） |
| `packages/contracts/package.json` | 変更 | `./api-timing` を公開する | — | — | — |
| `packages/contracts/src/rows/users.ts` | 変更 | 解除の予約の行の形・キー・読み書きの定義を持つ | `row-codec`・`rows/common` | `rows/users` | `loginDeleteRow`・`loginDeleteKey`・`loginDeleteCodec`（新設） |
| `packages/contracts/src/tables.ts` | 変更 | `db-users` の行の種類に予約の行を足す | `rows/users` | `tables` | — |
| `packages/contracts/src/operations/users.ts` | 変更 | `logins.delete` の理由のコードと、`users.get` のログインの `delete_pending` を持つ | `operation` | `operations/users` | — |
| `packages/core/src/idempotency.ts` | 変更 | 2 つのリースの長さを `API_FUNCTION_TIMING` から導く | `@nd-factory/contracts/api-timing` | `idempotency` | 定数 `LOGIN_DELETE_LEASE_MS`（新設）・`IDEMPOTENCY_LEASE_MS`（導き方を変える） |
| `packages/core/src/dispatch/types.ts` | 変更 | 要求元の照合の契約、実行の ID、結果を確定しない戻り値の型を持つ | `conditional-write` | `dispatch/types` | 型 `RequesterVerdict`・`CheckRequester`（新設）、`HandlerContext`・`HandlerOutput`（変更） |
| `packages/core/src/dispatch/dispatch.ts` | 変更 | 実行の ID を作り、予約の件を要求元の照合と一緒に打ち、確定しない結果を扱う | `idempotency`・`conditional-write` | `dispatch` | `mergeByRow`（新設）、`checkRequesterOf`・`handle`・`prepare`（変更）。`compose`・`settleElement`・`allOrNothingOnce` は呼び方だけが変わる |
| `infra/lib/app-stack.ts` | 変更 | API の関数のタイムアウトを定数で指定する | `@nd-factory/contracts/api-timing` | `AppStack` | — |
| `packages/contracts/test/rows.test.ts`・`packages/contracts/test/fixtures/rows.ts` | 変更 | 予約の行の見本とキーと列を確かめる。行の種類の一覧に `login_delete` を足す | `rows/users`・`tables` | — | — |
| `packages/contracts/test/user-operations.test.ts` | 変更 | 理由のコードと `delete_pending` を確かめる | `operations/users` | — | — |
| `packages/core/test/idempotency.test.ts`・`packages/core/test/dispatch.test.ts` | 変更 | 下の「単体テストの観点」 | `idempotency`・`dispatch` | — | — |
| `infra/test/app-stack.test.ts` | 変更 | 合成した API の関数の `Timeout` を定数と比べる | `app-stack`・`api-timing` | — | — |
| `docs/design/data.md`・`api.md`・`detail.md`・`screens.md` | 変更 | 設計書の「構成要素」と「影響と危険」の表のとおり | — | — | — |
| `docs/glossary.md`・`docs/glossary/glossary.json`・`docs/glossary/identity.md` | 変更 | 「ログインの連携の解除」と「解除の予約」の語 | — | — | — |
| `issues/issue-4-requirements.md` | 変更 | 設計書の「影響と危険」の #4 の行 | — | — | — |

## 予約の行と、スキーマの正本の形

満たす決定: 決定 1・2・3、受け入れ条件 2・10・11

分け方の理由: 行の形は決定 1 のとおり利用者の行と分ける。この行は、引き継ぎ（実行のリースの期限の後に、別の実行がリースを取得すること）と、延長（同じ実行の ID の確定の組み直しが `lease_until` を延長すること）で書き換える。そのため、行の書き手の決まり（[contracts-and-core.md](../docs/specifications/contracts-and-core.md) の決定 2）に従って、上書きの行（`overwriteRow`。`version` と `incarnation` を持つ）にする。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `loginDeleteKey` | `packages/contracts/src/rows/users.ts` | 新設 | `(row: LoginDeleteRow) => RowKey` | `{ pk: "USER#<user_id>", sk: "LOGIN_DELETE" }` を組む |

形と定義は次のとおりである。

- `loginDeleteRow`: `overwriteRow(1, …)`。列は `user_id`・`idp`・`subject`・`cognito_sub`・`reserved_at`・`attempt_id`・`lease_key`・`lease_until`。時刻の 2 列は `utcDateTime`、`attempt_id` と `lease_key` は `uuid`。`expire_at` は持たない（設計書の不変条件 L5。予約の行は解除の確定のトランザクションでだけ消える）
- `loginDeleteCodec`: `rowCodec` で作る。前の版の行が無いため `repair` を指定しない
- `tables.ts`: `{ name: "login_delete", skPattern: /^LOGIN_DELETE$/, codec: loginDeleteCodec, writes: "overwrite" }`
- `operations/users.ts`: `logins.delete` の `reasons` に `{ code: "login_delete_in_progress", status: 409, when: "always" }` を足す。`users.get` の結果のログインに `delete_pending: z.boolean()`（必須）を足し、今の見本には `false` を書く。`npm run generate` で生成物を作り直す

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `loginDeleteKey` | 失敗は無い（形を通った行だけを受ける） | — | — | — | — | — |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `API_FUNCTION_TIMING` | 定数（`as const`） | `packages/contracts/src/api-timing.ts` | `functionTimeoutSeconds: 10`・`signedRequestMaxAgeSeconds: 300`・`processingMarginSeconds: 60`・`clockSkewMarginSeconds: 60` |
| `IDEMPOTENCY_LEASE_MS` | 定数 | `packages/core/src/idempotency.ts` | `2 * functionTimeoutSeconds * 1000`（20,000）。今の `API_FUNCTION_TIMEOUT_MS` は消す |
| `LOGIN_DELETE_LEASE_MS` | 定数（公開） | `packages/core/src/idempotency.ts` | `API_FUNCTION_TIMING` の 4 つの和 × 1000（430,000） |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `loginDeleteKey` | `userKey`・`loginKey`・`loginLinkKey` | `packages/contracts/src/rows/users.ts` を読んだ | 使えない（ソートキーが違う）。同じ形の 1 行で書く |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `loginDeleteKey`（と行の形） | 見本の行がキー `USER#<利用者>` / `LOGIN_DELETE` になり、`db-users` の行の種類のうち `login_delete` に最初に当たる | `LOGIN_DELETE` が `login`・`login_subject` のパターンに当たらない | どの列を欠いても落ちる。形に `expire_at` の列が無い |
| `API_FUNCTION_TIMING` から導く定数 | `LOGIN_DELETE_LEASE_MS` が 4 つの和 × 1000、`IDEMPOTENCY_LEASE_MS` が `functionTimeoutSeconds` の 2 倍 × 1000 | 署名の有効期間が 300、2 つの余裕がどちらも 60 | 和の 1 項を落とすと落ちる |
| スタックの指定 | 合成した API の関数の `Timeout` が `functionTimeoutSeconds` と同じ | — | スタックの `timeout` を数の値へ戻して値を変えると落ちる |

## 外へ働きかける直前の照合（`checkRequester`）

満たす決定: 決定 1・2、受け入れ条件 1・5・6・12

分け方の理由: 予約の件の中身はハンドラー（#4）が組む。この変更の後、`dispatch` は「要求元の 2 件（要求を送ったセッションの対応の行と取り消しの行の照合）と一緒に打ち、どれが条件を満たさなかったかを返す」だけを持つ（決定 1）。同じ行の件を 1 件にまとめる規則は、既存の確定の組み立て（`compose`）が持つため、その部分を `mergeByRow` に取り出して両方が使う。引数なしの呼び出しは戻り値の型も今のまま（`boolean`）にするため、型を 2 つの呼び方の重ね合わせにする。戻り値を 1 つのオブジェクトにそろえると、`if (!(await ctx.checkRequester()))` と書いた呼び出しが型検査を通ったまま、条件を満たさなかった件を見逃してしまう。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `mergeByRow` | `packages/core/src/dispatch/dispatch.ts` | 新設 | `(entries: readonly { item: TransactItem; owner: Owner }[]) => { items: TransactItem[]; slots: Owner[][] }` | 同じ行を指す件のうち、片方が照合（`check`）のものを、条件を AND でつないだ 1 件にまとめ、件ごとの持ち主を残す |
| `checkRequesterOf` | `packages/core/src/dispatch/dispatch.ts` | 変更 | `(c: Ctx, state: RequesterCheck, writes?: readonly TransactItem[]) => Promise<boolean \| RequesterVerdict>` | 要求元の 2 件と渡された件を 1 つのトランザクションで打ち、条件を満たさなかった側を返す |
| `HandlerContext.checkRequester` | `packages/core/src/dispatch/types.ts` | 変更 | `CheckRequester` = `{ (): Promise<boolean>; (writes: readonly TransactItem[]): Promise<RequesterVerdict> }` | ハンドラーから見る契約 |

型は次のとおりである。`failed` は、渡した `writes` の中の番号（0 始まり、小さい順）である。

```ts
export type RequesterVerdict =
  | { readonly kind: "committed" }
  | { readonly kind: "requester_failed" }
  | { readonly kind: "write_failed"; readonly failed: readonly number[] };
```

- `checkRequesterOf`
  - 事前条件: `writes` の中の件どうしは、同じ行を指さない（指すと `writeAtomically` が断る）。`writes` の件のうち、要求元の件と同じ行を指すものは、1 件まであってよい。その件は `mergeByRow` で要求元の件と 1 件にまとめる
  - 事後条件: `committed` なら渡した件がすべて確定している。`requester_failed` と `write_failed`（条件の不成立でトランザクションが取り消された場合）と `WriteSpecError`（打つ前に断った場合）では、どの件も書かれていない。通信の例外など、確定しなかったと言い切れない失敗（`writeAtomically` が `WriteUnavailableError` に包む失敗）では、呼び出し側には確定したかどうかが分からない。実際には確定していることがある。トランザクションが確定した後に応答を失った場合で、このときは予約の件を含む全件が書かれている
  - 副作用: `db-users` などへの `TransactWriteItems` が 1 回

### 分岐の条件と結果

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `checkRequesterOf` | `writes` が無く、要求元の件が無い主体と操作 | 打たずに `true`（今のとおり） |
| `checkRequesterOf` | `writes` が無く、要求元の件がある | 通れば `true`、条件を満たさなければ `state.failed` を立てて `false`（今のとおり） |
| `checkRequesterOf` | `writes` が空の配列で、要求元の件も無い | 打たずに `committed` |
| `checkRequesterOf` | `writes` があり、全件が通る | `committed` |
| `checkRequesterOf` | `writes` があり、条件を満たさなかった件の持ち主に要求元の件がある（まとめた 1 件を含む） | `state.failed` を立てて `requester_failed`。`dispatch` がアイテムを 409 `state_mismatch` にする |
| `checkRequesterOf` | `writes` があり、条件を満たさなかったのが渡した件だけ | `write_failed` と番号の並び。`state.failed` は立てない |

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `checkRequesterOf` | DynamoDB の表に届かない（トランザクションの一時の取り消しで、再試行を使い切った場合を含む） | DynamoDB の失敗 | `commit` の例外 | `state.halted` に控えて投げる。ハンドラーが例外を握っても `dispatch` が止める（今のとおり） | 要求全体の 503 `unavailable` | 呼び出し側には成否が分からない。実際には、確定した後に応答を失い、予約の件まで書かれていることがある。予約を消す後始末はしない。呼び出し元は、冪等キーのリースの期限の後に、同じ冪等キーで送り直せる。送り直した要求は予約の行を強整合で読み直し、扱いを決める（設計書の「途中で止まった解除の再開」） |
| `checkRequesterOf` | 組み方の誤り（渡した件どうしが同じ行を指す） | ハンドラーの実装の誤り | `writeAtomically` の `WriteSpecError` | 止める | 要求全体の 503 `unavailable` | 何も書いていない。直すまで通らない |
| `mergeByRow` | 失敗は無い（まとめられない重なりは `writeAtomically` が断る） | — | — | — | — | — |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じ利用者の 2 つのログインの連携を、別の実行環境で同時に解除する | 予約の行 | 渡した件の条件（行が無い・リースの期限の後・`attempt_id` が自分）を、1 つのトランザクションで確定する。排他の仕組みは `dispatch` に足さない | 設計書の「途中で止まった解除の再開」のとおり |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `mergeByRow` | `compose` の中の `add`・`sameRow` | `dispatch.ts` を読んだ | `add` の中身を取り出して使う。`compose` は記録の行と済みの行を持つ組を受けるため、そのままは呼べない |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `checkRequesterOf` | 要求元の 2 件と予約の件を 1 つのトランザクションで打ち、`committed`。引数なしは今のテストのまま通る | `writes` の件が要求元の対応の行と同じ行を指すとき、`mergeByRow` が 2 件を 1 件にまとめる。別の実行がリースを引き継ぐ件は、`lease_until` の前なら条件を満たさず、後なら通る。同じ実行がリースを延長する件は、`attempt_id` が同じなら期限の前でも通り、違えば冪等キーが同じでも条件を満たさない | 予約の行が先にあれば、`write_failed` と条件を満たさなかった件の番号を返し、何も書かない。要求元の件が条件を満たさなければ、予約を書かず `requester_failed` を返す。要求元の件とまとめた件が条件を満たさなかったときも `requester_failed` を返す（まとめた件は要求元の条件を含むため）。擬似の表がトランザクションを確定した後に通信の例外を投げると、`WriteUnavailableError` で止まり（503）、予約の行は残る |
| `mergeByRow` | `compose` を通る今のテスト（全部か無かの同じ行の照合）が変わらず通る | 照合と書き込みの順が逆でも、書き込みの側が残る | 書き込みどうしの重なりはまとめない |

## 実行の ID と、結果を確定しない戻り値

満たす決定: 決定 4、受け入れ条件 3・4

分け方の理由: 実行の ID は、同じアイテムの確定の組み直し（確定のトランザクションが利用者の行の `version` の不一致で失敗したとき、`dispatch` が同じ実行の中でハンドラーを呼び直すこと）で同じ値にする（決定 4）。そのため `prepare` が 1 回作り、`Handled` に持たせて、呼び直しは `handle` の引数で受ける。`handle` の中で作ると呼び直しのたびに値が変わる。確定しない戻り値は、要求元の照合の失敗と同じ「アイテムの失敗を返し、何も書かない」経路なので、`handle` の同じ場所で扱う。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `handle` | `packages/core/src/dispatch/dispatch.ts` | 変更 | `(c: Ctx, value: unknown, authz: AllowedAuthz, leased: IdempotencyRow \| null, attemptId: string) => Promise<ItemResult \| Handled>` | ハンドラーへ実行の ID を渡し、`unsettled` の戻り値を 409 `in_progress` にする |
| `prepare` | `packages/core/src/dispatch/dispatch.ts` | 変更 | シグネチャは変えない | `handle` を呼ぶ前に実行の ID（`uuid` の `v4`）を 1 つ作る |

型の変更は次のとおりである。

- `HandlerContext` に `readonly attemptId: string`
- `HandlerOutput` に `readonly unsettled?: true`
- `dispatch.ts` の `Handled` に `readonly attemptId: string`。`settleElement` と `allOrNothingOnce` の呼び直しは `h.attemptId`（`p.attemptId`）を渡す

`handle` の戻り値の判定は、上から順に当てる。

| 条件 | 結果 |
| --- | --- |
| 照合が表に届かなかった | 控えた例外を投げる（今のとおり） |
| 要求元の照合に失敗した | 409 `state_mismatch`（今のとおり） |
| 戻り値の `unsettled` が `true` | 409 `in_progress`。`result`・`writes`・`conflicts` は読まず、形も照らさない |
| ほか | 今のとおり `checkOutput` を通して `Handled` |

この変更の後、`unsettled` の戻り値は `Handled` にならない。そのため、状態の書き込み・アイテムの記録の行・冪等キーの済みの行を書かず、冪等キーのリースも解放しない。全部か無かの操作では、今の決まりのとおり、ほかのアイテムの失敗と同じく扱われ、リースは解放される。この設計で `unsettled` を返すのは、全部か無かでない `logins.delete`（#4 が実装する）だけである。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `handle` | ハンドラーが結果を確定できない | 同じ冪等キーの前の実行がリースを持つ | 戻り値の `unsettled` | 呼び出し元へ返す | アイテムの 409 `in_progress` | 何も書かない。冪等キーのリース（20 秒）の後に同じキーで送り直すと、ハンドラーがもう一度呼ばれる |
| `prepare` | 実行の ID を足したことで増える失敗は無い | — | — | — | — | — |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `prepare`・`handle` | ハンドラーが UUID の形の `attemptId` を受ける | 組み直しの呼び直しは同じ値、同じ冪等キーの送り直しと次のアイテムは別の値 | `unsettled` は 409 `in_progress` で、ハンドラーの書き込みも済みの行も書かない。リースの期限の後の送り直しでハンドラーが呼ばれる |

## #4 が実装する構成要素

満たす決定: 決定 3・4・5・6、受け入れ条件 3・7・11

分け方の理由: `logins.delete`・`sessions.create`・`users.get` のハンドラー、連携の解除で使う Cognito の口の実装、画面の自分の設定は、設計書の「設計の結果」のとおり #4 が実装する。ファイルと関数は #4 の詳細設計が決める。

#106 の実装が #4 へ渡すものは次のとおりである。

| #4 の構成要素 | 使うもの |
| --- | --- |
| `logins.delete` のハンドラー | `ctx.attemptId`・`ctx.checkRequester(writes)`・`unsettled`・`loginDeleteCodec`・`LOGIN_DELETE_LEASE_MS`・理由のコード `login_delete_in_progress` |
| `sessions.create` のハンドラー | `loginDeleteKey`（予約が無いことの照合） |
| `users.get` のハンドラーと画面 | `loginDeleteCodec`・応答の `delete_pending` |
