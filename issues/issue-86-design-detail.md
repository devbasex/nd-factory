# #86 の詳細設計: GitHub のサインインの仲介を、ファイルと関数の粒度へ下ろす

設計書 [issue-86-design.md](./issue-86-design.md) の構成要素を、ファイルと関数の粒度へ下ろした文書である。読み手は実装する人とコードレビュー担当で、要る構成要素の節だけを引いて読む。要求は [issue-86-requirements.md](./issue-86-requirements.md) にあり、受け入れ条件の番号はこの要求仕様書のものである。

この詳細設計で数えた関数は、新設が 26、シグネチャを変える既存の関数が 1（`AppStack` の `addLogin`）である。新設が 2 つ以上あるため、詳細設計を設計書の本文に入れず、この別ファイルに分けている。

この文書で繰り返し使う語は次のとおりで、どれも設計書と同じ意味である。

| 語 | 意味 |
| --- | --- |
| 仲介 | GitHub のサインインの仲介。利用者プールに対して OIDC の IdP として振る舞い、裏で GitHub の OAuth を呼ぶ関数である。利用者プールは GitHub を OIDC の IdP として直に受けられないため、間に置く |
| 枠 | 署名の鍵の名前。設定のファイルの `login.github.signing_keys` に 1〜2 個並べ、枠ごとに KMS の鍵が 1 本ある。署名に使うのは `active_signing_key` の枠だけである |
| 印 | GitHub との交換に成功した認可コードを記録する `db-users` の行（`GHCODE#` の行）。同じ認可コードの 2 回目の交換を拒むために書く |
| ポート | 処理が外の資源（GitHub・KMS の署名・印の行）を呼ぶための型。中身の実装は入口が渡し、テストでは差し替える |

全体の設計の文書（`docs/design/` と `docs/operations/` の 7 本）への書き足しは、関数を新設も変更もしないため、この文書では扱わない。中身は設計書の「テスト設計」の受け入れ条件 1〜9 の行にある。`docs/design/` の書き足しは設計の変更だけの Pull Request にし、実装より先に承認を受ける（[実装計画](./issue-86-plan.md) の Task 13）。

## 地図

パッケージ・モジュール構成（触るファイルだけ。`*` は新設）:

```text
packages/contracts/src/
  settings.ts                     # login.github の形と検証
  rows/users.ts                   # 使った認可コードの印の行（GHCODE）
  tables.ts                       # db-users の行の種類へ GHCODE を足す
apps/api/src/
  entries/github-idp-fn.ts *      # 仲介の関数の入口
  modules/github-idp/ *
    index.ts                      # 5 つの端点への振り分けと発見の文書
    config.ts                     # 環境変数から設定を読む
    ports.ts                      # GitHub・署名・印のポートの型
    http.ts                       # 引数の読み取りと応答の組み立て
    authorize.ts  token.ts  userinfo.ts
    keys.ts  id-token.ts          # 公開鍵の JWK と ID token の署名
    github-client.ts  kms-signer.ts  code-marks.ts   # ポートの実装
apps/api/package.json             # @aws-sdk/client-kms を足す
infra/lib/
  app-stack.ts  naming.ts  app-bootstrap-template.ts
infra/setup/
  missing-settings.ts
```

依存の向きは次のとおりで、循環は無い。構成要素どうしの関係は設計書の「構成要素」の配置の図が持ち、ここでは描き直さない。

- 入口（`entries/github-idp-fn.ts`）だけが、ポートの実装（`github-client.ts`・`kms-signer.ts`・`code-marks.ts`）を作る。作った中身は、処理（`index.ts` と、ポートを使う端点の 3 ファイル `token.ts`・`userinfo.ts`・`keys.ts`）へ渡す。`authorize.ts` はポートを使わない
- 端点の処理は `ports.ts` の型だけを読み、AWS の SDK と外の呼び出しの部品を直に読まない
- `modules/github-idp/` が依存するのは、`packages/core` と `packages/contracts`（行の形）だけである。`packages/core` から読むのは `outbound`・`log`・`conditional-write`・`db`・`clock`・`dispatch` の `decodeHttpBody` である。`apps/api` のほかのモジュールは読まない
- `infra` が `packages/contracts` から読むのは、設定の形と表の仕様（`ServiceTable` を通す）だけである

| パス | 種類 | 役割 | 依存する先 | モジュール | 新設・変更する関数 |
| --- | --- | --- | --- | --- | --- |
| `packages/contracts/src/settings.ts` | 変更 | `login.github` の形と、枠の名前の検証を足す | `zod` | `settings` | `settingsSchema`（変更。値）。関数は足さない |
| `packages/contracts/src/rows/users.ts` | 変更 | 使った認可コードの印の行の形・鍵・読み書きの部品を足す | `rows/common.ts`・`row-codec.ts` | `rows/users` | `githubCodeKey`（新設）。値 `githubCodeRow`・`githubCodeCodec`・`GITHUB_CODE_KEEP_MS` |
| `packages/contracts/src/tables.ts` | 変更 | `db-users` の行の種類の一覧に `github_code` を足す | `rows/users.ts` | `tables` | 無し（`TABLES` の値だけ） |
| `apps/api/src/modules/github-idp/config.ts` | 新設 | 環境変数を仲介の設定へ読む | `zod` | `github-idp/config` | `readGithubIdpConfig`（新設） |
| `apps/api/src/modules/github-idp/ports.ts` | 新設 | GitHub・署名・印のポートと、処理が受ける依存の型 | `core/clock`・`core/log` | `github-idp/ports` | 型だけ |
| `apps/api/src/modules/github-idp/http.ts` | 新設 | 問い合わせとフォームの引数を読み、応答を組む | `core/dispatch` | `github-idp/http` | `readParams`・`jsonResponse`・`redirectResponse`（新設） |
| `apps/api/src/modules/github-idp/index.ts` | 新設 | 経路で 5 つの端点へ振り分け、要求ごとのログを書く | 端点の 4 ファイル・`http.ts` | `github-idp` | `createGithubIdpHandler`・`discoveryDocument`（新設） |
| `apps/api/src/modules/github-idp/authorize.ts` | 新設 | 認可の要求を照合し、GitHub の認可へ送る | `http.ts` | `github-idp/authorize` | `authorizeEndpoint`・`githubPromptOf`（新設） |
| `apps/api/src/modules/github-idp/token.ts` | 新設 | 認可コードを交換し、印を書き、ID token を返す | `ports.ts`・`id-token.ts` | `github-idp/token` | `tokenEndpoint`・`tokenErrorOf`（新設） |
| `apps/api/src/modules/github-idp/userinfo.ts` | 新設 | GitHub の token で利用者とメールアドレスを読む | `ports.ts` | `github-idp/userinfo` | `userinfoEndpoint`・`bearerTokenOf`（新設） |
| `apps/api/src/modules/github-idp/keys.ts` | 新設 | 公開鍵を JWK にし、公開鍵の端点を返す | `node:crypto`・`ports.ts` | `github-idp/keys` | `jwksEndpoint`・`publicJwkOf`（新設） |
| `apps/api/src/modules/github-idp/id-token.ts` | 新設 | ID token のヘッダーとペイロードを組み、署名のポートで署名する | `keys.ts`・`ports.ts` | `github-idp/id-token` | `signIdToken`（新設） |
| `apps/api/src/modules/github-idp/github-client.ts` | 新設 | GitHub の 3 つの呼び出しをポートの形へ包む | `core/outbound` | `github-idp/github-client` | `createGithubClient`（新設） |
| `apps/api/src/modules/github-idp/kms-signer.ts` | 新設 | KMS の `Sign` と `GetPublicKey` を署名のポートへ包む | `@aws-sdk/client-kms` | `github-idp/kms-signer` | `createKmsSigner`（新設） |
| `apps/api/src/modules/github-idp/code-marks.ts` | 新設 | 認可コードの印を無いときだけ書く | `core/conditional-write`・`contracts/rows/users` | `github-idp/code-marks` | `createCodeMarks`・`codeDigestOf`（新設） |
| `apps/api/src/entries/github-idp-fn.ts` | 新設 | 設定とポートの実装を組み、Lambda の起点を出す | `modules/github-idp/`・`core/outbound`・`core/db` | `entries/github-idp-fn` | `defaultGithubIdpDeps`・`handler`（新設） |
| `apps/api/package.json`・`package-lock.json` | 変更 | KMS の SDK（`@aws-sdk/client-kms`、ほかの SDK と同じ版）を足す | — | — | 無し |
| `infra/lib/naming.ts` | 変更 | 仲介の関数と秘密の入れ物の名前、利用者プールの戻り先の URL を出す | — | `naming` | `appResourceNames`（変更。返す名前を足す）・`idpResponseUrl`（新設）・`googleRedirectUri`（中身だけ変更） |
| `infra/lib/app-stack.ts` | 変更 | 設定に応じて秘密の入れ物・鍵・仲介の関数・経路・IdP を合成する | `naming.ts`・`contracts/settings` | `app-stack` | `AppStack` のコンストラクター（変更）・`addLogin`（シグネチャを変更）・`addGithubIdp`（新設）・`throttleRoutes`（新設） |
| `infra/lib/app-bootstrap-template.ts` | 変更 | アプリ専用の bootstrap の実行の方針と権限の境界に、署名の KMS の鍵の許可を足す | `naming.ts` | `app-bootstrap-template` | 無し（`EXECUTION_ALLOW`・`APP_BOUNDARY` の値と、資源の形・条件の指定だけ） |
| `infra/setup/missing-settings.ts` | 変更 | GitHub の client ID が無い設置へ、OAuth App を作る手順を示す | `naming.ts` | `missing-settings` | `checkGithubClientId`（新設）。`MISSING_CHECKS` に 1 行足す |

