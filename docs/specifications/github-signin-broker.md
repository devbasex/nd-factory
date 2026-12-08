# GitHub のサインインの仲介

## 概要

利用者プール（Cognito）は、GitHub を OIDC の IdP として直に受けられない。GitHub は利用者向けの OAuth で ID token を出さず、OIDC の発見の文書もメールアドレスの属性と userInfo の端点を持たないためである。そこで、GitHub の OAuth を OIDC の IdP の形に包む小さな関数（GitHub のサインインの仲介）を API の側に置き、利用者プールはこれを名前 `github` の OIDC の IdP として受ける。

- 仲介は、発見の文書・認可・token・userInfo・公開鍵の 5 つの端点を、API の HTTP API の `/idp/github/` の下に持つ。関数は API の関数（`api-fn`）と別の `github-idp-fn` である
- 認可コードと access token は GitHub のものをそのまま通す。仲介が足すのは、ID token への署名と属性の組み立てだけである
- ID token の主体（`sub`）は GitHub の数値の利用者 ID で、変えられる login（ユーザー名）は使わない。メールアドレスと、それが検証済みかは、GitHub の主のメールアドレスの値をそのまま渡す
- 署名の鍵は KMS の非対称の鍵で、秘密鍵は KMS の外へ出ない。設定のファイルに並べた鍵の名前（枠）ごとに、アプリのスタックが 1 本ずつ作る
- 仲介・IdP `github`・署名の鍵は、設定のファイルに `login.github.client_id` を書いた設置にだけ合成する。書かない設置のサインインは、これまでどおり Google だけである

