---
covers:
  - "packages/contracts/*"
  - "packages/contracts/data/**"
  - "packages/contracts/generated/**"
  - "packages/contracts/schema/**"
  - "packages/contracts/scripts/**"
  - "packages/contracts/*/!(ndf-run|triage|relay-rules|secret-rules|secret-sources|answerable|queue-failures|queue-order|triage-window|ndf-home|feature-flags|storage-alerts).ts"
  - "packages/contracts/src/api-env.ts"
  - "packages/contracts/src/api-timing.ts"
  - "packages/contracts/src/hook-notice.ts"
  - "packages/contracts/src/session-commands.ts"
  - "packages/contracts/src/image-lines.ts"
  - "packages/contracts/src/local-question.ts"
  - "packages/contracts/src/local-session-status.ts"
  - "packages/contracts/src/tables.ts"
  - "packages/contracts/src/web-config.ts"
  - "packages/contracts/src/operations/delegations.ts"
  - "packages/contracts/src/operations/dev-containers.ts"
  - "packages/contracts/src/operations/fields.ts"
  - "packages/contracts/src/operations/index.ts"
  - "packages/contracts/src/operations/local.ts"
  - "packages/contracts/src/operations/machine-endpoint.ts"
  - "packages/contracts/src/runtime-channel.ts"
  - "packages/contracts/src/operations/marks.ts"
  - "packages/contracts/src/operations/ndf-auths.ts"
  - "packages/contracts/src/operations/paging.ts"
  - "packages/contracts/src/operations/projects.ts"
  - "packages/contracts/src/operations/samples.ts"
  - "packages/contracts/src/operations/session-containers.ts"
  - "packages/contracts/src/operations/team-scope.ts"
  - "packages/contracts/src/operations/teams.ts"
  - "packages/contracts/src/operations/users.ts"
  - "packages/contracts/src/rows/audit.ts"
  - "packages/contracts/src/rows/common.ts"
  - "packages/contracts/src/rows/idempotency.ts"
  - "packages/contracts/src/rows/local.ts"
  - "packages/contracts/src/rows/local/*.ts"
  - "packages/contracts/src/rows/projects.ts"
  - "packages/contracts/src/rows/teams.ts"
  - "packages/contracts/src/rows/users.ts"
  - "packages/contracts/src/data.ts"
  - "packages/contracts/src/ids.ts"
  - "packages/contracts/src/operation.ts"
  - "packages/contracts/src/onboarding.ts"
  - "packages/contracts/src/client.ts"
  - "packages/contracts/src/settings.ts"
  - "packages/contracts/src/values.ts"
  - "packages/contracts/src/wording.ts"
---
# スキーマの正本（contracts）

nd-factory の部品の間でやり取りする形を、1 か所で決める。API の操作・テーブルの行・環境変数・設定のファイル・終了コードを zod で 1 度だけ書き、ほかの表現はそこから作る。フロント・API・nd ランタイム・インフラは、ここを読むことで同じ形を使う。

## モジュールの構成