`googleRedirectUri` は、新設の `idpResponseUrl` を呼ぶ形に中身だけを変える。シグネチャと返す値は変えないため、関数の仕様には書かない。

## GitHub のサインインの仲介の処理

満たす決定: 決定 2・3・5・6、受け入れ条件 2・3・5・11・13〜15・17

この節は `apps/api/src/modules/github-idp/` の全体である。外から呼ばれる 5 つの端点のコントラクト（入力・成功・失敗の状態と本文）は、設計書の「入出力のコントラクト」が持つ。ここはそのコントラクトを満たす内部の関数だけを書く。

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `readGithubIdpConfig` | `config.ts` | 新設 | `(env: Readonly<Record<string, string \| undefined>>) => GithubIdpConfig \| null` | 6 つの環境変数を読んで照合し、1 つでも欠けるか形が違えば `null` を返す |
| `readParams` | `http.ts` | 新設 | `(raw: string \| undefined) => { ok: true; params: ReadonlyMap<string, string> } \| { ok: false }` | `application/x-www-form-urlencoded` の文字列を読み、同じ名前が 2 回出たら拒む |
| `jsonResponse` | `http.ts` | 新設 | `(status: number, body: unknown, headers?: Record<string, string>) => HttpResponse` | JSON の本文と `Cache-Control: no-store` を持つ応答を組む |
| `redirectResponse` | `http.ts` | 新設 | `(location: string) => HttpResponse` | 302 と `Location` と `Cache-Control: no-store` を持つ応答を組む |
| `createGithubIdpHandler` | `index.ts` | 新設 | `(deps: GithubIdpDeps) => (event: APIGatewayProxyEventV2, context: Context) => Promise<APIGatewayProxyResultV2>` | HTTP メソッドとパスで 5 つの端点へ振り分け、投げた例外を 503 にし、要求ごとに 1 行のログを書く |
| `discoveryDocument` | `index.ts` | 新設 | `(config: GithubIdpConfig) => Record<string, unknown>` | 発見の文書の本文を設定から組む |
| `authorizeEndpoint` | `authorize.ts` | 新設 | `(query: ReadonlyMap<string, string>, config: GithubIdpConfig) => HttpResponse` | 戻り先と client ID を照合し、GitHub の認可の URL へ 302 で送る |
| `githubPromptOf` | `authorize.ts` | 新設 | `(prompt: string \| undefined) => "select_account" \| null` | 空白で区切った `prompt` に `login` か `select_account` があれば `select_account` を返す |
| `tokenEndpoint` | `token.ts` | 新設 | `(form: ReadonlyMap<string, string>, deps: EndpointDeps) => Promise<HttpResponse>` | 要求を照合し、GitHub と交換し、印を書き、利用者を読み、ID token を返す |
| `tokenErrorOf` | `token.ts` | 新設 | `(result: Exclude<ExchangeResult, { kind: "ok" }>) => { status: 400 \| 503; error: "invalid_client" \| "invalid_grant" \| "temporarily_unavailable" }` | GitHub との交換の失敗を RFC 6749 の誤りへ対応づける |
| `userinfoEndpoint` | `userinfo.ts` | 新設 | `(authorization: string \| undefined, deps: EndpointDeps) => Promise<HttpResponse>` | GitHub の `/user` と `/user/emails` を読み、`sub`・`email`・`email_verified` を返す |
| `bearerTokenOf` | `userinfo.ts` | 新設 | `(header: string \| undefined) => string \| null` | `Authorization` のヘッダーから Bearer の token を取り出す |
| `jwksEndpoint` | `keys.ts` | 新設 | `(deps: EndpointDeps) => Promise<HttpResponse>` | 設定のすべての枠の公開鍵を JWK の集まりにして返す |
| `publicJwkOf` | `keys.ts` | 新設 | `(spkiDer: Uint8Array) => PublicJwk` | KMS の公開鍵（DER の SubjectPublicKeyInfo）を RSA の JWK にし、`kid` を付ける |
| `signIdToken` | `id-token.ts` | 新設 | `(claims: IdTokenClaims, signer: SignerPort, slot: string) => Promise<string>` | ヘッダーとペイロードを base64url にし、署名のポートで署名した JWS の compact の形を返す |
| `createGithubClient` | `github-client.ts` | 新設 | `(deps: OutboundDeps) => GithubPort` | GitHub の交換・`/user`・`/user/emails` を `callHttp` で呼び、結果をポートの形へ対応づける |
| `createKmsSigner` | `kms-signer.ts` | 新設 | `(client: KMSClient, keys: readonly SigningKeySlot[]) => SignerPort` | 枠の名前から鍵を引き、`Sign` と `GetPublicKey` を呼ぶ。公開鍵は実行環境ごとにキャッシュする |
| `createCodeMarks` | `code-marks.ts` | 新設 | `(db: Db, clock: Clock) => CodeMarkPort` | 認可コードの印の行を、無いときだけ書く |
| `codeDigestOf` | `code-marks.ts` | 新設 | `(code: string) => string` | 認可コードの SHA-256 の 16 進を返す |

