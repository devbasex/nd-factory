# IdP のクライアントと App の作り方

ログインと GitHub との連携に使うクライアントと App は、それぞれの環境ごとに新しく作る。ほかの環境やほかのサービスのクライアントを使い回さない。クライアントの secret と App の秘密鍵は秘密の器（Secrets Manager）にだけ入れ、リポジトリ・設定のファイル・課題に書かない。このリポジトリのリリースだけに使う[リリース用の GitHub App](#リリース用の-github-app)は、秘密鍵の置き場が違う。

| 作るもの | 何に使うか | いつ要るか |
| --- | --- | --- |
| Google の OAuth クライアント | アプリのスタックのログイン（利用者プールの外部の IdP） | アプリのスタックを初めて反映した後 |
| GitHub の OAuth App | アプリのスタックのログイン（GitHub でのサインイン。仲介の OIDC の IdP を通す） | GitHub でのサインインを使う設置で、`login.github` を書いて反映した後 |
| GitHub App | プロジェクトへリポジトリを登録する | プロジェクトを作る前 |
| GitHub との接続（AWS CodeConnections） | 反映のパイプラインがリポジトリを取る | 反映のパイプラインのスタックを設置した後 |

## Google の OAuth クライアント

秘密の器はアプリのスタックが作る。器ができる前にクライアントの ID を設定のファイルへ書かない。値の無い器でクライアントの ID を設定すると、ログインは Google の側で失敗する。

### 順序

1. 設定のファイルに `"login": { "google": {} }` を置き（`client_id` は書かない）、アプリのスタックを反映する。器 `<prefix>/<environment>/google-oauth` が自動で作った値で作られ、フロントは「設定の待ち」を示す
2. 設置のコマンドの `diff` が出した「Google のクライアントに登録する戻り先の URL」を控える。形は `https://<prefix>-<environment>-login.auth.<リージョン>.amazoncognito.com/oauth2/idpresponse` である
3. Google Cloud のコンソールの「API とサービス > 認証情報」で、種類「ウェブ アプリケーション」の OAuth クライアントを作る
   - 承認済みの JavaScript 生成元: `https://<prefix>-<environment>-login.auth.<リージョン>.amazoncognito.com`
   - 承認済みのリダイレクト URI: 2 で控えた URL
   - OAuth 同意画面のスコープは `openid`・`email`・`profile`
4. 表示された client secret を、器へ入れる。secret は作った時の 1 回だけ表示されるため、画面を閉じる前に入れる

   ```bash
   aws secretsmanager put-secret-value --profile <profile> \
     --secret-id <prefix>/<environment>/google-oauth \
     --secret-string '<client secret>'
   ```

   シェルの履歴に残したくなければ、`--secret-string file://<一時のファイル>` で渡し、渡した後にファイルを消す
5. 下の「器の値を確かめる」を通す
6. 確かめが通ったときだけ、設定のファイルへ `"login": { "google": { "client_id": "<クライアントの ID>" } }` を書き、アプリのスタックを反映し直す。Google の IdP が作られ、フロントはログインへ送るようになる

### 器の値を確かめる

クライアントの ID を書く前に、器に本物の値が入っていることを確かめる。スタックも器の版を作る（器の生成の設定を変えると新しい版、器の名前を変えると作り直し）ため、`AWSPREVIOUS` の段があるかだけでは本物の値の上書きと見分けられない。次の 2 つを両方確かめる。

```bash
# (a) 器の版の段と作られた日時
aws secretsmanager list-secret-version-ids --profile <profile> \
  --secret-id <prefix>/<environment>/google-oauth \
  --query 'Versions[].{stages:VersionStages,created:CreatedDate}'

# (b) スタックが器を最後に作った・更新した時刻
aws cloudformation describe-stack-events --profile <profile> \
  --stack-name <prefix>-<environment>-app \
  --query "StackEvents[?ResourceType=='AWS::SecretsManager::Secret' && (ResourceStatus=='CREATE_COMPLETE' || ResourceStatus=='UPDATE_COMPLETE')] | [0].Timestamp"
```

| 確かめること | 合格 |
| --- | --- |
| (a) に `AWSPREVIOUS` の段の版がある | ある |
| (a) の `AWSCURRENT` の段の版の作られた日時が、(b) の時刻より後 | 後 |

どちらかが欠ければクライアントの ID を書かず、設置のコマンドも打たない。値を入れ直してから確かめ直す。どちらの出力にも秘密の値は含まれない。

| 使い方 | 確かめの記録 |
| --- | --- |
| 運用する環境 | (a) と (b) の出力と値を入れた記録を、運用する環境の作業の課題のコメントに残す。クライアントの ID を書く前に、その記録があることも確かめる |
| 自分で設置する人 | (a) と (b) を確かめ、結果を自分の手元に残す。リポジトリと課題には書かない |

値を入れた後の反映で、器の資源が更新されたとき（差分に器の変更が出たとき）は、入れた値が残っているとは限らない。値を入れ直してから (a) と (b) を確かめ直す。

## GitHub の OAuth App

GitHub でのサインインは任意である。設定のファイルに `login.github` を書かなければ、ログインの資源は Google だけになる。GitHub は利用者向けの OAuth で ID token を出さないため、アプリのスタックが GitHub と利用者プールの間に仲介の OIDC の IdP（関数と 5 つの経路）と、ID token の署名の鍵（KMS の非対称の鍵）を作る。設計は [GitHub のサインインの仲介](../nd-factory/detail/signin.md#github-のサインインの仲介) にある。

秘密の器はアプリのスタックが作る。器ができる前に client ID を設定のファイルへ書かない。値の無い器で client ID を設定すると、GitHub でのサインインは失敗する。

| 設定のファイル | アプリのスタックが作るもの |
| --- | --- |
| `login.github` が無い | ログインの資源は Google だけ |
| `login.github` があり、`client_id` が無い | 上に加えて、client secret を入れる器 `<prefix>/<environment>/github-oauth` |
| `login.github.client_id` がある | 上に加えて、仲介の関数と 5 つの経路・利用者プールの IdP `github`・署名の鍵（`signing_keys` の枠ごとに 1 本） |

### 反映のパイプラインを併設した設置で先に行うこと

署名の鍵を作る許可と、鍵で署名する許可は、アプリ専用の bootstrap の実行の方針と権限の境界にある。この許可を持たない版の bootstrap のまま `login.github.client_id` を書いて反映すると、反映は署名の鍵を作れずに失敗する。反映のパイプラインを併設した設置では、`client_id` を書く前に次を行う。自分で設置するだけで、パイプラインを併設しない人には要らない。

1. [反映のパイプラインの手順書の「bootstrap を作る・版を上げる」](pipeline-approval.md#bootstrap-を作る版を上げる) の順で、アプリ専用の bootstrap を更新する。`cdk bootstrap` は人の承認を受けてから打つ
2. [反映の前にすること](setup.md#反映の前にすること) を行ってから、同じコミットから、設置のコマンドでパイプラインのスタックを反映する（`--stack pipeline`）。実行の方針か権限の境界を変える版では両方を更新しないと、反映の直前の検査が止める（同じ手順書の同じ節）

### 順序

下の 1 と 6 でアプリのスタックを反映する経路は、使い方で違う。

| 使い方 | アプリのスタックの反映 |
| --- | --- |
| 反映のパイプラインを使う運用する環境 | [settings.md の「運用する環境で設定を変える」](settings.md#運用する環境で設定を変える) に従い、反映のパイプラインで反映する。設置のコマンドでアプリのスタックを直に反映しない。1 と 6 のそれぞれで、反映の実行は起点のブランチへの push で始める（手で始めた実行は反映の直前の検査が止める） |
| 自分で設置する人 | [反映の前にすること](setup.md#反映の前にすること) を行ってから、設置のコマンドの `diff` と `deploy` で反映する |

1. 設定のファイルの `login` に、`client_id` を書かずに `github` を置き、アプリのスタックを反映する。器 `<prefix>/<environment>/github-oauth` が自動で作った値で作られる。`signing_keys` と `active_signing_key` は `login.github` を書くときに必須で、枠の名前は小文字の英数字で 1〜16 文字にする

   ```json
   "login": {
     "google": {},
     "github": { "signing_keys": ["k1"], "active_signing_key": "k1" }
   }
   ```

2. 設置のコマンドの `diff` の「足りない設定」の欄に出る GitHub の OAuth App の行から、Authorization callback URL と器の名前を控える。戻り先は利用者プールの戻り先で、Google と同じ `https://<prefix>-<environment>-login.auth.<リージョン>.amazoncognito.com/oauth2/idpresponse` である（GitHub の認可コードは、仲介を通らずに利用者プールへ直に返る）
3. GitHub の組織の設定の「Developer settings > OAuth Apps」で新しい App を作る。作るのは組織の持ち主である
   - Homepage URL: フロントの配信の URL
   - Authorization callback URL: 2 で控えた URL
4. client secret を作り、器へ入れる。secret は作った時の 1 回だけ表示されるため、画面を閉じる前に入れる。secret を設定のファイルとリポジトリに書かない。コマンドの引数に secret を直に書くと、シェルの履歴とプロセスの引数に残る。次のまとまりをそのまま貼り、`client secret:` と出てから secret を貼って Enter を押す（入力は画面に出ない）。secret は自分だけが読める一時のファイルを通して器へ渡り、ファイルはコマンドの終わりに消える

   ```bash
   (
     umask 077
     file=$(mktemp) || exit 1
     trap 'rm -f "$file"' EXIT
     printf 'client secret: '
     IFS= read -rs secret
     echo
     [ -n "$secret" ] || { echo '入力が空のため中止した' >&2; exit 1; }
     printf '%s' "$secret" > "$file"
     aws secretsmanager put-secret-value --profile <profile> \
       --secret-id <prefix>/<environment>/github-oauth \
       --secret-string "file://$file"
   )
   ```

5. 下の「器の値を確かめる」を通す
6. 確かめが通ったときだけ、設定のファイルの `login.github` に `"client_id": "<OAuth App の client ID>"` を足し、上の表の経路でアプリのスタックを反映し直す。仲介・IdP `github`・署名の鍵が作られる

### 器の値を確かめる

[Google の「器の値を確かめる」](#器の値を確かめる) と同じ 2 つを確かめる。器の ID を `<prefix>/<environment>/github-oauth` にし、(b) はこの器の資源の出来事だけを読む。合格の条件、確かめの記録の残し方、値を入れた後の反映で器が更新されたときに入れ直すことも同じである。

```bash
# (a) 器の版の段と作られた日時
aws secretsmanager list-secret-version-ids --profile <profile> \
  --secret-id <prefix>/<environment>/github-oauth \
  --query 'Versions[].{stages:VersionStages,created:CreatedDate}'

# (b) スタックがこの器を最後に作った・更新した時刻
aws cloudformation describe-stack-events --profile <profile> \
  --stack-name <prefix>-<environment>-app \
  --query "StackEvents[?ResourceType=='AWS::SecretsManager::Secret' && contains(PhysicalResourceId, 'github-oauth') && (ResourceStatus=='CREATE_COMPLETE' || ResourceStatus=='UPDATE_COMPLETE')] | [0].Timestamp"
```

### 署名の鍵を差し替える

署名の鍵は、設定のファイルを直して反映する 3 回で差し替える。KMS の鍵を手で作らず、消さない（反映のパイプラインか設置のコマンドの外で AWS の資源を変えない）。反映は、運用する環境では反映のパイプライン（[settings.md の「運用する環境で設定を変える」](settings.md#運用する環境で設定を変える)）、自分で設置する人は設置のコマンドの `diff` と `deploy` で行う。例は今の枠を `k1`、新しい枠を `k2` とする。

| 順 | 設定のファイルの変更 | 反映の前に待つこと | 公開する公開鍵 | 署名に使う鍵 |
| --- | --- | --- | --- | --- |
| 1 | `signing_keys` に新しい枠を足す（`["k1", "k2"]`） | — | 旧と新 | 旧 |
| 2 | `active_signing_key` を新しい枠にする（`"k2"`） | 1 の反映が終わってから 1 時間以上（利用者プールが新しい公開鍵を読み直すのを待つ。2026-12-13 に検証環境で約 1 時間 19 分あけて反映し、直後に GitHub のサインインが通った） | 旧と新 | 新 |
| 3 | 古い枠を `signing_keys` から外す（`["k2"]`）。古い鍵は KMS の削除の予約に入る | 2 の反映が終わってから、ID token の寿命（5 分）より長く | 新 | 新 |

- 差し替えの間もサインインが通り続けるのは、利用者プールが受ける ID token の `kid` の公開鍵が、どの段でも公開されているためである。新しい鍵は署名に使う前から公開し（1 と 2 の間）、古い鍵は、その鍵で署名した ID token の寿命が切れてから外す（2 と 3 の間）。待ち時間を縮めない
- 各段の反映の後に、次の 2 つを確かめてから次の段へ進む
  - 仲介の公開鍵の一覧（API の `GET /idp/github/jwks`）の `keys` の本数が、1 と 2 の後は 2 本、3 の後は 1 本である
  - GitHub でサインインできる
- 途中で止めたときは、`active_signing_key` の鍵で署名を続ける。止めた段の設定のファイルのまま置いてよい
- 枠は 2 個までなので、次の差し替えは 3 を終えてから始める

## GitHub App

プロジェクトへリポジトリを登録するための App である。無い間は、プロジェクトを作れない。

1. 設定のファイルに `"github_app": {}` を書き、アプリのスタックを反映する。秘密の器が 2 つ、自動で作った値で作られる
2. GitHub の組織の設定の「Developer settings > GitHub Apps」で新しい App を作る

   | 項目 | 値 |
   | --- | --- |
   | Callback URL | `<フロントの URL>/github/return`。独自のドメインを付けたら変える（[setup.md の「フロントの独自のドメイン」](setup.md#フロントの独自のドメイン)） |
   | Request user authorization (OAuth) during installation | 有効。入れた後の戻りに、本人を確かめる `code` が付く |
   | Webhook の Active | 無効 |
   | 権限 | Repository permissions の Metadata・Contents・Issues・Pull requests・Checks の読み取りと、Commit statuses の読み書き。Commit statuses の書き込みは [承認のチェック](../nd-factory/detail/decisions.md#承認のないマージを-github-で止める) を付けるためで、足すときは持ち主の承認を受ける。前の版で作った App には足りないものを足し、App を入れた組織の持ち主が、GitHub の画面で新しい権限を承認する。承認するまで、Issues が無ければ会話の開始のページに Issue の候補が出ず、Contents が無ければ[文書ビューア](../nd-factory/detail/documents.md)が文書を読めず、ほかの 3 つが無ければ承認の詳細に変更の量と CI の結果が出ない。一覧と理由は [GitHub App の権限](../nd-factory/detail/projects.md#github-app-の権限) にある |
   | Where can this GitHub App be installed? | 自分の組織だけで使うなら「Only on this account」。ほかの組織のリポジトリも使うなら「Any account」 |

3. client secret と秘密鍵を作り、器へ入れる。手元に落とした 2 つのファイルは、入れた後に消す

   ```bash
   aws secretsmanager put-secret-value --profile <profile> \
     --secret-id <prefix>/<environment>/github-app-client-secret \
     --secret-string file://<client secret を書いた一時のファイル>
   aws secretsmanager put-secret-value --profile <profile> \
     --secret-id <prefix>/<environment>/github-app-private-key \
     --secret-string file://<秘密鍵のファイル（.pem）>
   ```

4. 設定のファイルへ `"github_app": { "app": { "id": <App ID>, "client_id": "<client ID>", "slug": "<App の URL の最後の部分>" } }` を書き、アプリのスタックを反映し直す
5. フロントの「GitHub App 連携」の「GitHub App インストール」から App を組織へ入れ、対象のリポジトリだけを選ぶ。GitHub からフロントへ戻り、チームに許すリポジトリを選んで「選んだリポジトリを接続」を押す

秘密を作り直したら、3 と同じ形で器の値を入れ替える。API は 5 分まで前の値を使うので、古い秘密はその後に GitHub から消す。

## GitHub との接続（反映のパイプライン）

パイプラインのスタックは GitHub との接続を作るが、作った直後の接続は `PENDING` で使えない。

1. 組織の持ち主が、AWS のコンソールの「CodePipeline > 設定 > 接続」で接続 `<prefix>-<environment>-github` を開き、「保留中の接続を更新」から AWS の接続の App を組織へ入れ、対象のリポジトリを選ぶ
2. 接続の状態が `AVAILABLE` になったことを確かめる
3. 起点のブランチの保護と反映を始められる主体の確認を終えるまで（[pipeline-approval.md](pipeline-approval.md)）、起点のブランチへ push しない

## リリース用の GitHub App

このリポジトリ（nd-factory）の Pull Request を、持ち主と違う名義で作るための App である。製品の機能が使う上の GitHub App とは別に作り、使い回さない。自分で設置する人には要らない。今の[リリースの手順](pipeline-approval.md#リリースの承認と作り方)は、GitHub Release を作る前に持ち主が承認するので、この App を使わない。GitHub のレビューで承認する形（`approval.via: review`）へ戻すときは、持ち主が自分の Pull Request を Approve できないので、この App の名義で `main` 宛ての Pull Request を作る。

| 項目 | 値 |
| --- | --- |
| 権限 | Pull requests の読み書き・Contents の読み取り・Metadata の読み取り。ほかは付けない |
| Webhook | 無効 |
| インストール先 | このリポジトリだけ |
| App ID と秘密鍵の置き場 | AI が作業する環境の、リポジトリの外の `~/.config/nd-factory-release/`（`app-id` と `private-key.pem`）。ディレクトリは 700、ファイルは 600。値はリポジトリ・課題に書かない |

秘密鍵を AI が読める場所に置くので、AI はこの App の権限を使える。この App は `main` を更新できない（Contents は読み取りだけ）。権限の追加と、秘密鍵の発行の確定は、持ち主に見せてから行う。秘密鍵を作り直したときは、使わない鍵を削除する。

