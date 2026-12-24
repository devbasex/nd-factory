# 秘密を回す手順

サービス自身が使う秘密（[秘密を読める関数](../nd-factory/detail/app-stack.md#秘密を読める関数) の表の秘密）を、新しい値へ替え、古い値を無効にする手順である。値を初めて入れる手順は [IdP のクライアントと App の作り方](idp-and-apps.md) と [設定のファイルの Web Push](settings.md#web-push) にある。この文書は、入れた後に替える所だけを書く。秘密の器の分け方は変えない。

利用者が登録した [シークレット](../nd-factory/detail/secrets.md) は利用者がフロントから替えるので、この文書の外に置く。

## いつ回すか

| 契機 | 回すもの |
| --- | --- |
| 値が漏れた・漏れた疑いがある（課題・ログ・画面の共有・手元のファイルに値が出た、置き場のアカウントへ知らない主体が入った） | 漏れた値の器をすぐに回す。どの器か分からなければ、その主体が読めた器をすべて回す |
| 器の値を読めた人（AWS の profile か、OAuth App・GitHub App の管理の画面を持つ人）が、その役を外れた | その人が読めた器 |
| 下の表の周期が来た | 周期のある器 |

周期は、止まる時間が無い器にだけ置く。止まる時間がある器と利用者の手間が要る器は、周期では回さず、上の 2 つの契機でだけ回す。回すたびに利用者を止めるより、漏れたときにすぐ回せる手順を持つ方が守りが強いためである。

| 器 | 周期 | 替える間に止まるもの |
| --- | --- | --- |
| [Google の OAuth クライアントの secret](#google-と-github-のサインインの-client-secret)（`<prefix>/<environment>/google-oauth`） | 1 年 | 無い |
| [GitHub の OAuth App の client secret](#google-と-github-のサインインの-client-secret)（`<prefix>/<environment>/github-oauth`） | 1 年 | 無い |
| [GitHub App の client secret と秘密鍵](#github-app-の-client-secret-と秘密鍵)（`<prefix>/<environment>/github-app-client-secret`・`github-app-private-key`） | 1 年 | 無い |
| [Web Push の VAPID の秘密鍵](#web-push-の-vapid-の秘密鍵)（`<prefix>/<environment>/web-push-private-key`） | 置かない | 端末への通知。利用者が端末を足し直すまで届かない |
| [進行表の DB の管理の役割](#進行表の-db-の管理の役割)（`<prefix>/<environment>/progress-db-admin`） | 置かない | DB の用意の関数（数分） |
| [プロジェクトごとの DB の URL](#回す手順を持たない器)（`<prefix>/<environment>/progress-db/` の下） | — | — |
| [通知先の値](#回す手順を持たない器)（`<prefix>/<environment>/notify/` の下） | — | — |

GitHub のサインインの仲介の署名の鍵は KMS の外へ出ないので、器でなく設定のファイルで替える（[署名の鍵を差し替える](idp-and-apps.md#署名の鍵を差し替える)）。このリポジトリのリリースだけに使う GitHub App の秘密鍵は器に置かないが、替え方は [GitHub App](#github-app-の-client-secret-と秘密鍵) の 1〜2 と 5 と同じで、器の代わりに `~/.config/nd-factory-release/private-key.pem` を置き換える。

## 共通の決まり

- **人の承認**: 回すのは人である。AWS の資源を反映のパイプラインと設置のコマンドの外で変える段（下の手順で「承認の要る段」と書いた所）は、MVV の P1 に当たるので、打つ前に人の承認を受ける。器の値を入れる段は、値を初めて入れるときと同じ扱いにする
- **値の渡し方**: 秘密の値をコマンドの引数に直に書かない。シェルの履歴とプロセスの引数に残る。[GitHub の OAuth App の 4](idp-and-apps.md#順序-1) と同じ形で、自分だけが読める一時のファイルを通して渡し、ファイルはコマンドの終わりに消す。下の例もこの形にしてある
- **替える順**: 新しい値を使える状態にしてから、古い値を無効にする。相手（Google・GitHub）が 2 つの値を同時に受ける器は、新しい値を足し、器へ入れ、使われていることを確かめてから古い値を消す
- **記録**: 運用する環境では、回した器・契機・各段の時刻・確かめの結果を、運用する環境の作業の課題のコメントに残す。値は書かない。自分で設置する人は手元に残し、リポジトリと課題に書かない
- 各コマンドの末尾には、回す設置の `--profile <profile>` を付ける（例では「…」と略す）

### 器の値を入れる

器の名前を `<器>` に入れて貼り、`secret:` と出てから値を貼って Enter を押す（入力は画面に出ない）。PEM のように複数の行の値は、この形でなく、手元に落としたファイルを `--secret-string file://<ファイル>` で渡し、入れた後にファイルを消す。

```bash
(
  umask 077
  file=$(mktemp) || exit 1
  trap 'rm -f "$file"' EXIT
  printf 'secret: '
  IFS= read -rs secret
  echo
  [ -n "$secret" ] || { echo '入力が空のため中止した' >&2; exit 1; }
  printf '%s' "$secret" > "$file"
  aws secretsmanager put-secret-value … --secret-id <器> --secret-string "file://$file" --query VersionId
)
```

出力の版の ID を記録に残す。入れた後は `aws secretsmanager list-secret-version-ids … --secret-id <器> --query 'Versions[].{stages:VersionStages,created:CreatedDate}'` で、`AWSCURRENT` の版の作られた日時が今であることを確かめる。

## Google と GitHub のサインインの client secret

器の値はどの関数も読まず、CloudFormation が動的な参照で利用者プールの IdP へ渡す（[秘密を読める関数](../nd-factory/detail/app-stack.md#秘密を読める関数)）。CloudFormation は、IdP の資源を更新するときにだけ動的な参照を読み直す。器の値を替えただけの反映では IdP が更新されず、利用者プールは古い secret を使い続ける。そのため、器へ入れた後に、利用者プールの IdP の secret を直に替える段がある。

Google の OAuth クライアントも GitHub の OAuth App も、secret を 2 つ同時に持てる。新しい secret を足してから古い secret を消すので、サインインは止まらない。

| 順 | すること | 古い secret |
| --- | --- | --- |
| 1 | 新しい secret を作る。Google は Google Cloud のコンソールの「API とサービス > 認証情報」の OAuth クライアントで secret を足す。GitHub は組織の「Developer settings > OAuth Apps」の App で「Generate a new client secret」を押す。secret は作った時の 1 回だけ表示されるため、2 を終えるまで画面を閉じない | 使える |
| 2 | [器の値を入れる](#器の値を入れる)。器は `<prefix>/<environment>/google-oauth` か `<prefix>/<environment>/github-oauth` | 使える |
| 3 | 承認の要る段。下のコマンドで、器の値を利用者プールの IdP へ入れる | 使える |
| 4 | 新しい窓（プライベートの窓）で、回した IdP でサインインできることを確かめる | 使える |
| 5 | 1 の画面で古い secret を消す（Google は無効にしてから消す） | 使えない |
| 6 | もう一度サインインできることを確かめる | — |

3 のコマンドは、`<IdP>` に Google なら `Google`、GitHub なら `github` を、`<器>` に 2 の器の名前を入れる。利用者プールの ID は `aws cognito-idp list-user-pools … --max-results 60 --query "UserPools[?Name=='<prefix>-<environment>-users'].Id" --output text` で読む。今の IdP の設定を読み、secret だけを器の値に替えて書き戻す。値は画面に出さない。`jq` を使う。

```bash
(
  set -o pipefail
  umask 077
  file=$(mktemp) || exit 1
  trap 'rm -f "$file"' EXIT
  pool=<利用者プールの ID>
  aws cognito-idp describe-identity-provider … --user-pool-id "$pool" --provider-name <IdP> \
      --query IdentityProvider.ProviderDetails --output json \
    | jq --rawfile s <(aws secretsmanager get-secret-value … --secret-id <器> --query SecretString --output text | tr -d '\n') \
        '.client_secret = $s' > "$file" || exit 1
  aws cognito-idp update-identity-provider … --user-pool-id "$pool" --provider-name <IdP> \
    --provider-details "file://$file" --query IdentityProvider.LastModifiedDate
)
```

- 4 で失敗したら、5 へ進まない。古い secret は生きているので、器へ古い secret を入れ直して 3 を打ち直せば元に戻る。古い secret が手元に無ければ、器の版 `AWSPREVIOUS` から入れ直す（`aws secretsmanager update-secret-version-stage … --secret-id <器> --version-stage AWSCURRENT --move-to-version-id <AWSPREVIOUS の版の ID> --remove-from-version-id <今の版の ID>`）
- 3 を打たずに 5 へ進むと、サインインが止まる。その後に IdP が反映で更新されたときと同じく、利用者プールが器の値を読み直すまで戻らない
- 後の反映で IdP が更新されても、読み直すのは同じ器の値なので、3 で入れた値と変わらない

## GitHub App の client secret と秘密鍵

API の関数（秘密鍵は通知を送る関数も）が実行のときに器を読み、読んだ値を 5 分まで使い続ける。GitHub App は client secret も秘密鍵も複数を同時に持てるので、止まる時間は無い。client secret と秘密鍵は別々に回してよい。漏れたのが片方なら、その片方だけを回す。

| 順 | すること | 古い値 |
| --- | --- | --- |
| 1 | 組織の「Developer settings > GitHub Apps」の App で、新しい client secret（「Generate a new client secret」）か秘密鍵（「Generate a private key」。`.pem` が落ちる）を作る | 使える |
| 2 | 器へ入れる。client secret は [器の値を入れる](#器の値を入れる) で `<prefix>/<environment>/github-app-client-secret` へ。秘密鍵は落ちた `.pem` を `--secret-string file://<.pem>` で `<prefix>/<environment>/github-app-private-key` へ入れ、入れた後に `.pem` を消す | 使える |
| 3 | 5 分より長く待つ。API の関数が前の値を使い終える | 使える |
| 4 | フロントで、接続したリポジトリの一覧が読めることを確かめる（秘密鍵）。client secret は、「GitHub App 連携」の「GitHub App インストール」から GitHub へ行き、フロントへ戻れることを確かめる | 使える |
| 5 | 1 の画面で、古い client secret か古い秘密鍵を消す | 使えない |

4 で失敗したら 5 へ進まない。古い値は GitHub で生きているので、器を `AWSPREVIOUS` の版へ戻し（[上の戻し方](#google-と-github-のサインインの-client-secret) と同じコマンド）、5 分待てば元に戻る。

## Web Push の VAPID の秘密鍵

VAPID の鍵の組は、端末の購読がそれぞれ公開鍵に結ばれている。鍵の組を替えると、登録済みの端末の購読はすべて使えなくなり、利用者が端末ごとに通知先を外して足し直すまで、その端末へ通知は届かない（[設定のファイルの Web Push](settings.md#web-push)）。古い秘密鍵を GitHub や Google のように相手の側で無効にする手段は無く、古い鍵で送れるのは、古い購読が残る端末へだけである。そのため周期では回さない。

1. 承認を受ける。回すと全員の端末への通知が止まるため、止まることと、利用者が端末を足し直す手間を、承認の材料に書く
2. 鍵の組を作る。`npx web-push generate-vapid-keys --json` が `publicKey` と `privateKey` を出す
3. 秘密鍵を [器の値を入れる](#器の値を入れる) で `<prefix>/<environment>/web-push-private-key` へ入れる
4. 設定のファイルの `web_push.public_key` を新しい `publicKey` に替え、アプリのスタックを反映する。運用する環境では [運用する環境で設定を変える](settings.md#運用する環境で設定を変える) に従い、反映のパイプラインで反映する
5. 3 から 4 の反映が終わって 5 分が経つまで、送る関数の秘密鍵と公開鍵の組が合わず、端末への通知は届かない。Slack への通知は止まらない
6. 自分の端末で、フロントの設定の「アカウント」の「通知」から古い端末を外し、「この端末を追加」で足し直し、「テスト送信」で届くことを確かめる
7. 利用者へ、端末を外して足し直すよう知らせる

戻すときは、器を `AWSPREVIOUS` の版へ戻し、`web_push.public_key` を前の値に戻して反映する。6 で足し直した端末は、もう一度足し直す。

## 進行表の DB の管理の役割

器は DB の用意の関数だけが読み、Data API を呼ぶたびに器の値で DB へ入る（[秘密を読める関数](../nd-factory/detail/app-stack.md#秘密を読める関数)）。クラスタのパスワードは、スタックが作ったときに器から入れたもので、器の値を替えてもクラスタのパスワードは替わらない。クラスタの側を替える段は、反映のパイプラインと設置のコマンドの外で AWS の資源を変えるので、承認の要る段である。

クラスタのパスワードを替えてから、器の `AWSCURRENT` を新しい版へ移すまでの間（数分）、用意の関数は DB へ入れない。この間に始まった用意と[資格情報の差し替え](../nd-factory/detail/database.md#差し替えで古い接続を切る)は通らず、保留が残る。そのため周期では回さず、用意と差し替えが動いていない時間に回す。

1. 承認を受ける
2. 新しい値を、器の版の段 `AWSPENDING` に入れる。今の値の JSON の `password` だけを替える。値は画面に出さない

   ```bash
   (
     set -o pipefail
     umask 077
     file=$(mktemp) || exit 1
     trap 'rm -f "$file"' EXIT
     id=<prefix>/<environment>/progress-db-admin
     password=$(aws secretsmanager get-random-password … --password-length 32 --exclude-punctuation --query RandomPassword --output text) || exit 1
     aws secretsmanager get-secret-value … --secret-id "$id" --query SecretString --output text \
       | jq --arg p "$password" '.password = $p' > "$file" || exit 1
     aws secretsmanager put-secret-value … --secret-id "$id" --secret-string "file://$file" \
       --version-stages AWSPENDING --query VersionId
   )
   ```

   出力の版の ID を控える。この時点では、用意の関数は今の値で DB へ入り続ける

3. 承認の要る段。`AWSPENDING` の値をクラスタのパスワードにし、クラスタが使えるまで待つ

   ```bash
   (
     umask 077
     file=$(mktemp) || exit 1
     trap 'rm -f "$file"' EXIT
     aws secretsmanager get-secret-value … --secret-id <prefix>/<environment>/progress-db-admin \
         --version-stage AWSPENDING --query SecretString --output text \
       | jq '{DBClusterIdentifier: .dbClusterIdentifier, MasterUserPassword: .password, ApplyImmediately: true}' > "$file" || exit 1
     aws rds modify-db-cluster … --cli-input-json "file://$file" --query DBCluster.Status
   )
   aws rds wait db-cluster-available … --db-cluster-identifier <prefix>-<environment>-progress-db
   ```

4. 器の `AWSCURRENT` を 2 の版へ移す: `aws secretsmanager update-secret-version-stage … --secret-id <prefix>/<environment>/progress-db-admin --version-stage AWSCURRENT --move-to-version-id <2 の版の ID> --remove-from-version-id <今の AWSCURRENT の版の ID>`。続けて `AWSPENDING` を外す: `aws secretsmanager update-secret-version-stage … --secret-id <prefix>/<environment>/progress-db-admin --version-stage AWSPENDING --remove-from-version-id <2 の版の ID>`
5. 新しい値で入れることを確かめる: `aws rds-data execute-statement … --resource-arn <クラスタの ARN> --secret-arn <器の ARN> --database postgres --sql "SELECT 1"`。一時停止の後は `DatabaseResumingException` が返るため、間を置いて打ち直す。古い値はクラスタのパスワードでなくなった時点（3）で使えない
6. 3 から 4 の間に用意か差し替えが通らなかったプロジェクトは、関数の呼び直しが新しい値で入り直す。呼び直しの上限を超えて保留が残れば運用へ知らせが届く（[DB の決まり](../nd-factory/detail/database.md) の I22）ので、その知らせに従う

3 で失敗したら、クラスタのパスワードは替わっていないので、`AWSPENDING` を外して終える。4 の後に 5 が通らないときは、3 が効いていない。3 を打ち直す。

## 回す手順を持たない器

| 器 | 理由と替え方 |
| --- | --- |
| プロジェクトごとの DB の URL | 値を作り、替えるのは DB の用意の関数である。割り当てを移すたびに[資格情報の差し替え](../nd-factory/detail/database.md#割り当てを移すときの差し替え)で替わり、古いパスワードでの接続は切られる。人は器を直に替えない |
| 通知先の値 | 利用者が通知先を足すたびに API の関数が作り、外すと消す。値は利用者のもの（Slack の Webhook の URL、端末の購読）で、替えるのは利用者である。Slack の URL が漏れたら、利用者が Slack で Webhook を作り直し、フロントで通知先を外して足し直す |