- `readGithubIdpConfig`
  - 事前条件: 入口が `process.env` を渡す
  - 事後条件: 返した設定の `signingKeys` は 1〜2 個で、`activeSlot` はそのどれかに当たる。`issuer` と `redirectUri` は `https:` で始まる
- `createGithubIdpHandler`
  - 事前条件: `deps.config` が `null` でも作れる（要求のたびに 503 を返す）
  - 事後条件: どの応答も `Cache-Control: no-store` を持ち、500 を返さない
  - 副作用: 要求ごとに 1 行のログ（「ログと記録の出力」）
- `authorizeEndpoint`
  - 事後条件: 400 のときは `Location` を持たない。302 の `Location` は `https://github.com/login/oauth/authorize` か、照合した `redirect_uri` のどちらかに限る
- `tokenEndpoint`
  - 事前条件: `form` は `readParams` が読んだ本文。読めなかった本文は振り分けが 400 `invalid_request` にし、ここへ来ない
  - 事後条件: `id_token` を含む応答は、GitHub との交換と `/user` の読みに成功し、印の行を書けたときだけ返す。印の行は GitHub との交換に成功した後にだけ書く
  - 副作用: GitHub への POST 1 回と GET 1 回、`db-users` への条件付きの書き込み 1 回、KMS の `Sign` 1 回。公開鍵がキャッシュに無ければ、KMS の `GetPublicKey` も 1 回
- `userinfoEndpoint`
  - 副作用: GitHub への GET 2 回
- `jwksEndpoint`
  - 副作用: キャッシュに無い枠ごとに KMS の `GetPublicKey` 1 回
- `createKmsSigner`
  - 副作用: KMS の `Sign`（`MessageType: RAW`・`SigningAlgorithm: RSASSA_PKCS1_V1_5_SHA_256`）と `GetPublicKey`
- `createCodeMarks`
  - 副作用: `db-users` への `putIfAbsent` 1 件の `writeAtomically`

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `createGithubIdpHandler` | 設定が無い | 環境変数の欠け・形の違い（反映の誤り） | `deps.config === null` | 止める | 503。token の経路は `temporarily_unavailable` の本文 | 反映を直すまで通らない |
| `createGithubIdpHandler` | 経路が無い | 5 つの経路の外のHTTP メソッドとパス | 振り分けの表 | 止める | 404 | 再実行しても通らない |
| `createGithubIdpHandler` | 端点が投げた | 署名のポート・印のポートの失敗のうち端点が扱わなかったもの | 振り分けの `try` | 止める | 503（token の経路は `temporarily_unavailable` の本文） | 利用者プールがサインインを失敗にし、利用者がやり直す |
| `readParams` | 同じ名前が 2 回 | 改ざんか壊れた要求 | 読みの中 | 呼び出し元へ返す | 認可: 400。token: 400 `invalid_request` | 再実行しても通らない |
| `authorizeEndpoint` | `client_id` か `redirect_uri` が違う | 偽の認可の要求 | 照合 | 止める | 400 の本文（どこへも送らない） | 再実行しても通らない |
| `authorizeEndpoint` | `response_type` が `code` でない | 利用者プールの設定の違い | 照合 | 呼び出し元へ返す | 戻り先へ `error=unsupported_response_type` と `state` を付けて 302 | 再実行しても通らない |
| `tokenEndpoint` | `grant_type` が違う | 利用者プールの設定の違い | 照合 | 呼び出し元へ返す | 400 `unsupported_grant_type` | 再実行しても通らない |
| `tokenEndpoint` | `client_id` の違い・`client_secret` の欠け | 偽の要求 | 照合（GitHub へ送る前） | 呼び出し元へ返す | 400 `invalid_client` | 印を書かない |
| `tokenEndpoint` | `redirect_uri` の違い・`code` の欠け | 偽の要求 | 照合（GitHub へ送る前） | 呼び出し元へ返す | 400 `invalid_grant`（`code` の欠けは `invalid_request`） | 印を書かない |
| `tokenEndpoint` | GitHub が交換を拒む・届かない | `tokenErrorOf` の表 | `github.exchangeCode` の結果 | 呼び出し元へ返す | 400 `invalid_client`・`invalid_grant` か 503 `temporarily_unavailable` | 印を書かない。届かないときは利用者がサインインをやり直す |
| `tokenEndpoint` | 印の行が既にある | 同じ認可コードの 2 回目の交換 | `marks.markUsed` が `already_used` | 呼び出し元へ返す | 400 `invalid_grant` | 再実行しても通らない |
| `tokenEndpoint` | 印を書けない | `db-users` に届かない（`WriteUnavailableError`） | `marks.markUsed` が投げる | 呼び出し元へ返す | 503 `temporarily_unavailable` | 印は無い。GitHub の側のコードは使用済みなので、利用者はサインインをやり直す |
| `tokenEndpoint` | `/user` を読めない | GitHub が token を拒む・届かない | `github.readUser` の結果 | 呼び出し元へ返す | 拒む: 400 `invalid_grant`。届かない: 503 `temporarily_unavailable` | 印は残る（コードは GitHub の側で使用済み）。利用者はサインインをやり直す |
| `tokenEndpoint` | 署名できない | KMS に届かない・権限が無い | `signIdToken` が投げる | 呼び出し元へ返す | 503 `temporarily_unavailable` | 印は残る。利用者はサインインをやり直す |
| `userinfoEndpoint` | Bearer の token が無い | 要求の誤り | `bearerTokenOf` が `null` | 呼び出し元へ返す | 401 と `WWW-Authenticate: Bearer error="invalid_token"` | 再実行しても通らない |
| `userinfoEndpoint` | GitHub が token を拒む | token の期限切れ・取り消し | `readUser`・`readPrimaryEmail` が `token_rejected` | 呼び出し元へ返す | 401 と `WWW-Authenticate: Bearer error="invalid_token"` | 再実行しても通らない |
| `userinfoEndpoint` | GitHub に届かない | GitHub の障害・時間切れ | `unavailable` | 呼び出し元へ返す | 503 | 利用者プールがサインインを失敗にし、利用者がやり直す |
| `jwksEndpoint` | 公開鍵を読めない | KMS に届かない・権限が無い | `signer.publicKey` が投げる | 呼び出し元へ返す | 503 | キャッシュに残さない。次の要求で読み直す |
| `createKmsSigner` | 知らない枠の名前 | 設定と呼び出しの食い違い（実装の誤り） | 枠の引き当て | 止める（`Error` を投げる） | 振り分けが 503 にする | 実装を直す |
| `createKmsSigner` | KMS の呼び出しの失敗 | 届かない・権限・鍵が削除の予約の中 | SDK の例外 | 呼び出し元へ返す（例外のまま投げる） | 呼んだ端点が 503 にする | `publicKey` は失敗した Promise をキャッシュから消し、次の呼び出しで読み直す |
| `createGithubClient` | `callHttp` の `InsecureUrlError` | URL の定数の誤り（実装の誤り） | `callHttp` | 止める（投げる） | 振り分けが 503 にする | 実装を直す |
| `createCodeMarks` | 表が断った | 行の形の誤り（実装の誤り） | `writeAtomically` が元の例外を投げる | 止める（投げる） | 振り分けが 503 にする | 実装を直す |