設計の正は [プラットフォームの設計の「GitHub のサインインの仲介」](../design/platform.md#github-のサインインの仲介) と、その決定 143〜149 にある。端点は [API の設計](../design/api.md#github-のサインインの仲介の端点)、主体と属性は [データの設計](../design/data.md#github-の主体と属性の対応)、関数の粒度は [詳細設計](../design/detail.md#github-のサインインの仲介) にある。この文書は、その設計が今のコードでどう動くかを書く。

## 用語

語の意味は [用語集](../glossary.md) に従う。「GitHub のサインインの仲介」と「仲介の署名の鍵」の定義は用語集にある。用語集に無い語のうち、この文書で使うものは次のとおりである。

| 語 | 意味 |
| --- | --- |
| 仲介 | GitHub のサインインの仲介の略。この文書の中だけで使う |
| 枠 | 署名の鍵の名前。設定のファイルの `login.github.signing_keys` に 1〜2 個並べ、枠ごとに KMS の鍵が 1 本ある。署名に使うのは `active_signing_key` の枠だけである |
| 印の行 | GitHub との交換に成功した認可コードを記録する `db-users` の行（`GHCODE#` の行）。同じ認可コードの 2 回目の交換を拒むために書く |
| ポート | 処理が外の資源（GitHub・KMS の署名・印の行）を呼ぶための型。中身は関数の入口が渡し、テストでは差し替える |
| 利用者プールの戻り先 | 利用者プールが IdP から戻りを受ける URL（`<ログインのドメイン>/oauth2/idpresponse`）。GitHub の OAuth App の戻り先にもこの URL を登録する |

## 構成要素と責務

| 要素 | 置き場 | 責務 |
| --- | --- | --- |
| 振り分けと発見の文書 | `apps/api/src/modules/github-idp/index.ts` | HTTP メソッドとパスで 5 つの端点へ振り分け、扱わなかった例外を 503 にし、要求ごとに 1 行のログを書く |
| 設定の読み取り | `apps/api/src/modules/github-idp/config.ts` | 6 つの環境変数を読んで照合する。1 つでも欠けるか形が違えば設定を `null` にする |
| 引数と応答の部品 | `apps/api/src/modules/github-idp/http.ts` | 問い合わせとフォームの本文を読み、同じ名前が 2 回出たら拒む。どの応答にも `Cache-Control: no-store` を付ける |
| 認可の端点 | `apps/api/src/modules/github-idp/authorize.ts` | 戻り先と client ID を照合し、GitHub の認可へ 302 で送る。`prompt` を GitHub の値へ変える |
| token の端点 | `apps/api/src/modules/github-idp/token.ts` | 要求を照合し、GitHub と交換し、印の行を書き、利用者を読み、ID token を返す |
| userInfo の端点 | `apps/api/src/modules/github-idp/userinfo.ts` | GitHub の access token で利用者と主のメールアドレスを読み、`sub`・`email`・`email_verified` を返す |
| 公開鍵の端点と ID token の署名 | `apps/api/src/modules/github-idp/keys.ts`・`id-token.ts` | 枠すべての公開鍵を JWK で返す。ID token を組み、署名のポートで署名する |
| ポートの型 | `apps/api/src/modules/github-idp/ports.ts` | GitHub・署名・印のポートと、処理が受ける依存の型 |
| ポートの中身 | `apps/api/src/modules/github-idp/github-client.ts`・`kms-signer.ts`・`code-marks.ts` | GitHub の 3 つの呼び出し、KMS の `Sign` と `GetPublicKey`、印の行の条件付きの書き込み |
| 関数の入口 | `apps/api/src/entries/github-idp-fn.ts` | 環境変数から設定を読み、ポートの中身を組んで処理へ渡す。秘密の値の置き場を読むクライアントを作らない |
| 印の行の形 | `packages/contracts/src/rows/users.ts`・`tables.ts` | 行の形・鍵・読み書きの部品と、`db-users` の行の種類 `github_code` |
| 設定の形 | `packages/contracts/src/settings.ts` | `login.github`（`client_id`・`signing_keys`・`active_signing_key`）の形と検証 |
| アプリのスタック | `infra/lib/app-stack.ts` | `db-users` の表、`github-oauth` の秘密の値の入れ物、署名の鍵、仲介の関数と経路とスロットル、利用者プールの OIDC の IdP `github` |
| 名前 | `infra/lib/naming.ts` | 仲介の関数と秘密の値の入れ物の名前、利用者プールの戻り先の URL（`idpResponseUrl`） |
| アプリ専用の bootstrap | `infra/lib/app-bootstrap-template.ts` | 反映の実行の方針に署名の鍵を作る許可、アプリのロールの権限の境界に署名と公開鍵の読みの許可を足す |
| 足りない設定の一覧 | `infra/setup/missing-settings.ts` | `login.github` があり `client_id` が無い設置へ、GitHub の OAuth App を作る手順を示す |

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

依存の向きは次のとおりで、循環は無い。

- 関数の入口だけが、ポートの中身（`github-client.ts`・`kms-signer.ts`・`code-marks.ts`）を作る
- 端点の処理は `ports.ts` の型だけを読み、AWS の SDK と外の呼び出しの部品を直に読まない
- `modules/github-idp/` が依存するのは `packages/core` と `packages/contracts` だけで、`apps/api` のほかのモジュールは読まない

## 背景

全体の設計は、利用者プールが Google と GitHub を IdP として受け、GitHub でサインインして 2 つのログインを同じ利用者へつなげることを約束していた。しかし GitHub は利用者向けの OAuth で ID token を出さないため、利用者プールは GitHub を直に受けられなかった（ https://github.com/login/oauth/.well-known/openid-configuration ）。主な判断は次のとおりである。

| 判断 | 理由 |
| --- | --- |
| 仲介を自前で作り、API の側に置く | GitHub を外すと、GitHub だけを使う利用者が入れなくなる。既存のラッパー（github-cognito-openid-wrapper）は署名の秘密鍵を配布物に含め、鍵の差し替えも `sub` も持たない。Dex は常駐のサーバーと保存先が要る。外部のサービスは設置する人ごとに契約と秘密が要る |
| GitHub の認可コードと access token を通し、使った認可コードの印だけを持つ | 仲介が自分のコードと token を発行すると、GitHub の client secret を仲介が読むことになり、状態の行と秘密が増える |
| 印の行は GitHub との交換に成功した後に書く | `client_id` は公開の値なので、交換の前に書くと、認可コードを知った第三者が偽の `client_secret` で呼んで正規の交換を `invalid_grant` にできる |
| 主体は GitHub の数値の利用者 ID | login は利用者が変えられ、変えると別の利用者になる。`node_id` は形式が移行の途中にある |
| 署名の鍵は KMS の非対称の鍵 | 秘密鍵を人も関数も取り出せない。共有の鍵（HMAC）は `jwks_uri` で公開できない |
| 仲介を `api-fn` と別の関数にする | KMS の署名の権限を API の関数に付けず、同時実行の枠を API の操作と取り合わない。Google のサインインと API は仲介の障害を受けない |

## 対象範囲

- 含む: 仲介の 5 つの端点、印の行、設定の `login.github`、アプリのスタックの合成、アプリ専用の bootstrap の KMS の許可、足りない設定の一覧の GitHub の行
- 含まない: Google の IdP（利用者プールが直に受ける）、サインインの画面の選択肢と自分の設定の画面のつなぐ候補（画面の設定の値 `idps` から作る。利用者とチームの課題 https://github.com/devbasex/nd-factory/issues/4 ）、ログインをつなぐ流れと外したログインの失効の手順、API が `identities` から `idp`・`subject` を引く処理

## 仕様

### 常に成り立つ条件

- ID token を返すのは、GitHub との交換と `/user` の読みに成功し、印の行を書けたときだけである
- 印の行は、GitHub との交換に成功した後にだけ書く。GitHub が拒むか届かないときは書かない
- ID token と userInfo の `sub` は、GitHub の `/user` の `id`（正の整数）の 10 進の文字列で、login を含まない
- GitHub が `verified` を真と答えた主のアドレスだけを、`email_verified: true` で渡す
- 認可の端点は、`client_id` と `redirect_uri` が設定と完全に一致しない要求をどこへも送らない
- どの応答も `Cache-Control: no-store` を持ち、仲介は 500 を返さない（扱わなかった失敗は 503 にする）
- 仲介の関数は秘密の値の置き場を読む権限を持たない。署名の権限（`kms:Sign`）は `active_signing_key` の枠の鍵にだけ付く
- ログには、認可コード・`state`・client secret・`code_verifier`・access token・ID token・GitHub の利用者 ID・メールアドレスを書かない

### 処理の流れ

```mermaid
sequenceDiagram
    participant B as ブラウザー
    participant C as 利用者プール
    participant P as 仲介
    participant G as GitHub
    B->>C: GitHub を選ぶ（つなぐ流れは prompt=login）
    C->>B: 仲介の認可へ 302
    B->>P: GET /authorize
    alt client_id か redirect_uri が違う
        P-->>B: 400（どこへも送らない）
    end
    P->>B: GitHub の認可へ 302（prompt=select_account）
    B->>G: アカウントを選び、認可する
    G->>B: 利用者プールの戻り先へ 302（code・state）
    B->>C: code を渡す
    C->>P: POST /token
    P->>G: code を交換する
    alt GitHub が拒む・届かない
        P-->>C: 400 か 503（ID token なし。印は書かない）
    end
    P->>P: GHCODE の行を無いときだけ書く
    alt 行が既にある
        P-->>C: 400 invalid_grant
    end
    P->>G: /user を読む
    P->>P: KMS で ID token に署名
    P-->>C: access_token と id_token
    C->>P: GET /jwks と GET /userinfo
    P->>G: /user と /user/emails
    P-->>C: sub・email・email_verified
    C->>C: 利用者を作るか更新し identities に github を書く
```

利用者が GitHub で認可を拒むと、GitHub は利用者プールの戻り先へ `error=access_denied` を返し、仲介は呼ばれない。利用者プールが利用者の属性 `identities` に IdP の名前 `github` と GitHub の数値の利用者 ID を書いた後の処理（API が `idp`・`subject` を引く）は、Google と同じである。

### 端点

発行者の URL（`issuer`）は `<API の端点>/idp/github` である。端点は `packages/contracts` の操作の表（`POST /v1/<操作>`）の外にあり、呼ぶのは利用者プールとブラウザーの画面遷移だけである。5 つの経路に、利用者の token を確かめる認可は付けない。

| 端点 | 呼ぶもの | 入力 | 成功 |
| --- | --- | --- | --- |
| `GET /idp/github/.well-known/openid-configuration` | 人が確認するとき（利用者プールは使わない） | 無し | 200。`issuer`・4 つの端点の URL・`response_types_supported: ["code"]`・`subject_types_supported: ["public"]`・`id_token_signing_alg_values_supported: ["RS256"]`・`token_endpoint_auth_methods_supported: ["client_secret_post"]`・`claims_supported: ["sub","email","email_verified"]` |
| `GET /idp/github/authorize` | ブラウザー（利用者プールが送る） | `response_type`・`client_id`・`redirect_uri`・`state`・`scope`・任意の `prompt`・任意の `code_challenge` と `code_challenge_method` | 302 で `https://github.com/login/oauth/authorize` へ。`client_id`・`redirect_uri`・`state` はそのまま、`scope` は `user:email`。`code_challenge` があれば `code_challenge_method` と一緒に渡す |
| `POST /idp/github/token` | 利用者プール | フォームの本文で `grant_type`・`code`・`redirect_uri`・`client_id`・`client_secret`・任意の `code_verifier` | 200。`access_token`（GitHub の token）・`token_type: "Bearer"`・`id_token`・`scope: "openid"` |
| `GET /idp/github/userinfo` | 利用者プール | `Authorization: Bearer <GitHub の token>` | 200。`sub`・`email`・`email_verified`。主のアドレスが得られなければ `sub` と `email_verified: false` だけ |
| `GET /idp/github/jwks` | 利用者プール | 無し | 200。設定の枠すべての公開鍵の JWK（`kty: "RSA"`・`use: "sig"`・`alg: "RS256"`・`n`・`e`・`kid`） |

失敗の応答は「エラー処理」の表にある。

### 認可の端点の `prompt`

利用者プールは `none` 以外の `prompt` を IdP へ渡す。仲介は、空白で区切った `prompt` に `login` か `select_account` があれば、GitHub の認可へ `prompt=select_account` を付ける。無ければ付けない。GitHub は再認証を求める `prompt=login` を持たないので、アカウントの選びの画面を出させる値へ変えている。

- ログインをつなぐ流れ（利用者プールへ `prompt=login` を送る）と、選んだアカウントが既に別の利用者に結び付いているという誤り（`already_linked`）の後の選び直しは、どちらもこの経路を通り、GitHub の選びの画面が出る
- 通常のサインインでは `prompt` が無いので、選びの画面は出ない
- GitHub にサインイン済みの利用者にサインインのやり直しは求めない。選びの画面で今のアカウントを選べば、今のアカウントが返る

### token の端点の照合の順

前の照合で外れたら、後ろは行わない。1〜4 は GitHub へ送る前に行う。

| 順 | 照合 | 外れたときの応答 |
| --- | --- | --- |
| 1 | `grant_type` が `authorization_code` | 400 `unsupported_grant_type` |
| 2 | `client_id` が設定と一致し、`client_secret` が空でない | 400 `invalid_client` |
| 3 | `code` が空でない | 400 `invalid_request` |
| 4 | `redirect_uri` が利用者プールの戻り先と完全に一致 | 400 `invalid_grant` |
| 5 | GitHub との交換（`code_verifier` はあれば渡す） | 下の対応の表 |
| 6 | 印の行を無いときだけ書く | 既にある: 400 `invalid_grant`。表に届かない: 503 `temporarily_unavailable` |
| 7 | `/user` を読む | GitHub が拒む: 400 `invalid_grant`。届かない: 503 `temporarily_unavailable` |
| 8 | ID token に署名する | KMS に届かない: 503 `temporarily_unavailable` |

client secret の正しさは仲介が照合せず、GitHub との交換の結果で決まる。仲介は client secret を GitHub との交換にそのまま渡し、保存しない。

### GitHub の応答の対応

GitHub の交換の端点は、拒否を 200 と本文の `error` で返す。そのため HTTP の状態だけを見て成功にしない。

| 呼び出し | 条件 | ポートの結果 | token の端点の応答 |
| --- | --- | --- | --- |
| 交換（`POST https://github.com/login/oauth/access_token`） | 200 で `error` が無く、空でない文字列の `access_token` がある | `ok` | — |
| 交換 | 200 で `error` が `incorrect_client_credentials`、または 401 | `client_rejected` | 400 `invalid_client` |
| 交換 | 200 で `error` がそれ以外、または 401 以外の 4xx | `grant_rejected` | 400 `invalid_grant` |
| 交換 | 状態 0（時間切れ・届かない）か 5xx、または 200 で `access_token` も `error` も無い | `unavailable` | 503 `temporarily_unavailable` |
| `GET /user` | 200 で `id` が正の安全な整数 | `ok` | — |
| `GET /user` | 401 | `token_rejected` | — |
| `GET /user` | それ以外（403 の回数の制限・5xx・状態 0・`id` の欠け） | `unavailable` | — |
| `GET /user/emails` | 200 で配列。`primary` が真の要素の `email` と `verified`（`verified` は真のときだけ真）。主の要素が無ければ `null` | `ok` | — |
| `GET /user/emails` | 403・404（範囲 `user:email` が無い） | `ok`（`null`） | — |
| `GET /user/emails` | 401 | `token_rejected` | — |
| `GET /user/emails` | それ以外 | `unavailable` | — |

GitHub への要求は、外への呼び出しの部品（`packages/core` の `callHttp`）で方針 `http-github` を使って送る。交換は冪等でない要求、`/user` と `/user/emails` は冪等な要求として送る。どの要求にも `User-Agent: nd-factory-github-idp` を付け、REST の要求には `Accept: application/vnd.github+json` と `X-GitHub-Api-Version: 2022-11-28` を付ける。

### ID token と公開鍵

- ID token は JWS の compact の形である。ヘッダーは `alg: "RS256"`・`typ: "JWT"`・`kid`、本文は `iss`・`sub`・`aud`（GitHub の client ID）・`iat`・`exp`（`iat` の 300 秒後）である
- 署名は KMS の `Sign`（`MessageType: RAW`・`SigningAlgorithm: RSASSA_PKCS1_V1_5_SHA_256`）で作る
- `kid` は、KMS の公開鍵（DER の SubjectPublicKeyInfo）の SHA-256 を base64url にした値である。鍵の資源の ID（ARN）は公開しない。ID token の `kid` と公開鍵の端点の `kid` は同じ計算で作るので一致する
- 公開鍵は枠ごとに実行環境の寿命のあいだキャッシュする。同じ枠の読みが並んでも KMS を 1 回だけ呼び、失敗した読みはキャッシュから消して次の呼び出しで読み直す

### 署名の鍵の差し替え

差し替えは設定のファイルを 3 回直して反映するだけで行い、KMS を手で操作しない。どの段でも、利用者プールが受ける ID token の `kid` の公開鍵は公開されている。

1. 新しい枠を `signing_keys` に足して反映する（公開鍵が 2 つになる）
2. 1 時間以上おいて、`active_signing_key` を新しい枠にして反映する。利用者プールが新しい公開鍵を読み直す前に新しい鍵で署名すると、署名を検証できずにサインインが失敗するためである
3. ID token の寿命（5 分）より長くおいて、古い枠を外して反映する。古い鍵は KMS の削除の予約に入る

手順書は [IdP のクライアントと App の作り方の「GitHub の OAuth App」](../operations/idp-and-apps.md#github-の-oauth-app) にある。

## データ・設定

### 印の行

`db-users` の表の行の種類 `github_code` である。認可コードそのものは保存せず、SHA-256 の要約値だけを鍵にする。行は書いた後に変えず、TTL で消える。TTL の削除は遅れるので、行があれば `expire_at` によらず使用済みとして扱う。

| 列 | 型 | 意味 |
| --- | --- | --- |
| `pk` | 文字列 | `GHCODE#<認可コードの SHA-256 の 16 進>` |
| `sk` | 文字列 | 定数 `GHCODE` |
| `code_sha256` | 文字列（64 字の 16 進） | `pk` の `GHCODE#` の後ろと同じ値。行から鍵を組むために持つ |
| `used_at` | 文字列（ISO 8601、UTC） | GitHub との交換に成功し、印を書いた時刻 |
| `expire_at` | 数（UNIX 秒） | TTL。`used_at` の 15 分後（`GITHUB_CODE_KEEP_MS`）。GitHub の認可コードの寿命 10 分より長い |
| `schema_version` | 数 | 共通の列 |

書き込みは `putIfAbsent`（`attribute_not_exists(pk)` の条件）を 1 件だけ持つ `writeAtomically` である。条件が外れれば `already_used`、表に届かなければ例外になる。

### 設定のファイル

`login.github` は任意のキーである。

| キー | 型 | 必須 | 意味 |
| --- | --- | --- | --- |
| `login.github.client_id` | 文字列（1 字以上） | 任意 | GitHub の OAuth App の client ID。秘密の値の置き場へ client secret を入れた後にだけ書く |
| `login.github.signing_keys` | 文字列の配列（1〜2 個、各 `^[a-z0-9]{1,16}$`、重ならない） | `login.github` を書くときは必須 | 枠の名前。枠ごとに KMS の鍵を 1 本作る |
| `login.github.active_signing_key` | 文字列 | `login.github` を書くときは必須 | 署名に使う枠。`signing_keys` のどれかでなければ設定の検証で止める |

枠の重なりと `active_signing_key` の所属の照合は JSON Schema（`packages/contracts/schema/settings.schema.json`）に出ず、`parseSettings` だけが照合する。誤りは `login.github.<キー>` を頭に置いて返す。

書いたキーによって、合成する資源は次の 3 通りになる。`db-users` の表は、どの設定でも合成する。

| 設定 | 合成するもの |
| --- | --- |
| `login.github` が無い | ログインの資源はこれまでどおり（Google だけ） |
| `login.github` があり、`client_id` が無い | 上に加えて、秘密の値の入れ物 `<prefix>/<environment>/github-oauth` だけ |
| `login.github.client_id` がある | 上に加えて、枠ごとの KMS の鍵・仲介の関数・5 つの経路とスロットル・利用者プールの OIDC の IdP `github`・画面のアプリのクライアントの許す IdP への `github` の追加 |

画面の設定の値の `login_ready` は、`login.google.client_id` か `login.github.client_id` があれば真になる。画面のアプリのクライアントが許す IdP は、Google の `client_id` があれば `GOOGLE`、GitHub の `client_id` があれば `github` で、どちらも無いときだけ `COGNITO` である。

### 仲介の関数の資源

| 項目 | 値 |
| --- | --- |
| 関数 | `NodejsFunction`（構成の ID `GithubIdpFunction`、名前 `<prefix>-<environment>-github-idp`）。Node.js 24・arm64・記憶域 256 MB・時間の上限 35 秒（方針 `http-github` の全体の期限 30 秒より長くする） |
| 権限 | `active_signing_key` の鍵の `kms:Sign`、すべての枠の鍵の `kms:GetPublicKey`、`db-users` の `dynamodb:PutItem` だけ |
| 署名の鍵 | 枠ごとに `KeySpec.RSA_2048`・`KeyUsage.SIGN_VERIFY`・`RemovalPolicy.DESTROY`。構成の ID は `GithubSigningKey-<枠>` で、枠の名前が同じ間は同じ鍵を保つ |
| 経路のスロットル | 5 つの経路のそれぞれに、既定のステージの経路ごとの設定（`CfnStage` の `routeSettings`）で毎秒 5 要求・バースト 10。超えた要求には API Gateway が 429 を返し、関数を起こさない |
| 依存 | IdP `github` は仲介の関数と 5 つの経路に依存し、画面のアプリのクライアントは IdP に依存する。既定のステージは 5 つの経路に依存する |

環境変数は次の 6 つで、アプリのスタックだけが書き、`readGithubIdpConfig` だけが読む。

| 環境変数 | 値 |
| --- | --- |
| `GITHUB_IDP_ISSUER` | `<API の端点>/idp/github`（`https://` で始まる） |
| `GITHUB_CLIENT_ID` | `login.github.client_id` |
| `GITHUB_IDP_REDIRECT_URI` | 利用者プールの戻り先（`idpResponseUrl`。`https://` で始まる） |
| `GITHUB_SIGNING_KEYS` | `[{"slot":"<枠>","key_arn":"<鍵の ARN>"}]` の JSON。1〜2 個で枠の名前が重ならない |
| `GITHUB_ACTIVE_SIGNING_KEY` | `login.github.active_signing_key`。`GITHUB_SIGNING_KEYS` のどれかの枠 |
| `USERS_TABLE` | `db-users` の表の名前 |

## 外部連携

| 相手 | 内容 |
| --- | --- |
| 利用者プール（Cognito） | IdP `github` の `clientSecret` は `github-oauth` の動的参照の文字列で、合成の出力に値を持たない。4 つの端点の URL を明示し、発見の文書を読ませない。`attributeRequestMethod` は `GET`、`scopes` は `["openid"]`、属性の対応づけは `email` → `email`・`email_verified` → `email_verified` |
| GitHub | OAuth の認可（`https://github.com/login/oauth/authorize`）・認可コードの交換（`https://github.com/login/oauth/access_token`）・REST の `GET /user` と `GET /user/emails`（`https://api.github.com`）。GitHub の OAuth App の戻り先は利用者プールの戻り先にする |
| KMS | `Sign` と `GetPublicKey`。クライアントは方針 `aws-control` で作る |
| DynamoDB | `db-users` への印の行の条件付きの書き込み |

## エラー処理

| 場面 | 振る舞い |
| --- | --- |
| 環境変数が欠けるか形が違う | 関数は起動し、要求のたびに 503 `temporarily_unavailable` を返す |
| 5 つの経路の外の HTTP メソッドとパス | 404 `not_found` |
| 問い合わせか本文に同じ名前が 2 回出る | 400 `invalid_request` |
| 認可: `client_id` か `redirect_uri` が設定と違う（前方一致・末尾の `/` の違いを含む） | 400 `invalid_request`。`Location` を持たず、どこへも送らない。`response_type` より先に照合する |
| 認可: `response_type` が `code` でない | 利用者プールの戻り先へ `error=unsupported_response_type` と `state` を付けて 302 |
| token: 照合の順の表の各行 | 表のとおり。どの失敗の本文も `{ "error": "<符号>" }` で、`id_token` を含まない |
| token: 印を書いた後に `/user` を読めないか署名できない | 400 か 503。印は残るが、GitHub の側でもコードは使用済みなので、利用者はサインインをやり直す |
| userInfo: Bearer の token が無いか形が違う（RFC 6750 の b64token の字だけを通す）、または GitHub が 401 | 401 `invalid_token` と `WWW-Authenticate: Bearer error="invalid_token"` |
| userInfo: GitHub に届かない | 503 `temporarily_unavailable` |
| 公開鍵: KMS に届かない | 503 `temporarily_unavailable`。キャッシュに残さない |
| 端点が扱わなかった例外・振り分けの外の例外 | 503 `temporarily_unavailable`。例外の文はログに出さない |
| 合成: HTTP API に既定のステージが無い | 合成の中で投げ、`nd-setup diff` が止まる |

## セキュリティ

- GitHub の client secret は、利用者プールが token の要求の本文に載せて仲介へ送る。仲介はそれを GitHub との交換にそのまま載せるだけで、保存もログへの出力もしない。仲介の関数は秘密の値の置き場を読む権限を持たない
- 署名の秘密鍵は KMS の外へ出ない。リポジトリ・合成したテンプレート・CI の記録に鍵も client secret も現れない
- 要求ごとのログは、端点の名前・結果の種類（`ok` か誤りの符号）・応答の状態・かかった時間だけである。成功と 4xx は info、503 は error で書き、ログの文脈の `fn` は `github-idp-fn` である。token の端点は、GitHub との交換の失敗の種類と GitHub の `error` の符号を warn で書く
- 認証の無い呼び出しで費用と GitHub への呼び出しが増え続けないよう、5 つの経路にスロットルを掛ける。枠はすべての呼び出し元で共有するので、大量の呼び出しの間は GitHub のサインインが 429 で失敗し得る。Google のサインインは影響を受けない
- アプリ専用の bootstrap は、署名の鍵をこの設置のタグで限る。KMS の鍵の ARN は名前で限れないためである

| 足す先 | 許す操作 | 資源と条件 |
| --- | --- | --- |
| 反映の実行の方針（鍵の作成） | `kms:CreateKey`・`kms:TagResource` | 資源は `*`。要求のタグがこの設置のタグに合う要求だけ |
| 反映の実行の方針（読み取り・更新・削除の予約） | `kms:*Key*`・`kms:*Resource*` | この設置のリージョンの鍵（`key/*`）のうち、この設置のタグが付いた鍵だけ |
| 反映の実行の方針（拒否） | `kms:TagResource` | タグの無い既存の鍵へのタグ付けを拒む。ほかの用途の鍵にこの設置のタグを付けて操作の対象にさせない。タグを付けて鍵を作る要求はこの拒否に当たらない |
| アプリのロールの権限の境界 | `kms:Sign`・`kms:GetPublicKey` | この設置のリージョンの鍵のうち、この設置のタグが付いた鍵だけ |

操作をワイルドカードで書くのは、実行の方針を管理ポリシーの上限の 6,144 文字に収めるためである。KMS の許可の詳細は [反映のパイプラインの仕様](./deploy-pipeline.md) の表にもある。

## 運用

- GitHub でのサインインを始める手順は [IdP のクライアントと App の作り方の「GitHub の OAuth App」](../operations/idp-and-apps.md#github-の-oauth-app) と [設定のファイルの説明](../operations/settings.md) にある。順は、`login.github`（`signing_keys` と `active_signing_key`）を書いて反映し、できた秘密の値の入れ物 `github-oauth` に client secret を入れ、`login.github.client_id` を書いて反映し直す
- `login.github` があり `client_id` が無い間は、足りない設定の一覧（`nd-setup diff` が出す）が、OAuth App の戻り先の URL と秘密の値の入れ物の名前を添えて、キー `github_client_id` の 1 行を示す
- 反映のパイプラインを併設した設置では、`login.github.client_id` を書く（署名の鍵を作る）反映の前に、アプリ専用の bootstrap とパイプラインのスタックを更新する（[反映のパイプラインの手順書](../operations/pipeline-approval.md#bootstrap-を作る版を上げる)）。権限が古いままだと、反映は署名の鍵を作れずに失敗する
- 切り戻しは、設定のファイルから `login.github` を外して反映する。仲介の関数・経路・IdP `github`・KMS の鍵・`github-oauth` が消え、Google だけに戻る。KMS の鍵は削除の予約に入り、待つ期間は同じ鍵を使い直せないので、もう一度 GitHub を入れるときは新しい枠の名前で鍵を作る。`db-users` の表と印の行は残り、行は TTL で消える。bootstrap の KMS の許可は、鍵の削除の予約を入れる反映が成功するまで外さない
- 費用は、KMS の鍵 1 本に月 1 ドル（差し替えの間は 2 本）、GitHub のサインイン 1 回ごとの署名の要求、利用者プールの OIDC の連携で入る利用者（月 50 人まで無料、超えると 1 人 0.015 ドル）である。見込みは [プラットフォームの設計の費用の見込み](../design/platform.md#github-のサインインを使う設置の足し分) にある
- 次のことは文書で確かめられておらず、設置した環境での確かめで分かる。利用者プールが `nonce` を照合するか、利用者プールが token と userInfo の端点を待つ時間（関数の起動の遅れ）、利用者プールが公開鍵を読み直すまでの時間（差し替えの 2 段目の「1 時間以上」の裏付け）、GitHub の選びの画面で別のアカウントを足す操作が出るか

## テスト観点

| 観点 | テスト |
| --- | --- |
| 環境変数がそろえば設定を返し、1 つ欠ける・`GITHUB_SIGNING_KEYS` が JSON でない・`active` が枠に無いときは `null` になる。`null` の設定で組んだ処理は要求ごとに 503 を返す | `apps/api/test/github-idp.test.ts` |
| 5 つの経路がそれぞれの端点へ届き、知らない経路は 404、端点が投げると 503 になる。どの応答も `no-store` を持つ | `apps/api/test/github-idp.test.ts` |
| 発見の文書の 4 つの端点の URL が `issuer` の下にある | `apps/api/test/github-idp.test.ts` |
| 認可の端点が、`redirect_uri` の違い（前方一致・末尾の `/` の違いを含む）と `client_id` の違いに 400 を返し、`Location` を持たない。`response_type` の違いは戻り先へ `unsupported_response_type` を返す | `apps/api/test/github-idp.test.ts` |
| `prompt=login` か `prompt=select_account`（`consent login` のような複数の値を含む）で GitHub へ `prompt=select_account` を付け、`prompt` が無いか `consent` だけなら付けない | `apps/api/test/github-idp.test.ts` |
| token の端点が、照合の順の表の行ごとに ID token を含まない応答を返す。GitHub の client の認証の拒否・期限切れの拒否で 400 を返し、GitHub が拒むか届かないときは印のポートを呼ばない | `apps/api/test/github-idp.test.ts` |
| GitHub が 2 回目の交換に成功を返しても、印の行が既にあれば 400 `invalid_grant` を返す | `apps/api/test/github-idp.test.ts` |
| ID token と userInfo の `sub` が GitHub の `id` の 10 進の文字列で、login を含まない | `apps/api/test/github-idp.test.ts` |
| 主のアドレスが未検証なら `email_verified: false`、主のアドレスが無いか 403 なら `sub` と `email_verified: false` だけを返す。token が無いか GitHub が 401 なら 401 と `WWW-Authenticate` | `apps/api/test/github-idp.test.ts` |
| 公開鍵の端点が枠の数だけ JWK を返し、ID token のヘッダーの `kid` がその 1 つに当たり、公開鍵で署名を検証できる。`exp` は `iat` + 300 | `apps/api/test/github-idp.test.ts` |
| GitHub の応答の対応の表の行ごとに、ポートの結果が決まる。交換の 200 と `error` を成功にしない | `apps/api/test/github-idp.test.ts` |
| 同じ枠の 2 回目の公開鍵の読みは KMS を呼ばず、失敗した読みの後は呼び直す。知らない枠は投げる | `apps/api/test/github-idp.test.ts` |
| 印の行の鍵が `GHCODE#<code_sha256>` で、`expire_at` が `used_at` の 15 分後。条件が外れれば `already_used` | `apps/api/test/github-idp.test.ts` |
| 成功と失敗のどの経路でも、ログに認可コード・client secret・access token・ID token・GitHub の `id`・メールアドレスの値が現れない | `apps/api/test/github-idp.test.ts` |
| 印の行の見本が形を通り、行の種類の表で `github_code` に当たる。`code_sha256` が 64 字の 16 進でなければ形が拒む | `packages/contracts/test/rows.test.ts` |
| `login.github` が無い設定と 3 つのキーがそろう設定が通り、枠が 0 個か 3 個・同じ枠の名前・`active_signing_key` が枠に無い・`client_id` はあるが `signing_keys` が無い・枠の名前の形の違いを拒む | `packages/contracts/test/settings.test.ts` |
| `login.github` が無い設定では、Google の IdP だけで、`github-oauth`・仲介の関数・経路・KMS の鍵が無い。`client_id` が無い設定では `github-oauth` だけがある | `infra/test/app-stack-login.test.ts` |
| 枠の数だけ KMS の鍵ができ、`kms:Sign` が `active_signing_key` の鍵だけに、`kms:GetPublicKey` がすべての枠に付く。仲介の関数は `api-fn` と別で、`secretsmanager:GetSecretValue` を持たない。IdP の client secret は `{{resolve:secretsmanager:...}}` で、Google の IdP は仲介の URL を持たない | `infra/test/app-stack-login.test.ts` |
| 5 つの経路のそれぞれに毎秒 5・バースト 10 のスロットルが付く（`.well-known` を含む経路を含む） | `infra/test/app-stack-login.test.ts` |
| `db-users` の表があり、TTL が `expire_at` で有効。GitHub の `client_id` だけを書いた設定で `login_ready` が真 | `infra/test/app-stack-login.test.ts`・`infra/test/app-stack.test.ts` |
| 実行の方針と権限の境界が、この設置のタグの鍵の作成・削除の予約・署名・公開鍵の読みを許し、別の設置のタグの鍵とタグの無い鍵を許さない。最長の入力でも 6,144 文字以内 | `infra/test/app-bootstrap-template.test.ts` |
| 名前が `<prefix>-<environment>-github-idp` と `<prefix>/<environment>/github-oauth` で、利用者プールの戻り先が Google の戻り先と同じ URL | `infra/test/naming.test.ts` |
| `login.github` があり `client_id` が無いと足りない設定の 1 行を返し、戻り先の URL と秘密の値の入れ物の名前を含む。`login.github` が無いか `client_id` があれば 0 行 | `infra/test/missing-settings.test.ts` |
| Google のサインインと、Google のログインのつなぎ・外しが退行しない | `packages/core/test/auth.test.ts`・`infra/test/app-stack-login.test.ts` |
| GitHub でのサインインが確定し、`identities` の利用者の ID が GitHub の数値の ID になる。login を変えても同じ利用者として入る。ログインをつなぐ流れで別のアカウントを選び直せる。署名の鍵の差し替えの後もサインインが通る | 設置した環境で、実際の GitHub のアカウントで手で確かめる（CI は AWS の資格情報を持たない） |

## 関連リンク

- [プラットフォームの設計の「GitHub のサインインの仲介」](../design/platform.md#github-のサインインの仲介)
- [API の設計の「GitHub のサインインの仲介の端点」](../design/api.md#github-のサインインの仲介の端点)
- [データの設計の「GitHub の主体と属性の対応」](../design/data.md#github-の主体と属性の対応)
- [詳細設計の「GitHub のサインインの仲介」](../design/detail.md#github-のサインインの仲介)
- [IdP のクライアントと App の作り方](../operations/idp-and-apps.md)・[設定のファイル](../operations/settings.md)・[反映のパイプラインの仕様](./deploy-pipeline.md)
- 課題: GitHub のサインインを利用者プールへ渡す仲介を決めて作る（ https://github.com/devbasex/nd-factory/issues/86 ）
