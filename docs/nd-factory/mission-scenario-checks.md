# ミッションシナリオの接続の確認

[ミッションシナリオ](mission-scenarios.md) の「シークレットの登録とテスト」で、登録した値で相手のサービスにつながるかを確かめる操作の設計である。どこで打つか・値を出さない決まり・種類ごとの確認の操作と失敗の見分け方を持つ。

## 接続の確認

### どこで、だれが打つか

**使うプロジェクトのセッションのコンテナの中で、nd ランタイムが打つ。** チームとプロジェクトのシークレットは、ミッションのセッションに [渡さない](detail/secrets.md#ミッションのセッションへ渡す) ためである。アカウントのものは渡るので、ミッションのセッションの AI が、同じコマンドを直に打って確かめられる。

| 案 | 評価 |
| --- | --- |
| **使うプロジェクトのセッションで、nd ランタイムが打つ（推す）** | 値を渡す先が、もともと使う場所だけになる。使う場所の CLI とネットワークで確かめられる。AWS のログインも、そのセッションに残る |
| ミッションのセッションに渡して打つ | 渡さない決まりを破る。読んだ文にだまされた AI が、値を外へ送れる |
| 確認だけの一時のコンテナで打つ | 値を AI のいる所に置かずに済む。ただし、AWS のログインが残らないので 2 回になり、使う場所で動くことは分からず、コンテナの起動と片付けが増える |
| API（Lambda）から打つ | 値を復号できる関数が、外のサービスへつなぐことになる。社内のネットワークにも届かない |

- 打つのは、コンテナの中のコマンド `nd-secret-check <ツールの ID>` である。`nd-settings` と同じ場所に置き、nd ランタイムがシークレットを読み込んだ環境で起動する。そのセッションの AI も同じコマンドを使える。中身は `apps/nd-runtime/src/secret-check.ts`、依頼の受け渡しは `src/run/areas/secret-checks.ts` にある
- nd ランタイムは、受けた依頼を 1 回だけ打つ。コンテナの中の打ち切りより長い 30 秒で諦め、結果を読めなければ「未確認」を返す。ログに残すのは依頼の数だけである
- 名前を変えて登録したシークレットは、その名前を環境変数 `ND_SECRET_CHECK_NAME` で渡す。値が 2 つ以上のツールでは、どの値かが決まらないので「未確認」にする
- 使い方の案内を渡すのは、手順書を置いたミッションのセッションだけである。トグルが Off なら手順書が無いので、案内も出ない。プロジェクトのセッションの AI には、まだ案内を渡していない
- 操作 `secret_checks.create` は [人に限る](detail/api.md#人に限る操作)。受けるのは、本人が見られるシークレットとプロジェクトだけで、ほかは 404 にする
- 依頼は、そのシークレットを置けた、本人の動いているセッションがあれば、次のハートビートで渡す。無ければ待たせ、セッションが始まると渡す。1 日で消える。カードには「セッションを始めると確認します」と出す
- 渡し方が「開始時に選んだ回だけ渡す」の値は、確認のためにもセッションへ渡ることになる。カードの「登録」のそばに、渡すセッションの名前を出す
- 使える機能 `secret_check` を知らせない前の版の nd ランタイムには渡さず、更新を案内する

### 依頼と結果の API

依頼を受けて結果を会話へ知らせる `secret_checks.*` と `machine.secret_checks.*` と、確認を打つ nd ランタイムを作った。操作の表・打つ相手の選び方・期限は [シークレットの管理の「接続の確認」](detail/secrets.md#接続の確認) が持つ。フロントの進みも、同じ所にある。

### 値を出さない決まり

守るのは、**値を会話・ログ・コマンドの引数に残さないことまで**である。渡した値は、そのセッションの中の AI とコードが読める。見せない渡し方は [今は作らないと決めた](detail/secrets.md#今は作らない理由)（#758）。

| 決まり | 理由 |
| --- | --- |
| コマンドが受けるのはツールの ID だけ。値は環境変数か置き場のファイルから読む | プロセスの一覧と会話ログに値が出ない |
| 相手の応答とコマンドの出力は、分類に使って捨てる。コマンドが返すのは、結果の種類と、決めた一覧にある番号か語（`401`・`invalid_auth` など。`secret-tools.json` に書いた見分け方の語と、コマンドが持つ `no_cli` などの語）だけ。nd ランタイムが API へ送るのは、結果の種類だけ | 応答が値を含むことがある。OpenAI は、誤ったキーを送ると、エラーの文にそのキーを入れて返した（2026-12-23 に作り物の値で見た） |
| HTTP の確認は、`GET`（Slack だけは、公式が定めた `POST`）を 1 回送る。転送（3xx）を追わない | 値の付いた要求を、登録した宛先のほかへ送らない |
| Redash と Redmine の URL が `https://` でなければ送らず、「未確認」と語 `not_https` を返す。`.npmrc` のレジストリも同じにする | 値を暗号化せずに流さない |
| コマンドは、一時のディレクトリで打つ。npm と gcloud には、ログのファイルを残させない | 作業場所の設定ファイルで宛先を変えさせず、値をファイルに残さない |
| 10 秒で打ち切る。自動ではやり直さない | 相手のサービスに、続けて失敗の記録を残さない |
| 相手のアカウント名などは返さない | 本人の情報を、会話の記録に増やさない |

### 種類ごとの案内と接続の確認

種類の正本は、登録のフロントと同じ [`secret-tools.json`](../../packages/contracts/data/secret-tools.json) である。確認の操作と失敗の見分け方もここ（`check`）に持ち、案内の文は今の翻訳のファイル（`how` と `scope`）を使う。手順書には種類ごとの文を写さず、[生成したツールの一覧](mission-scenarios.md#配り方) から読ませる。

出典の文は 2026-12-23 に読んだ。「読むだけ」は、相手のサービスのデータを変えないことを指す。

| 種類（ID） | 案内の要点 | 確認の操作 | 読むだけの根拠 | 成功 | 失敗の見分け方 |
| --- | --- | --- | --- | --- | --- |
| AWS の SSO（`aws_sso`） | AWS アクセスポータルに出る、SSO の開始 URL とリージョンの 2 つ（[AWS の登録](secrets-page.md#aws-の登録)）。アクセスキーは入れない | `aws sts get-caller-identity --profile <名前>` | [使っている資格情報の持ち主を返す。権限も要らない](https://docs.aws.amazon.com/cli/latest/reference/sts/get-caller-identity.html) | 終了コード 0 | [253](https://docs.aws.amazon.com/cli/latest/userguide/cli-usage-returncodes.html) は設定か資格情報が無いので「ログインが必要」。SSO のログインが無いか切れたときは 255 で返るので、文の `Error loading SSO Token` などで見分けて同じ結果にする（2026-12-26 に AWS CLI で見た）。254 は AWS が断ったので「権限不足」、文に接続の失敗があれば「届かない」 |
| Google Cloud の ADC（`gcp_adc`） | PC の `gcloud auth application-default login` でできたファイル | `gcloud projects list --limit=1` | [見えるプロジェクトを並べる](https://docs.cloud.google.com/sdk/gcloud/reference/projects/list) | 終了コード 0（0 件でもよい） | `invalid_grant` は「期限切れか取り消し」、`PERMISSION_DENIED` は「権限不足」 |
| Google Cloud のプロジェクト（`gcp_project`） | 値は設定で、権限を持たない | `gcloud projects describe <プロジェクト ID>` | [プロジェクトの情報を出す](https://docs.cloud.google.com/sdk/gcloud/reference/projects/describe) | 終了コード 0 | 失敗は「ID が違うか、見る権限が無い」（公式の文書でも区別しない）ので「未確認」。ID は権限を持たない設定なので、コマンドの引数に書く。ADC が無ければ、先に ADC の登録を案内する |
| OpenAI（`openai`） | Restricted のキー | `GET https://api.openai.com/v1/models` | [使えるモデルを並べる](https://developers.openai.com/api/reference/resources/models/methods/list) | 200 | [401](https://developers.openai.com/api/docs/guides/error-codes) は「値が違う」、403 は「権限不足」。Restricted のキーでモデルの一覧を許していないときも権限不足になるので、キーは正しいことがあると添える |
| Gemini（`gemini`） | Gemini API だけに絞ったキー | `GET https://generativelanguage.googleapis.com/v1beta/models?pageSize=1`（キーはヘッダー `x-goog-api-key`） | [使えるモデルを並べる](https://ai.google.dev/api/models) | 200 | 400 の `API_KEY_INVALID` は「値が違う」、[403](https://ai.google.dev/gemini-api/docs/troubleshooting) は「権限不足かプロジェクトの制限」 |
| Context7（`context7`） | 用途ごとのキー | `GET https://context7.com/api/v2/libs/search?libraryName=react&query=hooks` | [ライブラリを名前で探す](https://context7.com/docs/api-guide) | 200 | 401 は「値が違う」、403 は「権限不足」 |
| Devin（`devin`） | サービスユーザーのキー | `GET https://api.devin.ai/v3/self` | [キーの持ち主を返す](https://docs.devin.ai/api-reference/v3/self) | 200 | 401 と 403 は「値が違うか、権限不足」。作り物のキーに 403 を返したので、2 つを分けず「未確認」にする。組織の ID はこの操作では確かめられない |
| npm のトークン（`npm`） | Granular Access Token。入れるだけなら Read-only | `npm whoami`。`${NPM_TOKEN}` と書いただけの一時の設定ファイルを使い、npm に環境変数を読ませる | [トークンの持ち主の名前を出す](https://docs.npmjs.com/cli/v11/commands/npm-whoami) | 終了コード 0 | `E401` は「値が違うか期限切れ」、`E403` は「権限不足」 |
| npm の `.npmrc`（`npmrc`） | レジストリの URL とトークンを含むファイル | トークンのあるレジストリごとに `npm whoami --registry <URL>` | 同じ | すべて終了コード 0 | 同じ。`E404` は、そのレジストリが持ち主を返す口を持たないので「未確認」。1 つでも断られたら、その結果にする。`_authToken` のほかの認証は、`npm whoami` が相手に尋ねずに手元の名前を返すので数えず、ほかに無ければ「未確認」にする |
| PyPI（`pypi`） | 公開するプロジェクト 1 つに絞る | **無し** | アップロードのトークンだけを読むだけで試す操作を、公式の文書に見つけられなかった。[`uv publish --dry-run`](https://docs.astral.sh/uv/reference/cli/) は配布物を手元で調べるもので、トークンを試すとは書いていない | — | `pypi-` で始まらなければ、登録の前に知らせる。最初の公開で分かると伝える |
| Packagist（`packagist`） | 読むだけなら SAFE のトークン | **無し** | [API の文書](https://packagist.org/apidoc) で認証が要るのは、作る・変える・消す・更新するものだけで、読むだけのものは認証が要らない | — | 使うときに分かると伝える |
| Slack（`slack`） | Bot User OAuth Token と、チャンネルとチームの ID | `POST https://slack.com/api/auth.test` | [認証と持ち主を確かめる。スコープは要らない](https://docs.slack.dev/reference/methods/auth.test/) | `ok` が真で、`team_id` が登録した `SLACK_TEAM_ID` と同じ | `invalid_auth` は「値が違う」、`token_expired` は「期限切れ」、`token_revoked`・`account_inactive` は「取り消し」。チームが違えば「別のワークスペースのトークン」。チャンネルに投稿できるかは、読むだけでは分からないので確かめない |
| Redash（`redash`） | URL と API キー | `GET <URL>/api/queries?page_size=1` | [クエリを並べる](https://redash.io/help/user-guide/integrations-and-api/api/) | 200 | 401・403・404 は「値が違うか、クエリ 1 つだけのキー」。Query API Key は、[そのクエリと結果だけ](https://redash.io/help/user-guide/integrations-and-api/api/) に使えるので、未確認にする |
| Redmine（`redmine`） | URL と API アクセスキー | `GET <URL>/users/current.json`（キーはヘッダー `X-Redmine-API-Key`） | [キーの持ち主を返す。管理者でなくても使える](https://www.redmine.org/projects/redmine/wiki/Rest_Users) | 200 | 401 は「値が違う」、403 は「[REST API が無効](https://www.redmine.org/projects/redmine/wiki/Rest_api) か権限不足」 |
| SSH の秘密鍵（`ssh`） | 接続先ごとの専用の鍵。最後の改行まで入れる | `ssh-keygen -y -P "" -f <ファイル>`（出力は捨てる） | [秘密鍵を読み、公開鍵を出す](https://man.openbsd.org/ssh-keygen.1)。どこにもつながない | 終了コード 0 で「鍵として読めた。接続は未確認」。結果の種類は「未確認」 | 途中で切れているか形が違えば「値が違う」。パスフレーズがあれば、鍵は正しいことがあるので「未確認」。接続先を登録しないので、つなぐところまでは確かめられない |
| Kubernetes（`kubernetes`） | `kubectl config view --minify --flatten` の中身 | `kubectl auth whoami` | [自分がだれかを確かめる](https://kubernetes.io/docs/reference/kubectl/generated/kubectl_auth/kubectl_auth_whoami/)。使う API は、[クラスターに何も残さない](https://kubernetes.io/docs/reference/access-authn-authz/authentication/#self-subject-review) | 終了コード 0 | `Unauthorized` は「値が違うか期限切れ」、`Forbidden` は「権限不足」 |
| データベース（`database`） | 開発用の DB の、読み取りだけの利用者 | PostgreSQL は `psql -X -w -c "SELECT 1"` を、[読み取りだけのトランザクション](https://www.postgresql.org/docs/current/sql-set-transaction.html) を既定にして打つ。URL は [`PG*` の環境変数](https://www.postgresql.org/docs/current/libpq-envars.html) に分けて渡す | `SELECT 1` は表を読まず、書く文も断られる | 終了コード 0 | 認証の失敗は「値が違う」、DB が無い・許可が無いは「権限不足か名前の違い」。PostgreSQL のほかは「未確認」 |

- **CLI の無いとき**は「未確認（`kubectl` がこのセッションに無い）」とし、[プロジェクトのイメージ](detail/project-images.md) に足す方法を案内する。共通のイメージには `kubectl` と `psql` が入っていない。`aws` と `gcloud` は、値を渡すと [自分で入る](detail/secrets.md#aws-と-google-cloud)
- **AWS だけは、ログインが要る。** 確認が「ログインが必要」を返したら、カードに「セッションを開いてログイン」を出す。開いたセッションの AI が、今の案内のとおり URL とコードを出し、済んだら、カードの「もう一度確認」か `nd-secret-check aws_sso` で確かめる。2 つの値の登録はプロファイルを持たないので、ログインの後に [アカウントとロールを選んで](detail/secrets.md#アカウントとロールを選ぶ) から確認する。設定ファイルを貼った登録でプロファイルが 2 つ以上なら「未確認」にする。どれを使うかをそのセッションで聞き、環境変数 `AWS_PROFILE` で選んで打つ
- `login` と `refused` の種類は値を登録しないので、接続も確認しない
- ツールを足すときは、確認の操作か「無し」を必ず書く。書かなければ、形の検査が落とす

### 接続できないとき

どの種類も、次の結果に分ける。種類ごとの当て方は、上の表の「失敗の見分け方」である。

| 結果 | 見分け方（共通） | 次にすること |
| --- | --- | --- |
| 値が違う | 相手が認証を断った | 発行したページで写し直し、「値を入れ直す」 |
| 期限切れ・取り消し | 相手がそう答えた。答えない種類は「値が違うか期限切れ」と出す | 発行し直し、「値を入れ直す」 |
| 権限不足 | 認証は通り、操作を断られた | 発行したページで足す権限を、`scope` の文から示す。値は入れ直さない |
| ログインが必要 | AWS だけ | 「セッションを開いてログイン」 |
| 届かない | 名前を引けない・つながらない・10 秒を過ぎた | 値の良し悪しは分からないと伝え、URL・VPN・プロキシを確かめる |
| 混んでいる | 429 か 5xx | 少し待って「もう一度確認」 |
| 未確認 | 確認の操作か CLI が無い・分類できない | 理由を出し、登録済みのまま終える |

分類できない失敗を「値が違う」と出さない。正しい値を捨てさせるためである。

入れ直した値は、[動いているセッションにも届き](detail/secrets.md#値の変更と削除)、次に始まるシェルから使える。セッションを再開しなくても、もう一度確かめられる。