### 処理の手順

GitHub の応答を、ポートの結果と `tokenErrorOf` の誤りへ対応づける表は次のとおりである。GitHub の交換の端点は、拒否を 200 と本文の `error` で返す（STD3）。HTTP の状態コードだけを見て成功にしない。

| 呼び出し | 条件の組み合わせ | ポートの結果 | `tokenErrorOf` |
| --- | --- | --- | --- |
| 交換（`POST https://github.com/login/oauth/access_token`） | 200 で本文に文字列の `access_token` がある | `ok` | — |
| 交換 | 200 で `error` が `incorrect_client_credentials`、または 401 | `client_rejected` | 400 `invalid_client` |
| 交換 | 200 で `error` がそれ以外（`bad_verification_code`・`redirect_uri_mismatch` など）、または 401 以外の 4xx | `grant_rejected` | 400 `invalid_grant` |
| 交換 | 状態 0（時間切れ・届かない）か 5xx、または 200 で `access_token` も `error` も無い | `unavailable` | 503 `temporarily_unavailable` |
| `/user` | 200 で `id` が正の整数 | `ok`（`id`） | — |
| `/user` | 401 | `token_rejected` | — |
| `/user` | それ以外（403 の回数の制限・5xx・状態 0・`id` の欠け） | `unavailable` | — |
| `/user/emails` | 200 で配列。`primary` が真の要素があれば、その `email` と `verified` | `ok`（要素か `null`） | — |
| `/user/emails` | 403・404（スコープ `user:email` が無い） | `ok`（`null`） | — |
| `/user/emails` | 401 | `token_rejected` | — |
| `/user/emails` | それ以外 | `unavailable` | — |

`tokenEndpoint` の照合は次の順に行う。前の照合で外れたら、後ろは行わない。

| 順 | 照合 | 外れたときの応答 |
| --- | --- | --- |
| 1 | `grant_type` が `authorization_code` | 400 `unsupported_grant_type` |
| 2 | `client_id` が設定と一致し、`client_secret` が空でない | 400 `invalid_client` |
| 3 | `code` が空でない | 400 `invalid_request` |
| 4 | `redirect_uri` が設定の戻り先と完全に一致 | 400 `invalid_grant` |
| 5 | GitHub との交換（`code_verifier` はあれば渡す） | `tokenErrorOf` |
| 6 | 印の行を無いときだけ書く | 400 `invalid_grant`・503 |
| 7 | `/user` を読む | 400 `invalid_grant`・503 |
| 8 | ID token に署名する（`iat` は時計の秒、`exp` は `iat` + 300） | 503 |

`authorizeEndpoint` は、`client_id` と `redirect_uri` を `response_type` より先に照合する。戻り先を確かめる前に、要求の中の `redirect_uri` へ送らないためである。

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `GithubIdpConfig` | 型 | `config.ts` | `{ issuer; clientId; redirectUri; signingKeys: readonly SigningKeySlot[]; activeSlot; usersTable }` |
| `SigningKeySlot` | 型 | `ports.ts` | `{ slot: string; keyArn: string }` |
| `GithubPort`・`ExchangeResult`・`ReadResult<T>` | 型 | `ports.ts` | 結果は `kind` で分ける判別の共用体（「処理の手順」の表のポートの結果） |
| `SignerPort` | 型 | `ports.ts` | `{ sign(slot, message: Uint8Array): Promise<Uint8Array>; publicKey(slot): Promise<Uint8Array> }` |
| `CodeMarkPort` | 型 | `ports.ts` | `{ markUsed(code: string): Promise<"marked" \| "already_used"> }` |
| `GithubIdpDeps` | 型 | `ports.ts` | `{ config: GithubIdpConfig \| null; github; signer; marks; clock; log: (context: LogContext) => Logger }` |
| `EndpointDeps` | 型 | `ports.ts` | `GithubIdpDeps` の `config` を `GithubIdpConfig` に絞り、`log` を要求ごとの `Logger` にしたもの |
| `ID_TOKEN_TTL_S` | 定数 | `token.ts` | 300（設計書の「入出力のコントラクト」の 5 分） |
| `GITHUB_SCOPE` | 定数 | `authorize.ts` | `user:email` |
| GitHub の 3 つの URL | 定数 | `github-client.ts`（交換）・`authorize.ts`（認可） | `https://github.com/login/oauth/authorize`・`https://github.com/login/oauth/access_token`・`https://api.github.com` |
| GitHub の REST のヘッダー | 定数 | `github-client.ts` | `Accept: application/vnd.github+json`・`X-GitHub-Api-Version: 2022-11-28`・`User-Agent: nd-factory-github-idp`。交換は `Accept: application/json` |
| 外への呼び出しの方針 | 設定値 | `packages/contracts/data/retry-policies.json` | 既存の `http-github` を使う。交換（POST）は `idempotent: false`、`/user` と `/user/emails` は `idempotent: true` |
| KMS の呼び出しの方針 | 設定値 | 同上 | 既存の `aws-control`（`awsClient(KMSClient, "aws-control")`） |

環境変数は次の 6 つで、`infra/lib/app-stack.ts` の `addGithubIdp` だけが書き、`readGithubIdpConfig` だけが読む。

| 環境変数 | 値 |
| --- | --- |
| `GITHUB_IDP_ISSUER` | `<API の端点>/idp/github` |
| `GITHUB_CLIENT_ID` | `login.github.client_id` |
| `GITHUB_IDP_REDIRECT_URI` | `idpResponseUrl`（`<ログインのドメイン>/oauth2/idpresponse`） |
| `GITHUB_SIGNING_KEYS` | `[{"slot":"<枠>","key_arn":"<鍵の ARN>"}]` の JSON（`Stack.toJsonString`） |
| `GITHUB_ACTIVE_SIGNING_KEY` | `login.github.active_signing_key` |
| `USERS_TABLE` | `db-users` の表の名前 |

### 並行と排他

| 同時に走りうる処理 | 共有する資源 | 排他の取り方 | 冪等性と中断からの再開 |
| --- | --- | --- | --- |
| 同じ認可コードを持つ 2 つの token の要求（利用者プールの再送・認可コードを知った第三者） | `db-users` の `GHCODE#<code_sha256>` の行 | 印の行の `attribute_not_exists(pk)` の条件付きの書き込み（`putIfAbsent`）。GitHub が両方の交換に成功を返しても、行を書けた 1 つだけが ID token を返す | 冪等にしない。2 回目は `invalid_grant`。印を書いた後に中断したら、利用者はサインインをやり直す |
| 同じ実行環境の中の公開鍵の読み（公開鍵の端点と署名） | `createKmsSigner` の公開鍵のキャッシュ（枠の名前から、公開鍵を読む Promise への `Map`） | 同じ枠の読みは、キャッシュにある同じ Promise を待つ。失敗した Promise はキャッシュから消す | 公開鍵は鍵ごとに変わらないため、キャッシュは実行環境の寿命のあいだ持つ |