| まとまり | 場所 | 責務 |
| --- | --- | --- |
| 操作の表 | `src/operations/` | 操作ごとの経路・要求と結果の形・だれが呼べるか・フロントでの扱い |
| 行とテーブル | `src/rows/`・`src/tables.ts` | テーブルの行の形と、キー・索引・期限 |
| 手元のマシンの表の行 | `src/rows/local/` | 1 つの領域を 1 つのファイルに置く。別々の領域を変える Pull Request が、同じファイルで衝突しない。`src/rows/local.ts` は並べてある領域をまとめて出すだけで、行の形を持たない。新しい領域はここにファイルを足すだけで、使う側がそのファイルから直に読む。まとめて出すファイルに 1 行ずつ足すと、そこで衝突する。領域どうしだけが使う部品は `shared.ts` に置き、まとめて出さない |
| 値の形 | `src/` の下の部品 | 日時・金額・ID・エラーの形 |
| 手元の問いの読み方 | `src/local-question.ts` | 問いの読み方と中身の要約値、問いの ID から読む開いた時刻。nd ランタイムとフロントが同じ計算を使い、同じ問いだと見分ける。選択肢の説明・見本と問いの見出しは読むが、要約値には入れない。入れると、それらを読まない版の nd ランタイムと同じ問いに違う値が出る |
| 文に添えた画像のパスの行 | `src/image-lines.ts` | 文の後ろに 1 枚 1 行で添える [画像のパスの行](machine-inputs.md#会話の文に画像を添える) の書き方と読み分け方。nd ランタイムが書き、フロントが、文と分けて読む |
| フロントから送った文の読み方 | `src/hook-notice.ts` | フロントから送った文の[頭の 1 行](machine-inputs.md#フロントから会話へ文を送る)の付け方と、会話ログの中の hook が渡した文（応答の終わりに渡した知らせの包みと、応答の途中に渡した追加の文脈の行）と頭の 1 行の読み方。付ける nd ランタイムと読む側が同じ形を使い、フロントの表示が、同じ文を人の発言とみなし、入力の出所の付いた文を人の発言から外す。入力の出所の付いた文と、nd ランタイムが組んだ文（ストレージの片付けの依頼）は、同じエージェントの文の印を付ける。付けるのは今の印だけで、読むときは前の印（「画面から」）も人の印として受ける。送った文と会話ログの文を照らす形（Claude Code が足す `\` を除く）も持ち、[渡したことの確かめ](machine-inputs.md#渡したことの確かめ)とフロントの照合が同じ形で比べる |
| 会話で使える命令 | `src/session-commands.ts` | 会話ごとの [使える命令](machine-inputs.md#一覧を送る)（Skill の名前と説明、[許す命令](machine-inputs.md#許す命令)）の形と上限と、文を許す命令として読む形と端末へ打つ 1 行の組み方。作る nd ランタイム・持つ API・候補を出すフロントが同じ形を使い、許す命令をここ 1 か所に置く。API が命令の印を付ける判断と nd ランタイムが打つ文が食い違わない |
| 中継の指示の印 | `src/relay-prompt.ts` | nd ランタイムの hook が会話ログに残す、[中継の指示の印](machine-conversations.md#中継の指示の印)の形と見分け方 |
| 今の会話の決め方 | `src/rows/local/conversations.ts` | セッションのコンテナの会話のうち、どれを [今の会話](local-conversation.md#セッションの一覧) にするか。フロントの一覧と、サーバーが仕組みの依頼を送る先が同じ決め方を使い、フロントで見ている会話と依頼の届く会話を食い違わせない |
| 許可されたドメインの形と照合 | `src/allowed-domain.ts` | 登録できるドメインの形と、リンクが[許可されたドメイン](users-and-teams.md#許可されたドメイン)に当たるかの判定。API の登録とフロントの照合が同じ形を使い、登録したのに効かないドメインを作らない |
| セッションの状態 | `src/local-session-status.ts` | [セッションの状態](machine-conversations.md#セッションの状態)の形と、使用率を注意（80% 以上）・警告（95% 以上）に分けるしきい値と、token の量の表し方（コンテキストの量と、実行のトークン量）と、コンテキストの量が NDF の判断開始の値・運用上限に達したかの判定。フロントと端末の 1 行が同じ関数を使い、同じ値に違う文字や印を付けない |
| 止めた印と止める指示 | `src/rows/local/machine-stops.ts` | [PC を休ませた](../pc-stop.md#止めた印) 印・止める途中の進み・休ませる・戻す指示の形。PC の `stop.json`・ハートビート・マシンの行が同じ形を使う |
| 文書の決まり | `src/document-outline.ts` | 目次のファイルの形・文書の大きさの上限・共有文書のパスの形。[文書ビューア](documents.md) と [`nd-doc`](session-containers.md#共有文書を出す) が同じものを使い、出せたのに開けない文書を作らない |
| バージョンの形 | `src/version.ts`・`scripts/git-version.ts` | [日付と時刻のバージョン](repository.md#バージョン) の、比べる値と見せる形の作り方と、Git の履歴からの決め方。フロント・nd ランタイム・インフラが同じ決め方を使う。履歴を読む部品は組み立てのときだけ使うので、`src/` に置かない |
| 本体とコンテナの通り道 | `src/runtime-channel.ts` | nd ランタイムの本体とコンテナの部分の、JSON-RPC 2.0 の形・名乗り・取り決めの版・[Docker の決めた操作](../runtime-split.md#docker-の決めた操作) の一覧。本体とコンテナの部分と合成が同じ値を読む |
| nd ランタイムが使える機能 | `src/operations/machine-endpoint.ts` | 要求のヘッダーで知らせる [機能の名前](runtime-update.md#使える機能の知らせ) の一覧。nd ランタイムが知らせる名前と、API が見る名前が食い違わない |
| 言い換えた前の語 | `src/wording.ts` | 利用者に見える文で使わない語と、代わりの語の一覧。フロントの文言・通知の文・nd ランタイムの出力のテストが読む（[語](web-foundation.md#語)） |
| オンボーディングのシナリオ | `src/onboarding.ts`・`data/scenarios/`・`data/onboarding-limits.json` | [シナリオの定義](../onboarding.md#シナリオの定義) の形と決まり・開始のページに並べる順（`SCENARIOS`）・どのシナリオでも同じ上限（`ONBOARDING_LIMITS`）・`requirements.md` の先頭の YAML の形と、どこまで進んだかの決め方（`onboardingStepOf`）。定義の文を利用者の言語で引く `textIn`（無ければ日本語）。[モック](../mock/onboarding/README.md) も同じファイルを読む |
| 呼び出す側 | `src/client.ts` | 操作の表から作る API のクライアント。送り方は外から差し替える |
| 書き込みの後の見本の選び方 | `src/after-pool.ts` | 書き込みの要素から、どの見本を読み出しに反映するかと、返せる成功の結果を決める。見本の送り手・フロントの[見本のデータ](web-foundation.md#見本で作り切る)・生成の検査が同じ規則を使い、検査を通った見本がフロントで当たらないことを防ぐ |
| 一覧の値 | `data/*.json` | 終了コード・配布物の一覧・[登録で選べるツール](secrets.md#登録で選べるツール) などの決まった値。読み込むときに形を照合する |
| 生成 | `scripts/`・`generated/`・`schema/` | JSON Schema・OpenAPI・MCP のツール・経路・理由のコード・見本のデータ |

## 流れ

形を変えるときは `src/` か `data/` を直し、`npm run generate` で生成物を作ってコミットする。`npm run generate:check` が作り直した結果と比べ、古ければ落とす。

```mermaid
flowchart LR
  S["操作の表・行の形<br/>zod"] --> G[generate]
  G --> O["OpenAPI・JSON Schema"]
  G --> M["MCP のツール定義"]
  G --> R["経路・理由のコード"]
  G --> D["見本のデータ"]
  S -->|型の推論| W["フロント・API・nd ランタイム"]
  O --> X["API を呼ぶ外の人"]
  R --> I["インフラの経路と許可"]
  D --> Y["見本で動くフロント"]
```

TypeScript の型は生成せず、zod の形から推論する。生成した型と形の 2 つがあると、片方だけが新しい状態が生まれるためである。

## 操作の形

操作の定義は、経路と形だけでなく、認可とフロントの扱いまで持つ。

| 持つもの | なぜ定義に持つか |
| --- | --- |
| だれが呼べるか（人だけ・委任でもよい・役割） | 認可と MCP の公開を、同じ値から決める。別の表にすると、足した操作が無防備なまま公開される |
| つながらないときの扱い | フロントが操作ごとに分岐を書かずに済む |
| 失敗の理由のコード | 呼ぶ側が文章でなくコードで分岐し、フロントが言語ごとの案内を出せる |
| 関数の時間の制限 | 冪等キーのリースの長さを同じ値から導く。別に決めると、処理中に予約が切れて 2 回実行される |
| 冪等の照合から除く項目（秘密の値・結果の照会の印） | API と見本の送り手が、同じ規則で 2 回目の要求を見分ける。秘密の値を除く理由は [冪等キー](core.md#冪等キー) にある |
| まとめて全部か、要素ごとか | 一部だけ成功してよい操作と、よくない操作を呼ぶ側に伝える |

形がまだ決まっていない操作も、印を付けて一覧に置く。形のある操作だけを置くと、機能とフロント・MCP・経路の対応の検査が、操作を足すたびに崩れる。API はその操作に 503 を返す。

形は決まっていても、API に処理がまだ無い操作もある。利用者が呼ぶものは `src/operations/index.ts` の `UNSERVED_OPERATIONS` に並べる。API のハンドラーの表はフロントから読めないので、両方が読める contracts に置く。フロントはこれを見て、呼んでも失敗する項目を [出さない](web-screens.md#今のフロントで残るもの)。処理を作った人は、この一覧から外す。

## 呼び出しの規約

API の操作はフロントに合わせて切らず、エンティティと動詞から起こす。フロント・API を直に呼ぶ人・AI が同じ操作を通るためである。

| 決まり | 理由 |
| --- | --- |
| 名前は `projects.create` の形。経路は `POST /v1/projects/create`、MCP のツールの名前は操作の名前そのもの（決定 40） | 3 つの面の対応を名前だけで検査でき、記録の名前も 1 通りになる |
| 読む操作も `POST` | 読む操作も本文に配列を持つ。`GET` にすると本文の形が 2 通りになり、query の長さで件数が縛られる |
| 経路に変数を入れず、ID は本文の要素に入れる | 要素ごとに認可を掛けられる |
| 要求も応答も配列。要求は 1〜100 件で、応答は同じ数・同じ順（I12） | 呼ぶ側が、どの要素の結果かを位置で読める |
| 版は経路の `/v1` に置く。項目を足すことだけを同じ版で行い、消す・意味を変えるときは `/v2` を並べる（決定 44） | 外のシステムと MCP のクライアントは、フロントの更新では直らない |
| 書き換える行は `version` を持ち、読んだ値と違えば 409 `version_mismatch`（決定 45） | つながらない間に溜めた操作が、新しい値を消さない。要素ごとに要るので `If-Match` は使えない |
| 応答はすべて `no-store`。`Accept-Language` を読まない | 共有のキャッシュに中身を残さない。文言はフロントの翻訳が作る |

### 本文は配列

既定では要素ごとに確定する。要素どうしで 1 つの変化になる `projects.create`（プロジェクト・主リポジトリ・割り当て）と `repositories.add`（まとめて選んだサブリポジトリ）だけを、全部か無かにする（決定 41）。すべてを全部か無かにすると、関係の無い 1 件の失敗が全部を止める。

全部か無かの操作で今回の要素が 1 つでも失敗したら、どれも確定せず、ほかの要素は 409 `not_applied` になる。ただし、前の要求で確定した要素を同じ冪等キーで送り直したものには、確定した結果を返す。ここで `not_applied` を返すと、呼ぶ側が別のキーで作り直し、2 重にできる。要素の上限は、1 つのトランザクションの 100 件に収まる値を操作の定義が持つ。件数には、呼び出し元の席とセッションの照らしも数える。

### 同じ対象の重なり

1 つの要求が同じ対象を 2 回指したら、要求全体を 400 `duplicate_item` で拒む。何を同じ対象とみなすかは操作の定義の `sameTarget` が持つ。

- 既にある行を指す書き込みは、その行を指す項目で比べる。照合の値（`version`）だけが違う 2 つも、同じ対象である
- 作成・読む操作・形の未定の操作は、冪等キーを除いた要素の全体で比べる。名前の一意などはここで見ない。書き込みの条件と規則が 2 か所になる
- ID の項目の名前から自動で導かない。席のように 2 つの ID の組で 1 つを指す操作や、ID を持たない操作では、意味と合わない。決め忘れは、モジュールの読み込みで落ちる

### エラーの形

文言を返さず、理由のコードだけを返す。言語を足すたびに API を直さずに済む。

| 種類 | 形 |
| --- | --- |
| 要求全体の失敗 | RFC 9457 の problem の形に `reason` を足す。`title` と `detail` は持たない |
| 要素の失敗 | HTTP は 200 のまま、その要素を `{"ok": false, "status", "reason"}` にする。1 回しか返せない値や、成功した作成の結果を失わない |
| 想定しない失敗 | 500 を返さず 503 `unavailable` にそろえる（決定 46）。呼ぶ側は「503 なら同じ冪等キーで送り直す、4xx なら直す」の 2 つで決められる |
| 401 | 理由を分けず `unauthorized`。例外は `session_ended` だけで、token の検証をすべて通した上で、そのセッションが断たれていると確かめたときに返す。フロントがサインアウトの確定と取り違えないためである |

利用者が次にすることが違うなら、409 の理由のコードを分ける。不変条件を破る要求は、形の誤り（400）でなく 409 で拒めるように、要求の形をゆるめておく。主リポジトリの無い `projects.create` と、主を足そうとする `repositories.add` がこれに当たる。どの操作がどのコードを返すかは操作の定義が持ち、一覧に無いコードを返すとテストが落ちる。

### 応答を読む側

フロントは、応答にある知らない項目を落として読む（`src/tolerant.ts`）。知っている項目の型が違えば、応答の全体を拒む。項目を足すことは同じ版の `/v1` で行うので、開いたままの前の版のフロントにも、知らない項目が届く。拒むと、API を変えるたびに、そのフロントが使えなくなる。

形の正本は厳しいまま（`strictObject`）にし、読むときだけ緩める。要求の検査と、API が自分の結果を確かめる検査と、生成物の検査は、余分な項目を拒む。正本を緩めると、API が出してはならない項目を付けても誰も気づかない。

### ページ送り

一覧は、続きをカーソルで渡し、全体の件数を返さない（決定 43）。今のカーソルは前のページの最後のキーで、次の要求でも認可を掛け直すので、ほかの人が使っても中身は見えない。位置の数と件数を返す形は、認可で絞る前の数を出す誤りを作りやすく、件数から存在が漏れる。数が要るフロントには、絞った後の数を返す `waiting_counts.get` を置く。

## 値の形

国や地域で読み違えない形に 1 つずつ決める（決定 47、I15）。外れた値は 400 にする。

| 値 | 形 | 理由 |
| --- | --- | --- |
| 日時 | RFC 3339 の UTC で末尾 `Z`。暦の日付だけの値は、どの時刻帯の日付かを隣の項目に持つ | 時刻帯の無い値は読む人で変わる |
| 金額 | 最小単位の整数と、ISO 4217 の英字 3 字 | 小数は、通貨ごとの桁と丸めで食い違う |
| 言語・時刻帯 | BCP 47 のタグ・IANA の名前 | 略称や時差の数では、夏時間が分からない |
| ID | `<種類のプレフィックス>_<UUIDv7>` | 取り違えを目で見分けられ、作った順に並ぶ。UUIDv4 では並べるために別の時刻が要る |
| 状態と種類 | 英小文字の識別子 | フロントの文言は翻訳が作り、外のシステムは値で比べられる |

時刻帯の名前が実在するかは、形でなく `users.update` の処理が見る。名前の列挙を生成物に持つと、Node.js の版を上げるたびに差が出る。

## 操作の表

どの操作があり、だれが呼べるかは `src/operations/` の定義が正本で、文書に一覧を写さない（決定 56）。写しは、片方だけを直したときに食い違う。定義の印が意図せず変わっていないかは、`test/fixtures/operations-table.md` の期待の表とテストが比べる。操作を足す・印を変えるときは、この表も直す。期待の表をテストの隣に置くのは、文書の書き直しで検査が壊れず、文書に一覧を持たずに済むためである。

| 検査（I14） | 落とすもの |
| --- | --- |
| フロントの呼び出し | 生成した呼び出しを通さず、`/v1/` の経路を直に書いた呼び出し |
| フロントと操作 | フロントのどこからも呼ばれない利用者向けの操作と、フロントが呼ぶのに表に無い操作 |
| MCP と操作 | 人に限る操作に、対になる読み出しのツールが無い |
| 操作と API の処理 | 処理の無い利用者向けの操作と `UNSERVED_OPERATIONS` の食い違い。書き忘れと外し忘れの両方が落ちる |
| 経路の登録 | 表に無い経路。GitHub の Webhook・サインインの仲介・MCP の端点は、操作でないので別に数える |

## 異常系

| 起きたこと | 扱い |
| --- | --- |
| 生成物が古い | `generate:check` が落とし、作り直すコマンドを示す |
| `data/*.json` の値が形に合わない | 読み込んだ時点で落ちる。誤った値のまま動かない |
| 保存済みの行が 1 つ前の版 | 読むときに今の形へ直す。それより古い版は移行が要る |
| 書き手が 1 つ前の版のままの間に、その版で表せない値（次の版で足した項目）を持つ行を書く | 書かずに落とす。値を黙って捨てた行を残さない。次の版で足した値を書く処理は、書き手を次の版に上げる反映に入れる（[行の版を上げる](database.md#行の版を上げる)）。その値を持つ行だけを次の版で書く書き手を別に置く行もある（[会話の文に添えた画像](machine-inputs.md#会話の文に画像を添える)） |
| 知らないキーのある要求 | 形の検証が拒む。書き間違いを黙って捨てない |
| 知らない項目のある応答 | フロントは、その項目を落として読む（[応答を読む側](#応答を読む側)） |

## 決めたことと理由

- **常に配列で受け渡す**。1 件用と一括用の操作を 2 つ持つと、認可と記録の道も 2 つになる。1 件は要素が 1 つの配列で足りる
- **JSON Schema に写せない検証を使わない**。zod の `refine` と `transform` は JSON Schema に出ない。使うと、公開した形では通る要求を API が拒むことになる
- **依存を zod だけにする**。フロントから反映の定義までが読むので、ここに重い依存を足すと全部に広がる
- **行は 1 つ前の版まで読む**。反映の途中では、新旧のコードが同じテーブルを読む。止めずに入れ替えるには、1 つ前だけを受ければ足りる
- **終了コードをデータで持つ**。設置のコマンド・nd ランタイム・文書の表が、同じ一覧を読む
- **使う NDF の形だけを持つ**。契約のファイルをそのまま読むと、NDF の変更のうち nd-factory に関わるものが分からない。使う形と照合すれば、壊れたものだけが見つかる
- **見本を結果の形から作り、種を操作の名前で固定する**。手で写さずに済み、作り直しても差が出ない
- **生成物の JSON の大きい値には、要素の間に空行を入れる**。漏れの検査の gitleaks は、ファイルを約 100 KB ごとに、近くの空行で区切って読む。25 KB 先までに空行が無いと数の途中で切れ、整数の上限値の後ろの 12 桁が AWS のアカウント ID として当たる。検査の規則に許可を足すと本物も見逃すので、書き出す側で避ける。16 KB を超えるオブジェクトと配列だけに入れ、空行の間を 20 KB までに収める。1 つで 20 KB を超える文字列は分けられないので、12 桁の数を含まないことをテストで確かめる。行の数で決めないのは、途中に 1 行足すだけで後ろの空行がすべて動くためである
- **フロントの呼び出しを OpenAPI から生成しない**。推論した型と生成した型の 2 通りができる。React のフックも置かない。zod だけに依る決まりが崩れる
- **OpenAPI は `zod-openapi` で組む**（決定 55）。要素の検証と同じ `z.toJSONSchema` を使うので、公開する形と検証が同じ元から出る。文書の外枠を自分で持ち続けずに済む
- **外へ働きかける操作に印（`syncOutbound`）を持つ**。確定の前に取り消せない変化を起こすので、直前の照合と送り直しの扱いがほかと違う

`ndf run` の使う形（`src/ndf-run.ts`）は [ランナー](runner.md) と [NDF の契約の照合](ndf-contract.md) が受け持つ。

## これから作るもの

- 見えるプロジェクトをまたぐ一覧では、カーソルを主体と条件に結んで暗号化し、ほかで使えば 400 にする。キーから、見えないプロジェクトの ID が読めるためである
- まだ形の決まっていない操作（起票など）の形。`generated/pending.json` の一覧には、操作の表の外に要求と応答の形を持つマシンの経路も載る
- 生成した MCP のツール定義を公開する MCP サーバー
