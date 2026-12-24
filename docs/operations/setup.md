# 設置の手順

AWS へ設置するときは、設置のコマンド `npm run nd-setup` を使う。コマンドは 2 つの段に分かれる。

| 段 | すること | AWS へ書くか |
| --- | --- | --- |
| `diff` | 確かめ・合成・差分を作り、合成の結果を置き場へ保存して、確認の値を出して止まる | 書かない |
| `deploy` | `diff` が保存した合成の結果を、確認の値が同じときだけ反映する。合成し直さない | 書く |

差分を見たものと同じものだけを反映するため、`deploy` は `diff` の置き場と確認の値の組でしか動かない。`cdk deploy` をこのコマンドの外で直に打たない。

## 前提

| 要るもの | 中身 |
| --- | --- |
| Node | 24（`.node-version`）。最上位で `npm ci` を打っておく。リポジトリは、履歴の全部を持つ `git clone` で取る（[バージョン](../nd-factory/detail/repository.md#バージョン) をコミットの時刻から決めるため） |
| リポジトリのバージョン | 最新の Release のタグ（下のコマンド）。`main` の先頭は検証環境で確かめる前なので、勧めない |
| AWS の profile | 反映する先のアカウントへ入れる profile。アカウントは profile の主体（`sts get-caller-identity`）から、リージョンは profile の `region` から読む。資格情報は profile だけから受け、環境変数の資格情報を混ぜない。環境変数 `AWS_REGION` を置いているとそちらのリージョンが先になるため、外して打つ |
| 設定のファイル | リポジトリの外に置く JSON。キーと置き場は [settings.md](settings.md) にある |
| CDK の bootstrap | 反映する先のアカウントとリージョンに、既定の qualifier（`hnb659fds`）の bootstrap があり、その版が合成の結果の求める版以上であること |

最新の Release のタグは次で取る。

```bash
git clone https://github.com/devbasex/nd-factory.git && cd nd-factory
git checkout "$(curl -fsSL https://api.github.com/repos/devbasex/nd-factory/releases/latest | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).tag_name')"
```

更新では `git fetch --tags` の後に新しいタグへ切り替え、`diff` から打つ。**Release を飛ばさず、古い順に 1 つずつ入れる。** 飛ばすと、データの移行をしないまま、古い形を消す Release が入る（[リリースをまたぐ変更](../nd-factory/detail/ci.md#リリースをまたぐ変更)）。

bootstrap が無いか版が足りないと、コマンドは求める版と今の版を示して終了コード 5 で止まる。コマンドは bootstrap を自分では打たない。

- 自分で設置する人: 自分のアカウントで次を打ってから、`diff` を打ち直す

  ```bash
  npx cdk bootstrap aws://123456789012/us-west-2 --profile <profile>
  ```

- 運用する環境: bootstrap はほかのサービスと共有していることがある。上げるかどうかはリリース承認ゲートで決める。承認では、コマンドが示した求める版と今の版、打つ bootstrap のコマンド（上と同じ形）を示す。bootstrap はリリース承認ゲートで承認した後にだけ打ち（自動の承認では通さない）、打った後に `diff` を打ち直す。`diff` は bootstrap が足りない間は差分と確認の値を出さないため、この承認は `diff` の差分の承認より先に取る

## diff: 差分と確認の値を出す

```bash
npm run nd-setup -- diff --profile <profile> --settings <設定のファイル> --out <合成の結果の置き場> [--stack app|pipeline]...
```

| 引数 | 必須 | 意味 |
| --- | --- | --- |
| `--profile` | 必須 | 反映する先の AWS の profile |
| `--settings` | 必須 | 設定のファイルのパス |
| `--out` | 必須 | 合成の結果を保存する置き場。打つたびに中身を消してから書く。`cdk.out/` の下（例 `cdk.out/test`）に置けばリポジトリに入らない |
| `--stack` | 任意 | 合成して差分を見るスタック。`app`（アプリのスタック）か `pipeline`（反映のパイプライン）で、繰り返して渡せる。無ければ設定のファイルで作るスタックのすべて（`app` と、`pipeline` があれば `pipeline`） |

相対パスは、コマンドを打った場所から解く。

確かめは次の順に行い、どこかで欠ければその段の終了コードで止まる。どの段で止まっても AWS へは書かない。

1. 引数（終了コード 2）。設定のファイルに `pipeline` が無いのに `--stack pipeline` を渡したときもここで止まる
2. 設定のファイル（3）。足りない・誤ったキーを 1 件 1 行で示す
3. profile（4）
4. フロントのビルドと合成（6）
5. bootstrap の版（5）。求める版は合成の結果にしか無いため、合成の後に読む
6. 差分の作成（6）。`cdk diff --method=template` で、保存した合成の結果と今のスタックのテンプレートを比べる。変更のセットは作らない

通ると、次を出して終了コード 0 で止まる。

| 出すもの | 中身 |
| --- | --- |
| 差分 | スタックごとの資源の足し・変え・消し |
| 作る資源の名前 | スタックの名前と、利用者プール・利用者の表・秘密の器・接続・承認を拒む方針などの名前。名前はすべて `<prefix>-<environment>-<用途>`（秘密の器とパラメーターは `<prefix>/<environment>/<用途>`）になる |
| 戻り先の URL | `app` を選んだときだけ。Google のクライアントに登録する URL（例 `https://<prefix>-<environment>-login.auth.<リージョン>.amazoncognito.com/oauth2/idpresponse`）。使い方は [idp-and-apps.md](idp-and-apps.md) にある |
| 確認の値 | 下の「確認の値」の形。`deploy` に渡す |
| 次に打つコマンド | 確認の値を入れた `deploy` のコマンド |
| 足りない設定 | 出力の最後の欄。反映の前に直すとよい設定を 1 件 1 行で示し、無ければ「足りない設定: 無し」を出す。下の「足りない設定」にある |

## 足りない設定

`diff` は出力の最後に「足りない設定」の欄を出す。足りない設定があっても反映はでき、終了コードは 0 のまま変わらない。反映の前に直すかは設置する人が決める。欄を作るために AWS を読むだけで、AWS へは書かない。

| 行 | 出るとき | 直し方 |
| --- | --- | --- |
| Google のクライアントの ID が無い | 設定のファイルに `login.google.client_id` が無い | フロントはログインの設定を待つ。[idp-and-apps.md](idp-and-apps.md) の順でクライアントを作り、`client_id` を書いて `diff` と `deploy` を打ち直す |
| コスト配分タグが有効でない | `budget.scope` が `tags`（既定）で、タグ `app-prefix`・`app-env` のどれかが有効でない | 有効になるまで予算は 0 を数え続け、予算の知らせは鳴らない。行が示す先（組織に入っていなければこのアカウントの請求の画面、組織のメンバーなら組織の管理のアカウント）で有効にする。請求の画面のコスト配分タグの一覧にキーがまだ無ければ（タグの状態が `Missing`）、すぐには有効にできない（行はそのキーを「一覧にまだ出ていない」と挙げる）。`Missing` は一覧にキーが無いことだけを示し、タグの付いた資源がまだ無いときのほか、資源はあるが一覧への反映を待っているときも出る。タグの付いた資源がまだ無ければ（初めての設置など）`deploy` で作り、すでにあれば `deploy` を打たずに一覧への反映を待つ（資源ができてから最大 24 時間）。一覧にキーが出てから有効にし、`diff` を打ち直して行が消えたことを確かめる（[AWS のタグの有効化](https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/activating-tags.html)）。有効にできなければ `budget.scope` を `account` にする（[settings.md](settings.md)） |
| コスト配分タグが有効かを確かめられない | タグの状態を読めない | 行が示す次の操作に従う。組織に入っていなければ `ce:ListCostAllocationTags` を許した profile で打ち直し、組織のメンバーなら組織の管理のアカウントへ有効化を頼むか `budget.scope` を `account` にする |
| 運用の知らせの宛先が空 | 設定のファイルの `ops.notify_emails` が無いか空 | 宛先のメールを書く。無いと予算と運用の知らせがどこにも届かない |
| `Fn::GetAZs` が返す AZ が 2 つ未満 | 既定の VPC の既定のサブネットが 1 つの AZ にだけある | 反映がネットワークを作れずに止まる。既定の VPC の別の AZ に既定のサブネットを作る（`aws ec2 create-default-subnet --profile=<profile> --region=<リージョン> --availability-zone <AZ>`。行は `diff` に渡した profile と、それが解いたリージョンを入れて示す）か、既定のサブネットをすべて消す |
| `Fn::GetAZs` が返す AZ の数を確かめられない | サブネットか AZ を読めない | 下の許しを持つ profile で打ち直す |
| 利用者が居るのに、導入の時の移行が済んでいない | 利用者が居るのに、最初の SaaS オーナーを付けた印か、通知のトグルの導入を終えた印がテーブル `db-saas` に無い | アプリのスタックの反映の後に自動で流れるので、待ってから `diff` を打ち直す。反映から 1 時間を過ぎても出るなら [流れていないとき](saas-owner.md#流れていないとき) の順で調べる |
| <照らし> を確かめられない（<例外の名前>: <文>） | 上の行の照らし（Google のクライアントの ID・コスト配分タグ・運用の知らせの宛先・`Fn::GetAZs` が返す AZ の数・導入の時の移行）が、上の行で扱わない例外を投げた。AWS の読みの失敗（例: タグの状態は読めたが組織を読めない。認証の期限切れ・通信の失敗・権限の不足）のほか、照らしのコードの不具合（例: `TypeError`）でも出る | 行は原因を決めつけないため、括弧の中の例外で原因を確かめる。AWS の読みの失敗なら profile の認証と通信を直し、権限が足りなければ下の許しを足して `diff` を打ち直す。コードの不具合なら打ち直しでは直らないため、行をそのまま添えて知らせる。ほかの照らしは続くため、その照らしの行だけが欠ける |

`budget.scope` が `account` のときは、コスト配分タグの行を出さず、タグの状態も読まない。

欄を作るために、`diff` に渡す profile には次の読み取りの許しが要る。無くても `diff` は止まらず、その行が「確かめられない」になる。

| 許し | 読むもの |
| --- | --- |
| `ce:ListCostAllocationTags` | コスト配分タグ `app-prefix`・`app-env` の状態 |
| `organizations:DescribeOrganization` | 組織に入っているかと、組織の管理のアカウント（タグを有効にする先を示すため） |
| `ec2:DescribeSubnets` | 既定のサブネットのある AZ |
| `ec2:DescribeAvailabilityZones` | 既定のサブネットが無いときの、使える AZ |
| `dynamodb:GetItem` | テーブル `db-saas` の、導入の時の移行が済んだ印 |
| `dynamodb:Scan` | テーブル `db-users` に利用者が居るか（印が無いときだけ、件数だけを読む） |

## 確認の値

```text
<合成の結果の要約値の先頭 12 桁>:<アカウント>:<リージョン>:<スタックの一覧>
```

例: `3f2a9c0d1b7e:123456789012:us-west-2:app,pipeline`。スタックの一覧は渡した順に依らず `app`・`pipeline` の順に並ぶ。

要約値は、置き場のすべてのファイル（テンプレート・manifest・フロントと Lambda のアセット・選んだスタックの一覧 `nd-setup-stacks.json`）の中身から作る SHA-256 である。そのため、次のどれかで値が変わり、`deploy` は終了コード 7 で止まる。

- 置き場のファイルを 1 バイトでも書き換えた・足した・消した
- `diff` と違うアカウントかリージョンの profile を `deploy` へ渡した
- 別の `diff` で同じ置き場を上書きした（後の `diff` の確認の値だけが通る）

要約値は次のシェルの式と同じ値である。反映のパイプラインも同じ式で数える。

```bash
cd <合成の結果の置き場> && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-64
```

## deploy: 保存した合成の結果を反映する

```bash
npm run nd-setup -- deploy --profile <profile> --assembly <合成の結果の置き場> --confirm <確認の値>
```

| 引数 | 必須 | 意味 |
| --- | --- | --- |
| `--profile` | 必須 | 反映する先の AWS の profile。`diff` と同じアカウントとリージョンでなければ確認の値が合わない |
| `--assembly` | 必須 | `diff` の `--out` に渡した置き場 |
| `--confirm` | 必須 | `diff` が出した確認の値 |

`deploy` は `--stack` を受けない。反映するスタックは `diff` で選んで置き場に保存した一覧に従う。

確かめは次の順に行う。どこかで欠ければ、AWS へ書かずに止まる。

1. 置き場と、その中の `nd-setup-stacks.json`（3）
2. profile（4）
3. bootstrap の版（5）
4. 確認の値を数え直し、`--confirm` と比べる（7）

同じときだけ、置き場をそのまま `cdk deploy --app <置き場>` で反映する。合成し直さない。反映が失敗すると終了コード 8 で、CloudFormation の戻しで前の状態へ戻る。原因を直して `diff` から打ち直す。

## 使い方の場面

### 自分で設置する人

1. 設定のファイルに `"login": { "google": {} }` を置く（`client_id` は書かない）
2. `diff` を打ち、差分と資源の名前を読む
3. 差分に納得したら、出た確認の値で `deploy` を打つ。確認の値は端末にしか出ないため、控えておく（スタックを消して作り直すときに、反映した先のアカウントとリージョンの出所になる）。秘密の器ができ、フロントは「サインインの設定を待っています」を示す
4. [idp-and-apps.md](idp-and-apps.md) の順で Google のクライアントを作り、器へ secret を入れて確かめる
5. 設定のファイルへ `client_id` を書き、`diff` と `deploy` を打ち直す
6. 運営する人が最初にサインインし、設定に「SaaS 管理」が出ることを確かめる（[SaaS オーナーの手順](saas-owner.md)）

手元のマシンへの応答の署名は、反映のパイプラインを併設した設置でだけ始まる（[設計](../nd-factory/detail/machine-security.md#応答の署名を始める)）。併設しない設置では、`deploy` は署名の鍵を作らず、API は署名なしで動く。マシンの登録と実行は今までどおり使える。併設した設置で設置のコマンドからアプリのスタックを反映したときは、前の証明を引き継ぐ。

パイプラインを併設する場合は、反映の前に [pipeline-approval.md](pipeline-approval.md) の移行の手順を行う。

### 運用する環境

- 設置のコマンドで反映するのはパイプラインのスタックだけにする。`diff` に `--stack pipeline` を渡す。アプリのスタックは反映のパイプラインが、人の承認を待たずに反映する（[pipeline-approval.md](pipeline-approval.md)）。承認を待たないのは起点のブランチへのマージの後のパイプラインの個々の実行である。本番のリリースである GitHub Release とタグを作ることは、その前にリリース承認ゲートで持ち主の承認を受ける（[決定 142・158](../nd-factory/detail/pipeline.md#決めたことと理由)、[リリースの前の確認](pipeline-approval.md#リリースの前の確認)）
- パイプラインのスタックの `diff` の差分をリリース承認ゲートで承認した後にだけ `deploy` を打つ（自動の承認では通さない）。`deploy` に渡した確認の値は、承認の記録と一緒に控えておく。アプリのスタックはパイプラインのスタックと同じアカウントとリージョンに反映されるため、アプリのスタックを消して作り直すときの接続先の出所になる。設定を変えるときも同じ（[settings.md](settings.md) の「運用する環境で設定を変える」）
- パイプラインのスタックを反映する前に、次の 3 つを確認する。このリポジトリの検証環境では、[pipeline-approval.md の「このリポジトリの検証環境で外す条件」](pipeline-approval.md#このリポジトリの検証環境で外す条件)を当てて読み替える。確認が済んだらスタックを反映し、初めての設置ではその後で GitHub との接続を有効にする。確認の方法と順序は [pipeline-approval.md の「順序のまとめ」](pipeline-approval.md#順序のまとめ) にある
  - 起点のブランチの保護と、その保護を編集できる主体
  - 信頼する基点（確認を始めるコミット）を決め、そこから起点のブランチの先端までの変更がすべて、レビューで承認された Pull Request を経て入ったこと
  - 反映を操作できる主体と、設定を書き換えられる主体
- 設定を変えるときの手順は [settings.md](settings.md) にある

### 進行表の DB のログと監査の設定

DB の用意の関数は、プロジェクトの役割のパスワードを SCRAM-SHA-256 の検証子にして引数で渡す。検証子も認証に使う秘密のため、関数は送る前に次の設定を読み、1 つでも外れていれば検証子を送らずに止まる（用意と差し替えが通らない）。

| 設定 | 求める値 | 置く所 |
| --- | --- | --- |
| `log_parameter_max_length` | `0`（文のログに引数の値を書かない） | スタックがクラスタのパラメータの群で置く。管理の役割はセッションで変えられない |
| `log_parameter_max_length_on_error` | `0`（失敗のログに引数の値を書かない） | スタックがクラスタのパラメータの群で置き、関数もトランザクションの中だけで置く |
| `pgaudit.log_parameter` | 無いか `off` | pgAudit を使うときに、クラスタのパラメータの群か役割の設定で守る |
| `pgaudit.log` | 無いか、`role` を含まない（`all` も `role` を含む。`all, -role` は通る） | 同上。役割の文は本文に検証子を持つため |
| `rds.restrict_password_commands` | 有効なら、管理の役割が `rds_password` の役割を持つ（パスワードを書く文をその役割に限るため） | スタックがクラスタのパラメータの群で `1` に置く。管理の役割はクラスタの master の利用者で、`rds_superuser` として `rds_password` を既定で持つ |

クラスタのパラメータの群をスタックの外で書き換えて上の値から外すと、次の用意か差し替えで止まる。

### 進行表の DB のパスワードの変更の禁止

スタックはクラスタのパラメータの群で `rds.restrict_password_commands` を `1` に置き、プロジェクトの役割が自分のパスワードを変えられないようにする（[データの用意の手順](../nd-factory/detail/database.md#用意で行うこと)）。このパラメータは静的で、群に置いただけでは動いているクラスタに効かず、書き込みのインスタンスを再起動して初めて効く（[Aurora のパスワードの管理](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Appendix.PostgreSQL.CommonDBATasks.RestrictPasswordMgmt.html)）。DB の用意の関数は差し替えの SQL を打つ前に実効値を読み、`off` なら何も書かずに止まる（差し替えが通らず、保留が残る）。

- 初めての反映で作るクラスタは、作るときからこの群で起動するため、再起動は要らない
- 既にあるクラスタ（この値を持たない版のスタックで作ったもの・群をスタックの外で書き換えたもの）は、この値を持つ版を反映した後（設置のコマンドの `deploy` か反映のパイプライン）に、次の順で書き込みのインスタンスを再起動して実効値を確かめる。スタックは再起動しない。各コマンドの末尾には、反映した先の `--profile <profile> --region <region>` を付ける（例では「…」と略す）

1. 書き込みのインスタンスと群の反映の状態を読む: `aws rds describe-db-clusters --db-cluster-identifier <prefix>-<environment>-progress-db --query 'DBClusters[0].DBClusterMembers[?IsClusterWriter].[DBInstanceIdentifier,DBClusterParameterGroupStatus]' …`。状態が `pending-reboot` なら 2 へ進む。`in-sync` でも 3 で実効値を確かめる
2. 書き込みのインスタンスを再起動し、使えるまで待つ: `aws rds reboot-db-instance --db-instance-identifier <1 の名前> …` の後に `aws rds wait db-instance-available --db-instance-identifier <1 の名前> …`。再起動の間は進行表の DB へ接続できないため、用意の関数と差し替えが動いていない時間に打つ
3. 1 を打ち直して状態が `in-sync` であることを読み、実効値を読む: `aws rds-data execute-statement --resource-arn <クラスタの ARN> --secret-arn <管理の役割の秘密の器の ARN> --database postgres --sql "SHOW rds.restrict_password_commands" …` が `on` を返すことを確かめる。一時停止の後は `DatabaseResumingException` が返るため、間を置いて打ち直す。`off` なら群の値がスタックの値と合っているかを確かめて 2 から打ち直す

実効値が `on` になるまで、プロジェクトの役割のパスワードの差し替えを始めない（始めても関数が止まり、保留が残る）。

## フロントの独自のドメイン

設定のファイルに `domain` を書くと、フロントを独自のドメイン（例 `nd.example.com`）で配る。書かなければ、今までどおり CloudFront の既定の名前で配る。実際のドメイン名とホストゾーンの ID は設定のファイルにだけ書き、リポジトリ・Issue・Pull Request に書かない。本番の環境も、同じキーに値を入れるだけで付く。

### 変わること

| 所 | 変わり方 |
| --- | --- |
| フロントの URL（出力の `WebUrl`） | `https://<domain.name>/` になる |
| CloudFront | 別名に `domain.name` を付け、`us-east-1` の ACM の証明書を付ける |
| ホストゾーン | `domain.name` の A と AAAA のエイリアスと、証明書の検証の CNAME だけを作る。既にあるレコードは変えない |
| フロントの出所を使う所 | API の CORS・Cognito の戻り先とサインアウト先・GitHub App の戻り先・通知の中のリンク・登録のコマンドの取得元・nd ランタイムの配布物の URL が新しい名前になる |
| 古い URL | CloudFront の既定の名前で開くと、パスとクエリを保って新しい URL へ移す（302）。`/downloads/` の配布物だけは移さずにそのまま返し、登録済みの PC が古い URL の配布物を読める |
| API の URL | 変わらない。登録済みの PC は登録し直さずに接続を続ける |

ブラウザの保存（サインインの状態・端末のデータ・Web Push の登録）は URL ごとなので、利用者は新しい URL で 1 度サインインし、通知を受ける端末を通知先に足し直す。サインインのページがこれを案内する。

### 証明書の置き場と反映の順

CloudFront の証明書は `us-east-1` の ACM にしか置けない。アプリのスタックを別のリージョンに置いても 1 つのスタックのまま反映できるよう、スタックの中の関数（カスタムリソース）が `us-east-1` へ証明書を求め、ホストゾーンへ検証の CNAME を書き、発行を待つ（15 分まで）。1 回の反映の中で、次の順に進む。

1. 証明書を求め、DNS で検証して発行を待つ
2. CloudFront に別名と証明書を付ける
3. ホストゾーンに A と AAAA を作る
4. フロントの出所を使う関数・Cognito・CORS と、古い URL を移す関数を新しい名前に変える

CloudFront の関数とディストリビューションの更新が行き渡るまでの数分は、古い URL から移った先がまだ開けないことがある。使う人の少ない時に反映する。

### 手順

1. ホストゾーンを用意する。アプリのスタックと同じアカウントに、`domain.name` か、その上の名前の Route 53 の公開のホストゾーンを置く。上の名前を別の所で登録しているときは、そこでホストゾーンの NS へ委任する。ホストゾーンはスタックが作らず、スタックを消しても残る。ID は次で読む

   ```bash
   aws route53 list-hosted-zones-by-name --profile <profile> --dns-name <ホストゾーンの名前> \
     --query 'HostedZones[0].Id' --output text
   ```

   出た値の `/hostedzone/` より後ろが ID である。

2. 設定のファイルに `domain` を書く

   ```json
   "domain": { "name": "nd.example.com", "hosted_zone_id": "<ホストゾーンの ID>" }
   ```

3. 反映する。自分で設置する人は `diff` で、証明書の関数・A と AAAA のレコード・ディストリビューションの別名・関数の環境変数の差分を読んでから `deploy` を打つ。反映のパイプラインを併設した設置は、`domain` を書いた設定のファイルで、先にアプリ専用の bootstrap（証明書と Route 53 のレコードの権限が、このホストゾーンと名前に限って足される）とパイプラインのスタック（`--stack pipeline`）を更新し、その後にパイプラインでアプリを反映する。権限の差分は、反映の前に持ち主へ示す。順を逆にすると、反映が権限の不足か方針の本文の食い違いで止まる
4. GitHub の側で人が変える（下の表）
5. 確かめる: 新しい URL でサインインし、セッションを開いて送れること・リアルタイムの更新が届くこと・GitHub App を組織へ入れてフロントへ戻れること・通知のリンクが新しい URL を開くこと。古い URL のいくつかのパス（クエリつき）を開き、新しい URL の同じページへ移ること。登録済みの PC が接続を続け、フロントの登録のコマンドで更新できること

| GitHub の設定 | 項目 | 新しい値 |
| --- | --- | --- |
| GitHub App（「Developer settings > GitHub Apps」） | Callback URL | `https://<domain.name>/github/return` |
| GitHub App | Setup URL（入れているときだけ） | 新しい URL の同じパス |
| GitHub の OAuth App（サインインに使う） | Homepage URL | `https://<domain.name>/`。Authorization callback URL は利用者プールの戻り先なので変えない |

Google のクライアントは、戻り先が利用者プールのドメインなので変えない。

### 戻し方

1. 設定のファイルから `domain` を消し、3 と同じ経路で反映する。フロントの出所を使う所が CloudFront の既定の名前へ戻り、別名を外した後に A と AAAA・証明書・検証の CNAME が消える。古い URL への移しは 302 なので、ブラウザは移し先を覚えたままにならない
2. GitHub App の Callback URL を `https://<CloudFront の既定の名前>/github/return` に戻す
3. 利用者は古い URL で 1 度サインインし直し、通知を受ける端末を通知先に足し直す

データ（テーブル・DB・置き場）は変わらない。

## アプリのスタックを消した後に作り直す

データを失わないため、アプリのスタックを消しても次の資源は消えずに残る（CloudFormation の `DeletionPolicy` と `UpdateReplacePolicy` が `Retain`）。

| 資源 | 名前 | 同じ接頭辞と環境で作り直すとき |
| --- | --- | --- |
| 進行表の DB のクラスタと書き手 | `<prefix>-<environment>-progress-db`（書き手の名前は CloudFormation が付ける） | クラスタの名前が衝突する |
| 進行表の DB の管理の役割の秘密の器 | `<prefix>/<environment>/progress-db-admin` | 名前が衝突する |
| 骨組みの古い利用者の表（消す設定へ変えた版より前に消したスタックだけ。[消す手順](retire-accounts-table.md)） | `<prefix>-<environment>-accounts` | 名前が衝突する |
| DB のパラメーターのグループとサブネットのグループ・出口の無い 2 つのサブネット・DB の SG・VPC | 名前は CloudFormation が付ける（SG と VPC の名前は VPC ごとに別） | 衝突しない。残ったクラスタが使う間は消せないため、クラスタと一緒に残す |
| 応答の署名の配布キーと応答キー（KMS。反映のパイプラインがある設置だけ） | 名前は付けない | 衝突しない。作り直すと新しい鍵ができ、前の配布キーを固定したマシンは登録し直しになる |
| フロントの置き場・利用者プール | 名前は CloudFormation が付ける（利用者プールの名前は重なってよい） | 衝突しない |

名前は設定の接頭辞と環境から決まり、変える口を持たない。名前が衝突する資源を残したまま同じ設定で `deploy` を打つと、作成が失敗して CloudFormation が戻す（終了コード 8）。作り直す前に、残った資源を次の順で消す。データが要るときは、各段の退避を先に取る。

各コマンドには、消したアプリのスタックがあったアカウントで作業する profile と、そのリージョンを `--profile <profile> --region <region>` で必ず渡す。省くと既定の profile とリージョン（環境変数 `AWS_PROFILE`・`AWS_REGION` を含む）が先になり、同じ接頭辞と環境の名前を持つ別のアカウントかリージョンの DB・秘密の器・表を消しうる。初めに接続先を確かめる。

アプリのスタックを消すときは、消す前に `aws cloudformation describe-stacks --stack-name <prefix>-<environment>-app --query 'Stacks[0].StackId' --profile <profile> --region <region>` の Stack ID と、消した日時を削除の記録として控えておく。Stack ID はスタックごとに一意で、消してからの日数によらず接続先の出所になる。

0. 接続先を確かめる: 消したアプリのスタック `<prefix>-<environment>-app` があったアカウントとリージョンを、次の出所のうち手元にあるものから取る。上のものほど確かである。profile の `region`（`aws configure get region`）は出所にしない。反映のときに環境変数 `AWS_REGION` が先になっていると、実際の反映先と食い違う
   - 設置のコマンドで反映した場合（自分で設置する人）: 反映したときに `diff` が出し `deploy` へ渡した確認の値（`<要約値>:<アカウント>:<リージョン>:<スタックの一覧>`）の 2 つ目をアカウント、3 つ目を `<region>` とする
   - 反映のパイプラインで反映した場合（運用する環境）: アプリのスタックの反映に使った確認の値は無い。パイプラインは、パイプラインのスタックと同じアカウントとリージョンでアプリのスタックを合成して反映する。そのため、パイプラインのスタック `<prefix>-<environment>-pipeline` を設置したときの確認の値（承認の記録と一緒に控えたもの）の 2 つ目と 3 つ目を使う
   - 確認の値は無いが削除の記録に Stack ID がある場合: Stack ID（`arn:aws:cloudformation:<リージョン>:<アカウント>:stack/<スタックの名前>/<一意の ID>`）の 4 つ目をリージョン、5 つ目をアカウントとする。スタックの名前が `<prefix>-<environment>-app` であることも確かめる
   - 上のどれも無い場合: CloudFormation が残す、消したスタックの記録（消してから 90 日残る）から探す。候補のアカウントの profile と候補のリージョンの組を、思い当たるものすべてで `aws cloudformation list-stacks --stack-status-filter DELETE_COMPLETE --query "StackSummaries[?StackName=='<prefix>-<environment>-app'].[StackId,DeletionTime]" --profile <候補の profile> --region <候補のリージョン>` を打つ。出た Stack ID の 4 つ目がリージョン、5 つ目がアカウントである。同じ名前は別のアカウントやリージョン（別の環境）にも、同じ組の中にも何度でも残りうるため、出た 1 件で決めない。削除の記録（消した日時、パイプラインの実行やチケットの記録など）と `DeletionTime` を照らし、合う記録が全候補を通して 1 件だけのときに限ってその Stack ID を使う。パイプラインのスタックが残っていれば、`aws cloudformation describe-stacks --stack-name <prefix>-<environment>-pipeline --query 'Stacks[0].[StackId,CreationTime]' --profile <候補の profile> --region <候補のリージョン>` の Stack ID からも同じ 2 つを取れる。このときも全候補で打ち、残っているのが 1 か所だけで、作った日時がパイプラインを設置した記録と合うときに限る
   - どれからも 1 つに決められない場合（控えも削除の記録も無く、消してから 90 日を過ぎて記録も出ない。記録が複数の候補に出て削除の記録で絞れない。など）: 1 以降の削除へ進まない。作業を止め、反映や削除をした人・パイプラインの記録・アカウントの管理者に当たって接続先を調べる。名前だけで決めて消すと、別の環境の DB や表を消しうる
   - 決めた後、どの出所でも `aws sts get-caller-identity --profile <profile> --region <region> --query Account` が上のアカウントと同じであることを確かめる。確認の値か削除の記録の Stack ID から取った場合の照合はこれだけで、`list-stacks` で消したスタックの記録が出ることは求めない（消してから 90 日を過ぎると出ないため、出なくても止めない）。違えば profile を選び直す

以下の 1〜6 の AWS CLI のコマンドは、どれも末尾に `--profile <profile> --region <region>` を付けて打つ（例では「…」と略す）。

1. 書き手とクラスタの名前を読む: `aws rds describe-db-clusters --db-cluster-identifier <prefix>-<environment>-progress-db --query 'DBClusters[0].DBClusterMembers[].DBInstanceIdentifier' …`
2. クラスタの削除の保護を外す: `aws rds modify-db-cluster --db-cluster-identifier <prefix>-<environment>-progress-db --no-deletion-protection --apply-immediately …`
3. 書き手を消す: `aws rds delete-db-instance --db-instance-identifier <1 の名前> …`。消え終わるまで待つ（`aws rds wait db-instance-deleted --db-instance-identifier <1 の名前> …`）
4. クラスタを消す: `aws rds delete-db-cluster --db-cluster-identifier <prefix>-<environment>-progress-db --final-db-snapshot-identifier <スナップショットの名前> …`。退避が要らなければ `--final-db-snapshot-identifier` の代わりに `--skip-final-snapshot` を渡す。削除は非同期のため、消え終わるまで待つ（`aws rds wait db-cluster-deleted --db-cluster-identifier <prefix>-<environment>-progress-db …`）。待ちが時間切れで止まったときは、同じ待ちを打ち直す
5. 管理の役割の秘密の器を消す: `aws secretsmanager delete-secret --secret-id <prefix>/<environment>/progress-db-admin --force-delete-without-recovery …`。回復の期間を置くと、その間は同じ名前で作れない。回復の期間を置かなくても削除は非同期で、名前がすぐには空かない。`aws secretsmanager describe-secret --secret-id <prefix>/<environment>/progress-db-admin …` が `ResourceNotFoundException` を返すまで、間を置いて打ち直す
6. 骨組みの古い利用者の表が残っていれば消す: 退避が要れば `aws dynamodb create-backup --table-name <prefix>-<environment>-accounts --backup-name <名前> …` を先に打ち、`aws dynamodb delete-table --table-name <prefix>-<environment>-accounts …`。消え終わるまで待つ（`aws dynamodb wait table-not-exists --table-name <prefix>-<environment>-accounts …`）
7. 残った DB のグループ・サブネット・SG・VPC は、クラスタが消えた後に消せる。消さなくても作り直しは衝突しないが、VPC はリージョンごとの数の上限（既定 5）に数えられる
8. 4〜6 の待ちと確かめがすべて終わってから、`diff` と `deploy` を打つ。終わる前に打つと、名前がまだ空いておらず作成が失敗する（終了コード 8）

壊れたか誤って消したデータを、今のスタックの資源へ控えから戻す手順は [データを戻す手順](restore-data.md) にある。退避したスナップショットやバックアップを、作り直した新しいスタックの資源へ戻す手順は、まだ無い。

## 終了コード

0 と 8 のほかは、AWS へ何も書いていない。そのため 2〜7 で止まったときは、表の意味の原因を直して同じコマンドを打ち直せばよい。7 で止まったときは置き場か profile が `diff` のときと違うため、`diff` から打ち直し、新しい差分を読んでから `deploy` を打つ。8 は書いた後に CloudFormation が戻した状態である。

表は `packages/contracts/data/exit-codes.json` から `npm run generate` で作る。直に書き換えない。

<!-- exit-codes:begin -->
| 終了コード | 名前 | 意味 | AWS へ書いたか |
| --- | --- | --- | --- |
| 0 | `OK` | `diff` は差分を示して止まった。`deploy` は反映した | `deploy` だけ書いた |
| 2 | `USAGE` | 引数の誤り（サブコマンド・必須の引数が無い・未知の引数） | 書いていない |
| 3 | `SETTINGS` | 設定のファイルが無い・JSON でない・形に合わない（足りない・誤ったキーを 1 件 1 行で示す）。`deploy` では合成の結果の置き場が無い・読めない | 書いていない |
| 4 | `PROFILE` | profile が無い・資格情報を得られない・リージョンが無い | 書いていない |
| 5 | `BOOTSTRAP` | bootstrap が無いか版が足りない（求める版と今の版を示す） | 書いていない |
| 6 | `BUILD` | フロントのビルド・合成・差分の作成が失敗した | 書いていない |
| 7 | `CONFIRM_MISMATCH` | 確認の値が `--confirm` と違う（保存した合成の結果が書き換わった・アカウントかリージョンが違う） | 書いていない |
| 8 | `DEPLOY_FAILED` | 反映が失敗した。CloudFormation の戻しで前の状態へ戻る | 書いて戻した |
<!-- exit-codes:end -->