### ログと記録の出力

| 関数 | 出すもの | レベルまたは書き先 | 出さないもの |
| --- | --- | --- | --- |
| `createGithubIdpHandler` | 端点の名前（`authorize`・`token`・`userinfo`・`jwks`・`discovery`）・結果の種類（`ok` かエラーコード）・応答の状態・かかった時間 | 成功と 4xx は info、503 は error。ログの文脈の `fn` は `github-idp-fn` | 問い合わせとフォームの値（`code`・`state`・`client_secret`・`code_verifier`）、`Authorization` のヘッダー |
| `tokenEndpoint` | GitHub との交換の結果の種類（`client_rejected` など）と、GitHub の `error` の符号 | warn | `access_token`・ID token・GitHub の利用者 ID・メールアドレス |
| `createGithubClient` | `callHttp` が書く 1 行の概要（方針・相手 `github`・HTTP メソッド・状態・時間・分類） | `callHttp` の既存のレベル | URL・ヘッダー・本文（`callHttp` が出さない） |
| `createCodeMarks` | `writeAtomically` が書く 1 行の概要（表の名前・件の数・結果） | `writeAtomically` の既存のレベル | 行の値（鍵に使う認可コードの SHA-256 の値を含む） |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `readGithubIdpConfig` | `apps/api/src/entries/api-fn.ts` の `tableNamesOf` | `grep -n "export function" apps/api/src/entries/api-fn.ts` | 使えない（表の名前 10 個の組を返す。仲介は `USERS_TABLE` だけを読む） |
| `readParams` | 組み込みの `URLSearchParams` | Node.js の文書 | 使う（読みは `URLSearchParams` に任せ、名前の重なりだけを照合する） |
| `readParams` の呼び出し元 | `packages/core/src/dispatch/http.ts` の `decodeHttpBody` | `grep -n "^export" packages/core/src/dispatch/*.ts` | 使う（base64 の本文を戻す） |
| `jsonResponse`・`redirectResponse` | `packages/core/src/dispatch/http.ts` の `writeHttpResponse` | 同上 | 使えない（操作の結果の形だけを受け、302 と OAuth の誤りの本文を組めない）。型 `HttpResponse` は使う |
| `createGithubIdpHandler` | `apps/api/src/entries/api-fn.ts` の `createApiHandler` | 同上 | 使えない（操作の表を通す振り分けで、操作の外の 5 つの経路を通せない）。503 で終える形と、要求ごとにログの書き手を作る形は倣う |
| `discoveryDocument`・`authorizeEndpoint`・`githubPromptOf`・`tokenEndpoint`・`tokenErrorOf`・`userinfoEndpoint`・`bearerTokenOf`・`jwksEndpoint` | OIDC の提供者のライブラリ `oidc-provider` | 設計書の「外部の調査」の LIB3 | 使えない（決定 1。認可コードと token を自分で発行して持つ形になる） |
| `publicJwkOf` | `node:crypto` の `createPublicKey(...).export({ format: "jwk" })`・`createHash` | Node.js の文書 | 使う（`n` と `e` を得る。`kid` は DER の SHA-256 を base64url にした値） |
| `signIdToken` | `aws-jwt-verify`（`packages/core` の依存） | `packages/core/package.json` | 使えない（検証だけを持ち、署名を持たない）。JWT の署名のライブラリ（`jose` など）も、署名を KMS へ渡すインターフェースを持たないため使わない |
| `createGithubClient` | `packages/core/src/outbound.ts` の `callHttp` と方針 `http-github` | `grep -n "^export" packages/core/src/outbound.ts`・`packages/contracts/data/retry-policies.json` | 使う（時間切れ・再試行・ログの要約を持つ） |
| `createKmsSigner` | `packages/core/src/outbound.ts` の `awsClient` と方針 `aws-control` | 同上 | 使う（KMS のクライアントは入口が `awsClient` で作って渡す） |
| `createCodeMarks` | `packages/core/src/conditional-write.ts` の `putIfAbsent`・`rowToCreate`・`writeAtomically` | `grep -n "^export" packages/core/src/conditional-write.ts` | 使う（条件の外れは `{ ok: false }` で返り、届かないときは `WriteUnavailableError`） |
| `codeDigestOf` | `packages/contracts/src/sha256.ts` の `sha256` | ファイルの頭のコメント | 使えない（秘密の値のハッシュには使わない決まり）。`packages/core/src/auth/tokens.ts` と同じく `node:crypto` の `createHash` を使う |

### 単体テストの観点

テストは `apps/api/test/github-idp.test.ts` に置き、GitHub・署名・印のポートを差し替える。署名のポートの差し替えは、テストの中で作った RSA の鍵（`node:crypto` の `generateKeyPairSync`）で署名と公開鍵を返す。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `readGithubIdpConfig` | 6 つがそろえば設定を返す | 枠が 2 つ | 1 つ欠ける・`GITHUB_SIGNING_KEYS` が JSON でない・`active` が枠に無い → `null` |
| `readParams` | 名前と値の組を返す | 空の文字列・`+` と `%20` | 同じ名前が 2 回 → `ok: false` |
| `createGithubIdpHandler` | 5 つの経路がそれぞれの端点へ届く | — | 設定が `null` → 503。知らない経路 → 404。端点が投げる → 503。どの応答も `no-store` を持つ |
| `discoveryDocument` | 4 つの端点の URL が `issuer` の下にあり、設計書の値を持つ | — | — |
| `authorizeEndpoint` | GitHub へ 302 し、`client_id`・`redirect_uri`・`state` をそのまま、`scope` を `user:email` にする | `code_challenge` があれば渡し、無ければ付けない | `redirect_uri` の違い（前方一致・末尾の `/` の違いを含む）・`client_id` の違い → 400 で `Location` が無い。`response_type` の違い → 戻り先へ `unsupported_response_type` |
| `githubPromptOf` | `login` → `select_account`、`select_account` → `select_account` | `consent login` のような複数の値 | 無い・`consent` だけ → `null` |
| `tokenEndpoint` | `access_token`・`token_type`・`id_token`・`scope` を返し、`id_token` の `sub` が GitHub の `id` の 10 進で `login` を含まない | 印の行が書かれた後の 2 回目 → `invalid_grant` | 照合の順の表の行ごと。GitHub が拒むか届かないときは印のポートが呼ばれない。どの失敗の本文にも `id_token` が無い |
| `tokenErrorOf` | 対応づけの表の行ごと | — | — |
| `userinfoEndpoint` | `sub`・`email`・`email_verified` を返す | 主のアドレスが未検証 → `email_verified: false`。主のアドレスが無い・403 → `sub` と `email_verified: false` だけ | token が無い・GitHub が 401 → 401 と `WWW-Authenticate`。届かない → 503 |
| `bearerTokenOf` | `Bearer abc` → `abc` | 小文字の `bearer` | 無い・`Basic` → `null` |
| `jwksEndpoint` | 枠の数だけ JWK を返し、`kid` が `publicJwkOf` と一致する | 枠が 2 つ | 署名のポートが投げる → 503 |
| `publicJwkOf` | `kty: RSA`・`use: sig`・`alg: RS256`・`n`・`e`・`kid` を持ち、`node:crypto` の `verify` で使える | — | — |
| `signIdToken` | ヘッダーの `kid` が署名に使った枠の公開鍵の指紋で、ペイロードが `iss`・`sub`・`aud`・`iat`・`exp` を持ち、公開鍵で検証できる | `exp` が `iat` + 300 | 署名のポートが投げる → そのまま投げる |
| `createGithubClient` | 対応づけの表の行ごと（`fetch` を差し替えた `callHttp`） | — | 交換の 200 と `error` を成功にしない |
| `createKmsSigner` | 同じ枠の 2 回目の `publicKey` は KMS を呼ばない | — | 知らない枠 → 投げる。`GetPublicKey` の失敗の後の次の呼び出しは KMS を呼び直す |
| `createCodeMarks` | 無ければ `marked`。行の鍵が `GHCODE#<code_sha256>` で、`expire_at` が `used_at` の 15 分後 | — | 条件の外れ → `already_used`。届かない → `WriteUnavailableError` を投げる |
| `codeDigestOf` | `node:crypto` の SHA-256 の 16 進と一致する | — | — |
| ログ（全体） | — | — | 成功と失敗のどの経路でも、ログの出力に `code`・`client_secret`・`access_token`・`id_token`・GitHub の `id`・メールアドレスの値が現れない（受け入れ条件 17） |

