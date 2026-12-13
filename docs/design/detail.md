# 詳細設計: 横断の部品が 1 か所にあり、画面・API・MCP のリクエストが同じ振り分けで同じ判定と記録を通る

次の項目を、モジュールと関数の粒度へ下ろす。

| 設計 | 受ける項目 |
| --- | --- |
| [全体の設計](../nd-factory/design.md) | 不変条件 I2・I4・I5・I8・I9・I12〜I15 |
| [横断の部品](../nd-factory/detail/core.md)・[CI と手元の検査](../nd-factory/detail/ci.md) | 「横断の部品の保存先の基準」「定数とデータの保存先の基準」 |
| [API と MCP](api.md) | 「呼び出しの規約」「認証と主体」「認可」「操作の記録」「スキーマの正本」 |

扱うのは、リポジトリ内のモジュールの置き場と依存の向き、横断部品が公開する関数の仕様・異常系・並行と排他・ログの出し方・テスト観点である。
各コンテキストのモジュール（利用者とチーム・プロジェクト・実行の制御ほか）の関数と、横断部品の形の細部（ファイルの分け方・型の項目順）は、ここでは決めず、下の構成要素ごとの「実装する課題」が詳細設計を書く。

この文書は、頭の「地図」と、構成要素ごとの節からなる。各節は、満たす決定（番号は[決定の保存先](../nd-factory/design.md#決定の保存先)の表で引く）と実装を受け持つ課題の番号で始まる。実装済みの部分がある節は、済んだ部分と残る作業を分けて書く。全体の設計が「詳細設計が持つ」と回した中身は、構成要素の節か、その節の実装する課題の詳細設計が受ける。

## 地図

モジュールの保存先はディレクトリの単位で決める（`*` はまだ無い保存先で、その節の実装する課題が足す）。ファイルの単位の配置は決めない。

```text
nd-factory/
├── packages/
│   ├── contracts/          スキーマの正本。操作表・値の形・設定の形・終了コード・生成
│   │   ├── src/
│   │   ├── data/           事実と方針のデータ（料金プラン・再試行の方針・秘密の形・終了コード）
│   │   ├── schema/         生成した JSON Schema と OpenAPI
│   │   └── scripts/        生成のスクリプト
│   └── core/               横断の部品（時計・ID と冪等キー・ログと伏せ字・外部の呼び出しと再試行・
│       └── src/              条件付き書き込み・認証・認可判定・利用量判定・操作記録の書き込み・操作の振り分け）
├── apps/
│   ├── api/                API と MCP の 1 つの関数・定期ジョブ・通知の送信側・テーブルの移行・DB セットアップ
│   │   └── src/
│   │       ├── entries/    Lambda ごとのエントリポイント（api-fn・migrate・census・db-prep。patrol・notifier・github-idp-fn はまだ無い）
│   │       ├── modules/  * コンテキストごとのモジュール（操作のハンドラーと、認可の判定へ渡す読み手）
│   │       ├── db-prep/    DB セットアップ関数の処理の本体（SQL の手順・シークレットのバージョン・終了記録インタフェースの型）
│   │       └── users-handler.ts・user-store.ts  サインインした利用者の読み書き
│   ├── web/                画面
│   ├── runner/           * ランナー（ECS のタスクと手元のコンテナで同じものが動く）
│   └── nd-runtime/       * nd ランタイム（手元のマシンで動く）
├── infra/                  CDK のスタックと設置のコマンド
│   ├── bin/
│   ├── lib/
│   ├── setup/
│   └── test/
└── tools/                  検査
    ├── ref-check/          参照の検査
    ├── checks/             漏れ・境界・使える量の判定の外の比べ・I14 の対応・NDF の契約の照合
    ├── mock-viewer/        画面のモックを見るビューアー
    └── test/               CI の定義のテスト
```

依存は一方向で、循環を持たない。

| 保存先 | 依る先 | 決まり |
| --- | --- | --- |
| `packages/contracts` | zod だけ | ほかに何にも依らない。NDF の契約の使い方（`src/ndf-contract-use.ts`）だけは、区間の報告の見出しと節を決める GFM の解析器（`mdast-util-from-markdown`・`mdast-util-gfm`・`micromark-extension-gfm`。[NDF の契約の使い方と照合](../nd-factory/detail/ndf-contract.md)）にも依る。どれも `node:` の組み込みを読まない |
| `packages/core` | `packages/contracts` だけ | 各コンテキストのテーブルの行を読む所（席・割り当て・委任・マシン・レーン）は、`core` が読み手の型（ポート）だけを持ち、`apps/api/src/modules/` が中身を渡す。これで `core` から `apps` への向きの依存を作らない |
| `apps/api`・`apps/runner`・`apps/nd-runtime` | `packages/core` と `packages/contracts` | `apps/*` どうしは互いに import しない（ランナーと API は HTTP のルートだけでつながる） |
| `apps/web` | `packages/contracts` と、`packages/core` のうちブラウザーで動くモジュール（`clock`・`ids`・`redact`・`log`）だけ | — |
| `infra` | `packages/contracts` | `apps/*` を import せず、エントリポイントのファイルのパスをアセットとしてバンドルするだけにする |
| `tools` | `packages/contracts` | ほかの保存先のコードを文字として読む |

`packages/core` の関数は、「未実装」と付けたものを除いて [#2 で実装済み](../specifications/contracts-and-core.md) である。「未実装」の後ろの番号は、その関数を足す課題である。

| 保存先 | モジュール | 最上位の関数 |
| --- | --- | --- |
| `packages/contracts/` | 操作の表・値の形・ID のプレフィックス・理由のコード・設定の形 | 生成スクリプトの関数。操作定義の型 `OperationDef` を `core` へ出す |
| `packages/core/` | `clock` | `createClock` |
| `packages/core/` | `ids` | `newId`・`parseId` |
| `packages/core/` | `idempotency` | `claimIdempotency`・`readIdempotency`・`settleIdempotency` |
| `packages/core/` | `redact` | `redact` |
| `packages/core/` | `log` | `createLogger` |
| `packages/core/` | `retry` | `classifyFailure`・`isRetryableCancellation` |
| `packages/core/` | `outbound` | `callHttp`・`awsClient` |
| `packages/core/` | `db` | `createDb`（テーブルへ送る境） |
| `packages/core/` | `conditional-write` | `putIfAbsent`・`replaceIfVersion`・`deleteIfVersion`・`writeAtomically` |
| `packages/core/` | `auth` | `authenticate`・`verifyLoginToLink`・`idempotencyPrincipalKey` |
| `packages/core/` | `authorize` | `visibleProjectIds`・`authorize` |
| `packages/core/` | `usage-limit` | `judgeUsage`・`usageAddItem` |
| `packages/core/` | `audit` | `auditItem`・`appendAudit` |
| `packages/core/` | `dispatch` | `readHttpCall`・`dispatch`・`writeHttpResponse`。`readMcpCall`・`createMcpHandler`・`createMcpServer`・`serveMcp`・`writeMcpResponse`（5 つとも未実装。#11） |
| `apps/api/src/entries/` | API と MCP の 1 つの関数のエントリポイント・定期ジョブ・通知の送信側・テーブルの移行・DB セットアップ | エントリポイントの関数（HTTP は `readHttpCall` → `dispatch` → `writeHttpResponse`、MCP は `readMcpCall` → `serveMcp` を呼ぶだけ。`serveMcp` は SDK へ渡す前に `authenticate` で主体を決め、実行環境ごとに 1 回作った `createMcpHandler` のハンドラーへ渡す。ハンドラーはリクエストごとに `createMcpServer` でサーバーを作り、`tools/call` のツール処理の中で、決めた主体のまま `dispatch` → `writeMcpResponse` を呼ぶ。`dispatch` を通らなかったレスポンスは、返す前に `serveMcp` が `appendAudit` で要約のレコードを書く） |
| `apps/api/src/modules/` | コンテキストごとのモジュール | 操作ごとのハンドラーと、`authorize` へ渡す読み手 |
| `apps/api/src/db-prep/` | DB セットアップ関数の処理の本体 | `createDbPrepHandler` ほか（関数の粒度は #13 の詳細設計）。`packages/contracts`（と、できた後の `packages/core`）だけに依り、`modules/` を import しない。終わりの記録のインタフェースは型（ポート）だけを持ち、中身は `entries/db-prep.ts` が `modules/` のプロジェクトのモジュールから渡す（#6）。`entries/db-prep.ts` のほかは `db-prep/` を import しない |
| `apps/web/` | 画面 | 画面ごとの関数（[画面](../nd-factory/detail/web-screens.md)） |
| `apps/runner/` | ランナー | ランナーの関数。API への送信は `callHttp` を通す |
| `apps/nd-runtime/` | nd ランタイム | nd ランタイムの関数。API への送信は `callHttp` を通す |
| `infra/` | スタックと設置のコマンド | スタックの構築子と、設置コマンドの関数。`packages/core` の関数を使わない |
| `tools/checks/` | 足す検査 | 検査の関数。境界の検査は [横断の部品の保存先の基準](../nd-factory/detail/core.md#横断の部品の保存先の基準) の「保存先の外で直に使わないもの」を、`apps/` の 4 つの保存先の実行時のコード（`apps/api/src/` の `entries/`・`modules/`・`db-prep/` を含む）でだけ探す。`packages/core` は部品の保存先そのもので、`infra/`・`tools/` は組み立てと反映の時だけ動くため対象から外す（プラットフォームの決定 91） |

境界検査の対象は、実行時に動くコード（`apps/` の 4 つの保存先。`apps/api/src/db-prep/` を含む）である。`packages/core` より先にできる `db-prep/` は、AWS SDK のクライアント・`pino`・`p-retry` を直に使う。境界の検査を CI に載せる変更より前に、#56 がこれらを横断の部品へ寄せる。`infra/` と `tools/` は組み立てと反映の時だけ動くため、対象から外す。`infra/setup/` は AWS SDK のクライアントを直に作ってよい。

横断部品の型どうしの関係と多重度は次のとおりである。型だけを描き、項目の並びは描かない（項目は各構成要素の「内部のデータと定数」）。型の名前はコードの型の名前と照合するため識別子のまま載せる。操作の表の型は [スキーマの正本](api.md#スキーマの正本) のクラス図、配置は [コンテナの図](../nd-factory/detail/app-stack.md) にある。

```mermaid
classDiagram
    class OperationCall
    class Principal
    class OperationDef
    class DispatchDeps
    class ScopeReader
    class AuthzDecision
    class ItemAuthz
    class TransactItem
    class WriteOutcome
    class AuditEntry
    class IdempotencyClaim
    OperationCall "1" --> "0..1" Principal : MCP で決めた主体
    OperationCall "1" --> "1" OperationDef : 操作の名前で引く
    DispatchDeps "1" --> "1" ScopeReader : 読み手を注入
    DispatchDeps "1" --> "1..*" OperationDef : 操作の表
    AuthzDecision "1" --> "0..100" ItemAuthz : アイテムごと
    OperationCall "1" --> "1" AuthzDecision : authorize の結果
    OperationCall "1" --> "1..100" IdempotencyClaim : キーを持つアイテムごと
    TransactItem "1..100" --> "1" WriteOutcome : writeAtomically
    AuditEntry "1" --> "1" TransactItem : auditItem
    ScopeReader ..> Principal : 主体ごとに見える集まり
```

各節の「既存の部品の再利用」の見方は次のとおりである。再利用の候補は、依存のライブラリ（各 `package.json` と `package-lock.json`）・足すと決めたライブラリ・Node 24 の組み込みである。リポジトリにある現行コードからの引き継ぎは、この表の範囲に入れない。表の「使えない（無い）」は、この範囲に使える部品が無いことを指し、今のコードの形を引き継がないことを指さない。表の「作る」は部品を自前で持つと決めたことを指し、これから作る作業が残ることは指さない（未実装の関数は「関数の仕様」の種類の列で分かる）。

## 時計と ID

満たす決定: 決定 47・91。不変条件 I15。全体の要求の受け入れ条件 S12-1

保存先は `packages/core`（`clock`・`ids`）。#2 で実装済みである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 1 文 |
| --- | --- | --- | --- | --- |
| `createClock` | `packages/core`（`clock`） | 既存 | `(source?: () => number) => Clock` | 今の時刻を UTC で返す時計を作り、テストで時刻の元を差し替えられるようにする |
| `newId` | `packages/core`（`ids`） | 既存 | `(kind: IdKind, clock: Clock) => Id` | 種類のプレフィックスと UUIDv7 から ID を作る |
| `parseId` | `packages/core`（`ids`） | 既存 | `(kind: IdKind, value: string) => Id \| null` | 受けた ID が指定の種類の形かを照合する |

- `createClock`
  - 事前条件: `source` は UNIX のミリ秒を返す
  - 事後条件: `now()` は `Date`、`iso()` は末尾 `Z`・ミリ秒 3 桁の RFC 3339、`epochMs()` は UNIX のミリ秒の数（`newId` の時刻・TTL・経過の時間の計算に使う）を返す。同じ時計から得た値は、3 つの読み口をどう混ぜて呼んでも減らない（元が戻っても前に返した値を下回らない）
- `newId`
  - 事前条件: `kind` はスキーマの正本の ID の頭の集まりの 1 つ（型で弾き、実行の時も照合して外れは例外にする）
  - 事後条件: 戻り値は `<頭>_<UUIDv7>` の小文字で、時刻の順に並ぶ。バイト列は `uuid` の `v7` に `msecs`（`clock` のミリ秒）と `seq`（下の単調性の状態）を渡して組む。単調性の状態（前のミリ秒と連番）は `newId` が実行環境ごとに持ち、時計が進めば連番を乱数から取り直し、進まないか戻れば前のミリ秒のまま連番を 1 足し、連番があふれたらミリ秒を 1 進める。乱数は `uuid` の乱数（`node:crypto`）だけから取る
- `parseId`
  - 事後条件: プレフィックスと UUIDv7 の形が合えば値を、合わなければ `null` を返す（呼び出し元は 404 と同じに扱う）

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `Clock` | 型 | `packages/core`（`clock`） | `{ now(): Date; iso(): string; epochMs(): number }` |
| `IdKind` | 型（値の集合はスキーマの正本） | `packages/contracts`（ID のプレフィックスの集まり） | `usr`・`team`・`inv`・`prj`・`repo`・`trf`・`spr`・`lane`・`apr`・`qst`・`ntc`・`dst`・`dlg`・`mch`・`key`・`aud`（[値の形](api.md#値の形)） |

### 既存の部品の再利用

| 関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `createClock` | 時計のライブラリ | 依存のライブラリの一覧 | 使えない（無い）。依存の注入で時刻の元を差し替える形で作る |
| `newId` | `node:crypto` の `randomUUID`・`uuid` の `v7`（LIB46） | Node 24 の組み込みと `uuid` 14.0.3 の `v7` の実装 | `randomUUID` は UUIDv4 で時刻の順に並ばないため使えない。`uuid` の `v7` を足してバイト列を組む。`v7` は `msecs` と `seq` を渡すと内側の単調性の状態を使わず、渡した値でバイト列だけを組む。そのため、注入した時計と単調性の状態は `newId` が持つ（ビットの並びを自前で書かず、時刻の差し替えはテストで効かせる） |
| `parseId` | `zod` の正規表現の検証 | スキーマの正本の依存 | 使う（形は zod の正規表現で持ち、`parseId` はその検証を呼ぶ） |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `createClock` | 差し替えた元の時刻を `Date`・`iso()`・`epochMs()` で返す | ミリ秒が 0 のときも 3 桁・末尾 `Z`。元が戻っても `epochMs()` を含むどの読み口の値も減らない | 無し |
| `newId` | 頭と UUIDv7 の形。2 つ作ると後の方が大きい | 同じミリ秒の中で 1,000 個作っても重ならない | 集合に無い種類は型で弾き、実行の時も例外にする |
| `parseId` | 合う ID を返す | 大文字・プレフィックスの違い・バージョンの数字が 7 でない値は `null` | 空・長すぎる値は `null` |

## ログと伏せ字

満たす決定: 決定 91。不変条件 I9

保存先は `packages/core`（`redact`・`log`）。#2 で実装済みである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 1 文 |
| --- | --- | --- | --- | --- |
| `redact` | `packages/core`（`redact`） | 既存 | `(value: unknown) => unknown` | 値のツリーをコピーし、秘密を示すキー名の値と秘密の形をした値を伏せる |
| `createLogger` | `packages/core`（`log`） | 既存 | `(context: LogContext, sink?: (line: string) => void) => Logger` | リクエストの ID などの文脈を持った、JSON の 1 行を出すログの書き手を `pino`（LIB93）で作る |

- `redact`
  - 事後条件: 戻り値に、秘密の形のデータに当たるキーの値と、秘密の形に当たる文字列が残らない。元の値は変えない。循環は `"[cycle]"` に替える
- `createLogger`
  - 事前条件: `context` は `request_id`・`fn`・`endpoint` をすべて持つ（型で弾く。画面は自分が呼ぶエンドポイントの名前を渡す）
  - 事後条件: `Logger.info`・`warn`・`error` は、`pino` の `formatters.log` と `hooks.logMethod` で文脈と項目と文を `redact` に通して 1 行の JSON にし、`sink` へ渡す。`Error` の値は `redact` が `name` と文だけの素の物に替え、Node の `pino` が `err` の鍵に掛ける標準のエラーの直列化（`type`・`stack` を足す）は `serializers` で止める。ブラウザーバージョンは直列化を掛けないため、どちらの出力も `redact` の写しのままでそろう。`child` は渡した項目を伏せた写しにして持ち、項目を読めない（読むと投げる getter など）ときは投げずに親のロガーのまま続ける。どの呼び出しも呼び手へ例外を投げない
  - 副作用: 標準出力へ 1 行を書く（Lambda では CloudWatch Logs へ届く）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `createLogger` | 書けない | 標準出力のエラー・値を JSON にできない | `sink` の呼び出しと `JSON.stringify` | 既定値で続ける（JSON にできない値は `"[unserializable]"` に替える。`sink` の例外は捨てる） | 無し（ログの欠けは操作の結果を変えない） | 後始末なし |
| `createLogger` | `child` の項目を読めない | 読むと投げる getter・壊れた物 | `child` の中で項目を伏せた写しにする所 | 投げずに親のロガーを返し、その項目を付けずに続ける | 無し（ログの欠けは操作の結果を変えない） | 後始末なし |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `LogContext`・`Logger` | 型 | `packages/core`（`log`） | 文脈は `request_id`・`fn`・`endpoint`（エンドポイント）。項目は `level`・`msg`・`time` と任意の ID と数 |
| 秘密の形のデータ | 設定値（データ） | `packages/contracts/data/`（秘密の形） | キーの名前（`authorization`・`token`・`secret`・`password`・`credentials`・`private_key`・`dsn` を含む名前）と値の形（`ndfd_`・`ndfm_`・JWT の形・`ghs_` などの GitHub の token・秘密鍵のプレフィックス・利用者と合言葉を含む接続の URL・AWS の一時キーの形）。データを読む処理は 2 つで、実行時の `redact` と、生成時のダミーデータの検査（`packages/contracts/scripts/artifacts.ts` が公開用のダミーデータを同じ値の形で検査し、当たれば生成を止める）である。CI の漏れの検査（gitleaks）はこのデータを読まず、`.gitleaks.toml`（nd-factory の規則と作り物の値の許可）・`tools/checks/gitleaks-default.toml`（gitleaks の既定の規則）・CI の秘密 `LEAK_CHECK_PATTERN`（実際の値）を読む。このデータから gitleaks の設定を生成しない（#1 の設計の決定 3） |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `createLogger` | 1 行の JSON（`time`・`level`・`msg`・`request_id`・`fn`・`endpoint` と呼び手の項目）。すべて `redact` を通す。前の 6 つは必須の項目で、呼び手の項目と `child` の文脈の同じ名前は `field.` を頭に付けて残し、上書きさせない。避け先（`field.time` など）が呼び手の鍵か先の改名で埋まっていれば `field.time#2` のように番号を付け、値を黙って落とさない（`child` の文脈が先、呼び出しの項目が後の順で付ける）。必須でない同じ名前は、呼び出しの項目が `child` の文脈に勝ち、1 行に同じ鍵を 2 度書かない | 標準出力（CloudWatch Logs、30 日）。画面ではレベルに合う `console` の口へ JSON の 1 行を渡す | 秘密の形の値・秘密の鍵の名前の下の値（どの深さでも） |
| `redact` | 伏せた所を `"[redacted]"` に替えた写し。伏せた鍵の名前が重なれば 2 つ目から `"[redacted]#2"` のように番号を付け、`Set` は配列、`Map` は `[鍵, 値]` の組の配列に写す（項目を黙って落とさない） | 戻り値だけ | 伏せる前の値の一部（頭や長さも残さない） |

### 既存の部品の再利用

| 関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `redact` | 伏せ字のライブラリ | 依存のライブラリの一覧 | 使えない（無い）。秘密の形は `packages/contracts/data/` の秘密の形のデータ（キーの名前と値の形）から読む。CI の漏れの検査の設定（`.gitleaks.toml`・`tools/checks/gitleaks-default.toml`）は別に持ち、`redact` はそれを読まず、このデータから gitleaks の設定を生成もしない（#1 の設計の決定 3） |
| `createLogger` | ログのライブラリ（`pino`（LIB93）・Powertools の Logger） | 依存のライブラリの一覧と採用版の型の宣言 | 使う（`pino` を書き手にし、ブラウザーでは `pino` のブラウザーバージョンを使う）。値の形での伏せ字はどのライブラリも持たないため、`pino` の `formatters.log` と `hooks.logMethod` から自前の `redact` を通す。Powertools の Logger は `node:` の組み込みを読み、画面で動かないため使えない。直す前の結論は「使えない（1 行の JSON は `JSON.stringify` で足りるため足さない）。作る」で、構造化ログの書き手（レベル・子の文脈・書き先）を自前で持ち続けることになるため改めた（Value 15） |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `redact` | `authorization`・`token` の下の値が伏せられる | 入れ子の深い所・配列の中・キー名の大文字と小文字・文字列の中に埋まった `ndfd_` | 循環する値で止まらない。元の値を変えない |
| `createLogger` | 1 行の JSON に文脈が付く | 項目が空・数だけ。`err` と `error` の鍵の `Error` が Node とブラウザーバージョンの両方で `{name, message}` だけになる（`type`・`stack` が付かない）。必須の名前と避け先（`time` と `field.time`）を同じ行で渡す・`child` と呼び出しで同じ必須の名前を渡すと、番号を付けて両方が残る | JSON にできない値は替えて出す。`sink` の例外で呼び手が落ちない（「書けない」の行）。`child` の項目を読めなくても親のロガーで続く |

## 外部の呼び出しと再試行

満たす決定: 決定 46・91

保存先は `packages/core`（`retry`・`outbound`）。#2 で実装済みである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 1 文 |
| --- | --- | --- | --- | --- |
| `classifyFailure` | `packages/core`（`retry`） | 既存 | `(e: unknown) => FailureClass` | HTTP の状態・`ky` のエラー・AWS SDK の例外の名前・ネットワークのエラーを 5 つの分類に分け、呼び手が結果の扱い（409・404・503 など）を決められるようにする。再試行の判断には使わない（再試行は `ky`・AWS SDK・`p-retry` の設定が持つ） |
| `isRetryableCancellation` | `packages/core`（`retry`） | 既存 | `(e: unknown) => boolean` | `TransactionCanceledException` の取り消しの理由に一時の失敗（`TransactionConflict`・`ThrottlingError`・`ProvisionedThroughputExceeded`・`RequestLimitExceeded`）があり、拒否した理由（`ValidationError`・`ItemCollectionSizeLimitExceeded`）が無いかを返す（拒否した理由が並ぶ取り消しは送り直しても同じ件で拒否されるため偽）。AWS SDK はトランザクションの取り消しを繰り返さないため、`writeAtomically` の `p-retry` が繰り返す対象をこれで決める（`classifyFailure` と同じ理由の集まりを使う） |
| `callHttp` | `packages/core`（`outbound`） | 既存 | `(req: OutboundRequest, policyName: HttpPolicyName, deps: OutboundDeps) => Promise<OutboundResult>`（`HttpPolicyName` は方針のデータのうち種類が `http` の方針の名前だけの型） | 外への HTTP の呼び出しを `ky`（LIB91）で、タイムアウト・再試行・分類つきで行う |
| `awsClient` | `packages/core`（`outbound`） | 既存 | `<C>(Client: new (config: AwsClientConfig) => C, policyName: AwsPolicyName) => C`（`AwsPolicyName` は種類が `aws` の方針の名前だけの型） | AWS SDK のクライアントを、方針のデータの再試行の設定とタイムアウトで作る |

- `classifyFailure`
  - 事後条件: 戻り値は `retryable`（一時の失敗。時を置けば通り得る。ライブラリが繰り返せるリクエストでは再試行を使い切った後。冪等でないリクエストの 408・500・502・503・504・タイムアウトのように、届いたか分からず繰り返さない失敗もこれに入り、繰り返すかは呼び手が決める）・`conflict`・`not_found`・`rejected`・`unknown` のどれか
- `isRetryableCancellation`
  - 事後条件: 真か偽
- `callHttp`
  - 事前条件: `req.url` は `https:`。`req.idempotent` を呼び手が決めている
  - 事後条件: 戻り値は状態・ヘッダの一部・本文と分類。再試行の回数・`Retry-After` の上限・待ちの上限・リクエストごとのタイムアウト・全体の期限は、方針のデータの値を `ky` の設定（`retry`・`timeout`・`totalTimeout`）へ渡す。`throwHttpErrors` は既定の真のままにする（偽にすると `ky` は 2xx でないレスポンスを成功と見て再試行しない）。手順は次の 4 つである。
    - (1) `retry` は `limit`・`backoffLimit`・`maxRetryAfter` を方針から、`methods` を全ての方法（冪等かは方法でなく `req.idempotent` で決める）、`statusCodes` を 408・429・500・502・503・504、`afterStatusCodes` を 429・503、`retryOnTimeout` を `req.idempotent` にする。
    - (2) 冪等でないリクエストは `shouldRetry` で、届かなかったと分かる失敗（接続の拒否の `NetworkError`・429 の `HTTPError`）だけに真、ほかに偽を返す。冪等なリクエストは `shouldRetry` を置かず、`ky` の既定の判断に任せる。
    - (3) 2xx のレスポンスは本文を `ky` の再試行の中（`afterResponse` の hook）で読み切り、`OutboundResult`（分類 `ok`）にする。本文の読み取りには、その試行の残りの期限（方針の `timeout_ms` を試行の `fetch` を呼んだ時点から数え、ヘッダまでに使った時間を引いた残り）を掛ける。ヘッダと本文の合計が `timeout_ms` を超えた試行はタイムアウトとする。試行の期限は実時間のタイマーで測り、注入の時計（`deps.clock`）には頼らない。本文を終わりまで読み切ったときだけ `ok` にし、期限切れでは hook が持つ読み手を取り消して本文の流れを閉じる。全体の期限（`totalTimeout`）は `ky` が hook にも掛ける。全体の期限で本文の読み途中に抜けた場合も、`callHttp` は本文を読む読み手を取り消す（`fetch` が中断を本文の流れへ伝えないと、`ky` による写しの取り消しは読み手の錠で失敗し、読み取りと元の流れが残るため）。本文のタイムアウトと読み取りのエラー（接続の切断）は、冪等なリクエストなら `ky.retry` で残りの回数を使って繰り返し（`beforeRetry` のログはラッパーの中の失敗の名前と分類で書く）、冪等でないリクエストなら 2xx を受けて届いているため繰り返さずに `TimeoutError`・`NetworkError` として状態 0 の `retryable` で返す。`ky` の読み口（`.text()`）は再試行が終わった後に読むため、そこでタイムアウトになると冪等なリクエストでも残りの回数を使えない。転送には自動で従わず（`redirect: "manual"`。`https:` の相手が `http:` へ 307・308 を返すと本文が平文で送り直され得る）、3xx は `location` を付けた結果（分類 `rejected`。繰り返さない）で返す。転送先へ送り直すか（`location` の `https:` を照合し、呼び手が `callHttp` を呼び直す）・304 を済みとみなすかは呼び手が状態とヘッダを読んで決め、`callHttp` は転送に従わない。
    - (4) 再試行を使い切った 429・5xx と、再試行しない 4xx は `HTTPError` として届くため、`callHttp` が捕まえて `error.response` の状態とヘッダの一部、`error.data`（`ky` が読んだ本文）から `OutboundResult` に組み、分類は `classifyFailure` で付ける（例外にしない）。タイムアウト（`TimeoutError`）とネットワークのエラー（`NetworkError`）も同じく `OutboundResult`（状態 0）にする
  - 副作用: 外部への HTTPS のリクエスト（GitHub・IdP の鍵・Web Push・Slack・ランナーから API）
- `awsClient`
  - 事前条件: `Client` は SDK のクライアントの class（`DynamoDBClient` など）。地域・資格情報・エンドポイントは渡さず、SDK が実行環境（`AWS_REGION`・`AWS_ENDPOINT_URL_*` など）から読む
  - 事後条件: 戻り値のクライアントは `retryMode`（`standard`）・`maxAttempts`・リクエストごとの期限が方針のデータの値。期限はリクエスト 1 回の全体（接続から本文の読み終わりまで）に掛け、過ぎたリクエストを `TimeoutError` で切る（SDK は一時の失敗として繰り返す）。Smithy の `requestTimeout` は `throwOnRequestTimeout` を真にしてもレスポンスのヘッダを受け取ると解かれ、ヘッダの後に本文が止まる相手を待ち続けるため、`requestHandler` には Node の扱い手（`NodeHttpHandler`）をラッパー、本文の流れが閉じるまで期限を掛ける扱い手（`DeadlineHttpHandler`）を渡す。期限のタイマーはイベントループを保たない（`unref`）。呼び手が本文を読まずに捨てると流れが閉じず期限まで残るため、短く生きる Node のプロセス（設置のコマンドなど）の終わりを引き止めない。読み途中のリクエストはソケットがイベントループを保つため、期限は変わらず効く。本文を読み終えずに返す呼び出し（S3 の `GetObject` などの流れの本文）には使わない（期限で流れの本文が `TimeoutError` で切れる。この挙動はテストで固め、流れの本文を返すクライアントをラップする変更が気づかれるようにする）。ラップするのは DynamoDB・ECS・Secrets Manager・STS で、どれも本文を読み終えて返す。再試行は SDK の組み込み（待ちの上限と全幅のゆらぎ・呼びすぎの扱いを含む）に任せる。同じ class と同じ方針の名前の 2 回目は同じクライアント（同じ `DeadlineHttpHandler` とソケットのプール）を返す。キャッシュは class と方針の名前の組で引く。class はモジュールの読み込みで 1 つに決まるため、呼び手が呼び出しの場で書いてもキャッシュが効く（構築子をラップする関数を鍵にすると、呼び出しの場で書いた関数は呼ぶたびに別の鍵になり、クライアントと扱い手を作り直す）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `callHttp` | タイムアウト（ヘッダまでと、2xx のヘッダの後の本文の読み取りの両方） | 相手が遅い・ネットワークの不調（2xx のヘッダの後に本文が止まる・本文の途中で切れるのを含む） | `AbortSignal` のタイムアウトと、本文の読み取りの期限 | 冪等なリクエストは `ky` が再試行し（本文のタイムアウトと途中の切断も `ky.retry` で残りの回数を使う）、冪等でないリクエストは呼び出し元へ返す（ヘッダまでのタイムアウトは届いたか分からない。本文のタイムアウトは届いている） | 呼び手が決める。届いたか分からない外への作成は「行う予定」の行にフラグを残し、作り直さない（[起票の依頼](execution.md#起票の依頼)） | 冪等なら再実行できる |
| `callHttp` | 相手の 408・429・500・502・503・504 | 呼びすぎ・相手の障害・相手の側のタイムアウト | レスポンスの状態 | `ky` が再試行する（`Retry-After` を方針の上限まで守る）。冪等でないリクエストは 429 だけを繰り返し、408・500・502・503・504 は届いたか分からないため繰り返さない | 使い切るか繰り返さなければ呼び手へ `retryable` の結果 | 冪等なら再実行できる。冪等でないリクエストはタイムアウトと同じく呼び手が決める |
| `callHttp` | 相手の 4xx（408・429 を除く）と 501 | リクエストのエラー・権限の無さ・相手に無い機能 | レスポンスの状態 | 繰り返さずに呼び出し元へ返す（`rejected`・`not_found`・`conflict`） | 呼び手が決める | 同じリクエストの再実行は同じ結果 |
| `callHttp` | 相手の 3xx（301・302・303・307・308・304 など） | 相手が転送を返した・条件付きのリクエストで変わっていない | レスポンスの状態（`redirect: "manual"` のため `ky` が `HTTPError` で返す） | 転送に従わず、繰り返さずに呼び出し元へ返す（`rejected`。ヘッダに `location` を付ける）。ログは warn の「3xx を返し、転送に従わずに返した」（「相手が拒否した」と書かない） | 呼び手が決める。転送先へ送るなら `location` が `https:` であることを照合して呼び直す。304 は条件付きのリクエストを送った呼び手が済みとみなす。決めていない呼び手は失敗として扱う | 同じリクエストの再実行は同じ結果 |
| `callHttp` | 相手のほかの 5xx（505 など） | 相手の想定外のレスポンス | レスポンスの状態 | 繰り返さずに呼び出し元へ返す（`unknown`） | 呼び手が決める | 呼び手が決める |
| `callHttp` | `https:` でない URL | 呼び出し元のエラー | 送る前の照合し | 止める（例外） | API では 503 `unavailable` とログの error | 直すまで再実行しない |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `classifyFailure` | 408・429・500・502・503・504・ネットワークのエラー・タイムアウト・`ThrottlingException`・`ThrottledException`・`ProvisionedThroughputExceededException`・`RequestLimitExceeded`・`TooManyRequestsException`・`InternalServerError`・`ServiceUnavailable`・`ServiceUnavailableException`・`InternalServerErrorException`・`RequestTimeout`・`RequestTimeoutException`・`TransactionInProgressException`・`TransactionConflict`（以上は例外の名前。呼びすぎは状態が 400 のものがあるため、状態へ落とす前に名前で見る） | `retryable` |
| `classifyFailure` | `TransactionCanceledException` で、取り消しの理由（`CancellationReasons` の `Code`）に `TransactionConflict`・`ThrottlingError`・`ProvisionedThroughputExceeded`・`RequestLimitExceeded` のどれかがある（取り消しは状態が 400 のため、状態へ落とす前に理由で見る） | `retryable`（下の `conflict` の取り消しの理由より先に見る。ただし下の `rejected` の取り消しの理由が並ぶときは `rejected`） |
| `classifyFailure` | 409・`ConditionalCheckFailedException`・理由に `ConditionalCheckFailed` を持つ `TransactionCanceledException` | `conflict`（下の `rejected` の取り消しの理由が並ぶときは `rejected`） |
| `classifyFailure` | 404・`ResourceNotFoundException` | `not_found` |
| `classifyFailure` | 3xx（`callHttp` が転送に従わずに返したレスポンス。304 を含む）・ほかの 4xx・501・`ValidationException`・`AccessDeniedException`・`SerializationException`・`ItemCollectionSizeLimitExceededException`・`UnrecognizedClientException`（以上は例外の名前） | `rejected` |
| `classifyFailure` | `TransactionCanceledException` で、取り消しの理由に `ValidationError`・`ItemCollectionSizeLimitExceeded` のどれかがある | `rejected`（一時の失敗の理由が別の件に並んでも `rejected`。拒否した件は送り直しても通らず、トランザクションは全件が通るか全件が通らないため、上の `retryable`・`conflict` の取り消しの理由より先に見る） |
| `classifyFailure` | 名前が上に無い AWS SDK の例外で `$metadata.httpStatusCode` が 400 でない | 状態の分類で、HTTP の状態と同じ表を当てる（429・500・502・503・504 は `retryable` で、再試行を使い切った名前の分からない 5xx も呼び手が 503 に写せる。409 は `conflict`、404 は `not_found`、3xx・ほかの 4xx・501 は `rejected`、ほかの 5xx（505 など）は `unknown`。400 は一時の失敗にも返るため状態で分けず `unknown`）。名前の集合を先に見るため、状態が 400 の呼びすぎは `retryable` のまま |
| `classifyFailure` | 上のどれでもない | `unknown`（再試行しない） |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `RetryPolicy` | 型 | `packages/contracts`（形） | 呼び出しの種類ごとの判別の和。`{ kind: "aws", retry_mode, max_attempts, request_timeout_ms }`（AWS SDK へ）・`{ kind: "http", limit, timeout_ms, total_timeout_ms, backoff_limit_ms, max_retry_after_ms }`（`ky` へ）・`{ kind: "jwks", response_timeout_ms }`（`aws-jwt-verify` の取得側へ）・`{ kind: "transaction", retries, min_ms, max_ms }`（`p-retry` へ）。待ちの計算はどれもライブラリの組み込みに任せる |
| 再試行の方針の表 | 設定値（データ） | `packages/contracts/data/`（再試行の方針） | `dynamodb`（aws・`standard`・3 回・リクエスト 2 秒）、`aws-control`（aws・ECS・Secrets Manager・STS・`standard`・3 回・リクエスト 5 秒）、`dynamodb-transaction`（transaction・一時の失敗によるトランザクションの取り消し（衝突と書き込みの呼びすぎ）を 2 回まで・50〜1000 ミリ秒）、`http-github`（http・3 回・リクエスト 10 秒・全体 30 秒・待ち 5 秒まで・`Retry-After` 5 秒まで）、`http-notify`（http・Web Push・Slack・3 回・リクエスト 5 秒・全体 15 秒・待ち 5 秒まで・`Retry-After` 5 秒まで）、`runner-to-api`（http・5 回・リクエスト 10 秒・全体 60 秒・待ち 30 秒まで・`Retry-After` 30 秒まで）、`http-idp-keys`（jwks・レスポンス 3 秒） |
| `FailureClass` | 型 | `packages/core`（`retry`） | `retryable`・`conflict`・`not_found`・`rejected`・`unknown` |
| `OutboundRequest`・`OutboundResult` | 型 | `packages/core`（`outbound`） | リクエストは `{ method, url, headers, body, idempotent }`、結果は `{ status, headers, body, class }` |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 公開鍵・秘密・AWS SDK のクライアントのキャッシュ | 1 つの実行環境のメモリ | 実行環境ごとに 1 つの約束（取りに行く途中の約束を共有）で、同じ値を 2 回取りに行かない | 実行環境をまたいで共有しない。取れなければ次のリクエストで再取得する |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `callHttp`・`writeAtomically` の再試行 | 繰り返すたびに方針の名前・何回目・分類（`ky` の `beforeRetry` と `p-retry` の `onFailedAttempt` から） | warn | 失敗の文言の中の値（例外の名前と分類だけ） |
| `callHttp` | 相手の種類（`github`・`idp`・`push`・`slack`・`api`）・方法・状態・時間・分類・繰り返した回数 | info（成功）・warn（再試行・拒否された・3xx を転送に従わずに返した）・error（`retryable` で終わった。最後の失敗が繰り返す対象の外のとき（冪等でないリクエストの 408・500・502・503・504・タイムアウトなど。429 を繰り返した後の 503 のように、繰り返した回数が正で回数が残っていても当たる）と、繰り返した回数が 0 のときは「使い切った」でなく「繰り返さずに返した」の文言にする） | URL の問い合わせの部分・ヘッダ・本文・token |

### 既存の部品の再利用

| 関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| 再試行（共通の `withRetry` を持たない） | AWS SDK の組み込みの再試行（`@smithy/core`）・`ky`（LIB91）・`p-retry`（LIB92）・`cockatiel`（LIB94）・`@humanwhocodes/retry` | 依存のライブラリの一覧と採用版の型の宣言 | 共通の再試行の部品を作らない。AWS SDK の呼び出しは SDK の再試行の設定（`awsClient`）、HTTP は `ky` の設定（`callHttp`）、どちらにも当たらない一時の失敗によるトランザクションの取り消し（衝突と書き込みの呼びすぎ）は `p-retry`（`writeAtomically`）で繰り返す。`cockatiel` は利用が狭く、SDK と `ky` が持つ再試行と二重になるため使わない。直す前の結論は「HTTP の呼び出しの繰り返しは作る（`withRetry`。全幅のゆらぎと待ちの差し込みを持つ）」で、2 つの値は設計が自分で置いた要件のため外した（Value 15） |
| `classifyFailure` | AWS SDK の例外の型と名前 | `@aws-sdk/client-dynamodb` の例外の型 | 使う（例外の型と名前の両方で見る。`ky` の `HTTPError`・`TimeoutError` も見る）。分類は作る |
| `callHttp` | Node 24 の組み込みの `fetch` と `AbortSignal.timeout`・HTTP のライブラリ | Node 24 の組み込みと依存のライブラリの一覧 | `ky`（LIB91）を使う。再試行・`Retry-After`・タイムアウト・全体の期限は `ky` の設定で持ち、方針のデータを設定へ写すラッパーと分類だけを作る。直す前の結論は「組み込みの `fetch` と `AbortSignal.timeout` をラッパー、HTTP のライブラリは足さない」で、再試行と待ちを自前で持つことになるため改めた（Value 15） |
| `awsClient` | AWS SDK のクライアントの構築子・`@smithy/node-http-handler` の `NodeHttpHandler` | `apps/api/package.json`・`packages/core/package.json` の依存 | 使う（実行環境ごとに 1 回作って使い回す）。方針の `retryMode`・回数・期限を渡すラッパーと、リクエスト 1 回の全体に期限を掛ける扱い手のラッパー（`DeadlineHttpHandler`）は作る |
| `isRetryableCancellation` | AWS SDK の組み込みの再試行 | AWS SDK の再試行の振る舞い | 使えない（SDK はトランザクションの取り消しを繰り返さない）。作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `classifyFailure` | 表の各行の入力が決まった分類になる | 501 は `rejected`、504 は `retryable`、301・304・307・308 は `rejected`、505 は `unknown`（HTTP の状態と AWS SDK の状態の両方）。名前の集合に無い AWS SDK の例外は `$metadata.httpStatusCode` の 500・502・503 で `retryable`、400 で `unknown`、505 で `unknown`。状態が 400 の `RequestLimitExceeded` は `retryable` | 形の分からない値と、`$metadata.httpStatusCode` が数でない例外は `unknown` |
| `callHttp` | 200 の本文と分類 `ok` を返す。方針のデータが `ky` の `retry`・`timeout`・`totalTimeout` の設定に写る。`throwHttpErrors` が偽でない | `Retry-After` が方針の上限を越えるレスポンスは上限まで待って繰り返す（`ky` 2.2.0 は `maxRetryAfter` で切り詰める）。冪等でない POST の 503 は繰り返さず、429 は繰り返す | タイムアウト（冪等なら繰り返す・冪等でなければ繰り返さない）、2xx のヘッダの後に本文が止まる・本文が途中で切れるレスポンス（冪等なら全体の期限まで繰り返し、後の試行で届いた本文を返す・冪等でなければ 1 回で状態 0 の `retryable`。止まった本文の流れは閉じる）、429・5xx の再試行（偽のタイマーと偽の `fetch` で `fetch` の呼ばれた回数と待ちを確認する）、使い切った 503 と 4xx が例外でなく `OutboundResult`（状態・本文・分類）で返る、3xx（301・304・307・308）が転送に従わず繰り返さず `location` を付けた `rejected` で返り、ログが warn の「転送に従わずに返した」、`http:` の URL で止まる、種類の違う方針の名前（`dynamodb` など `aws` の方針）は型で弾く |
| `awsClient` | 方針の `retryMode`・回数・タイムアウトを持つクライアント（クライアントの設定を読んで照合する） | 同じ class と方針の 2 回目は同じインスタンスで、1 回だけ作る（呼び出しの場で書いても同じ）。同じ方針でも class が違えば別のインスタンス。期限を過ぎて流れ続ける本文は期限で `TimeoutError` として切れる（流れの本文を返す呼び出しには使えないことを固める）。本文を読まずに返った後も、期限のタイマーがイベントループを保たない | 知らない方針の名前と、種類の違う方針の名前（`http-github` など `http` の方針）は型で弾く |
| `isRetryableCancellation` | 一時の失敗の理由だけを持つ取り消しは真 | 拒否した理由が一時の失敗の理由に並ぶ取り消しは偽 | 条件の外れだけの取り消しと、取り消し以外の例外は偽 |

## 条件付き書き込み

満たす決定: 決定 45・54・82・91。不変条件 I4・I7・I9・I13

保存先は `packages/core`（`conditional-write`・`db`）。#2 で実装済みである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 1 文 |
| --- | --- | --- | --- | --- |
| `putIfAbsent` | `packages/core`（`conditional-write`） | 既存 | `(spec: { table: TableName; item: Row; onConflict: ConflictRule }) => TransactItem` | 行が無いときだけ足す書き込みを組む |
| `replaceIfVersion` | `packages/core`（`conditional-write`） | 既存 | `(spec: { table: TableName; item: Row; version: number; incarnation: string; expect: { version: Stored; incarnation: Stored }; extra?: Condition; onConflict: ConflictRule }) => TransactItem` | 読んだときに保存してあったバージョンと行の世代（`incarnation`）と同じときだけ、行を読んだ行から作った行全体で置き換え、バージョンを 1 つ上げる書き込みを組む（[行の書き手の決まり](../specifications/contracts-and-core.md#行の書き手の決まり) の決定 1・8） |
| `deleteIfVersion` | `packages/core`（`conditional-write`） | 既存 | `(spec: { table: TableName; key: RowKey; expect: { version: Stored; incarnation: Stored }; extra?: Condition; onConflict: ConflictRule }) => TransactItem` | 読んだときに保存してあったバージョンと行の世代と同じときだけ行を消す書き込みを組む |
| `writeAtomically` | `packages/core`（`conditional-write`） | 既存 | `(db: Db, items: readonly TransactItem[], log?: Logger) => Promise<WriteOutcome>` | 組んだ書き込みを 1 つのトランザクションで確定し、外れた条件を件ごとの扱いへ訳す |

- `putIfAbsent`
  - 事前条件: `item` は `pk`・`sk`・`schema_version` を持つ
  - 事後条件: 戻り値は `attribute_not_exists(pk)` を条件にした 1 件で、外れたときの扱い（`state_mismatch`・`return_existing` など）を持つ。記録の表を除くどの表でも、`version` の有無によらず新しい `incarnation`（UUID v4）を足した行を置き、戻り値の `item` に載せる（[行の書き手の決まり](../specifications/contracts-and-core.md#行の書き手の決まり) の決定 8）
- `replaceIfVersion`
  - 事前条件: `version` と `incarnation` は読み手の見る形の値（`version` は 1 以上の整数）、`expect` は行のバージョンの読み手（`readRow`）の `stored` の値（保存してあった値そのもの。列が無ければ `absent`）。`item` は行のバージョンの書き手（`rowReplaceOf`）の戻り値で、`version` と `incarnation` を持たない
  - 事後条件: 戻り値は `attribute_exists(pk)` と `expect` の列ごとの一致（`absent` なら `attribute_not_exists`）を条件にし（と `extra`）、`version + 1` と `incarnation` を足した `item` を置く `Put` の 1 件。`attribute_exists(pk)` は `expect` によらず必ず入れ、読んだ後に消えた行を古い中身で作り直さない。`repair` が `incarnation` を補った行は移しの前でも書け、同じ鍵で作り直した行は外れる。行の列の一部だけを書き換える書き込みは作らない
- `deleteIfVersion`
  - 事前条件: `expect` は `readRow` の `stored` の値
  - 事後条件: 戻り値は `replaceIfVersion` と同じ `attribute_exists(pk)` と `expect` の条件（と `extra`）の `Delete` の 1 件
- `writeAtomically`
  - 事前条件: `items` は 1〜100 件で、同じ行を 2 回指さない
  - 事後条件: `ok` のとき全件が書かれている。`conflict` のときどれも書かれておらず、外れた件の番号と扱いを返す
  - 副作用: DynamoDB の `TransactWriteItems`（表をまたいでよい）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `writeAtomically` | 条件の外れ | バージョンの違い・状態の違い・既にある行 | `TransactionCanceledException` の件ごとの理由が `ConditionalCheckFailed` で、別の件に拒否した理由（`ValidationError`・`ItemCollectionSizeLimitExceeded`）が無い（並ぶときは条件の外れとせず、下の「表が拒否した」の行で元の例外のまま投げる） | 呼び出し元へ返す（件の番号と `onConflict` の扱い） | 呼び手がアイテムの 409 `version_mismatch`・`state_mismatch` か、`return_existing` なら前の 1 件の結果にする | 何も書かれていない。読み直して送り直せる |
| `writeAtomically` | 一時の失敗によるトランザクションの取り消し | 同じ行を同時に書く別のリクエスト・書き込みの呼びすぎ | 件ごとの理由が `TransactionConflict`・`ThrottlingError`・`ProvisionedThroughputExceeded`・`RequestLimitExceeded` のどれかで、`ValidationError`・`ItemCollectionSizeLimitExceeded` が無い（`isRetryableCancellation`。AWS SDK はトランザクションの取り消しを繰り返さない） | `p-retry` で再試行（方針 `dynamodb-transaction`） | 使い切ればリクエスト全体の 503 `unavailable` | 何も書かれていない。再実行できる |
| `writeAtomically` | 表に届かない | 呼びすぎ・障害・タイムアウト・分からない失敗 | SDK の例外で、`classifyFailure` が `rejected` でない（SDK の再試行を使い切った例外・前の行の再試行を使い切った取り消しと、`unknown` を含む） | 再試行の後に呼び出し元へ返す（`WriteUnavailableError`） | リクエスト全体の 503（記録の行を含むなら `audit_unavailable`、含まなければ `unavailable`） | 何も書かれていない。`retryable` は冪等キーで再実行できる。`unknown`（名前で分けられない 400 など）は届かないのか拒否したのか分からず、再実行しても通らないことがある。拒否したと分かる名前と取り消しの理由は `rejected` に分けて次の行へ回し、`unknown` をラップするのは記録の行を含む書き込みの `audit_unavailable` の判別を残すための代償とする |
| `writeAtomically` | 表が拒否した | リクエストの形のエラー・権限の無さ・資格のエラー・行の形のエラー・項目の集まりの大きさの上限（`ValidationException`・`AccessDeniedException`・`SerializationException`・`ItemCollectionSizeLimitExceededException`・`UnrecognizedClientException`・トランザクションの取り消しの理由の `ValidationError`・`ItemCollectionSizeLimitExceeded`） | SDK の例外で、`classifyFailure` が `rejected` | 繰り返さず、`WriteUnavailableError` に包まずに元の例外のまま投げる（「届かない」と言わない） | 想定しない失敗として、ハンドラーの外側でリクエスト全体の 503 `unavailable` とログの error（[決定 46](api.md#決定-46-呼び出し元が送り直すかを決められるよう500-を返さず想定しない失敗を-503-にそろえる)） | 何も書かれていない。直すまで同じ結果で、設計のエラーとしてテストが先に落とす |
| `writeAtomically` | 件の数が上限を越える | ハンドラーが組んだ書き込みが多すぎる | 送る前の数え | 止める（例外） | リクエスト全体の 503 `unavailable` とログの error | 設計の誤りで、テストが先に落とす |
| `writeAtomically`・`Db.transactWrite`・`Db.update` | 記録の表の書き換え・削除・上書きを組んだ | 書き手のエラー | 送る前の照合（記録の表の件が `attribute_not_exists(pk)` の Put でない）。`writeAtomically` を通らない `Db.transactWrite` の呼び出しも、送る境の `createDb` が同じ照合で止める。`Db.update` は記録の表（`table === "audit"`）を指せば、条件によらず送る前に止める（既にある鍵への Put は更新と削除の権限を外しても Put の権限で上書きできるため、権限だけに頼らない） | 止める（`AuditAppendOnlyError`。どの件も送らない） | リクエスト全体の 503 `unavailable` とログの error | 設計のエラーで、テストが先に落とす（I9） |

ハンドラーと `dispatch` の書き込みの分担は [操作の振り分け](#操作の振り分け) にある。

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `TransactItem` | 型 | `packages/core`（`conditional-write`） | SDK の 1 件と、外れたときの扱い `onConflict`（`version_mismatch`・`state_mismatch`・`return_existing`・`fail`） |
| `TRANSACT_MAX_ITEMS` | 定数（外部の仕様の値） | `packages/core`（`conditional-write`） | 100（DynamoDB の 1 つのトランザクションの件の上限。出所を添える） |
| `WriteOutcome` | 型 | `packages/core`（`conditional-write`） | `{ ok: true }` か `{ ok: false; failed: { index, onConflict }[] }` |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じエンティティを書く 2 つのリクエスト（画面と委任など） | エンティティの行と `version` | `replaceIfVersion` のバージョンの条件 | 後の側は 409 `version_mismatch`。読み直して送り直す |
| 同じ行に触る 2 つのトランザクション | 複数の表の行 | DynamoDB のトランザクションの衝突の検出 | `TransactionConflict`（と、取り消しの理由の書き込みの呼びすぎ）は `writeAtomically` が `p-retry`（LIB92。方針 `dynamodb-transaction`）で繰り返す（AWS SDK はトランザクションの取り消しを繰り返さないため）。どちらも書かれないか片方だけが書かれる |
| 同じレーン・同じ連番の事象の再送（ランナーの再試行） | `db-events` の 1 行 | `putIfAbsent` と `onConflict: return_existing` | 2 回目は前の 1 件を返して足さない（I13） |
| 承認の確定の 2 つのリクエスト（2 つの端末） | 承認の依頼の行 | `replaceIfVersion` に `extra`（状態が待っている・要約値が同じ）を足す | 1 つだけが確定し、他は 409（I4）。答えの ID が冪等キーのため、同じ端末の送り直しは同じ結果（I5） |
| 1 つのレーンへの 2 つ目のコンテナの割り当て | レーンの行の割り当て | `replaceIfVersion` の `extra`（割り当てが空か同じ世代） | 2 つ目を拒む（I7） |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `writeAtomically` | 表の名前・件の数・結果（`ok`・`conflict`・`unavailable`・`rejected`）・外れた件の扱い・失敗の分類と例外の名前 | info・warn（トランザクションの取り消しの再試行）・error（届かない・表が拒否した） | 行の値 |

### 既存の部品の再利用

| 関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `putIfAbsent` | `@aws-sdk/lib-dynamodb` の条件式 `attribute_not_exists(pk)` | `apps/api/package.json` の依存 | 使う（条件式で `TransactItem` を組む） |
| `replaceIfVersion` | エンティティのバージョンの条件の部品 | 依存のライブラリの一覧 | 使えない（無い。AWS SDK for Java の `DynamoDBMapper` のバージョンの属性は同じ形だが Java の部品）。作る |
| `writeAtomically` | `@aws-sdk/lib-dynamodb` の `TransactWriteCommand` | `apps/api/package.json` の依存（`@aws-sdk/lib-dynamodb` 3.1170.0） | 使う（ライブラリのコマンドで送る）。外れた件の訳しは作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `putIfAbsent` | 条件 `attribute_not_exists(pk)` と扱いを持つ 1 件 | `schema_version` の無い行を型で弾く | 無し |
| `replaceIfVersion` | バージョンの条件と `version + 1` を持つ `Put` の 1 件 | `version` が 1・`extra` あり | `item` が `version` を持つと投げる。`version` と `incarnation` の両方を補った行を読んだ後に消えると外れ、行を作らない |
| `deleteIfVersion` | バージョンの条件を持つ `Delete` の 1 件 | `extra` あり | `version` が 0 で投げる。読んだ後に消えていた行で外れる |
| `writeAtomically` | 全件が書かれ `ok` | 1 件と 100 件 | 条件の外れの件の番号と扱いを返す、衝突と書き込みの呼びすぎの取り消しは再試行、届かない・分からない失敗は再試行の後に `WriteUnavailableError` で投げる、表が拒否した（`rejected`。`SerializationException` と取り消しの理由の `ValidationError` を含み、一時の失敗の理由が並ぶ取り消しも繰り返さず、条件の外れの理由が並ぶ取り消しも条件の外れとして返さない）失敗は記録の行を含んでも元の例外のまま投げる、101 件で止まる |

## 冪等キー

満たす決定: 決定 42・91。不変条件 I5

保存先は `packages/core`（`idempotency`）。#2 で実装済みである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 1 文 |
| --- | --- | --- | --- | --- |
| `claimIdempotency` | `packages/core`（`idempotency`） | 既存 | `(db: Db, claim: IdempotencyClaimInput, clock: Clock, log?: Logger) => Promise<IdempotencyClaim>` | 主体・操作・鍵の組の 1 回目を押さえ、2 回目以降に前の結果か状態を返す |
| `readIdempotency` | `packages/core`（`idempotency`） | 既存 | `(db: Db, claim: IdempotencyClaimInput, clock: Clock, log?: Logger) => Promise<IdempotencyLookup>` | 結果の照会のために、行を書かずに保存済みの結果か状態を返す（[API の文書の冪等キー](api.md#冪等キー)） |
| `settleIdempotency` | `packages/core`（`idempotency`） | 既存 | `(leased: IdempotencyRow, result: ItemResult, op: Pick<OperationDef, "onceOnly">, clock: Clock) => TransactItem` | リースの行を「済み」とアイテムの結果へ書き換える書き込みを組む |

- `claimIdempotency`
  - 事前条件: `claim.fingerprint` はアイテムの正規化した JSON の SHA-256。`claim.retakeOnChange` は呼び手が決めた真偽の値で、`dispatch` は操作の定義の `syncOutbound` の否定を渡す
  - 事後条件: 戻り値は `fresh`（押さえた。書いたリースの行を持つ）・`replay`（前のアイテムの結果）・`in_progress`（他が処理中）・`reused`（中身が違う）のどれか。`fresh` のとき冪等の表にリースの行がある。行の照合は、行の状態とリースの期限を中身の比べより先に行う。済みの行は中身が同じなら `replay`、違えば `reused`。確定していないリースは、リースの期限の前なら中身が同じなら `in_progress`、違えば `reused`。リースの期限の後は、中身が同じなら取り直し、違えば `claim.retakeOnChange`（呼び手 `dispatch` が `!op.syncOutbound` で渡す）が真のときだけ取り直し、偽なら `reused`。取り直せるのは、確定していないリースで、リースの期限（`lease_until`）の後で、外へ働きかけない操作（`syncOutbound` が偽）のときだけである。取り直せないのは、済みの行・リースの期限の前のリース・外へ働きかける操作のリースで、どれも中身が違えば 422 `idempotency_key_reused`（外へ働きかける操作のリースは、中身が同じ送り直しだけが期限の後に取り直す。#94 が扱いを決めるまでこのまま）。24 時間を過ぎて表の期限の消しを待つ行は、状態と中身によらず、無い行と同じに取り直す。取り直しは読んだ `version` を条件にしたリースの行全体の置き換え（[行の書き手の決まり](../specifications/contracts-and-core.md#行の書き手の決まり) の決定 7）
  - 副作用: DynamoDB の `db-idempotency` への条件付き書き込みと強整合読み込み
- `readIdempotency`
  - 事前条件: `claim.fingerprint` は、結果の照会の項目（操作の定義の `resultOnlyField`）を除いたアイテムのフィンガープリント
  - 事後条件: 戻り値は `replay`・`in_progress`・`reused`・`unknown`（保存済みの結果が無い）のどれか。どの戻り値でも例外でも、冪等キーの行は変わらない
  - 副作用: `db-idempotency` の強整合の読みが 1 回
- `settleIdempotency`
  - 事前条件: `leased` は `claimIdempotency` が `fresh` で返したリースの行
  - 事後条件: 戻り値は済みの行全体を、リースの行の `version` と `incarnation` を条件に置き換える `replaceIfVersion` の 1 件（取り直されれば `version` が、手放しや表の期限の後に同じ鍵でリースを取得し直されれば `incarnation` が変わるため、持ち主の条件を含む）。1 回だけ返す値は、操作の定義の `onceOnly` が指す場所（`item.token` など）だけを結果から `null` に替えて保存し、ほかの値は名前によらず値のまま保存する

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `claimIdempotency` | 同じ組が処理中 | 並んだ 2 つのリクエストか、前のリクエストの途中 | 仮押さえレコードの条件不一致で、かつ仮押さえの期限前 | 呼び出し元へ返す | アイテムの 409 `in_progress` | 後始末なし。呼び出し元は待って同じアイテムを送り直せる |
| `claimIdempotency` | 中身が違う | 同じキーを別のアイテムに使い回した | リースのレコードの `fingerprint` と比べた所 | 呼び出し元へ返す | アイテムの 422 `idempotency_key_reused` | 再実行しても同じ。呼び出し元が新しいキーを作る |
| `claimIdempotency` | 表に届かない | DynamoDB の失敗・タイムアウト | `writeAtomically` と読みの例外 | AWS SDK の再試行（方針 `dynamodb`）の後に呼び出し元へ返す | リクエスト全体の 503 `unavailable` | リースの行は書けていないか、書けても期限で取り直せる。再実行できる |
| `readIdempotency` | 表に届かない・行を読めない | DynamoDB の失敗・行の版の読み手の拒み | `db.get` と行の読みの例外（`unknown` にしない。結果が残っているのに送り手が送り直しをやめるため） | 呼び出し元へ返す | リクエスト全体の 503 `unavailable` | 何も書いていない。送り直せる |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `claimIdempotency` | 行が無い | リースのレコード（持ち主のリクエストの ID・`fingerprint`・リースの期限）を条件付きで書き、`fresh` |
| `claimIdempotency` | 済みのレコードで `fingerprint` が同じ | `replay`（保存したアイテムの結果） |
| `claimIdempotency` | 行があり `fingerprint` が違う | `reused` |
| `claimIdempotency` | リースのレコードで期限の前 | `in_progress` |
| `claimIdempotency` | リースの行で期限を過ぎた（`fingerprint` が同じ） | 読んだ `version` を条件に新しいリースの行全体を置き換える書き込みに勝てば `fresh`、負ければ `in_progress` |
| `readIdempotency` | 行が無いか、保持期限（24 時間）を過ぎた（フィンガープリントの違いを問わない） | `unknown` |
| `readIdempotency` | 行があり `fingerprint` が違う | `reused` |
| `readIdempotency` | 済みのレコードで `fingerprint` が同じ | `replay`（保存したアイテムの結果。成功でも失敗でも） |
| `readIdempotency` | リースのレコードで期限の前 | `in_progress` |
| `readIdempotency` | リースのレコードで期限を過ぎた | `unknown`（取り直さない） |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `IdempotencyClaimInput` | 型 | `packages/core`（`idempotency`） | `{ principalKey, operation, key, fingerprint, requestId }` |
| `IdempotencyClaim` | 型 | `packages/core`（`idempotency`） | `fresh`・`replay`・`in_progress`・`reused` の 4 つの形 |
| `IdempotencyLookup` | 型 | `packages/core`（`idempotency`） | `replay`・`in_progress`・`reused`・`unknown` の 4 つの形 |
| `IDEMPOTENCY_TTL_SECONDS` | 定数 | `packages/contracts`（操作の規約の値） | 86400（24 時間） |
| `API_FUNCTION_TIMING` | 定数（`as const`） | `packages/contracts`（`api-timing`） | `functionTimeoutSeconds: 10`（API の関数のタイムアウト。スタックも同じ値で指定する）・`signedRequestMaxAgeSeconds: 300`（署名の有効期間）・`processingMarginSeconds: 60`（処理の余裕）・`clockSkewMarginSeconds: 60`（時計のずれの余裕） |
| `IDEMPOTENCY_LEASE_MS` | 定数 | `packages/core`（`idempotency`） | `API_FUNCTION_TIMING.functionTimeoutSeconds` の 2 倍をミリ秒にした値（20,000）。タイムアウト値はスキーマの正本の `API_FUNCTION_TIMING` から読み、ここで数を重ねて持たない |
| `LOGIN_DELETE_LEASE_MS` | 定数 | `packages/core`（`idempotency`） | `API_FUNCTION_TIMING` の 4 つの長さの和をミリ秒にした値（430,000。7 分 10 秒）。ログインの連携の [解除の予約の行](data.md#解除の予約の行) の実行のリースの長さ |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じ主体・操作・冪等キーの 2 つのリクエスト（Lambda の別の実行環境） | `db-idempotency` の 1 行 | `claimIdempotency` の条件付き書き込みで 1 つだけがリースを取得する | 負けた側は 409 `in_progress`。リースを取得した側が落ちても、リースの期限の後に再取得できる。状態と済みのレコードは同じトランザクションのため、半端に書いた状態は残らない |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `claimIdempotency` | 結果の種類（`fresh`・`replay`・`in_progress`・`reused`）と操作の名前 | info | 冪等キーの値と `fingerprint` |
| `readIdempotency` | 結果の種類（`replay`・`in_progress`・`reused`・`unknown`）と操作の名前。行を読めないときは理由 | info（読めないときは warn） | 冪等キーの値・`fingerprint`・保存した結果 |

### 既存の部品の再利用

| 関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `claimIdempotency` | `@aws-sdk/lib-dynamodb` の条件付き書き込みと強整合読み込み | `apps/api/package.json` の依存 | 使う（`attribute_not_exists` の条件と強整合読み込みで組む）。冪等キーのテーブルと期限は作る |
| `settleIdempotency` | 同上 | 同上 | 使う（`replaceIfVersion` で、リースの行の `version` を条件にした置き換えの 1 件を組む） |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `claimIdempotency` | 1 回目は `fresh` でリースのレコードがある | リースの期限ちょうどの前後で `in_progress` と `fresh` が分かれる | 処理中は `in_progress`、中身の違いは `reused`、テーブルの失敗は再試行の後に 503 |
| `readIdempotency` | 済みの行の成功と失敗がそのまま `replay` | リースの期限と保持期限の、ちょうど前後。どの場合も書き込みが 0 回 | 行が無ければ `unknown`、中身の違いは `reused`、読めない行とテーブルの失敗は投げる |
| `settleIdempotency` | 済みの行とアイテムの結果を書く 1 件を返す | `onceOnly` の場所だけが `null` に替わり、名前に token を含む別の値（`token_expires_at` など）は値のまま | 取り直された後（`version` が変わった後）は条件で外れる |

## 認証

満たす決定: 決定 48・91・99。不変条件 I3・I16。全体の要求の受け入れ条件 S8-1

GitHub のサインインでは、利用者プールの IdP が [GitHub のサインインの仲介](#github-のサインインの仲介) になる。`authenticate` は利用者プールの token を検証するだけで、仲介を呼ばない。

保存先は `packages/core`（`auth`）。`authenticate` と `idempotencyPrincipalKey` は #2 で実装済みである。ただし、下の表の照合と関数は未実装で、残る作業である。

| 残る作業（未実装） | 実装する課題 |
| --- | --- |
| ログインをつなぐ照合の `verifyLoginToLink` と、`sessions.create`・`logins.*` のハンドラー | [利用者とチームの課題（#4）](https://github.com/devbasex/nd-factory/issues/4) |
| 手元のマシン（`machine`）の DPoP の proof の照合と応答の署名（[手元のマシンの守り](machine.md) の決定 163・165。不変条件 I25）。この節の仕様は登録の token の照合までで、残りは #7 の詳細設計で足す | [手元のマシンの課題（#7）](https://github.com/devbasex/nd-factory/issues/7) |
| オーガナイザーのレーンの token の照合。`/mcp` では、照合を通した token からオーガナイザー専用の委任を主体にする（[API の設計の「認証と主体」](api.md#認証と主体)・[「MCP」](api.md#mcp)）。この節の仕様には含めず、#10 の詳細設計で足す | [AI のオーガナイザーの課題（#10）](https://github.com/devbasex/nd-factory/issues/10) |
| 祖先の委任の取り消しの照合。委任の行の `ancestor_delegation_ids` の行を読み、取り消されていれば `unauthorized` にする（[データの文書の委任の行の祖先](data.md#委任の行の祖先)）。今の `authenticate` は委任の行 1 件だけを照合する。委任から委任を作れるようにする前に足す | [委任と MCP の課題（#11）](https://github.com/devbasex/nd-factory/issues/11) から分ける課題（下の「認可」の節の、委任の確定を受ける認可の表） |

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 1 文 |
| --- | --- | --- | --- | --- |
| `authenticate` | `packages/core`（`auth`） | 既存 | `(req: InboundRequest, deps: AuthDeps) => Promise<AuthResult>` | エンドポイントの種類と token の種類から、リクエストの主体を 1 つに決める |
| `verifyLoginToLink` | `packages/core`（`auth`） | 新設 | `(loginToken: string, expected: { idp: "google" \| "github"; startedAt: number }, deps: AuthDeps) => Promise<{ ok: true; login: CognitoLogin; accountLabel: string; emailVerified: boolean } \| { ok: false; reason: "link_invalid" \| "already_linked" \| "account_unidentifiable" \| "unavailable" }>` | `logins.create` で、つなぐログインの access token を照合し、つなぐ主体を得る |
| `idempotencyPrincipalKey` | `packages/core`（`auth`） | 既存 | `(principal: Principal, operation: string) => string` | 冪等キーの主体の部分（`IdempotencyClaimInput.principalKey`）を主体から決める |

- `authenticate`
  - 事前条件: `req.endpoint` はエンドポイント（`user`・`mcp`・`runner`・`machine`・`github`。受けた HTTP のルートのプレフィックスで決まる）。`req.operation` は `dispatch` が受けた経路を操作の表で引いて検証した操作の名前（表に無い経路は呼ぶ前に 404。本文とヘッダから採らない）。`deps` は鍵と読み手を持つ
  - 事後条件: 戻り値は `{ ok: true; principal; sessionRevokedAt }`（主体は人・まだ結んでいない人（`newcomer`。`req.operation` が `sessions.create` のときだけ）・委任・ランナー・手元のマシン・GitHub。`sessionRevokedAt` は `req.operation` が `sessions.delete` で取り消しの行があったときだけその `revoked_at`、ほかは `null`）か、`unauthorized`・`session_ended`（検証を通した token のセッションが既に断たれている。[API の文書の 401 の本文](api.md#エラーの形)）・`unavailable`。エンドポイントに合わない token は `unauthorized`。型は [横断の部品の型の `InboundRequest`・`AuthResult`](../specifications/contracts-and-core.md#横断の部品の型)
  - 副作用: IdP の公開鍵の取得（`aws-jwt-verify` の組み込みのキャッシュ `SimpleJwksCache` が HTTPS で取り、実行環境の中で保存する）・DynamoDB の強整合読み込み・委任の最後に使った時刻の条件付き更新
- `verifyLoginToLink`
  - 事前条件: リクエストの Authorization は今の利用者として `authenticate` が別に決める（人だけ）。`loginToken` はリクエストの本文から受けない。連携は次の手順で今の利用者とセッションに結ぶ。
    - (1) 画面が選んだ IdP で `login_links.create` を呼ぶ。ハンドラーは `code_verifier`（32 バイトの乱数の base64url）と流れの ID（UUID）を作り、[ログインをつなぐ流れの行](data.md#ログインをつなぐ流れの行)（今の利用者・リクエストの主体の Cognito の `sub`・セッションの識別子 `sessionId`（検証した token の `origin_jti`）・開始元の対応の行の `bound_auth_time`・IdP・`code_verifier`・作った時刻 `created_at`・作ってから `LOGIN_LINK_TTL_MS` の期限）を `open` で書き、Cognito の認可のエンドポイントの URL を返す。URL は `response_type=code`・`client_id`（画面のアプリのクライアント。シークレットを持たない公開クライアント）・`redirect_uri`（連携専用の戻り先 `<画面のオリジン>/me/logins/return`。通常のサインインの戻り先 `/` と分ける）・`scope=openid`・`state`（流れの ID）・`code_challenge`（`code_verifier` の S256）・`code_challenge_method=S256`・`identity_provider`（選んだ IdP の Cognito での名前。設定で `google`・`github` から当てる。Cognito のアカウント選択画面を通さない）・`prompt` を持つ。`prompt` は IdP ごとに設定で決める値で、Google は `prompt=select_account`（Cognito は `prompt` を IdP へ渡し、Google が文書にする値は `none`・`consent`・`select_account` で `login` を含まないため、アカウント選択画面を出させる値にする。[Google の OIDC の認可のリクエストの値](https://developers.google.com/identity/openid-connect/openid-connect#authenticationuriparameters)）、GitHub は `prompt=login`（利用者プールが既存のブラウザーセッションを使わずに利用者を IdP へ送り、IdP である GitHub のサインインの仲介が GitHub の `prompt=select_account` に変えてアカウント選択画面を出させる。[決定 147](../nd-factory/detail/signin.md#決めたことと理由)）にする。どちらの値でも、Cognito か IdP が流れを始める前のサインインを返したときは、下の `expected.startedAt` の照合が `link_invalid` で断つ。
    - (2) 画面は返った流れの ID と、この流れの `logins.create` の交換と確定の 2 つのアイテムの `idempotency_key`（ここで作る 2 つの UUID）を、開始元の利用者の ID・開始元のセッションのフィンガープリント（`sub` と `origin_jti` をつないだ SHA-256。[画面の文書のサインアウトの途中のフラグ](../nd-factory/detail/signin.md#サインアウト) と同じ作り方）・キャッシュの期限（始めてから `IDEMPOTENCY_TTL_SECONDS`。冪等キーと `used` の流れの行の残る長さ）とともに `sessionStorage` に保存し、今の利用者のセッションを持ったまま、同じブラウザーでその URL へ移る。
    - (3) 画面は起動のとき、通常のサインインの戻り（`/` の `code` と `state`。`signinRedirectCallback`）より先に連携の戻り先 `/me/logins/return` を見て、そこで受けた `code` と `state` は `signinRedirectCallback` へ渡さない（連携の `state` はサーバーが作り、通常のサインインの状態のキャッシュに無いため）。キャッシュを使う前に（戻りを受けたとき・読み直しの後に送り直すとき）、キャッシュの利用者の ID とセッションのフィンガープリントが端末の今のログインのキャッシュと同じで、キャッシュの期限の前であることを照合し、外れたキャッシュは送らずに消す（サインアウトした後・別の利用者がサインインした後・期限を過ぎたキャッシュから送らない）。戻りの検索の値が `error` を持つか `code` を欠くとき（利用者が IdP で同意を拒否した・IdP か Cognito が認可のエラーを返した。[Cognito の認可のエンドポイントのエラーレスポンス](https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html)）は、`state` の合否によらず交換のアイテムを送らず、履歴を `/me` へ置き換えて検索の値を消し、このタブの連携のキャッシュを消して、元のセッションのまま R14 を出す（`error=access_denied` なら「つなぐのをやめました」、ほかは「つなげませんでした。もう一度つなぐ操作を始めてください」。`error_description` は画面に出さずログにも残さない）。流れの行は `open` のまま期限で使えなくなる。これはキャッシュを消す終端の 1 つである。`error` が無く `code` があり、`state` が保存した流れの ID と同じときだけ、`code` をキャッシュに足し、履歴を `/me` へ置き換えて検索の値を消してから、交換のアイテム（`state`・`code`・保存した交換の `idempotency_key`）を `logins.create` で今の利用者の token で送る（違えば送らず、キャッシュを消して流れを始め直す案内を出す）。交換の成功は結び付けでなく確認待ちで、つなぐ IdP と、そのアカウントを利用者が見分ける表示の名前（利用者プールの属性 `email`。IdP の属性の対応づけで受ける。空にしない）を返す。表示の名前を得られないアカウントは、同じ IdP の複数のアカウントを使う利用者がどれに手段を付けるか確認できないため、交換のアイテムで `verified` へ進めずにアイテムの 409 `account_unidentifiable` にする（確定へ進めない。画面は「このアカウントはメールアドレスを返さないため、つなげません。IdP の側でメールアドレスを共有するか、別のアカウントを選んでください」と出し、キャッシュを消す）。画面はそれを「<IdP> のアカウント <表示の名前> をこの利用者につなぎます」と出し、利用者が「つなぐ」を押したときだけ確定のアイテム（`state`・`confirm: true`・保存した確定の `idempotency_key`）を送る。表示の名前が空のレスポンスを受けたら、画面は確定の操作を出さない。キャッシュは段（`exchanging`: `code` を足して交換を送る・`confirming`: 「つなぐ」を押して確定を送る）を持ち、画面は「つなぐ」を押したら、確定のアイテムを送る前にキャッシュの段を `confirming` へ進めて保存し、保存してから送る。読み直しの後はキャッシュの段で分ける。`exchanging` なら交換のアイテムを同じ `idempotency_key` で送り直し、返った確認待ちの結果で確認を出し直す（利用者がまた「つなぐ」を押すまで確定を送らない）。`confirming` なら確認を出さずに確定のアイテムを同じ `idempotency_key` で送り直す。確定を送るのは `confirming` のキャッシュからだけである。「やめる」はキャッシュを消すだけで、流れの行は期限で使えなくなる（意図しないアカウントが返っても、利用者が確認するまで結ばない）。キャッシュは結果が決まるまで消さない。消すのは、この流れの終わりを表す次の結果を受けたときだけである: 上の認可のエラーかコードの欠けた戻りと、確定のアイテムの成功と、どちらかのアイテムの 409 のうち終端の理由 `link_invalid`・`already_linked`・`account_unidentifiable`・`state_mismatch`（どれもこの流れでは結んでおらず、続けられない）。アイテムの 409 `in_progress` は終端でなく（先のリクエストがまだ処理中で、確定したかはそのリクエストの結果で決まる）、キャッシュ（`code`・冪等キー・段）を保持する。どちらのアイテムも、レスポンスを受けられなかったか、503 かアイテムの 409 `in_progress` を受けたら、保存したまま同じアイテムと同じ `idempotency_key` で送り直す（ページを読み直してもキャッシュから送り直す。確定していれば冪等キーが初回の結果を返す）。送り直しの成否は、この流れの確定した結果をハンドラーが流れの行から返す（(4)・(5)。交換は流れの行を `verified` へ、確定は `used` へ書き換え、どちらも行を消さずに、確定したアイテムの `idempotency_key` と結果を残す。交換の結果（IdP と表示の名前）は `verified` と `used` のどちらの行にも残す）。冪等キーの期限の後でも、行が残る間（`verified` は交換から、`used` は確定から `IDEMPOTENCY_TTL_SECONDS`。画面のキャッシュの期限より後まで残る）、同じ流れの ID と同じ `idempotency_key` の送り直しは初回と同じ結果を受ける。交換の送り直しで流れを続けられるのは、交換の結果を流れの行へ保存した後（`verified`・`used` の行から返す）と、交換が Cognito に届かなかったときだけである。Cognito が認可コードを受けて消費した後に、交換の結果を流れの行へ保存する前に失敗するかレスポンスを失ったとき（トークンのエンドポイントのレスポンスを失った・`verifyLoginToLink` が `unavailable`・`verified` への書き換えが確定しなかった）は、流れの行は `open` のまま交換の結果を持たず、認可コードは 1 回だけ使えるため、同じアイテムの送り直しは Cognito に拒否されてアイテムの 409 `link_invalid` になる。この 409 は保存した交換の結果の再送と違い、その流れを続けられないことを表すため、画面はキャッシュを消して「もう一度つなぐ操作を始めてください」と出し、利用者が `login_links.create` から始め直す（新しい流れの ID と認可コードで交換し直す）。画面はこのレスポンスだけで成否を決め、ログインの一覧の増減からは判定しない（別のタブや端末が同じ時に同じ IdP の別のアカウントをつないでも、この流れの成否と取り違えない）。送り直しが返す `link_invalid`・`already_linked`・`account_unidentifiable` は、この流れでは結んでいないことを表すため、理由のとおりの案内を出してキャッシュを消す。キャッシュの `code` は、`code_verifier` をサーバーだけが持つため画面に残っても交換に使えず、流れの行の期限で使えなくなる。
    - (4) 交換のアイテム: ハンドラーは今の利用者の流れの行を `state` で強整合で読み、`user_id` が今の利用者・`session_sub` と `session_id` がリクエストの主体の `cognitoSub` と `sessionId`・`session_bound_auth_time` がリクエストの主体の `boundAuthTime` であることを照合する（外れはアイテムの 409 `link_invalid`）。行が `verified` か `used` なら、行の `exchange_idempotency_key` がアイテムの `idempotency_key` と同じときだけ、行の `exchange_fingerprint` をアイテムのフィンガープリント（`claimIdempotency` の `claim.fingerprint` と同じ、アイテムの正規化した JSON の SHA-256）と比べ、同じなら行に残した確認待ちの結果を返し（書き込みは無い。交換もしない）、違えばアイテムの 422 `idempotency_key_reused` にする（冪等の行が先に期限で消えた後に、同じ鍵で別の `code` を送ったリクエストへ、元のアカウントの確認待ちの結果を返さない。[API の文書の冪等キー](api.md#冪等キー) の「中身が違う」と同じ答え）。鍵が違えばアイテムの 409 `link_invalid` にする。`open` なら期限の前であることを照合（外れはアイテムの 409 `link_invalid`）、Cognito のトークンのエンドポイントへ本文（`application/x-www-form-urlencoded`）で `grant_type=authorization_code`・`client_id`（認可のリクエストと同じ値）・`code`・`redirect_uri`（認可のリクエストと同じ値）・その行の `code_verifier` を送って交換する（公開クライアントのため `Authorization` のヘッダは付けない。交換の失敗はアイテムの 409 `link_invalid`、届かなければ 503）。得た access token と、その行の `idp` と `created_at` をこの関数へ渡す（ID token と refresh token は捨て、画面へ返さない）。この関数が通したら、流れの行を「`state` が `open`、期限の前」を条件に `verified` へ書き換え、`code_verifier` を消し、`exchange_idempotency_key` にアイテムの `idempotency_key`、`exchange_fingerprint` にアイテムのフィンガープリント、つなぐ主体（`candidate_sub`・`candidate_username`・`candidate_idp`・`candidate_subject`・`candidate_auth_time`）と表示の名前（`account_label`）を書き、`expire_at` を交換から `IDEMPOTENCY_TTL_SECONDS` 後へ延ばす（確定の期限は `expires_at` のまま変えない）。この関数が `account_unidentifiable` を返したら、書き換えずにアイテムの 409 `account_unidentifiable` にする。ここではまだ結ばない。
    - (5) 確定のアイテム: 流れの行を (4) と同じく照合する。行が `used` なら、行の `used_idempotency_key` がアイテムの `idempotency_key` と同じときだけ、行に残した結んだログインで初回と同じ成功を返し（書き込みは無い）、違えばアイテムの 409 `link_invalid` にする。`open`（交換の前）と期限を過ぎた `verified` はアイテムの 409 `link_invalid`。開始元の対応の行と取り消しの行は、開始元がリクエスト元と同じセッションのため、`dispatch` が足すリクエスト元の照合の 2 件が照合する（外れはアイテムの 409 `state_mismatch`）。期限の前の `verified` なら、ハンドラーはトランザクションの前に行の `candidate_username` で `AdminGetUser` を打ち、利用者があり、返った `sub` が行の `candidate_sub` と同じときだけ進める（利用者が無いか別の `sub` が返れば、交換の後にその候補の Cognito の利用者が消されたため、書き込みを返さずにアイテムの 409 `link_invalid`。利用者プールに届かなければ 503 `unavailable`。`sessions.create` が利用者プールの読みで `sub` を照合するのと同じに、Cognito の利用者を消した `sub` は結べない）。通れば、行に残したつなぐ主体と今の利用者で、流れの行を「`state` が `verified`、期限の前」を条件に `used` へ書き換えるのと同じトランザクションで結ぶ（`candidate_*` を消し、表示の名前 `account_label` と `exchange_idempotency_key` と `exchange_fingerprint` は交換の送り直しへ初回と同じ確認待ちの結果を返すために残し、`used_idempotency_key` にアイテムの `idempotency_key`、`linked_idp`・`linked_subject` に結んだログインを書き、`expire_at` を確定から `IDEMPOTENCY_TTL_SECONDS` 後へ延ばす。[Cognito の主体の対応の行](data.md#cognito-の主体の対応の行)）。つなぐ主体の対応の行は「無いこと」を条件に書き、このトランザクションで照合し直す（あれば既に結んだ主体）。確定のトランザクションの外れは、IdP の主体の一意の行が既にある（同じ時に別のリクエストが結んだ）ときは `already_linked`、流れの行・つなぐ主体の対応の行・利用者の行の条件の外れは `link_invalid` にする（どれも始め直せば今の状態で照合し直せる）。
    - Cognito の設定: 利用者プールのドメインに managed login の見た目を割り当てる（`prompt` は managed login でだけ効く。`prompt` はブラウザーが持つ認可の URL の指定で書き換えられるため、サーバーは頼らず、下の開始の時刻と利用者の確認で照合する）。アプリのクライアントは認可コードの付与と PKCE と token の取り消し（access token が `origin_jti` を持つ）を使い、Google と GitHub の IdPと、許可済みのコールバックの `/`・`/me/logins/return`・`/signed-out`（サインアウトの確認だけ）を許し、IdP の `email` を利用者プールの属性 `email` へ写す（[AWS のスタックの Cognito](../nd-factory/detail/app-stack.md#資源ごとの形) の構成の行が正本）。この設定を反映するまで、画面は連携の IdP を出さず、`login_links.create` はアイテムの 409 `link_invalid` にする（設定で連携を有効にするのは反映の後）。IdP ごとの連携を有効にする条件には、設置した環境での次の確認を入れる: Cognito のブラウザーセッションがあり、その IdP で 2 つのアカウントにサインインしたブラウザーで、`login_links.create` が返した URL へ移ると IdP のアカウント選択画面が出て、今の結び付きと別のアカウントを選ぶと、交換がそのアカウントを `verified` にして確定でつなげること（`already_linked` の後に案内する「別のアカウントを選び直す」が成り立つこと）。GitHub のログインのつなぎを有効にする条件は、`prompt=login` を付けて始めるつなぐ流れと、`already_linked` の後の選び直しの両方で、GitHub の側の既存のサインインを使わずに別のアカウントを選べることである。満たさない IdP は連携を有効にしない
  - 事後条件: 人の token と同じ Cognito の検証を通り、`auth_time` が `LOGIN_BIND_FRESH_MS` の内で、かつ `expected.startedAt`（流れの行の `created_at` を秒に切り捨てた値）以後で（流れを始める前のサインインを、Cognito の既存のブラウザーセッションが返しても通さない）、対応の行が無く、利用者プールから得た IdP が `expected.idp`（流れの行の `idp`。認可の URL の `identity_provider` はブラウザーの側で変えられ、PKCE だけでは開始のときに選んだ IdP を保証しないため照合する）と同じ主体だけを、`username`（検証した token の値）と利用者プールを読んだ IdP の主体と表示の名前（`accountLabel`。属性 `email` の前後の空白を除いて小文字へそろえた、空でない値）と、検証済みのメールアドレスか（`emailVerified`。属性 `email_verified`。無ければ偽）とともに返す。ほかの照合を通っても属性 `email` が無いか空なら `account_unidentifiable`（アイテムの 409。利用者がどのアカウントかを確認できないため確定へ進めない）を返す。理由はスキーマの正本の `logins.create` のアイテムの理由に置く。既に結んだ主体（対応の行がある）は、利用者プールから得た IdP が `expected.idp` と同じときだけ `already_linked`（アイテムの 409。IdP が自分のセッションで既につないだアカウントを返したときで、画面は IdP で別のアカウントを選び直す案内を出す）。選んだ IdP と違うことは既に結んだことより先に照合し、両方に当たれば `link_invalid` にする（流れを外れた戻りに、選び直しの案内を出さない）。ほかの外れ（検証の外れ・古いサインイン・流れを始める前のサインイン・IdP の主体を引けない・選んだ IdP と違う）は理由によらず `link_invalid`（アイテムの 409。画面は流れを始め直す）、利用者プールか表に届かなければ `unavailable`（503）。結ぶのは (5) の確定のアイテムだけである
  - 副作用: IdP の公開鍵の取得・DynamoDB の強整合読み込み・利用者プールの `AdminGetUser`
- `idempotencyPrincipalKey`
  - 事前条件: `dispatch` が冪等キーを持つ操作のどのエンドポイントでも `claimIdempotency` の前に呼ぶ
  - 事後条件: 主体の種類ごとに次の値にし、種類の違う主体の鍵が重ならないようにする（利用者の ID は `usr_` の頭を持ち、ほかは種類のプレフィックスを持つ）。人と委任は主体の利用者の ID（[API の文書の冪等キー](api.md#冪等キー) の「主体の利用者」のまま。委任は委任した人）。ランナーは `LANE#<レーンの ID>#<世代>`（起こし直した後の世代へ前の世代の結果を返さない）。手元のマシンは `MACHINE#<チームの ID>#<マシンの ID>`。DB セットアップ関数は `DBPREP#<プロジェクトの ID>#<用意の ID>`。GitHub は `GITHUB`、定期ジョブは `PATROL`。まだ結んでいない人（`newcomer`）は `sessions.create` の外で呼ばれたら投げる（認可が先に拒むため、届くのは実装のエラー）。この上に `sessions.create` だけの次の決まりを重ねる。`sessions.create` だけは、主体が `newcomer` でも `human` でも検証した Cognito の `sub` とリクエストの token の `auth_time` の組（`COGNITO#<sub>#<auth_time>`。`newcomer` は `login.cognitoSub` と `login.authTime`、`human` は `cognitoSub` と `authTime`。`human` の `boundAuthTime` は対応の行を結んだサインインの時刻で、既にある利用者がサインインし直したリクエストとその再送ではリクエストの token の `auth_time` と違うため使わない）にし、初回の書き込みの後にレスポンスを失って送り直したリクエスト（主体は対応の行ができて `human` に変わる。refresh token で取り直しても `auth_time` は変わらない）が初回の確定した結果を引く。外した後にサインインし直すと `auth_time` が変わるため、外す前の結果は外した後のリクエストへ返らない（作り直した Cognito の利用者が同じ `sub` でも）。`logins.create` だけは、人の主体の利用者の ID にリクエストのセッションを足した `<利用者の ID>#LINK#<cognitoSub>#<sessionId>#<boundAuthTime>` にする。`dispatch` は保存した結果をハンドラーより先に返すため、利用者の ID だけで区切ると、同じ利用者の別のセッションから同じアイテムを送った再送がハンドラーの開始元のセッションの照合を通らずに、開始元のセッションに限った連携の候補（表示の名前の `email`）を受ける。セッションと結んだ時のサインインの時刻で区切れば、別のセッションのリクエストは保存した結果を引かずにハンドラーへ届き、流れの行の照合でアイテムの 409 `link_invalid` になる

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `authenticate` | token が無い・形が違う・署名が違う・claim が欠ける・期限切れ（`sessions.delete` は猶予を越えた）・エンドポイントに合わない・`newcomer` の照合に外れる（`sessions.create` で、サインインから `LOGIN_BIND_FRESH_MS` を過ぎた・利用者プールに利用者が無い・別の `sub` が返る）。署名・claim・期限を通した後にセッションが断たれているときはここに当たらず、下の行（`session_ended`）に当たる | 呼び手のエラーか古い token | 種類ごとの照合 | 呼び出し元へ返す（`unauthorized`） | リクエスト全体の 401 `unauthorized`（理由によらず同じ本文） | 後始末なし。新しい token で再実行できる |
| `authenticate` | 人の Cognito の access token が署名・claim・期限・エンドポイントの照合を通し、強整合で読んだ行でそのセッションが断たれている（取り消しの行がある（`sessions.delete` を除く）・対応の行が無い（`sessions.create` を除く）・対応の行があり `auth_time` が `bound_auth_time` より前） | サインアウト・ログインの連携の解除・結び直しの後の token | 対応の行と取り消しの行の読み | 呼び出し元へ返す（`session_ended`） | リクエスト全体の 401 `session_ended` | 後始末なし。同じセッションの token では通らない（画面は取り直さずにサインアウトの手順へ移る。`sessions.create` の 401 だけはサインアウトへ移らず、サインインの画面で案内する。[画面の文書の画面ごとの項目の 401](../nd-factory/detail/signin.md#サインインの成功を受け入れる照合)） |
| `authenticate` | IdP の公開鍵を取れない・表に届かない | ネットワーク・依存先の障害 | `aws-jwt-verify` の鍵の取得の失敗（組み込みの取得側 `SimpleFetcher` が `responseTimeout` で時間を切り、失敗を 1 回すぐに再実行する）と読みの失敗 | 呼び出し元へ返す（`unavailable`） | リクエスト全体の 503 `unavailable`（401 にしない） | 再実行できる |
| `authenticate` | 委任の最後に使った時刻を書けない | 表の失敗・条件の外れ | 委任の使った時刻の行の `putIfAbsent`・`replaceIfVersion` の失敗 | 既定値で続ける（主体は決めたまま） | 無し。ログの warn | 次のリクエストで書き直す |
| `verifyLoginToLink` | 流れを外れたサインイン | 検証の外れ・古いサインイン・流れを始める前のサインイン・IdP の主体を引けない・選んだ IdP と違う | access token の照合と利用者プールの読み | 呼び出し元へ返す（`link_invalid`） | アイテムの 409 `link_invalid`（画面は流れを始め直す案内を出す） | 結ばない。流れを始め直せる |
| `verifyLoginToLink` | 既に結んだ主体 | IdP が自分のセッションで既につないだアカウントを返した | 対応の行の読み | 呼び出し元へ返す（`already_linked`） | アイテムの 409 `already_linked`（画面は IdP で別のアカウントを選び直す案内を出す） | 結ばない。別のアカウントで始め直せる |
| `verifyLoginToLink` | 表示の名前が無い | 属性 `email` が無いか空 | 利用者プールの読み | 呼び出し元へ返す（`account_unidentifiable`） | アイテムの 409 `account_unidentifiable` | 結ばない。IdP の側でメールアドレスを共有するか、別のアカウントで始め直せる |
| `verifyLoginToLink` | 依存先に届かない | 利用者プールか表の障害 | 読みの失敗 | 呼び出し元へ返す（`unavailable`） | 503 `unavailable` | 結ばない。再実行できる |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `authenticate` | エンドポイント `user` で、token が 3 つの部分の JWT | Cognito の access token として、`aws-jwt-verify` の Cognito の検証（決定 48・LIB41）で署名（`kid` の公開鍵、RS256）・発行元・`client_id`（画面か [CLI のアプリのクライアント](../nd-factory/detail/app-stack.md#これから作るもの) の ID）・`token_use` が `access` を照合し、期限（`exp` は必須）と `nbf` はほかの token と同じく注入した時計だけで照合する（`aws-jwt-verify` は時計を受けず実時刻で照合するため、その照合を `graceSeconds` を無限にして止める）。ただし `req.operation` が `sessions.delete` のときだけは、`exp` を過ぎた token も、注入した時計で `exp` から `SESSION_DELETE_EXPIRED_GRACE_MS` の内なら期限で断たず、下の照合（取り消しの行・対応の行）へ進める（期限切れの access token しか持たず、refresh token でも取り直せない端末が、そのセッションの取り消しの行を API の側で確定できるようにするため。この操作が書くのはリクエストのセッション自身の取り消しの行だけで、ほかの書き込みと読み出しは渡らない）。公開鍵のキャッシュは組み込みの `SimpleJwksCache` と `SimplePenaltyBox` を既定のまま使い、取得側 `SimpleFetcher` に方針 `http-idp-keys` の `responseTimeout` だけを渡す。`username` と `auth_time`（有限の数）と `origin_jti`（空でない文字列）も必須にし、どれかが無いか形が違えば `unauthorized`。これらはどれも署名を検証した後の claim から採り、ヘッダーや本文から採らない。通れば `sub` で [Cognito の主体の対応の行](data.md#cognito-の主体の対応の行)（`COGNITO#<sub>` / `COGNITO`）と [セッションの取り消しの行](data.md#セッションの取り消しの行)（`COGNITO#<sub>` / `REVOKED#<origin_jti>`）を強整合で並べて読み、取り消しの行があれば `session_ended`（サインアウトしたセッション）。ただし `req.operation` が `sessions.delete` のときは取り消しの行で断たず、戻り値の `sessionRevokedAt` にその `revoked_at` を入れて下の照合へ進む（ハンドラーは行を書かずにその `revoked_at` を成功で返す）。対応の行があり token の `auth_time` が行の `bound_auth_time` 以後なら人（利用者の ID・Cognito の `sub`・`sessionId` に `origin_jti`・`boundAuthTime` に行の `bound_auth_time`・`authTime` に token の `auth_time`）。`bound_auth_time` より前なら、結ぶ前のサインインのセッションの token として `session_ended`。行が無ければ、操作が `sessions.create` のときだけ、`auth_time` が `LOGIN_BIND_FRESH_MS` の内であることを照合し、検証した `username` で利用者プールを読んで（`AdminGetUser`）利用者があり属性 `sub` が token と同じことと、属性 `identities` の IdP と主体を得て、「まだ結んでいない人」（`newcomer`。その値を持つ）にする。そのハンドラーはリクエストの本文でなくこの値で利用者とログインの行を作り（IdP の主体の一意の行が別の `cognito_sub` を持てば、ログインの付け替え。[データの文書の Cognito の主体の対応の行](data.md#cognito-の主体の対応の行)）、対応の行を「無いこと」を条件に書く。`sessions.create` の照合に外れた（新しさの境を越えた・利用者プールに利用者が無い・別の `sub` が返る・IdP の主体を引けない）主体は `unauthorized`（利用者が無いか別の `sub` が返るのは、連携を解除したログインの古い token に当たる）。行が無くほかの操作を呼んだ主体は `session_ended`（連携を解除したログインのセッションの token は、取り直しても通らない）。署名と claim と期限（`sessions.delete` は猶予の内）を通した後に、取り消しの行がある（`sessions.delete` を除く）・対応の行が無い（`sessions.create` を除く）・`auth_time` が `bound_auth_time` より前、のどれかで断つときは、`unauthorized` でなく `session_ended` を返す（[API の文書の 401 の本文](api.md#エラーの形)）。`sessions.create` の照合の外れは `unauthorized` のまま（セッションが断たれた証にならない） |
| `authenticate` | エンドポイント `user` か `mcp` で、token が `ndfd_` で始まる | 委任として、中の利用者と委任の ID で行を強整合で読み、秘密の部分の SHA-256 を一定時間で比べ、期限と取り消しを照合する。入口はエンドポイントで `API` か `MCP` |
| `authenticate` | エンドポイント `mcp` で、token が JWT（オーガナイザーのレーンの token を除く。この token の照合は上の残る作業） | `unauthorized` |
| `authenticate` | エンドポイント `runner` | Ed25519 の JWT で宛先「レーン」。引き換えの HTTP のルートだけ交換用トークン、ほかはレーンの token。レーンの行が終わっていないことと世代の番号とプロジェクトを照合し、交換用トークン はレーンの行がその世代を引き換え済みと記していれば `unauthorized`。`authenticate` は読んで拒否するだけで、1 回だけを守るのは引き換えのハンドラーが返す値と同じ `writeAtomically` に入れる条件付き書き込みで、条件は、レーンが終わっておらず（終了・取り消し済みでない）、今の世代が token の世代と同じで、その世代を引き換え済みと記していないこと（認証の読みの後の取り消しと世代の進みも断つ）。満たすときだけ引き換え済みと記す（記した時刻も持つ）。条件に外れれば値を返さずに `unauthorized`。引き換え済みと記した後にレスポンスを失ったタスクは、送り直しても `unauthorized` で接続の情報を受けられない。接続の情報は再開のために保存しない（平文で残さない）。レスポンスを失ったレーンを起こし直す手順は実行の課題（#6）が決める |
| `authenticate` | エンドポイント `machine` で、token が `ndfm_` で始まる | 中の利用者（マシンの持ち主）とマシンの ID で行を強整合で読み、要約を一定時間で比べ、取り消しと期限を照合する |
| `authenticate` | エンドポイント `github` | `Authorization` を読まず、本文の HMAC-SHA256 をシークレットの値と一定時間で比べる。本文は受けたままのバイト列で受け、エンドポイントが文字列に直さない（API Gateway の base64 の本文は base64 から戻す） |
| `authenticate` | Cognito の JWT の `kid` がキャッシュに無い | 組み込みのキャッシュが公開鍵を取り直す（同じ時の取り直しは 1 つにまとまる）。取り直しても無ければ `unauthorized` で、その後は `SimplePenaltyBox` の待ち（既定 10 秒）が過ぎるまで同じ IdP の取り直しを待たせる |
| `authenticate` | ランナーの JWT（Ed25519） | `aws-jwt-verify` を通さない。`node:crypto` の `verify` で、シークレットから起動のときに 1 回読んだ nd-factory 自身の検証の鍵と照合する。`verify` は鍵の種別で方式を選ぶため、鍵が Ed25519 の公開鍵（`asymmetricKeyType` が `ed25519`）でなければ照合せずに `unavailable`（設定のエラー）にし、ヘッダーの `alg` は `EdDSA` だけを受ける。IdP の鍵の取得は起きない |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `Principal` | 型 | `packages/core`（`auth`） | `human`（利用者の ID・Cognito の `sub`・セッションの識別子 `sessionId`（検証した token の `origin_jti`）・結んだ時のサインインの時刻 `boundAuthTime`（対応の行の `bound_auth_time`）・リクエストの token のサインインの時刻 `authTime`（検証したリクエストの token の `auth_time`。既にある利用者がサインインし直した token では `boundAuthTime` より後になる））・`newcomer`（`CognitoLogin`。まだ利用者へ結んでいない人で、`sessions.create` だけに渡る）・`delegation`（利用者の ID・委任の ID・範囲・クライアントの名前）・`runner`（レーンの ID・世代）・`machine`（チームの ID・マシンの ID）・`github`・`db_prep`（プロジェクトの ID・用意の ID）・`patrol` |
| `CognitoLogin` | 型 | `packages/core`（`auth`） | `{ cognitoSub, username, idp, subject, authTime }`。検証した Cognito の主体と、その token の `username`（結ぶハンドラーが対応の行の `cognito_username` に書く。ログインの連携を解除するときの `AdminGetUser`・`AdminUserGlobalSignOut`・`AdminDeleteUser` の対象）と、利用者プールから得た IdP の主体と、token の `auth_time`（結ぶハンドラーが `bound_auth_time` に書く）。結ぶハンドラーは対応の行を無いときだけ書く |
| `LOGIN_BIND_FRESH_MS` | 定数 | `packages/core`（`auth`） | 300,000（5 分）。ログインを結ぶ token の `auth_time` の新しさ |
| `LOGIN_LINK_TTL_MS` | 定数 | `packages/core`（`auth`） | 600,000（10 分）。ログインをつなぐ流れの行の期限 |
| `SESSION_DELETE_EXPIRED_GRACE_MS` | 定数 | `packages/core`（`auth`） | 2,592,000,000（30 日）。`sessions.delete` だけが、`exp` を過ぎた Cognito の access token を受ける長さ（`exp` から数える）。refresh token の寿命（30 日。サインインから数える）と同じにし、そのセッションから出た token を、どれも期限を過ぎた後でも 1 つ持っていれば取り消しの行を確定できる。[セッションの取り消しの行](data.md#セッションの取り消しの行) を残す長さ（`SESSION_REVOKED_KEEP_MS`）はこの猶予を含むため、猶予の内の送り直しの間は行が消えず、1 回目の取り消しの時刻を返す |
| `SESSION_REVOKED_KEEP_MS` | 定数 | `packages/core`（`auth`） | 5,271,300,000（61 日 15 分）。[セッションの取り消しの行](data.md#セッションの取り消しの行) を残す長さ（取り消しの時刻から数える）。`sessions.delete` が期限切れの token を受け付ける猶予（`SESSION_DELETE_EXPIRED_GRACE_MS`）を含む長さにする。`REFRESH_TOKEN_LIFETIME_MS`（30 日。ローテーションを使わず、サインインから数える）・`ACCESS_TOKEN_LIFETIME_MS`（15 分）・`SESSION_DELETE_EXPIRED_GRACE_MS`（30 日）・`SESSION_REVOKED_KEEP_MARGIN_MS`（1 日。Cognito の時計と API の時計のずれと、`exp` の秒への丸めを吸収する余裕）の和。2 つの寿命の定数は `packages/contracts`（`tokens`）に置き、スタックのアプリのクライアントの寿命の指定と同じ値を読む。Cognito の取り消しが成功しなくても、そのセッションから出る token がすべて期限と猶予を過ぎるまで行が残る |
| `AuthDeps` | 型 | `packages/core`（`auth`） | IdP の発行元とクライアント ID（設定）・レーンの検証の鍵（シークレットから起動のときに 1 回読む）・Webhook の秘密・委任とマシンとレーンと Cognito の主体の対応の行とセッションの取り消しの行の読み手（対応の行は、あれば利用者の ID と `bound_auth_time` を返す）・利用者プールの利用者の読み手（`AdminGetUser`。IdP の名前を `google`・`github` に当てる設定を持つ）・時計 |
| 委任の token の形 | 定数（形） | `packages/contracts`（token の形） | `ndfd_<利用者の ID>.<委任の ID>.<秘密の部分 32 バイトの base64url>`（行をパーティションキーで強整合で読むため） |
| 登録の token の形 | 定数（形） | `packages/contracts`（token の形） | `ndfm_<利用者の ID>.<マシンの ID>.<秘密の部分 32 バイトの base64url>`（委任の token と同じ理由） |
| `DELEGATION_TOUCH_MS` | 定数 | `packages/core`（`auth`） | 3600000（最後に使った時刻を、前の値から 1 時間以上たったときだけ書く） |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 委任の最後に使った時刻の更新 | 委任の使った時刻の行（`DELEGATION_USED#<委任>`。委任の行と別の行） | 委任の行と並べて強整合で読む（並べてよい）。書くのは委任の認証に成功した後だけである（読んだ委任の行で秘密の部分の SHA-256 が一致し、期限の内で、取り消されていない後。外れたリクエストでは時刻の行を作らず書き換えない）。委任した人の今の席の照合は時刻の行を書く条件にだけ使い、席を 1 つも持たなければ書かない。認証は成功のままで、範囲は認可が狭める（#127 で利用者が決めた）。成功したら、行が無ければ `putIfAbsent`、`last_used_at` が `DELEGATION_TOUCH_MS` より前なら保存してあった `version` と `incarnation` を条件に行全体を `replaceIfVersion` で置き換え、読んだ委任の行の `version` と `incarnation` の一致を照合する件と一緒に確定する（`writeAtomically` で 2 件。認証の読みの後に `delegations.revoke` が確定すると照合が外れ、取り消しの後に時刻の行を作り直さない。時刻の行は委任の行と同じ長さ残し、委任の行を消す書き込みを足すときは同じトランザクションで消す。[行の書き手の決まり](../specifications/contracts-and-core.md#行の書き手の決まり) の決定 10）。委任の行は書かない | 負けても操作は続く。並んだ置き換えは後の側が外れ、新しい時刻を前の時刻で戻さない。委任の行の `version` は使っても変わらないため、`delegations.revoke` は使われている委任でも外れない |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `authenticate` | 主体の種類・結果（`ok`・`unauthorized`・`session_ended`・`unavailable`）。`unauthorized` の内訳（形・署名・期限・エンドポイント・`sessions.create` の照合）と `session_ended` の内訳（取り消しの行・対応の行が無い・結んだ時より前のサインイン）はログにだけ出す | info・warn（依存先の失敗） | token とその要約値・秘密の部分・JWT の中の項目（`sub` 以外の利用者の値） |

### 既存の部品の再利用

| 関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `authenticate` | API Gateway の JWT の前段（`HttpJwtAuthorizer`）・`jwt-decode`・`aws-jwt-verify`（LIB41）・`jose`・`node:crypto` | 依存のライブラリの一覧・決定 48・Node 24 の組み込み | JWT の前段は使えない（委任の token を読めない。[認証と主体](api.md#認証と主体)）。`jwt-decode` は署名を確認ないため使えない（画面の依存だけにある）。Cognito の access token は `aws-jwt-verify` を足して確認する（決定 48）。公開鍵のキャッシュは組み込みの `SimpleJwksCache` と `SimplePenaltyBox` を既定のまま使う。`jose`（LIB95）は Cognito に固有の照合を自前で書くことになるため足さない。ランナーの Ed25519 の JWT は `node:crypto` の `verify` で確認する。委任とマシンの token の比べは `node:crypto` の `timingSafeEqual`・`createHash` を使う |
| `verifyLoginToLink` | `aws-jwt-verify` の Cognito の検証・利用者プールの `AdminGetUser` | 依存のライブラリの一覧 | 使う（人の token と同じ検証を通す）。流れの照合は作る |
| `idempotencyPrincipalKey` | 冪等キーの主体の部品 | 依存のライブラリの一覧 | 使えない（無い）。作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `authenticate` | 人・委任・ランナー・手元のマシン・GitHub の 5 つが決まる（定期ジョブと DB セットアップ関数は HTTP のルートを持たず、認証を通らない）。結んでいない主体は `sessions.create` だけで、利用者プールから引いた IdP の主体を持つ | 期限の 1 秒前と 1 秒後（`sessions.delete` は `exp` に `SESSION_DELETE_EXPIRED_GRACE_MS` を足した時刻の 1 秒前と 1 秒後も）。`auth_time` が `bound_auth_time` の前と同じ時刻 | 形・署名・claim・期限（`sessions.delete` は猶予を越えた）・エンドポイントの違い・`sessions.create` の照合の外れ（新しさの境を越えた古いサインイン・利用者プールに利用者が無い・別の `sub` が返る）はすべて同じ `unauthorized`、鍵と表に届かないは `unavailable`、最後に使った時刻を書けなくても続く。Cognito の token の `origin_jti` が無い・空・文字列でないは `unauthorized`、通った人の主体の `sessionId` が token の `origin_jti` と同じ。ただし `sessions.delete` は取り消しの行があっても通り、主体が取り消し済みとその `revoked_at` を持つ。期限切れの token はほかの操作では `unauthorized`、`sessions.delete` では `exp` から `SESSION_DELETE_EXPIRED_GRACE_MS` の内なら通り（その 1 秒前と 1 秒後を縛る）、越えれば `unauthorized`。取り消しの行がある（`sessions.delete` 以外）・`auth_time` が `bound_auth_time` より前・対応の行が無いときの `sessions.create` 以外の操作は `session_ended`、対応の行が無いときの `sessions.create` は照合を通れば `newcomer`、同じ行の状態でも署名が違う・claim が欠ける・期限（猶予）を越えるは `unauthorized` |
| `verifyLoginToLink`・`idempotencyPrincipalKey` | 対応の行の無い主体だけが通る。`sessions.create` の鍵が結ぶ前後で同じ。人・委任・ランナー・手元のマシン・DB セットアップ関数・GitHub・定期ジョブの鍵がそれぞれの決まりの値で、互いに重ならない | `auth_time` が新しさの境と流れの `created_at` の前後 | 選んだ IdP で結んだ主体は `already_linked`、選んだ IdP と違う結んだ主体は `link_invalid`、古いサインイン・流れの `created_at` より前のサインイン（新しさの境の内でも）・期限切れ・IdP の主体を引けない・流れで選んだ IdP と違うは `link_invalid`、交換のアイテムは結ばずに流れの行を `verified` にするだけで、確定のアイテムだけが結ぶ、確定のアイテムで `AdminGetUser` が候補の利用者を返さないか流れの行の `candidate_sub` と違う `sub` を返すと書かずにアイテムの 409 `link_invalid`、届かないは `unavailable`、サインインし直すと `sessions.create` の鍵が変わる（同じ `sub` でも `auth_time` が違えば別の鍵）、`logins.create` の鍵は同じ利用者でもセッション（`sessionId`）か `boundAuthTime` が違えば変わり、交換か確定を済ませたアイテムを同じ利用者の別のセッションから同じ `idempotency_key` で送ると保存した結果を返さずにアイテムの 409 `link_invalid`、ランナーの世代が違えば鍵が変わる、`sessions.create` の外の `newcomer` は投げる |
| `sessions.create`・`logins.delete` のハンドラー（受け持ちは #4） | `sessions.create` は一意の行が無ければ利用者・ログインの組・一意の行・対応の行を 1 つのトランザクションで書き、まだ結んでいない人の要求で一意の行が token と同じ `cognito_sub` を持てば（別の要求が先に結んだ）、`auth_time` と対応の行を照合して既にある利用者の成功を返し（[データの文書の Cognito の主体の対応の行](data.md#cognito-の主体の対応の行) の「別の要求が先に結んだ」）、一意の行が別の `cognito_sub` を持てば、前の対応の行を消して新しい対応の行を書き、2 つのログインの行の `cognito_sub` と `bound_auth_time` を書き換えて同じ利用者に戻す（`login_count` は変わらない。同じ利用者の解除の予約の行が無いか、別のログインのものであることを同じトランザクションで照合する）。`logins.delete` は [データの文書の「ログインの連携を解除する」](data.md#cognito-の主体の対応の行) の (1)〜(5) の順に進む。(1) で予約の行を読み、(2) で解除の予約を取ってから、(3) で `AdminGetUser`・`AdminUserGlobalSignOut`・`AdminDeleteUser` をこの順に呼び、(4) でログインの組の行・一意の行・対応の行・予約の行を消し、読んだ利用者の行の `login_count` から 1 引いた行全体を読んだ `version` を条件に置き換える（`onConflict: "rebuild"`）。予約の行の書き方と、(2) で条件を満たさなかったときの結果は [解除の予約の行](data.md#解除の予約の行) のとおりである | `AdminGetUser` が利用者を返さないか、予約の行の `cognito_sub` と違う `sub` を返すときは、後の 2 つを呼ばずに (4) へ進む。後の 2 つの `UserNotFoundException` は済んだとして進む。`login_count` が 2 と 1（1 なら予約を取らずに最後のログインの 409 で、Cognito を呼ばない）。呼び名の変更で利用者の行のバージョンが進んだ後の連携の解除は、利用者の行の件だけが外れて同じ `attemptId` で呼び直し、リースの期限の前でもリースを延長し、`AdminGetUser` が利用者を返さないため後の 2 つを呼ばずに確定して予約の行を消す（409 `in_progress` にならない）。予約の行の `lease_until` の期限の直前と直後（`LOGIN_DELETE_LEASE_MS`） | 別々のログインの連携を解除する並んだ 2 つのリクエストでは、予約を取った片方だけが Cognito を呼んで確定し、もう片方は Cognito を呼ばずにアイテムの 409 `login_delete_in_progress` になる。`logins.delete` の Cognito の呼び出しの失敗では予約が残り、行が変わらずアイテムを確定せず、リクエスト全体の 503 `unavailable` になる。リースの期限の前は、同じ冪等キーの送り直しは保存されない 409 `in_progress`（`unsettled: true`）、新しい冪等キーは 409 `login_delete_in_progress` で、どちらも Cognito を呼ばない。期限の後の送り直し（`result_only` の無いもの。結果の照会はハンドラーを呼ばない）はリースを引き継ぎ、`AdminGetUser` で読み直してから続けて確定する。確定のトランザクションが外れて組み直しを使い切ったときは、Cognito の利用者だけが消え、予約が残る。予約がある間にそのログインでサインインし直すと、`sessions.create` は付け替えを確定せず 409 `state_mismatch` になり、改めて連携を解除するとリースの期限の後に確定する。別のログインの予約が残る間は、リースの期限の後でもほかのログインの連携の解除が 409 `login_delete_in_progress` になる。付け替えで一意の行の `cognito_sub` が読んだ後に変わったか対応の行が既にあれば 409。リクエスト元の照合の外れでは Cognito を呼ばない |
| `sessions.delete` のハンドラー（受け持ちは #4） | 取り消しの行が無ければ、`expire_at` を取り消しの時刻に `SESSION_REVOKED_KEEP_MS` を足した時刻にして書き、既にあれば書かずに、どちらもその行の取り消しの時刻（`revoked_at`）を返す | サインインの直後に取り消したセッションで、猶予の終わり（そのセッションの最後の access token の期限に `SESSION_DELETE_EXPIRED_GRACE_MS` を足した時刻）の 1 秒前に送り直すと、1 回目と同じ取り消しの時刻が返る（時計を注入し、擬似の表は `expire_at` を過ぎた行を消す） | 猶予を越えた token の送り直しは、認証が `unauthorized` で断つ（上の `authenticate` の行） |

## 認可

満たす決定: 決定 49・53・57・91。不変条件 I2。全体の要求の受け入れ条件 S7-2

保存先は `packages/core`（`authorize`）。判定の関数は #2 で実装済みである。ただし、下の表の中身と判定は未実装で、残る作業である。

| 残る作業（未実装） | 実装する課題 |
| --- | --- |
| 読み手（`ScopeReader`）の中身 | 各コンテキストの課題 |
| DB セットアップ関数の 3 つの処理を通す判定（下の「処理の手順」）。今の `authorize` は、この主体をすべて `scope_insufficient` で拒む | [実行の課題（#6）](https://github.com/devbasex/nd-factory/issues/6) |
| オーガナイザー専用の委任をふつうの委任と見分け、[全体の設計](../nd-factory/design.md) の不変条件 I24 の操作（`questions.answer`、会話への書き込みなど）を拒む判定。今の `authorize` と主体の型には、この区別が無い。拒む範囲は、設置の段階によって変わらない | [AI のオーガナイザーの課題（#10）](https://github.com/devbasex/nd-factory/issues/10) |
| 委任の `approvals.answer` を、アイテムごとに拒む形にする。今の契約の定義は操作の全体が `human_only` なので、アイテムごとの判定に変えて MCP のツールにする（契約の定義と [API の設計の操作の一覧](api.md#操作の一覧) の行を一緒に直す。I4）。依頼の種類は見分けず、起票の依頼を含むすべてのアイテムを 403 `human_only` にする | [承認と問いの課題（#8）](https://github.com/devbasex/nd-factory/issues/8) |
| 委任の `questions.answer` のうち、`human_only` の区分の問いのアイテムを拒む判定（読み手の `isHumanOnlyItem`）。操作の定義は、今もアイテムごとの判定である | [承認と問いの課題（#8）](https://github.com/devbasex/nd-factory/issues/8) |
| 設置の段階を決める（2 つの設定キー、合成で入れる `ND_CONFIRMATION_STAGE`、API がこの値から段階を決める処理。[API の設計の「人の確定の段階」](api.md#人の確定の段階)）。決めた段階がどちらでも、委任の確定は拒む | [段階を決める 2 つの設定キーを認可へつなぐ課題（#181）](https://github.com/devbasex/nd-factory/issues/181) |

この節の仕様と上の表の作業は、設置の段階を問わず、委任の `human_only` の確定を拒むところまでである。持ち主は 2026-11-30 に、段階 `ai` の設置では委任の確定を認め、起票の依頼はどの段階でも委任が答えられると決めた（[要求定義書の R1・R2](../nd-factory/requirements.md#委任が確定できる範囲)、[API の設計の「人の確定の段階」](api.md#人の確定の段階)）。

委任の確定を受ける認可は、上の表の課題には入れない。#181・#8・#11 のそれぞれから分けて起票する課題が作る（[要求定義書の R3](../nd-factory/requirements.md#委任が確定できる範囲)）。上の表の課題と、人による承認と問いの回答の実装は、下の条件がそろうのを待たない。

| 委任の確定を受ける認可（保留を解くときに作る） | 作る課題 |
| --- | --- |
| 段階 `ai` の設置で、承認の依頼の確定、`human_only` の区分の問いの答え、`human_only` の操作を委任から受ける判定。`human_only` の操作に要る委任の操作の種類を、契約の定義へ足す（[API の設計の委任](api.md#委任)） | [段階を決める 2 つの設定キーを認可へつなぐ課題（#181）](https://github.com/devbasex/nd-factory/issues/181) から分ける課題 |
| 委任の行の `confirm_scope` を発行で書き、認可がその範囲の確定だけを通す判定（[API の設計の R3 まで保留する扱い](api.md#r3-まで保留する扱い)）。この表のほかの課題も、この判定を掛けてから確定を開く | [段階を決める 2 つの設定キーを認可へつなぐ課題（#181）](https://github.com/devbasex/nd-factory/issues/181) から分ける課題 |
| 起票の依頼の答えを委任から受ける判定。`approvals.answer` のアイテムの判定で、起票の依頼を見分ける（I4） | [承認と問いの課題（#8）](https://github.com/devbasex/nd-factory/issues/8) から分ける課題 |
| 委任が作る委任と取り消せる委任を親の内側に絞る判定と、委任から呼んだ `delegations.create` で子の行の `ancestor_delegation_ids` を書く処理、書き込みの確定に入れる祖先の `ConditionCheck`、認証の祖先の取り消しの照合（[API の設計の委任](api.md#委任)・[データの文書の委任の行の祖先](data.md#委任の行の祖先)）。R3 の選択肢 (A) では、委任の発行と取り消しが共通原則の C2 に当たるため、委任からの呼び出しは共通原則が改訂されるまで 403 `human_only` で、この扱いも作らない | [委任と MCP の課題（#11）](https://github.com/devbasex/nd-factory/issues/11) から分ける課題 |

分ける課題が委任の確定を開くのは、次の 2 つがそろってからである。プロジェクト MVV の[改訂（版 5）](../../issues/261/mvv-revision.md)がマージ先のブランチに入ることと、持ち主が [R3（共通原則との食い違い）](../nd-factory/requirements.md#委任が確定できる範囲) を決めることである。R3 でどちらを選んでも、確定が共通原則と MVV の P に当たるかを判定する方法を、別の設計の PR で決めるまでは開かない。開く範囲は [API の設計の保留の節](api.md#r3-まで保留する扱い) に従う。

保留の間は、段階を問わず、`human_only` の操作を MCP のツールに出さず、委任の呼び出しを 403 `human_only` にする。保留を解いた後の扱いは [API の設計の保留の節](api.md#r3-まで保留する扱い) に従う。

保留を解く前に残る作業は、[段階 `ai` の設置の `human_only` の操作の扱いをそろえる課題（#182）](https://github.com/devbasex/nd-factory/issues/182) で扱う。[全体の設計](../nd-factory/design.md) の不変条件 I14 と [API の設計の照合する検査](api.md#照合する検査i14) は、段階を問わず、`human_only` の操作が MCP のツールに無いことを求めている。R3 で選択肢 (A) が選ばれて段階 `ai` の委任に操作を開くときは、開く操作をツールに出せる形に直す。(B) では、`human_only` の操作はツールに出さないままである。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 1 文 |
| --- | --- | --- | --- | --- |
| `visibleProjectIds` | `packages/core`（`authorize`） | 既存 | `(principal: Principal, scope: ScopeReader) => Promise<readonly ProjectId[]>` | 主体が今見られるプロジェクトの ID の集まりを求める |
| `authorize` | `packages/core`（`authorize`） | 既存 | `(principal: Principal, op: OperationDef, items: readonly unknown[], scope: ScopeReader) => Promise<AuthzDecision>` | 操作の表のフラグと主体から、リクエスト全体とアイテムごとに通すかを 1 か所で決める |

- `visibleProjectIds`
  - 事前条件: `principal` は `authenticate` が返したもの
  - 事後条件: 人は席を持つチームに今割り当てたプロジェクト、委任は「委任した人の範囲」と「委任の範囲」の重なり、ランナーと手元のマシンは自分が担うレーンのプロジェクトだけ、DB セットアップ関数は呼び出しで渡されたプロジェクトだけを返す
  - 副作用: 読み手を通した DynamoDB の読み（席・割り当て・レーン）
- `authorize`
  - 事前条件: `items` はスキーマの正本の検証を通ったアイテムの配列
  - 事後条件: 戻り値はリクエスト全体の拒み（`human_only`・`scope_insufficient`）か、アイテムごとの `allow`（対象のプロジェクトの ID と席の役割つき）・`404 not_found`・`403 role_insufficient`・`403 human_only`
  - 副作用: 読み手を通した DynamoDB の読み

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `visibleProjectIds` | 読み手が失敗する | テーブルに届かない | 読み手の例外 | 呼び出し元へ返す | リクエスト全体の 503 `unavailable` | 再実行できる |
| `authorize` | 対象が見えない・無い | 割り当ての外・ID の種類の違い・消えた対象 | 対象のプロジェクトの引きと見える集まりの照合し | 呼び出し元へ返す（アイテムの拒み） | アイテムの 404 `not_found`（無い対象と同じ本文） | 後始末なし |
| `authorize` | 委任で `human_only` の操作・委任の種類が足りない | 呼び出し元の範囲の外 | 操作のフラグと委任の範囲を照合する | 呼び出し元へ返す（リクエスト全体の拒み） | リクエスト全体の 403 `human_only`・`scope_insufficient` | 何も保存しない |
| `authorize` | 役割が足りない・アイテムだけ `human_only` | 席がメンバー・レッドラインに当たる問い | 席の役割とアイテムの区分の照合し | 呼び出し元へ返す（アイテムの拒み） | アイテムの 403 `role_insufficient`・`human_only` | 後始末なし |
| `authorize` | 読み手が失敗する | テーブルに届かない | 読み手の例外 | 呼び出し元へ返す | リクエスト全体の 503 `unavailable`（迷うときは見せない） | 再実行できる |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `authorize` | 主体が人 | 見える集まり = 席を持つチームの今の割り当て。役割は席の役割 |
| `authorize` | 主体が委任 | 見える集まり = 委任した人の今の集まり ∩ 委任の範囲のプロジェクト。役割は委任した人の席の役割 |
| `authorize` | 主体がランナーか手元のマシン | 自分向けの HTTP のルートの操作だけ。見える集まりは自分のレーンのプロジェクトだけ |
| `authorize` | 主体が DB セットアップ関数 | 関数の中から呼ぶ 3 つの処理（`db_prep.is_current`・`db_prep.read_target`・`db_prep.record`。[API の文書](api.md#ランナー手元のマシンの-http-のルート)）だけ。見える集まりは呼び出しで渡されたプロジェクトだけ。利用者向けの操作はリクエスト全体で拒む |
| `authorize` | 主体が定期ジョブ | 保守の操作だけ。利用者向けの操作はリクエスト全体で拒む |
| `authorize` | 主体がまだ結んでいない人（`newcomer`） | `sessions.create` だけ。見える集まりは空で、ほかの操作はリクエスト全体で拒む |
| `authorize` | アイテムの対象が割り当てを移す途中のプロジェクトで、主体が移す先のチームの持ち主の本人（人） | 名前だけを読む操作のアイテムだけ通す（I2 の例外）。持ち主の委任には通さない。ほかは 404 |
| `authorize` | 対象の ID の種類のプレフィックスが操作と合わない | 404 `not_found`（`parseId` が `null`） |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `ScopeReader` | 型（ポート） | `packages/core`（`authorize`） | `seatsOf`・`projectsOfTeams`・`projectOfTarget`・`laneOf`・`transferTargetOf`・`isHumanOnlyItem`。中身は `apps/api/src/modules/` |
| `AuthzDecision` | 型 | `packages/core`（`authorize`） | `{ reject: "human_only" \| "scope_insufficient" }` か `{ items: ItemAuthz[] }` |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `authorize` | 操作の名前・アイテムの数・拒んだアイテムの数と理由のコード | info | 見えないプロジェクトの ID・絞る前の数（I2 の件数の出口） |

### 既存の部品の再利用

| 関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `visibleProjectIds` | 席・割り当ての判定の部品 | 依存のライブラリの一覧 | 使えない（無い）。作る |
| `authorize` | 認可のライブラリ | 依存のライブラリの一覧 | 使えない（無い）。見えないものを無いものと同じに返す判定を作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `visibleProjectIds` | 人・委任・ランナーの集まり | 委任した人がチームを外れた次のリクエストで集まりから消える | 読み手の失敗を投げる |
| `authorize` | 見える要素を `allow` | 見えるアイテムと見えないアイテムの混在・移行途中で名前だけ読む場合 | 見えないは 404、委任の `human_only` はリクエスト全体の 403、種類の不足は 403、メンバーの持ち主だけの操作はアイテムの 403、読み手の失敗は投げる |

## 利用量の判定

満たす決定: 決定 8・76・77・91。不変条件 I8・I15。全体の要求の受け入れ条件 S10-1

保存先は `packages/core`（`usage-limit`）。判定の関数は #2 で実装済みである。残る作業は上限額の操作と画面で、#29 が実装する。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 1 文 |
| --- | --- | --- | --- | --- |
| `judgeUsage` | `packages/core`（`usage-limit`） | 既存 | `(input: UsageInput, plan: PlanRow) => UsageVerdict` | 料金プランの値と使った量から、始めてよいか・割り当ててよいか・次の区間を起こしてよいかと理由を返す |
| `usageAddItem` | `packages/core`（`usage-limit`） | 既存 | `(current: { raw: Row; row: UsageMonthRow } \| null, team: TeamId, cost: Money, clock: Clock) => { ok: true; item: TransactItem; row: UsageMonthRow } \| { ok: false; onConflict: "state_mismatch" }` | チームの月間利用量の行へ費用を足した行全体を組む（[行の書き手の決まり](../specifications/contracts-and-core.md#行の書き手の決まり) の決定 5） |

- `judgeUsage`
  - 事前条件: `input.used` と `input.cap` は同じ形の金額（I15）
  - 事後条件: 戻り値は `allowed: true` か、`allowed: false` と理由のコード（`monthly_cap_reached`・`place_not_allowed`・`inference_not_allowed`・`concurrency_full`・`currency_mismatch`）と待てば解けるか。プランの名前で分けない
- `usageAddItem`
  - 事前条件: `current` はその月の行を強整合で読み、行のバージョンの読み手で今の形にした値（無ければ `null`）。`cost.amount_minor` は 0 以上の整数
  - 事後条件: 行が無ければ足した行の `putIfAbsent`、あれば読んだ `version` を条件にした `replaceIfVersion` で、どちらも `onConflict: "rebuild"`。通貨が違えば書き込みを組まずに `state_mismatch`。`row` は足した後の行で、使える量の判定に使う

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `judgeUsage` | 時点が「始める」 | 実行の場所と推論の手段がプランに無ければ `place_not_allowed`・`inference_not_allowed`。上限額があり使った額が上限額以上なら `monthly_cap_reached`（待っても解けない） |
| `judgeUsage` | 時点が「割り当てる」 | 同時に動くレーンの数がプランの数以上なら `concurrency_full`（待てば解ける）。上限なしの行は照合しない |
| `judgeUsage` | 時点が「区間の境」 | 使った額が上限額以上なら `monthly_cap_reached`（待てば解ける: 上限額を変えるか月が替わる） |
| `judgeUsage` | 使った額と上限額の通貨が違う | `currency_mismatch`（通さない。換算しない） |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| 料金プランの表 | 設定値（データ） | `packages/contracts/data/`（料金プラン） | 自分で設置した環境の既定は「上限なし」の行（[料金プランと月間上限額](execution.md#料金プランと月間上限額)） |
| `UsageInput`・`UsageVerdict` | 型 | `packages/core`（`usage-limit`） | 入力は時点・実行の場所・推論の手段・使った額・上限額・同時に動くレーンの数。結果は `allowed` と理由のコードと `waitable` |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 月間利用量の加算と区間の境の判定 | `db-teams` の `USAGE#<年月>` の行 | `usageAddItem` を費用の記録の追記と同じトランザクションにする。行を強整合で読んで足した行全体を、読んだ `version` を条件に書く。並んだ加算に外れたら `dispatch` が組み直す。判定は組んだ行の加算の後の値で行う | 費用の記録が冪等（区間の ID を鍵にした `putIfAbsent`）のため、同じ区間の 2 回目は加算もしない |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `judgeUsage` | 無し（呼び出し元のハンドラーが理由コードをアイテムの結果と記録に出す） | — | 料金プランの名前で分けた文 |

### 既存の部品の再利用

| 関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `judgeUsage` | 料金プラン・上限の比べの部品 | 依存のライブラリの一覧 | 使えない（無い）。作る |
| `usageAddItem` | 同上 | 同上 | 使えない（無い）。`putIfAbsent` と `replaceIfVersion` で作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `judgeUsage` | 上限の内で `allowed` | 使った額が上限額ちょうど・同時の数がちょうど・上限なしの行 | 上限額に当たる、場所と推論の手段が許されない、同時の数が満ちる、通貨の違い |
| `usageAddItem` | 読んだ行に足した行全体の `replaceIfVersion`・行の無い月の `putIfAbsent`（どちらも `rebuild`） | 金額 0。前のバージョンで書かれた行と次のバージョンで書かれた行のどちらにも足せる | 通貨の違いで書き込みを組まずに `state_mismatch` |

## 操作の記録

満たす決定: 決定 54・82・91。不変条件 I9。全体の要求の受け入れ条件 S11-2

保存先は `packages/core`（`audit`）。記録を書く関数は #2 で実装済みである。残る作業は記録の読み出しで、#11 が実装する。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 1 文 |
| --- | --- | --- | --- | --- |
| `auditItem` | `packages/core`（`audit`） | 既存 | `(entry: AuditEntry, op: OperationDef \| null, clock: Clock) => TransactItem` | 操作の記録の 1 行を、許した鍵だけを写して組む |
| `appendAudit` | `packages/core`（`audit`） | 既存 | `(db: Db, entry: AuditEntry, op: OperationDef \| null, clock: Clock) => Promise<void>` | 状態を書かないリクエスト（読む操作・拒否したリクエスト・リクエスト全体の要約）の記録を 1 行追記する |

- `auditItem`
  - 事前条件: `entry` は主体・入口・結果を持つ
  - 事後条件: 戻り値は記録の表への `putIfAbsent` の 1 件。対象の ID は `op.auditKeys` の鍵の値のうち ID の形のものだけ。本文・秘密・個人情報の値を持たない。パーティションキーは見られたプロジェクトがあればそのプロジェクト、無ければ主体。主体が `newcomer` のとき: 利用者を作るアイテム（`sessions.create` の初回）は、ハンドラーが新しく作る利用者の ID を `entry.actor` に人の主体として渡し（`dispatch` がハンドラーの結果から入れ替える）、パーティションキーもその利用者にして、利用者の行と同じトランザクションに入れる。そのリクエストの要約の行も同じ利用者の ID で書く。利用者を作らなかったアイテムとリクエスト（未確定・拒否）は、主体の種類 `newcomer` と空の ID で書き、パーティションキーは主体の無い 401 と同じにする。どちらも `CognitoLogin` の値（Cognito の `sub`・`username`・IdP の主体）を写さない（[API の文書の何を書くか](api.md#何を書くか) の主体）
- `appendAudit`
  - 事前条件: 状態の書き込みを伴うアイテムの記録には使わない（それは `auditItem` をトランザクションへ入れる）
  - 事後条件: 戻ったとき記録のテーブルに 1 行がある。書けなければ `AuditUnavailable` を投げる
  - 副作用: DynamoDB の `db-audit` への書き込み

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `appendAudit` | 書けない | 表に届かない・再試行の使い切り・表が拒否した（`SerializationException`・取り消しの理由の `ValidationError`（一時の失敗の理由が並ぶときも）など、`writeAtomically` が元の例外のまま投げる失敗もラップする） | `writeAtomically` の失敗 | 呼び出し元へ返す（`AuditUnavailable`） | 読む操作は値を返さずリクエスト全体の 503 `audit_unavailable` | 再実行できる。値は渡していない |

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `AuditEntry` | 型 | `packages/core`（`audit`） | 記録の ID・リクエストの ID・時刻・主体・委任・クライアント（委任の名前と MCP の名乗り）・入口・操作・対象の ID・プロジェクト・結果・アイテムの番号（要約のレコードは空） |
| 記録のパーティションキー | 定数（形） | `packages/core`（`audit`） | 見られたプロジェクトがあれば `PROJECT#<ID>`、プロジェクトが無くチームを対象にする操作（席・招待・チームの設定など）は `TEAM#<ID>`、どちらも無ければ主体の `USER#<ID>`、主体の無い 401 は `ANON#<UTC の年月日>`（[データの操作の記録](data.md#テーブル定義) と同じ） |
| `AUDIT_RETENTION_DAYS` | 設定値 | 設置の設定のファイル（形は `packages/contracts`） | 365 |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| アイテムの書き込みと操作の記録 | 状態のテーブルと `db-audit` | 同じ `writeAtomically` に入れる | 片方だけが書かれることは無い（I9） |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `appendAudit`・`auditItem` | 操作の記録のレコード（主体・入口・操作・許したキーの ID・結果） | `db-audit`（追記だけ、既定 1 年） | 本文・秘密・個人情報（呼び名・メール・IP アドレス・ブラウザーの名乗り） |

### 既存の部品の再利用

| 関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `auditItem` | 操作の記録の部品 | 依存のライブラリの一覧 | 使えない（無い）。作る |
| `appendAudit` | 同上 | 同上 | 使えない（無い）。`writeAtomically` を通して作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `auditItem` | 許した鍵だけを写した 1 行。`sessions.create` の初回の成功は主体が人で、作った利用者の ID とパーティションキーを持つ | 見られたプロジェクトがない・主体の無い 401 のパーティションキー。`newcomer` の拒んだアイテムは空の ID で主体の無い 401 と同じパーティションキー | 本文・秘密・メールを渡しても行に残らない。`newcomer` の Cognito の `sub`・`username`・IdP の主体が行に残らない |
| `appendAudit` | 1 行を追記する | 拒否したリクエストの行 | 書けなければ `AuditUnavailable` |

## 操作の振り分け

満たす決定: 決定 40・41・42・46・48・51・52・54・91。不変条件 I9・I12・I14

保存先は `packages/core`（`dispatch`）。HTTP のエンドポイントと共通の振り分け（`readHttpCall`・`dispatch`・`writeHttpResponse`）は #2 で実装済みである。残る作業は MCP のエンドポイントの 5 つの関数（`readMcpCall`・`createMcpHandler`・`createMcpServer`・`serveMcp`・`writeMcpResponse`）と MCP の SDK の追加で、[委任と MCP の課題（#11）](https://github.com/devbasex/nd-factory/issues/11) が `packages/core/src/dispatch/mcp.ts` に実装する。

この節の仕様では、`tools/list` は設置の段階を問わず `human_only` の操作を出さない。これは [R3 まで保留](api.md#r3-まで保留する扱い)する間の扱いである。保留を解いた後の扱いは API の設計の保留の節に従い、残る作業は [認可の節](#認可) に書いた [#182](https://github.com/devbasex/nd-factory/issues/182) で扱う。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 1 文 |
| --- | --- | --- | --- | --- |
| `readHttpCall` | `packages/core`（`dispatch`） | 既存 | `(event: HttpEvent) => OperationCall \| Problem` | HTTP のリクエストを、エンドポイントの種類・入口・操作の名前・token・アイテムの配列を持つ共通の呼び出しへ読む |
| `readMcpCall` | `packages/core`（`dispatch`） | 新設 | `(event: HttpEvent, webOrigin: string) => McpCall \| McpReply` | `/mcp` のリクエストを、SDK へ渡す前に HTTP の段で照合し、通るものを `serveMcp` が受ける形へ替える |
| `createMcpHandler` | `packages/core`（`dispatch`） | 新設 | `(ops: readonly OperationDef[]) => McpHandler` | ツールの定義と `@modelcontextprotocol/server`（決定 51・LIB40）の HTTP のハンドラーを、セッションを持たず JSON の 1 レスポンスを返す設定で 1 回だけ作る |
| `createMcpServer` | `packages/core`（`dispatch`） | 新設 | `(tools: readonly McpTool[], ctx: McpContext) => McpServer` | 1 つのリクエストのための SDK のサーバーを作り、ツール処理を、そのリクエストの主体のまま `dispatch` へつなぐ |
| `serveMcp` | `packages/core`（`dispatch`） | 新設 | `(call: McpCall, deps: McpDeps) => Promise<Response>` | `/mcp` の 1 つのリクエストを、認証 → SDK → `dispatch` を通らなかったレスポンスの記録の順で通す |
| `dispatch` | `packages/core`（`dispatch`） | 既存 | `(call: OperationCall, deps: DispatchDeps) => Promise<DispatchResult>` | 認証・形の検証・認可・冪等キー・ハンドラー・書き込み確定・操作の記録を、どのエンドポイントでも同じ順で通す |
| `writeHttpResponse` | `packages/core`（`dispatch`） | 既存 | `(result: DispatchResult) => HttpResponse` | 振り分けの結果を HTTP のレスポンスへ書く |
| `writeMcpResponse` | `packages/core`（`dispatch`） | 新設 | `(result: DispatchResult) => CallToolResult` | 振り分けの結果を、SDK が JSON-RPC のレスポンスへ書くツールの結果へ替える |

- `readHttpCall`
  - 事前条件: `event` は HTTP API のリクエストの形
  - 事後条件: 戻り値は呼び出しか、リクエスト全体のエラー（`body_not_json`・`body_not_array`・`body_empty`・`too_many_items`・`duplicate_item`・405）。HTTP のルートはスキーマの正本の HTTP のルートの表だけで引く
- `readMcpCall`
  - 事前条件: `webOrigin` は画面のオリジン
  - 事後条件: `POST` で `Origin` が合えば、Web 標準の `Request` と token を持つ `McpCall`。`Origin` の違いは 403、`GET` と `DELETE` は 405 の `McpReply`。JSON-RPC の本文は読まない（SDK が読む）
- `createMcpHandler`
  - 事前条件: `ops` はスキーマの正本にある操作表
  - 事後条件: ツールの定義は `human_only` でない操作を操作の表の順に持ち、名前・出力の形・注記はスキーマの正本から生成する。SDK に登録する入力の形は `{"items": unknown[]}` で、アイテムの数の上限 `MAX_ITEMS` だけを持ち、アイテムの形を持たない（アイテムの形の照合は `dispatch` がアイテムごとに行い、アイテムの 400 `item_invalid` を HTTP と同じに返すため。アイテムの形を SDK に渡すと、1 つのアイテムのエラーでリクエスト全体が `-32602` になる）。ハンドラーはリクエストごとに、そのリクエストの `McpContext` を `createMcpServer` へ渡してサーバーを作り、レスポンスの後にそのサーバーを閉じる。ハンドラーとツールの定義は実行環境ごとに 1 回作って使い回し、サーバーはリクエストをまたいで共有しない
- `createMcpServer`
  - 事前条件: `ctx` は `serveMcp` が決めた主体・リクエストの ID・`dispatch` を呼ぶ関数を持つ
  - 事後条件: `initialize`・`tools/list`・通知・知らない方法とツール・JSON-RPC の形式エラー・入力の外枠の形式エラー（`items` が配列でない・`MAX_ITEMS` を越える）は SDK が答える。`tools/call` は `ctx` の主体と入口「MCP」のフラグと `arguments.items` をアイテムにして `dispatch` を呼び、`ctx.dispatched` を立てる
- `serveMcp`
  - 事前条件: `call` は `readMcpCall` が通したリクエスト。`deps` は `createMcpHandler` のハンドラー・`AuthDeps`・`Db`・時計・ログを持つ
  - 事後条件: 認証は SDK へ渡す前に `authenticate`（エンドポイント `mcp`）で行い、`unauthorized` は 401、`unavailable` は 503 `unavailable` を SDK へ渡さずに返す。通れば主体を `McpContext` に入れてハンドラーへ渡す。`ctx.dispatched` が立たなかったレスポンス（`initialize`・`tools/list`・通知・知らないツール・SDK が先に拒否したリクエスト）は、SDK のレスポンスを返す前に要約のレコードを 1 件 `appendAudit` で書き、書けなければ SDK のレスポンスを捨てて 503 `audit_unavailable` を返す。`dispatch` を通ったレスポンスは `dispatch` が記録を書いたため足さない
  - 副作用: 認証の読み・`db-audit` への追記
- `dispatch`
  - 事前条件: `deps` は操作の表・ハンドラーの表・読み手・`Db`・時計・ログを持つ。`call.principal` があれば（MCP で `serveMcp` が決めた主体）認証を繰り返さずにその主体を使う
  - 事後条件: 戻り値はリクエスト全体のエラーか、リクエストと同じ数・同じ順のアイテムの結果。状態を書いたアイテムには同じトランザクションに記録のレコードがある。リクエストごとに記録の要約のレコードがある
  - 副作用: 認証と認可の読み・ハンドラーが組んだ書き込みの確定（DynamoDB）・記録の追記
- `writeHttpResponse`
  - 事後条件: アイテムの結果は 200 と配列、リクエスト全体のエラーは `application/problem+json`。どのレスポンスも `Cache-Control: no-store`。500 を返さない
- `writeMcpResponse`
  - 事後条件: アイテムの結果は `structuredContent` と同じ値の JSON の文字列の `content`。リクエスト全体のエラーは `isError: true` と problem の JSON。JSON-RPC のエンベロープと HTTP のレスポンスは SDK が組み、`McpReply` はエントリポイントが HTTP のレスポンスへそのまま書く

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `createMcpServer` | JSON-RPC の形のエラー・知らない方法・知らないツール・ツール入力の外枠の形式エラー（`items` が配列でない・`MAX_ITEMS` を越える） | 呼び出し元のエラー | SDK のリクエストの読みと、SDK に登録した入力の形の照合し | SDK が JSON-RPC のエラーを返す（形のエラーは `-32700`・`-32600`、知らない方法は `-32601`、知らないツールと入力のエラーは `-32602`）。アイテムの形はここで照合しない | JSON-RPC のエラーレスポンス。HTTP の状態は SDK の決まりに従う。`serveMcp` が要約のレコードを 1 件書く | 後始末なし。呼び出し元が直して送り直せる |
| `serveMcp` | token が無い・委任の token でない（オーガナイザーのレーンの token を除く。この token の照合は「認証」の節の残る作業）・照合に外れる | 呼び出し元のエラーか古い token（Cognito の token を `/mcp` へ送るなど） | SDK へ渡す前の `authenticate` | 呼び出し元へ返す（SDK へ渡さない） | リクエスト全体の 401 `unauthorized`。主体の無い記録のレコードを 1 件 | 後始末なし。委任の token で再実行できる |
| `serveMcp` | 認証の依存先に届かない | ネットワーク・依存先の障害 | `authenticate` の `unavailable` | 呼び出し元へ返す（SDK へ渡さない） | リクエスト全体の 503 `unavailable`。記録のレコードを試み、書けなくても 503 のまま | 再実行できる |
| `serveMcp` | `dispatch` を通らなかったレスポンスの要約のレコードを書けない | テーブルに届かない | `appendAudit` の失敗 | SDK のレスポンスを捨てて呼び出し元へ返す | リクエスト全体の 503 `audit_unavailable`（ツールの一覧などの値を返さない） | 何も書いていない。再実行できる |
| `dispatch` | リクエスト全体の形のエラー | 本文のエラー | `readHttpCall` の戻り値。MCP の入口では `arguments.items` の空と同じ対象の重なりを `dispatch` が `readHttpCall` と同じ順で照合する。同じ対象の重なりの比べる値は、操作の定義の同じ対象の決まり（`sameTarget`）で決まる（[確定仕様の「同じ対象の重なり」](../specifications/contracts-and-core.md#同じ対象の重なり)） | 呼び出し元へ返す | リクエスト全体の 400 と理由のコード（MCP では `writeMcpResponse` が `isError: true` にする）。記録のレコードを 1 件書く | 後始末なし |
| `dispatch` | アイテムの形のエラー | アイテムが操作の形に合わない | スキーマの正本の zod の検証 | 呼び出し元へ返す（アイテムごと） | アイテムの 400 `item_invalid` と `fields` | 後始末なし |
| `dispatch` | 全部か無かの操作で 1 つのアイテムが失敗 | 今回のどれかのアイテムの拒みか条件の外れか、同じキーで中身の違うアイテム（422 `idempotency_key_reused`） | アイテムの結果の集め | 呼び出し元へ返す | 失敗したアイテムはそのエラー、ほかの今回のアイテムは 409 `not_applied`。ただし、確定済みのアイテム（前のリクエストで確定したアイテムの、同じキー・同じ中身の送り直しで、済みの行の結果を返すアイテム）は、確定した結果をそのまま返す（[API の設計の「アイテムごとか、全部か無か」](api.md#本文は配列)） | 今回のアイテムは何も書かない。直して全体を送り直す |
| `dispatch` | ハンドラーの想定しない例外 | 実装の誤り・依存先の障害 | ハンドラーの呼び出しの外側 | 呼び出し元へ返す | リクエスト全体の 503 `unavailable`。リクエストの ID とともにログの error | そのアイテムの書き込みは確定していない。前のアイテムは確定済みで、冪等キーの送り直しで同じ結果が返る |
| `dispatch` | アイテムの確定の途中で記録を書けない | テーブルに届かない | `writeAtomically` の失敗 | 呼び出し元へ返す（残りのアイテムを処理しない） | リクエスト全体の 503 `audit_unavailable` | そのアイテムは書かれていない。前のアイテムは確定済みで、冪等キーで再実行できる |
| `dispatch` | 要約の記録のレコードを書けない | テーブルに届かない | `appendAudit` の失敗 | 呼び出し元へ返す | リクエスト全体の 503 `audit_unavailable`。読む操作は値を返さない | 書くアイテムはアイテムの記録のレコードとともに確定済み。冪等キーで再実行すると同じ結果が返る |
| `dispatch` | 関数の残り時間が足りない | アイテムが多い・依存先が遅い | アイテムごとの前の残り時間の照合し | 呼び出し元へ返す（残りのアイテムを処理しない） | リクエスト全体の 503 `unavailable` | 処理したアイテムは確定済み。冪等キーで再実行できる |

### 処理の手順

| 関数 | 条件の組み合わせ | 結果 |
| --- | --- | --- |
| `dispatch` | 受けた方法が `POST` でない | 405。記録のレコードを 1 件 |
| `dispatch` | `call.principal` が無く、`authenticate` が `unauthorized` か `session_ended` | リクエスト全体の 401（本文の `reason` は `authenticate` の値）。主体の無い記録の行を 1 件 |
| `dispatch` | `call.principal` が無く、`authenticate` が `unavailable` | リクエスト全体の 503 `unavailable`。記録のレコードを試み、書けなくても 503 のまま |
| `dispatch` | `call.principal` がある（MCP の `tools/call`） | `authenticate` を呼ばず、その主体で続ける。主体は同じリクエストの中で `serveMcp` が決めたもので、リクエストをまたいで保存しない |
| `dispatch` | 主体の種類がエンドポイントに合わない（例: 人の token で `/mcp`、委任の token で `/v1/runner/…`） | リクエスト全体の 401（`authenticate` が返す） |
| `dispatch` | 本文のエラー（`readHttpCall` の順: JSON でない → 配列でない → 空 → 101 個以上 → 同じ対象の重なり。同じ対象の重なりは、操作の定義の `sameTarget` が決める比べる値が同じアイテムが 2 つあること） | 最初に当たった理由でリクエスト全体の 400。どのアイテムもハンドラーを呼ばない |
| `dispatch` | 操作が `human_only`（`always`）で主体が委任 | リクエスト全体の 403 `human_only`。ハンドラーを呼ばない |
| `dispatch` | 委任の種類（`read`・`run`・`manage`）が操作のフラグより弱い | リクエスト全体の 403 `scope_insufficient` |
| `dispatch` | 上を通ったアイテムごと: 形のエラー → 見えない → `human_only` のアイテム → 役割 → 冪等キー → ハンドラー | 先に当たったものをアイテムの結果にする。見えない要素は役割を照合しない（403 で存在を明かさない） |
| `dispatch` | 冪等キーを持つ操作のアイテムのフィンガープリント | 操作の定義が `resultOnlyField` を持てば、その項目を値の有無によらず除いて作る（1 回目と結果の照会のフィンガープリントが同じになる） |
| `dispatch` | `resultOnlyField` の項目が `true` のアイテム（結果の照会） | 形と認可の判定の後に `readIdempotency` で行を読むだけで答え、`claimIdempotency` もハンドラーも呼ばない。`replay` は保存した結果、`in_progress` は 409 `in_progress`、`reused` は 422 `idempotency_key_reused`、`unknown` は 409 `result_unknown`。アイテムの記録の行は書かず、要約の行は書く。行を読めなければリクエスト全体の 503 `unavailable` |
| `dispatch` | `sessions.create` のアイテムで、`claimIdempotency` が保存済みの成功を返した | 返す前に、主体（`human` と `newcomer`）の Cognito の `sub` とセッションの識別子の取り消しの行を強整合で読む。行があれば（`expire_at` によらず）保存済みの成功を返さず、アイテムの 409 `state_mismatch`。行が無ければ保存済みの成功を返す。読めなければリクエスト全体の 503 `unavailable`。保存済みの失敗とほかの操作は読まない（[データの文書の初めてのサインインと送り直しの取り消しの照合](data.md#初めてのサインインと送り直しの取り消しの照合)） |
| `dispatch` | `logins.delete` のアイテムの「見えない」と役割 | 認可の対象はアイテムが指すログインの組の行でなく、認証した主体の利用者自身とする（利用者は自分の利用者の行を常に見られ、役割の照合は無い。`authorize` に渡す読み手は連携を解除するログインの行を引かない）。連携を解除するログインの組の行の有無は、冪等キーの照合（`claimIdempotency`）の後にハンドラーが強整合で読んで照合し、無ければアイテムの 404 `not_found`。連携の解除の確定の後は行が消えるため、行の有無を冪等キーより前に照合すると、別のログインから連携を解除してレスポンスを失った送り直しに、保存した 1 回目の成功でなく 404 を返す |
| `dispatch` | 書く操作のアイテムで、ハンドラーが書き込みを返した | 書き込み・`auditItem` のアイテムの行・`settleIdempotency` を 1 つの `writeAtomically` で確定する。主体が人（`human`）で、操作が `sessions.delete` でなければ、同じ `writeAtomically` にリクエスト元の照合の 2 件（リクエスト元の対応の行を「行があり、`user_id` が主体の利用者・`bound_auth_time` が主体の `boundAuthTime`」で照合する件と、リクエスト元のセッションの取り消しの行が無いことを照合する件。[データの文書の人の書き込みのリクエスト元の照合し](data.md#人の書き込みの要求元の照らし)）を足す。全部か無かの操作は 1 回、アイテムごとの操作はアイテムごとのトランザクションのそれぞれに足す。`sessions.create` は主体がまだ結んでいない人（`newcomer`）のときは、対応の行が無いため、取り消しの行が無いことを照合する 1 件だけを足し、既にある利用者（`human`）のときは、ハンドラーが返すのが操作の記録と冪等キーの済みの行だけの書き込みでも足す（[データの文書の人の書き込みのリクエスト元の照合し](data.md#人の書き込みの要求元の照らし)） |
| `dispatch` | リクエスト元の照合の件と同じ行をハンドラーの書き込みが指す（`logins.delete` がリクエスト元のログインそのものの連携を解除する） | 照合の件を足さず、その書き込みの条件にリクエスト元の条件を AND で足して 1 件にする（ハンドラーは自分の条件だけを書く）。取り消しの行を書くのは除いた `sessions.delete` だけのため、足すのは対応の行の条件だけ |
| `dispatch` | リクエスト元の照合の件か、リクエスト元の条件を足した件が外れた | そのアイテムを書かず、操作によらずアイテムの 409 `state_mismatch`（ハンドラーの `onConflict` の理由より先に当てる）。ほかの件の外れはその件の `onConflict` の理由。外れた件が複数あれば、リクエスト元の照合の件（リクエスト元の条件を足した件を含む）を先に当て、残りはハンドラーが書き込みに並べた件の順の最初の理由にする（`logins.delete` はログインの組の行・IdP の主体の一意の行・対応の行・利用者の行の順に並べる。[データの文書の Cognito の主体の対応の行](data.md#cognito-の主体の対応の行) の「ログインの連携を解除する」） |
| `dispatch` | 読む操作 | ハンドラーの値を集め、`appendAudit` が成功してから返す |
| `dispatch` | 全部か無かのフラグのある操作 | すべてのアイテムの書き込みを 1 つの `writeAtomically` に集め、アイテムの失敗が 1 つでもあれば確定しない |
| `readMcpCall` | `Origin` のヘッダがあり画面のオリジンでない | 403 |
| `readMcpCall` | 方法が `GET` か `DELETE` | 405（SDK へ渡さない） |
| `serveMcp` | どの方法でも、`authenticate` が主体を決める前 | SDK へ渡さない。401・503 は上の異常系のとおり |
| `createMcpServer` | 方法が `initialize` | SDK がサーバーの名前と能力（ツールだけ）を返す。`serveMcp` が要約のレコードを 1 件 |
| `createMcpServer` | 方法が `tools/list` | SDK が登録したツールの一覧（`human_only` でない操作、操作の表の順）を返す。`serveMcp` が要約のレコードを 1 件書いてから返す |
| `createMcpServer` | 方法が `tools/call` で、名前がツールの一覧に無い | SDK が JSON-RPC のエラー `-32602` を返す。`serveMcp` が要約のレコードを 1 件（操作は空） |
| `createMcpServer` | 方法が通知（`notifications/` で始まる） | SDK が 202 で本文なしを返す。`serveMcp` が要約のレコードを 1 件 |
| `createMcpServer` | 方法が `tools/call` で、名前がツールの一覧にある | `dispatch` がアイテムごとに形を照合し、HTTP と同じアイテムの結果と記録を返す。`serveMcp` は行を足さない |

ハンドラーは状態を自分で書かない。`dispatch` からアイテムを 1 つ受け、アイテムの結果と組んだ書き込みを返す。組んだ書き込みは `putIfAbsent`・`replaceIfVersion`・`deleteIfVersion`・`usageAddItem` の戻り値である。書き換えと消しは、読んだ行の `version` を条件にする（[行の書き手の決まり](../specifications/contracts-and-core.md#行の書き手の決まり)）。`onConflict: "rebuild"` の件だけが外れたときは、`dispatch` がハンドラーを呼び直して組み直す（1 つのトランザクションで `DISPATCH_REBUILD_LIMIT` 回まで。使い切ればリクエスト全体の 503 `unavailable`）。確定は `dispatch` が記録の行と冪等キーの済みの行と一緒に `writeAtomically` で行う。これで記録の無い状態の書き込み（I9）と、済みにならない冪等キーが起こらない。

- 繰り返しの終わる条件: 外への呼び出しの再試行は `ky`・AWS SDK・`p-retry` が方針のデータの回数と全体の期限で終える。`dispatch` のアイテムの繰り返しはアイテムの数（1〜100）で終わる。各アイテムの前に関数の残り時間が `DISPATCH_RESERVE_MS` を下回れば打ち切る。`claimIdempotency` の取り直しは 1 回だけ。`dispatch` の組み直しは 1 つのトランザクションで `DISPATCH_REBUILD_LIMIT` 回まで。
- 計算量の注意: `dispatch` は書くアイテムごとに 1 つのトランザクションを順に確定する（100 アイテムで 100 回）。`visibleProjectIds` はリクエストごとに 1 回だけ求め、アイテムごとに求め直さない。委任の照合と見える集まりはリクエストをまたいで保存しない（取り消しと席の変化を次のリクエストから効かせるため）。

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `OperationCall` | 型 | `packages/core`（`dispatch`） | `{ endpoint, channel: "screen" \| "api" \| "mcp" \| "runner" \| "machine" \| "github" \| "patrol" \| "db_prep", operation, token, principal?, items, requestId, mcpClientName? }`。`endpoint` はエンドポイント、`channel` は入口。人の token の入口は「画面」。`principal` は MCP で `serveMcp` が決めた主体だけが入れる |
| `McpCall`・`McpReply`・`McpHandler`・`McpTool`・`McpContext`・`McpDeps` | 型 | `packages/core`（`dispatch`） | `McpCall` は `{ request: Request, token, requestId }`（SDK へ渡す Web 標準のリクエスト）。`McpReply` は SDK へ渡さずに返す `{ status: 403 \| 405 }`。`McpHandler` は `(request: Request, ctx: McpContext) => Promise<Response>`。`McpTool` はツール名・入力の形・出力の形・注記と操作定義。`McpContext` は `{ principal, requestId, mcpClientName?, call, dispatched }`（`call` は `dispatch` を呼ぶ関数）。`McpDeps` は `McpHandler`・`AuthDeps`・`Db`・時計・ログ・`DispatchDeps`。`CallToolResult` と `McpServer` は SDK の型を使う |
| `DispatchDeps` | 型 | `packages/core`（`dispatch`） | 操作の表・ハンドラーの表・`ScopeReader`・`AuthDeps`・`Db`・時計・ログ・残り時間の読み手 |
| `DISPATCH_RESERVE_MS` | 定数 | `packages/core`（`dispatch`） | 1500（要約の記録とレスポンスに残す時間） |
| `DISPATCH_REBUILD_LIMIT` | 定数 | `packages/core`（`dispatch`） | 3（`rebuild` の件の組み直しの上限。外れは並んだ書き手の確定のときだけ起きる） |
| `MAX_ITEMS` | 定数 | `packages/contracts`（操作の規約の値） | 100。全部か無かの操作は、アイテム 1 つの書き込みの件の数から `TRANSACT_MAX_ITEMS` に収まる値を操作の定義に持つ |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `dispatch` | リクエストの終わりに 1 行（エンドポイント・入口・操作・アイテムの数・結果・状態・時間）。想定しない例外は例外の名前とリクエストの ID | info・error | アイテムの中身・token・レスポンスの値 |
| `serveMcp` | `dispatch` を通らなかったリクエストの終わりに 1 行（JSON-RPC の方法・主体の種類・状態・時間）。`dispatch` を通ったリクエストは `dispatch` の行だけ | info・error | JSON-RPC の本文・token・ツールの一覧の値 |

### 既存の部品の再利用

| 関数 | 確認した既存の部品 | 確認した手段 | 結果 |
| --- | --- | --- | --- |
| `readHttpCall` | `zod` の検証 | スキーマの正本の依存 | 使う（アイテムの形は zod で照合する）。本文の検査の順（JSON でない・配列でない・空・数の上限・重なり）と base64 の本文の読みは作る |
| `readMcpCall` | MCP の SDK（`@modelcontextprotocol/server`・LIB40） | 決定 51 | JSON-RPC の読みは SDK に任せる。`Origin` と方法の照合だけを SDK の前に作る |
| `createMcpHandler` | MCP の SDK（`@modelcontextprotocol/server`・LIB40。v1 の `@modelcontextprotocol/sdk` は採らない。LIB40 の行）の HTTP のハンドラーとリクエストごとのファクトリー | 決定 51・SDK の HTTP の案内（リクエストごとのファクトリー） | 使う（`@modelcontextprotocol/server` を足し、セッションを持たない JSON の 1 レスポンスの設定で受ける。JSON-RPC と streamable HTTP を自前で書かない）。ハンドラーとツールの定義は実行環境で使い回し、サーバーはリクエストごとにファクトリーで作る。ツールの定義を操作の表から作る部分を作る |
| `createMcpServer` | MCP の SDK の `McpServer` とツールの登録 | 決定 51 | 使う。ツールの処理を共通の `dispatch` へつなぐ部分を作る |
| `serveMcp` | MCP の SDK の認証の渡し方（ハンドラーの前で主体を決めてリクエストの文脈へ入れる） | SDK の HTTP の案内（認証の渡し方） | 使う（SDK の外で `authenticate` を呼び、決めた主体を `McpContext` で渡す）。`dispatch` を通らなかったレスポンスの記録は SDK に無いため作る |
| `dispatch` | 振り分けのライブラリ | 依存のライブラリの一覧 | 使えない（無い）。依存を注入してエントリポイントを作り、想定しない失敗を 503 にする振り分けを作る |
| `writeHttpResponse` | problem の形の部品 | 依存のライブラリの一覧 | 使えない（無い）。`content-type`・problem の形・`no-store` を組んで作る |
| `writeMcpResponse` | MCP の SDK のツールの結果の型（`CallToolResult`） | 決定 51 | 使う（JSON-RPC のエンベロープと HTTP のレスポンスは SDK が組む）。振り分けの結果をツールの結果へ替える部分を作る |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `readHttpCall` | HTTP のルートから操作の名前とアイテムを読む | アイテム 1 個と 100 個・base64 の本文 | JSON でない・配列でない・空・101 個・重なり・`POST` でない |
| `readMcpCall` | `POST` で `Origin` が合うリクエストを `McpCall` へ替える | `Origin` のヘッダが無い | `Origin` の違いは 403、`GET` と `DELETE` は 405 |
| `createMcpHandler` | ツールの一覧が操作の表の順で、`human_only` の操作が無い。2 つのリクエストが別のサーバーで処理される | 入力の形が `items` の配列と上限だけを持つ | 101 個は `-32602` |
| `createMcpServer` | `tools/call` で `dispatch` に `ctx` の主体・入口「MCP」・`arguments.items` が渡る | `arguments.items` が 1 個 | 知らないツールは `-32602`、通知は 202、形の合わないアイテムと合うアイテムの混ざりは `-32602` にならずアイテムの結果になる |
| `serveMcp` | 委任の token で `tools/list` が返り、要約のレコードが 1 件ある | `tools/call` のリクエストで要約のレコードが `dispatch` の分だけ（重ならない） | Cognito の token・token 無しは 401 で SDK を呼ばない、`authenticate` の `unavailable` は 503、要約のレコードを書けないと 503 `audit_unavailable` で一覧を返さない |
| `dispatch` | 書くアイテムごとに状態と記録が同じトランザクションで書かれる。画面と MCP から同じ操作を呼ぶと同じアイテムの結果になる | 全部か無かで 1 つだけ失敗・残り時間がちょうど予備の時間 | 401・400・403・アイテムの 404 と 409・ハンドラーの例外は 503・アイテムの記録を書けないと 503 で残りを処理しない・要約のレコードを書けないと読む値を返さない |
| `writeHttpResponse` | 200 と配列・`no-store` | リクエスト全体のエラーの problem の形 | 想定しない結果の形でも 500 にしない |
| `writeMcpResponse` | `structuredContent` と `content` が同じ値 | アイテムの結果が 1 個 | リクエスト全体のエラーは `isError: true` |

## スキーマの正本

満たす決定: 決定 47・51・55・56。不変条件 I12・I14・I15

保存先は `packages/contracts/`。操作の表の枠と共通の値の形は #2 で実装済みである。残る作業は操作ごとの項目で、下の表の課題が足す。

依存は zod を主にする（[地図](#地図) の依存の表）。操作定義の型 `OperationDef` と生成スクリプトを持つ。次の中身は、表の先が持つ。

| 中身 | 持つ先 |
| --- | --- |
| アイテムの項目・型・理由のコード | 操作ごとのスキーマの正本。受け持つ課題は [API の文書の操作の一覧](api.md#操作の一覧) の表 |
| 設定のファイルのキー | 読む構成要素ごとのキー。[AWS のスタックの環境の値の受け方](../nd-factory/detail/app-stack.md) の表 |
| 操作表の枠・サービスのテーブルの列とインデックス | #2 |

## API と MCP の関数とモジュール

満たす決定: 決定 48・78・80・89・91・97・98。不変条件 I2・I14・I19・I20・I21

保存先は `apps/api/src/entries/api-fn.ts`・`apps/api/src/modules/`、実装する課題は #4（利用者とチーム）・#5（プロジェクトとリポジトリ）・#6（実行）・#7（手元のマシン）・#8（承認・問い・通知）・#10（オーガナイザー）・#11（委任と記録の読み出し。MCP のエンドポイントの関数は [操作の振り分け](#操作の振り分け)）・#29（利用量と費用） である。

エントリポイントは [操作の振り分け](#操作の振り分け) を呼び、モジュールは操作ごとのハンドラーと [認可](#認可) へ渡す読み手を持つ。関数の粒度は各課題の詳細設計が持つ。

次の不変条件（[全体の設計](../nd-factory/design.md)）は、モジュールが守る。テストは、守る処理を実装する課題が持つ。

| 不変条件 | 守る処理 | 実装する課題 |
| --- | --- | --- |
| I19（[決定 97](../nd-factory/detail/database.md#決めたことと理由)） | 割り当てを移すときの GitHub の token の失効と、世代番号を照合した完了の記録。token を渡すときの記録と世代番号の更新 | 失効と完了の記録は #5、token を渡す側は #6 |
| I20（[決定 98](../nd-factory/detail/database.md#決めたことと理由)） | 移行中と資格情報の差し替えの保留の間は、作成と確定を同じトランザクションの照合で拒む | 移行の作成・移行中のフラグ・差し替えの保留は #5、スプリントの作成とレーンの割り当ては #6、オーガナイザーを `active` にする書き込みは #10 |
| I21（[決定 78](execution.md#決定の記録)） | 起票の直前に送信先の登録と公開範囲を読み直し、条件に外れれば作らない | #8（オーガナイザーからの依頼を受ける `issue_requests.create` は #10） |

## GitHub のサインインの仲介

満たす決定: 決定 143〜148。不変条件 I3・I16

保存先は `apps/api/src/entries/github-idp-fn.ts` と `apps/api/src/modules/github-idp/`（どちらもまだ無い）、実装する課題は [GitHub のサインインの課題（#86）](https://github.com/devbasex/nd-factory/issues/86) である。

受け持ちと合成の条件は [GitHub のサインインの仲介](../nd-factory/detail/signin.md#github-のサインインの仲介)、端点の入出力は [API の文書の仲介の端点](api.md#github-のサインインの仲介の端点)、主体と属性の対応と使った認可コードの行は [データの文書](data.md#github-の主体と属性の対応) にある。

仲介は `packages/core` と `packages/contracts` だけに依存し、GitHub の呼び出し・署名・使った認可コードの記録はポート（インタフェース）の裏に置いて、CI では差し替える。操作の表と操作の振り分けは通さない。関数の粒度は #86 の詳細設計が持つ。

## DB セットアップ関数

満たす決定: 決定 83・84・95・96。不変条件 I10・I17・I18・I22

保存先は `apps/api/src/entries/db-prep.ts`・`apps/api/src/db-prep/`、実装する課題は #13（終了記録インタフェースの本番実装は #6） である。

用意と差し替えの SQL は `SqlExecutor` のインタフェースの裏に置き、本番は Data API の実装、CI は `pg` の実装（PostgreSQL のサービスコンテナ）で同じ手順を照合する。依る先は [地図](#地図) の表と同じである。関数の粒度は #13 の詳細設計が持つ。

## 定期ジョブ・通知の送信側・テーブルの移行

満たす決定: 決定 82・88・97・98。不変条件 I18・I19・I20・I22

保存先は `apps/api/src/entries/`。テーブルの移行の関数は #2 で実装済みで、その Lambda の資源と起こし方は、最初にスキーマの版を上げる課題が足す。残る作業の担当は #6（定期ジョブのエントリポイントと予定）と #8（通知）である。

定期ジョブの処理ごとの中身は持ち主の課題（失効のやり直し #5・マシンの途切れ #7・送達のやり直し #8）が持つ。#8 の分には、事象の時刻から 60 分を過ぎても送信待ちの印（`send_pending_since`）が残る通知を、送信待ちの通知の一覧のインデックスから引き、送らずに決まっていない通知先を「失敗」にする処理が入る（決定 88）。GitHub の token の失効のやり直し（I19）と、移行中のフラグを条件がそろった後に空にする処理（I20）は #5 が持つ。通知の送信側のエントリポイントと `apps/api/src/modules/` の通知は #8 が持つ。

## 画面

満たす決定: 決定 21・28・30・39・94・140

保存先は `apps/web/`、実装する課題は #28（機能の画面）。API の中身をつなぐのは各コンテキストの課題 である。

手元のオーガナイザーの会話（R17・R2 と R14 の手元のマシンのセクション。#399〜#403。[手元のオーガナイザー](remote.md)・[画面](../nd-factory/detail/local-conversation.md#画面の置き方)）の分は、満たす決定 203・205・209・210・218・219、不変条件 I30〜I35 である。フロントエンドのパーサー（`apps/web/` か、フロントエンドが使う `packages/core` の `node:` を読まないモジュール）は、ブラウザで、チャンクを改行までつないで行にし、会話ログの行を表示単位（発言・応答・ツールの呼び出しと結果・問いなど）へ写す。本文を変えず、知らない形の行は JSON をそのまま出し、Claude Code の会話ログの形式を知るのはここ 1 か所に限る（決定 219）。関数の粒度は [#399 のフロントエンドの詳細設計](../../issues/399/design-detail-frontend.md) が持つ。

依る先は [地図](#地図) の表のとおりである。画面ごとの項目と振る舞いは [画面の設計](../nd-factory/detail/web-screens.md)、関数の粒度は各課題の詳細設計が持つ。

## ランナー

満たす決定: 決定 62・63・64・70・71。不変条件 I6・I7・I11

保存先は `apps/runner/`、実装する課題は #6 である。

API への送信は `callHttp` を通す（[外部の呼び出しと再試行](#外部の呼び出しと再試行)）。関数の粒度は #6 の詳細設計が持つ。

## nd ランタイム

満たす決定: 決定 160・162・163・165・167。不変条件 I25〜I29

保存先は `apps/nd-runtime/`、実装する課題は #7 である。

API への送信は `callHttp` を通す。守りの中身は [手元のマシンの守り](machine.md)、関数の粒度は #7 の詳細設計が持つ。

手元のオーガナイザーの会話の機能と端末キーのヘルパー（#399〜#403。[手元のオーガナイザー](remote.md)）の分は、満たす決定 200〜202・215〜217・219・220、不変条件 I30〜I35 で、実装する課題は最小構成を作る #399 である。会話の機能は、利用者の OS ユーザーとして常駐し（systemd の `--user`・launchd の LaunchAgent）、machine.md の要求の検証とハートビートを使い、共有ディレクトリの `sessions/` で知らされた会話ログを読み、256 KB までのチャンクにメタデータを付けて変えずにサーバーへ送り、起こす通知の WebSocket を張る。レーン実行の機能（#7）は、専用の OS ユーザーと rootless Podman の分離を持つ別のプロセスとして足す（決定 217）。端末キーのヘルパーは、端末キーを OS の鍵の保管庫で作り、proof に署名する（macOS は同梱する Swift の小さなヘルパーで Secure Enclave、Linux は tpm2-openssl のプロバイダか tpm2-tools）。nd ランタイムが子プロセスで呼び、ネイティブの addon を使わない（決定 200）。関数の粒度は [#399 の nd ランタイムの詳細設計](../../issues/399/design-detail-nd-runtime.md) が持つ。

## インフラと設置のコマンド

満たす決定: 決定 80・85・86・87・89・90・158。不変条件 I11

保存先は `infra/`、実装する課題は #13 である。

`packages/core` の関数を使わず、`apps/*` を import しない（[地図](#地図) の依存の表）。AWS SDK のクライアントは直に作ってよい。資源の形は [AWS のスタックの資源ごとの形](../nd-factory/detail/app-stack.md#資源ごとの形) が持つ。

## 検査

満たす決定: 決定 79・91・92。不変条件 I8・I14

保存先は `tools/`、実装する課題は #1（検査を足すのは、縛る対象を作る課題） である。

ほかの保存先のコードを文字として読む。足す検査の中身は [設計の決まりを縛る検査](../nd-factory/detail/ci.md#設計の決まりを縛る検査) が持つ。
