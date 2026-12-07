# GitHub のサインイン: GitHub と利用者プールの間に OIDC の仲介を置き、GitHub でサインインしてログインをつなげるようにする（#86）

これまで、利用者プール（Cognito）は GitHub を OIDC の IdP として直に受けられず、全体の設計が約束した GitHub でのサインインとログインのつなぎを作れなかった。この設計では、GitHub の OAuth を OIDC の形に包む小さな仲介（GitHub のサインインの仲介）を API の側の別の関数として置き、GitHub の数値の利用者 ID を主体にした ID token を KMS の鍵で署名して利用者プールへ渡す。この設計では、認可コードと access token は GitHub のものをそのまま通し、仲介が持つ状態は使った認可コードの印だけにする。採らなかった案（既存のラッパー・Dex・Auth0・GitHub を外す）は「決定の記録」に、調べた標準・製品・ライブラリは末尾の「外部の調査」にある。

## 今の姿

何が起きたか・目的・受け入れ条件は要求仕様書（[issue-86-requirements.md](./issue-86-requirements.md)。要求の正）にある。この文書は「どう解くか」と「なぜその解き方か」だけを書く。

これまでの、サインインの手段と利用者プールの関係は次のとおりである。太字の所が、この設計で埋める欠けである。

```mermaid
graph TD
    W["画面<br/>Cognito の managed login へ送る"] --> C["利用者プール（Cognito）"]
    C -->|"OIDC（Google の IdP）"| G["Google"]
    C -.->|"**OIDC の IdP が無い**"| GH["GitHub<br/>OAuth だけで ID token を出さない"]
    C --> A["API<br/>identities から idp・subject を引く"]
```

設計に要る今の構造は次のとおりである。