## 仲介の関数の入口

満たす決定: 決定 6、受け入れ条件 17

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `defaultGithubIdpDeps` | `apps/api/src/entries/github-idp-fn.ts` | 新設 | `(env: Readonly<Record<string, string \| undefined>>, clients?: { dynamo?: DynamoDBDocumentClient; kms?: KMSClient }) => GithubIdpDeps` | 設定を読み、時計・ログ・GitHub のポート・KMS の署名のポート・印のポートを組む |
| `handler` | 同上 | 新設 | `(event: APIGatewayProxyEventV2, context: Context) => Promise<APIGatewayProxyResultV2>` | 実行環境ごとに 1 回 `createGithubIdpHandler(defaultGithubIdpDeps(process.env))` を組んで出す |

- `defaultGithubIdpDeps`
  - 事後条件: 設定が `null` でも依存を返す（`createGithubIdpHandler` が要求ごとに 503 にする）。秘密の値の置き場を読むクライアントを作らない
  - 副作用: 無し（クライアントを作るだけで、呼ばない）

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `defaultGithubIdpDeps` | 設定を読めない | 環境変数の欠け | `readGithubIdpConfig` が `null` | 既定値で続ける（`config: null`） | 要求ごとに 503 | 反映を直す |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `defaultGithubIdpDeps` | `api-fn.ts` の `defaultApiDeps`・`packages/core` の `createClock`・`createLogger`・`createDb`・`dynamoDocumentClient`・`awsClient` | `grep -n "^export" packages/core/src/*.ts` | `defaultApiDeps` は使えない（操作の振り分けの依存を組む）。部品は使う。`createDb` には `users` だけを実の名前にした表の名前を渡す |
| `handler` | `api-fn.ts` の `handler` | 同上 | 形を倣う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `defaultGithubIdpDeps` | 環境変数がそろえば `config` が `null` でない | — | 環境変数が欠ければ `config` が `null` で、返した依存で組んだ処理は 503 を返す |

## 使った認可コードの印の行

満たす決定: 決定 2、受け入れ条件 15

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `githubCodeKey` | `packages/contracts/src/rows/users.ts` | 新設 | `(row: GithubCodeRow) => RowKey` | `{ pk: "GHCODE#<code_sha256>", sk: "GHCODE" }` を返す |

行の形と、それを使う所は次のとおりである。

- 行の形 `githubCodeRow` は、次の値にする

  ```ts
  versionlessRow(1, { code_sha256: sha256Hex, used_at: utcDateTime, expire_at: expireAt })
  ```

- 読み書きの部品 `githubCodeCodec` を、`sessionRevocationCodec` と同じ形で足す
- 鍵を列から組むため、行は列 `code_sha256` を持つ（設計書の「データ構造」の列。値は `pk` の `GHCODE#` の後ろと同じ）
- `incarnation` は、`putIfAbsent` が書くときにどの行にも足す共通の列なので、行の形には書かない
- `packages/contracts/src/tables.ts` の `users` の表に、次の行の種類を足す

  ```ts
  { name: "github_code", skPattern: /^GHCODE$/, codec: githubCodeCodec, writes: "append" }
  ```

- 行の見本（`packages/contracts/test/fixtures/rows.ts`）にも 1 行足す

### 内部のデータと定数

| 名前 | 種類 | 保存先 | 既定値 |
| --- | --- | --- | --- |
| `GITHUB_CODE_KEEP_MS` | 定数 | `packages/contracts/src/rows/users.ts` | `15 * 60 * 1000`（設計書の「データ構造」の 15 分）。`expire_at` は `expireAtSeconds(used_at のミリ秒 + GITHUB_CODE_KEEP_MS)` |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `githubCodeKey` | 同じファイルの `sessionRevocationKey`・`rows/common.ts` の `versionlessRow`・`expireAt` | `grep -n "^export" packages/contracts/src/rows/*.ts` | 鍵の関数は行の種類ごとに持つ決まりのため新設する。行の形の部品は使う |

### 単体テストの観点

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `githubCodeKey` | 鍵が `GHCODE#<code_sha256>` と `GHCODE` | — | — |
| `githubCodeRow`（`packages/contracts/test/rows.test.ts` の見本の照合） | 見本の行が形を通り、行の種類の表で `github_code` に当たる | — | `code_sha256` が 64 字の 16 進でない → 形が拒む |

## 設定の形

満たす決定: 決定 4、受け入れ条件 4・18

`login` に任意の `github` を足す。キーの意味と、書いたキーで合成するものは設計書の「入出力のコントラクト」が持つ。

```ts
github: z.strictObject({
  client_id: z.string().min(1, "空にできない").optional(),
  signing_keys: z.array(z.string().regex(SIGNING_KEY_SHAPE, ...)).min(1).max(2).refine(重なりが無い, "枠の名前を重ねない"),
  active_signing_key: z.string(),
}).refine((g) => g.signing_keys.includes(g.active_signing_key), { path: ["active_signing_key"], message: "signing_keys のどれかにする" })
  .optional(),
```

`SIGNING_KEY_SHAPE` は `/^[a-z0-9]{1,16}$/` で、`settings.ts` の 1 か所に置く。`refine` の 2 つは JSON Schema に出ないため、`parseSettings` だけが照合する。`npm run generate` が作り直す `packages/contracts/schema/settings.schema.json` と `infra/settings.example.json` は、形と型と枠の数だけを持つ。新設する関数は無い。

### 単体テストの観点

`packages/contracts/test/settings.test.ts` に置く。

