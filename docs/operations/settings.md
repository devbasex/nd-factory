# 設定のファイル

環境ごとに違う値は、リポジトリの外に置く JSON のファイル（設定のファイル）から受ける。AWS のアカウントとリージョンは設定のファイルに書かず、設置のコマンドへ渡す profile から受ける。秘密の値は設定のファイルにも書かず、秘密の器（Secrets Manager）に入れる。

形の正本は `packages/contracts/src/settings.ts` の zod の定義である。JSON Schema（`packages/contracts/schema/settings.schema.json`）と作り物の値の見本（`infra/settings.example.json`）はそこから `npm run generate` で作る。

## キー

| キー | 必須 | 意味 | 読む構成要素 |
| --- | --- | --- | --- |
| `prefix` | 必須 | 資源の接頭辞。小文字の英数字とハイフンで 3〜20 文字。`aws` で始めない | すべてのスタック（名前と利用者プールのドメイン） |
| `environment` | 必須 | 環境の名前。小文字の英数字で 2〜10 文字 | すべてのスタック（名前とタグ） |
| `launch_declared` | 任意 | 商用利用を宣言したか（`true` か `false`）。`environment_kind` とともに人の確定の段階を決める。2 つのどちらかが無ければ段階は `human`（[api.md の「人の確定の段階」](../nd-factory/detail/api.md#人の確定の段階)）。運用する環境では、この 2 つのキーを含む版の準備と反映が動いてから書く | アプリのスタック（API の関数の環境変数 `ND_CONFIRMATION_STAGE`）・反映のパイプライン（反映の直前の検査） |
| `environment_kind` | 任意 | 環境の種類（`development` か `production`）。`launch_declared` が `true` で `production` なら段階は `human`、ほかは `ai` | 同上。ほかに、設定の「SaaS 管理」が一覧の上に出す環境の種類（API の関数の環境変数 `ND_ENVIRONMENT_KIND`。書いていなければ「種類が設定されていません」）と、`pipeline.check_role` のある設置で[診断の関数](../nd-factory/server-diagnosis.md)を作るか（`development` のときだけ。パイプラインのスタック） |
| `login.google` | 必須 | Google でログインを受ける。`client_id` が無い間は IdP を作らず、フロントは「設定の待ち」を示す | アプリのスタック |
| `login.google.client_id` | 任意 | Google の Web アプリのクライアントの ID。secret は秘密の器 `<prefix>/<environment>/google-oauth` に入れる。値を入れて確かめた後にだけ書く（[idp-and-apps.md](idp-and-apps.md)） | アプリのスタック |
| `login.github` | 任意 | GitHub でのサインインを受ける。無ければサインインの手段は Google だけで、GitHub の資源を作らない。あっても `client_id` が無い間は、client secret を入れる秘密の器 `<prefix>/<environment>/github-oauth` だけを作る（[idp-and-apps.md の「GitHub の OAuth App」](idp-and-apps.md#github-の-oauth-app)） | アプリのスタック・設置のコマンド（足りない設定の一覧） |
| `login.github.client_id` | 任意 | GitHub の OAuth App の client ID。secret は秘密の器 `<prefix>/<environment>/github-oauth` に入れる。値を入れて確かめた後にだけ書く。書くと仲介・IdP `github`・署名の鍵を作る。反映のパイプラインを併設した設置では、書く前にアプリ専用の bootstrap とパイプラインのスタックを更新する（[idp-and-apps.md](idp-and-apps.md#反映のパイプラインを併設した設置で先に行うこと)） | アプリのスタック |
| `login.github.signing_keys` | `login.github` があれば必須 | 署名の鍵の枠の名前の配列。1〜2 個で、各々小文字の英数字で 1〜16 文字、重ねない。枠ごとに KMS の鍵を 1 本作る。2 個にするのは鍵の差し替えの間だけ（[idp-and-apps.md の「署名の鍵を差し替える」](idp-and-apps.md#署名の鍵を差し替える)） | アプリのスタック |
| `login.github.active_signing_key` | `login.github` があれば必須 | ID token の署名に使う枠。`signing_keys` のどれかにする | アプリのスタック |
| `github_app` | 任意 | リポジトリの GitHub App を使う。無ければプロジェクトを作れない。`{}` の間は、秘密の器 `<prefix>/<environment>/github-app-client-secret` と `<prefix>/<environment>/github-app-private-key` だけを作る（[idp-and-apps.md の「GitHub App」](idp-and-apps.md#github-app)） | アプリのスタック・設置のコマンド（足りない設定の一覧） |
| `github_app.app` | 任意 | App の `id`（App ID）・`client_id`・`slug`（App の URL の最後の部分）。3 つとも要る。2 つの器へ値を入れた後にだけ書く | アプリのスタック |
| `web_push` | 任意 | 通知を端末（Web Push）へ送る。無ければ Slack へだけ送れる。`{}` の間は、秘密の器 `<prefix>/<environment>/web-push-private-key` だけを作る（[Web Push](#web-push)） | アプリのスタック・設置のコマンド（足りない設定の一覧） |
| `web_push.public_key` | 任意 | VAPID の公開鍵（`B` で始まる 87 文字）。対になる秘密鍵を器へ入れた後にだけ書く | アプリのスタック（通知を送る関数とフロントの設定の値） |
| `domain` | 任意 | フロントを独自のドメインで配る。無ければ CloudFront の既定の名前で配る。手順は [setup.md の「フロントの独自のドメイン」](setup.md#フロントの独自のドメイン) にある | アプリのスタック（配信・証明書・ホストゾーンのレコード・フロントの出所を使うすべての所）とフロントの設定の値 |
| `domain.name` | `domain` があれば必須 | フロントを開くドメイン名（例 `nd.example.com`）。小文字で 64 文字まで。ホストゾーンの名前か、その下の名前にする | 同上 |
| `domain.hosted_zone_id` | `domain` があれば必須 | `name` のレコードを作る Route 53 の公開のホストゾーンの ID。アプリのスタックと同じアカウントに置く | 同上 |
| `cloud_federation` | 任意 | 利用者のクラウド（AWS と Google Cloud）へ渡す 1 時間の証明（OIDC の連携）の発行者を作る。書くと、署名の鍵・発行者の公開の端点の関数 `<prefix>-<environment>-cloud-oidc`・API の経路 `GET /oidc/cloud/.well-known/openid-configuration` と `GET /oidc/cloud/jwks` を作り、プロジェクトの設定に連携の節を出す。チームのオーナーがプロジェクトの設定で連携を設定し、セッションを始めるときか再開するときに選ぶと（「いつも渡す」にした連携は選ばなくても）、nd ランタイムが証明を受け取ってセッションに渡す。動いている間は、期限の前に nd ランタイムが新しい証明に入れ替える。証明を受け取れない古い nd ランタイムの PC では、始めるページが更新を案内する。無ければどれも作らない（[secrets.md の「1 時間の証明（OIDC）」](../nd-factory/detail/secrets.md#1-時間の証明oidc)） | アプリのスタック |
| `cloud_federation.signing_keys` | `cloud_federation` があれば必須 | 署名の鍵の枠の名前の配列。形は `login.github.signing_keys` と同じで、鍵は仲介のものと別に作る。差し替えは 3 回の反映で、2 回目は 1 回目から 1 時間以上、3 回目は 2 回目から 1 時間より長くあける（証明の寿命が 1 時間のため） | アプリのスタック |
| `cloud_federation.active_signing_key` | `cloud_federation` があれば必須 | 証明の署名に使う枠。`signing_keys` のどれかにする | アプリのスタック。証明を出すマシンの API の関数に、この枠の鍵の署名の権限だけを与える |
| `connector_browser` | 任意 | `true` にすると、ログインの型のコネクタが使うブラウザーの関数と、そのコンテナイメージを作る。無いか `false` なら何も作らない。書く前にすることは [ブラウザーの関数](#ブラウザーの関数) にある | アプリのスタック・アプリ専用の bootstrap（イメージから関数を作る権限）・反映のパイプラインのスタック（イメージの段） |
| `pipeline` | 任意 | あるときだけ反映のパイプラインのスタックを作る | 反映のパイプラインのスタック |
| `pipeline.repository` | `pipeline` があれば必須 | 起点のリポジトリ（`<組織>/<名前>`） | 同上 |
| `pipeline.branch` | `pipeline` があれば必須 | 起点のブランチ。英数字と `.` `_` `-` `/` だけを使う | 同上 |
| `pipeline.notify_emails` | 任意 | 実行の失敗の通知の宛先 | 同上 |
| `pipeline.distribution_key_generation` | 任意 | 配布キーの世代（1 以上の整数）。無ければ 1。1 つ上げると、次の反映で新しい配布キーを作り、その次の反映で手元のマシンを登録し直さずに替える。2 つ以上一度に上げず、替えた後は下げない（[pipeline-approval.md の「配布キーを替える手順と戻し方」](pipeline-approval.md#配布キーを替える手順と戻し方)） | アプリのスタック（配布キー・応答の署名） |
| `pipeline.approved_data_loss` | 任意 | 持ち主が置き換えか削除を承認した、データを持つ資源の配列。反映の直前の検査が、書いた資源だけを通す。反映が済んだら消す（[pipeline-approval.md の「データベースやファイルの置き場を、消すか作り直す反映」](pipeline-approval.md#データベースやファイルの置き場を消すか作り直す反映)）。無ければ、データを持つ資源を置き換えるか消す反映をすべて止める | 反映のパイプライン（反映の直前の検査） |
| `pipeline.approved_data_loss[].id`・`type` | `pipeline.approved_data_loss` に書くなら必須 | 反映済みのテンプレートの論理 ID と種類（例 `AWS::S3::Bucket`）。両方が同じ資源だけを通す | 同上 |
| `pipeline.approved_data_loss[].until` | `pipeline.approved_data_loss` に書くなら必須 | 承認の期限。UTC の日時（例 `2026-01-31T00:00:00Z`）で、反映の時点から 7 日以内にする。過ぎたものと 7 日より先のものは通さない | 同上 |
| `pipeline.check_role` | 任意 | オーガナイザーのセッションが反映の結果を読む[確認のロール](../nd-factory/detail/pipeline.md#確認のロール)を作る。無ければ作らない。本番の環境には書かない。1 時間の証明の発行者が公開されてから書く | 同上 |
| `pipeline.check_role.issuer_url` | `pipeline.check_role` があれば必須 | 1 時間の証明の発行者の URL。`https://` で始まり、末尾に `/` を付けない。同じ URL の ID プロバイダは、アカウントに 1 つしか作れない | 同上 |
| `pipeline.check_role.subject` | `pipeline.check_role` があれば必須 | 使えるチームとプロジェクト（`<チームの ID>:<プロジェクトの ID>`） | 同上 |
| `pipeline.session_image` | 任意 | 版ごとのセッションのイメージ（arm64 と x86_64）を反映のパイプラインで組み立てて置き、PC はそれを取るだけにする（[pipeline.md の「セッションのイメージ」](../nd-factory/detail/pipeline.md#セッションのイメージ)）。無ければ置かず、PC が最初のセッションの前に組み立てる | 反映のパイプラインのスタック（イメージの段）・PC へ配る nd ランタイム |
| `pipeline.session_image.repository` | `pipeline.session_image` があれば必須 | ECR Public の置き場（`public.ecr.aws/<登録の別名>/<名前>`）。置き場は同じアカウントの us-east-1 に、人が先に作る。設置ごとに 1 つにし、ほかの設置と共有しない（共有すると、片方の片付けが、もう片方の配っているイメージを消し得る） | 同上 |
| `pipeline.dockerhub_secret` | 任意 | Docker Hub の認証情報（`username` と `token`）を入れた Secrets Manager の秘密の名前。ARN でなく名前を書き、`<prefix>/<environment>/` の外の名前にする。秘密は同じアカウントとリージョンに、人が先に作る（[pipeline-approval.md の「Docker Hub の認証情報を使う」](pipeline-approval.md#docker-hub-の認証情報を使う)）。無ければ Docker Hub を認証なしで読む | 反映のパイプラインのスタック（準備の段と、セッションのイメージの段の組み立て） |
| `budget.monthly_usd` | 任意 | 月の予算の額（ドル）。1〜100,000 の整数。無ければ `30` | アプリのスタック（費用の見張り） |
| `budget.scope` | 任意 | 予算が数える範囲。`tags` は資源のタグ `app-prefix` と `app-env` で絞り、`account` はアカウント全体を数える。無ければ `tags`。`tags` は 2 つのタグがアカウントのコスト配分タグとして有効なことが前提で、有効でない間は予算が費用を 0 と数え、知らせが来ない。有効にするのは組織に入っていないアカウントか組織の管理のアカウントで、請求の画面の「コスト配分タグ」で `app-prefix`・`app-env` を有効にする（タグの付いた資源ができた後でないと一覧に出ない） | アプリのスタック（費用の見張り）・設置のコマンド（足りない設定の一覧） |
| `ops.notify_emails` | 任意 | 運用の知らせ（予算の超えなど）の宛先。0〜10 件。無ければ空で、メールの購読を作らない | アプリのスタック（費用の見張り） |

未知のキーは誤りになる。読み手の無いキーを先に足さない。キーを足すときは、それを読む構成要素と同じ変更で足す。

使わなくなった最上位のキー `network` と `progress_db` だけは、残っていても誤りにしない。値を読まずに飛ばし、合成のときに「使わなくなったので読み飛ばす」と知らせる。知らせが出たら、設定のファイルから消す。

資源の名前は `<prefix>-<environment>-<用途>`、秘密の器の名前は `<prefix>/<environment>/<用途>` になる。すべての資源にタグ `app-prefix`（値は接頭辞）と `app-env`（値は環境の名前）が付き、費用をこのタグで分けて読める。

## 見本

```json
{
  "prefix": "acme",
  "environment": "test",
  "login": { "google": {} },
  "pipeline": {
    "repository": "example-org/example-app",
    "branch": "main",
    "notify_emails": ["ops@example.com"],
    "dockerhub_secret": "example/dockerhub"
  },
  "budget": { "monthly_usd": 30, "scope": "tags" },
  "ops": { "notify_emails": ["ops@example.com"] }
}
```

## Web Push

通知を利用者の端末へ送るための、VAPID の鍵の組である。Slack への通知には要らない。

1. 反映のパイプラインを併設した設置では、先に [反映のパイプラインの手順書の「下準備を作る・版を上げる」](pipeline-approval.md#下準備を作る版を上げる) の順で、アプリ専用の下準備（bootstrap）とパイプラインのスタックを更新する。通知を送る関数を作る許可が、前の版の bootstrap に無い
2. 設定のファイルに `"web_push": {}` を書き、アプリのスタックを反映する。秘密鍵の器が、自動で作った値で作られる
3. 鍵の組を作る。`npx web-push generate-vapid-keys --json` が `publicKey` と `privateKey` を出す
4. 秘密鍵だけを一時のファイルに書き、器へ入れる。ファイルは入れた後に消す

   ```bash
   aws secretsmanager put-secret-value --profile <profile> \
     --secret-id <prefix>/<environment>/web-push-private-key \
     --secret-string file://<秘密鍵を書いた一時のファイル>
   ```

5. 設定のファイルへ `"web_push": { "public_key": "<publicKey>" }` を書き、アプリのスタックを反映し直す
6. フロントの設定の「アカウント」の「通知」で「この端末を追加」を押し、「テスト送信」で届くことを確かめる。iPhone と iPad は、ホーム画面に加えたアプリの中でだけ受け取れる

鍵の組を替えると、登録済みの端末の購読はすべて使えなくなる。利用者は、端末ごとに外して足し直す。

## ブラウザーの関数

`connector_browser` を `true` にすると、Chromium を入れたコンテナイメージで動く [ブラウザーの関数](../nd-factory/connector-connections.md#ブラウザーの関数) を作る。要るものは設置の形で違う。

| 設置の形 | 有効にする前にすること |
| --- | --- |
| 反映のパイプラインがある | `true` を書いた設定のファイルで、[アプリ専用の下準備](pipeline-approval.md#下準備を作る版を上げる) を先に更新し、次に下の「[運用する環境で設定を変える](#運用する環境で設定を変える)」の順でパイプラインのスタックを更新する。この順を守らないと、イメージを置く段か、反映の直前の検査か、関数を作る所で反映が止まる |
| 設置のコマンドだけで反映する | `deploy` を打つ PC に Docker を入れて動かしておく。`deploy` がその場でイメージ（arm64）を組み立てて置く。Intel か AMD の CPU の PC では、arm64 のイメージを組み立てられる設定（QEMU）も要る |

やめるときは、キーを消して同じ順で更新する。関数は次の反映で消える。置いたイメージは残る。

## 置き場

| 使い方 | 置き場 |
| --- | --- |
| 自分で設置する人 | 自分の手元の、どのリポジトリにも入らない場所（例 `~/.config/nd-factory/<environment>.json`） |
| 反映のパイプラインを使う運用する環境 | 正本は運用する環境のアカウントの SSM のパラメーター `/<prefix>/<environment>/settings`。パイプラインのスタックが、設置のコマンドへ渡した設定のファイルの全文をここへ書き、準備のアクションがここから読む。運用する人の手元のコピーは `~/.config/nd-factory/<environment>.json` に置く |

設定のファイルの実物をこのリポジトリにコミットしない（`.gitignore` が `infra/settings.json` などを外す）。試験と CI は作り物の値の `infra/test/fixtures/settings.json` だけを使う。

## 運用する環境で設定を変える

1. 手元のコピーを直す
2. [反映の前にすること](setup.md#反映の前にすること) を行う。手順 6 の `deploy` は、期限の無い古いロググループに期限を付け、30 日より前のログを消す。消えたログは戻せない
3. 設置のコマンドでパイプラインのスタックの差分を見る: `npm run nd-setup -- diff --profile <profile> --settings ~/.config/nd-factory/<environment>.json --out <置き場> --stack pipeline`。差分に SSM のパラメーターの値の変化が出る
4. 差分をリリース承認ゲートで承認する（自動の承認では通さない。[setup.md](setup.md#運用する環境) の「運用する環境」）
5. 承認の後、反映の段への遷移を止め、実行中の反映が終わるまで待つ。止めないまま書き換えると、古い設定で準備した実行が反映の段へ進みうる
6. `deploy` を打つ
7. [pipeline-approval.md の「設定を書き換える手順」](pipeline-approval.md#設定を書き換える手順) の 4 で、古い設定の実行を止める。その後は、参照先の 4 の判定と 5、6 に従う。レビュー済みの Pull Request のマージと遷移の再開は、参照先の 4 で先へ進めると判定した場合だけ行う

パラメーターを書き換えただけでは、アプリのスタックは変わらない。遷移を戻せる環境では、手順 7 のマージで始まる実行が、新しい設定をアプリに反映する。遷移を止めたままにする環境では、アプリに以前の設定が残る。

新しい設定をアプリへ反映する実行は、起点のブランチへの push で始める。パイプラインを手で始めた実行（`aws codepipeline start-pipeline-execution` や CodePipeline のコンソールの画面の「変更をリリースする」）は、反映の段の直前の検査が「起点のブランチへの push で始まった実行でない」として止める。手順 7 でマージする Pull Request が無いときは、設定を変えた記録の Pull Request などを起点のブランチへマージして実行を始める。

設定のファイルには、環境の種類（`environment_kind`）と商用利用の開始の宣言（`launch_declared`）も書ける。`environment_kind` を `development` にすると、`pipeline.check_role` のある設置では、パイプラインのスタックが[診断の関数](../nd-factory/server-diagnosis.md)とそれを呼ぶ権限も作る。2 つのキーの意味と、書いてよくなる時期は[キー](#キー)の表にある。商用利用の開始を準備するときは、設計の[「人の確定の段階」の「商用利用の開始」](../nd-factory/detail/api.md#人の確定の段階)に従う。人の承認を待たない今の反映のパイプラインは、商用利用を宣言した本番の設定を反映しない。

手元のコピーを失ったら、パラメーターから読み直す（`aws ssm get-parameter --name /<prefix>/<environment>/settings`）。