| 観点 | 今の構造 |
| --- | --- |
| スタック | 利用者プールに合成する IdP は Google だけで、画面のアプリのクライアントが許す IdP も Google だけである（`infra/lib/app-stack.ts` の `addLogin`）。Google の client secret は秘密の値の置き場（Secrets Manager）に置き、CloudFormation の動的参照で IdP へ渡す。どの関数も読まない（[プラットフォームの設計の決定 90](../docs/design/platform.md)） |
| 設定のファイル | `login` は `google.client_id` だけを持つ（`packages/contracts/src/settings.ts`）。GitHub のキーは無い |
| 主体の引き元 | API は利用者プールの属性 `identities` から IdP の名前と IdP の利用者の ID を引き、ログインの行の `idp`・`subject` にする（[データの設計の Cognito の主体の対応の行](../docs/design/data.md#cognito-の主体の対応の行)） |
| ログインをつなぐ流れ | 連携の認可の要求は `identity_provider` と IdP ごとの `prompt`（Google は `select_account`、GitHub は `login`）を持つ（[詳細設計の `verifyLoginToLink`](../docs/design/detail.md#認証)） |
| KMS の署名の鍵の前例 | 配布の鍵と応答の鍵は KMS の非対称の鍵で、スタックが作り、入れ替えの反映の間は新旧の 2 本を残す（[手元のマシンの設計の決定 166](../docs/design/machine.md)） |
| 開発計画 | 利用者とチームの課題（[#4](https://github.com/devbasex/nd-factory/issues/4)）は、この課題の作業 `github-idp` に依存する（[開発計画](../docs/development-plan.md)） |

## 文脈と制約

- 利用者プールが外部の OIDC の IdP に求める条件は固定である。token の端点は `client_secret_post` の認証で受け、ID token は RSA などで署名する。`jwks_uri` で `kid` を公開し、端点は HTTPS で応答は 1 MB 以下にする（STD1）。利用者プールは ID token を検証した後に、受けた access token で userInfo を GET で呼ぶ（STD1）
- GitHub は利用者向けの OAuth で ID token を出さず、発見の文書は `email` の属性と userInfo の端点を持たない（STD4）
- 秘密の値（GitHub の client secret・署名の秘密鍵）は、リポジトリ・合成したテンプレート・CI の記録・ログに置かない（[AGENTS.md](../AGENTS.md) の「秘密とインフラの値を置かない」）
- AWS の資源は反映のパイプラインか設置のコマンドでだけ変える（MVV の P1）。署名の鍵の差し替えもこの経路で行う
- CI は AWS の資格情報を持たない。利用者プール・GitHub との往復は、検証環境へ反映した後に手で確認する（要求の前提 4）
- この課題は、決めた形を API とインフラに作るところまでを行う（要求の前提 1）。画面のサインインの選択肢と自分の設定の画面のつなぐ候補は、この課題では作らず、#4 の実装が画面の設定の値 `idps` から作る（#4 の設計の決定 7）。受け入れ条件 10 のサインインの画面と、条件 13 の自分の設定の画面は、#4 の実装が満たす。これは要求の対象範囲にあった「画面に GitHub を出すこと」を #4 へ移す変更なので、要求仕様書にも変更を残し、このプロジェクトの持ち主が設計承認ゲートで承認する
- 例とテストの値は作り物（アカウント `123456789012`・リージョン `us-west-2`・接頭辞 `acme`・メール `ops@example.com`）だけを使う

## 解き方の全体像

```mermaid
graph LR
    B["ブラウザー"] -->|"1 GitHub を選ぶ"| C["利用者プール（Cognito）"]
    C -->|"2 認可へ送る"| P["GitHub のサインインの仲介<br/>API の別の関数"]
    P -->|"3 GitHub の認可へ送る"| GH["GitHub"]
    GH -->|"4 GitHub の認可コード"| C
    C -->|"5 token・userInfo"| P
    P -->|"6 コードの交換・利用者の読み"| GH
    P -->|"7 ID token に署名"| K["KMS の署名の鍵"]
```

この設計では、次の形にする。

- 利用者プールは、Google に加えて、名前 `github` の OIDC の IdP として GitHub のサインインの仲介を受ける。仲介・IdP `github`・署名の鍵は、設定のファイルに `login.github.client_id` を書いた設置にだけ合成する。`client_id` を書かない設置のサインインの手段は、今と同じく Google だけになる。`login.github` を書いて `client_id` をまだ書かない設置には、client secret を入れる先の秘密の値の入れ物 `github-oauth` だけを足す
- 仲介は、発見の文書・認可・token・userInfo・公開鍵の 5 つの端点を API の HTTP API の `/idp/github/` の下に持つ別の関数である。認可コードと access token は GitHub のものを通し、仲介は ID token への署名と属性の組み立てだけを足す。GitHub との交換に成功した認可コードは、印を `db-users` に書いて 2 回目に ID token を出さない
- ID token の主体（`sub`）は GitHub の数値の利用者 ID にし、メールアドレスとそれが検証済みかは GitHub の主のメールアドレスの値をそのまま渡す。利用者プールの `identities` には、IdP の名前 `github` と GitHub の数値の利用者 ID が入る
- 署名の鍵は KMS の非対称の鍵で、設定のファイルの `signing_keys` に並べた名前（鍵の枠）ごとに、スタックが 1 本ずつ作る。差し替えは、枠を足す・署名に使う枠を移す・古い枠を外す、の 3 回の反映で行い、その間は新旧の公開鍵を公開し続ける
- ログインをつなぐ流れで利用者プールが送る `prompt=login` を、仲介は GitHub の `prompt=select_account` に変えて渡す。これで GitHub にアカウントの選び直しの画面を出させる

## 構成要素

この設計では、次の要素を新設するか変える。表の「責務」は、この設計の後にその要素が受け持つことである。

| 要素 | 責務 |
| --- | --- |
| GitHub のサインインの仲介の処理（`apps/api/src/modules/github-idp/`。新設） | 5 つの端点の要求を検証し、GitHub への呼び出しと署名を組み立てる。GitHub の呼び出し・KMS の署名・使った認可コードの印は、型だけを持つ口（ポート）の裏に置き、テストで差し替える |
| 仲介の関数の入口（`apps/api/src/entries/github-idp-fn.ts`。新設） | 環境変数から設定（発行者の URL・GitHub の client ID・利用者プールの戻り先・鍵の枠）を読み、ポートの中身（外部の呼び出しの部品 `outbound`・KMS・DynamoDB）を渡して処理を呼ぶ |
| 使った認可コードの印の行（`packages/contracts/src/rows/users.ts`） | `db-users` の新しい行の形と鍵 |
| 設定の形（`packages/contracts/src/settings.ts`） | `login.github`（`client_id`・`signing_keys`・`active_signing_key`） |
| アプリのスタック（`infra/lib/app-stack.ts`） | `db-users` の表（`login.github` の有無によらず作る）。画面の設定の値の `login_ready` を、Google か GitHub の `client_id` があれば真にする。`login.github` があれば `github-oauth` の秘密の値の入れ物。さらに `login.github.client_id` があれば、署名の鍵の枠ごとの KMS の鍵、仲介の関数と 5 つの経路とその呼び出しの頻度の上限、利用者プールの OIDC の IdP `github`、画面のアプリのクライアントの許す IdP への追加 |
| アプリ専用の bootstrap（`infra/lib/app-bootstrap-template.ts`） | 反映の実行の方針に署名の鍵を作る許可、アプリのロールの権限の境界に `kms:Sign`・`kms:GetPublicKey` を足す。どちらも、この設置のタグの鍵に限る |
| 足りない設定の一覧（`infra/setup/missing-settings.ts`） | `login.github` があり `client_id` が無い設置へ、GitHub の OAuth App を作る手順を示す |

配置は次のとおりである。仲介は API の関数（`api-fn`）と別の関数にし、権限と同時実行の枠を分ける（決定 6）。

```mermaid
graph TD
    subgraph 利用者の端末
        BR["ブラウザー"]
    end
    subgraph アプリのスタック
        UP["利用者プール<br/>OIDC の IdP github"]
        HA["HTTP API<br/>/idp/github/*"]
        FN["仲介の関数<br/>github-idp-fn"]
        KM["KMS の鍵<br/>枠ごとに 1 本"]
        DB["db-users<br/>GHCODE# の行"]
    end
    GH["GitHub"]
    BR -->|"認可の画面遷移"| UP
    BR -->|"認可の画面遷移"| HA
    UP -->|"code と client secret・access token"| HA
    HA --> FN
    FN -->|"Sign・GetPublicKey"| KM
    FN -->|"条件付きの書き込み"| DB
    FN -->|"code の交換・/user・/user/emails"| GH
```

境界をまたぐ値は次のとおりである。GitHub の client secret は、利用者プールが token の要求の本文に載せて仲介へ送る。仲介はそれを GitHub との交換の要求にそのまま載せるだけで、保存しない。仲介の関数は秘密の値の置き場を読む権限を持たない。

## データ構造

足す行の種類は `db-users` の 1 つだけである。これまでのアプリのスタックは `db-users` の表を持たないので、この課題で表の仕様（`tables.ts`）から作る。TTL は有効にする。後に入る #4 は同じ表を使う。認可コードそのものは保存せず、SHA-256 の要約値だけを鍵にする。

```mermaid
erDiagram
    GHCODE {
        string pk "GHCODE#<認可コードの SHA-256 の 16 進>"
        string sk "GHCODE"
        string code_sha256
        string used_at
        number expire_at "TTL"
        number schema_version
    }
```

| 列 | 型 | 空にできるか | 意味 |
| --- | --- | --- | --- |
| `pk` | 文字列 | 許さない | `GHCODE#` に、利用者プールが送った認可コードの SHA-256 の 16 進をつないだ値 |
| `sk` | 文字列 | 許さない | 定数 `GHCODE` |
| `code_sha256` | 文字列（64 字の 16 進） | 許さない | 認可コードの SHA-256 の 16 進。`pk` の `GHCODE#` の後ろと同じ値で、行から鍵を組むために持つ |
| `used_at` | 文字列（ISO 8601、UTC） | 許さない | このコードの GitHub との交換に初めて成功し、印を書いた時刻 |
| `expire_at` | 数（UNIX 秒） | 許さない | TTL。`used_at` に 15 分を足した時刻。GitHub の認可コードの寿命 10 分（STD3）より長くする |
| `schema_version` | 数 | 許さない | 共通の列 |

| 機能 | GHCODE の行 |
| --- | --- |
| token の端点で認可コードを交換する | 作成（C。GitHub との交換に成功した後に、無いときだけ書く。あれば ID token を出さない） |
| ほかの端点 | — |

- 時系列の扱い: 行は書いた後に変えず、TTL で消える。使ったことの印は 15 分を過ぎれば要らない（GitHub がコードを受けない）ので、過去を残さない
- TTL の削除は遅れるため、行があれば `expire_at` によらず使用済みとして扱う
- 移行: 新しい行の種類なので、既存の行の移行は無い

## 入出力のコントラクト

仲介の端点は、`packages/contracts` の操作の表（`POST /v1/<操作>`）の外に置く。呼ぶのは利用者プールとブラウザーの画面遷移だけで、人や AI が操作として呼ぶものではないためである。API の設計（`docs/design/api.md`）に、操作の外の端点の節として書く。発行者の URL（`issuer`）は `<API の端点>/idp/github` にする。

| 端点 | 呼ぶもの | 入力 | 成功 | 失敗 |
| --- | --- | --- | --- | --- |
| `GET /idp/github/.well-known/openid-configuration` | 人が確認するとき（利用者プールは使わない。決定 6） | 無し | 200。`issuer`・4 つの端点の URL・`response_types_supported: ["code"]`・`subject_types_supported: ["public"]`・`id_token_signing_alg_values_supported: ["RS256"]`・`token_endpoint_auth_methods_supported: ["client_secret_post"]`・`claims_supported: ["sub","email","email_verified"]` | — |
| `GET /idp/github/authorize` | ブラウザー（利用者プールが送る） | `response_type`・`client_id`・`redirect_uri`・`state`・`scope`・任意の `prompt`・任意の `code_challenge` と `code_challenge_method` | 302 で `https://github.com/login/oauth/authorize` へ。`client_id`・`redirect_uri`・`state` はそのまま、`scope` は `user:email`。`prompt` に `login` か `select_account` があれば `prompt=select_account` を足す（決定 5）。`code_challenge` はあれば渡す | `client_id` が設定と違う、または `redirect_uri` が利用者プールの戻り先（`<ログインのドメイン>/oauth2/idpresponse`）と違う: 400 で止め、どこへも送らない。`response_type` が `code` でない: 戻り先へ `error=unsupported_response_type` と `state` を付けて 302 |
| `POST /idp/github/token` | 利用者プール | フォームの本文で `grant_type`・`code`・`redirect_uri`・`client_id`・`client_secret`・任意の `code_verifier` | 200 と `Cache-Control: no-store`。`access_token`（GitHub の token）・`token_type: "Bearer"`・`id_token`・`scope: "openid"` | 400 と RFC 6749 の誤りの本文。`grant_type` が違う: `unsupported_grant_type`。`client_id` が設定と違う・`client_secret` が無い・GitHub が client の認証を拒んだ: `invalid_client`。`redirect_uri` が戻り先と違う・GitHub がコードを拒んだ（使用済み・期限切れ・不正）・GitHub との交換は成功したが印の行が既にある: `invalid_grant`。GitHub か KMS か `db-users` の表に届かない: 503 と `temporarily_unavailable`。どの失敗も ID token を出さない。印の行は、GitHub との交換に成功したときだけ書く |
| `GET /idp/github/userinfo` | 利用者プール | `Authorization: Bearer <GitHub の token>` | 200。`sub`（GitHub の数値の利用者 ID の 10 進の文字列）・`email`・`email_verified`。主のメールアドレスが得られなければ `sub` と `email_verified: false` だけ | GitHub が token を拒んだ: 401 と `WWW-Authenticate: Bearer error="invalid_token"`。GitHub に届かない: 503 |
| `GET /idp/github/jwks` | 利用者プール | 無し | 200。設定の鍵の枠すべての公開鍵の JWK（`kty: "RSA"`・`use: "sig"`・`alg: "RS256"`・`kid`）。`kid` は KMS の公開鍵（DER の SubjectPublicKeyInfo）の SHA-256 を base64url にした値で、鍵の資源の ID を公開しない | KMS に届かない: 503 |

ID token は JWS の compact の形にする。ヘッダーは `alg: "RS256"`・`typ: "JWT"`・`kid`（署名に使う枠の公開鍵の指紋）である。本文は `iss`・`sub`・`aud`（GitHub の client ID）・`iat`・`exp`（`iat` の 5 分後）である。署名は KMS の `Sign`（`RSASSA_PKCS1_V1_5_SHA_256`）で作り、秘密鍵は KMS の外へ出ない。

設定のファイルには `login.github` を足す。`db-users` の表はどの設定でも合成する。ほかに合成する資源は、書いたキーで次の 3 通りになる。

| 設定 | この設計で合成するもの |
| --- | --- |
| `login.github` が無い | ログインの資源は今と同じ（Google だけ） |
| `login.github` があり、`client_id` が無い | 今の資源と、秘密の値の入れ物 `github-oauth` |
| `login.github.client_id` がある | 上に加えて、仲介の関数と経路・IdP `github`・署名の KMS の鍵 |

`login.github` に `signing_keys` か `active_signing_key` が欠ける設定は、`client_id` の有無によらず、設定の検証が拒む。キーは次のとおりである。

| キー | 型 | 必須 | 意味 |
| --- | --- | --- | --- |
| `login.github.client_id` | 文字列（1 字以上） | 任意 | GitHub の OAuth App の client ID。秘密の値の置き場へ client secret を入れた後にだけ書く。無い間は仲介・IdP・署名の鍵を合成しない |
| `login.github.signing_keys` | 文字列の配列（1〜2 個、各 `^[a-z0-9]{1,16}$`、重ならない） | `login.github` を書くときは必須 | 署名の鍵の枠の名前。枠ごとに KMS の鍵を 1 本作る |
| `login.github.active_signing_key` | 文字列 | `login.github` を書くときは必須 | 署名に使う枠。`signing_keys` のどれかでなければ設定の検証で止める |

利用者プールの OIDC の IdP `github` は次のとおりに作る。

- `client_id` は GitHub の client ID、`client_secret` は `github-oauth` の動的参照にする
- 4 つの端点の URL を明示し、発見の文書を読ませない
- 属性の対応づけは `email` → `email`・`email_verified` → `email_verified` にする
- `scope` は `openid` だけにする。GitHub へ求める範囲は仲介が決める

互換性: 既存の操作・行の形・画面の設定の値の形は変えない。画面の設定の値の `login_ready` は、この設計では GitHub の `client_id` だけを書いた設置でも真になる。設定のファイルは任意のキーを足すだけで、今の設定のファイルはそのまま通る。

## 処理の流れ

ログインをつなぐ流れで GitHub のアカウントを選び直す場合を含む、GitHub でのサインインの流れである。図の E1〜E7 は要求のドメインイベントの番号である。ただし、この設計では仲介が自分の認可コードを発行しない（決定 2）。そのため、要求の E4（コードの交換と利用者の読み）は E6 の token の端点の中で起き、E5 は利用者プールが GitHub の認可コードを受ける段になる。図は実行の時に動く要素だけを描く。設定の形・足りない設定の一覧・アプリのスタックは反映の時だけ働くので描かず、KMS の署名の鍵と `db-users` の印の行は仲介の中の手順として描く。

```mermaid
sequenceDiagram
    participant B as ブラウザー
    participant C as 利用者プール
    participant P as 仲介
    participant G as GitHub
    B->>C: E1 GitHub を選ぶ（つなぐ流れは prompt=login）
    C->>B: E2 仲介の認可へ 302
    B->>P: GET /authorize
    alt client_id か redirect_uri が違う
        P-->>B: 400（どこへも送らない）
    end
    P->>B: GitHub の認可へ 302（prompt=select_account）
    B->>G: E3 アカウントを選び、認可する
    G->>B: 利用者プールの戻り先へ 302（code・state）
    B->>C: E5 code を渡す
    C->>P: E6 POST /token
    P->>G: E4 code を交換する
    alt GitHub が拒む・届かない
        P-->>C: 400 か 503（ID token なし。印は書かない）
    end
    P->>P: GHCODE の行を無いときだけ書く
    alt 行が既にある
        P-->>C: 400 invalid_grant
    end
    P->>G: /user を読む
    alt GitHub が拒む・届かない
        P-->>C: 400 か 503（ID token なし）
    end
    P->>P: KMS で ID token に署名
    P-->>C: access_token と id_token
    C->>P: GET /jwks と GET /userinfo
    P->>G: /user と /user/emails
    P-->>C: sub・email・email_verified
    C->>C: E7 利用者を作るか更新し identities に github を書く
```

E8（画面の `sessions.create`・`logins.create` と、API が `identities` から `idp`・`subject` を引くこと）は今の設計のまま変えない。利用者が GitHub で認可を拒むと、GitHub は利用者プールの戻り先へ `error=access_denied` を返し、仲介は呼ばれない。

## 非機能の実現方式

| 大項目 | 要求の条件 | 実現方式 | 確認の方法 |
| --- | --- | --- | --- |
| 可用性 | 仲介が応答しないときも Google のサインインとサインイン済みの利用者の操作は止まらない（設計に書く） | 仲介は `api-fn` と別の関数で、同時実行の枠と権限を分ける。利用者プールが仲介を呼ぶのは GitHub を選んだサインインのときだけで、Google のサインインと、API が Cognito の token を Cognito の公開鍵で検証する経路は仲介を通らない | 合成のテストで、仲介の関数が `api-fn` と別の関数で、Google の IdP の設定が仲介の URL を持たないことを照合する。仲介の関数を手で止める確認は、反映の経路の外で資源を変えることになる（MVV の P1）ので行わない |
| 運用・保守性 | 署名の鍵の差し替えは手順書の手順で行え、反映のパイプラインか設置のコマンドの外で AWS の資源を変えない（MVV の P1） | 鍵は設定のファイルの枠ごとにスタックが作る。差し替えは設定のファイルを 3 回直して反映するだけで、KMS を手で操作しない（決定 4） | 合成のテストで、枠の数だけ鍵ができ、署名の権限が `active_signing_key` の鍵だけに付くことを照合する。手順書の手順で検証環境の鍵を差し替え、サインインが通ることを手で確認する（受け入れ条件 16） |
| セキュリティ | 受け入れ条件 3・14・15・17 を満たす。仲介のログに GitHub の token・認可コード・ID token・client secret を書かない | 認可の端点は戻り先と client ID の一致を先に照合する。token の端点は使った認可コードの印と GitHub の拒否で ID token を出さない。仲介はログの部品（`packages/core` の `log`）だけで書き、記録するのは端点の名前・結果の種類・GitHub の HTTP の状態・かかった時間だけにする。GitHub の利用者 ID とメールアドレスもログに書かない | 単体テストで、拒む条件ごとに ID token が出ないことと、ログの出力に token・コード・secret・ID token の値が現れないことを照合する。合成のテストで、テンプレートに client secret の値が無く、動的参照だけがあることを照合する。漏れの検査を通す |

## 決定の記録

### 決定 1: GitHub の利用者を引き続き受けるため、GitHub の OAuth を OIDC に包む仲介を自前で作り、API の側に置く

- **質問**: GitHub のサインインを利用者プールへ渡す受け持ちを、どの形で得るか
- **選んだ案**: 標準（OIDC Core と利用者プールの IdP の条件）に倣い、5 つの端点だけを持つ小さな仲介を自前で作り、アプリのスタックの API の関数として置く
- 採らなかった案: GitHub を外す（全体の要求 F1 と段 1 の受け入れ S8-1 を変え、GitHub だけを使う利用者が入れなくなる。仲介の費用は決定 7 のとおり小さく、外す理由にならない）
- 採らなかった案: 既存のラッパー github-cognito-openid-wrapper を使う（LIB1。署名の秘密鍵をファイルとして作り、配布するパッケージに含めるので、鍵が合成の出力に入る。鍵の差し替えを持たない。ID token に `sub` を入れない。SAM の別のスタックで設置する形で、設置のコマンドの経路に乗らない。最後のリリースは 2024-11-17）
- 採らなかった案: Dex を置く（LIB2。常駐のサーバーと、署名の鍵と状態を置く保存先（etcd・Kubernetes・SQL）が要り、費用と運用が増える。MVV の Value 6）
- 採らなかった案: 汎用の OIDC の提供者のライブラリ oidc-provider を使う（LIB3。本番では状態を外の保存先に置くアダプタが要り、認可コードと token を自分で発行して持つ形になる。この用途では GitHub の認可コードを通せばよく、部品が用途より大きい）
- 採らなかった案: Auth0 などの外部のサービスを間に置く（PRD1。設置する人ごとにサービスの契約と別の秘密の値が要り、自分の AWS だけで立つ形にならない）
- **代償**: 認証の部品を自前で保守する。OIDC の端点の振る舞いは、単体テストと検証環境の手の確認で守る
- 作り方: 自前で作る・標準に倣う
- 比べた候補: STD1 / STD6 / LIB1 / LIB2 / LIB3 / PRD1
- 根拠: Value 15・Value 6・Value 17（MVV バージョン 4）。STD1・LIB1。項目の内容は、Value 15 が「車輪の再発明をしない」、Value 6 が「自前の構成で、誰でも安く設置できる」、Value 17 が「目先の手間より、長く良い形を選ぶ」

### 決定 2: 仲介の持つ状態と秘密を減らすため、GitHub の認可コードと access token をそのまま通し、使った認可コードの印だけを持つ

- **質問**: 仲介が自分の認可コードと access token を発行して保存するか、GitHub のものを通すか
- **選んだ案**: GitHub の OAuth App の戻り先を利用者プールの戻り先にし、GitHub の認可コードを利用者プールへ直に返させる。token の端点は、利用者プールから受けた client ID と client secret で GitHub のコードを交換し、GitHub の access token を返す。認可コードの期限とクライアントの認証は GitHub が照合する。認可コードの 2 回目の交換は、仲介も `GHCODE#` の行で拒む。印の行は、GitHub との交換に成功した後に条件つきで書く。GitHub はそれまでにクライアントの認証と認可コードを照合しているので、偽の `client_secret` を付けた呼び出しは行を書けない
- 採らなかった案: GitHub との交換の前に印の行を書く（`client_id` は公開の値である。そのため、認可コードを知った第三者が偽の `client_secret` で呼ぶと、正規の利用者プールの交換が `invalid_grant` になる。認証の無い呼び出しの数だけ行が増え、GitHub の一時的な 503 でも印が残る）
- 採らなかった案: 仲介が自分の認可コード・access token・client secret を持つ（GitHub の client secret を、仲介の関数が秘密の値の置き場から読むことになる。認可の途中の状態の行と、利用者プールに渡す別の秘密も増える）
- 採らなかった案: 使った認可コードの照合を GitHub だけに任せる（GitHub の文書で認可コードが 1 回だけ使えることを確認できなかった。「外部の調査」の「確認できなかったこと」）
- **代償**: 期限切れとクライアントの認証の拒否は GitHub の応答に依る。単体テストは GitHub の応答を差し替えて、拒否のときに ID token を出さないことを示す。仲介は認可の要求の `nonce` を token の応答へ運べない（「未確認のまま残ること」）
- 作り方: 自前で作る・標準に倣う
- 比べた候補: STD1 / STD3 / LIB1 / LIB3
- 根拠: Value 10・Value 7（MVV バージョン 4）。STD3。項目の内容は、Value 10 が「正しいデータ構造から作る」、Value 7 が「公開を前提に、値を置かない」

### 決定 3: login を変えても同じ利用者として入れるよう、主体を GitHub の数値の利用者 ID にし、メールアドレスは主のアドレスと GitHub の検証済みの値をそのまま渡す

- **質問**: ID token の `sub` と、利用者プールへ渡すメールアドレスを、GitHub の何から取るか
- **選んだ案**: `sub` は `GET /user` の `id`（数値）の 10 進の文字列にする。メールアドレスは `GET /user/emails` のうち `primary` が真のものとし、`email_verified` は GitHub の `verified` をそのまま渡す。主のアドレスが無ければメールアドレスを渡さず、`email_verified: false` を渡す（利用者プールは送られない属性を消さないため、以前の「検証済み」を打ち消す）。GitHub へ求める範囲は `user:email` だけにする。主のアドレスが未検証でも、そのまま `email_verified` を偽にして渡す。#4 の招待の照合は `email_verified` が真のログインだけを見るので、未検証のアドレスが検証済みとして使われることはない
- 採らなかった案: `login`（ユーザー名）を主体にする（利用者が変えられ、変えた後に別の利用者になる）
- 採らなかった案: `node_id` を主体にする（GitHub のグローバル ID（`node_id`）の形式は移行の途中にあり、同じ利用者の値が変わり得る。数値の `id` は REST の利用者の値として文書にある）
- 採らなかった案: `GET /user` の公開のメールアドレスを使う（利用者が非公開にすると空になり、検証済みかの値を持たない）
- 採らなかった案: 主のアドレスが未検証なら別の検証済みのアドレスを渡す（ログインをつなぐ流れの確認の画面は、メールアドレスをアカウントの表示の名前として出し、利用者はそれでアカウントを見分ける。[詳細設計の `verifyLoginToLink`](../docs/design/detail.md#認証)。そのため本人が GitHub で主に指定したアドレスを表示し、別の検証済みのアドレスへの置き換えは行わない）
- **代償**: 主のアドレスを未検証のままにしている利用者は、#4 の招待を受けられない
- 根拠: Value 9（MVV バージョン 4）。STD5・STD6。項目の内容は、Value 9 が「プロジェクトは割り当てられたチームにだけ見せる」

### 決定 4: 秘密鍵を誰も取り出せないよう、署名の鍵を KMS の非対称の鍵にし、設定のファイルの枠ごとにスタックが作る

- **質問**: ID token の署名の鍵をどこに置き、どう差し替えるか
- **選んだ案**: 鍵は KMS の `RSA_2048`・`SIGN_VERIFY` の鍵にし、設定のファイルの `login.github.signing_keys` の枠ごとにアプリのスタックが 1 本作る。仲介の関数には、`active_signing_key` の鍵の `kms:Sign` と、すべての枠の鍵の `kms:GetPublicKey` だけを許す。公開鍵の端点はすべての枠の公開鍵を返す。差し替えは次の 3 回の反映で行う。
  1. 新しい枠を `signing_keys` に足して反映する（公開鍵が 2 つになる）
  2. 1 時間以上おいて `active_signing_key` を新しい枠にして反映する。待つのは、利用者プールが新しい公開鍵を読み直す前に新しい鍵で署名すると、利用者プールが署名を検証できずにサインインが失敗するためである（1 時間で足りるかは未確認。「未確認のまま残ること」）
  3. ID token の寿命（5 分）より長くおいて古い枠を外して反映する（古い鍵は KMS の削除の予約に入る）

  どの段でも、利用者プールが受ける ID token の `kid` の公開鍵は公開されているので、差し替えの間もサインインは通る
- 採らなかった案: 秘密鍵を秘密の値の置き場に置く（鍵を作る人と関数のメモリを鍵が通り、取り出せる。秘密の値の置き場に鍵 1 本を置く費用は 0.40 ドルで安いが、手元のマシンの設計の決定 166 と同じ理由で採らない）
- 採らなかった案: 合成のときに鍵を作って関数に束ねる（鍵が合成の出力に入る。LIB1 の形）
- 採らなかった案: HMAC で client secret を鍵にして署名する（利用者プールの条件は `jwks_uri` で `kid` を公開することを求め、共有の鍵は公開できない。差し替えが GitHub の client secret の作り直しと結び付く）
- 採らなかった案: KMS の自動の鍵の回しを使う（非対称の鍵は自動の回しに対応しない。LIB4）
- **代償**: 鍵 1 本に月 1 ドル（差し替えの間は 2 本）と、署名の要求ごとの費用がかかる。差し替えに 3 回の反映が要る
- 作り方: ライブラリやサービスを使う
- 比べた候補: LIB4 / LIB1 / STD6
- 根拠: Value 7・P1（MVV バージョン 4）。STD6・LIB4。項目の内容は、Value 7 が「公開を前提に、値を置かない」、P1 が「反映の経路の外で AWS の資源を変えるには人の承認が要る」

### 決定 5: ログインをつなぐ流れで別の GitHub のアカウントを選べるよう、利用者プールが送る `prompt` の `login` と `select_account` を GitHub の `prompt=select_account` に変える

- **質問**: GitHub の側の既存のサインインを使わずに、別のアカウントを選ばせるにはどうするか
- **選んだ案**: 利用者プールは `none` 以外の `prompt` を IdP へ渡す（STD2）。仲介の認可の端点は、受けた `prompt` に `login` か `select_account` があれば GitHub の認可へ `prompt=select_account` を付け、無ければ付けない。GitHub はこの値でアカウントの選びの画面を必ず出す（STD3）。つなぐ流れの `prompt` の設定の値（GitHub は `login`）は変えない。`prompt=login` を受けた利用者プールも、自分の既存のセッションを使わずに利用者を IdP へ送る（STD2）。`already_linked` の後の選び直しも、画面がつなぐ流れを始め直すので同じ `prompt` を通る
- 採らなかった案: いつも `prompt=select_account` を付ける（通常のサインインでも毎回アカウントの選びの画面が出て、手数が増える。MVV の Value 1）
- 採らなかった案: GitHub の `login` の引数でアカウントを示す（つなぐアカウントは GitHub の選びの画面で初めて決まり、仲介は認可の要求を作る時点でその名前を持たない）
- **代償**: GitHub は再認証を求める `prompt=login` を持たないので、GitHub にサインイン済みの利用者にサインインのやり直しは求めない。選びの画面で今のアカウントを選べば、今のアカウントが返る（#4 の `already_linked` が拒む）
- 根拠: Value 1・Value 9（MVV バージョン 4）。STD2・STD3・STD6。項目の内容は、Value 1 が「操作を速く分かりやすく」、Value 9 が「プロジェクトは割り当てられたチームにだけ見せる」

### 決定 6: Google のサインインと API を仲介の障害から切り離すため、仲介を API の HTTP API の下の別の関数にし、利用者プールへ端点を明示して渡す

- **質問**: 仲介をどの実行の単位に置き、利用者プールへどう端点を教えるか
- **選んだ案**: 仲介は `api-fn` と別の関数（`github-idp-fn`）にし、同じ HTTP API の `/idp/github/` の下の 5 つの経路につなぐ。この 5 つの経路には、利用者の token を確かめる認可を付けない。認証の無い呼び出しで費用と GitHub への呼び出しが増え続けないよう、5 つの経路のそれぞれに API Gateway のスロットル（毎秒 5 要求、バースト 10）を掛ける。超えた要求には API Gateway が 429 を返し、仲介の関数を起こさない。利用者プールの IdP には 4 つの端点の URL を明示し、作るときに発見の文書を読ませない。仲介の関数と経路の作成の後に IdP を作るよう、スタックで依存を張る
- 採らなかった案: `api-fn` の中に置く（KMS の署名の権限が API の関数に付き、同時実行の枠を API の操作と取り合う）
- 採らなかった案: 関数の URL か別の HTTP API に置く（発行者の URL が API の端点と別になり、設定の値と画面の配信の許す送り先が増える）
- 採らなかった案: 利用者プールに発見の文書を読ませる（IdP を作る時点で経路が反映済みである必要があり、反映の順に依る）
- **代償**: 関数が 1 本増える。発見の文書は利用者プールが使わず、人の確認と標準への準拠のためだけに置く。スロットルの枠はすべての呼び出し元で共有するので、大量の呼び出しを受けている間は GitHub のサインインが 429 で失敗し得る（Google のサインインは影響を受けない）。上限を超えて GitHub のサインインが重なる設置では、値の見直しが要る
- 根拠: Value 6・Value 11（MVV バージョン 4）。STD1・LIB5。項目の内容は、Value 6 が「自前の構成で、誰でも安く設置できる」、Value 11 が「責務の分かれた設計にする」

### 決定 7: 費用の増え方を設置する人が読めるよう、仲介で増える運用の費用と依存するサービスを見込みに足す

- **質問**: 仲介を置くと、月の費用と依存がどれだけ増えるか
- **選んだ案**: 見込みは次のとおりとし、プラットフォームの設計の費用の見込みに行を足す。
  - KMS の鍵は 1 本で月 1 ドル（差し替えの間は 2 本で 2 ドル）
  - 署名は GitHub のサインイン 1 回に 1 回で、非対称の鍵の要求は無料の枠に入らない（単価は手元のマシンの設計の見込みの 1 万回 0.15 ドルを使う）
  - 利用者プールの料金では、OIDC の IdP から入る利用者は月 50 人まで無料である。それを超えた月の利用者 1 人に 0.015 ドルがかかる（Google から入る利用者の無料の枠 1 万人とは別。LIB6）
  - 関数・HTTP API・`db-users` の書き込みは、GitHub のサインインの回数に比例する分は無料の枠か月 0.01 ドル未満に収まる。認証の無い呼び出しを受けると関数と HTTP API の費用が増え、その上限は決定 6 のスロットルで決まる
  - 依存するサービスは、GitHub（OAuth と REST の API）・KMS・Lambda・API Gateway・DynamoDB・利用者プールの OIDC の連携である
- 採らなかった案: 費用の見込みに載せない（GitHub の利用者が 50 人を超えると利用者プールの費用が Google と違う単価で増え、設置する人が予想できない）
- **代償**: 月の費用は GitHub から入る利用者の数に比例して増える
- 根拠: Value 6（MVV バージョン 4）。LIB4・LIB6。項目の内容は、Value 6 が「自前の構成で、誰でも安く設置できる」

### 決定 8: #4 の GitHub の受け入れ条件を分けずに閉じられるよう、この課題を #4 の実装より先に入れる

- **質問**: 仲介が決まるまでの GitHub の扱いを、#4 とどう並べるか
- **選んだ案**: 開発計画の依存（#4 は作業 `github-idp` に依存する）のとおり、この課題の実装を #4 の実装より先に反映する。#4 は Google と GitHub の両方で受け入れ条件 2・52・55 を満たし、Google だけで閉じる分け方をしない。#4 の画面の設定の値 `idps` は、この設計の `login.github.client_id` の有無から `github` を足す
- 採らなかった案: #4 を Google だけで先に閉じる（GitHub の部分の受け入れ条件を別の課題へ移すことになり、要求の F1 の受け入れが二重に管理される）
- **代償**: この課題の受け入れ条件 10・12・13 は `sessions.create` と自分の設定の画面（#4）を使うので、#4 の実装を検証環境へ反映した後に手で確認する（「影響と危険」）
- 根拠: Value 13（MVV バージョン 4）。項目の内容は、Value 13 が「重複と冗長を作らない」

## 影響と危険

- **働く範囲**: このリポジトリの API・インフラ・全体の設計と運用の文書。自分で設置する人には、`login.github.client_id` を書いた設置にだけ、仲介の関数・経路・KMS の鍵・OIDC の IdP が入る。`login.github` を書いて `client_id` を書かない設置に入るのは、秘密の値の入れ物 `github-oauth` だけである。`login.github` を書かない設置のログインの資源は変わらない。どの設置にも、空の `db-users` の表が増える
- **プロジェクトごとに違うもの**: GitHub の client ID と鍵の枠の名前は設定のファイルで受ける。client secret は秘密の値の置き場 `<prefix>/<environment>/github-oauth` から受ける。発行者の URL と利用者プールの戻り先は、スタックが API の端点とログインのドメインから作る
- **当たるモード**: GitHub を選んだサインインと、GitHub のログインをつなぐ流れ

| 壊れうる箇所・重なる変更 | 扱い |
| --- | --- |
| #4 の実装（`apps/api/src/modules/users/`・`packages/contracts/src/web-config.ts`・`infra/lib/app-stack.ts`） | `infra/lib/app-stack.ts` を両方が触る。この課題を先に入れ（決定 8）、#4 は `addLogin` に足された GitHub の IdP を前提にして `idps` を作る |
| 受け入れ条件 10・12・13 の確認の時期 | #4 の `sessions.create` と自分の設定の画面が要るので、#4 の実装を反映した後に、実際の GitHub のアカウント 2 つで手で確認する。条件 11 と 16 は、この課題の反映の後に、今の画面の managed login から GitHub でサインインして確認できる |
| 自分の設定の画面のつなぐ候補（`apps/web/src/screens/me.tsx`） | これまで GitHub を常に候補に出していた。候補を `idps` から作るのは #4 の設計の決定 7 で、この課題では画面を触らない |
| 反映の権限 | これまでのアプリ専用の bootstrap は KMS の鍵を扱えない。この変更が `develop` に入る前に、bootstrap とパイプラインのスタックを更新する（[手順書](../docs/operations/pipeline-approval.md#bootstrap-を作る版を上げる)。順序は[実装計画](./issue-86-plan.md) の Task 11） |
| 利用者プールの IdP の作り直し | 既存の設置へ IdP `github` を足すだけで、Google の IdP とアプリのクライアントの ID は変わらない。アプリのクライアントの許す IdP の一覧が変わるだけである |
| Lambda の起動の遅れ | 利用者プールが token の端点の応答を待つ時間には上限がある（STD2 の誤りの例。値は未確認）。仲介の関数は依存を少なくし、起動を軽く保つ（「未確認のまま残ること」） |

## 用語

| 用語 | 意味 | 用語集への反映 |
| --- | --- | --- |
| GitHub のサインインの仲介 | GitHub の OAuth を OIDC の IdP の形に包み、利用者プールへ GitHub のサインインを渡す API の側の関数。GitHub の認可コードと access token を通し、ID token への署名と属性の組み立てだけを足す | 追加（`identity`） |
| 仲介の署名の鍵 | GitHub のサインインの仲介が ID token に署名する KMS の非対称の鍵。設定のファイルの枠ごとにスタックが作り、秘密鍵は KMS の外へ出ない | 追加（`identity`） |

## テスト設計

| 受け入れ条件・不変条件 | どの振る舞いで縛るか | どう壊したら落ちるべきか |
| --- | --- | --- |
| 1〜9 | 全体の設計（platform.md・data.md・detail.md・api.md・overview.md）の変更だけを載せた Pull Request を実装より先に出し、その差分を読み、仲介の受け持ち・主体・メールアドレス・鍵と差し替え・選び直し・未確認の行の置き換え・採らなかった案・費用・未決の行が書かれていることを判定する | どれかの記述を欠くと、設計の Pull Request の差分の判定で落ちる |
| 2・11 | token の端点が返す ID token と userInfo の `sub` が、差し替えた GitHub の `/user` の `id` の 10 進の文字列で、`login` を含まない | `sub` を `login` か `node_id` から作るように壊すと落ちる |
| 3 | 主のアドレスが未検証の GitHub の応答で、userInfo の `email_verified` が偽になる。主のアドレスが無い応答では `email` を返さず、`email_verified` が偽になる | 検証済みの値を常に真にするか、別の検証済みのアドレスを選ぶように壊すと落ちる |
| 4・16 | 合成のテストで、`signing_keys` の枠の数だけ KMS の鍵ができ、`kms:Sign` が `active_signing_key` の鍵だけに付き、`kms:GetPublicKey` がすべての枠に付く。単体テストで、公開鍵の端点が枠すべての公開鍵を返し、ID token の `kid` がその 1 つに当たる | 署名の権限をすべての枠へ付けるか、公開鍵を署名に使う枠だけにするように壊すと落ちる |
| 5・13 | 認可の端点が、`prompt=login` か `prompt=select_account` の要求で GitHub へ `prompt=select_account` を付け、`prompt` の無い要求では付けない | `prompt` を捨てるか、常に付けるように壊すと落ちる |
| 14 | 認可の端点が、`redirect_uri` が利用者プールの戻り先と違う要求と、`client_id` が設定と違う要求に 400 を返し、どこへも 302 しない | 戻り先の照合を外すか、前方一致にするように壊すと落ちる |
| 15 | token の端点が、`client_id` の違い・`client_secret` の欠け・GitHub の client の認証の拒否・GitHub の期限切れの拒否のそれぞれで、ID token を含まない 400 を返す。GitHub が 2 回目の交換に成功を返しても、`GHCODE#` の行が既にあれば ID token を含まない 400 を返す。GitHub が拒むか届かないときは、`GHCODE#` の行を書かない | 印の行の条件付きの書き込みを外すか、GitHub との交換の前に印を書くか、GitHub の応答の `error` を見落とすように壊すと落ちる |
| 17 | 合成のテストで、テンプレートの IdP `github` の client secret が `{{resolve:secretsmanager:...}}` の動的参照で、仲介の関数の権限に `secretsmanager:GetSecretValue` が無い。単体テストで、ログの出力に token・認可コード・client secret・ID token の値が現れない | secret を文字のまま渡すか、ログに要求の本文を書くように壊すと落ちる |
| 18 | `login.github` の無い設定で合成すると、今と同じく Google の IdP だけで、`github-oauth`・仲介の関数・経路・KMS の鍵が無い（`infra/test/app-stack-login.test.ts` の今の照合を保つ）。`login.github` があり `client_id` が無い設定で合成すると、`github-oauth` はあるが、IdP `github`・仲介の関数・経路・KMS の鍵が無い | `client_id` の有無によらず仲介を合成するように壊すと落ちる |
| 15（印の保存先） | 合成のテストで、`db-users` の表があり、TTL が `expire_at` で有効である | 表を作らないか、TTL を外すと落ちる |
| 10（GitHub だけの設置） | 合成のテストで、GitHub の `client_id` だけを書いた設定の画面の設定の値の `login_ready` が真である | `login_ready` を Google の `client_id` だけで決めると落ちる |
| 4（反映の権限） | 単体テストで、実行の方針がこの設置のタグの鍵の作成を許し、権限の境界がその鍵の `kms:Sign`・`kms:GetPublicKey` を許す | 方針か境界の KMS の許可を外すと落ちる |
| 19 | Google の IdP・アプリのクライアント・`packages/core/test/auth.test.ts` の今の照合が通る | Google の IdP の設定を変えると落ちる |
| 10・12・13 | 検証環境で手で確認する（#4 の実装の反映の後。「影響と危険」） | — |
| 20・21 | GitHub を外す案を採らない（決定 1）ので当てない | — |
| 22 | `npm run check` と `npm run e2e` が通る | — |
| 認証の無い呼び出しの上限（決定 6） | 合成のテストで、仲介の 5 つの経路のそれぞれにスロットル（毎秒 5 要求、バースト 10）が付く | 経路のスロットルを外すと落ちる |
| 非機能の可用性 | 合成のテストで、仲介が `api-fn` と別の関数で、Google の IdP が仲介の URL を持たない | 仲介の経路を `api-fn` へつなぐと落ちる |
| 設定の検証 | `active_signing_key` が `signing_keys` に無い設定、枠が 0 個か 3 個以上の設定、同じ名前の枠を持つ設定、`client_id` はあるが `signing_keys` が無い設定を、設定の検証が拒む | 検証を外すと落ちる |

## 設計の結果

| 課題 | 扱い | 統合先 | 触るファイル |
| --- | --- | --- | --- |
| #86 | 実装する | — | `docs/design/platform.md`、`docs/design/data.md`、`docs/design/detail.md`、`docs/design/api.md`、`docs/design/overview.md`、`docs/operations/idp-and-apps.md`、`docs/operations/settings.md`、`packages/contracts/src/settings.ts`、`packages/contracts/schema/settings.schema.json`、`infra/settings.example.json`、`packages/contracts/src/rows/users.ts`、`packages/contracts/src/tables.ts`、`packages/contracts/test/fixtures/rows.ts`、`packages/contracts/test/settings.test.ts`、`apps/api/src/modules/github-idp/`、`apps/api/src/entries/github-idp-fn.ts`、`apps/api/test/github-idp.test.ts`、`apps/api/package.json`、`package-lock.json`、`infra/lib/app-stack.ts`、`infra/lib/app-bootstrap-template.ts`、`infra/lib/naming.ts`、`infra/setup/missing-settings.ts`、`infra/test/app-stack-login.test.ts`、`infra/test/app-stack.test.ts`、`infra/test/app-bootstrap-template.test.ts`、`docs/specifications/deploy-pipeline.md`、`infra/test/naming.test.ts`、`infra/test/missing-settings.test.ts` |

`docs/design/` の 5 本は承認済みの設計を広げるので、設計の変更だけの Pull Request にし、実装より先に承認を受ける。

詳細設計書は [issue-86-design-detail.md](./issue-86-design-detail.md) にある。新設するコードの関数が 2 つ以上あり、既存のコードの関数のシグネチャも変えるため、別ファイルにする。

## 人へ残す判断

| 判断 | 当たるレッドライン | なぜ当たるか |
| --- | --- | --- |
| GitHub のサインインの仲介を足すか | C1 / C2 | 仲介は GitHub の client secret を通し、ID token を署名する鍵を使って誰がサインインできるかを決める認証の部品なので、C1（秘密に触れる）と C2（認証を変える）に当たるため、このプロジェクトの持ち主が設計承認ゲートで決める |

あわせて、画面に GitHub を出すことを #4 へ移す要求の対象範囲の変更（「文脈と制約」）も、このプロジェクトの持ち主が同じ設計承認ゲートで承認する。

## 未確認のまま残ること

| 項目 | 内容 |
| --- | --- |
| 利用者プールが仲介へ `nonce` を送って照合するか | 利用者プールの文書は ID token の `iss`・`aud`・`exp` の照合だけを挙げる（STD1）。状態を持たない LIB1 は `nonce` を扱わずに利用者プールと使われている。検証環境で GitHub のサインインが通ることで分かる（受け入れ条件 10・11 の確認） |
| 利用者プールが token と userInfo の端点を待つ時間 | 時間を越えると利用者プールは誤りを返す（STD2）が、値は文書に無い。検証環境で、関数の起動の直後のサインインが通るかを測って分かる |
| GitHub のアカウントの選びの画面の中身 | `prompt=select_account` で選びの画面が出る（STD3）が、サインインしているアカウントが 1 つのときに別のアカウントを足す操作が出るかは試していない。受け入れ条件 13 の確認で分かる |
| GitHub が使った認可コードを拒むか | OAuth 2.0（RFC 6749）は 2 回目の使用を拒むことを求めるが、GitHub の文書では確認していない。仲介は印の行で拒むので、結果は変わらない |
| GitHub がクライアントの認証を拒んだときに認可コードを使用済みにするか | 使用済みにするなら、認可コードを知った第三者が偽の `client_secret` で呼ぶと、仲介が印を書かなくても正規の交換が失敗する。GitHub の文書では確認していない。検証環境で、偽の `client_secret` の呼び出しの後に同じ認可コードの交換が通るかを試すと分かる |
| 利用者プールが公開鍵を読み直すまでの時間 | 鍵の差し替え（決定 4）の 2 段目の「1 時間以上」を裏付ける値は、利用者プールの文書で確認していない。知らない `kid` の ID token を受けたときに利用者プールが `jwks_uri` を読み直すかも未確認である。受け入れ条件 16 の確認で、手順どおりの差し替えの後にサインインが通るかを見て分かる |
| 利用者プールの refresh token の更新が IdP を呼ぶか | 呼ばなければ、仲介の障害の間も GitHub でサインインした利用者のセッションは続く。Google でサインインした利用者は仲介を通らないので、どちらでも影響を受けない。仲介の関数を手で止めて試すことは MVV の P1 に当たるので行わず、仲介の関数の誤りの記録と、GitHub でサインインした利用者のセッションが仲介の障害の間に切れたかで分かる |

## 外部の調査

| 種類 | 調べるか | 理由 |
| --- | --- | --- |
| 標準・仕様 | 調べる | 利用者プールが IdP に求める条件、GitHub の OAuth と REST の API、OIDC Core の主体と鍵の回しが、仲介の形を決める |
| 主要な製品 | 調べる | GitHub を OIDC のサインインに使う製品が、GitHub の OAuth をどう包んでいるかを比べる |
| ライブラリとサービス | 調べる | 仲介を自前で作る前に、既存のラッパー・OIDC の提供者・鍵のサービスを使えるかを決める |

### 標準・仕様

| # | 標準・仕様 | 何を定めているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| STD1 | 利用者プールの OIDC の IdP の条件と流れ | IdP は `client_secret_post` を受ける（`client_secret_basic` は使わない）。端点は HTTPS で、ポートは 80 か 443。ID token は HMAC・ECDSA・RSA で署名し、`jwks_uri` で `kid` を公開する。応答は 1 MB 以下。端点は発見の文書からか手で指定する。利用者プールは認可コードを交換し、`jwks_uri` の鍵で ID token の署名を検証して `iss`・`aud`・`exp` を照合し、受けた access token で userInfo を呼んで属性へ写す。`sub` は利用者名へ写す。5 分で終わらない認証は取り消す | token の端点の認証の形と access token の通し方（決定 2）、`sub` を主体にする（決定 3）、RS256 と `kid`（決定 4）、端点の明示（決定 6） | https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-oidc-idp.html ・ https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-oidc-flow.html （2026-12-03） |
| STD2 | 利用者プールの認可の端点 | `prompt` は managed login でだけ効き、`none` 以外の値を IdP へ渡す。`login` は利用者プールの既存のセッションを使わずに認証させる。IdP の token の端点か `jwks_uri` の呼び出しが時間を越えると誤りを返す | `prompt` の変え方（決定 5）、起動の遅れの危険（影響と危険） | https://docs.aws.amazon.com/cognito/latest/developerguide/authorization-endpoint.html （2026-12-03） |
| STD3 | GitHub の OAuth App の認可 | 認可の要求は `client_id`・`redirect_uri`・`login`・`scope`・`state`・`code_challenge`（S256）・`allow_signup`・`prompt` を持つ。`prompt=select_account` はアカウントの選びの画面を必ず出す。認可コードは 10 分で切れる。戻り先は登録した URL か、その下のパスに限る | 認可の端点の組み立て（決定 5）、印の行の TTL（データ構造）、OAuth App の戻り先を利用者プールの戻り先にする（決定 2） | https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps （2026-12-03） |
| STD4 | GitHub の OIDC の発見の文書 | `claims_supported` は `sub`・`aud`・`exp`・`nbf`・`iat`・`iss`・`act` で `email` を含まず、`userinfo_endpoint` が無い。`scopes_supported` は `openid`・`offline_access` | GitHub を直に受けられないことの根拠（受け入れ条件 6 の置き換え） | https://github.com/login/oauth/.well-known/openid-configuration （2026-12-03） |
| STD5 | GitHub の REST の利用者のメールアドレス | `GET /user/emails` は各アドレスの `primary` と `verified` を返し、OAuth App の token には `user:email` の範囲が要る | メールアドレスと検証済みの値の出所（決定 3） | https://docs.github.com/en/rest/users/emails （2026-12-03） |
| STD6 | OpenID Connect Core 1.0 | `sub` は発行者の中で一意で、別の利用者へ割り当て直さず、255 文字以下。`prompt=select_account` はアカウントを選ばせる。署名の鍵は `jwks_uri` に新しい鍵を足して回し、`kid` で切り替えを示し、外した鍵もしばらく残す | 主体（決定 3）、差し替えの 3 回の反映（決定 4） | https://openid.net/specs/openid-connect-core-1_0.html （2026-12-03） |

### 主要な製品

| # | 製品 | どう解いているか | 設計への反映 | 出典 |
| --- | --- | --- | --- | --- |
| PRD1 | Auth0 の GitHub の接続 | GitHub に OAuth App を登録し、その client ID と secret を Auth0 に入れる。Auth0 が自分の OIDC の層で GitHub のサインインをアプリへ渡す | GitHub の OAuth の前に OIDC の層を置く形が一般的であることの根拠。外部のサービスに置く案は採らない（決定 1） | https://auth0.com/docs/authenticate/identity-providers/social-identity-providers/github （2026-12-03） |

### ライブラリとサービス

| # | 候補 | バージョン | ライセンス | 最後のリリースの日付 | 終了のアナウンス | 要件を満たすか | 出典 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| LIB1 | github-cognito-openid-wrapper | v2.0.0 | BSD-3-Clause | 2024-11-17 | 無し（アーカイブされていない） | 満たさない。利用者プール向けに GitHub の認可コードと access token を通す形で、userInfo は `/user` と `/user/emails` をつなぐ。署名の秘密鍵はファイルで作って配る物に束ね、鍵の回しを持たない。ID token の本文に `sub` を入れない | `gh api repos/TimothyJones/github-cognito-openid-wrapper`・同じリポジトリの README と `src/openid.js`・`src/crypto.js`（2026-12-03） |
| LIB2 | Dex | v2.46.1 | Apache-2.0 | 2026-10-21 | 無し | 満たさない。GitHub の接続を持つ OIDC の提供者だが、常駐のサーバーと、署名の鍵と状態を置く保存先（etcd・Kubernetes・SQL）が要る | https://dexidp.io/docs/connectors/github/ ・ https://dexidp.io/docs/configuration/storage/ ・`gh api repos/dexidp/dex/releases/latest`（2026-12-03） |
| LIB3 | oidc-provider | 9.16.0 | MIT | 2026-12-01 | 無し | 満たさない。OpenID の認定を受けた汎用の提供者だが、本番では状態を外の保存先へ置くアダプタが要り、認可コードと token を自分で持つ形になる | `npm view oidc-provider`・`gh api repos/panva/node-oidc-provider/readme`（2026-12-03） |
| LIB4 | AWS KMS の非対称の鍵 | — （マネージドサービス） | — | — | 無し | 満たす。`RSA_2048` の `SIGN_VERIFY` の鍵で RS256 の署名ができ、秘密鍵は KMS の外へ出ない。非対称の鍵は自動の回しに対応せず、新しい鍵へ使い替える手動の回しを行う。鍵は 1 本で月 1 ドルで、非対称の鍵の `Sign`・`GetPublicKey` の要求は無料の枠に入らない。手元のマシンの設計が配布の鍵と応答の鍵で使っている | https://docs.aws.amazon.com/kms/latest/developerguide/asymm-create-key.html ・ https://docs.aws.amazon.com/kms/latest/developerguide/rotate-keys.html ・ https://aws.amazon.com/kms/pricing/ （2026-12-03） |
| LIB5 | CDK の `UserPoolIdentityProviderOidc` | 2.277.0（リポジトリで使っている版） | Apache-2.0 | 確認していない | 無し | 満たす。`clientId`・`clientSecret`（文字列）・`issuerUrl`・`endpoints`（無ければ発見の文書）・`attributeRequestMethod`（既定は GET）・`scopes`（既定は `openid`）を受ける。client secret は動的参照の文字列で渡す（決定 6） | https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_cognito.UserPoolIdentityProviderOidcProps.html （2026-12-03） |
| LIB6 | 利用者プールの OIDC の連携（料金） | — （マネージドサービス） | — | — | 無し | 満たす。SAML か OIDC の連携で入る利用者は、月 50 人まで無料で、それを超えると 1 人 0.015 ドル。ソーシャルの IdP から入る利用者の無料の枠（Lite・Essentials で月 1 万人）とは別に数える（決定 7） | https://aws.amazon.com/cognito/pricing/ （2026-12-03） |

### 確認できなかったこと

| 対象 | 試した手段 | 結果と理由 |
| --- | --- | --- |
| KMS の RSA 2048 の要求の単価 | https://aws.amazon.com/kms/pricing/ | 単価の表の値がページの取得の結果に出ず、置き換えの記号だけが出た。手元のマシンの設計の見込みの 1 万回 0.15 ドルを使った |
| GitHub が使った認可コードを拒むこと | https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps の本文を `only be used once`・`bad_verification_code` で検索 | 認可のページに当たる記述が無かった。誤りの一覧のページは取得していない |
| 利用者プールが IdP の端点を待つ時間 | STD2 のページの本文 | 時間を越えたときの誤りの例だけで、値は無かった |

調べた量: 候補 13 件・取得の試み 29 回。