| 対象 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `parseSettings` | `login.github` が無い設定・3 つのキーがそろう設定が通る | 枠が 1 つと 2 つ・枠の名前が 16 字 | 枠が 0 個と 3 個・同じ枠の名前・`active_signing_key` が枠に無い・`client_id` はあるが `signing_keys` が無い・枠の名前に大文字や 17 字 → それぞれ `login.github.<キー>` を頭に置いた誤りを返す |

## アプリのスタック

満たす決定: 決定 4・6、受け入れ条件 4・16〜19

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `AppStack` のコンストラクター | `infra/lib/app-stack.ts` | 変更 | 変えない | `db-users` の表を作り、`addLogin` に `login` の設定を渡す。`login_ready` の条件を変え、API を作った後に `login.github.client_id` があれば `addGithubIdp` を呼ぶ |
| `addLogin` | 同上 | 変更 | 前: `(names, clientId: string \| undefined, webRoot: string) => { userPool; client }`。後: `(names, login: Settings["login"], webRoot: string) => { userPool; client; githubSecret: Secret \| undefined }` | `login.github` があれば秘密の値の入れ物 `github-oauth` を作り、`client_id` があれば画面のアプリのクライアントの許す IdP に `github` を足す |
| `addGithubIdp` | 同上 | 新設 | `(props: { names: AppResourceNames; github: { clientId: string; signingKeys: readonly string[]; activeSigningKey: string }; secret: Secret; userPool: UserPool; client: UserPoolClient; api: HttpApi; table: TableV2; redirectUri: string }) => void` | 署名の鍵・仲介の関数・5 つの経路・スロットル・利用者プールの OIDC の IdP `github` を作り、依存を張る |
| `throttleRoutes` | 同上 | 新設 | `(api: HttpApi, routeKeys: readonly string[], limit: { rate: number; burst: number }) => void` | HTTP API の既定のステージの経路ごとの設定に、渡した経路のスロットルを書く |
| `appResourceNames` | `infra/lib/naming.ts` | 変更 | 変えない（返す値に `githubSecret`・`githubIdpFunction` を足す） | `githubSecret` は `secretName(s, "github-oauth")`、`githubIdpFunction` は `resourceName(s, "github-idp")` |
| `idpResponseUrl` | `infra/lib/naming.ts` | 新設 | `(s: Naming, region: string) => string` | 利用者プールが IdP から戻りを受ける URL（`<ログインのドメイン>/oauth2/idpresponse`）を返す |

- `AppStack` のコンストラクター
  - 事後条件:
    - `db-users` の表が、`login.github` の有無によらず 1 つある。`new ServiceTable(this, "DbUsers", { purpose: "users", names: s })` で作るので、名前・鍵・索引・TTL（`expire_at`）・残す設定は表の仕様（`tables.ts`）が決める。仲介には `table` として渡し、表の名前を `USERS_TABLE` に入れる
    - この表を最初に作るのはこの課題である。後に入る利用者とチームの課題（#4）も、同じ構成の ID（CDK のコンストラクト ID）`DbUsers` の表を使う。構成の ID を変えると、表が作り直される
    - 今の `accounts` の表（構成の ID `UsersTable`）と、それを使う `UsersFunction` は変えない
    - `webConfig.login_ready` は、`login.google.client_id` か `login.github.client_id` があれば真にする。偽のままだと、画面（`apps/web/src/app/boot.ts`）はサインインへ送らず、設定の待ちを示す
- `addLogin`
  - 事後条件: `supportedIdentityProviders` は、Google の `client_id` があれば `GOOGLE` を持つ。GitHub の `client_id` があれば `custom("github")` を持つ。どちらも無いときだけ、これまでどおり `COGNITO` にする。`login.github` が無い設定のログインの資源は、これまでと同じになる
- `addGithubIdp`
  - 事後条件:
    - 枠ごとに KMS の鍵（`KeySpec.RSA_2048`・`KeyUsage.SIGN_VERIFY`・`RemovalPolicy.DESTROY`）が 1 本ある。構成の ID は `GithubSigningKey-<枠>` にし、枠の名前が同じ間は同じ鍵を保つ
    - 仲介の関数の権限は、`active_signing_key` の鍵の `kms:Sign`、すべての枠の鍵の `kms:GetPublicKey`、`db-users` の `dynamodb:PutItem` だけである。秘密の値の置き場の権限を持たない。GitHub の client secret は、利用者プールが token の要求の本文に載せて送ってくる（利用者プールは秘密の値の置き場の動的参照で値を受ける）。仲介はそれを GitHub との交換にそのまま渡すだけなので、読む権限が要らない
    - 5 つの経路は仲介の関数へつながり、認可を付けない
    - IdP `github` の `clientSecret` は動的参照の文字列で、値を持たない。文字列は `SecretValue.secretsManager(secret.secretArn).unsafeUnwrap()` で作る
    - IdP `github` は `endpoints` に 4 つの URL を明示する。`attributeRequestMethod` は `GET`、`scopes` は `["openid"]` にする。`attributeMapping` は `email` と `emailVerified` の 2 つにする
    - IdP は仲介の関数と 5 つの経路に依存し、画面のアプリのクライアントは IdP に依存する
  - 副作用: 合成の結果に資源を足す
- `throttleRoutes`
  - 事後条件: 既定のステージ（`CfnStage`）の `routeSettings` に、経路ごとの `throttlingRateLimit: 5`・`throttlingBurstLimit: 10` がある
  - 経路のキー `GET /idp/github/.well-known/openid-configuration` は `.` を含むため、`addPropertyOverride` の点で区切るパスでは書けない。`CfnStage` の `routeSettings` の値をまとめて代入する

仲介の関数は `NodejsFunction`（構成の ID `GithubIdpFunction`、名前 `githubIdpFunction`）にする。束ね方・実行環境・アーキテクチャは `UsersFunction` と同じにする。記憶域は 256 MB、時間の上限は 35 秒にする。方針 `http-github` の全体の期限 30 秒より長くし、GitHub の呼び出しの途中で関数が切られないようにするためである。利用者プールが待つ時間はこれより短いかもしれない（設計書の「未確認のまま残ること」）。

### 異常系の処理

| 関数 | 失敗 | 原因 | 検出する場所 | 扱い | 利用者に見える出力と終了コード | 後始末と再実行の可否 |
| --- | --- | --- | --- | --- | --- | --- |
| `addGithubIdp` | 既定のステージが無い | `HttpApi` を `createDefaultStage: false` で作った（実装の誤り） | `api.defaultStage` が `undefined` | 止める（合成の中で投げる） | `nd-setup diff` が合成の誤りで止まる | 実装を直す |
| `addLogin` | — | 設定の形は `parseSettings` が照合済み | — | — | — | — |

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `addGithubIdp` | `infra/lib/api-routes.ts` の `ApiRoutes` | `grep -n "^export" infra/lib/*.ts` | 使えない（`routes.json` の POST の操作だけをつなぐ）。経路は `api.addRoutes` で足す |
| `throttleRoutes` | `HttpApi` の `HttpStage` の `throttle` | CDK の文書 | 使えない（ステージの全体の既定値だけを持ち、経路ごとの値を持たない）。`CfnStage` の `routeSettings` を書く |
| `idpResponseUrl` | `infra/lib/naming.ts` の `googleRedirectUri` | 同上の grep | 名前が Google に限るため新設し、`googleRedirectUri` は `idpResponseUrl` を呼ぶ形にして同じ URL を 1 か所で作る |

### 単体テストの観点

`infra/test/app-stack-login.test.ts` と `infra/test/naming.test.ts` に置く。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `AppStack` | `db-users` の表（`acme-test-db-users`）があり、TTL の属性が `expire_at` で有効、削除の方針が `Retain`。仲介の関数の `USERS_TABLE` と `dynamodb:PutItem` がこの表を指す。GitHub の `client_id` だけを書いた設定で、配信する `config.json` の値の `login_ready` が真 | `login.github` が無くても `db-users` がある。Google の `client_id` だけでも `login_ready` が真。どちらも無ければ偽 | — |
| `addLogin` | `login.github` が無い → `github-oauth` も IdP `github` も無く、これまでの照合が通る（受け入れ条件 18・19） | `login.github` があり `client_id` が無い → `github-oauth` だけがある。Google の `client_id` が無く GitHub だけある → 許す IdP が `github` だけ | — |
| `addGithubIdp` | 枠の数だけ KMS の鍵がある。`kms:Sign` が `active_signing_key` の鍵だけに付き、`kms:GetPublicKey` がすべての枠に付く。仲介の関数が `api-fn` と別で、`secretsmanager:GetSecretValue` を持たない。IdP の client secret が `{{resolve:secretsmanager:...}}`。Google の IdP の設定が仲介の URL を持たない | 枠が 2 つ | — |
| `throttleRoutes` | 5 つの経路のそれぞれに毎秒 5・バースト 10 が付く | `.well-known` を含む経路のキー | — |
| `appResourceNames`・`idpResponseUrl` | 名前が `<prefix>-<environment>-github-idp` と `<prefix>/<environment>/github-oauth`、URL が `googleRedirectUri` と同じ | — | — |

## アプリ専用の bootstrap の権限

満たす決定: 決定 4、受け入れ条件 4・22

反映のパイプラインは、アプリ専用の bootstrap の実行の方針の範囲でだけ資源を作る。アプリのロールの権限は、権限の境界を超えられない（[権限の境界の仕様](https://docs.aws.amazon.com/IAM/latest/UserGuide/access_policies_boundaries.html)、2026-12-03 確認）。これまでの `infra/lib/app-bootstrap-template.ts` は、どちらにも KMS の許可を持たない。この課題で次を足す。

| 足す先 | 許す操作 | 資源と条件 |
| --- | --- | --- |
| `EXECUTION_ALLOW` の `AWS::KMS::Key`（作成） | `kms:CreateKey`・`kms:TagResource` | 資源は `*`。要求のタグ（`aws:RequestTag`）がこの設置のタグに合う要求だけを許す（テンプレートの条件の組 `requestTagged` を使う） |
| `EXECUTION_ALLOW` の `AWS::KMS::Key`（読み取り・更新・削除の予約（`kms:ScheduleKeyDeletion`）） | `kms:*Key*`・`kms:*Resource*` | 資源はこの設置のリージョンの鍵（`key/*` の ARN。テンプレートの資源の組 `tagged` に足す）。資源のタグ（`aws:ResourceTag`）がこの設置のタグに合う鍵だけを許す |
| `APP_BOUNDARY` | `kms:Sign`・`kms:GetPublicKey` | この設置のリージョンの鍵（`key/*`）。この設置のタグが付いた鍵だけ。`appPermissionsBoundary` は、CloudFront のディストリビューションの許可に付けているのと同じ、資源のタグ（`aws:ResourceTag`）の条件をこの許可にも付ける |

- 鍵の ARN は名前で限れないので、タグで限る。タグは、これまでどおりスタックの `applyTags` がスタックのすべての資源に付けるので、鍵にも付く（`applyTags` は変えない）
- 操作をワイルドカードで書くのは、実行の方針を管理ポリシーの上限の 6,144 文字に収めるためである。接頭辞（prefix）・環境の名前（environment）・リージョン名がそれぞれ許される最長の値の場合、今は 5,972 文字で、上の形なら 6,089 文字になる（2026-12-03 に手元で長さを数えた）
- 単体テストは `infra/test/app-bootstrap-template.test.ts` に置く。今の照合はテスト用の設定（`login.github` が無い）で合成するので、`login.github.client_id` を書いた設定の合成でも照合する

| 対象 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| 実行の方針 | `login.github.client_id` を書いた合成の資源の型がすべて `EXECUTION_ALLOW` にある。この設置のタグの鍵の作成と削除の予約を許す | 最長の入力でも 6,144 文字以内 | 別の設置のタグの鍵とタグの無い鍵への操作、タグを付けない `kms:CreateKey`、`kms:Sign` を許さない |
| 権限の境界 | 同じ合成のアプリのロールの操作がすべて境界に含まれる。この設置のタグの鍵の `kms:Sign`・`kms:GetPublicKey` を許す | 最長の入力でも 6,144 文字以内 | 別の設置のタグの鍵とタグの無い鍵を許さない |

実行の方針と境界を変えるので、反映より先に bootstrap とパイプラインのスタックを更新する。順序は[実装計画](./issue-86-plan.md) の Task 11 にある。

## 足りない設定の一覧

満たす決定: 決定 4、受け入れ条件 18

### 関数の仕様

| 関数 | 保存先 | 種類 | シグネチャ | 責務 |
| --- | --- | --- | --- | --- |
| `checkGithubClientId` | `infra/setup/missing-settings.ts` | 新設 | `(ctx: MissingContext) => Promise<MissingItem[]>` | `login.github` があり `client_id` が無い設置へ、キー `github_client_id` の 1 行を返す |

返す 1 行は、次のことを示す。

- GitHub でのサインインがまだ使えないこと
- `docs/operations/idp-and-apps.md` の順で GitHub の OAuth App を作ること
- OAuth App の戻り先（`idpResponseUrl(ctx.settings, ctx.target.region)`）
- client secret を入れる先（`<prefix>/<environment>/github-oauth`）
- その後に `login.github.client_id` を書いて、diff と deploy を打ち直すこと

`MISSING_CHECKS` には、Google の行の次に次の行を足す。

```ts
{ label: "GitHub の OAuth App の client ID", run: checkGithubClientId }
```

### 既存の部品の再利用

| 新設する関数 | 確かめた既存の部品 | 確かめた手段 | 結果 |
| --- | --- | --- | --- |
| `checkGithubClientId` | 同じファイルの `checkGoogleClientId` | ファイルを読んだ | 形を倣う。条件（`login.github` の有無）と文言が違うため、1 つの関数にまとめない |

### 単体テストの観点

`infra/test/missing-settings.test.ts` に置く。

| 関数 | 正常 | 境界値 | 異常 |
| --- | --- | --- | --- |
| `checkGithubClientId` | `login.github` があり `client_id` が無い → 1 行で、戻り先の URL と秘密の入れ物の名前を含む | `login.github` が無い → 0 行。`client_id` がある → 0 行 | — |
